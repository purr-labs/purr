import { useMemo, useState, type ReactNode } from "react";
import type { ReviewerState, ReviewerStatusPayload } from "@purr/api-types";

import { addReviewer, removeReviewer, requestReviewerAgain } from "../actions.ts";
import { reviewerAddKey, reviewerKey, useInflight } from "../lib/inflight.ts";
import {
  TOOLTIP_TRIGGER_ATTR,
  TooltipAncestorsContext,
  useTooltipNesting,
} from "../lib/tooltipNesting.ts";
import { useTooltip } from "../lib/useTooltip.ts";
import { useUi } from "../store.ts";
import { PersonPicker } from "./PersonPicker.tsx";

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
 * The single pill's text: "Add reviewer" when there are none at all (the pill
 * still renders in that case — see `ReviewerStrip`'s doc — since adding the
 * first reviewer has to be reachable from somewhere), the viewer's own login
 * when they're the only reviewer, `login + n` when others are asked too, or a
 * bare count when the viewer isn't among them (or isn't known — a session
 * built offline never resolved `viewerLogin`, so the count wording is the
 * honest fallback).
 */
export const reviewerPillLabel = (
  reviewers: readonly ReviewerStatusPayload[],
  viewerLogin: string | null,
): string => {
  if (reviewers.length === 0) return "Add reviewer";
  const viewerIncluded =
    viewerLogin !== null && reviewers.some((reviewer) => reviewer.login === viewerLogin);
  if (viewerIncluded) {
    const others = reviewers.length - 1;
    return others === 0 ? viewerLogin : `${viewerLogin} + ${others}`;
  }
  return reviewers.length === 1 ? "1 reviewer" : `${reviewers.length} reviewers`;
};

/**
 * A reviewer whose request is still pending (not yet answered) is the ONLY
 * one purr can remove — GitHub's `DELETE .../requested_reviewers` withdraws
 * an ASK, it cannot un-submit a review that already landed (there is no
 * such API). A completed review's row therefore never gets a "×": the
 * honest options there are re-request (asking again) or nothing, never a
 * removal that would silently imply the review itself got undone.
 */
const isPendingRequest = (reviewer: ReviewerStatusPayload): boolean =>
  reviewer.state === "REQUESTED" || reviewer.state === "PENDING";

/**
 * One popover row: the reviewer's state glyph + login + state label, plus
 * exactly one action depending on their state — re-request for a completed
 * review that isn't the viewer's own (you can't re-request your own
 * review), or remove ("×") for a still-pending request (see
 * `isPendingRequest`'s doc for why a completed review never gets this
 * button). The pending state comes from the shared in-flight registry, NOT
 * component state: the popover closes and unmounts on every mouse-out, and a
 * registry key is the only thing that survives to keep the button honestly
 * disabled on reopen (same lesson as the old per-chip button — see
 * `requestReviewerAgain`'s doc in actions.ts).
 */
const ReviewerRow = ({
  reviewer,
  viewerLogin,
  locked,
}: {
  reviewer: ReviewerStatusPayload;
  viewerLogin: string | null;
  /** True on a MERGED/CLOSED PR, or while the viewer is unknown — GitHub
   * 422s a reviewer-request mutation on a PR that's no longer open, and an
   * unknown viewer can't safely be told apart from the reviewer they'd be
   * acting on (see `ReviewerStrip`'s doc). Every action is withheld, not
   * just disabled-looking — same convention `requestable` already used for
   * the unknown-viewer half of this. */
  locked: boolean;
}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const requestPending = useInflight(pr ? reviewerKey(pr, reviewer.login) : null);
  const removePending = useInflight(pr ? reviewerAddKey(pr, reviewer.login) : null);
  // No actions at all while the viewer is UNKNOWN (null — a session built
  // offline never resolved `viewerLogin`): we can't tell whose row is whose,
  // and an enabled button on the viewer's own row is a broken affordance
  // (GitHub 422s a self-re-request). The rows stay informative read-only;
  // the buttons come back when a refresh resolves the viewer.
  const requestable =
    !locked &&
    viewerLogin !== null &&
    hasCompletedReview(reviewer) &&
    reviewer.login !== viewerLogin;
  const removable = !locked && isPendingRequest(reviewer);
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
          disabled={requestPending}
          aria-busy={requestPending || undefined}
          aria-label={`Re-request review from ${reviewer.login}`}
          onClick={() => void requestReviewerAgain(reviewer.login)}
        >
          {requestPending ? "requesting…" : "↻ re-request"}
        </button>
      )}
      {removable && (
        <button
          type="button"
          className="reviewer-remove-btn"
          disabled={removePending}
          aria-busy={removePending || undefined}
          aria-label={`Remove the review request for ${reviewer.login}`}
          title="Remove this pending review request"
          onClick={() => void removeReviewer(reviewer.login)}
        >
          {removePending ? "…" : "×"}
        </button>
      )}
    </li>
  );
};

/**
 * The popover's own "Add reviewer…" row: a typeahead over the repo's
 * mentionable users (see `PersonPicker.tsx`), excluding anyone already a
 * reviewer (requested or completed), the viewer themself (GitHub 422s a
 * self-request, same restriction the re-request button already honors), and
 * the PR's own author — GitHub rejects requesting a review from the author
 * server-side too, and without this exclusion a non-author viewer picking
 * the author from the list got nothing but a generic "Add reviewer failed"
 * toast, no clue why.
 */
const AddReviewerRow = ({
  reviewers,
  viewerLogin,
  authorLogin,
}: {
  reviewers: readonly ReviewerStatusPayload[];
  viewerLogin: string | null;
  authorLogin: string | null;
}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const [pickedLogin, setPickedLogin] = useState<string | null>(null);
  const pending = useInflight(pr && pickedLogin ? reviewerAddKey(pr, pickedLogin) : null);
  const exclude = useMemo(() => {
    const logins = reviewers.map((reviewer) => reviewer.login.toLowerCase());
    if (viewerLogin) logins.push(viewerLogin.toLowerCase());
    if (authorLogin) logins.push(authorLogin.toLowerCase());
    return new Set(logins);
  }, [reviewers, viewerLogin, authorLogin]);
  return (
    <li className="reviewer-add-row">
      <PersonPicker
        placeholder="Add reviewer…"
        exclude={exclude}
        pending={pending}
        onPick={(login) => {
          setPickedLogin(login);
          void addReviewer(login);
        }}
      />
    </li>
  );
};

/**
 * The header's reviewer status pill (checks-status layer): always exactly ONE
 * chip — `octocat`, `octocat + 3`, `4 reviewers`, or `Add reviewer` when
 * there are none yet (see `reviewerPillLabel`) — the pill renders even then,
 * unlike before reviewers/assignees became sanctioned mutations, since
 * adding the FIRST reviewer has to be reachable from somewhere. Everything
 * per-reviewer lives in its hover/focus popover: each login with their state
 * (and staleness), one action per row depending on that state (re-request
 * for a completed review, remove for a still-pending one — see
 * `ReviewerRow`'s doc), and an "Add reviewer…" typeahead row at the bottom.
 * Reviewer management is a sanctioned mutation this layer adds (see the
 * design doc's v2.6 addendum and `github.requestReview`'s doc for why purr
 * otherwise stays away from mutating the PR itself).
 *
 * The popover is the `ChecksIndicator` pattern — a non-portaled child of the
 * trigger via `useTooltip`, NOT the shared `<Tooltip>` primitive: a portaled
 * popup closes the instant the pointer leaves the trigger (see
 * `lib/useTooltip.ts`'s doc), which would make its buttons and typeahead
 * input unreachable. As a `useTooltip` consumer it also registers with the
 * shared dismiss stack (Escape peels it off topmost-first) and the
 * tooltip-nesting chain, same as every other popover.
 */
export const ReviewerStrip = ({
  reviewers,
  viewerLogin = null,
  authorLogin = null,
  locked = false,
}: {
  reviewers: ReviewerStatusPayload[];
  viewerLogin?: string | null;
  /** The PR author's login, excluded from the "Add reviewer…" typeahead —
   * see `AddReviewerRow`'s doc. */
  authorLogin?: string | null;
  /** MERGED/CLOSED PR, or an unknown viewer — see `ReviewerRow`'s doc.
   * Withholds every add/remove/re-request affordance; rows stay read-only. */
  locked?: boolean;
}): ReactNode => {
  // Instant open, same as ChecksIndicator: the pill is deliberately terse,
  // so its hover IS the point of the interaction rather than an aside.
  const { open, id, position, triggerRef, tooltipRef, triggerProps, close } = useTooltip({
    hoverDelayMs: 0,
  });
  const descendantAncestors = useTooltipNesting(open, close);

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
                <ReviewerRow
                  key={reviewer.login}
                  reviewer={reviewer}
                  viewerLogin={viewerLogin}
                  locked={locked}
                />
              ))}
              {!locked && (
                <AddReviewerRow
                  reviewers={reviewers}
                  viewerLogin={viewerLogin}
                  authorLogin={authorLogin}
                />
              )}
            </ul>
          </span>
        )}
      </span>
    </TooltipAncestorsContext.Provider>
  );
};
