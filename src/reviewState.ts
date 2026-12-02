// The review-state derivation: purr's own review verdict (the pill's leading
// glyph), the per-reviewer status list, and the merge/close lifecycle — all
// pure, computed off fields the SAME `gh pr view --json` call already
// returns (see `github.ts`'s `PR_FIELDS`/`PR_STATUS_FIELDS`). A sibling of
// `src/checks.ts` for the same reason: the decisions here (what counts as
// "purr's verdict", who is "awaiting", staleness) are the actual logic worth
// unit-testing without a fake `gh`. Absorbs the old `computeReviewers`
// (formerly in `checks.ts`) — the reviewer list and the verdict over it are
// one derivation now, not two call sites that could drift apart.

import type {
  AnonymousReviewPayload,
  LatestReviewPayload,
  PrGithubState,
  PrLifecyclePayload,
  ReviewDecision,
  ReviewerState,
  ReviewerStatusPayload,
  ReviewStatePayload,
} from "@purr/api-types";

import type { GhLatestReview, GhMergeCommit, GhReviewRequest, GhUser } from "./github.ts";

const REVIEWER_STATES: readonly ReviewerState[] = [
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
  "PENDING",
];

const normalizeReviewState = (state: string): ReviewerState =>
  REVIEWER_STATES.find((candidate) => candidate === state) ?? "PENDING";

/** Sort rank for the popover/pill's reviewer ordering (§1.3): changes,
 * approved, commented, requested, dismissed, `PENDING` last — both GitHub's
 * own real `PENDING` state (a review started but not yet submitted; F14,
 * adversarial review — corrected from an earlier claim here that gh "never
 * emits" it) and `normalizeReviewState`'s fallback for a genuinely
 * unrecognized future state land on this same value and sort the same way,
 * on purpose: neither is a completed opinion worth ranking above one. */
const STATE_RANK: Record<ReviewerState, number> = {
  CHANGES_REQUESTED: 0,
  APPROVED: 1,
  COMMENTED: 2,
  REQUESTED: 3,
  DISMISSED: 4,
  PENDING: 5,
};

/** `toSorted` is spec-guaranteed stable, so reviewers within the same state
 * keep the order `computeReviewers` produced them in (latestReviews' own
 * order, then reviewRequests' for anyone freshly requested). */
const sortReviewers = (reviewers: ReviewerStatusPayload[]): ReviewerStatusPayload[] =>
  reviewers.toSorted((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state]);

/**
 * Merges `reviewRequests` (asked, no review submitted since) and
 * `latestReviews` (each reviewer's most recent review) into one status per
 * login, sorted for display (§1.3):
 *
 * - A login currently in `reviewRequests` is `REQUESTED`, even if they
 *   reviewed before — a fresh ask supersedes an old review; the point of
 *   asking again is that the old one shouldn't be read as still current.
 *   (This used to carry a `previousState` for the popover's "review
 *   requested (approved before)" line, but GitHub itself removes a
 *   re-requested reviewer from `latestReviews` the moment they're
 *   re-requested — confirmed dead across 67 real PRs with pending
 *   requests, zero overlaps — so `byLogin.get(login)` below is never
 *   populated for a login also in `requested`, and the field never had
 *   anything to carry. Removed rather than left rendering a line that
 *   never appears.)
 * - Otherwise, their latest review's state applies, `stale: true` when it
 *   was submitted at a commit that is no longer the PR's head, and
 *   `submittedAt` carries when.
 * - Team requests (no `login`) are skipped — the strip is per-user.
 */
export const computeReviewers = (
  reviewRequests: GhReviewRequest[],
  latestReviews: GhLatestReview[],
  headOid: string,
): ReviewerStatusPayload[] => {
  const requested = new Set(
    reviewRequests.flatMap((request) => (request.login ? [request.login] : [])),
  );
  const byLogin = new Map<string, ReviewerStatusPayload>();
  for (const review of latestReviews) {
    const login = review.author?.login;
    if (!login || byLogin.has(login)) continue;
    const reviewedCommitOid = review.commit?.oid || null;
    byLogin.set(login, {
      login,
      ...(review.author?.is_bot === true ? { isBot: true } : {}),
      state: normalizeReviewState(review.state),
      reviewedCommitOid,
      stale: reviewedCommitOid !== null && reviewedCommitOid !== headOid,
      submittedAt: review.submittedAt ?? null,
    });
  }
  for (const login of requested) {
    byLogin.set(login, {
      login,
      state: "REQUESTED",
      reviewedCommitOid: null,
      stale: false,
      submittedAt: null,
    });
  }
  return sortReviewers([...byLogin.values()]);
};

/** GitHub's `reviewDecision`, normalized: `""` (the common unprotected-repo
 * case) and any value this union doesn't recognize both read as null — see
 * §1.5, purr only ever consults this for `reviewRequired` and the
 * disagreement fallback, never for wording. */
const normalizeGithubDecision = (
  raw: string | null,
): "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null =>
  raw === "APPROVED" || raw === "CHANGES_REQUESTED" || raw === "REVIEW_REQUIRED" ? raw : null;

// F12/F13 (adversarial review): DISMISSED is deliberately excluded — §1.5 is
// explicit that dismissed reviews "never affect `decision`", and `latest`
// feeding a DISMISSED review's own `stale` into `deriveCourt`'s R10a/R10b
// split is exactly that kind of effect by another name (observed live,
// vscode#333964: a dismissed review outranked the real COMMENTED one by
// `submittedAt`, so R10a fired off the wrong review's staleness). A
// dismissal can still be the newest row chronologically, but it is never
// "the latest REVIEW" in the sense this popover line and `deriveCourt`
// both mean by it.
// oxlint-disable-next-line purr/no-adhoc-state -- constant: latest review state set
const LATEST_REVIEW_STATES = new Set<ReviewerState>(["APPROVED", "CHANGES_REQUESTED", "COMMENTED"]);

/** The newest submitted review among reviewers NOT currently `REQUESTED`,
 * excluding DISMISSED (see above) — a fresh request supersedes an old
 * review, so it drops out of "latest" the same way it drops out of
 * `decision` (§1.4). */
const latestReviewOf = (
  reviewers: readonly ReviewerStatusPayload[],
): LatestReviewPayload | null => {
  let best: ReviewerStatusPayload | null = null;
  for (const reviewer of reviewers) {
    if (!LATEST_REVIEW_STATES.has(reviewer.state) || reviewer.submittedAt === null) continue;
    if (!best || reviewer.submittedAt > best.submittedAt!) best = reviewer;
  }
  if (!best) return null;
  return {
    login: best.login,
    // oxlint-disable-next-line no-unsafe-type-assertion -- narrowed by LATEST_REVIEW_STATES above, a strict subset of LatestReviewPayload['state'] (which also allows DISMISSED — never produced here on purpose, see this function's doc)
    state: best.state as LatestReviewPayload["state"],
    submittedAt: best.submittedAt!,
    stale: best.stale,
  };
};

export interface DeriveReviewStateInput {
  reviewRequests: GhReviewRequest[];
  latestReviews: GhLatestReview[];
  headOid: string;
  /** GitHub's raw `reviewDecision` field (`""`/null both mean "no opinion"). */
  reviewDecision: string | null;
}

/**
 * Purr's own review verdict (§1.4) plus every reviewer's status — one
 * derivation, computed server-side, that the client only phrases (never
 * re-derives). The PR author's own reviews never appear here: GitHub's
 * `latestReviews` omits them itself (verified live), and the self-review
 * gap is accepted (§6) rather than worked around.
 */
export const deriveReviewState = (input: DeriveReviewStateInput): ReviewStatePayload => {
  const reviewers = computeReviewers(input.reviewRequests, input.latestReviews, input.headOid);
  // F17 (adversarial review): this DOES filter the same, already
  // display-sorted `reviewers` returned below — not a separate raw-order
  // list, contrary to what this comment used to claim. It still comes out
  // in GitHub order (latestReviews'/reviewRequests' own order) despite
  // that: `sortReviewers` (inside `computeReviewers`) is a STABLE sort by
  // state rank, so members of the SAME state keep their original relative
  // order through it — filtering down to one state afterward can only
  // narrow that order, never reshuffle it. §1.3's `approvedBy` etc. doc.
  const byState = (state: ReviewerState): string[] =>
    reviewers.filter((reviewer) => reviewer.state === state).map((reviewer) => reviewer.login);
  const changesRequestedBy = byState("CHANGES_REQUESTED");
  const approvedBy = byState("APPROVED");
  const commentedBy = byState("COMMENTED");
  const dismissed = byState("DISMISSED");
  const requestedTeams = input.reviewRequests.flatMap((req) =>
    req.slug ? [`team:${req.slug}`] : [],
  );
  const awaiting = [...new Set([...byState("REQUESTED"), ...requestedTeams])];

  const decision: ReviewDecision =
    changesRequestedBy.length > 0
      ? "changes_requested"
      : approvedBy.length > 0
        ? "approved"
        : commentedBy.length > 0
          ? "commented"
          : awaiting.length > 0
            ? "requested"
            : "none";

  const githubDecision = normalizeGithubDecision(input.reviewDecision);

  let hasUnidentifiedAnonymousReviews = false;
  const anonymousReviews: AnonymousReviewPayload[] = [];
  for (const review of input.latestReviews) {
    if (!review.author?.login) {
      const id = review.id?.trim();
      if (id) {
        anonymousReviews.push({ id, state: normalizeReviewState(review.state) });
      } else {
        hasUnidentifiedAnonymousReviews = true;
      }
    }
  }

  return {
    decision,
    githubDecision,
    reviewRequired: githubDecision === "REVIEW_REQUIRED",
    approvedBy,
    changesRequestedBy,
    commentedBy,
    dismissed,
    awaiting,
    latest: latestReviewOf(reviewers),
    reviewers,
    ...(anonymousReviews.length > 0 && { anonymousReviews }),
    ...(hasUnidentifiedAnonymousReviews && { hasUnidentifiedAnonymousReviews: true }),
  };
};

export interface DeriveLifecycleInput {
  state: PrGithubState;
  mergedAt: string | null;
  mergedBy: GhUser | null;
  mergeCommit: GhMergeCommit | null;
  baseRefName: string;
  closedAt: string | null;
}

/**
 * Who merged this PR, into what, and when (#9) — null for an open PR or one
 * closed without merging. `closedAt` passes through as-is: GitHub sets it
 * for CLOSED and MERGED alike, so no `state` gating is needed on that half.
 *
 * F16 (adversarial review, known accepted gap — not fixed here): `into`
 * uses the PR's CURRENT `baseRefName`, not the base ref name AT MERGE TIME
 * (`TimelineMergedEvent.mergeRefName`, which `mapTimelineNode` in
 * `github.ts` reads off `MergedEvent`). These can differ if the base
 * branch was renamed after the merge — rare, but real. Left as `baseRefName`
 * on purpose: `mergeRefName` only exists on the TIMELINE's `MergedEvent`
 * node, fetched by a wholly separate `gh api graphql` call
 * (`TIMELINE_QUERY`) that every caller here (`statusBaseline`, the poller's
 * `fetchStatus`, `acknowledgeOwnUpdate`) would have to add JUST for this —
 * a second `gh` round-trip on every poll of every merged PR, for a
 * discrepancy that only shows up when a base branch is renamed post-merge.
 * The timeline row itself (`ConversationPane.tsx`'s `TimelineMerged`) reads
 * `mergeRefName` correctly, since it already pays for that call for
 * unrelated reasons — only THIS header-tooltip line is currently
 * (rarely) wrong.
 */
export const deriveLifecycle = (pr: DeriveLifecycleInput): PrLifecyclePayload => ({
  merged:
    pr.state === "MERGED" && pr.mergedAt !== null
      ? {
          by: pr.mergedBy?.login ?? null,
          at: pr.mergedAt,
          commitOid: pr.mergeCommit?.oid ?? null,
          into: pr.baseRefName,
        }
      : null,
  closedAt: pr.closedAt,
});
