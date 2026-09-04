// The client-side mirror of `src/reviewState.ts`'s bucket/decision half of
// `deriveReviewState` (§1.4) — used ONLY to patch an already-derived
// `ReviewStatePayload` optimistically after a reviewer add/remove
// (`actions.ts`'s `addReviewerOn`/`removeReviewerOn`), never to derive one
// from raw GitHub data (the client never has `latestReviews`/`reviewRequests`
// to hand). Before this existed, the optimistic patch touched `reviewers`
// alone and left every derived bucket (`decision`, `approvedBy`, `awaiting`,
// etc.) stale until the server's response landed — a brief window where the
// pill read "1 reviewer" and `deriveCourt` fell back to a DISMISSED-shaped
// verdict for a PR that had just gained a REQUESTED one. Kept in sync by
// hand: it's a small, stable priority chain (§1.4) — five filters and a
// decision ladder — cheap enough to duplicate here rather than plumb a
// package shared between the two build targets for one function.
import type {
  ReviewDecision,
  ReviewerState,
  ReviewerStatusPayload,
  ReviewStatePayload,
} from "@purr/api-types";

const byState = (reviewers: readonly ReviewerStatusPayload[], state: ReviewerState): string[] =>
  reviewers.filter((reviewer) => reviewer.state === state).map((reviewer) => reviewer.login);

/**
 * Recomputes every bucket and `decision` from a reviewers list that's
 * already been optimistically patched (a reviewer added as `REQUESTED`, or
 * a `REQUESTED` row removed — the only two shapes `addReviewerOn`/
 * `removeReviewerOn` ever produce). `latest`/`githubDecision`/
 * `reviewRequired` pass through from `review` untouched: `REQUESTED`
 * reviewers are excluded from `latest` by definition (see
 * `latestReviewOf`'s doc in `src/reviewState.ts`), and neither mutation
 * touches anything GitHub's `reviewDecision` itself depends on, so there is
 * nothing for either of those three fields to recompute.
 */
export const withPatchedReviewers = (
  review: ReviewStatePayload,
  reviewers: ReviewerStatusPayload[],
): ReviewStatePayload => {
  const changesRequestedBy = byState(reviewers, "CHANGES_REQUESTED");
  const approvedBy = byState(reviewers, "APPROVED");
  const commentedBy = byState(reviewers, "COMMENTED");
  const dismissed = byState(reviewers, "DISMISSED");
  const awaiting = byState(reviewers, "REQUESTED");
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
  return {
    ...review,
    decision,
    approvedBy,
    changesRequestedBy,
    commentedBy,
    dismissed,
    awaiting,
    reviewers,
  };
};
