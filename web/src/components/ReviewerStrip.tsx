import { type ReactNode } from "react";
import type { ReviewerState, ReviewerStatusPayload } from "@purr/api-types";

import { requestReviewerAgain } from "../actions.ts";
import { reviewerKey, useInflight } from "../lib/inflight.ts";
import {
  TOOLTIP_TRIGGER_ATTR,
  TooltipAncestorsContext,
  useTooltipNesting,
} from "../lib/tooltipNesting.ts";
import { useTooltip } from "../lib/useTooltip.ts";
import { useUi } from "../store.ts";

const STATE_GLYPH: Record<ReviewerState, string> = {
  REQUESTED: "…",
  PENDING: "…",
  APPROVED: "✓",
  CHANGES_REQUESTED: "✗",
  COMMENTED: "💬",
  DISMISSED: "–",
};

const STATE_LABEL: Record<ReviewerState, string> = {
  REQUESTED: "review requested",
  PENDING: "review pending",
  APPROVED: "approved",
  CHANGES_REQUESTED: "requested changes",
  COMMENTED: "commented",
  DISMISSED: "review dismissed",
};

/** Only a reviewer who has actually submitted something (as opposed to a
 * bare, not-yet-answered request) is a candidate for the re-request action —
 * asking again before they've even looked once would be redundant with the
 * request they're already sitting on. */
const hasCompletedReview = (reviewer: ReviewerStatusPayload): boolean =>
  reviewer.state !== "REQUESTED" && reviewer.state !== "PENDING";

/**
 * The single pill's text: the viewer's own login when they're the only
 * reviewer, `login + n` when others are asked too, or a bare count when the
 * viewer isn't among them (or isn't known — a session built offline never
 * resolved `viewerLogin`, so the count wording is the honest fallback).
 */
export const reviewerPillLabel = (
  reviewers: readonly ReviewerStatusPayload[],
  viewerLogin: string | null,
): string => {
  const viewerIncluded =
    viewerLogin !== null && reviewers.some((reviewer) => reviewer.login === viewerLogin);
  if (viewerIncluded) {
    const others = reviewers.length - 1;
    return others === 0 ? viewerLogin : `${viewerLogin} + ${others}`;
  }
  return reviewers.length === 1 ? "1 reviewer" : `${reviewers.length} reviewers`;
};

/**
 * One popover row: the reviewer's state glyph + login + state label, plus —
 * for a completed review that isn't the viewer's own (you can't re-request
 * your own review) — the re-request action. The pending state comes from the
 * shared in-flight registry, NOT component state: the popover closes and
 * unmounts on every mouse-out, and a registry key is the only thing that
 * survives to keep the button honestly disabled on reopen (same lesson as
 * the old per-chip button — see `requestReviewerAgain`'s doc in actions.ts).
 */
const ReviewerRow = ({
  reviewer,
  viewerLogin,
}: {
  reviewer: ReviewerStatusPayload;
  viewerLogin: string | null;
}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const pending = useInflight(pr ? reviewerKey(pr, reviewer.login) : null);
  // No actions at all while the viewer is UNKNOWN (null — a session built
  // offline never resolved `viewerLogin`): we can't tell whose row is whose,
  // and an enabled button on the viewer's own row is a broken affordance
  // (GitHub 422s a self-re-request). The rows stay informative read-only;
  // the buttons come back when a refresh resolves the viewer.
  const requestable =
    viewerLogin !== null && hasCompletedReview(reviewer) && reviewer.login !== viewerLogin;
  return (
    <li className={`reviewer-row reviewer-row-${reviewer.state.toLowerCase()}`}>
      <span className="reviewer-row-glyph" aria-hidden="true">
        {STATE_GLYPH[reviewer.state]}
      </span>
      <span className="reviewer-row-login">
        {reviewer.login}
        {reviewer.login === viewerLogin ? " (you)" : ""}
      </span>
      <span className="reviewer-row-state">
        {STATE_LABEL[reviewer.state]}
        {reviewer.stale ? " · stale" : ""}
      </span>
      {requestable && (
        <button
          type="button"
          className="reviewer-request-btn"
          disabled={pending}
          aria-busy={pending || undefined}
          aria-label={`Re-request review from ${reviewer.login}`}
          onClick={() => void requestReviewerAgain(reviewer.login)}
        >
          {pending ? "requesting…" : "↻ re-request"}
        </button>
      )}
    </li>
  );
};

/**
 * The header's reviewer status pill (checks-status layer): always exactly ONE
 * chip, however many reviewers the PR has — `octocat`, `octocat + 3`, or
 * `4 reviewers` (see `reviewerPillLabel`). Everything per-reviewer lives in
 * its hover/focus popover: each login with their state (and staleness), and
 * the re-request action for every re-requestable reviewer. Re-requesting a
 * review is the one sanctioned mutation this layer adds (see
 * `github.requestReview`'s doc for why purr stays review-only otherwise).
 *
 * The popover is the `ChecksIndicator` pattern — a non-portaled child of the
 * trigger via `useTooltip`, NOT the shared `<Tooltip>` primitive: a portaled
 * popup closes the instant the pointer leaves the trigger (see
 * `lib/useTooltip.ts`'s doc), which would make its re-request buttons
 * unreachable. As a `useTooltip` consumer it also registers with the shared
 * dismiss stack (Escape peels it off topmost-first) and the tooltip-nesting
 * chain, same as every other popover.
 */
export const ReviewerStrip = ({
  reviewers,
  viewerLogin = null,
}: {
  reviewers: ReviewerStatusPayload[];
  viewerLogin?: string | null;
}): ReactNode => {
  // Instant open, same as ChecksIndicator: the pill is deliberately terse,
  // so its hover IS the point of the interaction rather than an aside.
  const { open, id, position, triggerRef, tooltipRef, triggerProps, close } = useTooltip({
    hoverDelayMs: 0,
  });
  const descendantAncestors = useTooltipNesting(open, close);
  if (reviewers.length === 0) return null;

  const anyStale = reviewers.some((reviewer) => reviewer.stale);
  return (
    <TooltipAncestorsContext.Provider value={descendantAncestors}>
      <span
        ref={triggerRef}
        className={`chip reviewer-pill${anyStale ? " reviewer-pill-stale" : ""}`}
        {...{ [TOOLTIP_TRIGGER_ATTR]: "" }}
        {...triggerProps}
        // NOT the tooltip contract the other useTooltip consumers use: this
        // popover holds BUTTONS, and `role=tooltip` + `aria-describedby`
        // flattens it to a description string — a screen reader would never
        // hear the actions. Disclosure semantics instead: the pill announces
        // expanded/collapsed and controls a labelled dialog. The pill's
        // accessible name stays its VISIBLE text (label-in-name; no
        // aria-label overriding "octouser + 2" with something else).
        aria-describedby={undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
      >
        {reviewerPillLabel(reviewers, viewerLogin)}
        {open && (
          <span
            id={id}
            ref={tooltipRef}
            role="dialog"
            aria-label="Reviewers"
            className={`reviewer-popover${position?.above ? " reviewer-popover-above" : ""}`}
            style={{
              position: "fixed",
              top: position?.top ?? 0,
              left: position?.left ?? 0,
              visibility: position ? "visible" : "hidden",
            }}
          >
            <ul className="reviewer-popover-list">
              {reviewers.map((reviewer) => (
                <ReviewerRow key={reviewer.login} reviewer={reviewer} viewerLogin={viewerLogin} />
              ))}
            </ul>
          </span>
        )}
      </span>
    </TooltipAncestorsContext.Provider>
  );
};
