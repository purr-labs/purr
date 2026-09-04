// The refresh-indicator poller: hot/idle scheduling, baseline tracking
// across a fresh open and a post-refresh rebuild, and resilience to a
// failing `gh` call. Fake timers (`node:test`'s `mock.timers`, faking both
// `setInterval` and `Date`) drive the clock deterministically instead of a
// real 60s wait.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";

import { createPoller } from "../src/poller.ts";
import type { PrStatus } from "../src/poller.ts";
import type { PrRef } from "../src/sessions.ts";

const REF: PrRef = { owner: "o", repo: "r", number: 1 };

/** A `fetchStatus` double answering from a queue, recording every call. */
const queuedFetch = (): {
  fetchStatus: (ref: PrRef) => Promise<PrStatus>;
  calls: PrRef[];
  push: (result: PrStatus | Error) => void;
} => {
  const queue: (PrStatus | Error)[] = [];
  const calls: PrRef[] = [];
  return {
    calls,
    push: (result) => queue.push(result),
    fetchStatus: async (ref) => {
      calls.push(ref);
      const next = queue.shift();
      if (next instanceof Error) throw next;
      if (!next) throw new Error("queuedFetch: no response queued");
      return next;
    },
  };
};

const enableTimers = (t: TestContext): void => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
};

void test("status() reports untracked as unchanged", () => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  assert.deepEqual(poller.status(REF), { changed: false, headMoved: false, updatedAt: "" });
  poller.stop();
});

void test("a poll that finds new headRefOid reports both changed and headMoved", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  poller.track(REF, { headOid: "aaa", updatedAt: "2026-01-01T00:00:00Z" });

  push({ headOid: "bbb", updatedAt: "2026-01-01T00:05:00Z" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(poller.status(REF), {
    changed: true,
    headMoved: true,
    updatedAt: "2026-01-01T00:05:00Z",
  });
  poller.stop();
});

void test("a poll that only moves updatedAt reports changed but not headMoved", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  poller.track(REF, { headOid: "aaa", updatedAt: "2026-01-01T00:00:00Z" });

  push({ headOid: "aaa", updatedAt: "2026-01-01T00:05:00Z" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(poller.status(REF), {
    changed: true,
    headMoved: false,
    updatedAt: "2026-01-01T00:05:00Z",
  });
  poller.stop();
});

void test("an idle PR (no track() within idleMs) skips the gh call entirely", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls, push } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000, idleMs: 5000 });
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  // 6s pass with no further access — well past the 5s idle window.
  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(6000);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(calls, [], "no gh call for an idle PR");
  assert.deepEqual(poller.status(REF), { changed: false, headMoved: false, updatedAt: "t0" });
  poller.stop();
});

void test("touching (re-track with the same baseline) keeps a PR hot", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls, push } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000, idleMs: 5000 });
  const baseline = { headOid: "aaa", updatedAt: "t0" };
  poller.track(REF, baseline);

  // Access again just before the idle window would lapse, every 4s, for 12s —
  // never idle, so every tick's poll actually fires.
  push({ headOid: "aaa", updatedAt: "t0" });
  push({ headOid: "aaa", updatedAt: "t0" });
  push({ headOid: "aaa", updatedAt: "t0" });
  t.mock.timers.tick(4000);
  poller.track(REF, baseline);
  t.mock.timers.tick(4000);
  poller.track(REF, baseline);
  t.mock.timers.tick(4000);
  await Promise.resolve();
  await Promise.resolve();

  assert.ok(calls.length >= 3, `expected several polls while hot, got ${calls.length}`);
  poller.stop();
});

void test("track() with a fresh baseline (refresh rebuild) resets any detected drift", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.status(REF).changed, true, "drift detected before the refresh");

  // The refresh rebuilds the session at the new head — the route re-tracks
  // with that as the fresh baseline, and the badge must clear.
  poller.track(REF, { headOid: "bbb", updatedAt: "t1" });
  assert.deepEqual(poller.status(REF), { changed: false, headMoved: false, updatedAt: "t1" });
  poller.stop();
});

void test("re-tracking with the SAME baseline never clears drift already detected", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  const baseline = { headOid: "aaa", updatedAt: "t0" };
  poller.track(REF, baseline);

  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.status(REF).changed, true);

  // A plain page-load hitting any PR-scoped route re-tracks with the SAME
  // (still-stale) baseline — must only mark hot, not erase the badge.
  poller.track(REF, baseline);
  assert.equal(poller.status(REF).changed, true, "still changed after a same-baseline re-track");
  poller.stop();
});

/* ------------------------------------------------- acknowledgeOwnUpdate */

void test("acknowledgeOwnUpdate on an unchanged PR keeps status changed:false", () => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  // A published mutation (reply, resolve, conversation comment, submit)
  // bumps the PR's real `updatedAt`; the route refetches and acknowledges
  // it so the poller's next tick never flags the user's own action.
  poller.acknowledgeOwnUpdate(REF, "t1-self");
  assert.deepEqual(poller.status(REF), {
    changed: false,
    headMoved: false,
    updatedAt: "t1-self",
  });
  poller.stop();
});

void test("acknowledgeOwnUpdate is a no-op for an untracked ref", () => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  assert.doesNotThrow(() => poller.acknowledgeOwnUpdate(REF, "t1"));
  assert.deepEqual(poller.status(REF), { changed: false, headMoved: false, updatedAt: "" });
  poller.stop();
});

void test("acknowledgeOwnUpdate advances updatedAt but leaves pre-existing headMoved drift intact", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  // Real, unrelated upstream activity: new commits land before the user's
  // own action.
  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(poller.status(REF), { changed: true, headMoved: true, updatedAt: "t1" });

  // The user replies to a thread; the route refetches (now "t2-self", head
  // still "bbb" from the genuine push above) and acknowledges it.
  poller.acknowledgeOwnUpdate(REF, "t2-self");
  assert.deepEqual(
    poller.status(REF),
    { changed: true, headMoved: true, updatedAt: "t2-self" },
    "the pre-existing head-move drift must survive the self-caused updatedAt bump",
  );
  poller.stop();
});

void test("a gh failure never throws and status keeps the last known-good value", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const logs: string[] = [];
  const poller = createPoller({ fetchStatus, intervalMs: 1000, log: (m) => logs.push(m) });
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  push(new Error("gh: rate limited"));
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(
    poller.status(REF),
    { changed: false, headMoved: false, updatedAt: "t0" },
    "a failed poll leaves the baseline as the last known-good status",
  );
  assert.equal(logs.length, 1, "the failure is logged once");
  poller.stop();
});

void test("a failure streak logs only once, not on every retry", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const logs: string[] = [];
  const poller = createPoller({ fetchStatus, intervalMs: 1000, log: (m) => logs.push(m) });
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  push(new Error("boom"));
  push(new Error("boom"));
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(logs.length, 1);

  // A later success clears the streak, so a subsequent failure logs again.
  push({ headOid: "aaa", updatedAt: "t0" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  push(new Error("boom again"));
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(logs.length, 2);
  poller.stop();
});

void test("stop() clears every interval — no further gh calls after it", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls, push } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });
  poller.stop();

  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.deepEqual(calls, []);
});
