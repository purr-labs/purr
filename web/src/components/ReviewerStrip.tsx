import { type ReactNode } from "react";
import type { ReviewerState, ReviewerStatusPayload } from "@purr/api-types";

import { requestReviewerAgain } from "../actions.ts";
import { reviewerKey, useInflight } from "../lib/inflight.ts";
import { useUi } from "../store.ts";
import { Tooltip } from "./Tooltip.tsx";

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

const ReviewerChip = ({ reviewer }: { reviewer: ReviewerStatusPayload }): ReactNode => {
  // Read from the shared registry rather than a local `useState`: this chip
  // unmounts on a tab switch or a header re-key, and component state went with
  // it — the remounted chip looked enabled while the request was still in
  // flight, and clicking it did nothing at all (the action's own guard dropped
  // it silently: no request, no toast). The registry outlives the component, so
  // the disabled chip and "a duplicate is impossible" are one fact again.
  const pr = useUi((state) => state.pr);
  const pending = useInflight(pr ? reviewerKey(pr, reviewer.login) : null);
  const showRequestButton = hasCompletedReview(reviewer);

  return (
    <span
      className={`reviewer-chip reviewer-chip-${reviewer.state.toLowerCase()}${
        reviewer.stale ? " reviewer-chip-stale" : ""
      }`}
    >
      <Tooltip
        content={`@${reviewer.login} — ${STATE_LABEL[reviewer.state]}${
          reviewer.stale ? " (stale — head has moved since)" : ""
        }`}
      >
        <span className="reviewer-chip-badge" tabIndex={0}>
          <span aria-hidden="true">{STATE_GLYPH[reviewer.state]}</span> {reviewer.login}
        </span>
      </Tooltip>
      {showRequestButton && (
        <button
          type="button"
          className="reviewer-request-btn"
          disabled={pending}
          aria-busy={pending || undefined}
          aria-label={`Re-request review from ${reviewer.login}`}
          onClick={() => void requestReviewerAgain(reviewer.login)}
        >
          {pending ? "…" : "↻"}
        </button>
      )}
    </span>
  );
};

/**
 * The header's reviewer status strip (checks-status layer): one compact
 * chip per requested-or-reviewed login, beside the draft/reviewDecision
 * chips. A stale chip (`reviewer.stale`) — a completed review submitted at a
 * commit that is no longer the PR's head — gets a visual marker (CSS) and,
 * like any completed reviewer, a re-request button. purr stays review-only
 * everywhere else; re-requesting a review is the one sanctioned mutation
 * this layer adds (see `github.requestReview`'s doc for why).
 */
export const ReviewerStrip = ({ reviewers }: { reviewers: ReviewerStatusPayload[] }): ReactNode => {
  if (reviewers.length === 0) return null;
  return (
    <span className="reviewer-strip">
      {reviewers.map((reviewer) => (
        <ReviewerChip key={reviewer.login} reviewer={reviewer} />
      ))}
    </span>
  );
};
