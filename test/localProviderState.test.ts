// A local provider's durable change state: one metadata file is the authority, an operation
// records its intent before it moves refs, and recovery finishes what a stopped operation left.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localChangeFiles, localOriginDir } from "../src/providers/local/namespace.ts";
import { openLocalChangeState } from "../src/providers/local/state.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { recordGitLaunches } from "./helpers/gitSpawnLog.ts";
import { withEnv } from "./helpers/env.ts";
import { tmpDir } from "./helpers/tmp.ts";

const PROVIDER = "testlocal";
const HEAD = "refs/heads/feature";

/** A provider origin with `feature` at a second commit: its two commits. */
const origin = (t: TestContext): { first: string; second: string } => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-local-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-local-cache-"),
    PURR_GC: "0",
  });
  const dir = localOriginDir(PROVIDER, "sandbox");
  builderGit("init", "-q", "-b", "main", dir);
  writeFileSync(join(dir, "a.ts"), "1\n");
  builderGit("-C", dir, "add", "a.ts");
  builderGit("-C", dir, "commit", "-q", "-m", "one");
  const first = builderGit("-C", dir, "rev-parse", "HEAD");
  builderGit("-C", dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "a.ts"), "2\n");
  builderGit("-C", dir, "commit", "-q", "-am", "two");
  return { first, second: builderGit("-C", dir, "rev-parse", "HEAD") };
};

const tip = (): string =>
  builderGit("-C", localOriginDir(PROVIDER, "sandbox"), "rev-parse", "feature");

const metaFile = (): string => localChangeFiles(PROVIDER, "sandbox", 1).provider;

void test("an operation moves its refs and data together, through the local git policy", async (t) => {
  const { first, second } = origin(t);
  const launches = recordGitLaunches(t);
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({
    data: { notes: [] as string[] },
    refs: { [HEAD]: second },
  }));
  const done = await state.transact(({ data }) => ({
    data: { notes: [...data.notes, "reset"] },
    refs: { [HEAD]: first },
  }));
  assert.deepEqual(done, { data: { notes: ["reset"] }, refs: { [HEAD]: first } });
  assert.deepEqual(state.read(), done);
  assert.equal(tip(), first);
  assert.ok(launches.length > 0);
  for (const launch of launches) {
    assert.ok(launch.args.includes("protocol.allow=never"), launch.args.join(" "));
  }
});

void test("an operation stopped after its refs moved is finished by recovery", async (t) => {
  const { first, second } = origin(t);
  const initial = () => ({ data: { n: 0 }, refs: { [HEAD]: second } });
  const stopped = openLocalChangeState(PROVIDER, "sandbox", 1, initial, {
    afterRefs: () => Promise.reject(new Error("stopped")),
  });
  await assert.rejects(
    stopped.transact(() => ({ data: { n: 1 }, refs: { [HEAD]: first } })),
    /stopped/,
  );
  // The metadata still says the old state, with the intent recorded beside it.
  assert.deepEqual(stopped.read(), { data: { n: 0 }, refs: { [HEAD]: second } });
  assert.ok("intent" in JSON.parse(readFileSync(metaFile(), "utf8")));

  const next = openLocalChangeState(PROVIDER, "sandbox", 1, initial);
  await next.recover();
  assert.deepEqual(next.read(), { data: { n: 1 }, refs: { [HEAD]: first } });
  assert.equal("intent" in JSON.parse(readFileSync(metaFile(), "utf8")), false);
  assert.equal(tip(), first);
});

void test("an operation stopped before its refs moved is finished by recovery too", async (t) => {
  const { first, second } = origin(t);
  const initial = () => ({ data: { n: 0 }, refs: { [HEAD]: second } });
  const stopped = openLocalChangeState(PROVIDER, "sandbox", 1, initial, {
    afterIntent: () => Promise.reject(new Error("stopped")),
  });
  await assert.rejects(
    stopped.transact(() => ({ data: { n: 1 }, refs: { [HEAD]: first } })),
    /stopped/,
  );
  assert.equal(tip(), second);
  await openLocalChangeState(PROVIDER, "sandbox", 1, initial).recover();
  assert.equal(tip(), first);
});

void test("recovery puts a ref moved behind the metadata's back where the metadata says", async (t) => {
  const { first, second } = origin(t);
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({
    data: {},
    refs: { [HEAD]: second },
  }));
  await state.transact((current) => current);
  builderGit("-C", localOriginDir(PROVIDER, "sandbox"), "update-ref", HEAD, first);
  await state.recover();
  assert.equal(tip(), second);
});

void test("nothing stored, recovery writes nothing", async (t) => {
  origin(t);
  await openLocalChangeState(PROVIDER, "sandbox", 1, () => ({ data: {}, refs: {} })).recover();
  assert.equal(existsSync(metaFile()), false);
});
