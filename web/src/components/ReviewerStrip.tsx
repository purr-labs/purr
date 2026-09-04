import { useState, type ReactNode } from "react";
import type { ReviewerState, ReviewerStatusPayload } from "@purr/api-types";

import { requestReviewerAgain } from "../actions.ts";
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
  const [pending, setPending] = useState(false);
  const showRequestButton = hasCompletedReview(reviewer);

  const onRequest = async (): Promise<void> => {
    if (pending) return;
    setPending(true);
    try {
      await requestReviewerAgain(reviewer.login);
    } finally {
      setPending(false);
    }
  };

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
          aria-label={`Re-request review from ${reviewer.login}`}
          onClick={() => void onRequest()}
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
