import type { ReactNode } from "react";
import { EqualApproximately } from "lucide-react";
import { css, cx } from "styled-system/css";

export const NOTHING_TO_REVIEW_TOOLTIP = "Only whitespace changed. Show whitespace to review it.";

const nothingToReviewClass = css({
  width: "auto",
  height: "auto",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  color: "text.muted",
  fontWeight: "semibold",
  lineHeight: "[16px]",
});

const iconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
});

export const NothingToReview = ({ className }: { className?: string }): ReactNode => (
  <span
    role="img"
    data-nothing-to-review=""
    className={cx(nothingToReviewClass, className)}
    title={NOTHING_TO_REVIEW_TOOLTIP}
    aria-label={NOTHING_TO_REVIEW_TOOLTIP}
    onClick={(event) => event.stopPropagation()}
  >
    <EqualApproximately size={12} className={iconClass} aria-hidden="true" />
  </span>
);
