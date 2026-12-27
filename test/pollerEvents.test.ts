// Poller events: one shared event baseline across status and identity tiers,
// sequence watermarks, stack events, and combined typed/generic diffing.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createPoller, diffStatus, type PrStatus, type QueueObservation } from "../src/poller.ts";
import { pollObservationFrom } from "../src/providers/github/status.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import type { PrRef } from "../src/sessions.ts";
import type { PrIdentity, PrStackSummaryRead } from "@purr/api-types";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { signedInAccount } from "./helpers/signedInAccount.ts";

const refA: PrRef = { owner: "octo", repo: "purr", number: 1 };

const baselineStatusA: PrStatus = {
  headOid: "1111111111111111111111111111111111111111",
  updatedAt: "2026-01-01T00:00:00Z",
  prState: "OPEN",
  isDraft: false,
  title: "PR A",
  checks: {
    overall: "success",
    checks: [],
  },
};

const makeIdentity = (
  head: string,
  extra?: Partial<PrIdentity>,
): PrIdentity & { headRefOid: string } => ({
  title: "PR A",
  headRefOid: head,
  asOf: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  ...extra,
});

void test("hot→cold→hot reports a head change once", async (t) => {
  let statusHead = "1111111111111111111111111111111111111111";
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ ...baselineStatusA, headOid: statusHead }),
  });
  t.after(() => poller.stop());

  // 1. Seed as hot PR with head 1111
  poller.track(refA, baselineStatusA);
  assert.equal(poller.activity(refA).events.length, 0);

  // 2. Identity tier (cold) observes head 2222
  const handle1 = poller.beginObservation(refA);
  poller.observe(handle1, "identity", {
    kind: "ok",
    value: makeIdentity("2222222222222222222222222222222222222222"),
  });

  const coldEvents = poller.activity(refA).events;
  assert.equal(coldEvents.length, 1, "cold identity observation emits commits event");
  assert.equal(coldEvents[0]?.type, "commits");
  if (coldEvents[0]?.type === "commits") {
    assert.equal(coldEvents[0].from, "1111111111111111111111111111111111111111");
    assert.equal(coldEvents[0].to, "2222222222222222222222222222222222222222");
  }

  // 3. Hot status tier observes head 2222
  statusHead = "2222222222222222222222222222222222222222";
  await poller.pollNow(refA);

  const hotEvents = poller.activity(refA).events;
  assert.equal(
    hotEvents.length,
    1,
    "hot tier poll does not re-emit commits event already recorded by identity tier",
  );
});

void test("a delayed older status after a newer identity does not report B→A", async (t) => {
  const gate = Promise.withResolvers<PrStatus>();
  const poller = createPoller({ account: signedInAccount, fetchStatus: async () => gate.promise });
  t.after(async () => {
    gate.resolve(baselineStatusA);
    await pendingPoll.catch(() => {});
    poller.stop();
  });

  poller.track(refA, baselineStatusA);
  assert.equal(poller.activity(refA).events.length, 0);

  // Status fetch starts at seq 2, but hangs on gate
  const pendingPoll = poller.pollNow(refA);

  // Identity tier observes head 2222 at seq 3
  const newerHandle = poller.beginObservation(refA);
  poller.observe(newerHandle, "identity", {
    kind: "ok",
    value: makeIdentity("2222222222222222222222222222222222222222"),
  });

  assert.equal(poller.activity(refA).events.length, 1);
  assert.equal(poller.activity(refA).events[0]?.type, "commits");

  // Delayed status fetch with old head 1111 resolves
  gate.resolve({ ...baselineStatusA, headOid: "1111111111111111111111111111111111111111" });
  await pendingPoll;

  // Stale status fetch must not report reverse commits B→A
  const events = poller.activity(refA).events;
  assert.equal(events.length, 1, "delayed older status must not emit reverse commits event");
  assert.equal(events[0]?.type, "commits");
  if (events[0]?.type === "commits") {
    assert.equal(events[0].from, "1111111111111111111111111111111111111111");
    assert.equal(events[0].to, "2222222222222222222222222222222222222222");
  }
});

void test("the generic activity event is emitted only when no typed event fired across the combined shared/status-only diff", async (t) => {
  let statusToReturn: PrStatus = { ...baselineStatusA };
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => statusToReturn,
  });
  t.after(() => poller.stop());

  poller.track(refA, baselineStatusA);

  // 1. Shared-field change (commits) + updatedAt move -> emits commits, NOT activity
  statusToReturn = {
    ...baselineStatusA,
    headOid: "2222222222222222222222222222222222222222",
    updatedAt: "2026-01-01T00:05:00Z",
  };
  await poller.pollNow(refA);
  let events = poller.activity(refA).events;
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "commits");

  // 2. Status-only change (checks) + updatedAt move -> emits checks, NOT activity
  statusToReturn = {
    ...statusToReturn,
    checks: { overall: "failure", checks: [] },
    updatedAt: "2026-01-01T00:10:00Z",
  };
  await poller.pollNow(refA);
  events = poller.activity(refA).events;
  assert.equal(events.length, 2);
  assert.equal(events[0]?.type, "checks");

  // 3. Neither shared nor status-only typed fields changed, but updatedAt moved -> emits generic activity
  statusToReturn = {
    ...statusToReturn,
    updatedAt: "2026-01-01T00:15:00Z",
  };
  await poller.pollNow(refA);
  events = poller.activity(refA).events;
  assert.equal(events.length, 3);
  assert.equal(events[0]?.type, "activity");
});

void test("joining, leaving and moving within a stack emit stack events", async (t) => {
  let statusToReturn: PrStatus = {
    ...baselineStatusA,
    stack: null, // confirmed not in a stack
  };
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => statusToReturn,
  });
  t.after(() => poller.stop());

  poller.track(refA, statusToReturn);
  assert.equal(poller.activity(refA).events.length, 0);

  // 1. Joining a stack: null -> { number: 42, size: 3, position: 1, baseRefName: "main" }
  const stack1: PrStackSummaryRead = { number: 42, size: 3, position: 1, baseRefName: "main" };
  statusToReturn = {
    ...statusToReturn,
    stack: stack1,
    updatedAt: "2026-01-01T00:05:00Z",
  };
  await poller.pollNow(refA);

  let events = poller.activity(refA).events;
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "stack");
  if (events[0]?.type === "stack") {
    assert.equal(events[0].from, null);
    assert.deepEqual(events[0].to, stack1);
  }

  // 2. Moving within a stack: position 1 -> position 2
  const stack2: PrStackSummaryRead = { number: 42, size: 3, position: 2, baseRefName: "main" };
  statusToReturn = {
    ...statusToReturn,
    stack: stack2,
    updatedAt: "2026-01-01T00:10:00Z",
  };
  await poller.pollNow(refA);

  events = poller.activity(refA).events;
  assert.equal(events.length, 2);
  assert.equal(events[0]?.type, "stack");
  if (events[0]?.type === "stack") {
    assert.deepEqual(events[0].from, stack1);
    assert.deepEqual(events[0].to, stack2);
  }

  // 3. Leaving a stack: stack2 -> null
  statusToReturn = {
    ...statusToReturn,
    stack: null,
    updatedAt: "2026-01-01T00:15:00Z",
  };
  await poller.pollNow(refA);

  events = poller.activity(refA).events;
  assert.equal(events.length, 3);
  assert.equal(events[0]?.type, "stack");
  if (events[0]?.type === "stack") {
    assert.deepEqual(events[0].from, stack2);
    assert.equal(events[0].to, null);
  }
});

void test("absent stack keys emit nothing", async (t) => {
  let statusToReturn: PrStatus = {
    ...baselineStatusA,
    stack: undefined, // absent
  };
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => statusToReturn,
  });
  t.after(() => poller.stop());

  poller.track(refA, statusToReturn);

  // 1. Another poll with stack undefined -> no stack event
  statusToReturn = {
    ...statusToReturn,
    updatedAt: "2026-01-01T00:05:00Z",
  };
  await poller.pollNow(refA);
  assert.equal(poller.activity(refA).events.filter((e) => e.type === "stack").length, 0);

  // 2. Poll with stack confirmed null for the first time (seeding stack state) -> no stack event
  statusToReturn = {
    ...statusToReturn,
    stack: null,
    updatedAt: "2026-01-01T00:10:00Z",
  };
  await poller.pollNow(refA);
  assert.equal(poller.activity(refA).events.filter((e) => e.type === "stack").length, 0);

  // 3. Poll joining a stack
  const stackInfo: PrStackSummaryRead = { number: 42, size: 2, position: 1, baseRefName: "main" };
  statusToReturn = {
    ...statusToReturn,
    stack: stackInfo,
    updatedAt: "2026-01-01T00:15:00Z",
  };
  await poller.pollNow(refA);
  assert.equal(poller.activity(refA).events.filter((e) => e.type === "stack").length, 1);

  // 4. Subsequent poll with stack undefined (e.g. from a source that omits stack keys) -> no extra stack event
  statusToReturn = {
    ...statusToReturn,
    stack: undefined,
    updatedAt: "2026-01-01T00:20:00Z",
  };
  await poller.pollNow(refA);
  assert.equal(
    poller.activity(refA).events.filter((e) => e.type === "stack").length,
    1,
    "absent stack keys in subsequent poll must not emit stack event",
  );

  // 5. Direct diffStatus with undefined on either side emits nothing
  const at = "2026-01-01T00:25:00Z";
  assert.deepEqual(
    diffStatus(
      { ...baselineStatusA, stack: undefined },
      { ...baselineStatusA, stack: stackInfo },
      at,
    ).filter((e) => e.type === "stack"),
    [],
    "absent prev stack emits no stack event",
  );
  assert.deepEqual(
    diffStatus(
      { ...baselineStatusA, stack: stackInfo },
      { ...baselineStatusA, stack: undefined },
      at,
    ).filter((e) => e.type === "stack"),
    [],
    "absent next stack emits no stack event",
  );
});

void test("status event candidates are revalidated after merge classification yields", async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<null>();
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({
      ...baselineStatusA,
      headOid: "B",
      prState: "MERGED",
      updatedAt: "t1",
    }),
    ownMergeState: async () => {
      entered.resolve();
      return release.promise;
    },
  });
  t.after(() => {
    p.stop();
    release.resolve(null);
  });
  p.track(refA, baselineStatusA);
  const pending = p.pollNow(refA);
  await entered.promise;
  p.observe(p.beginObservation(refA), "identity", {
    kind: "ok",
    value: { ...makeIdentity("C"), state: "CLOSED" },
  });
  const before = p.activity(refA).events;
  release.resolve(null);
  await pending;
  assert.deepEqual(
    p.activity(refA).events,
    before,
    "older prepared shared events must not be published after newer baseline",
  );
});

void test("head fetch reports a new head exactly once after all responses settle", async (t) => {
  let clock = 0;
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ ...baselineStatusA, headOid: "B", updatedAt: "t1" }),
    now: () => clock,
    intervalMs: 100_000,
  });
  t.after(() => p.stop());
  p.track(refA, baselineStatusA);
  clock = 100_001;
  await p.currentHeadOid(refA);
  await p.pollNow(refA);
  assert.equal(
    p.activity(refA).events.filter((e) => e.type === "commits").length,
    1,
    "head-fetch must not silently consume the event",
  );
});

void test("identity-only open PR retains its events without a status tracking entry", (t) => {
  const p = createPoller({ account: signedInAccount, fetchStatus: async () => baselineStatusA });
  t.after(() => p.stop());
  p.noteOpen([refA]);
  p.observe(p.beginObservation(refA), "identity", { kind: "ok", value: makeIdentity("A") });
  p.observe(p.beginObservation(refA), "identity", { kind: "ok", value: makeIdentity("B") });
  assert.equal(p.activity(refA).events.filter((e) => e.type === "commits").length, 1);
});

void test("status parser stack survives the server poll mapper", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "PurrPullRequestStatus",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_1",
            number: 1,
            headRefOid: "A",
            updatedAt: "t0",
            title: "test",
            state: "OPEN",
            isDraft: false,
            stackEntry: { position: 1 },
            stack: { number: 42, size: 2, baseRefName: "main" },
          },
        },
      },
    }),
  );
  const status = await gh.github.pullRequestStatusFor("o/r", 1, {
    capabilities: PROVIDER_COLUMNS.github,
  });
  const expected = { number: 42, size: 2, position: 1, baseRefName: "main" };
  assert.deepEqual(status.stack, expected);
  assert.deepEqual(
    pollObservationFrom(status, PROVIDER_COLUMNS.github).stack,
    expected,
    "real poll mapping must preserve the parsed field",
  );
});

void test("review-only status observation emits typed review event without a checks property", (t) => {
  const p = createPoller({ account: signedInAccount, fetchStatus: async () => baselineStatusA });
  t.after(() => p.stop());
  p.track(refA, { headOid: "A", updatedAt: "t0" });
  p.observe(p.beginObservation(refA), "status", {
    kind: "ok",
    value: {
      headOid: "A",
      updatedAt: "t1",
      review: {
        decision: "approved",
        githubDecision: "APPROVED",
        reviewRequired: false,
        approvedBy: ["alice"],
        changesRequestedBy: [],
        commentedBy: [],
        dismissed: [],
        awaiting: [],
        latest: null,
        reviewers: [
          {
            login: "alice",
            state: "APPROVED",
            reviewedCommitOid: "A",
            stale: false,
            submittedAt: "2026-01-01T00:00:00Z",
          },
        ],
      },
    },
  });
  assert.equal(p.activity(refA).events[0]?.type, "review");
});

void test("acknowledgement cannot rewind an identity-advanced head baseline", async (t) => {
  let clock = 1000;
  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    fetchStatus: async () => ({ ...baselineStatusA, headOid: "B", updatedAt: "t2" }),
  });
  t.after(() => p.stop());
  p.track(refA, baselineStatusA);
  clock = 2000;
  p.observe(p.beginObservation(refA), "identity", { kind: "ok", value: makeIdentity("B") });
  clock = 3000;
  p.beginOwnMutation(refA);
  await p.acknowledgeOwnUpdate(p.beginObservation(refA), { headOid: "", updatedAt: "t2" });
  p.endOwnMutation(refA);
  await p.pollNow(refA);
  assert.equal(
    p.activity(refA).events.filter((e) => e.type === "commits").length,
    1,
    "one head change across identity, acknowledgement, and status",
  );
});

void test("acknowledgement must not label status-A checks with identity head B", (t) => {
  const baseWithFailingCheck: PrStatus = {
    headOid: "A",
    updatedAt: "t0",
    prState: "OPEN",
    checks: {
      overall: "failure",
      checks: [
        {
          name: "for-A",
          checkKey: "opaque-A",
          workflowName: null,
          status: "COMPLETED",
          conclusion: "FAILURE",
          url: null,
          startedAt: null,
          completedAt: null,
        },
      ],
    },
  };
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baseWithFailingCheck,
  });
  t.after(() => p.stop());
  p.track(refA, baseWithFailingCheck);
  p.observe(p.beginObservation(refA), "identity", {
    kind: "ok",
    value: { headRefOid: "B", title: "B", asOf: "2026-01-01T00:00:00Z", updatedAt: "t1" },
  });
  void p.acknowledgeOwnUpdate(p.beginObservation(refA), {
    ...baseWithFailingCheck,
    updatedAt: "t2",
    title: "own title",
  });
  assert.equal(
    p.checks(refA).headOid,
    "A",
    "acknowledgement must preserve status record head rather than borrow identity fields",
  );
});

void test("generic-only acknowledgement suppresses activity event outside a mutation window", (t) => {
  const p = createPoller({ account: signedInAccount, fetchStatus: async () => baselineStatusA });
  t.after(() => p.stop());
  p.track(refA, baselineStatusA);
  void p.acknowledgeOwnUpdate(p.beginObservation(refA), {
    ...baselineStatusA,
    updatedAt: "t1",
    checks: { overall: "success", checks: [] },
  });
  assert.equal(
    p.activity(refA).events.length,
    0,
    "generic-only acknowledgement produces no activity events",
  );
});

void test("dropping a settled own merge must not create generic activity", async (t) => {
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({
      ...baselineStatusA,
      updatedAt: "t1",
      prState: "MERGED",
      lifecycle: {
        merged: { at: "2026-01-01T00:00:00Z", by: null, commitOid: "merge", into: "main" },
        closedAt: null,
      },
    }),
    ownMergeState: async () => ({ opId: "op", settled: true, mergeCommitOid: "merge" }),
  });
  t.after(() => p.stop());
  p.track(refA, baselineStatusA);
  await p.pollNow(refA);
  assert.deepEqual(
    p.activity(refA).events,
    [],
    "withheld own typed merge must not become a generic event",
  );
});

void test("account reset cancels held transitions before their timer can publish", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const p = createPoller({
    account: gh.account,
    fetchStatus: async () => ({ ...baselineStatusA, updatedAt: "t1", prState: "MERGED" }),
    ownMergeState: async () => ({ opId: "op", settled: false }),
  });
  t.after(() => p.stop());
  p.track(refA, baselineStatusA);
  await p.pollNow(refA);
  assert.equal(p.activity(refA).events.length, 0);
  await gh.account.switchUser("token_B", { id: "U_B", login: "userB" });
  gh.account.advance(60000);
  await gh.account.lease();
  p.observe(p.beginObservation(refA), "status", { kind: "ok", value: baselineStatusA });
  t.mock.timers.tick(120_001);
  assert.deepEqual(
    p.activity(refA).events,
    [],
    "old account held timer must not repopulate the new event ring",
  );
});

void test("status-only events unchanged", () => {
  const at = "2026-01-01T00:05:00Z";
  const prev: PrStatus = {
    ...baselineStatusA,
    checks: { overall: "running", checks: [] },
  };
  const next: PrStatus = {
    ...baselineStatusA,
    checks: { overall: "failure", checks: [] },
  };
  const events = diffStatus(prev, next, at);
  assert.deepEqual(events, [{ type: "checks", at, from: "running", to: "failure" }]);
});

void test("old-account queue response cannot append into the reset event ring", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const ref = { owner: "o", repo: "r", number: 1 };
  const base = { headOid: "A", updatedAt: "t0" };
  const gate = Promise.withResolvers<Map<string, QueueObservation>>();
  let calls = 0;
  const first: QueueObservation = {
    baseRefName: "main",
    stackBaseRefName: null,
    autoMerge: null,
    queue: {
      entryId: "old-account-entry",
      position: 3,
      state: "QUEUED",
      enqueuedAt: "2026-01-01T00:00:00Z",
      estimatedTimeToMerge: 60,
    },
  };
  const p = createPoller({
    account: gh.account,
    intervalMs: 1000,
    fetchStatus: async () => base,
    fetchQueueStatus: async () => (++calls === 1 ? new Map([["o/r#1", first]]) : gate.promise),
  });
  t.after(() => {
    p.stop();
    gate.resolve(new Map());
  });
  p.track(ref, base);
  t.mock.timers.tick(1000);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(calls, 1);
  t.mock.timers.tick(1000);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(calls, 2);
  await gh.account.switchUser("token_B", { id: "U_B", login: "userB" });
  gh.account.advance(60000);
  await gh.account.lease();
  p.observe(p.beginObservation(ref), "status", { kind: "ok", value: base });
  assert.deepEqual(p.activity(ref).events, []);
  gate.resolve(new Map([["o/r#1", { ...first, queue: null }]]));
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.deepEqual(
    p.activity(ref).events,
    [],
    "old queue flight must not resurrect account-A events",
  );
});

void test("pending queue-target answer cannot repopulate after account reset", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const ref = { owner: "o", repo: "r", number: 1 };
  const base = { headOid: "A", updatedAt: "t0", prState: "OPEN" as const };
  const gate = Promise.withResolvers<boolean>();
  let calls = 0;
  const p = createPoller({
    account: gh.account,
    intervalMs: 1000,
    fetchStatus: async () => base,
    fetchQueueStatus: async () =>
      new Map([
        ["o/r#1", { baseRefName: "main", stackBaseRefName: null, autoMerge: null, queue: null }],
      ]),
    queueExists: async () => {
      calls++;
      return gate.promise;
    },
  });
  t.after(() => p.stop());
  p.track(ref, base);
  t.mock.timers.tick(1000);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(calls, 1);
  await gh.account.switchUser("token_B", { id: "U_B", login: "userB" });
  gh.account.advance(60000);
  await gh.account.lease();
  assert.equal(p.queueTarget(ref), null);
  gate.resolve(true);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(p.queueTarget(ref), null);
});
