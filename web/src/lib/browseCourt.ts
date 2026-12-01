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
//  3. TEAM REQUESTS ARE COUNTED BUT NEVER ATTRIBUTED TO THE VIEWER. A
//     team-only review request (`reviewRequests` entries with no `login`,
//     only `team`) becomes a synthetic `"team:<slug>"` pseudo-login (see
//     `teamPseudoLogin`) so the ask still registers (R7 fires instead of
//     the PR wrongly reading as "no reviewers requested" — R11), but it can
//     never resolve to "yours": the design's own §3.6 promises a team
//     request counts as "you" specifically under the Review-requested
//     filter, where GitHub has already resolved membership server-side —
//     this pure adapter has no active filter to consult and no team-
//     membership lookup of its own, so it cannot tell whether the viewer is
//     on that team, in any filter.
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
  ReviewerState,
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
  | "baseRefName"
  | "reviewRequests"
  | "latestReviews"
  | "lastCommitAt"
> & {
  owner?: string;
};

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
/**
 * A team-only request (`team`, no `login`) as a synthetic pseudo-login,
 * `"team:<slug>"` — GAP #3 (see the module doc): §3.6 promises a team
 * request counts as "you" under the Review-requested filter specifically
 * (GitHub already resolved membership server-side for THAT query), but this
 * pure adapter has no active filter to consult and no team-membership
 * lookup, so it can never attribute a team to the viewer. What it CAN do —
 * and now does, where it previously dropped the request outright — is
 * still count the ask: R7 ("review requested, no review yet") fires with a
 * synthetic name rather than a PR with an outstanding team request
 * silently falling through to R11 ("no reviewers requested yet"), which is
 * a wrong verdict, not just an imprecise one.
 */
const teamPseudoLogin = (slug: string, owner?: string): string =>
  owner && !slug.includes("/") ? `team:${owner}/${slug}` : `team:${slug}`;

/**
 * Mirrors `src/reviewState.ts`'s own `LATEST_REVIEW_STATES` (fixed there for
 * F12/F13 of the review-state layer's adversarial review, `54bd372`): a
 * DISMISSED review must never win the `latest` slot below — §1.5 says a
 * dismissed review never affects the verdict, but picking `latest` purely by
 * newest `submittedAt` let one win it anyway, steering `deriveCourt`'s
 * R10a/R10b split via its own `stale` flag for an unrelated live reviewer
 * (F18 here). Duplicated rather than imported: `src/reviewState.ts` is
 * server-only (built around `gh`) and `@purr/api-types` is types-only by its
 * own header comment, so there is no module either side of the web/server
 * boundary can reach — this is the same selection rule, pinned by a test on
 * each side, not a parallel reinvention.
 */
const LATEST_REVIEW_STATES = new Set<ReviewerState>(["APPROVED", "CHANGES_REQUESTED", "COMMENTED"]);

const toReviewState = (pr: CourtInputs): ReviewStatePayload => {
  const requestedLogins = pr.reviewRequests.flatMap((request) => {
    if (request.login) return [request.login];
    if (request.team) return [teamPseudoLogin(request.team, pr.owner)];
    return [];
  });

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

  // The temporally-latest SUBMITTED (non-REQUESTED, non-DISMISSED — see
  // `LATEST_REVIEW_STATES`'s doc, F18) review overall — what
  // `review.latest?.stale` gates R10a/R10b on.
  const submitted = reviewers.filter(
    (reviewer): reviewer is ReviewerStatusPayload & { submittedAt: string } =>
      reviewer.submittedAt !== null && LATEST_REVIEW_STATES.has(reviewer.state),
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
      ? {
          by: pr.mergedByLogin ?? null,
          at: pr.mergedAt ?? "",
          commitOid: null,
          // `deriveCourt`'s own `merged?.into ?? "the base branch"` fallback
          // only catches null/undefined, never an empty string — so an
          // empty `into` here would render as "Merged by carol into  · 3d
          // ago" (F13). Guaranteeing a non-empty value AT THE ADAPTER makes
          // that fallback moot rather than relying on it.
          into: pr.baseRefName || "the base branch",
        }
      : null,
  closedAt: pr.closedAt,
});

const toDeriveCourtInput = (pr: CourtInputs, you: readonly string[]): DeriveCourtInput => ({
  review: toReviewState(pr),
  prState: pr.state,
  isDraft: pr.isDraft,
  lifecycle: toLifecycle(pr),
  threads: [],
  author: pr.author ?? "",
  you,
});

/**
 * `deriveCourt`, fed the best-effort input a dashboard row can support (see
 * the module doc for the three accepted gaps). `you` is the set of logins
 * that count as yours (`youOf`). An empty set (no signed-in viewer) needs no
 * special case: `deriveCourt`'s own `isYours` only ever returns true for a
 * login in the set, so `verdict.yours` is always false — the court is still
 * shown (whose turn, objectively), it simply never highlights as "yours".
 */
export const deriveCourtForRow = (pr: CourtInputs, you: readonly string[]): CourtVerdict =>
  deriveCourt(toDeriveCourtInput(pr, you));

/**
 * The four-way "what does GitHub's OWN `reviewDecision` field say" purr's
 * refinements/columns actually need, derived from `latestReviews`/
 * `reviewRequests` the SAME way `toReviewState` above does (REQUESTED
 * overrides a stale prior review) — NOT from `BrowsePrRow.reviewDecision`
 * itself. That raw field is GitHub's branch-protection-derived verdict:
 * on a repo with no required-reviewers protection (purr's own repo, e.g.)
 * it is `""` -> `null` UNCONDITIONALLY, regardless of how many people
 * actually approved or requested changes (verified live). Every dashboard
 * consumer that means "what did reviewers actually say" — the Approved/
 * Changes-requested refinements, Ready-to-merge, the Rev column — must
 * derive it from the reviewer list purr already has, mirroring
 * `src/reviewState.ts`'s own `deriveReviewState` priority (changes
 * requested beats approved beats commented beats requested beats none).
 * `REVIEW_REQUIRED` is deliberately NOT reproduced here: it is GitHub's
 * branch-protection signal, not a reviewer-derived one, and it happens to
 * be exactly the one raw-field case that reads correctly on an unprotected
 * repo too (it's simply never present there) — see `prFilters.ts`'s
 * `reviewRequired` predicate, still reading the raw field on purpose.
 */
export type EffectiveReviewDecision =
  | "APPROVED"
  | "CHANGES_REQUESTED"
  | "COMMENTED"
  | "REQUESTED"
  | "NONE";

export const effectiveReviewDecision = (pr: CourtInputs): EffectiveReviewDecision => {
  const { reviewers } = toReviewState(pr);
  if (reviewers.some((reviewer) => reviewer.state === "CHANGES_REQUESTED")) {
    return "CHANGES_REQUESTED";
  }
  if (reviewers.some((reviewer) => reviewer.state === "APPROVED")) return "APPROVED";
  if (reviewers.some((reviewer) => reviewer.state === "COMMENTED")) return "COMMENTED";
  if (reviewers.some((reviewer) => reviewer.state === "REQUESTED")) return "REQUESTED";
  return "NONE";
};
