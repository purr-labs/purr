// The PR dashboard's own adapter INTO `deriveCourt` (`./court.ts`) — the
// review-state layer's real §3.3 decision-table heuristic, now landed on
// `batch8-tip`. This module does NOT reimplement "whose turn" logic; it
// builds the `DeriveCourtInput` a search-based table row can actually
// support, and hands it to the real function.
//
// WHY AN ADAPTER, not a straight call: `deriveCourt`'s input
// (`review: ReviewStatePayload`, `lifecycle: PrLifecyclePayload`,
// `threads: ReviewThreadPayload[]`) is normally built server-side from a
// SINGLE open PR's full `gh pr view` data (`src/reviewState.ts`) — the shape
// the single-PR page already has in hand via `useReview()`. The dashboard's
// `BrowsePrRow` comes from ONE GraphQL search page covering up to 100 rows,
// and carries a deliberately lighter set of fields (§3.5 of the browse
// design: the whole point is staying inside a 1-point call). Two real gaps
// follow, both accepted rather than worked around by fetching more:
//
//  1. NO PER-ROW THREAD DATA. `threads` is always `[]` here. `deriveCourt`'s
//     R5 ("unresolved threads await the author") and R8 ("author replied in
//     threads, ball back to reviewers") can therefore never fire from a
//     dashboard row — those specific nuances fall through to whichever rule
//     the review-DECISION state alone produces instead (e.g. a PR where the
//     only outstanding thing is an unresolved thread reads as R9/R10/R11
//     based on the last formal review, not the thread). Fetching real
//     per-row thread objects (comments included, to tally "who spoke last
//     in each thread") would mean a `reviewThreads(first:N){comments{...}}`
//     connection PER ROW, for up to 100 rows — an order of magnitude past
//     the already-opt-in `unresolvedThreads` COUNT (see src/github.ts's
//     `REVIEW_THREADS_SELECTION` doc) — not attempted in this pass.
//  2. APPROXIMATED STALENESS. `ReviewerStatusPayload.stale` is normally "the
//     review's commit no longer matches HEAD" (an OID comparison). The
//     search row has no head OID, only `lastCommitAt` (the head commit's
//     DATE) — staleness here is `submittedAt < lastCommitAt`, a temporal
//     proxy that agrees with the real comparison in every case except a
//     force-push that doesn't advance the timestamp, which does not happen
//     in practice with GitHub's own commit dates.
//
// Everything else `deriveCourt` reads (`reviewers`, `awaiting`, `dismissed`,
// `latest`, `prState`, `isDraft`, `author`, `viewerLogin`) is built from
// REAL row data, including the lifecycle fields (`state`/`closedAt`/
// `mergedAt`/`mergedByLogin`) added to `BrowsePrRow` specifically so R1/R2
// (merged/closed) work correctly for the dashboard's "Recently closed"
// toggle, not just the default open-PR view.

import type {
  BrowsePrRow,
  LatestReviewPayload,
  PrLifecyclePayload,
  ReviewerStatusPayload,
  ReviewStatePayload,
} from "@purr/api-types";

import { deriveCourt, type CourtVerdict, type DeriveCourtInput } from "./court.ts";

/** Exactly the fields the adapter reads — a subset of `BrowsePrRow`, spelled
 * out so a caller building a synthetic row for a test doesn't need every
 * column the adapter never looks at. */
export type CourtInputs = Pick<
  BrowsePrRow,
  | "author"
  | "isDraft"
  | "state"
  | "closedAt"
  | "mergedAt"
  | "mergedByLogin"
  | "reviewRequests"
  | "latestReviews"
  | "lastCommitAt"
>;

const REVIEW_STATES = ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"] as const;

const asReviewState = (state: string): LatestReviewPayload["state"] | null =>
  REVIEW_STATES.find((known) => known === state) ?? null;

/** A review reads as stale when the head moved (by DATE, not OID — see the
 * module doc's §2) after it was submitted. */
const isStale = (submittedAt: string, lastCommitAt: string | null): boolean =>
  lastCommitAt !== null && Date.parse(submittedAt) < Date.parse(lastCommitAt);

/**
 * The `ReviewStatePayload` slice `deriveCourt` ACTUALLY reads: `reviewers`,
 * `awaiting`, `dismissed`, `latest`. The fields it never touches
 * (`decision`, `githubDecision`, `reviewRequired`, `approvedBy`,
 * `changesRequestedBy`, `commentedBy`) get inert placeholders — filling
 * them accurately would need data this row doesn't have, and `deriveCourt`
 * never reads them, so an inert value is honest rather than a guess.
 */
const toReviewState = (pr: CourtInputs): ReviewStatePayload => {
  const requestedLogins = pr.reviewRequests.flatMap((request) =>
    request.login ? [request.login] : [],
  );

  const reviewers: ReviewerStatusPayload[] = [
    // `ReviewerStatusPayload.previousState` was removed (F3 of the
    // adversarial review on `batch8-tip`): dead on real data — GitHub
    // drops a re-requested reviewer from `latestReviews` entirely, so it
    // never had anything to carry. This row builder used to look one up
    // anyway; nothing here ever read it back off the object (`deriveCourt`
    // never has), so there's nothing to replace it with.
    ...requestedLogins.map((login): ReviewerStatusPayload => ({
      login,
      state: "REQUESTED",
      reviewedCommitOid: null,
      stale: false,
      submittedAt: null,
    })),
    ...pr.latestReviews.flatMap((review): ReviewerStatusPayload[] => {
      // A currently-requested reviewer is represented by the entry above
      // instead.
      if (requestedLogins.includes(review.author)) return [];
      const state = asReviewState(review.state);
      if (!state) return [];
      return [
        {
          login: review.author,
          state,
          reviewedCommitOid: null,
          stale: isStale(review.submittedAt, pr.lastCommitAt),
          submittedAt: review.submittedAt,
        },
      ];
    }),
  ];

  const dismissed = reviewers
    .filter((reviewer) => reviewer.state === "DISMISSED")
    .map((reviewer) => reviewer.login);

  // The temporally-latest SUBMITTED (non-REQUESTED) review overall — what
  // `review.latest?.stale` gates R10a/R10b on.
  const submitted = reviewers.filter(
    (reviewer): reviewer is ReviewerStatusPayload & { submittedAt: string } =>
      reviewer.submittedAt !== null,
  );
  const latestReviewer = submitted.toSorted(
    (a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt),
  )[0];
  // Re-narrowed via `asReviewState` rather than asserted: every entry in
  // `submitted` came either from `asReviewState`'s own narrowed return (the
  // `latestReviews` branch above) or is REQUESTED (the other branch), and
  // REQUESTED entries have `submittedAt: null` — filtered out by `submitted`
  // — but re-deriving here costs nothing and needs no assertion to prove it.
  const latestState = latestReviewer ? asReviewState(latestReviewer.state) : null;
  const latest: ReviewStatePayload["latest"] =
    latestReviewer && latestState
      ? {
          login: latestReviewer.login,
          state: latestState,
          submittedAt: latestReviewer.submittedAt,
          stale: latestReviewer.stale,
        }
      : null;

  return {
    decision: "none",
    githubDecision: null,
    reviewRequired: false,
    approvedBy: [],
    changesRequestedBy: [],
    commentedBy: [],
    dismissed,
    awaiting: requestedLogins,
    latest,
    reviewers,
  };
};

const toLifecycle = (pr: CourtInputs): PrLifecyclePayload => ({
  merged:
    pr.state === "MERGED"
      ? { by: pr.mergedByLogin ?? null, at: pr.mergedAt ?? "", commitOid: null, into: "" }
      : null,
  closedAt: pr.closedAt,
});

const toDeriveCourtInput = (pr: CourtInputs, viewerLogin: string | null): DeriveCourtInput => ({
  review: toReviewState(pr),
  prState: pr.state,
  isDraft: pr.isDraft,
  lifecycle: toLifecycle(pr),
  threads: [],
  author: pr.author ?? "",
  viewerLogin,
});

/**
 * `deriveCourt`, fed the best-effort input a dashboard row can support (see
 * the module doc for the two accepted gaps). `viewerLogin: null` (no
 * signed-in viewer) needs no special case: `deriveCourt`'s own `isYours`
 * only ever returns true for a non-null login match, so `verdict.yours` is
 * always false — the court is still shown (whose turn, objectively), it
 * simply never highlights as "yours".
 */
export const deriveCourtForRow = (pr: CourtInputs, viewerLogin: string | null): CourtVerdict =>
  deriveCourt(toDeriveCourtInput(pr, viewerLogin));
