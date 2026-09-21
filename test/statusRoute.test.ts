// The `GET /api/pr/.../status` route: wiring a session's PR fields into the
// poller's baseline, the same way `server.ts`'s request dispatch does for
// every PR-scoped route (`statusBaseline` + `poller.track`), and the refresh
// route's explicit re-track with the rebuilt session.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";

import { statusBaseline, pollObservationFrom } from "../src/server.ts";
import type { Session } from "../src/review.ts";
import { createPoller } from "../src/poller.ts";
import type { PrRef } from "../src/sessions.ts";

const REF: PrRef = { owner: "o", repo: "r", number: 1 };

/** A session double carrying only the `pr` fields `statusBaseline` reads. */
const fakeSession = (headRefOid: string, updatedAt: string): Session =>
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double, only the fields above are read
  ({
    repo: "o/r",
    pr: {
      number: 1,
      headRefOid,
      updatedAt,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      state: "OPEN",
      isDraft: false,
      assignees: [],
      reviewDecision: null,
      baseRefName: "main",
      mergedAt: null,
      mergedBy: null,
      mergeCommit: null,
      closedAt: null,
    },
    head: headRefOid,
    base: "base",
    state: { approved: {}, collapsed: [], notes: [] },
    dir: "/tmp/does-not-matter",
  }) as unknown as Session;

const EMPTY_CHECKS_BASELINE = {
  checks: { overall: "none", checks: [] },
  review: {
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
  },
  lifecycle: { merged: null, closedAt: null },
  prState: "OPEN",
  isDraft: false,
  assignees: [],
  baseRefName: "main",
};

void test("statusBaseline reads headRefOid and updatedAt off the session's pr", () => {
  assert.deepEqual(statusBaseline(fakeSession("abc123", "2026-01-01T00:00:00Z")), {
    headOid: "abc123",
    updatedAt: "2026-01-01T00:00:00Z",
    ...EMPTY_CHECKS_BASELINE,
  });
});

/**
 * The tab strip's live title (design §3.5): a tracked PR's `activity.title`
 * has to be right from the moment its session is built, not only after the
 * first poll tick lands — so `statusBaseline` seeds it off the session's own
 * `pr.title`, and omits the key entirely when there is none (a fixture, or a
 * `gh` that didn't answer one) rather than reporting an empty title.
 */
void test("statusBaseline seeds the poller's title from the session, and omits it when absent", () => {
  const session = fakeSession("abc123", "2026-01-01T00:00:00Z");
  assert.equal("title" in statusBaseline(session), false);
  const titled = fakeSession("abc123", "2026-01-01T00:00:00Z");
  // oxlint-disable-next-line no-unsafe-type-assertion -- the same `Session` test double the helper above builds
  (titled as unknown as { pr: { title: string } }).pr.title = "Add widgets";
  assert.equal(statusBaseline(titled).title, "Add widgets");
});

void test("GET status on a just-opened session (never polled) reports unchanged", (t) => {
  const poller = createPoller({ fetchStatus: async () => ({ headOid: "x", updatedAt: "x" }) });
  t.after(() => poller.stop());
  const session = fakeSession("abc123", "2026-01-01T00:00:00Z");
  // What server.ts's dispatch does for every PR-scoped request, including
  // the status route's own request.
  poller.track(REF, statusBaseline(session));
  assert.deepEqual(poller.status(REF), {
    changed: false,
    headMoved: false,
    baseMoved: false,
    updatedAt: "2026-01-01T00:00:00Z",
  });
});

void test("POST refresh's re-track with the rebuilt session resets the baseline", (t) => {
  const poller = createPoller({ fetchStatus: async () => ({ headOid: "x", updatedAt: "x" }) });
  t.after(() => poller.stop());
  const opened = fakeSession("abc123", "2026-01-01T00:00:00Z");
  poller.track(REF, statusBaseline(opened));

  // `POST refresh` invalidates and reopens the session, then the route
  // re-tracks with the REBUILT session's own fields (see `statusRoute`'s
  // handler in server.ts) — this is the "reset the baseline" contract, and
  // it must clear the badge regardless of whatever the poller last saw.
  const rebuilt = fakeSession("def456", "2026-01-01T00:10:00Z");
  poller.track(REF, statusBaseline(rebuilt));
  assert.deepEqual(poller.status(REF), {
    changed: false,
    headMoved: false,
    baseMoved: false,
    updatedAt: "2026-01-01T00:10:00Z",
  });
});

/**
 * The production path end to end: `statusBaseline` seeds the poller from a
 * built `Session`, and a real poll tick's `PullRequestStatus` is mapped
 * through `pollObservationFrom` — the same two functions `server.ts`'s
 * request dispatch and poll loop actually call. Task 201/202 only ever
 * verified the poller's own `baseMoved`/`retarget` diff against hand-built
 * `PrStatus` fixtures; this proves those two mapping functions actually
 * carry `baseRefName` far enough for a real base retarget (e.g. the base
 * branch of a stacked PR being closed/merged out from under it) to surface.
 */
void test("statusBaseline + pollObservationFrom wire a real retarget through the poller", async (t: TestContext) => {
  const session = fakeSession("abc123", "2026-01-01T00:00:00Z");
  // oxlint-disable-next-line no-unsafe-type-assertion -- same test double `fakeSession` builds
  (session as unknown as { pr: { baseRefName: string } }).pr.baseRefName = "feat-1";

  const status = {
    headRefOid: "abc123",
    updatedAt: "2026-01-01T00:00:00Z",
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    state: "OPEN" as const,
    isDraft: false,
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
    mergeStateStatus: null,
    mergeable: null,
  };

  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const poller = createPoller({
    fetchStatus: async () => ({
      headOid: status.headRefOid,
      updatedAt: status.updatedAt,
      ...pollObservationFrom(status),
    }),
    intervalMs: 1000,
  });
  t.after(() => poller.stop());

  poller.track(REF, statusBaseline(session));
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  assert.ok(
    poller
      .activity(REF)
      .events.some((e) => e.type === "retarget" && e.from === "feat-1" && e.to === "main"),
    "expected a retarget event from feat-1 to main",
  );
  const pollerStatus = poller.status(REF);
  assert.equal(pollerStatus.baseMoved, true);
  assert.equal(pollerStatus.headMoved, false);
});

/**
 * The other half of `diffStatus`'s "only compare when BOTH sides are
 * defined" guard: an EMPTY STRING is defined. A session (or a `gh`, or a
 * fixture) that answers `baseRefName: ""` must leave the key absent, or the
 * very first poll tick diffs `"" → main` and reports a retarget that never
 * happened.
 */
void test("an empty baseRefName is omitted, never diffed into a phantom retarget", async (t: TestContext) => {
  const session = fakeSession("abc123", "2026-01-01T00:00:00Z");
  // oxlint-disable-next-line no-unsafe-type-assertion -- same test double `fakeSession` builds
  (session as unknown as { pr: { baseRefName: string } }).pr.baseRefName = "";
  assert.equal("baseRefName" in statusBaseline(session), false);

  const status = {
    headRefOid: "abc123",
    updatedAt: "2026-01-01T00:00:00Z",
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    state: "OPEN" as const,
    isDraft: false,
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
    mergeStateStatus: null,
    mergeable: null,
  };
  // And the poll side omits it just the same when GitHub answers nothing.
  assert.equal("baseRefName" in pollObservationFrom({ ...status, baseRefName: "" }), false);

  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const poller = createPoller({
    fetchStatus: async () => ({
      headOid: status.headRefOid,
      updatedAt: status.updatedAt,
      ...pollObservationFrom(status),
    }),
    intervalMs: 1000,
  });
  t.after(() => poller.stop());

  poller.track(REF, statusBaseline(session));
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(
    poller.activity(REF).events.filter((e) => e.type === "retarget"),
    [],
  );
});

/**
 * A session whose `pr.assignees` is entirely ABSENT — not `[]`, missing.
 * This is narrowly about `statusBaseline` (and `prInfo`/the poller's
 * `fetchStatus`/`acknowledgeOwnUpdate` wiring in server.ts, all of which map
 * over `assignees` too): a `Session` built directly, as this test double
 * does, bypasses `src/github.ts`'s `pullRequestFor`/`pullRequestStatusFor` —
 * the ONE place a real `gh` response is normalized (every array-shaped field
 * defaulted to `[]` if absent; see `normalizePullRequest`/
 * `normalizePullRequestStatus` and their own dedicated, per-field coverage
 * in `test/github.test.ts`). This fixture is exactly what exposed a real
 * 500 (`Cannot read properties of undefined (reading 'map')`) when the
 * reviewers/assignees layer landed ahead of a test fixture that predated
 * it — kept here as a defense-in-depth backstop for a `Session` double built
 * the same way, NOT a claim that every array-shaped field is exercised (only
 * `assignees` is; the github.ts boundary is what actually covers the rest).
 */
const fakeSessionMissingAssignees = (headRefOid: string, updatedAt: string): Session =>
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double, deliberately omitting `assignees`
  ({
    repo: "o/r",
    pr: {
      number: 1,
      headRefOid,
      updatedAt,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      state: "OPEN",
      isDraft: false,
      // Populated (unlike `assignees`) — the github.ts boundary is what
      // actually guards these for a real session; this double only means
      // to exercise `statusBaseline`'s own narrow `assignees` backstop, not
      // to also test `deriveReviewState`/`deriveLifecycle` against fields
      // no real `Session.pr` reaches this function without.
      reviewDecision: null,
      baseRefName: "main",
      mergedAt: null,
      mergedBy: null,
      mergeCommit: null,
      closedAt: null,
      // `assignees` intentionally absent.
    },
    head: headRefOid,
    base: "base",
    state: { approved: {}, collapsed: [], notes: [] },
    dir: "/tmp/does-not-matter",
  }) as unknown as Session;

void test("statusBaseline tolerates a session missing pr.assignees, defaulting to []", () => {
  assert.doesNotThrow(() => statusBaseline(fakeSessionMissingAssignees("abc123", "t0")));
  assert.deepEqual(statusBaseline(fakeSessionMissingAssignees("abc123", "t0")), {
    headOid: "abc123",
    updatedAt: "t0",
    ...EMPTY_CHECKS_BASELINE,
  });
});
