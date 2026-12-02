// Table-driven tests for src/reviewState.ts: computeReviewers' merge (moved
// here from checks.test.ts, extended with submittedAt), deriveReviewState's
// decision table (§1.4 of the design spec), the §1.5 GitHub-vs-purr
// disagreement cases, and deriveLifecycle. No `gh` involved — plain data
// transforms, tested directly.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  computeReviewers,
  deriveLifecycle,
  deriveReviewState,
  type DeriveReviewStateInput,
} from "../src/reviewState.ts";
import type { GhLatestReview, GhReviewRequest } from "../src/github.ts";

/* --------------------------------------------------------- computeReviewers */

const request = (login: string): GhReviewRequest => ({ __typename: "User", login });

const review = (overrides: Partial<GhLatestReview> = {}): GhLatestReview => ({
  author: { login: "alice" },
  state: "APPROVED",
  submittedAt: "2026-08-31T00:00:00Z",
  commit: { oid: "head1" },
  ...overrides,
});

void test("computeReviewers marks a bare request (no review yet) as REQUESTED", () => {
  assert.deepEqual(computeReviewers([request("bob")], [], "head1"), [
    {
      login: "bob",
      state: "REQUESTED",
      reviewedCommitOid: null,
      stale: false,
      submittedAt: null,
    },
  ]);
});

void test("computeReviewers reports an approval at the current head as not stale, with submittedAt", () => {
  assert.deepEqual(computeReviewers([], [review()], "head1"), [
    {
      login: "alice",
      state: "APPROVED",
      reviewedCommitOid: "head1",
      stale: false,
      submittedAt: "2026-08-31T00:00:00Z",
    },
  ]);
});

void test("computeReviewers flags a reviewer that is a GitHub App, and only that one", () => {
  const reviewers = computeReviewers(
    [],
    [
      review({ author: { login: "copilot-pull-request-reviewer", is_bot: true } }),
      review({ author: { login: "alice" } }),
    ],
    "head1",
  );
  assert.equal(reviewers.find((r) => r.login === "copilot-pull-request-reviewer")?.isBot, true);
  assert.equal(reviewers.find((r) => r.login === "alice")?.isBot, undefined);
});

void test("computeReviewers marks a review submitted at an older commit as stale", () => {
  assert.equal(
    computeReviewers([], [review({ commit: { oid: "head0" } })], "head1")[0]!.stale,
    true,
  );
});

void test("computeReviewers reads CHANGES_REQUESTED/COMMENTED/DISMISSED states through", () => {
  for (const state of ["CHANGES_REQUESTED", "COMMENTED", "DISMISSED"]) {
    assert.equal(computeReviewers([], [review({ state })], "head1")[0]!.state, state);
  }
});

void test("computeReviewers falls back to PENDING for an unrecognized review state", () => {
  assert.equal(
    computeReviewers([], [review({ state: "SOMETHING_NEW" })], "head1")[0]!.state,
    "PENDING",
  );
});

// MEDIUM finding F3 (adversarial review): this used to also assert a
// `previousState: "APPROVED"` field, for the popover's "review requested
// (approved before)" line — but a re-requested reviewer's PRIOR review is
// exactly what GitHub drops the login for entirely (confirmed dead across
// 67 real PRs with pending requests, zero overlaps): `latestReviews` never
// carries a login that's also in `reviewRequests`, so `byLogin.get(login)`
// inside `computeReviewers` was never populated for a requested login and
// the field had nothing to carry. Removed along with the popover line.
void test("computeReviewers: a fresh request supersedes an old review — state becomes REQUESTED", () => {
  const reviewers = computeReviewers(
    [request("alice")],
    [review({ state: "APPROVED", commit: { oid: "head0" } })],
    "head1",
  );
  assert.deepEqual(reviewers, [
    {
      login: "alice",
      state: "REQUESTED",
      reviewedCommitOid: null,
      stale: false,
      submittedAt: null,
    },
  ]);
});

void test("computeReviewers skips team requests (no login) — the strip is per-user", () => {
  const teamRequest: GhReviewRequest = { __typename: "Team", name: "core", slug: "core" };
  assert.deepEqual(computeReviewers([teamRequest], [], "head1"), []);
});

void test("computeReviewers skips a review with no author", () => {
  assert.deepEqual(computeReviewers([], [review({ author: null })], "head1"), []);
});

void test("deriveReviewState tracks anonymous reviews separately", () => {
  const state = deriveReviewState({
    reviewRequests: [],
    latestReviews: [
      {
        id: "PRR_1",
        author: null,
        state: "APPROVED",
        commit: { oid: "head1" },
        submittedAt: "2026-08-31T00:00:00Z",
      },
    ],
    headOid: "head1",
    reviewDecision: "APPROVED",
  });
  assert.equal(state.reviewers.length, 0);
  assert.deepEqual(state.anonymousReviews, [{ id: "PRR_1", state: "APPROVED" }]);
});

void test("computeReviewers only keeps the first (latest) review per login", () => {
  const reviewers = computeReviewers(
    [],
    [review({ state: "COMMENTED" }), review({ state: "APPROVED" })],
    "head1",
  );
  assert.equal(reviewers.length, 1);
  assert.equal(reviewers[0]!.state, "COMMENTED");
});

void test("computeReviewers sorts: changes, approved, commented, requested, dismissed", () => {
  const reviewers = computeReviewers(
    [request("erin")],
    [
      review({ author: { login: "alice" }, state: "APPROVED" }),
      review({ author: { login: "bob" }, state: "CHANGES_REQUESTED" }),
      review({ author: { login: "carol" }, state: "COMMENTED" }),
      review({ author: { login: "dave" }, state: "DISMISSED" }),
    ],
    "head1",
  );
  assert.deepEqual(
    reviewers.map((r) => r.login),
    ["bob", "alice", "carol", "erin", "dave"],
  );
});

/* ------------------------------------------------------------ deriveReviewState */

const baseInput = (overrides: Partial<DeriveReviewStateInput> = {}): DeriveReviewStateInput => ({
  reviewRequests: [],
  latestReviews: [],
  headOid: "head1",
  reviewDecision: null,
  ...overrides,
});

void test("deriveReviewState: R1 — no reviewers, no reviews → none, no awaiting", () => {
  const state = deriveReviewState(baseInput());
  assert.equal(state.decision, "none");
  assert.deepEqual(state.awaiting, []);
  assert.deepEqual(state.reviewers, []);
});

void test("deriveReviewState: any CHANGES_REQUESTED → changes_requested, stale or not", () => {
  for (const stale of [false, true]) {
    const commit = stale ? { oid: "old" } : { oid: "head1" };
    const state = deriveReviewState(
      baseInput({
        latestReviews: [review({ author: { login: "carol" }, state: "CHANGES_REQUESTED", commit })],
      }),
    );
    assert.equal(state.decision, "changes_requested", `stale=${stale}`);
    assert.deepEqual(state.changesRequestedBy, ["carol"]);
  }
});

void test("deriveReviewState: any APPROVED (no changes requested) → approved, even if stale", () => {
  const state = deriveReviewState(
    baseInput({
      latestReviews: [
        review({ author: { login: "alice" }, state: "APPROVED", commit: { oid: "old" } }),
      ],
    }),
  );
  assert.equal(state.decision, "approved");
  assert.deepEqual(state.approvedBy, ["alice"]);
});

void test("deriveReviewState: any COMMENTED (no changes/approvals) → commented", () => {
  const state = deriveReviewState(
    baseInput({ latestReviews: [review({ author: { login: "dave" }, state: "COMMENTED" })] }),
  );
  assert.equal(state.decision, "commented");
  assert.deepEqual(state.commentedBy, ["dave"]);
});

void test("deriveReviewState: any REQUESTED (nothing else) → requested", () => {
  const state = deriveReviewState(baseInput({ reviewRequests: [request("alice")] }));
  assert.equal(state.decision, "requested");
  assert.deepEqual(state.awaiting, ["alice"]);
});

void test("deriveReviewState: team review request enters awaiting as team:<org>/<slug> while keeping reviewers per-user", () => {
  const teamRequest: GhReviewRequest = {
    __typename: "Team",
    name: "Backend",
    slug: "acme/backend",
  };
  const state = deriveReviewState(baseInput({ reviewRequests: [teamRequest] }));
  assert.equal(state.decision, "requested");
  assert.deepEqual(state.awaiting, ["team:acme/backend"]);
  assert.deepEqual(state.reviewers, []);
});

void test("deriveReviewState: dismissed-only → none, never affects decision", () => {
  const state = deriveReviewState(
    baseInput({ latestReviews: [review({ author: { login: "carol" }, state: "DISMISSED" })] }),
  );
  assert.equal(state.decision, "none");
  assert.deepEqual(state.dismissed, ["carol"]);
});

void test("deriveReviewState: awaiting is orthogonal — approved with awaiting reviewers stays approved", () => {
  const state = deriveReviewState(
    baseInput({
      reviewRequests: [request("bob"), request("carol")],
      latestReviews: [review({ author: { login: "alice" }, state: "APPROVED" })],
    }),
  );
  assert.equal(state.decision, "approved");
  assert.deepEqual(state.approvedBy, ["alice"]);
  assert.deepEqual(state.awaiting, ["bob", "carol"]);
});

void test("deriveReviewState: mixed changes+approved → changes_requested wins, both lists populated", () => {
  const state = deriveReviewState(
    baseInput({
      latestReviews: [
        review({ author: { login: "carol" }, state: "CHANGES_REQUESTED" }),
        review({ author: { login: "alice" }, state: "APPROVED" }),
      ],
    }),
  );
  assert.equal(state.decision, "changes_requested");
  assert.deepEqual(state.changesRequestedBy, ["carol"]);
  assert.deepEqual(state.approvedBy, ["alice"]);
});

void test("deriveReviewState: self-review omitted by GitHub — an author-only PR reads as R11 'none'", () => {
  // GitHub's own `latestReviews`/`reviewDecision` never include the PR
  // author's own review; purr's derivation has nothing to disagree with —
  // it simply sees no reviewers at all (§6's accepted gap).
  const state = deriveReviewState(baseInput());
  assert.equal(state.decision, "none");
  assert.deepEqual(state.reviewers, []);
});

/* §1.5 — GitHub's reviewDecision vs purr's, row by row */

void test("§1.5: reviewDecision '' normalizes to null githubDecision, reviewRequired false", () => {
  const state = deriveReviewState(baseInput({ reviewDecision: "" }));
  assert.equal(state.githubDecision, null);
  assert.equal(state.reviewRequired, false);
});

void test("§1.5: reviewDecision null stays null", () => {
  const state = deriveReviewState(baseInput({ reviewDecision: null }));
  assert.equal(state.githubDecision, null);
});

void test("§1.5: REVIEW_REQUIRED + purr approved → purr's names, reviewRequired true", () => {
  const state = deriveReviewState(
    baseInput({
      reviewDecision: "REVIEW_REQUIRED",
      latestReviews: [review({ author: { login: "alice" }, state: "APPROVED" })],
    }),
  );
  assert.equal(state.decision, "approved");
  assert.deepEqual(state.approvedBy, ["alice"]);
  assert.equal(state.githubDecision, "REVIEW_REQUIRED");
  assert.equal(state.reviewRequired, true);
});

void test("§1.5: APPROVED + purr has no names → decision stays purr's ('none'), githubDecision carries the fallback signal", () => {
  const state = deriveReviewState(baseInput({ reviewDecision: "APPROVED" }));
  assert.equal(state.decision, "none");
  assert.equal(state.githubDecision, "APPROVED");
  assert.deepEqual(state.approvedBy, []);
});

void test("§1.5: CHANGES_REQUESTED + purr's is 'approved' → decision stays purr's, githubDecision disagrees", () => {
  const state = deriveReviewState(
    baseInput({
      reviewDecision: "CHANGES_REQUESTED",
      latestReviews: [review({ author: { login: "alice" }, state: "APPROVED" })],
    }),
  );
  assert.equal(state.decision, "approved");
  assert.equal(state.githubDecision, "CHANGES_REQUESTED");
});

/* `latest` — newest submittedAt among non-REQUESTED reviewers */

void test("deriveReviewState: latest picks the newest submittedAt among non-REQUESTED reviewers", () => {
  const state = deriveReviewState(
    baseInput({
      latestReviews: [
        review({
          author: { login: "alice" },
          state: "APPROVED",
          submittedAt: "2026-08-30T00:00:00Z",
        }),
        review({
          author: { login: "carol" },
          state: "CHANGES_REQUESTED",
          submittedAt: "2026-08-31T00:00:00Z",
        }),
      ],
    }),
  );
  assert.deepEqual(state.latest, {
    login: "carol",
    state: "CHANGES_REQUESTED",
    submittedAt: "2026-08-31T00:00:00Z",
    stale: false,
  });
});

void test("deriveReviewState: latest excludes a reviewer superseded back to REQUESTED", () => {
  const state = deriveReviewState(
    baseInput({
      reviewRequests: [request("alice")],
      latestReviews: [
        review({
          author: { login: "alice" },
          state: "APPROVED",
          submittedAt: "2026-08-31T00:00:00Z",
        }),
      ],
    }),
  );
  assert.equal(state.latest, null);
});

void test("deriveReviewState: latest is null when nobody has reviewed", () => {
  assert.equal(deriveReviewState(baseInput()).latest, null);
});

// F12/F13 (adversarial review, vscode#333964): a DISMISSED review is never
// `latest`, even when it's the chronologically newest submitted review —
// §1.5 is explicit that a dismissal "never affects `decision`", and a
// DISMISSED row's own `stale` steering `deriveCourt`'s R10a/R10b split
// (via `review.latest?.stale`) is that exact kind of effect.
void test("deriveReviewState: latest is null when the only review is DISMISSED", () => {
  const state = deriveReviewState(
    baseInput({
      latestReviews: [
        review({
          author: { login: "carol" },
          state: "DISMISSED",
          submittedAt: "2026-08-31T00:00:00Z",
        }),
      ],
    }),
  );
  assert.equal(state.latest, null);
});

void test("deriveReviewState: latest skips a DISMISSED review even when it's the newest by submittedAt", () => {
  const state = deriveReviewState(
    baseInput({
      latestReviews: [
        review({
          author: { login: "dave" },
          state: "COMMENTED",
          submittedAt: "2026-08-30T00:00:00Z",
        }),
        // Chronologically newer than dave's comment, but dismissed — must
        // not outrank it for `latest`.
        review({
          author: { login: "carol" },
          state: "DISMISSED",
          submittedAt: "2026-08-31T00:00:00Z",
        }),
      ],
    }),
  );
  assert.deepEqual(state.latest, {
    login: "dave",
    state: "COMMENTED",
    submittedAt: "2026-08-30T00:00:00Z",
    stale: false,
  });
});

/* --------------------------------------------------------------- deriveLifecycle */

void test("deriveLifecycle: OPEN PR has no merged, null closedAt", () => {
  const lifecycle = deriveLifecycle({
    state: "OPEN",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    baseRefName: "main",
    closedAt: null,
  });
  assert.deepEqual(lifecycle, { merged: null, closedAt: null });
});

void test("deriveLifecycle: MERGED PR carries who/when/commit/into", () => {
  const lifecycle = deriveLifecycle({
    state: "MERGED",
    mergedAt: "2026-08-31T17:46:38Z",
    mergedBy: { login: "octocat" },
    mergeCommit: { oid: "66fbcf378682285ca51c75a55563974792db53cf" },
    baseRefName: "main",
    closedAt: "2026-08-31T17:46:38Z",
  });
  assert.deepEqual(lifecycle, {
    merged: {
      by: "octocat",
      at: "2026-08-31T17:46:38Z",
      commitOid: "66fbcf378682285ca51c75a55563974792db53cf",
      into: "main",
    },
    closedAt: "2026-08-31T17:46:38Z",
  });
});

void test("deriveLifecycle: CLOSED (not merged) PR has closedAt but no merged", () => {
  const lifecycle = deriveLifecycle({
    state: "CLOSED",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    baseRefName: "main",
    closedAt: "2026-08-31T18:00:00Z",
  });
  assert.deepEqual(lifecycle, { merged: null, closedAt: "2026-08-31T18:00:00Z" });
});

void test("deriveLifecycle: mergedBy deleted account → by null, rest still populated", () => {
  const lifecycle = deriveLifecycle({
    state: "MERGED",
    mergedAt: "2026-08-31T17:46:38Z",
    mergedBy: null,
    mergeCommit: { oid: "abc1234" },
    baseRefName: "main",
    closedAt: "2026-08-31T17:46:38Z",
  });
  assert.equal(lifecycle.merged?.by, null);
  assert.equal(lifecycle.merged?.commitOid, "abc1234");
});
