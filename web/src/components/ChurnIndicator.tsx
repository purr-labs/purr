import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import { css } from "styled-system/css";
import type { ChurnPayload } from "@purr/api-types";

import {
  ChurnBreakdownContent,
  churnTooltipProps,
  compact,
  useChurnTooltip,
} from "./ChurnWidget.tsx";
import {
  TOOLTIP_TRIGGER_ATTR,
  TooltipAncestorsContext,
  useTooltipNesting,
} from "../lib/tooltipNesting.ts";

const churnIndicatorClass = css({
  position: "relative",
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
  cursor: "default",
});

const churnPlusClass = css({
  color: "green",
});

const churnMinusClass = css({
  color: "red",
});

const churnGenClass = css({
  color: "text.muted",
});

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
  const { open, id, position, triggerRef, tooltipRef, triggerProps, close } = useChurnTooltip();
  // Topmost-trigger-wins, same as `ChurnWidget` — see `lib/tooltipNesting.ts`.
  const descendantAncestors = useTooltipNesting(open, close);
  const { handwritten, generated } = churn;
  const hasGenerated = generated.totalFiles > 0;
  // The combined churn note mixes +/- under one number, so it drops the sign
  // entirely rather than misleadingly prefixing a mixed quantity with "+".
  const genTotal = generated.additions + generated.deletions;

  return (
    <TooltipAncestorsContext.Provider value={descendantAncestors}>
      <span
        ref={triggerRef}
        data-churn-indicator=""
        className={churnIndicatorClass}
        {...{ [TOOLTIP_TRIGGER_ATTR]: "" }}
        {...triggerProps}
        // The gap to the trigger is bridged with padding (not margin) on the
        // tooltip below, so the pointer's path from the trigger text down into
        // the tooltip never crosses a dead strip that would otherwise fire
        // `mouseleave` before the pointer arrives.
      >
        <span data-churn-plus="" className={churnPlusClass}>
          +{handwritten.additions}
        </span>{" "}
        <span data-churn-minus="" className={churnMinusClass}>
          −{handwritten.deletions}
        </span>
        {hasGenerated && <span className={churnGenClass}> ({compact(genTotal)} gen)</span>}
        {open &&
          createPortal(
            <span {...churnTooltipProps(id, position, tooltipRef)}>
              <ChurnBreakdownContent breakdown={churn} />
            </span>,
            document.body,
          )}
      </span>
    </TooltipAncestorsContext.Provider>
  );
};
