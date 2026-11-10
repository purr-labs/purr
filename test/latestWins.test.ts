import { test } from "node:test";
import assert from "node:assert/strict";

import { createCache, createDisposerScope } from "../src/cache.ts";
import { createLatestWins } from "../src/latestWins.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";

void test("createLatestWins parks behind an in-flight call, displaces an older parked key with superseded, and shares identical keys", async (t) => {
  const account = fakeAccount();
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const cache = createCache<string, string>(
    {
      name: "latest-wins-test",
      invalidation: { on: "generation" },
      okTtlMs: 60_000,
      failureTtlMs: 10_000,
      maxEntries: 50,
    },
    { account, scope },
    (k) => k,
  );

  const coalesced = createLatestWins({
    name: "latest-wins-test-queue",
    account,
    scope,
    cache,
    superseded: "SUPERSEDED",
  });

  const started: string[] = [];
  const releases: (() => void)[] = [];
  const runFor = (key: string) => async () => {
    started.push(key);
    await new Promise<void>((resolve) => releases.push(resolve));
    return { kind: "ok" as const, value: `ans:${key}` };
  };

  // 1. First query starts immediately; identical concurrent key joins it:
  const firstA = coalesced("scope-1", "q1", runFor("q1"));
  const firstB = coalesced("scope-1", "q1", runFor("q1"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ["q1"], "identical running key shares one call");

  // 2. While q1 is in flight, q2 parks, then q3 displaces q2:
  const second = coalesced("scope-1", "q2", runFor("q2"));
  const thirdA = coalesced("scope-1", "q3", runFor("q3"));
  const thirdB = coalesced("scope-1", "q3", runFor("q3"));
  assert.equal(await second, "SUPERSEDED", "displaced parked slot resolves with superseded");
  assert.deepEqual(started, ["q1"], "neither parked query spawned while q1 was running");

  // 3. Release q1 -> q3 starts; release q3 -> both q3 waiters receive its answer:
  releases.shift()?.();
  assert.deepEqual(await Promise.all([firstA, firstB]), ["ans:q1", "ans:q1"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ["q1", "q3"], "q2 was never run");
  releases.shift()?.();
  assert.deepEqual(await Promise.all([thirdA, thirdB]), ["ans:q3", "ans:q3"]);
});

void test("the serial lane queues first pages and load-more behind a running text search, in arrival order", async (t) => {
  const account = fakeAccount();
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const cache = createCache<string, string>(
    {
      name: "latest-wins-serial-test",
      invalidation: { on: "generation" },
      okTtlMs: 60_000,
      failureTtlMs: 10_000,
      maxEntries: 50,
    },
    { account, scope },
    (k) => k,
  );
  const lane = createLatestWins({
    name: "latest-wins-serial-test-queue",
    account,
    scope,
    cache,
    superseded: "SUPERSEDED",
  });

  const started: string[] = [];
  const releases = new Map<string, () => void>();
  const hold = (key: string) => async () => {
    started.push(key);
    await new Promise<void>((resolve) => releases.set(key, resolve));
    return key;
  };

  // A text search is running; a first page and a load-more page arrive.
  const text = lane("scope-1", "q:cache", async () => {
    const value = await hold("q:cache")();
    return { kind: "ok" as const, value };
  });
  await new Promise((resolve) => setImmediate(resolve));
  const page = lane.serial("scope-1", "page:involves", hold("page:involves"));
  const more = lane.serial("scope-1", null, hold("more:cursor"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ["q:cache"], "nothing else starts while the text search runs");

  releases.get("q:cache")?.();
  assert.equal(await text, "q:cache");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ["q:cache", "page:involves"], "the first page goes next, alone");

  releases.get("page:involves")?.();
  assert.equal(await page, "page:involves");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ["q:cache", "page:involves", "more:cursor"], "then load-more");
  releases.get("more:cursor")?.();
  assert.equal(await more, "more:cursor");
});
