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

/* ------------------------------------------------------------------ touch */

void test("touch() seeds an untracked ref exactly like track()", () => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  poller.touch(REF, { headOid: "aaa", updatedAt: "t0" });
  assert.deepEqual(poller.status(REF), { changed: false, headMoved: false, updatedAt: "t0" });
  poller.stop();
});

void test("touch() on an already-tracked ref NEVER resets, even when its baseline differs", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  // Real upstream drift, observed by a genuine poll tick.
  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.status(REF).changed, true);

  // A plain request's `touch`, recomputing the OLD session-derived baseline
  // (the exact shape `acknowledgeOwnUpdate` diverges from) — must not erase
  // the drift `track` itself would (wrongly) clear here.
  poller.touch(REF, { headOid: "aaa", updatedAt: "t0" });
  assert.equal(poller.status(REF).changed, true, "touch never resets an already-tracked ref");
  poller.stop();
});

void test("touch() preserves checks/reviewers acknowledgeOwnUpdate just advanced, unlike track()", () => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  poller.track(REF, {
    headOid: "aaa",
    updatedAt: "t0",
    checks: { overall: "failure", checks: [] },
    reviewers: [],
  });

  // A re-request-review mutation's acknowledgeOwnUpdate: fresher checks and
  // a newer `updatedAt`, head unchanged.
  poller.acknowledgeOwnUpdate(REF, "t1-self", {
    checks: { overall: "none", checks: [] },
    reviewers: [{ login: "alice", state: "REQUESTED", reviewedCommitOid: null, stale: false }],
  });

  // The VERY NEXT request's `touch`, recomputing checks off the session's
  // own (unchanged, pre-mutation) fields — must not clobber the fresher view.
  poller.touch(REF, {
    headOid: "aaa",
    updatedAt: "t0",
    checks: { overall: "failure", checks: [] },
    reviewers: [],
  });
  assert.deepEqual(poller.checks(REF), {
    checks: { overall: "none", checks: [] },
    reviewers: [{ login: "alice", state: "REQUESTED", reviewedCommitOid: null, stale: false }],
  });
  poller.stop();
});

void test("touch() only bumps last-access — an idle-then-touched PR still isn't repolled early", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000, idleMs: 2000 });
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  t.mock.timers.tick(2500); // past idleMs since the last (track) access
  poller.touch(REF, { headOid: "aaa", updatedAt: "t0" }); // bumps lastAccess
  await Promise.resolve();
  t.mock.timers.tick(1000); // one more interval tick, now within idleMs of the touch
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.length, 1, "the tick right after touch() polls — it's no longer idle");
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

/* -------------------------------------------------------------- checks() */

void test("checks() reports an empty rollup and no reviewers for an untracked ref", () => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  assert.deepEqual(poller.checks(REF), { checks: { overall: "none", checks: [] }, reviewers: [] });
  poller.stop();
});

void test("checks() reflects the checks/reviewers a fresh track() baseline seeds", () => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  const checks = { overall: "success" as const, checks: [] };
  const reviewers = [
    { login: "alice", state: "APPROVED" as const, reviewedCommitOid: "a", stale: false },
  ];
  poller.track(REF, { headOid: "aaa", updatedAt: "t0", checks, reviewers });
  assert.deepEqual(poller.checks(REF), { checks, reviewers });
  poller.stop();
});

void test("checks() picks up a poll tick's fresher rollup — the SAME poll loop status() reads", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  poller.track(REF, {
    headOid: "aaa",
    updatedAt: "t0",
    checks: { overall: "running", checks: [] },
    reviewers: [],
  });

  push({
    headOid: "aaa",
    updatedAt: "t0",
    checks: { overall: "success", checks: [] },
    reviewers: [{ login: "bob", state: "REQUESTED", reviewedCommitOid: null, stale: false }],
  });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(poller.checks(REF), {
    checks: { overall: "success", checks: [] },
    reviewers: [{ login: "bob", state: "REQUESTED", reviewedCommitOid: null, stale: false }],
  });
  poller.stop();
});

void test("acknowledgeOwnUpdate's extra checks/reviewers overwrite the poller's own view immediately", () => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });
  assert.deepEqual(poller.checks(REF), { checks: { overall: "none", checks: [] }, reviewers: [] });

  // A re-request-review route refetches and hands the fresh view straight
  // to acknowledgeOwnUpdate, so the strip updates without waiting on the
  // next 60s tick.
  poller.acknowledgeOwnUpdate(REF, "t1-self", {
    checks: { overall: "none", checks: [] },
    reviewers: [{ login: "alice", state: "REQUESTED", reviewedCommitOid: null, stale: false }],
  });
  assert.deepEqual(poller.checks(REF), {
    checks: { overall: "none", checks: [] },
    reviewers: [{ login: "alice", state: "REQUESTED", reviewedCommitOid: null, stale: false }],
  });
  poller.stop();
});

void test("acknowledgeOwnUpdate without extra leaves the poller's existing checks/reviewers untouched", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  push({
    headOid: "aaa",
    updatedAt: "t0",
    checks: { overall: "failure", checks: [] },
    reviewers: [],
  });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.checks(REF).checks.overall, "failure");

  // A plain reply/resolve/etc acknowledgement (no checks/reviewers payload)
  // must not clobber what the poll loop already observed.
  poller.acknowledgeOwnUpdate(REF, "t1-self");
  assert.equal(poller.checks(REF).checks.overall, "failure");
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

/* --------------------------------------------------------- currentHeadOid */

void test("currentHeadOid answers from a fresh observation without a gh call", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  // track() observes the just-built session's status — fresh right now.
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  assert.equal(await poller.currentHeadOid(REF), "aaa");
  assert.deepEqual(calls, [], "the viewed-sync head check must ride the fresh observation");
  poller.stop();
});

void test("currentHeadOid past the poll interval fetches directly and refreshes the observation", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls, push } = queuedFetch();
  // idleMs below intervalMs: the interval tick at 1000 finds the PR idle and
  // skips its gh call, so the only fetch below is currentHeadOid's own.
  const poller = createPoller({ fetchStatus, intervalMs: 1000, idleMs: 500 });
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });
  t.mock.timers.tick(1500);
  await Promise.resolve();

  push({ headOid: "bbb", updatedAt: "t1" });
  assert.equal(await poller.currentHeadOid(REF), "bbb");
  assert.equal(calls.length, 1, "one direct fetch once the observation went stale");

  // The direct fetch refreshed the tracked observation: an immediate second
  // check is free again, and the drift it saw feeds the refresh badge.
  assert.equal(await poller.currentHeadOid(REF), "bbb");
  assert.equal(calls.length, 1, "the refreshed observation serves the follow-up check");
  assert.equal(poller.status(REF).headMoved, true);
  poller.stop();
});

void test("concurrent currentHeadOid calls single-flight one direct fetch", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls, push } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000, idleMs: 500 });
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });
  t.mock.timers.tick(1500); // observation now stale (and the tick's poll skipped as idle)
  await Promise.resolve();

  // Two batches dispatching close together must share one gh call — and
  // therefore one answer, so their verifications can't interleave.
  push({ headOid: "bbb", updatedAt: "t1" });
  const [first, second] = await Promise.all([
    poller.currentHeadOid(REF),
    poller.currentHeadOid(REF),
  ]);
  assert.equal(first, "bbb");
  assert.equal(second, "bbb");
  assert.equal(calls.length, 1, "the concurrent checks shared a single fetch");
  poller.stop();
});

void test("currentHeadOid for an untracked ref fetches directly", async () => {
  const { fetchStatus, calls, push } = queuedFetch();
  const poller = createPoller({ fetchStatus, intervalMs: 1000 });
  push({ headOid: "ccc", updatedAt: "t0" });
  assert.equal(await poller.currentHeadOid(REF), "ccc");
  assert.equal(calls.length, 1);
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
