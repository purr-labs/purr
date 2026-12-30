// A local change published in another's place (`publishLocalChange`), and the retired change it
// leaves: what a lookup of the replaced change's operations reads, and what pruning keeps of it.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSavedConversations } from "../src/ai/saved.ts";
import { RELEASED_OPERATIONS_MAX_AGE_MS, runAsOperation } from "../src/operations.ts";
import type { LocalProviderRegistration } from "../src/providers/dispatch.ts";
import {
  localChangeCachesDir,
  localChangeFiles,
  localNameDir,
  localOriginDir,
} from "../src/providers/local/namespace.ts";
import { pruneRetiredLocalChanges, RETIRED_KEPT } from "../src/providers/local/retired.ts";
import {
  localReplacements,
  localStateReceipt,
  openLocalChangeState,
  publishLocalChange,
} from "../src/providers/local/state.ts";
import { loadFile, saveFile } from "../src/state.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { LOCAL_TEST_COLUMN } from "./helpers/localProvider.ts";
import { withEnv } from "./helpers/env.ts";
import { conversationOf } from "./helpers/savedConversation.ts";
import { tmpDir } from "./helpers/tmp.ts";

const PROVIDER = "testlocal";
const NAME = "sandbox";

/** Fresh state and cache directories, with the provider's (empty) origin for `sandbox`. */
const ownStorage = (t: TestContext): void => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-local-retired-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-local-retired-cache-"),
    PURR_GC: "0",
  });
  builderGit("init", "-q", "-b", "main", localOriginDir(PROVIDER, NAME));
};

/** A provider offering `sandbox`'s change `active()`: the names whose retired changes are pruned. */
const offering = (active: () => number): LocalProviderRegistration => ({
  capabilities: LOCAL_TEST_COLUMN,
  lookup: async () => null,
  offers: async () => [{ name: NAME, number: active(), title: "Change", tour: false }],
});

/** Change `number` opened and written once by operation `op`, with a review state and a cache. */
const opened = async (number: number, op: string): Promise<void> => {
  const state = openLocalChangeState<{ n: number } | null>(PROVIDER, NAME, number, () => ({
    data: null,
    refs: {},
  }));
  await runAsOperation(op, () => state.transact(() => ({ data: { n: number }, refs: {} })));
  saveFile(localChangeFiles(PROVIDER, NAME, number).state, {
    collapsed: ["a.ts"],
    notes: [],
    marks: [],
    acks: [],
    names: [],
    recentOps: [{ id: `${op}-review`, committed: 3 }],
  });
  const cache = localChangeCachesDir(PROVIDER, NAME, number);
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "blob"), "x");
};

void test("a published change takes the next free number and records the change it replaced, which a lookup of that operation reads", async (t) => {
  ownStorage(t);
  await opened(1, "op-write");
  // A directory a stopped process left at 2 is never published over.
  mkdirSync(localChangeFiles(PROVIDER, NAME, 2).dir, { recursive: true });
  const number = await publishLocalChange(
    PROVIDER,
    NAME,
    null,
    { number: 1, op: "op-replace" },
    () => 7,
  );
  assert.equal(number, 3);
  assert.deepEqual(
    [...localReplacements(PROVIDER, NAME)],
    [[1, { by: 3, op: "op-replace", at: 7 }]],
  );
  assert.deepEqual(localStateReceipt(PROVIDER, NAME, 1, "op-replace"), {
    outcome: "committed",
    replacedBy: 3,
  });
  assert.deepEqual(localStateReceipt(PROVIDER, NAME, 1, "op-write"), { outcome: "committed" });
  assert.equal(localStateReceipt(PROVIDER, NAME, 3, "op-replace"), undefined);
  assert.deepEqual(
    readdirSync(localNameDir(PROVIDER, NAME)).filter((entry) => entry.startsWith(".")),
    [],
    "nothing staged is left beside the changes",
  );
});

void test("a retired change nothing owns keeps only its receipts; one this process owns, and the active one, are left whole", async (t) => {
  ownStorage(t);
  await opened(1, "op-1");
  await opened(2, "op-2");
  await publishLocalChange(PROVIDER, NAME, null, { number: 1, op: "op-a" });
  await publishLocalChange(PROVIDER, NAME, null, { number: 2, op: "op-b" });
  await opened(4, "op-4");
  const [first, owned, active] = [1, 2, 4].map((n) => `${PROVIDER}:local:${NAME}#${String(n)}`);
  assert.ok(first && owned && active);
  const saved = createSavedConversations({
    features: [],
    exclusively: async () => false,
    setDown: () => true,
  });
  const ask = (change: string): void => saved.write({ change, account: null }, conversationOf(1));
  for (const change of [first, owned, active]) ask(change);
  const asked = (change: string) => saved.list({ change, account: null }).length;
  await pruneRetiredLocalChanges(
    PROVIDER,
    offering(() => 4),
    ({ locator }) => locator === owned,
    saved.removeChange,
  );
  // A retired local change takes its conversations with it.
  assert.deepEqual([first, owned, active].map(asked), [0, 1, 1]);

  assert.equal(existsSync(localChangeCachesDir(PROVIDER, NAME, 1)), false);
  const review = loadFile(localChangeFiles(PROVIDER, NAME, 1).state);
  assert.deepEqual(review.collapsed, []);
  assert.deepEqual(review.recentOps, [{ id: "op-1-review", committed: 3 }]);
  assert.deepEqual(localStateReceipt(PROVIDER, NAME, 1, "op-1"), { outcome: "committed" });
  assert.deepEqual(localStateReceipt(PROVIDER, NAME, 1, "op-a"), {
    outcome: "committed",
    replacedBy: 3,
  });

  for (const kept of [2, 4]) {
    assert.ok(existsSync(localChangeCachesDir(PROVIDER, NAME, kept)), `${kept}'s cache`);
    assert.deepEqual(loadFile(localChangeFiles(PROVIDER, NAME, kept).state).collapsed, ["a.ts"]);
  }
});

void test("a retired change's directory goes only once its lookups are no longer answered and enough newer retired changes are kept", async (t) => {
  ownStorage(t);
  await opened(1, "op-1");
  const at = 1_000;
  let active = 1;
  for (let index = 0; index <= RETIRED_KEPT; index++) {
    active = await publishLocalChange(PROVIDER, NAME, null, { number: active }, () => at + index);
  }
  const dir = localChangeFiles(PROVIDER, NAME, 1).dir;

  await pruneRetiredLocalChanges(
    PROVIDER,
    offering(() => active),
    () => false,
    () => {},
    () => at,
  );
  assert.ok(existsSync(dir), "a lookup of it is still answered");

  const later = () => at + RELEASED_OPERATIONS_MAX_AGE_MS + RETIRED_KEPT + 1;
  await pruneRetiredLocalChanges(
    PROVIDER,
    offering(() => active),
    () => false,
    () => {},
    later,
  );
  assert.equal(existsSync(dir), false);
  assert.ok(
    existsSync(localChangeFiles(PROVIDER, NAME, 2).dir),
    `the newest ${RETIRED_KEPT} retired changes keep theirs`,
  );
});

void test("pruning removes what a stopped publication staged long ago, and leaves one staged now", async (t) => {
  ownStorage(t);
  const parent = localNameDir(PROVIDER, NAME);
  const stale = join(parent, ".publishing-stopped");
  const fresh = join(parent, ".publishing-running");
  mkdirSync(stale, { recursive: true });
  mkdirSync(fresh);
  const old = new Date(Date.now() - 60 * 60_000);
  utimesSync(stale, old, old);
  await pruneRetiredLocalChanges(
    PROVIDER,
    offering(() => 1),
    () => false,
    () => {},
  );
  assert.equal(existsSync(stale), false);
  assert.ok(existsSync(fresh));
});
