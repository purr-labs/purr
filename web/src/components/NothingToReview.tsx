import type { ReactNode } from "react";

export const NOTHING_TO_REVIEW_TOOLTIP = "Only whitespace changed. Show whitespace to review it.";

export const NothingToReview = ({ className = "" }: { className?: string }): ReactNode => (
  <span
    role="img"
    className={`sb-nothing-to-review ${className}`.trim()}
    title={NOTHING_TO_REVIEW_TOOLTIP}
    aria-label={NOTHING_TO_REVIEW_TOOLTIP}
    onClick={(event) => event.stopPropagation()}
  >
    <span aria-hidden="true">≈</span>
  </span>
);
