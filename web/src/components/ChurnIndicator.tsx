import type { ReactNode } from "react";
import type { ChurnPayload } from "@purr/api-types";

import {
  ChurnBreakdownContent,
  churnTooltipProps,
  compact,
  useChurnTooltip,
} from "./ChurnWidget.tsx";

/**
 * The header's +/- churn indicator. The always-visible number is the
 * hand-written split (today's look, with generated churn noted compactly
 * when present); the full breakdown — hand-written vs generated totals, one
 * line per generated file — lives in a hover/focus-triggered tooltip so it
 * never crowds the header (feature 11 of the purr v2 design). The tooltip's
 * open/dismiss behavior and breakdown content are shared with the per-file,
 * per-folder, and per-commit churn widgets via `ChurnWidget.tsx` (feature 19)
 * rather than duplicated here.
 */
export const ChurnIndicator = ({ churn }: { churn: ChurnPayload }): ReactNode => {
  const { open, id, position, triggerRef, tooltipRef, triggerProps } = useChurnTooltip();
  const { handwritten, generated } = churn;
  const hasGenerated = generated.totalFiles > 0;
  // The combined churn note mixes +/- under one number, so it drops the sign
  // entirely rather than misleadingly prefixing a mixed quantity with "+".
  const genTotal = generated.additions + generated.deletions;

  return (
    <span
      ref={triggerRef}
      className="churn"
      {...triggerProps}
      // The gap to the trigger is bridged with padding (not margin) on the
      // tooltip below, so the pointer's path from the trigger text down into
      // the tooltip never crosses a dead strip that would otherwise fire
      // `mouseleave` before the pointer arrives.
    >
      <span className="plus">+{handwritten.additions}</span>{" "}
      <span className="minus">−{handwritten.deletions}</span>
      {hasGenerated && <span className="churn-gen"> ({compact(genTotal)} gen)</span>}
      {open && (
        <span {...churnTooltipProps(id, position, tooltipRef)}>
          <ChurnBreakdownContent breakdown={churn} />
        </span>
      )}
    </span>
  );
};
