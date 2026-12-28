// Poller heat and open-list bookkeeping: modern vs legacy mode, active-bearing
// requests, open tab tracking with TTL expiration, and immediate activation polling.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createPoller, type PrStatus } from "../src/poller.ts";
import type { PrRef } from "../src/sessions.ts";
import { signedInAccount } from "./helpers/signedInAccount.ts";

const refA: PrRef = { owner: "octo", repo: "purr", number: 1 };
const refB: PrRef = { owner: "octo", repo: "purr", number: 2 };
const refC: PrRef = { owner: "octo", repo: "purr", number: 3 };

const baseline: PrStatus = {
  headOid: "1111111111111111111111111111111111111111",
  updatedAt: "2026-01-01T00:00:00Z",
};

void test("noteOpen expiry after 10 minutes and union across windows", (t) => {
  let currentTime = 1_000_000;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baseline,
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  // Window 1 lists refA and refB at t = 0
  poller.noteOpen([refA, refB]);
  assert.equal(poller.isOpen(refA), true);
  assert.equal(poller.isOpen(refB), true);
  assert.equal(poller.isOpen(refC), false);

  // Window 2 lists refB and refC at t = 1 min (60,000ms)
  currentTime += 60_000;
  poller.noteOpen([refB, refC]);

  // Union across windows: all three are open
  assert.equal(poller.isOpen(refA), true);
  assert.equal(poller.isOpen(refB), true);
  assert.equal(poller.isOpen(refC), true);
  assert.equal(poller.open().length, 3);

  // Advance time past 10 minutes for Window 1 (t = 10m 1s from Window 1's listing)
  currentTime = 1_000_000 + 10 * 60 * 1000 + 1000;
  // refA expired (10m 1s old)
  assert.equal(poller.isOpen(refA), false);
  // refB was refreshed by Window 2 at t = 1m (so 9m 1s old, still open)
  assert.equal(poller.isOpen(refB), true);
  // refC was listed by Window 2 at t = 1m (so 9m 1s old, still open)
  assert.equal(poller.isOpen(refC), true);
  assert.equal(poller.open().length, 2);

  // Advance time past 10 minutes for Window 2 as well (t = 11m 1s from start)
  currentTime = 1_000_000 + 11 * 60 * 1000 + 1000;
  assert.equal(poller.isOpen(refB), false);
  assert.equal(poller.isOpen(refC), false);
  assert.equal(poller.open().length, 0);
});

void test("modern mode: active heats for 5 minutes; activity and status/checks polls never heat", (t) => {
  let currentTime = 1_000_000;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baseline,
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  poller.track(refA, baseline);

  // Switch to modern mode via an active-bearing request (e.g. active=null, no PR tab active)
  poller.noteActivity(null);

  // PR-scoped reads and polls (activity, checks, status, touch) must NEVER heat refA in modern mode
  poller.activity(refA);
  assert.equal(poller.isHot(refA), false);
  poller.checks(refA);
  assert.equal(poller.isHot(refA), false);
  poller.status(refA);
  assert.equal(poller.isHot(refA), false);
  poller.touch(refA, baseline);
  assert.equal(poller.isHot(refA), false);

  // Naming refA active heats it for 5 minutes
  poller.noteActivity(refA);
  assert.equal(poller.isHot(refA), true);

  // Advance 4m 59s: still hot
  currentTime += 5 * 60 * 1000 - 1000;
  assert.equal(poller.isHot(refA), true);

  // Advance 2s more (total 5m 1s): no longer hot
  currentTime += 2000;
  // Modern mode continues (window visible with no active PR tab)
  poller.noteActivity(null);
  assert.equal(poller.isHot(refA), false);

  // Repeated checks or activity calls do not heat it
  poller.activity(refA);
  poller.checks(refA);
  poller.status(refA);
  poller.touch(refA, baseline);
  assert.equal(poller.isHot(refA), false);
});

void test("legacy mode (no active parameter seen for 5 minutes): PR-scoped requests heat as today", (t) => {
  let currentTime = 1_000_000;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baseline,
    now: () => currentTime,
    idleMs: 5 * 60 * 1000,
  });
  t.after(() => poller.stop());

  poller.track(refA, baseline);

  // In legacy mode, track sets lastAccess so refA is hot
  assert.equal(poller.isHot(refA), true);

  // Advance past 5 minutes: goes cold
  currentTime += 5 * 60 * 1000 + 1000;
  assert.equal(poller.isHot(refA), false);

  // In legacy mode, PR-scoped requests (touch) heat for 5 minutes
  poller.touch(refA, baseline);
  assert.equal(poller.isHot(refA), true);

  // Advance 4m 59s: still hot
  currentTime += 5 * 60 * 1000 - 1000;
  assert.equal(poller.isHot(refA), true);

  // Advance 2s more: cold again
  currentTime += 2000;
  assert.equal(poller.isHot(refA), false);
});

void test("the mode switches to modern on the first active-bearing request and back after 5 minutes without one", (t) => {
  let currentTime = 1_000_000;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baseline,
    now: () => currentTime,
    idleMs: 5 * 60 * 1000,
  });
  t.after(() => poller.stop());

  poller.track(refA, baseline);

  // Start in legacy mode: touch heats refA
  currentTime += 5 * 60 * 1000 + 1000;
  assert.equal(poller.isHot(refA), false);
  poller.touch(refA, baseline);
  assert.equal(poller.isHot(refA), true);

  // First active-bearing request arrives (mode switches to modern)
  // Since refA was not named active, it becomes cold immediately
  currentTime += 1000;
  poller.noteActivity(null);
  assert.equal(poller.isHot(refA), false);

  // In modern mode, touching refA does NOT heat it
  poller.touch(refA, baseline);
  assert.equal(poller.isHot(refA), false);

  // Advance 4m 59s without any active parameter: still in modern mode
  currentTime += 5 * 60 * 1000 - 1000;
  poller.noteActivity(undefined); // legacy request does not extend modern mode
  poller.touch(refA, baseline);
  assert.equal(poller.isHot(refA), false);

  // Advance past 5 minutes since the last active-bearing request: switches back to legacy mode
  currentTime += 2000;
  // Now touching refA heats it again under legacy rules
  poller.touch(refA, baseline);
  assert.equal(poller.isHot(refA), true);
});

void test("becoming hot polls at once, single-flight, at most once per 10s", async (t) => {
  let currentTime = 1_000_000;
  let fetchCount = 0;
  const pending: {
    current: { resolve: (val: PrStatus) => void; reject: (err: Error) => void } | null;
  } = {
    current: null,
  };

  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => {
      fetchCount++;
      return new Promise<PrStatus>((resolve, reject) => {
        pending.current = { resolve, reject };
      });
    },
    now: () => currentTime,
    activeTtlMs: 2000, // Short active TTL for testing reactivation within/outside 10s
    activationThrottleMs: 10_000,
  });
  t.after(() => poller.stop());

  poller.track(refA, baseline);

  // Switch to modern mode, refA is cold
  poller.noteActivity(null);
  assert.equal(poller.isHot(refA), false);
  assert.equal(fetchCount, 0);

  // 1. Becoming hot polls at once
  poller.noteActivity(refA);
  assert.equal(poller.isHot(refA), true);
  assert.equal(fetchCount, 1, "polls immediately upon becoming hot");

  // 2. Single-flight: while previous fetch is pending, another noteActivity does not start a second fetch
  poller.noteActivity(refA);
  assert.equal(fetchCount, 1, "does not start concurrent poll while first is in flight");

  // Resolve pending fetch
  pending.current?.resolve(baseline);
  for (let i = 0; i < 10; i++) await Promise.resolve();

  // 3. Throttle: at most once per 10s.
  // Advance time past activeTtlMs (2000ms) so refA becomes cold at t = 1_002_500 (2.5s since first poll)
  currentTime += 2500;
  assert.equal(poller.isHot(refA), false);

  // Note active again at t = 2.5s (only 2.5s < 10s elapsed since first poll started)
  poller.noteActivity(refA);
  assert.equal(poller.isHot(refA), true);
  assert.equal(fetchCount, 1, "throttled: does not poll again within 10s");

  // Advance time past activeTtlMs so refA goes cold again, and past 10s since first poll (t = 1_011_000, 11s)
  currentTime = 1_000_000 + 11_000;
  assert.equal(poller.isHot(refA), false);

  // Note active again at t = 11s (> 10s elapsed)
  poller.noteActivity(refA);
  assert.equal(poller.isHot(refA), true);
  assert.equal(fetchCount, 2, "polls again once 10s throttle has elapsed");

  pending.current?.resolve(baseline);
  for (let i = 0; i < 10; i++) await Promise.resolve();
});

void test("interval tick joins a pending activation status poll", async (t) => {
  let calls = 0;
  const pending = Promise.withResolvers<PrStatus>();
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => {
      calls++;
      return pending.promise;
    },
    intervalMs: 30,
  });
  t.after(() => {
    poller.stop();
    pending.resolve(baseline);
  });
  poller.track(refA, baseline);
  poller.noteActivity(null);
  // Wait 10ms into the first interval before activating
  await new Promise((resolve) => setTimeout(resolve, 10));
  poller.noteActivity(refA);
  assert.equal(calls, 1);
  // The scheduled interval tick at 30ms fires (at 20ms into activation < 30ms).
  // Waiting 25ms reaches t=35ms, so the tick at 30ms has definitely fired.
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(calls, 1, "scheduled ticks must not start concurrent fetches during activation");
});

void test("interval tick in flight joins a subsequent activation status poll", async (t) => {
  let calls = 0;
  const pending = Promise.withResolvers<PrStatus>();
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => {
      calls++;
      return pending.promise;
    },
    intervalMs: 40,
  });
  t.after(() => {
    poller.stop();
    pending.resolve(baseline);
  });
  // Track refA in legacy mode so it is hot
  poller.track(refA, baseline);
  // Wait for the scheduled interval to fire and start a fetch
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(calls, 1, "interval poll started");

  // While interval fetch is in flight (younger than 40ms), refA is named active
  poller.noteActivity(refA);
  assert.equal(calls, 1, "activation poll joins the in-flight interval fetch");
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(calls, 1, "still only one fetch while pending within interval");
});

void test("hung activation flight abandoned after one interval; late resolution publishes nothing", async (t) => {
  let clock = 0;
  let calls = 0;
  let diffs = 0;
  const firstGate = Promise.withResolvers<PrStatus>();
  const secondGate = Promise.withResolvers<PrStatus>();

  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => {
      calls++;
      return calls === 1 ? firstGate.promise : secondGate.promise;
    },
    intervalMs: 10_000,
    now: () => clock,
    onDiff: () => {
      diffs++;
    },
  });
  t.after(() => {
    poller.stop();
    firstGate.resolve(baseline);
    secondGate.resolve(baseline);
  });

  poller.track(refA, baseline);
  poller.noteActivity(null);

  // 1. Activation flight starts at clock = 0 (calls = 1)
  poller.noteActivity(refA);
  assert.equal(calls, 1, "activation flight starts first fetch");

  // 2. Advance clock past intervalMs (clock = 10_001)
  clock = 10_001;

  // 3. Next poll starts replacement flight (calls = 2)
  const secondPoll = poller.pollNow(refA);
  assert.equal(calls, 2, "poll after > 1 interval starts a new replacement fetch");

  // Resolve second fetch with new head B
  const newStatus: PrStatus = {
    headOid: "2222222222222222222222222222222222222222",
    updatedAt: "2026-01-02T00:00:00Z",
  };
  secondGate.resolve(newStatus);
  await secondPoll;

  // Verify second fetch published head, status, and events
  const expectedAfterSecond = poller.activity(refA);
  assert.equal(expectedAfterSecond.headOid, newStatus.headOid);
  assert.equal(poller.status(refA).headMoved, true);
  const eventsAfterSecond = [...expectedAfterSecond.events];
  assert.ok(eventsAfterSecond.length > 0, "replacement poll published events");
  const diffsAfterSecond = diffs;
  assert.ok(diffsAfterSecond > 0, "onDiff fired for replacement poll");

  // 4. Old (first) fetch resolves late with stale head
  firstGate.resolve({
    headOid: "3333333333333333333333333333333333333333",
    updatedAt: "2026-01-03T00:00:00Z",
  });
  // Drain microtasks without advancing clock (no further ticks)
  for (let i = 0; i < 10; i++) await Promise.resolve();

  // Assert BOTH head AND the event ring remain unchanged!
  const afterLateResolution = poller.activity(refA);
  assert.equal(
    afterLateResolution.headOid,
    newStatus.headOid,
    "stale flight must not overwrite headOid",
  );
  assert.deepEqual(
    afterLateResolution.events,
    eventsAfterSecond,
    "stale flight must not append events to the event ring",
  );
  assert.equal(diffs, diffsAfterSecond, "stale flight must not invoke onDiff");
});

void test("abandoned flight paused in onPoll must not append events after replacement", async (t) => {
  let clock = 0;
  let calls = 0;
  let diffs = 0;
  const hookEntered = Promise.withResolvers<void>();
  const releaseHook = Promise.withResolvers<void>();
  const poller = createPoller({
    account: signedInAccount,
    now: () => clock,
    intervalMs: 100_000,
    fetchStatus: async () => ({
      headOid: String(++calls),
      updatedAt: `2026-01-0${calls + 1}T00:00:00Z`,
    }),
    onPoll: async (_ref, _prev, next) => {
      if (next.headOid === "1") {
        hookEntered.resolve();
        await releaseHook.promise;
      }
    },
    onDiff: () => {
      diffs++;
    },
  });
  t.after(() => {
    poller.stop();
    releaseHook.resolve();
  });
  poller.track(refA, baseline);
  const first = poller.pollNow(refA);
  await hookEntered.promise;
  clock = 100_001;
  await poller.pollNow(refA);
  const before = poller.activity(refA);
  const diffsBefore = diffs;
  releaseHook.resolve();
  await first;
  assert.deepEqual(
    poller.activity(refA),
    before,
    "expired onPoll continuation must publish no events",
  );
  assert.equal(diffs, diffsBefore, "expired continuation must not invoke onDiff");
});

void test("replacement observing same status must preserve the pending change event", async (t) => {
  let clock = 0;
  let hooks = 0;
  let diffs = 0;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ref = { owner: "o", repo: "r", number: 1 };
  const poller = createPoller({
    account: signedInAccount,
    now: () => clock,
    intervalMs: 100_000,
    fetchStatus: async () => ({ headOid: "B", updatedAt: "t1" }),
    onPoll: async () => {
      if (++hooks === 1) {
        entered.resolve();
        await release.promise;
      }
    },
    onDiff: () => {
      diffs++;
    },
  });
  t.after(() => {
    poller.stop();
    release.resolve();
  });
  poller.track(ref, { headOid: "A", updatedAt: "t0" });
  const first = poller.pollNow(ref);
  await entered.promise;
  clock = 100_001;
  await poller.pollNow(ref);
  release.resolve();
  await first;
  assert.equal(poller.activity(ref).headOid, "B");
  assert.equal(
    poller.activity(ref).events.filter((e) => e.type === "commits").length,
    1,
    "A to B must be reported exactly once",
  );
  assert.equal(diffs, 1, "review refresh must be triggered");
});

void test("async rejecting onDiff does not produce unhandled rejection and error is logged", async (t) => {
  let loggedError = "";
  const ref = { owner: "o", repo: "r", number: 1 };
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ headOid: "B", updatedAt: "t1" }),
    onDiff: async () => {
      throw new Error("R4 async onDiff rejection");
    },
    log: (msg) => {
      loggedError = msg;
    },
  });
  t.after(() => poller.stop());
  poller.track(ref, { headOid: "A", updatedAt: "t0" });
  await poller.pollNow(ref);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    loggedError.includes("R4 async onDiff rejection"),
    "error must be logged via poller logger",
  );
});

void test("abandoned fetch cannot invoke publishing onPoll hook after replacement", async (t) => {
  let clock = 0;
  let calls = 0;
  const first = Promise.withResolvers<PrStatus>();
  const published: string[] = [];
  const ref = { owner: "o", repo: "r", number: 1 };
  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    intervalMs: 100_000,
    fetchStatus: async () => (++calls === 1 ? first.promise : { headOid: "B", updatedAt: "t2" }),
    onPoll: async (_ref, _prev, next) => {
      published.push(next.headOid);
    },
  });
  t.after(() => p.stop());
  p.track(ref, { headOid: "A", updatedAt: "t0" });
  const old = p.pollNow(ref);
  clock = 100_001;
  await p.pollNow(ref);
  assert.deepEqual(published, ["B"]);
  first.resolve({ headOid: "stale", updatedAt: "t1" });
  await old;
  assert.deepEqual(published, ["B"], "abandoned result must not reach side-effectful callback");
});

void test("a paused hook must not publish after a newer observation", async (t) => {
  let clock = 0;
  let calls = 0;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const published: string[] = [];
  const ref = { owner: "o", repo: "r", number: 1 };
  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    intervalMs: 100_000,
    fetchStatus: async () => ({ headOid: String(++calls), updatedAt: String(calls) }),
    onPoll: async (_ref, _prev, next, stillCurrent) => {
      if (next.headOid === "1") {
        entered.resolve();
        await release.promise;
      }
      if (!stillCurrent()) return;
      published.push(next.headOid);
    },
  });
  t.after(() => {
    p.stop();
    release.resolve();
  });
  p.track(ref, { headOid: "A", updatedAt: "t0" });
  const old = p.pollNow(ref);
  await entered.promise;
  clock = 100_001;
  await p.pollNow(ref);
  release.resolve();
  await old;
  assert.deepEqual(published, ["2"], "hook must not publish the older result after replacement");
});

void test("settled on a PR not observed for an interval waits for a fresh check, so a switched-to tab reads GitHub's state", async (t) => {
  let currentTime = 1_000_000;
  const moved: PrStatus = {
    headOid: "2222222222222222222222222222222222222222",
    updatedAt: "2026-01-01T00:05:00Z",
  };
  let upstream: PrStatus = baseline;
  let fetches = 0;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => {
      fetches += 1;
      return upstream;
    },
    now: () => currentTime,
    intervalMs: 60_000,
  });
  t.after(() => poller.stop());

  poller.track(refA, baseline);
  // Modern mode with another tab active: refA is cold, so nothing polls it.
  poller.noteActivity(refB);
  assert.equal(poller.isHot(refA), false);

  // The PR moves upstream while its tab sits in the background.
  upstream = moved;
  currentTime += 5 * 60 * 1000;

  await poller.settled(refA);
  assert.equal(poller.status(refA).headMoved, true);
  assert.equal(fetches, 1);
});

void test("settled on a PR observed within the interval answers without a GitHub call", async (t) => {
  let currentTime = 1_000_000;
  let fetches = 0;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => {
      fetches += 1;
      return baseline;
    },
    now: () => currentTime,
    intervalMs: 60_000,
  });
  t.after(() => poller.stop());

  poller.track(refA, baseline);
  currentTime += 59_000;
  await poller.settled(refA);
  assert.equal(fetches, 0);
});

void test("settled does not retry a check that failed within the interval, so a failing or rate-limited PR costs no extra GitHub calls", async (t) => {
  let currentTime = 1_000_000;
  let fetches = 0;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => {
      fetches += 1;
      throw new Error("API rate limit exceeded");
    },
    now: () => currentTime,
    intervalMs: 60_000,
    log: () => {},
  });
  t.after(() => poller.stop());

  poller.track(refA, baseline);
  currentTime += 5 * 60 * 1000;
  await poller.settled(refA);
  assert.equal(fetches, 1);

  // The client's next status read, 30s later, must not ask GitHub again.
  currentTime += 30_000;
  await poller.settled(refA);
  assert.equal(fetches, 1);
});
