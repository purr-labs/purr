// Client-side phrasing for `ReviewStatusPill` (§2 of the design spec): the
// server already computed the VERDICT (`deriveReviewState` in
// `src/reviewState.ts`, shipped as `ReviewStatePayload`); this only turns
// that decision into the pill's exact text — names, counts, glyph — per
// §2.3's grammar table. The client never re-derives who approved/requested/
// commented, only how to say it.

import type { ReviewerState, ReviewStatePayload } from "@purr/api-types";

import { sameLogin } from "./author.ts";

/** Moves the viewer to the front of `logins`, rendered as "you" — §2.3:
 * "names = logins with the viewer rendered as `you` first". A viewer not in
 * the list (or unknown, `null`) leaves the list untouched. Case-insensitive
 * (F6, adversarial review): GitHub logins are, so `"OctoCat"` in the list
 * still reads as "you" for a viewer logged in as `"octocat"`. */
const namesFor = (logins: readonly string[], viewerLogin: string | null): string[] => {
  if (viewerLogin === null || !logins.some((login) => sameLogin(login, viewerLogin))) {
    return [...logins];
  }
  return ["you", ...logins.filter((login) => !sameLogin(login, viewerLogin))];
};

/** 1–2 names spelled out, 3+ as `first +N` — §2.3. */
const joinNames = (names: readonly string[]): string =>
  names.length <= 2 ? names.join(", ") : `${names[0]} +${names.length - 1}`;

const namesText = (logins: readonly string[], viewerLogin: string | null): string =>
  joinNames(namesFor(logins, viewerLogin));

/** The §1.5 fallback: GitHub is opinionated (`APPROVED`/`CHANGES_REQUESTED`)
 * and purr's own derivation has no names to show for it — render GitHub's
 * word instead of nothing. Reachable whenever purr's `decision` disagrees
 * with an opinionated `githubDecision` (see `isGithubDisagreement` below),
 * not only when purr's is `none` — cli/cli#13899 is the real case: a
 * `CHANGES_REQUESTED` reviewer gets re-requested, GitHub drops them from
 * `latestReviews` entirely (so purr's own derivation moves on to whatever
 * OTHER reviewer is left — often `commented`), and `reviewDecision` is the
 * only surviving signal that the PR is still blocked. A `REVIEW_REQUIRED`
 * disagreement is handled entirely by `reviewRequired`, never this
 * fallback. */
const githubFallback = (review: ReviewStatePayload): string | null => {
  if (review.githubDecision === "APPROVED") return "✓ approved";
  if (review.githubDecision === "CHANGES_REQUESTED") return "✗ changes requested";
  return null;
};

/** §1.5's disagreement table: GitHub `APPROVED` disagrees with purr `none`
 * or `commented`; GitHub `CHANGES_REQUESTED` disagrees with purr `none`,
 * `approved` or `commented`. Purr `changes_requested` agrees with GitHub
 * `CHANGES_REQUESTED` and purr `approved` agrees with GitHub `APPROVED` —
 * neither is a disagreement, so purr's own names win there. `requested`
 * isn't in the table at all: an outstanding, unfulfilled request with an
 * opinionated `reviewDecision` isn't a case §1.5 covers. */
export const isGithubDisagreement = (review: ReviewStatePayload): boolean => {
  const { decision, githubDecision } = review;
  if (githubDecision === "APPROVED") return decision === "none" || decision === "commented";
  if (githubDecision === "CHANGES_REQUESTED") {
    return decision === "none" || decision === "approved" || decision === "commented";
  }
  return false;
};

/**
 * The review pill's full visible text (glyph + names + suffix), or `null`
 * when no pill should render at all (§2.3's first row: an open/draft PR
 * with no reviewers and no reviews yet — the court chip covers that case).
 * `aria-label` is this same string (label-in-name), per §2.3.
 */
export const reviewPillLabel = (
  review: ReviewStatePayload,
  viewerLogin: string | null,
): string | null => {
  const { decision, changesRequestedBy, approvedBy, commentedBy, dismissed, awaiting } = review;

  // Dismissed-only (`decision` stays "none") names the dismissal before any
  // GitHub fallback is considered — a dismissal purr saw and GitHub already
  // dropped from `reviewDecision` shouldn't be shadowed by a stale verdict.
  if (decision === "none" && dismissed.length > 0) {
    return `– ${namesText(dismissed, viewerLogin)}`;
  }

  if (isGithubDisagreement(review)) return githubFallback(review);

  if (decision === "none") return null;
  if (decision === "requested") return `… ${namesText(awaiting, viewerLogin)}`;
  if (decision === "commented") return `💬 ${namesText(commentedBy, viewerLogin)}`;
  if (decision === "changes_requested") {
    let text = `✗ ${namesText(changesRequestedBy, viewerLogin)}`;
    if (approvedBy.length > 0) text += ` · ✓ ${namesText(approvedBy, viewerLogin)}`;
    return text;
  }
  // decision === "approved"
  let text = `✓ ${namesText(approvedBy, viewerLogin)}`;
  if (awaiting.length > 0) text += ` · ${awaiting.length} awaiting`;
  return text;
};

/** Whether the pill should carry the `reviewer-pill-stale` modifier (dashed
 * outline) — any reviewer behind the DECISION's own state is stale; §2.3:
 * "Staleness never changes the text — it applies the existing
 * `reviewer-pill-stale` modifier". */
/** Per-reviewer status label, sentence-cased for the popover's per-row
 * text ("carol · requested changes"). Shared with the tab card's "last
 * activity" line (`lib/tabCard.ts`), which reads `review.latest` through
 * `LATEST_VERB` below rather than re-deriving its own phrasing. */
export const STATE_LABEL: Record<ReviewerState, string> = {
  REQUESTED: "review requested",
  PENDING: "review pending",
  APPROVED: "approved",
  CHANGES_REQUESTED: "requested changes",
  COMMENTED: "commented",
  DISMISSED: "review dismissed",
};

/** Newest-review verb for a "Latest: …"-style line — a slightly different
 * vocabulary than `STATE_LABEL` (that one reads as a per-reviewer status;
 * this one reads as a sentence: "carol requested changes"). */
export const LATEST_VERB: Record<ReviewerState, string> = {
  ...STATE_LABEL,
  DISMISSED: "reviewed (later dismissed)",
};

export const reviewPillStale = (review: ReviewStatePayload): boolean => {
  const relevant: ReviewerState[] =
    review.decision === "changes_requested"
      ? ["CHANGES_REQUESTED"]
      : review.decision === "approved"
        ? ["APPROVED"]
        : review.decision === "commented"
          ? ["COMMENTED"]
          : [];
  return review.reviewers.some((reviewer) => relevant.includes(reviewer.state) && reviewer.stale);
};
