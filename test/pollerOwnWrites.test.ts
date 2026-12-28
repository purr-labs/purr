import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

import { createPoller } from "../src/poller.ts";
import type { PrStatus, QueueObservation } from "../src/poller.ts";
import type { PrRef } from "../src/sessions.ts";
import type { Account } from "../src/account/account.ts";
import { pollObservationFrom } from "../src/providers/github/status.ts";
import { normalizePullRequestStatus } from "../src/github.ts";
import { mapGhPullRequestStatusFromNode } from "../src/prQueries.ts";
import { computeReviewers, deriveReviewState } from "../src/reviewState.ts";
import type {
  ChecksOverallState,
  PrLifecyclePayload,
  ReviewerStatusPayload,
  ReviewStatePayload,
} from "@purr/api-types";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { reviewPillLabel } from "../web/src/lib/reviewPill.ts";
import { signedInAccount } from "./helpers/signedInAccount.ts";

const REF: PrRef = { owner: "o", repo: "r", number: 1 };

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
const emptyChecks = { overall: "none" as ChecksOverallState, checks: [] };

const reviewer = (
  login: string,
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "REQUESTED",
): ReviewerStatusPayload => ({
  login,
  state,
  reviewedCommitOid: "commit1",
  stale: false,
  submittedAt: "2026-09-01T00:00:00Z",
});

const statusNode = (overrides: Partial<PrStatus> = {}): PrStatus => ({
  headOid: "headA",
  updatedAt: "2026-09-01T00:00:00Z",
  prState: "OPEN",
  isDraft: false,
  checks: emptyChecks,
  review: emptyReview,
  lifecycle: emptyLifecycle,
  ...overrides,
});

/* ------------------------------------------------- Task 5 step 1 tests */

void test("my approval and another reviewer's change request in one poll: activity() returns only the other's", async (t) => {
  const gh = fakeGitHub(t, { login: "alice" });
  await gh.account.lease();
  let currentStatus = statusNode({ updatedAt: "t0" });
  const p = createPoller({
    account: gh.account,
    fetchStatus: async () => currentStatus,
  });
  t.after(() => p.stop());

  p.track(REF, currentStatus);

  currentStatus = statusNode({
    updatedAt: "t1",
    review: reviewWith([reviewer("alice", "APPROVED"), reviewer("bob", "CHANGES_REQUESTED")]),
  });

  await p.pollNow(REF);

  const events = p.activity(REF).events;
  assert.equal(events.length, 1, "only bob's review event should be visible in activity()");
  assert.equal(events[0]?.type, "review");
  assert.equal(events[0]?.login, "bob");
  assert.equal(events[0]?.state, "CHANGES_REQUESTED");
});

void test("another actor's state change first seen by the acknowledgement re-read becomes an event, not a silent baseline", async (t) => {
  const gh = fakeGitHub(t, { login: "alice" });
  await gh.account.lease();
  const baseline = statusNode({ prState: "OPEN", updatedAt: "t0" });
  const p = createPoller({
    account: gh.account,
    fetchStatus: async () => baseline,
  });
  t.after(() => p.stop());

  p.track(REF, baseline);

  p.beginOwnMutation(REF);
  await p.acknowledgeOwnUpdate(p.beginObservation(REF), {
    ...baseline,
    updatedAt: "t1",
    prState: "CLOSED",
  });
  p.endOwnMutation(REF);

  const events = p.activity(REF).events;
  const stateEvent = events.find((e) => e.type === "state");
  assert.ok(stateEvent, "state event should be emitted by acknowledgement re-read");
  assert.equal(stateEvent.from, "OPEN");
  assert.equal(stateEvent.to, "CLOSED");
});

void test("the login is captured per observation (a switch between begin and response does not mislabel)", async (t) => {
  const gh = fakeGitHub(t, { login: "alice" });
  await gh.account.lease();
  let activeLogin = "alice";
  const accountMock: Account = {
    ...gh.account,
    state: () => {
      const s = gh.account.state();
      return s.kind === "signed-in"
        ? { ...s, principal: { ...s.principal, login: activeLogin } }
        : s;
    },
  };
  const baseline = statusNode({ updatedAt: "t0" });
  const p = createPoller({
    account: accountMock,
    fetchStatus: async () => baseline,
  });
  t.after(() => p.stop());

  p.track(REF, baseline);

  // Begin observation as alice
  const handle = p.beginObservation(REF);

  // Active login changes to bob before the observation outcome is committed
  activeLogin = "bob";

  // Commit response with a review by alice
  p.observe(handle, "status", {
    kind: "ok",
    value: statusNode({
      updatedAt: "t1",
      review: reviewWith([reviewer("alice", "APPROVED")]),
    }),
  });

  // Alice was the login at beginObservation, so it must be recognized as own review
  const events = p.activity(REF).events;
  assert.equal(
    events.length,
    0,
    "alice's review must be treated as own review and omitted from activity()",
  );
});

void test("a maintainer dismissing my approval is shown", async (t) => {
  const gh = fakeGitHub(t, { login: "alice" });
  await gh.account.lease();
  let currentStatus = statusNode({
    updatedAt: "t0",
    review: reviewWith([reviewer("alice", "APPROVED")]),
  });
  const p = createPoller({
    account: gh.account,
    fetchStatus: async () => currentStatus,
  });
  t.after(() => p.stop());

  p.track(REF, currentStatus);

  // Maintainer dismisses alice's review
  currentStatus = statusNode({
    updatedAt: "t1",
    review: reviewWith([reviewer("alice", "DISMISSED")]),
  });

  await p.pollNow(REF);

  const events = p.activity(REF).events;
  assert.equal(events.length, 1, "dismissal must be shown even for own login");
  assert.equal(events[0]?.type, "review");
  assert.equal(events[0]?.login, "alice");
  assert.equal(events[0]?.state, "DISMISSED");
});

void test("a poll during a write (successful or failed) shows another actor's typed events", async (t) => {
  const gh = fakeGitHub(t, { login: "alice" });
  await gh.account.lease();
  let currentStatus = statusNode({ updatedAt: "t0" });
  const p = createPoller({
    account: gh.account,
    fetchStatus: async () => currentStatus,
  });
  t.after(() => p.stop());

  p.track(REF, currentStatus);

  p.beginOwnMutation(REF);

  // Another actor bob reviews while mutation is in flight
  currentStatus = statusNode({
    updatedAt: "t1",
    review: reviewWith([reviewer("bob", "APPROVED")]),
  });

  await p.pollNow(REF);

  const eventsDuring = p.activity(REF).events;
  assert.equal(eventsDuring.length, 1, "bob's review must show during the write");
  assert.equal(eventsDuring[0]?.type, "review");
  assert.equal(eventsDuring[0]?.login, "bob");

  p.endOwnMutation(REF);

  const eventsAfter = p.activity(REF).events;
  assert.equal(eventsAfter.length, 1, "bob's review must persist after write ends");
});

void test("an ordinary poll during my own comment does not light the badge", async (t) => {
  const gh = fakeGitHub(t, { login: "alice" });
  await gh.account.lease();
  let currentStatus = statusNode({ updatedAt: "t0" });
  const p = createPoller({
    account: gh.account,
    fetchStatus: async () => currentStatus,
  });
  t.after(() => p.stop());

  p.track(REF, currentStatus);

  // Own comment mutation begins
  p.beginOwnMutation(REF);

  // Alice comments: GitHub already has the comment and new updatedAt
  currentStatus = statusNode({
    updatedAt: "t1",
    review: reviewWith([reviewer("alice", "COMMENTED")]),
  });

  await p.pollNow(REF);

  assert.equal(p.activity(REF).events.length, 0, "own comment should not be emitted to activity()");
  assert.equal(p.status(REF).changed, false, "own comment should not light the badge");

  await p.acknowledgeOwnUpdate(p.beginObservation(REF), { ...currentStatus, updatedAt: "t1" });
  p.endOwnMutation(REF);
  assert.equal(p.status(REF).changed, false, "badge remains unlit after mutation ends");
});

void test("drift shown before a write stays shown after it", async (t) => {
  const gh = fakeGitHub(t, { login: "alice" });
  await gh.account.lease();
  let currentStatus = statusNode({ updatedAt: "t0" });
  const p = createPoller({
    account: gh.account,
    fetchStatus: async () => currentStatus,
  });
  t.after(() => p.stop());

  p.track(REF, currentStatus);

  // Upstream moves updatedAt to t1 without typed changes -> generic drift
  currentStatus = statusNode({ updatedAt: "t1" });
  await p.pollNow(REF);

  assert.equal(p.status(REF).changed, true, "precondition: generic drift shown before write");

  // Own write starts
  p.beginOwnMutation(REF);
  assert.equal(p.status(REF).changed, true, "drift stays shown while mutating");

  // Write finishes and acknowledges with t2
  await p.acknowledgeOwnUpdate(p.beginObservation(REF), { ...currentStatus, updatedAt: "t2" });
  p.endOwnMutation(REF);

  assert.equal(
    p.status(REF).changed,
    true,
    "drift shown before write must stay shown after acknowledgement",
  );
  assert.equal(p.status(REF).updatedAt, "t2");
});

void test("queue events during own mutations behave as today", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const queue1: QueueObservation = {
    baseRefName: "main",
    stackBaseRefName: null,
    queue: {
      entryId: "MQE_1",
      position: 1,
      state: "QUEUED",
      enqueuedAt: "2026-10-05T12:00:00Z",
      estimatedTimeToMerge: 60,
    },
    autoMerge: null,
  };
  const queue2: QueueObservation = {
    baseRefName: "main",
    stackBaseRefName: null,
    queue: {
      entryId: "MQE_1",
      position: 2,
      state: "QUEUED",
      enqueuedAt: "2026-10-05T12:00:00Z",
      estimatedTimeToMerge: 120,
    },
    autoMerge: null,
  };
  let queueResponse: Map<string, QueueObservation> = new Map([["o/r#1", queue1]]);
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => statusNode({ updatedAt: "t0" }),
    fetchQueueStatus: async () => queueResponse,
    intervalMs: 1000,
    idleMs: 60000,
  });
  t.after(() => p.stop());

  p.touch(REF, statusNode({ updatedAt: "t0" }));
  for (let i = 0; i < 40; i++) await Promise.resolve();
  assert.ok(p.status(REF).queueRevision?.includes("MQE_1"));

  // While in own mutation, queue status changes to position 2
  p.beginOwnMutation(REF);
  queueResponse = new Map([["o/r#1", queue2]]);
  await p.acknowledgeOwnUpdate(p.beginObservation(REF), statusNode({ updatedAt: "t1" }));
  p.endOwnMutation(REF);

  // The first queue tick after own mutation reseeds instead of diffing (two-part rule part 2)
  t.mock.timers.tick(1000);
  for (let i = 0; i < 40; i++) await Promise.resolve();
  const queueEvents = p.activity(REF).events.filter((e) => e.type === "queue");
  assert.deepEqual(queueEvents, [], "first queue poll after mutation folds in silently");

  // A subsequent independent queue change DOES emit a queue event
  const queue3: QueueObservation = {
    ...queue1,
    queue: { ...queue1.queue!, position: 3 },
  };
  queueResponse = new Map([["o/r#1", queue3]]);
  t.mock.timers.tick(1000);
  for (let i = 0; i < 40; i++) await Promise.resolve();
  const queueEventsAfter = p.activity(REF).events.filter((e) => e.type === "queue");
  assert.equal(
    queueEventsAfter.length,
    1,
    "independent queue change after mutation emits a queue event",
  );
});

void test("computeReviewers handles null or missing author on raw review without throwing", () => {
  const rawReviews = [
    {
      author: null,
      state: "APPROVED" as const,
      commit: { oid: "c1" },
      submittedAt: "2026-01-01T00:00:00Z",
    },
    {
      author: { login: "" },
      state: "CHANGES_REQUESTED" as const,
      commit: { oid: "c1" },
      submittedAt: "2026-01-01T00:00:00Z",
    },
    {
      author: { login: "alice" },
      state: "APPROVED" as const,
      commit: { oid: "c1" },
      submittedAt: "2026-01-01T00:00:00Z",
    },
  ];
  const reviewers = computeReviewers([], rawReviews, "c1");
  assert.equal(reviewers.length, 1);
  assert.equal(reviewers[0]?.login, "alice");
});

const base: PrStatus = {
  headOid: "A",
  updatedAt: "t0",
  prState: "OPEN",
  baseRefName: "main",
  isDraft: false,
  checks: { overall: "none", checks: [] },
};

void test("the server acknowledgement wiring cannot overwrite a newer poll with an older re-read", async (t) => {
  const gate = Promise.withResolvers<PrStatus>();
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ ...base, prState: "CLOSED", updatedAt: "t2" }),
  });
  t.after(() => p.stop());
  p.track(REF, base);
  p.beginOwnMutation(REF);
  const handle = p.beginObservation(REF);
  const oldAck = (async () => {
    const answer = await gate.promise;
    await p.acknowledgeOwnUpdate(handle, answer);
  })();
  await p.pollNow(REF);
  assert.equal(p.checks(REF).prState, "CLOSED");
  gate.resolve({ ...base, updatedAt: "t1" });
  await oldAck;
  p.endOwnMutation(REF);
  assert.equal(
    p.checks(REF).prState,
    "CLOSED",
    "the older acknowledgement response must not receive a fresh winning sequence",
  );
});

void test("a head move first seen by the actual acknowledgement mapper becomes a commit event", (t) => {
  const p = createPoller({ account: signedInAccount, fetchStatus: async () => base });
  t.after(() => p.stop());
  p.track(REF, base);
  p.beginOwnMutation(REF);
  const reread = normalizePullRequestStatus(
    mapGhPullRequestStatusFromNode({
      id: "PR_1",
      number: 1,
      headRefOid: "B",
      updatedAt: "t1",
      state: "OPEN",
      baseRefName: "main",
    }),
  );
  void p.acknowledgeOwnUpdate(
    p.beginObservation(REF),
    pollObservationFrom(reread, PROVIDER_COLUMNS.github),
  );
  p.endOwnMutation(REF);
  assert.equal(
    p.checks(REF).headOid,
    "B",
    "the complete acknowledgement observation includes the re-read head",
  );
  assert.equal(p.activity(REF).events.filter((e) => e.type === "commits").length, 1);
});

for (const path of ["identity", "head"] as const) {
  void test(`${path} observation during a write withholds generic activity`, async (t) => {
    let clock = 0;
    const p = createPoller({
      account: signedInAccount,
      now: () => clock,
      intervalMs: 100000,
      fetchStatus: async () => ({ ...base, updatedAt: "t1" }),
      fetchIdentitiesDetailed: async () => ({
        byKey: {
          "o/r#1": {
            kind: "ok",
            identity: {
              title: "PR",
              headRefOid: "A",
              state: "OPEN",
              isDraft: false,
              baseRefName: "main",
              updatedAt: "t1",
              asOf: "2026-01-01T00:00:00Z",
            },
          },
        },
      }),
    });
    t.after(() => p.stop());
    p.track(REF, base);
    p.beginOwnMutation(REF);
    if (path === "identity") await p.identityTier.ensure([REF], "scheduled");
    else {
      clock = 100001;
      await p.currentHeadOid(REF);
    }
    assert.equal(p.status(REF).changed, false);
    assert.deepEqual(
      p.activity(REF).events,
      [],
      "generic suppression belongs to common commit policy",
    );
  });
}

void test("an unrelated writer sees somebody else merge during its acknowledgement", (t) => {
  const p = createPoller({ account: signedInAccount, fetchStatus: async () => base });
  t.after(() => p.stop());
  p.track(REF, base);
  p.beginOwnMutation(REF);
  void p.acknowledgeOwnUpdate(p.beginObservation(REF), {
    ...base,
    updatedAt: "t1",
    prState: "MERGED",
    lifecycle: {
      merged: { by: "bob", at: "2026-01-01T00:00:00Z", commitOid: "bob-merge", into: "main" },
      closedAt: null,
    },
  });
  p.endOwnMutation(REF);
  assert.ok(
    p.activity(REF).events.some((e) => e.type === "state" && e.to === "MERGED"),
    "mutating is not evidence that this was our merge",
  );
});

void test("generic suppression observes mutation state at the actual commit, not before an await", async (t) => {
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => {
      queueMicrotask(() => queueMicrotask(() => p.beginOwnMutation(REF)));
      return { ...base, updatedAt: "t1" };
    },
  });
  t.after(() => p.stop());
  p.track(REF, base);
  await p.pollNow(REF);
  assert.equal(p.status(REF).changed, false);
  assert.deepEqual(p.activity(REF).events, []);
});

void test("acknowledgement waits for genuinely asynchronous own-operation state before classifying a merge", async (t) => {
  const gate = Promise.withResolvers<{ opId: string; settled: false }>();
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ headOid: "A", updatedAt: "t0" }),
    ownMergeState: () => gate.promise,
  });
  t.after(() => {
    p.stop();
    gate.resolve({ opId: "ours-persisted", settled: false });
  });
  p.track(REF, { headOid: "A", updatedAt: "t0", prState: "OPEN" });
  p.beginOwnMutation(REF);
  void p.acknowledgeOwnUpdate(p.beginObservation(REF), {
    headOid: "A",
    updatedAt: "t1",
    prState: "MERGED",
    lifecycle: {
      merged: { by: "alice", at: "2026-01-01T00:00:00Z", commitOid: "ours", into: "main" },
      closedAt: null,
    },
  });
  const before = p.activity(REF).events;
  gate.resolve({ opId: "ours-persisted", settled: false });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.deepEqual(
    before,
    [],
    "a pending persisted-operation read is not evidence that the merge is external",
  );
});

void test("a delayed own-operation lookup must not replace its operation id with a PR key", async (t) => {
  const gate = Promise.withResolvers<{ opId: string; settled: false }>();
  const merges = new Set(["o/r#1"]);
  const p = createPoller({
    account: signedInAccount,
    mergesInFlight: merges,
    fetchStatus: async () => ({ headOid: "A", updatedAt: "t0" }),
    ownMergeState: () => gate.promise,
  });
  t.after(() => {
    p.stop();
    gate.resolve({ opId: "real-operation", settled: false });
  });
  p.track(REF, { headOid: "A", updatedAt: "t0", prState: "OPEN" });
  p.beginOwnMutation(REF);
  void p.acknowledgeOwnUpdate(p.beginObservation(REF), {
    headOid: "A",
    updatedAt: "t1",
    prState: "MERGED",
  });
  assert.deepEqual(p.activity(REF).events, []);
  gate.resolve({ opId: "real-operation", settled: false });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  merges.clear();
  p.releaseMerged(REF, "real-operation", null);
  assert.ok(
    p.activity(REF).events.some((e) => e.type === "state" && e.to === "MERGED"),
    "the actual operation result must release the held transition",
  );
});

void test("a newer generic poll during a write does not light the badge when an older ack is rejected", async (t) => {
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ ...base, updatedAt: "t2" }),
  });
  t.after(() => p.stop());
  p.track(REF, base);
  p.beginOwnMutation(REF);
  const ack = p.beginObservation(REF);
  await p.pollNow(REF);
  assert.equal(p.status(REF).changed, false);
  assert.equal(await p.acknowledgeOwnUpdate(ack, { ...base, updatedAt: "t1" }), false);
  p.endOwnMutation(REF);
  assert.equal(
    p.status(REF).changed,
    false,
    "generic-only movement observed inside the write must remain unflagged",
  );
});

void test("a failed own write does not expose generic-only drift that was hidden during its window", async (t) => {
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ ...base, updatedAt: "t1" }),
  });
  t.after(() => p.stop());
  p.track(REF, base);
  p.beginOwnMutation(REF);
  await p.pollNow(REF);
  assert.equal(p.status(REF).changed, false);
  // Mirrors withOwnMutation finally when mutate rejects before reaching its acknowledgement.
  p.endOwnMutation(REF);
  assert.equal(p.status(REF).changed, false);
});

void test("awaiting acknowledgement waits for classification and the accepted commit", async (t) => {
  const gate = Promise.withResolvers<null>();
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => base,
    ownMergeState: () => gate.promise,
  });
  t.after(() => {
    p.stop();
    gate.resolve(null);
  });
  p.track(REF, base);
  p.beginOwnMutation(REF);
  let settled = false;
  const ack = Promise.resolve(
    p.acknowledgeOwnUpdate(p.beginObservation(REF), {
      ...base,
      updatedAt: "t1",
      prState: "MERGED",
    }),
  ).then(() => {
    settled = true;
  });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  const returnedBeforeClassification = settled;
  assert.equal(p.checks(REF).prState, "OPEN");
  gate.resolve(null);
  await ack;
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(
    returnedBeforeClassification,
    false,
    "server must not end the mutation window while classification/commit are still pending",
  );
});

void test("old anonymous rows with the same timestamp do not acquire a colliding fake id", async (t) => {
  const at = "2026-01-01T00:00:00Z";
  const review = deriveReviewState({
    reviewRequests: [],
    latestReviews: [
      { author: null, state: "APPROVED", submittedAt: at, commit: { oid: "A" } },
      { author: null, state: "CHANGES_REQUESTED", submittedAt: at, commit: { oid: "A" } },
    ],
    headOid: "A",
    reviewDecision: "CHANGES_REQUESTED",
  });
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ ...base, review }),
  });
  t.after(() => p.stop());
  p.track(REF, { ...base, review });
  await p.pollNow(REF);
  assert.deepEqual(
    p.activity(REF).events,
    [],
    "unchanged legacy anonymous data must not replay an event because timestamp is used as identity",
  );
});

const rawAnonReview = (state: string, id: string, at = "2026-01-01T00:00:00Z") => ({
  id,
  author: null,
  state,
  commit: { oid: "A" },
  submittedAt: at,
});
const deriveWithRawAnon = (items: ReturnType<typeof rawAnonReview>[]) =>
  deriveReviewState({
    reviewRequests: [],
    latestReviews: items,
    headOid: "A",
    reviewDecision: "APPROVED",
  });

void test("unknown-author approval must not render a blank reviewer pill", () => {
  const label = reviewPillLabel(deriveWithRawAnon([rawAnonReview("APPROVED", "R1")]), "alice");
  assert.notEqual(label?.trim(), "✓", "an observable unknown actor is not an empty user name");
});

void test("two unchanged unknown authors must not replay review events on every poll", async (t) => {
  const r = deriveWithRawAnon([
    rawAnonReview("APPROVED", "R1"),
    rawAnonReview("CHANGES_REQUESTED", "R2", "2026-01-02T00:00:00Z"),
  ]);
  const value = { headOid: "A", updatedAt: "t0", review: r };
  const p = createPoller({ account: signedInAccount, fetchStatus: async () => value });
  t.after(() => p.stop());
  p.track(REF, value);
  await p.pollNow(REF);
  await p.pollNow(REF);
  assert.deepEqual(
    p.activity(REF).events,
    [],
    "blank login cannot be used as a unique review identity",
  );
});

void test("a second unknown author with the same review state is still a typed change", async (t) => {
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({
      headOid: "A",
      updatedAt: "t1",
      review: deriveWithRawAnon([
        rawAnonReview("APPROVED", "R1"),
        rawAnonReview("APPROVED", "R2", "2026-01-02T00:00:00Z"),
      ]),
    }),
  });
  t.after(() => p.stop());
  p.track(REF, {
    headOid: "A",
    updatedAt: "t0",
    review: deriveWithRawAnon([rawAnonReview("APPROVED", "R1")]),
  });
  p.beginOwnMutation(REF);
  await p.pollNow(REF);
  assert.ok(
    p.activity(REF).events.some((e) => e.type === "review"),
    "distinct unknown reviewers must not collapse into the same blank key",
  );
});

void test("anonymous reviews migrating from id-less legacy data treat first id observation as baseline", async (t) => {
  const at = "2026-01-01T00:00:00Z";
  const legacyReview = deriveReviewState({
    reviewRequests: [],
    latestReviews: [{ author: null, state: "APPROVED", submittedAt: at, commit: { oid: "A" } }],
    headOid: "A",
    reviewDecision: "APPROVED",
  });
  const withIdReview = deriveReviewState({
    reviewRequests: [],
    latestReviews: [
      { id: "R1", author: null, state: "APPROVED", submittedAt: at, commit: { oid: "A" } },
    ],
    headOid: "A",
    reviewDecision: "APPROVED",
  });
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ ...base, review: withIdReview }),
  });
  t.after(() => p.stop());
  p.track(REF, { ...base, review: legacyReview });
  await p.pollNow(REF);
  assert.deepEqual(
    p.activity(REF).events,
    [],
    "first id observation after id-less legacy data is treated as baseline",
  );
});

void test("handle acknowledgement rechecks applyIf after merge classification", async (t) => {
  const gate = Promise.withResolvers<null>();
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => base,
    ownMergeState: () => gate.promise,
  });
  t.after(() => {
    gate.resolve(null);
    p.stop();
  });
  p.track(REF, base);
  let live = true;
  let checks = 0;
  const ack = p.acknowledgeOwnUpdate(
    p.beginObservation(REF),
    { ...base, updatedAt: "t1", prState: "MERGED" },
    {
      applyIf: () => {
        checks++;
        return live;
      },
    },
  );
  live = false;
  gate.resolve(null);
  const accepted = await ack;
  assert.equal(
    accepted,
    false,
    `expired acknowledgement accepted; guard calls=${checks}; state=${p.checks(REF).prState}`,
  );
  assert.equal(p.checks(REF).prState, "OPEN");
  assert.deepEqual(p.activity(REF).events, []);
});

void test("legacy migration suppresses anonymous events once, including genuinely new IDs, but not named or subsequent reviews", async (t) => {
  const legacy = deriveReviewState({
    reviewRequests: [],
    latestReviews: [{ author: null, state: "APPROVED", submittedAt: "old", commit: { oid: "A" } }],
    headOid: "A",
    reviewDecision: null,
  });
  let status: PrStatus = {
    ...base,
    updatedAt: "t1",
    review: {
      ...legacy,
      hasUnidentifiedAnonymousReviews: undefined,
      anonymousReviews: [
        { id: "historical", state: "APPROVED" },
        { id: "new-during-migration", state: "CHANGES_REQUESTED" },
      ],
      reviewers: [
        {
          login: "other",
          state: "APPROVED",
          reviewedCommitOid: null,
          stale: false,
          submittedAt: null,
        },
      ],
    },
  };
  const p = createPoller({ account: signedInAccount, fetchStatus: async () => status });
  t.after(() => p.stop());
  p.track(REF, { ...base, review: legacy });
  await p.pollNow(REF);
  const first = p.activity(REF).events.filter((e) => e.type === "review");
  assert.equal(first.filter((e) => e.login === null).length, 0);
  assert.equal(first.filter((e) => e.login === "other").length, 1);
  status = {
    ...status,
    updatedAt: "t2",
    review: {
      ...status.review!,
      anonymousReviews: [
        ...(status.review!.anonymousReviews ?? []),
        { id: "later", state: "COMMENTED" },
      ],
    },
  };
  await p.pollNow(REF);
  assert.equal(
    p.activity(REF).events.filter((e) => e.type === "review" && e.login === null).length,
    1,
  );
});

void test("a full acknowledgement with unknown mergeability does not retain the previous heads answer", async (t) => {
  const before = pollObservationFrom(
    normalizePullRequestStatus(
      mapGhPullRequestStatusFromNode({
        id: "PR_1",
        number: 1,
        headRefOid: "A",
        updatedAt: "t0",
        state: "OPEN",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      }),
    ),
    PROVIDER_COLUMNS.github,
  );
  const after = pollObservationFrom(
    normalizePullRequestStatus(
      mapGhPullRequestStatusFromNode({
        id: "PR_1",
        number: 1,
        headRefOid: "B",
        updatedAt: "t1",
        state: "OPEN",
        mergeable: null,
        mergeStateStatus: null,
      }),
    ),
    PROVIDER_COLUMNS.github,
  );
  assert.equal(after.mergeable, undefined);
  assert.equal(after.mergeStateStatus, undefined);
  const p = createPoller({ account: signedInAccount, fetchStatus: async () => after });
  t.after(() => p.stop());
  p.track(REF, before);
  await p.acknowledgeOwnUpdate(p.beginObservation(REF), after);
  assert.equal(p.checks(REF).headOid, "B");
  assert.equal(
    p.checks(REF).mergeable,
    undefined,
    "new head has no mergeability answer, not previous head MERGEABLE",
  );
  assert.equal(p.checks(REF).mergeStateStatus, undefined);
});

void test("legacy runtime ref path must not mint currency for an old response", async (t) => {
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ headOid: "B", updatedAt: "new" }),
  });
  t.after(() => p.stop());
  p.track(REF, { headOid: "A", updatedAt: "start" });
  const oldRead = Promise.withResolvers<{ headOid: string; updatedAt: string }>();
  const late = (async () => {
    const answer = await oldRead.promise;
    // oxlint-disable-next-line no-unsafe-type-assertion -- testing forbidden legacy call
    await (p.acknowledgeOwnUpdate as unknown as Function)(REF, answer.updatedAt, {
      headOid: answer.headOid,
    });
  })();
  await p.pollNow(REF);
  assert.equal(p.checks(REF).headOid, "B");
  oldRead.resolve({ headOid: "A", updatedAt: "old" });
  await late;
  assert.equal(
    p.checks(REF).headOid,
    "B",
    "a legacy response must not acquire a new winning observation after its read",
  );
});
