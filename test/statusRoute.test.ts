// The `GET /api/pr/.../status` route: wiring a session's PR fields into the
// poller's baseline, the same way `server.ts`'s request dispatch does for
// every PR-scoped route (`statusBaseline` + `poller.track`), and the refresh
// route's explicit re-track with the rebuilt session.

import { test } from "node:test";
import assert from "node:assert/strict";

import { statusBaseline } from "../src/server.ts";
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
    },
    head: headRefOid,
    base: "base",
    state: { approved: {}, collapsed: [], labels: [] },
    dir: "/tmp/does-not-matter",
  }) as unknown as Session;

const EMPTY_CHECKS_BASELINE = {
  checks: { overall: "none", checks: [] },
  reviewers: [],
  prState: "OPEN",
  isDraft: false,
  assignees: [],
};

void test("statusBaseline reads headRefOid and updatedAt off the session's pr", () => {
  assert.deepEqual(statusBaseline(fakeSession("abc123", "2026-01-01T00:00:00Z")), {
    headOid: "abc123",
    updatedAt: "2026-01-01T00:00:00Z",
    ...EMPTY_CHECKS_BASELINE,
  });
});

void test("GET status on a just-opened session (never polled) reports unchanged", () => {
  const poller = createPoller({ fetchStatus: async () => ({ headOid: "x", updatedAt: "x" }) });
  const session = fakeSession("abc123", "2026-01-01T00:00:00Z");
  // What server.ts's dispatch does for every PR-scoped request, including
  // the status route's own request.
  poller.track(REF, statusBaseline(session));
  assert.deepEqual(poller.status(REF), {
    changed: false,
    headMoved: false,
    updatedAt: "2026-01-01T00:00:00Z",
  });
  poller.stop();
});

void test("POST refresh's re-track with the rebuilt session resets the baseline", () => {
  const poller = createPoller({ fetchStatus: async () => ({ headOid: "x", updatedAt: "x" }) });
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
    updatedAt: "2026-01-01T00:10:00Z",
  });
  poller.stop();
});

/**
 * A session whose `pr.assignees` is entirely ABSENT — not `[]`, missing —
 * simulating a `gh` response (or a stale test fixture, or a future field a
 * not-yet-landed layer adds the same way) that omits a field the wire type
 * declares non-optional. `statusBaseline`, `prInfo`, and the poller's own
 * `fetchStatus`/`acknowledgeOwnUpdate` wiring in server.ts all map over
 * `assignees` — this fixture is exactly what exposed a real 500 (`Cannot
 * read properties of undefined (reading 'map')`) when the reviewers/
 * assignees layer landed ahead of a test fixture that predated it. Kept
 * general (any missing array-shaped PR field, not just `assignees`) as the
 * regression this guards: the NEXT layer to land (review-state) adds more
 * such fields, and a stale fixture — or a real `gh` response missing a
 * field for any reason — must degrade, never 500.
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
      // `assignees` intentionally absent.
    },
    head: headRefOid,
    base: "base",
    state: { approved: {}, collapsed: [], labels: [] },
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
