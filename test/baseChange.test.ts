import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  baseChangedSince,
  replaySound,
  resetBaseChangeCacheForTests,
  type BaseChangeDeps,
} from "../src/baseChange.ts";
import * as git from "../src/git.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { execFileSync } from "node:child_process";

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

test.beforeEach(resetBaseChangeCacheForTests);

/**
 * main: m0 ── m1 (the base when R was reviewed)
 * layer1 (stacked base): m1 ── l1
 * R: l1 ── r1 (the reviewed head, on layer1)
 * After review:
 *  - forward: main gets m2 on top of m1 (a force-push forward keeps m1 inside)
 *  - squash:  main gets s = squash of layer1 (same content as l1) on m1
 *  - rewrite: main force-pushed back to m0 ── m1' (m1's change dropped)
 */
const buildStack = (t: TestContext) => {
  const root = tmpDir(t, "purr-basechange-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  const oid = (rev = "HEAD") => shell(root, `git rev-parse ${rev}`).trim();
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "a.ts"), "a0\n");
  commit("m0");
  const m0 = oid();
  writeFileSync(join(root, "m.ts"), "m1\n");
  commit("m1");
  const m1 = oid();
  shell(root, "git checkout -q -b layer1");
  writeFileSync(join(root, "l.ts"), "l1\n");
  commit("l1");
  const l1 = oid();
  shell(root, "git checkout -q -b pr");
  writeFileSync(join(root, "r.ts"), "r1\n");
  commit("r1");
  const r1 = oid();
  // forward: m1 ── m2
  shell(root, `git checkout -q -b forward ${m1}`);
  writeFileSync(join(root, "f.ts"), "m2\n");
  commit("m2");
  const forward = oid();
  // squash: m1 ── s, where s has l1's content but not its ancestry
  shell(root, `git checkout -q -b squash ${m1}`);
  writeFileSync(join(root, "l.ts"), "l1\n");
  commit("squash layer1");
  const squash = oid();
  // rewrite: m0 ── m1', m1's file gone, another in its place
  shell(root, `git checkout -q -b rewrite ${m0}`);
  writeFileSync(join(root, "x.ts"), "x\n");
  commit("m1 rewritten");
  const rewrite = oid();
  // unrelated: a base that never had layer1's change
  shell(root, `git checkout -q -b unrelated ${m1}`);
  writeFileSync(join(root, "u.ts"), "u\n");
  commit("unrelated");
  const unrelated = oid();
  return { root, m0, m1, l1, r1, forward, squash, rewrite, unrelated };
};

const offlineFetch: BaseChangeDeps = {
  mergedHeadOf: async () => null,
  mergeTree: git.mergeTreeWriteTree,
  fetchOid: async () => false,
  isOnline: () => true,
};

void test("a base force-pushed forward keeps the replay sound", async (t) => {
  const s = buildStack(t);
  assert.equal(await replaySound(s.root, s.r1, s.m1, s.forward, offlineFetch), true);
});

void test("a base force-pushed to drop a commit the review saw is not sound", async (t) => {
  const s = buildStack(t);
  assert.equal(await replaySound(s.root, s.r1, s.m1, s.rewrite, offlineFetch), false);
});

void test("a stacked retarget after the lower layer's squash merge is sound", async (t) => {
  const s = buildStack(t);
  // R was reviewed on layer1 (O = l1); layer1 squash-merged into main; PR retargeted to main.
  assert.equal(await replaySound(s.root, s.r1, s.l1, s.squash, offlineFetch), true);
});

void test("a retarget onto a base without the old base's work is not sound", async (t) => {
  const s = buildStack(t);
  assert.equal(await replaySound(s.root, s.r1, s.l1, s.unrelated, offlineFetch), false);
});

void test("baseChangedSince clears the flag for a sound stacked retarget", async (t) => {
  const s = buildStack(t);
  const deps = {
    ...offlineFetch,
    mergedHeadOf: async (_repo: string, ref: string) => (ref === "layer1" ? s.l1 : null),
  };
  const changed = await baseChangedSince(
    { repo: "o/r", dir: s.root },
    s.r1,
    "2026-09-01T00:00:00Z",
    [{ kind: "retarget", at: "2026-09-02T00:00:00Z", previousRefName: "layer1" }],
    s.squash,
    deps,
  );
  assert.equal(changed, false);
});

void test("baseChangedSince keeps the flag when the old base can't be found", async (t) => {
  const s = buildStack(t);
  const deps = { ...offlineFetch, mergedHeadOf: async () => null };
  const changes = [
    { kind: "retarget" as const, at: "2026-09-02T00:00:00Z", previousRefName: "layer1" },
  ];
  assert.equal(
    await baseChangedSince(
      { repo: "o/r", dir: s.root },
      s.r1,
      "2026-09-01T00:00:00Z",
      changes,
      s.squash,
      deps,
    ),
    true,
    "no merged PR for the old ref",
  );
  const gone = "d".repeat(40);
  assert.equal(
    await baseChangedSince(
      { repo: "o/r", dir: s.root },
      s.r1,
      "2026-09-01T00:00:00Z",
      [{ kind: "force-push", at: "2026-09-02T00:00:00Z", before: gone }],
      s.forward,
      offlineFetch,
    ),
    true,
    "an old tip that can't be fetched",
  );
});

void test("baseChangedSince ignores changes before the review and needs every later one sound", async (t) => {
  const s = buildStack(t);
  const session = { repo: "o/r", dir: s.root };
  const before = { kind: "force-push" as const, at: "2026-08-01T00:00:00Z", before: s.m1 };
  assert.equal(
    await baseChangedSince(
      session,
      s.r1,
      "2026-09-01T00:00:00Z",
      [before],
      s.rewrite,
      offlineFetch,
    ),
    false,
    "a change before the review never counts",
  );
  const sound = { kind: "force-push" as const, at: "2026-09-02T00:00:00Z", before: s.m1 };
  const unsound = { kind: "force-push" as const, at: "2026-09-03T00:00:00Z", before: s.l1 };
  assert.equal(
    await baseChangedSince(session, s.r1, "2026-09-01T00:00:00Z", [sound], s.forward, offlineFetch),
    false,
  );
  assert.equal(
    await baseChangedSince(
      session,
      s.r1,
      "2026-09-01T00:00:00Z",
      [sound, unsound],
      s.forward,
      offlineFetch,
    ),
    true,
  );
  assert.equal(
    await baseChangedSince(
      session,
      s.r1,
      "2026-09-01T00:00:00Z",
      [unsound, sound],
      s.forward,
      offlineFetch,
    ),
    true,
  );
});

void test("baseChangedSince keeps the flag offline and without a base tip", async (t) => {
  const s = buildStack(t);
  const session = { repo: "o/r", dir: s.root };
  const change = [{ kind: "force-push" as const, at: "2026-09-02T00:00:00Z", before: s.m1 }];
  assert.equal(
    await baseChangedSince(session, s.r1, "2026-09-01T00:00:00Z", change, null, offlineFetch),
    true,
  );
  const offline = {
    ...offlineFetch,
    isOnline: () => false,
    mergedHeadOf: async () => {
      throw new Error("no gh offline");
    },
  };
  const retarget = [
    { kind: "retarget" as const, at: "2026-09-02T00:00:00Z", previousRefName: "layer1" },
  ];
  assert.equal(
    await baseChangedSince(session, s.r1, "2026-09-01T00:00:00Z", retarget, s.squash, offline),
    true,
  );
});

void test("replaySound returns false before fetching when depthLimited is true", async (t) => {
  const s = buildStack(t);
  writeFileSync(join(s.root, ".git", "shallow"), s.m0 + "\n");
  let fetched = false;
  const deps = {
    ...offlineFetch,
    isOnline: () => true,
    fetchOid: async () => {
      fetched = true;
      return false;
    },
  };
  assert.equal(await replaySound(s.root, s.r1, s.m1, s.forward, deps), false);
  assert.equal(fetched, false);
  rmSync(join(s.root, ".git", "shallow"));
  assert.equal(
    await replaySound(s.root, s.r1, s.m1, s.forward, deps),
    true,
    "a shallow verdict is not kept once the clone deepens",
  );
});

void test("baseChangedSince memoizes replaySound and mergedHeadOf across calls", async (t) => {
  const s = buildStack(t);
  let mergedHeadOfCalls = 0;
  let fetchOidCalls = 0;
  const deps = {
    ...offlineFetch,
    isOnline: () => true,
    mergedHeadOf: async (_repo: string, ref: string) => {
      mergedHeadOfCalls++;
      return ref === "layer1" ? s.l1 : null;
    },
    fetchOid: async () => {
      fetchOidCalls++;
      return false;
    },
  };
  const session = { repo: "o/r", dir: s.root };
  const retarget = {
    kind: "retarget" as const,
    at: "2026-09-02T00:00:00Z",
    previousRefName: "layer1",
  };
  const unfetchable = {
    kind: "force-push" as const,
    at: "2026-09-03T00:00:00Z",
    before: "d".repeat(40),
  };
  const nullRef = {
    kind: "retarget" as const,
    at: "2026-09-04T00:00:00Z",
    previousRefName: "unknown",
  };

  await baseChangedSince(
    session,
    s.r1,
    "2026-09-01T00:00:00Z",
    [retarget, unfetchable],
    s.squash,
    deps,
  );
  assert.equal(mergedHeadOfCalls, 1);
  assert.equal(fetchOidCalls, 1);

  await baseChangedSince(
    session,
    s.r1,
    "2026-09-01T00:00:00Z",
    [retarget, unfetchable],
    s.squash,
    deps,
  );
  assert.equal(mergedHeadOfCalls, 1, "non-null mergedHeadOf is cached");
  assert.equal(fetchOidCalls, 1, "unfetchable old tip fetch is cached");

  await baseChangedSince(session, s.r1, "2026-09-01T00:00:00Z", [nullRef], s.squash, deps);
  assert.equal(mergedHeadOfCalls, 2);
  await baseChangedSince(session, s.r1, "2026-09-01T00:00:00Z", [nullRef], s.squash, deps);
  assert.equal(mergedHeadOfCalls, 3, "null mergedHeadOf is not cached");
  const later = { ...retarget, at: "2026-09-05T00:00:00Z" };
  await baseChangedSince(session, s.r1, "2026-09-01T00:00:00Z", [later], s.squash, deps);
  assert.equal(mergedHeadOfCalls, 4, "a later retarget from a reused branch name asks again");
});
