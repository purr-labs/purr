// The refresh-indicator poller: hot/idle scheduling, baseline tracking
// across a fresh open and a post-refresh rebuild, and resilience to a
// failing `gh` call. Fake timers (`node:test`'s `mock.timers`, faking both
// `setInterval` and `Date`) drive the clock deterministically instead of a
// real 60s wait.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";

import {
  createPoller,
  diffStatus,
  pruneEvents,
  MAX_ACTIVITY_EVENTS,
  ACTIVITY_EVENT_TTL_MS,
  type OwnMergeState,
} from "../src/poller.ts";
import type { PrStatus, QueueObservation } from "../src/poller.ts";
import { PR_STATUS_FIELDS } from "../src/github.ts";
import type { PrRef } from "../src/sessions.ts";
import type {
  PrActivityEvent,
  PrLifecyclePayload,
  ReviewerStatusPayload,
  ReviewStatePayload,
} from "@purr/api-types";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { signedInAccount } from "./helpers/signedInAccount.ts";

/** An empty, all-`none` review state — these tests only care about
 * checks/review/lifecycle as OPAQUE payloads the poller passes through
 * untouched, never re-derived, so a minimal placeholder is enough. */
const emptyReview: ReviewStatePayload = {
  decision: "none",
  githubDecision: null,
  reviewRequired: false,
  approvedBy: [],
  changesRequestedBy: [],
  commentedBy: [],
  dismissed: [],
  awaiting: [],
  latest: null,
  reviewers: [],
};

const reviewWith = (reviewers: ReviewerStatusPayload[]): ReviewStatePayload => ({
  ...emptyReview,
  reviewers,
});

const emptyLifecycle: PrLifecyclePayload = { merged: null, closedAt: null };

const requested = (login: string): ReviewerStatusPayload => ({
  login,
  state: "REQUESTED",
  reviewedCommitOid: null,
  stale: false,
  submittedAt: null,
});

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

const checksWithoutStamp = (checks: ReturnType<ReturnType<typeof createPoller>["checks"]>) => {
  const { stamp: _stamp, ...data } = checks;
  return data;
};

const enableTimers = (t: TestContext): void => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
};

void test("status() reports untracked as unchanged", (t) => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  assert.deepEqual(poller.status(REF), {
    changed: false,
    headMoved: false,
    baseMoved: false,
    updatedAt: "",
  });
});

void test("a poll that only retargets the base reports both changed and baseMoved, not headMoved", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0", baseRefName: "layer-1" });

  push({ headOid: "aaa", updatedAt: "t0", baseRefName: "main" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(poller.status(REF), {
    changed: true,
    headMoved: false,
    baseMoved: true,
    updatedAt: "t0",
  });
});

void test("a head move AND a base retarget in the same poll both flip status()", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0", baseRefName: "layer-1" });

  push({ headOid: "bbb", updatedAt: "t1", baseRefName: "main" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(poller.status(REF), {
    changed: true,
    headMoved: true,
    baseMoved: true,
    updatedAt: "t1",
  });
});

void test("a poll that finds new headRefOid reports both changed and headMoved", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "2026-01-01T00:00:00Z" });

  push({ headOid: "bbb", updatedAt: "2026-01-01T00:05:00Z" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(poller.status(REF), {
    changed: true,
    headMoved: true,
    baseMoved: false,
    updatedAt: "2026-01-01T00:05:00Z",
  });
});

void test("a poll that only moves updatedAt reports changed but not headMoved", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "2026-01-01T00:00:00Z" });

  push({ headOid: "aaa", updatedAt: "2026-01-01T00:05:00Z" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(poller.status(REF), {
    changed: true,
    headMoved: false,
    baseMoved: false,
    updatedAt: "2026-01-01T00:05:00Z",
  });
});

void test("an idle PR (no track() within idleMs) skips the gh call entirely", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls, push } = queuedFetch();
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus,
    intervalMs: 1000,
    idleMs: 5000,
  });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  // 6s pass with no further access — well past the 5s idle window.
  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(6000);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(calls, [], "no gh call for an idle PR");
  assert.deepEqual(poller.status(REF), {
    changed: false,
    headMoved: false,
    baseMoved: false,
    updatedAt: "t0",
  });
});

void test("touching (re-track with the same baseline) keeps a PR hot", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls, push } = queuedFetch();
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus,
    intervalMs: 1000,
    idleMs: 5000,
  });
  t.after(() => poller.stop());
  const baseline = { headOid: "aaa", updatedAt: "t0" };
  poller.track(REF, baseline);

  // Access again just before the 5s idle window lapses (every 4s, for 12s total)
  // Settle each interval's async poll so flights do not overlap.
  for (let sec = 1; sec <= 12; sec++) {
    push({ headOid: "aaa", updatedAt: "t0" });
    t.mock.timers.tick(1000);
    await Promise.resolve();
    await Promise.resolve();
    if (sec % 4 === 0) {
      poller.track(REF, baseline);
    }
  }

  assert.equal(calls.length, 12, "polled every second across 12s because re-track kept it hot");
});

void test("track() with a fresh baseline (refresh rebuild) resets any detected drift", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.status(REF).changed, true, "drift detected before the refresh");

  // The refresh rebuilds the session at the new head — the route re-tracks
  // with that as the fresh baseline, and the badge must clear.
  poller.track(REF, { headOid: "bbb", updatedAt: "t1" });
  assert.deepEqual(poller.status(REF), {
    changed: false,
    headMoved: false,
    baseMoved: false,
    updatedAt: "t1",
  });
});

void test("re-tracking with the SAME baseline never clears drift already detected", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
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
});

/* ------------------------------------------------------------------ touch */

void test("touch() seeds an untracked ref exactly like track()", (t) => {
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  push({ headOid: "aaa", updatedAt: "t0" }); // the first-seen check
  poller.touch(REF, { headOid: "aaa", updatedAt: "t0" });
  assert.deepEqual(poller.status(REF), {
    changed: false,
    headMoved: false,
    baseMoved: false,
    updatedAt: "t0",
  });
});

/**
 * A first-seen ref's baseline can be a snapshot from an earlier run (the
 * session cache restores the session on open), so `touch` checks GitHub at
 * once instead of a whole interval later, and `settled` lets the status
 * route answer from that check rather than from the snapshot.
 */
/** A `fetchStatus` answer held until the test resolves (or rejects) it. */
const heldFetch = (): PromiseWithResolvers<PrStatus> => Promise.withResolvers<PrStatus>();

/** Whether `promise` has settled once the microtask queue has drained. */
const isSettled = async (promise: Promise<unknown>): Promise<boolean> => {
  let settled = false;
  void promise.then(() => (settled = true));
  for (let i = 0; i < 10; i++) await Promise.resolve();
  return settled;
};

void test("touch() on a first-seen ref polls at once, and settled() waits for it", async (t) => {
  enableTimers(t);
  const first = heldFetch();
  const calls: PrRef[] = [];
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: (ref) => {
      calls.push(ref);
      return first.promise;
    },
    intervalMs: 60_000,
  });
  t.after(() => poller.stop());

  poller.touch(REF, { headOid: "aaa", updatedAt: "t0" });
  assert.equal(calls.length, 1, "no interval wait before the first check");
  const settled = poller.settled(REF);
  assert.equal(await isSettled(settled), false, "waits while the check is out");

  first.resolve({ headOid: "bbb", updatedAt: "t1" });
  await settled;
  assert.deepEqual(poller.status(REF), {
    changed: true,
    headMoved: true,
    baseMoved: false,
    updatedAt: "t1",
  });
  assert.equal(poller.activity(REF).events[0]?.type, "commits");

  // An already-tracked ref costs no extra check.
  poller.touch(REF, { headOid: "aaa", updatedAt: "t0" });
  assert.equal(calls.length, 1);
});

void test("settled() is released by a failed first check", async (t) => {
  const first = heldFetch();
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: () => first.promise,
    log: () => {},
  });
  t.after(() => poller.stop());
  poller.touch(REF, { headOid: "aaa", updatedAt: "t0" });
  first.reject(new Error("offline"));
  await poller.settled(REF);
  assert.equal(poller.status(REF).changed, false);
});

void test("settled() is released by a later tick when the first check hangs", async (t) => {
  enableTimers(t);
  const first = heldFetch();
  let calls = 0;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: () => {
      calls += 1;
      return calls === 1 ? first.promise : Promise.resolve({ headOid: "bbb", updatedAt: "t1" });
    },
    intervalMs: 60_000,
  });
  t.after(() => poller.stop());
  poller.touch(REF, { headOid: "aaa", updatedAt: "t0" });
  const settled = poller.settled(REF);

  t.mock.timers.tick(60_000);
  assert.equal(await isSettled(settled), true);
  assert.equal(poller.status(REF).headMoved, true);
});

void test("settled() does not wait on the onPoll hook", async (t) => {
  const hook = heldFetch();
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ headOid: "bbb", updatedAt: "t1" }),
    onPoll: async () => {
      await hook.promise;
    },
  });
  t.after(() => poller.stop());
  poller.touch(REF, { headOid: "aaa", updatedAt: "t0" });
  assert.equal(await isSettled(poller.settled(REF)), true);
  assert.equal(poller.status(REF).headMoved, true);
  hook.resolve({ headOid: "bbb", updatedAt: "t1" });
});

void test("settled() gives up after settleTimeoutMs, leaving the snapshot", async (t) => {
  const first = heldFetch();
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: () => first.promise,
    settleTimeoutMs: 20,
  });
  t.after(() => poller.stop());
  poller.touch(REF, { headOid: "aaa", updatedAt: "t0" });
  await poller.settled(REF);
  assert.equal(poller.status(REF).changed, false);
  first.resolve({ headOid: "aaa", updatedAt: "t0" });
});

void test("a first check that straddles an own mutation never undoes its acknowledgement", async (t) => {
  enableTimers(t);
  const first = heldFetch();
  const before = { headOid: "aaa", updatedAt: "t0", prState: "OPEN" as const, isDraft: false };
  const after = { ...before, updatedAt: "t1", prState: "MERGED" as const };
  let calls = 0;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: () => {
      calls += 1;
      return calls === 1 ? first.promise : Promise.resolve(after);
    },
    intervalMs: 60_000,
    mergesInFlight: new Set(["o/r#1"]),
  });
  t.after(() => poller.stop());
  poller.touch(REF, before);

  // purr's own merge lands while the first check (sent before it) is out.
  poller.beginOwnMutation(REF);
  await poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    ...before,
    updatedAt: "t1",
    prState: "MERGED",
  });
  poller.endOwnMutation(REF);
  first.resolve(before);
  await poller.settled(REF);
  assert.equal(poller.checks(REF).prState, "MERGED");
  assert.equal(poller.status(REF).updatedAt, "t1");

  // Nor does the next tick report the user's own merge as upstream activity.
  t.mock.timers.tick(60_000);
  await isSettled(Promise.resolve());
  assert.deepEqual(poller.activity(REF).events, []);
});

void test("settled() resolves at once for an untracked ref, and for a track() seed", async (t) => {
  const { fetchStatus, calls } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 60_000 });
  t.after(() => poller.stop());
  await poller.settled(REF);
  // `track` seeds off a session just built from GitHub: nothing to re-check.
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });
  await poller.settled(REF);
  assert.equal(calls.length, 0);
});

void test("touch() on an already-tracked ref NEVER resets, even when its baseline differs", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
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
});

void test("touch() preserves checks/review acknowledgeOwnUpdate just advanced, unlike track()", (t) => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, {
    headOid: "aaa",
    updatedAt: "t0",
    checks: { overall: "failure", checks: [] },
    review: emptyReview,
    lifecycle: emptyLifecycle,
  });

  // A re-request-review mutation's acknowledgeOwnUpdate: fresher checks and
  // a newer `updatedAt`, head unchanged.
  void poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    headOid: "aaa",
    updatedAt: "t1-self",
    checks: { overall: "none", checks: [] },
    review: reviewWith([requested("alice")]),
    lifecycle: emptyLifecycle,
  });

  // The VERY NEXT request's `touch`, recomputing checks off the session's
  // own (unchanged, pre-mutation) fields — must not clobber the fresher view.
  poller.touch(REF, {
    headOid: "aaa",
    updatedAt: "t0",
    checks: { overall: "failure", checks: [] },
    review: emptyReview,
    lifecycle: emptyLifecycle,
  });
  assert.deepEqual(checksWithoutStamp(poller.checks(REF)), {
    headOid: "aaa",
    checks: { overall: "none", checks: [] },
    review: reviewWith([requested("alice")]),
    lifecycle: emptyLifecycle,
  });
});

void test("touch() only bumps last-access — an idle-then-touched PR still isn't repolled early", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls } = queuedFetch();
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus,
    intervalMs: 1000,
    idleMs: 2000,
  });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  t.mock.timers.tick(2500); // past idleMs since the last (track) access
  poller.touch(REF, { headOid: "aaa", updatedAt: "t0" }); // bumps lastAccess
  await Promise.resolve();
  t.mock.timers.tick(1000); // one more interval tick, now within idleMs of the touch
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.length, 1, "the tick right after touch() polls — it's no longer idle");
});

/* ------------------------------------------------- acknowledgeOwnUpdate */

void test("acknowledgeOwnUpdate on an unchanged PR keeps status changed:false", (t) => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  // A published mutation (reply, resolve, conversation comment, submit)
  // bumps the PR's real `updatedAt`; the route refetches and acknowledges
  // it so the poller's next tick never flags the user's own action.
  void poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    headOid: "aaa",
    updatedAt: "t1-self",
  });
  assert.deepEqual(poller.status(REF), {
    changed: false,
    headMoved: false,
    baseMoved: false,
    updatedAt: "t1-self",
  });
});

void test("acknowledgeOwnUpdate is a no-op for an untracked ref", (t) => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  assert.doesNotThrow(() => {
    void poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
      headOid: "aaa",
      updatedAt: "t1",
    });
  });
  assert.deepEqual(poller.status(REF), {
    changed: false,
    headMoved: false,
    baseMoved: false,
    updatedAt: "",
  });
});

void test("acknowledgeOwnUpdate advances updatedAt but leaves pre-existing headMoved drift intact", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  // Real, unrelated upstream activity: new commits land before the user's
  // own action.
  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(poller.status(REF), {
    changed: true,
    headMoved: true,
    baseMoved: false,
    updatedAt: "t1",
  });

  // The user replies to a thread; the route refetches (now "t2-self", head
  // still "bbb" from the genuine push above) and acknowledges it.
  await poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    headOid: "bbb",
    updatedAt: "t2-self",
  });
  assert.deepEqual(
    poller.status(REF),
    { changed: true, headMoved: true, baseMoved: false, updatedAt: "t2-self" },
    "the pre-existing head-move drift must survive the self-caused updatedAt bump",
  );
});

/* -------------------------------------------------------------- checks() */

void test("checks() reports an empty rollup and no reviewers for an untracked ref", (t) => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  assert.deepEqual(checksWithoutStamp(poller.checks(REF)), {
    checks: { overall: "none", checks: [] },
    review: emptyReview,
    lifecycle: emptyLifecycle,
  });
});

void test("checks() reflects the checks/review a fresh track() baseline seeds", (t) => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  const checks = { overall: "success" as const, checks: [] };
  const review = reviewWith([
    {
      login: "alice",
      state: "APPROVED",
      reviewedCommitOid: "a",
      stale: false,
      submittedAt: null,
    },
  ]);
  poller.track(REF, { headOid: "aaa", updatedAt: "t0", checks, review, lifecycle: emptyLifecycle });
  assert.deepEqual(checksWithoutStamp(poller.checks(REF)), {
    checks,
    review,
    lifecycle: emptyLifecycle,
    headOid: "aaa",
  });
});

void test("checks() picks up a poll tick's fresher rollup — the SAME poll loop status() reads", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, {
    headOid: "aaa",
    updatedAt: "t0",
    checks: { overall: "running", checks: [] },
    review: emptyReview,
    lifecycle: emptyLifecycle,
  });

  push({
    headOid: "aaa",
    updatedAt: "t0",
    checks: { overall: "success", checks: [] },
    review: reviewWith([requested("bob")]),
    lifecycle: emptyLifecycle,
  });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(checksWithoutStamp(poller.checks(REF)), {
    headOid: "aaa",
    checks: { overall: "success", checks: [] },
    review: reviewWith([requested("bob")]),
    lifecycle: emptyLifecycle,
  });
});

void test("acknowledgeOwnUpdate's checks/review update the poller's status record immediately", (t) => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });
  assert.deepEqual(checksWithoutStamp(poller.checks(REF)), {
    headOid: "aaa",
    checks: { overall: "none", checks: [] },
    review: emptyReview,
    lifecycle: emptyLifecycle,
  });

  // A re-request-review route refetches and hands the fresh view straight
  // to acknowledgeOwnUpdate, so the pill updates without waiting on the
  // next 60s tick.
  void poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    headOid: "aaa",
    updatedAt: "t1-self",
    checks: { overall: "none", checks: [] },
    review: reviewWith([requested("alice")]),
    lifecycle: emptyLifecycle,
  });
  assert.deepEqual(checksWithoutStamp(poller.checks(REF)), {
    headOid: "aaa",
    checks: { overall: "none", checks: [] },
    review: reviewWith([requested("alice")]),
    lifecycle: emptyLifecycle,
  });
});

void test("acknowledgeOwnUpdate preserving checks/review leaves the poller's existing status record untouched", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  push({
    headOid: "aaa",
    updatedAt: "t0",
    checks: { overall: "failure", checks: [] },
    review: emptyReview,
    lifecycle: emptyLifecycle,
  });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.checks(REF).checks.overall, "failure");

  // A plain reply/resolve/etc acknowledgement supplying the current snapshot
  // must not clobber what the poll loop already observed.
  const current = poller.checks(REF);
  await poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    headOid: "aaa",
    updatedAt: "t1-self",
    checks: current.checks,
    review: current.review,
    lifecycle: current.lifecycle,
  });
  assert.equal(poller.checks(REF).checks.overall, "failure");
});

void test("a gh failure never throws and status keeps the last known-good value", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const logs: string[] = [];
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus,
    intervalMs: 1000,
    log: (m) => logs.push(m),
  });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  push(new Error("gh: rate limited"));
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(
    poller.status(REF),
    { changed: false, headMoved: false, baseMoved: false, updatedAt: "t0" },
    "a failed poll leaves the baseline as the last known-good status",
  );
  assert.equal(logs.length, 1, "the failure is logged once");
});

void test("a failure streak logs only once, not on every retry", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const logs: string[] = [];
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus,
    intervalMs: 1000,
    log: (m) => logs.push(m),
  });
  t.after(() => poller.stop());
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
});

/* --------------------------------------------------------- currentHeadOid */

void test("currentHeadOid answers from a fresh observation without a gh call", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  // track() observes the just-built session's status — fresh right now.
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  assert.equal(await poller.currentHeadOid(REF), "aaa");
  assert.deepEqual(calls, [], "the viewed-sync head check must ride the fresh observation");
});

void test("currentHeadOid past the poll interval fetches directly and refreshes the observation", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls, push } = queuedFetch();
  // idleMs below intervalMs: the interval tick at 1000 finds the PR idle and
  // skips its gh call, so the only fetch below is currentHeadOid's own.
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus,
    intervalMs: 1000,
    idleMs: 500,
  });
  t.after(() => poller.stop());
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
});

void test("concurrent currentHeadOid calls single-flight one direct fetch", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls, push } = queuedFetch();
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus,
    intervalMs: 1000,
    idleMs: 500,
  });
  t.after(() => poller.stop());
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
});

void test("currentHeadOid for an untracked ref fetches directly", async (t) => {
  const { fetchStatus, calls, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  push({ headOid: "ccc", updatedAt: "t0" });
  assert.equal(await poller.currentHeadOid(REF), "ccc");
  assert.equal(calls.length, 1);
});

void test("stop() clears every interval — no further gh calls after it", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });
  poller.stop();

  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.deepEqual(calls, []);
});

/* ------------------------------------------------------------- diffStatus */

const BASE: PrStatus = {
  headOid: "aaa",
  updatedAt: "2026-01-01T00:00:00.000Z",
  checks: { overall: "none", checks: [] },
  review: emptyReview,
  prState: "OPEN",
  isDraft: false,
};

/** A reviewer literal for `diffStatus` tests — these only care about
 * `login`/`state` (the fields `diffStatus` itself diffs), so the rest is a
 * fixed, uninteresting fill. */
const diffReviewer = (
  login: string,
  state: ReviewerStatusPayload["state"],
): ReviewerStatusPayload => ({
  login,
  state,
  reviewedCommitOid: state === "REQUESTED" ? null : "aaa",
  stale: false,
  submittedAt: null,
});

const AT = "2026-01-01T00:05:00.000Z";

void test("diffStatus: a moved headOid produces exactly one commits event", () => {
  const next: PrStatus = { ...BASE, headOid: "bbb" };
  assert.deepEqual(diffStatus(BASE, next, AT), [
    { type: "commits", at: AT, from: "aaa", to: "bbb" },
  ]);
});

void test("diffStatus: a force-push (same commit count, new head) reads exactly like an ordinary push", () => {
  // The poller only ever sees `headRefOid` — it cannot tell a fast-forward
  // push apart from a force-push that happens to keep the same commit
  // count; both produce the identical `commits` event off that one field.
  const next: PrStatus = { ...BASE, headOid: "ccc" };
  assert.deepEqual(diffStatus(BASE, next, AT), [
    { type: "commits", at: AT, from: "aaa", to: "ccc" },
  ]);
});

void test("diffStatus: a newly-submitted review produces a review event", () => {
  const prev: PrStatus = { ...BASE, review: reviewWith([]) };
  const next: PrStatus = {
    ...BASE,
    review: reviewWith([diffReviewer("carol", "CHANGES_REQUESTED")]),
  };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "review", at: AT, login: "carol", state: "CHANGES_REQUESTED" },
  ]);
});

void test("diffStatus: a review changing from one submitted state to another still counts as a new review", () => {
  const prev: PrStatus = {
    ...BASE,
    review: reviewWith([diffReviewer("carol", "COMMENTED")]),
  };
  const next: PrStatus = {
    ...BASE,
    review: reviewWith([diffReviewer("carol", "APPROVED")]),
  };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "review", at: AT, login: "carol", state: "APPROVED" },
  ]);
});

void test("diffStatus: the SAME review state repeated across polls produces no event", () => {
  const same: PrStatus = {
    ...BASE,
    review: reviewWith([diffReviewer("carol", "APPROVED")]),
  };
  assert.deepEqual(diffStatus(same, same, AT), []);
});

void test("diffStatus: a fresh review request produces a review_requested event", () => {
  const prev: PrStatus = { ...BASE, review: reviewWith([]) };
  const next: PrStatus = {
    ...BASE,
    review: reviewWith([diffReviewer("alice", "REQUESTED")]),
  };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "review_requested", at: AT, login: "alice" },
  ]);
});

void test("diffStatus: re-requesting a reviewer who already had a submitted review is a request, not a review", () => {
  const prev: PrStatus = {
    ...BASE,
    review: reviewWith([diffReviewer("alice", "APPROVED")]),
  };
  const next: PrStatus = {
    ...BASE,
    review: reviewWith([diffReviewer("alice", "REQUESTED")]),
  };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "review_requested", at: AT, login: "alice" },
  ]);
});

void test("diffStatus: checks flipping running to failure produces a checks event", () => {
  const prev: PrStatus = { ...BASE, checks: { overall: "running", checks: [] } };
  const next: PrStatus = { ...BASE, checks: { overall: "failure", checks: [] } };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "checks", at: AT, from: "running", to: "failure" },
  ]);
});

void test("diffStatus: checks flipping to success produces a checks event", () => {
  const prev: PrStatus = { ...BASE, checks: { overall: "running", checks: [] } };
  const next: PrStatus = { ...BASE, checks: { overall: "success", checks: [] } };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "checks", at: AT, from: "running", to: "success" },
  ]);
});

void test("diffStatus: a state change (OPEN to MERGED) produces a state event", () => {
  const prev: PrStatus = { ...BASE, prState: "OPEN" };
  const next: PrStatus = { ...BASE, prState: "MERGED" };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "state", at: AT, from: "OPEN", to: "MERGED" },
  ]);
});

void test("diffStatus: closing a PR produces a state event", () => {
  const prev: PrStatus = { ...BASE, prState: "OPEN" };
  const next: PrStatus = { ...BASE, prState: "CLOSED" };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "state", at: AT, from: "OPEN", to: "CLOSED" },
  ]);
});

void test("diffStatus: draft flipping to ready produces a state event", () => {
  const prev: PrStatus = { ...BASE, isDraft: true };
  const next: PrStatus = { ...BASE, isDraft: false };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "state", at: AT, from: "draft", to: "ready" },
  ]);
});

void test("diffStatus: prState and isDraft both flipping produces two state events", () => {
  const prev: PrStatus = { ...BASE, prState: "OPEN", isDraft: true };
  const next: PrStatus = { ...BASE, prState: "MERGED", isDraft: false };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "state", at: AT, from: "OPEN", to: "MERGED" },
    { type: "state", at: AT, from: "draft", to: "ready" },
  ]);
});

void test("diffStatus: an unexplained updatedAt move produces a generic activity event", () => {
  const prev: PrStatus = { ...BASE, updatedAt: "2026-01-01T00:00:00.000Z" };
  const next: PrStatus = { ...BASE, updatedAt: "2026-01-01T00:05:00.000Z" };
  assert.deepEqual(diffStatus(prev, next, AT), [{ type: "activity", at: AT }]);
});

void test("diffStatus: an updatedAt move that a head move already explains produces no extra activity event", () => {
  const prev: PrStatus = { ...BASE, headOid: "aaa", updatedAt: "2026-01-01T00:00:00.000Z" };
  const next: PrStatus = { ...BASE, headOid: "bbb", updatedAt: "2026-01-01T00:05:00.000Z" };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "commits", at: AT, from: "aaa", to: "bbb" },
  ]);
});

void test("diffStatus: identical consecutive snapshots produce no events (idempotent)", () => {
  const first = diffStatus(BASE, BASE, AT);
  assert.deepEqual(first, []);
  // Diffing the SAME pair again is exactly as inert — no hidden mutable state.
  const second = diffStatus(BASE, BASE, AT);
  assert.deepEqual(second, []);
});

void test("diffStatus: a no-op poll (same snapshot fetched twice) never fabricates an event", () => {
  const next: PrStatus = { ...BASE, headOid: "bbb", updatedAt: "2026-01-01T00:05:00.000Z" };
  const events = diffStatus(BASE, next, AT);
  assert.equal(events.length, 1);
  // Applying the diff again against the now-settled pair (next -> next) is idempotent.
  assert.deepEqual(diffStatus(next, next, AT), []);
});

void test("diffStatus: a base retarget produces a retarget event", () => {
  const prev: PrStatus = { ...BASE, baseRefName: "layer-1" };
  const next: PrStatus = { ...BASE, baseRefName: "main" };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "retarget", at: AT, from: "layer-1", to: "main" },
  ]);
});

void test("diffStatus: an unchanged baseRefName produces no retarget event", () => {
  const prev: PrStatus = { ...BASE, baseRefName: "main" };
  const next: PrStatus = { ...BASE, baseRefName: "main" };
  assert.deepEqual(diffStatus(prev, next, AT), []);
});

void test("diffStatus: baseRefName absent on either side never fabricates a retarget", () => {
  // A `gh`/fixture that never answers `baseRefName` (prev absent) and a
  // first-ever poll seeding it (next present, prev absent) must both stay
  // silent — there is no "from" to report.
  assert.deepEqual(diffStatus(BASE, { ...BASE, baseRefName: "main" }, AT), []);
  assert.deepEqual(diffStatus({ ...BASE, baseRefName: "main" }, BASE, AT), []);
});

void test("diffStatus: a retarget and a head move in the same poll both fire", () => {
  const prev: PrStatus = { ...BASE, baseRefName: "layer-1" };
  const next: PrStatus = { ...BASE, headOid: "bbb", baseRefName: "main" };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "commits", at: AT, from: "aaa", to: "bbb" },
    { type: "retarget", at: AT, from: "layer-1", to: "main" },
  ]);
});

/* ------------------------------------------------------------ pruneEvents */

void test("pruneEvents drops events older than the 24h TTL", () => {
  const now = Date.parse("2026-01-02T00:00:00.000Z");
  const fresh: PrActivityEvent = { type: "activity", at: "2026-01-01T12:00:00.000Z" };
  const stale: PrActivityEvent = { type: "activity", at: "2025-12-31T00:00:00.000Z" };
  assert.deepEqual(pruneEvents([fresh, stale], now), [fresh]);
});

void test("pruneEvents keeps an event exactly at the TTL boundary", () => {
  const now = Date.parse("2026-01-02T00:00:00.000Z");
  const boundary: PrActivityEvent = { type: "activity", at: "2026-01-01T00:00:00.000Z" };
  assert.deepEqual(pruneEvents([boundary], now), [boundary]);
});

void test("pruneEvents caps at MAX_ACTIVITY_EVENTS, keeping the newest-first head", () => {
  const now = Date.parse("2026-01-01T00:00:00.000Z");
  const many: PrActivityEvent[] = Array.from({ length: MAX_ACTIVITY_EVENTS + 10 }, (_, i) => ({
    type: "activity",
    at: new Date(now - i * 1000).toISOString(),
  }));
  const pruned = pruneEvents(many, now);
  assert.equal(pruned.length, MAX_ACTIVITY_EVENTS);
  assert.deepEqual(pruned, many.slice(0, MAX_ACTIVITY_EVENTS));
});

void test("ACTIVITY_EVENT_TTL_MS is exactly 24 hours", () => {
  assert.equal(ACTIVITY_EVENT_TTL_MS, 24 * 60 * 60 * 1000);
});

/* -------------------------------------------------------------- activity() */

void test("activity() reports an empty snapshot for an untracked ref, and never tracks it", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  assert.deepEqual(poller.activity(REF), {
    updatedAt: "",
    headOid: "",
    checksOverall: "none",
    events: [],
  });
  // Reading activity for an untracked ref must not start polling it.
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.deepEqual(calls, []);
});

void test("activity() reflects the poller's current snapshot and an accumulated event", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, {
    headOid: "aaa",
    updatedAt: "t0",
    checks: { overall: "running", checks: [] },
    prState: "OPEN",
    isDraft: false,
  });

  push({
    headOid: "bbb",
    updatedAt: "t1",
    checks: { overall: "success", checks: [] },
    prState: "OPEN",
    isDraft: false,
  });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  const payload = poller.activity(REF);
  assert.equal(payload.headOid, "bbb");
  assert.equal(payload.updatedAt, "t1");
  assert.equal(payload.checksOverall, "success");
  assert.equal(payload.prState, "OPEN");
  assert.equal(payload.isDraft, false);
  assert.equal(payload.events.length, 2, "a commits event and a checks event");
  assert.ok(payload.events.some((e) => e.type === "commits"));
  assert.ok(payload.events.some((e) => e.type === "checks"));
});

/* ------------------------------------------------- title (tab identity §3.5) */

void test("PR_STATUS_FIELDS asks the poll for title, so a rename can reach an open tab", () => {
  // A string assertion on the exported constant, not a grep of source text — so
  // the guard survives a reformat and fails on a real removal (the same shape
  // `mergeRoute.gates.test.ts` uses for the merge box's own two fields).
  assert.ok(PR_STATUS_FIELDS.split(",").includes("title"), PR_STATUS_FIELDS);
});

void test("activity() carries the polled title, and omits it when the poller has none", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0", title: "Add widgets" });
  assert.equal(poller.activity(REF).title, "Add widgets", "seeded from the session's own title");

  push({ headOid: "aaa", updatedAt: "t1", title: "Add widgets to the settings modal" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.activity(REF).title, "Add widgets to the settings modal");

  // A ref tracked WITHOUT a title (an older baseline, or a `gh` that didn't
  // answer one) must leave the key absent rather than report an empty title —
  // the client's identity merge tells "nothing to say" from "no title".
  const other: PrRef = { owner: "o", repo: "r", number: 2 };
  poller.track(other, { headOid: "ccc", updatedAt: "t0" });
  assert.equal("title" in poller.activity(other), false);
});

void test("a rename alone yields exactly one generic activity event — no new event type", () => {
  // GitHub moves `updatedAt` on a rename, so the generic `activity` event
  // already lights the dot; `diffStatus` deliberately learns no `renamed` type
  // (design §11's accepted gap).
  const renamed: PrStatus = {
    ...BASE,
    title: "Renamed title",
    updatedAt: "2026-01-01T00:04:00.000Z",
  };
  assert.deepEqual(diffStatus({ ...BASE, title: "Original title" }, renamed, AT), [
    { type: "activity", at: AT },
  ]);
  // And a title that changes with NOTHING else moving is not an event at all.
  assert.deepEqual(
    diffStatus({ ...BASE, title: "Original title" }, { ...BASE, title: "B" }, AT),
    [],
  );
});

void test("activity() for an already-tracked ref does not keep it hot", async (t) => {
  enableTimers(t);
  const { fetchStatus, calls, push } = queuedFetch();
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus,
    intervalMs: 1000,
    idleMs: 2000,
  });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  t.mock.timers.tick(2500); // past idleMs since the last (track) access
  poller.activity(REF); // no longer bumps lastAccess
  await Promise.resolve();
  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(1000); // one more tick, still idle
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(
    calls.length,
    0,
    "the tick after activity() is skipped — activity() no longer heats",
  );
});

void test("track()'s fresh reseed clears the event log — a refresh is its own acknowledgment", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.activity(REF).events.length, 1, "the push was logged");

  // A refresh rebuild re-tracks with a FRESH baseline (the new head) — the
  // same "genuinely fresh" moment `track`'s own doc calls out.
  poller.track(REF, { headOid: "bbb", updatedAt: "t1" });
  assert.deepEqual(poller.activity(REF).events, [], "the reseed cleared the log");
});

void test("touch() and acknowledgeOwnUpdate never append to the event log", async (t) => {
  enableTimers(t);
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  // touch() on an already-tracked ref only bumps lastAccess.
  poller.touch(REF, { headOid: "zzz", updatedAt: "z" });
  assert.deepEqual(poller.activity(REF).events, []);

  // acknowledgeOwnUpdate bumps updatedAt (a self-caused change) without going
  // through diffStatus at all — it must never be read as upstream activity.
  void poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    headOid: "aaa",
    updatedAt: "t1-self",
  });
  assert.deepEqual(poller.activity(REF).events, []);
});

void test("a failed poll never appends an event", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus,
    intervalMs: 1000,
    log: () => {},
  });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  push(new Error("gh: rate limited"));
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(poller.activity(REF).events, []);
});

/* ------------------------------------------------- re-approval at a new head */

void test("diffStatus: a re-approval at a new head after a force-push fires a review event even though state never changed", () => {
  const prev: PrStatus = {
    ...BASE,
    review: reviewWith([
      {
        login: "alice",
        state: "APPROVED",
        reviewedCommitOid: "aaa",
        stale: true,
        submittedAt: null,
      },
    ]),
  };
  const next: PrStatus = {
    ...BASE,
    review: reviewWith([
      {
        login: "alice",
        state: "APPROVED",
        reviewedCommitOid: "bbb",
        stale: false,
        submittedAt: null,
      },
    ]),
  };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "review", at: AT, login: "alice", state: "APPROVED" },
  ]);
});

void test("diffStatus: staleness flipping ALONE (same reviewedCommitOid) never fires a review event on its own", () => {
  // `stale` is a pure function of `reviewedCommitOid` vs. the CURRENT head; it
  // can only flip independently of `reviewedCommitOid` when the head itself
  // moves, which the `commits` event already reports — a `review` event here
  // would duplicate that, not describe an actual new review action.
  const prev: PrStatus = {
    ...BASE,
    headOid: "aaa",
    review: reviewWith([
      {
        login: "alice",
        state: "APPROVED",
        reviewedCommitOid: "aaa",
        stale: false,
        submittedAt: null,
      },
    ]),
  };
  const next: PrStatus = {
    ...BASE,
    headOid: "bbb",
    review: reviewWith([
      {
        login: "alice",
        state: "APPROVED",
        reviewedCommitOid: "aaa",
        stale: true,
        submittedAt: null,
      },
    ]),
  };
  assert.deepEqual(diffStatus(prev, next, AT), [
    { type: "commits", at: AT, from: "aaa", to: "bbb" },
  ]);
});

/* -------------------------------------------- TTL prune on read, not just write */

void test("activity() prunes events past the 24h TTL on READ too, not just on append", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus,
    intervalMs: 1000,
    idleMs: 2000,
    log: () => {},
  });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.activity(REF).events.length, 1, "the push was logged");

  // Go idle (no further track/touch/activity call) and let just past 24h
  // pass — idleMs is small, so every later tick is a cheap no-op; nothing
  // ever appends again, so only a READ of activity() can be what notices
  // the TTL (exactly 24h is still within it, per pruneEvents' own `<=`).
  t.mock.timers.tick(24 * 60 * 60 * 1000 + 1000);
  await Promise.resolve();

  assert.deepEqual(
    poller.activity(REF).events,
    [],
    "activity() must prune the now-24h-old event on read, even with nothing new appended",
  );
});

/* --------------------------------------- own-mutation vs. independent poll tick */

void test("a scheduled poll tick during an own-mutation window diffs typed events while withholding generic activity", async (t) => {
  enableTimers(t);
  const gh = fakeGitHub(t, { login: "alice" });
  await gh.account.lease();
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: gh.account, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0", review: reviewWith([]) });

  // The user submits a review; server.ts's acknowledgeOwnUpdate wraps exactly
  // this window around its own refetch.
  poller.beginOwnMutation(REF);

  // A scheduled tick fires DURING that window and happens to observe the
  // exact review the user just submitted — recognized as the user's own review.
  push({
    headOid: "aaa",
    updatedAt: "t1",
    review: reviewWith([diffReviewer("alice", "APPROVED")]),
  });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  // Own review approval is omitted from activity().
  assert.deepEqual(poller.activity(REF).events, []);

  // acknowledgeOwnUpdate itself now runs (its own refetch resolved with the
  // same picture) and the window ends.
  await poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    headOid: "aaa",
    updatedAt: "t1",
    review: reviewWith([diffReviewer("alice", "APPROVED")]),
  });
  poller.endOwnMutation(REF);
  assert.deepEqual(
    poller.activity(REF).events,
    [],
    "still nothing logged for the user's own review",
  );

  // A LATER, genuinely independent poll tick (mutation window closed) DOES
  // diff normally.
  push({
    headOid: "aaa",
    updatedAt: "t2",
    review: reviewWith([
      diffReviewer("alice", "APPROVED"),
      diffReviewer("bob", "CHANGES_REQUESTED"),
    ]),
  });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  const events = poller.activity(REF).events;
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    type: "review",
    at: events[0]!.at,
    login: "bob",
    state: "CHANGES_REQUESTED",
  });
});

void test("beginOwnMutation/endOwnMutation are counters: two overlapping mutations both must end before generic activity resumes", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  poller.beginOwnMutation(REF);
  poller.beginOwnMutation(REF);
  poller.endOwnMutation(REF); // one of the two mutations finishes...

  // ...but the other is still in flight — generic activity is withheld
  push({ headOid: "aaa", updatedAt: "t1" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(poller.activity(REF).events, []);

  poller.endOwnMutation(REF); // now both have ended

  push({ headOid: "aaa", updatedAt: "t2" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  const events = poller.activity(REF).events;
  assert.equal(events.length, 1);
  assert.equal(events[0]!.type, "activity");
});

void test("beginOwnMutation/endOwnMutation are no-ops for an untracked ref", (t) => {
  const { fetchStatus } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  assert.doesNotThrow(() => poller.beginOwnMutation(REF));
  assert.doesNotThrow(() => poller.endOwnMutation(REF));
});

/* -------------------------------------- acknowledgeOwnUpdate's event preservation */

void test("acknowledgeOwnUpdate leaves events from BEFORE the mutation window untouched", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  // A genuine, unrelated upstream event lands well BEFORE any mutation starts.
  push({ headOid: "bbb", updatedAt: "t1" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.activity(REF).events.length, 1, "the earlier push was logged");

  // A mutation begins some time later...
  t.mock.timers.tick(500);
  poller.beginOwnMutation(REF);
  // ...and its own acknowledge reconciles.
  await poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    headOid: "bbb",
    updatedAt: "t2",
  });
  poller.endOwnMutation(REF);

  // The earlier, genuinely-independent event must survive.
  assert.equal(
    poller.activity(REF).events.length,
    1,
    "a pre-mutation event must not be removed by reconciliation",
  );
});

void test("ending an own mutation ensures a subsequent unrelated acknowledgeOwnUpdate preserves accumulated events", async (t) => {
  enableTimers(t);
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({ account: signedInAccount, fetchStatus, intervalMs: 1000 });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  // A first mutation, begun and ended cleanly.
  poller.beginOwnMutation(REF);
  await poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    headOid: "aaa",
    updatedAt: "t1",
  });
  poller.endOwnMutation(REF);

  // A genuinely independent upstream event lands afterward, with no
  // mutation in flight.
  push({ headOid: "bbb", updatedAt: "t2" });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.activity(REF).events.length, 1);

  // A SECOND, unrelated acknowledgeOwnUpdate call (e.g. a reply on a
  // different thread) must not purge the event above just because it also
  // happens to invoke the reconciliation path — the mutation window was
  // closed when the first mutation ended.
  await poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    headOid: "bbb",
    updatedAt: "t3",
  });
  assert.equal(
    poller.activity(REF).events.length,
    1,
    "acknowledgeOwnUpdate outside any mutation window preserves existing events",
  );
});

void test("a tick whose fetch straddles the end of an own mutation recognizes own review actions", async (t) => {
  enableTimers(t);
  const gh = fakeGitHub(t, { login: "alice" });
  await gh.account.lease();
  const held: { resolve: ((status: PrStatus) => void) | null } = { resolve: null };
  const poller = createPoller({
    account: gh.account,
    fetchStatus: () =>
      new Promise<PrStatus>((resolve) => {
        held.resolve = resolve;
      }),
    intervalMs: 1000,
  });
  t.after(() => poller.stop());
  poller.track(REF, { headOid: "aaa", updatedAt: "t0" });

  // The user's own mutation starts; a scheduled tick starts its fetch inside it…
  poller.beginOwnMutation(REF);
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.ok(held.resolve, "the tick is fetching");
  // …the mutation finishes and acknowledges its own change…
  await poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    headOid: "aaa",
    updatedAt: "t1",
    review: reviewWith([diffReviewer("alice", "APPROVED")]),
  });
  poller.endOwnMutation(REF);
  // …and only then does the tick's answer, which saw that change, come back.
  held.resolve({
    headOid: "aaa",
    updatedAt: "t1",
    review: reviewWith([diffReviewer("alice", "APPROVED")]),
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(poller.activity(REF).events, [], "the user's own action is not an event");
});

/* ------------------------- own merges: held MERGED transitions (async-merge §3.9) */

const COMMIT = "f".repeat(40);
const OPEN_STATUS: PrStatus = { headOid: "aaa", updatedAt: "t0", prState: "OPEN" };
const mergedStatus = (commitOid: string): PrStatus => ({
  headOid: "aaa",
  updatedAt: "t1",
  prState: "MERGED",
  lifecycle: { merged: { by: "smoke", at: "t1", commitOid, into: "main" }, closedAt: "t1" },
});
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const stateEvents = (poller: ReturnType<typeof createPoller>) =>
  poller.activity(REF).events.filter((event) => event.type === "state");

/** A poller whose own-merge hook answers from `own`, with the PR tracked OPEN. */
const holdingPoller = (t: TestContext, own: () => Promise<OwnMergeState | null>) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const { fetchStatus, push } = queuedFetch();
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus,
    intervalMs: 1000,
    ownMergeState: (_ref) => own(),
  });
  t.after(() => poller.stop());
  poller.track(REF, OPEN_STATUS);
  return { poller, push };
};

void test("a MERGED transition is held while an own merge is pending; other events flow", async (t) => {
  const { poller, push } = holdingPoller(t, async () => ({ opId: "op1", settled: false }));
  push({ ...mergedStatus(COMMIT), checks: { overall: "success", checks: [] } });
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(stateEvents(poller), []);
  assert.ok(poller.activity(REF).events.some((event) => event.type === "checks"));
});

void test("releasing a held transition whose commit matches the op drops it", async (t) => {
  const { poller, push } = holdingPoller(t, async () => ({ opId: "op1", settled: false }));
  push(mergedStatus(COMMIT));
  t.mock.timers.tick(1000);
  await flush();
  poller.releaseMerged(REF, "op1", COMMIT);
  assert.deepEqual(stateEvents(poller), []);
});

void test("a non-matching release appends the transition with at = release time and observedAt", async (t) => {
  const { poller, push } = holdingPoller(t, async () => ({ opId: "op1", settled: false }));
  push(mergedStatus(COMMIT));
  t.mock.timers.tick(1000);
  await flush();
  const observedAt = new Date(Date.now()).toISOString();
  t.mock.timers.tick(5000);
  poller.releaseMerged(REF, "op1", "e".repeat(40));
  const [event] = stateEvents(poller);
  assert.ok(event && event.type === "state");
  assert.equal(event.to, "MERGED");
  assert.equal(event.observedAt, observedAt);
  assert.equal(event.at, new Date(Date.now()).toISOString());
});

void test("a held transition auto-releases after two minutes as ordinary activity", async (t) => {
  const { poller, push } = holdingPoller(t, async () => ({ opId: "op1", settled: false }));
  push(mergedStatus(COMMIT));
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(stateEvents(poller), []);
  t.mock.timers.tick(120_000);
  await flush();
  assert.equal(stateEvents(poller).length, 1);
});

void test("an own merge already settled: a matching commit is dropped at once, another is emitted", async (t) => {
  const matching = holdingPoller(t, async () => ({
    opId: "op1",
    settled: true,
    mergeCommitOid: COMMIT,
  }));
  matching.push(mergedStatus(COMMIT));
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(stateEvents(matching.poller), []);
});

void test("an own merge settled with another commit lets the transition through", async (t) => {
  const other = holdingPoller(t, async () => ({
    opId: "op1",
    settled: true,
    mergeCommitOid: "e".repeat(40),
  }));
  other.push(mergedStatus(COMMIT));
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(stateEvents(other.poller).length, 1);
});

void test("an op that settles while the hook is reading is released at once, not after two minutes", async (t) => {
  let releaseNow!: () => void;
  const { poller, push } = holdingPoller(
    t,
    () =>
      new Promise((resolve) => {
        releaseNow = () => resolve({ opId: "op1", settled: false });
      }),
  );
  push(mergedStatus(COMMIT));
  t.mock.timers.tick(1000);
  await flush();
  // The op settles before the hook's (stale) read returns.
  poller.releaseMerged(REF, "op1", COMMIT);
  releaseNow();
  await flush();
  assert.deepEqual(stateEvents(poller), [], "dropped by the release that raced the hook");
  t.mock.timers.tick(120_000);
  await flush();
  assert.deepEqual(stateEvents(poller), [], "and not re-released by the timer");
});

/* ---------------------------------- queue observation (async-merge §3.10, PR 2) */

const REF2: PrRef = { owner: "o", repo: "r", number: 2 };
const STEADY: PrStatus = { headOid: "aaa", updatedAt: "t0", prState: "OPEN" };

/** A queue-status double: answers each batch from `next()`, recording every call. */
const queueDeps = (
  next: () => Map<string, QueueObservation>,
  queued: (branch: string) => boolean = () => false,
) => {
  const batches: string[][] = [];
  const lookups: string[] = [];
  return {
    batches,
    lookups,
    fetchQueueStatus: async (refs: PrRef[]) => {
      batches.push(refs.map((ref) => `${ref.owner}/${ref.repo}#${ref.number}`));
      return next();
    },
    queueExists: async (ref: PrRef, branch: string) => {
      lookups.push(`#${ref.number}:${branch}`);
      return queued(branch);
    },
  };
};

const observation = (over: Partial<QueueObservation> = {}): QueueObservation => ({
  baseRefName: "main",
  stackBaseRefName: null,
  queue: null,
  autoMerge: null,
  ...over,
});

const queuePoller = (t: TestContext, deps: ReturnType<typeof queueDeps>) => {
  enableTimers(t);
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => STEADY,
    intervalMs: 1000,
    fetchQueueStatus: deps.fetchQueueStatus,
    queueExists: deps.queueExists,
  });
  t.after(() => poller.stop());
  return poller;
};

void test("one queue-status batch per tick covers every watched PR", async (t) => {
  const deps = queueDeps(
    () =>
      new Map([
        ["o/r#1", observation()],
        ["o/r#2", observation({ baseRefName: "release" })],
      ]),
  );
  const poller = queuePoller(t, deps);
  poller.touch(REF, STEADY);
  poller.touch(REF2, STEADY);
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(deps.batches, [
    ["o/r#1", "o/r#2"],
    ["o/r#1", "o/r#2"],
  ]);
});

void test("recordQueueTarget sets queueTarget and queueTargetFor", (t) => {
  const deps = queueDeps(() => new Map([["o/r#1", observation()]]));
  const poller = queuePoller(t, deps);
  poller.touch(REF, STEADY);
  poller.recordQueueTarget(REF, "main", true);
  assert.ok(poller.status(REF).queueRevision?.endsWith("|true"));
  poller.recordQueueTarget(REF, "trunk", false);
  assert.ok(poller.status(REF).queueRevision?.endsWith("|false"));
});

void test("queueTarget is known after the first batch with no box read", async (t) => {
  const deps = queueDeps(
    () => new Map([["o/r#1", observation()]]),
    (branch) => branch === "main",
  );
  const poller = queuePoller(t, deps);
  poller.touch(REF, STEADY);
  assert.equal(poller.queueTarget(REF), null, "unknown until read");
  await flush();
  assert.equal(poller.queueTarget(REF), true);
  assert.ok(poller.status(REF).queueRevision?.endsWith("|true"));
  assert.deepEqual(deps.lookups, ["#1:main"]);
});

void test("a stack retargeted onto a queued trunk re-reads and flips queueTarget with this layer's base unchanged", async (t) => {
  let trunk = "main";
  const deps = queueDeps(
    () => new Map([["o/r#1", observation({ baseRefName: "layer-1", stackBaseRefName: trunk })]]),
    (branch) => branch === "trunk",
  );
  const poller = queuePoller(t, deps);
  poller.touch(REF, STEADY);
  await flush();
  assert.equal(poller.queueTarget(REF), false);
  assert.ok(poller.status(REF).queueRevision?.endsWith("|false"));
  trunk = "trunk";
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(poller.queueTarget(REF), true);
  assert.ok(poller.status(REF).queueRevision?.endsWith("|true"));
  assert.deepEqual(deps.lookups, ["#1:main", "#1:trunk"]);
});

void test("a queue-target lookup that never answers does not stall later queue batches", async (t) => {
  enableTimers(t);
  let answer = observation({ queue: queueEntry(1) });
  let batches = 0;
  let lookups = 0;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => STEADY,
    intervalMs: 1000,
    fetchQueueStatus: async () => {
      batches += 1;
      return new Map([["o/r#1", answer]]);
    },
    queueExists: () => {
      lookups += 1;
      return new Promise<boolean>(() => {});
    },
  });
  t.after(() => poller.stop());
  poller.touch(REF, STEADY);
  await flush();
  assert.equal(batches, 1);
  assert.equal(lookups, 1);
  answer = observation({ queue: null });
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(batches, 2);
  assert.equal(poller.status(REF).queueEstimateSeconds, null, "the ejection is seen");
  assert.equal(lookups, 1, "one lookup per target at a time");
});

void test("box read answering for target T prevents batch from looking up T again", async (t) => {
  const deps = queueDeps(
    () => new Map([["o/r#1", observation({ baseRefName: "main" })]]),
    () => true,
  );
  const poller = queuePoller(t, deps);
  poller.touch(REF, STEADY);
  poller.recordQueueTarget(REF, "main", true);
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(
    deps.lookups,
    [],
    "no lookup triggered because box read already answered for main",
  );
  assert.equal(poller.queueTarget(REF), true);
  assert.ok(poller.status(REF).queueRevision?.endsWith("|true"));
});

const queueEntry = (position: number) => ({
  entryId: "MQE_1",
  position,
  state: "QUEUED",
  enqueuedAt: "2026-10-05T12:00:00Z",
  estimatedTimeToMerge: 600,
});

void test("a queue position change, an ejection and an auto-merge cancellation reach status and the ring", async (t) => {
  const auto = { enabledAt: "2026-10-05T11:00:00Z", method: "SQUASH" as const, login: "alice" };
  const answers = [
    observation({ queue: queueEntry(3), autoMerge: auto }),
    observation({ queue: queueEntry(2), autoMerge: auto }),
    observation({ queue: null, autoMerge: auto }),
    observation({ queue: null, autoMerge: null }),
  ];
  const deps = queueDeps(() => new Map([["o/r#1", answers.shift()!]]));
  const poller = queuePoller(t, deps);
  poller.touch(REF, STEADY);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(poller.status(REF).queueEstimateSeconds, 600);
  assert.equal(poller.status(REF).updatedAt, "t0");
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(poller.status(REF).queueEstimateSeconds, 600);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(poller.status(REF).queueEstimateSeconds, null);
  t.mock.timers.tick(1000);
  await flush();
  const queueEvents = poller.activity(REF).events.filter((event) => event.type === "queue");
  // The first sighting seeds; the three changes after it are events.
  assert.equal(queueEvents.length, 3);
  assert.equal(poller.status(REF).changed, false, "queue churn is not a refresh-worthy change");
});

void test("purr's own enqueue, landed between two queue ticks, is not announced as activity", async (t) => {
  let answer = observation();
  const deps = queueDeps(() => new Map([["o/r#1", answer]]));
  const poller = queuePoller(t, deps);
  poller.touch(REF, STEADY);
  t.mock.timers.tick(1000);
  await flush();
  poller.beginOwnMutation(REF);
  answer = observation({ queue: queueEntry(1) });
  await poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    ...STEADY,
    updatedAt: "t1",
  });
  poller.endOwnMutation(REF);
  t.mock.timers.tick(1000);
  await flush();
  assert.ok(poller.status(REF).queueRevision);
  assert.deepEqual(
    poller.activity(REF).events.filter((event) => event.type === "queue"),
    [],
  );
});

void test("a queue state change or a replaced entry is a queue event", async (t) => {
  let answer = observation({ queue: queueEntry(1) });
  const deps = queueDeps(() => new Map([["o/r#1", answer]]));
  const poller = queuePoller(t, deps);
  poller.touch(REF, STEADY);
  t.mock.timers.tick(1000);
  await flush();
  answer = observation({ queue: { ...queueEntry(1), state: "MERGEABLE" } });
  t.mock.timers.tick(1000);
  await flush();
  answer = observation({ queue: { ...queueEntry(1), entryId: "MQE_2", state: "MERGEABLE" } });
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(poller.activity(REF).events.filter((event) => event.type === "queue").length, 2);
});

void test("one queue identity: auto-merge details count, the estimate never does", async (t) => {
  const auto = { enabledAt: "2026-10-05T11:00:00Z", method: "SQUASH" as const, login: "alice" };
  let answer = observation({ queue: queueEntry(1), autoMerge: auto });
  const deps = queueDeps(() => new Map([["o/r#1", answer]]));
  const poller = queuePoller(t, deps);
  poller.touch(REF, STEADY);
  t.mock.timers.tick(1000);
  await flush();
  const first = poller.status(REF).queueRevision;
  assert.ok(first);
  answer = observation({ queue: { ...queueEntry(1), estimatedTimeToMerge: 5 }, autoMerge: auto });
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(poller.status(REF).queueRevision, first, "the estimate alone is not a change");
  answer = observation({
    queue: { ...queueEntry(1), estimatedTimeToMerge: 5 },
    autoMerge: { ...auto, method: "MERGE" },
  });
  t.mock.timers.tick(1000);
  await flush();
  assert.notEqual(poller.status(REF).queueRevision, first);
  assert.equal(poller.activity(REF).events.filter((event) => event.type === "queue").length, 1);
});

void test("a queue batch that never answers is abandoned at its deadline; the next tick reads again", async (t) => {
  enableTimers(t);
  let calls = 0;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => STEADY,
    intervalMs: 1000,
    queueBatchTimeoutMs: 1500,
    fetchQueueStatus: async () => {
      calls += 1;
      if (calls === 1) return new Promise<Map<string, QueueObservation>>(() => {});
      return new Map([["o/r#1", observation({ queue: queueEntry(4) })]]);
    },
  });
  t.after(() => poller.stop());
  poller.touch(REF, STEADY);
  await flush();
  assert.equal(calls, 1, "prompt batch runs promptly on touch");
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(calls, 1, "still within the first batch's deadline");
  t.mock.timers.tick(1000);
  await flush();
  assert.ok(calls >= 2);
  assert.ok(poller.status(REF).queueRevision);
});

void test("a batch hung across purr's own dequeue does not produce a queue event or toast on the next batch", async (t) => {
  enableTimers(t);
  const hungBatch = Promise.withResolvers<Map<string, QueueObservation>>();
  let batches = 0;
  const inQueue = observation({ queue: queueEntry(1) });
  const outOfQueue = observation({ queue: null });

  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => STEADY,
    intervalMs: 1000,
    fetchQueueStatus: async () => {
      batches += 1;
      if (batches === 2) {
        return hungBatch.promise;
      }
      return new Map([["o/r#1", batches === 1 ? inQueue : outOfQueue]]);
    },
  });
  t.after(() => poller.stop());

  poller.touch(REF, STEADY);
  await flush();
  const status1 = poller.status(REF);
  assert.ok(status1.queueRevision);
  assert.equal(poller.activity(REF).events.length, 0);

  // Tick 1: starts batch 2 (which hangs)
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(batches, 2);

  // While batch 2 is hung, purr's own dequeue mutation runs
  poller.beginOwnMutation(REF);
  await poller.acknowledgeOwnUpdate(poller.beginObservation(REF), {
    ...STEADY,
    updatedAt: "t1",
  });
  poller.endOwnMutation(REF);

  // Batch 2 now lands with its stale answer (predates the mutation)
  hungBatch.resolve(new Map([["o/r#1", inQueue]]));
  await flush();

  // Tick 2: batch 3 runs and sees the PR is out of queue
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(batches, 3);
  assert.notEqual(poller.status(REF).queueRevision, status1.queueRevision);
  assert.equal(poller.status(REF).queueEstimateSeconds, null);

  // Under the overlap rule, batch 2 was dropped, so no queue event was emitted
  const queueEvents = poller.activity(REF).events.filter((e) => e.type === "queue");
  assert.deepEqual(queueEvents, []);
});

void test("an abandoned queue batch is aborted, so hung reads never pile up", async (t) => {
  enableTimers(t);
  let outstanding = 0;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => STEADY,
    intervalMs: 1000,
    queueBatchTimeoutMs: 1000,
    log: () => {},
    fetchQueueStatus: (_refs, signal) => {
      outstanding += 1;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          outstanding -= 1;
          reject(new Error("aborted"));
        });
      });
    },
  });
  t.after(() => poller.stop());
  poller.touch(REF, STEADY);
  for (let i = 0; i < 6; i += 1) {
    t.mock.timers.tick(1000);
    // oxlint-disable-next-line no-await-in-loop -- each tick settles before the next
    await flush();
  }
  assert.equal(outstanding, 1, "only the live batch is still reading");
});

void test("touch() on a first-seen PR reads queue status promptly without waiting for interval; batches multiple touched PRs together", async (t) => {
  const deps = queueDeps(
    () =>
      new Map([
        ["o/r#1", observation()],
        ["o/r#2", observation()],
      ]),
  );
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => STEADY,
    intervalMs: 60_000,
    fetchQueueStatus: deps.fetchQueueStatus,
  });
  t.after(() => poller.stop());

  poller.touch(REF, STEADY);
  poller.touch(REF2, STEADY);

  assert.equal(deps.batches.length, 0, "not read synchronously before the prompt microtask runs");

  await flush();

  assert.equal(
    deps.batches.length,
    1,
    "prompt batch read queue status without waiting for the 60s interval",
  );
  assert.deepEqual(
    deps.batches[0]?.toSorted(),
    ["o/r#1", "o/r#2"],
    "both PRs touched together are covered in one batch",
  );
});

void test("merge-queue status log sanitizes error messages with terminalSafe in default sink", async (t) => {
  enableTimers(t);
  const original = console.error;
  const logs: string[] = [];
  console.error = (msg: unknown) => {
    logs.push(String(msg));
  };
  t.after(() => {
    console.error = original;
  });
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => STEADY,
    intervalMs: 1000,
    fetchQueueStatus: async () => {
      throw new Error("bad \x1b[31mevil\x1b[0m queue error");
    },
  });
  t.after(() => poller.stop());

  poller.touch(REF, STEADY);
  t.mock.timers.tick(1000);
  await flush();

  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.includes("\x1b"), false, "must not contain escape sequences");
  assert.ok(logs[0]?.includes("evil"), "must contain message text");
});

void test("a queue batch failure streak logs only once until a batch succeeds", async (t) => {
  enableTimers(t);
  const logs: string[] = [];
  let shouldFail = true;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => STEADY,
    intervalMs: 1000,
    fetchQueueStatus: async () => {
      if (shouldFail) throw new Error("gh: rate limited");
      return new Map();
    },
    log: (m) => logs.push(m),
  });
  t.after(() => poller.stop());
  poller.touch(REF, STEADY);

  // Two ticks that fail:
  t.mock.timers.tick(1000);
  await flush();
  t.mock.timers.tick(1000);
  await flush();

  const queueLogs = logs.filter((l) => l.includes("merge-queue status failed"));
  assert.equal(queueLogs.length, 1, "failure logged only once during the streak");

  // A succeeding batch clears the latch:
  shouldFail = false;
  t.mock.timers.tick(1000);
  await flush();

  // A subsequent failure logs again:
  shouldFail = true;
  t.mock.timers.tick(1000);
  await flush();

  const queueLogsAfter = logs.filter((l) => l.includes("merge-queue status failed"));
  assert.equal(queueLogsAfter.length, 2, "failure logs again after recovery");
});

void test("prompt first-seen read during in-flight batch runs follow-up batch right after it settles", async (t) => {
  enableTimers(t);
  const firstBatchGate = Promise.withResolvers<Map<string, QueueObservation>>();
  let batches = 0;
  const inQueue = observation({ queue: queueEntry(1) });
  const inQueue2 = observation({ queue: queueEntry(2) });

  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => STEADY,
    intervalMs: 10000,
    fetchQueueStatus: async () => {
      batches += 1;
      if (batches === 1) {
        return firstBatchGate.promise;
      }
      return new Map([
        ["o/r#1", inQueue],
        ["o/r#2", inQueue2],
      ]);
    },
    log: () => {},
  });
  t.after(() => poller.stop());

  // First PR touched: triggers first prompt queue batch
  poller.touch(REF, STEADY);
  await flush();
  assert.equal(batches, 1, "first prompt batch is in flight");

  // While batch 1 is in flight, second PR is touched:
  poller.touch(REF2, STEADY);
  await flush();
  assert.equal(batches, 1, "second batch has not started yet because batch 1 is in flight");
  assert.equal(poller.status(REF2).queueRevision, undefined, "REF2 has no queue facts yet");

  // Batch 1 settles:
  firstBatchGate.resolve(new Map([["o/r#1", inQueue]]));
  await flush();
  await flush();

  // The follow-up batch ran immediately without ticking the 10000ms timer!
  assert.equal(batches, 2, "follow-up batch ran immediately after batch 1 settled");
  assert.ok(
    poller.status(REF2).queueRevision,
    "REF2 queue facts arrived right after batch 1 settled",
  );
});
