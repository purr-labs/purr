// Client-side phrasing for `ReviewStatusPill` (§2 of the design spec): the
// server already computed the VERDICT (`deriveReviewState` in
// `src/reviewState.ts`, shipped as `ReviewStatePayload`); this only turns
// that decision into the pill's exact text — names, counts, glyph — per
// §2.3's grammar table. The client never re-derives who approved/requested/
// commented, only how to say it.

import type { ReviewerState, ReviewStatePayload } from "@purr/api-types";

/** Moves the viewer to the front of `logins`, rendered as "you" — §2.3:
 * "names = logins with the viewer rendered as `you` first". A viewer not in
 * the list (or unknown, `null`) leaves the list untouched. */
const namesFor = (logins: readonly string[], viewerLogin: string | null): string[] => {
  if (viewerLogin === null || !logins.includes(viewerLogin)) return [...logins];
  return ["you", ...logins.filter((login) => login !== viewerLogin)];
};

/** 1–2 names spelled out, 3+ as `first +N` — §2.3. */
const joinNames = (names: readonly string[]): string =>
  names.length <= 2 ? names.join(", ") : `${names[0]} +${names.length - 1}`;

const namesText = (logins: readonly string[], viewerLogin: string | null): string =>
  joinNames(namesFor(logins, viewerLogin));

/** The §1.5 fallback: GitHub is opinionated (`APPROVED`/`CHANGES_REQUESTED`)
 * and purr's own derivation has no names to show for it — render GitHub's
 * word instead of nothing. Only reachable when purr's `decision` is `none`;
 * a `REVIEW_REQUIRED` disagreement is handled entirely by `reviewRequired`,
 * never this fallback. */
const githubFallback = (review: ReviewStatePayload): string | null => {
  if (review.githubDecision === "APPROVED") return "✓ approved";
  if (review.githubDecision === "CHANGES_REQUESTED") return "✗ changes requested";
  return null;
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

  if (decision === "none") {
    if (dismissed.length > 0) return `– ${namesText(dismissed, viewerLogin)}`;
    return githubFallback(review);
  }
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
