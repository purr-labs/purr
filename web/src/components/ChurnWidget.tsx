import type { CSSProperties, ReactNode, RefCallback } from "react";
import { css, cva, cx } from "styled-system/css";
import type { ChurnPayload } from "@purr/api-types";

import { placeTooltip, useTooltip, type TooltipPosition } from "../lib/useTooltip.ts";
import {
  TOOLTIP_TRIGGER_ATTR,
  TooltipAncestorsContext,
  useTooltipNesting,
} from "../lib/tooltipNesting.ts";
import { positionStyle } from "../ui/surface.ts";

export const churnTooltipRecipe = cva({
  base: {
    zIndex: "tooltip",
    display: "flex",
    flexDirection: "column",
    gap: "2",
    paddingTop: "3",
    paddingInline: "4.5",
    paddingBottom: "4",
    minWidth: "[220px]",
    maxWidth: "[360px]",
    whiteSpace: "normal",
    background: "bg.raised",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "hairline",
    borderRadius: "md",
    boxShadow: "pop",
  },
  variants: {
    above: {
      true: {
        paddingTop: "0",
        paddingBottom: "5.5",
      },
      false: {},
    },
  },
  defaultVariants: {
    above: false,
  },
});

const churnWidgetClass = css({
  position: "relative",
  flex: "none",
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
  cursor: "default",
  whiteSpace: "nowrap",
  "@container (max-width: 160px)": {
    display: "none",
  },
});

const churnPlusClass = css({
  color: "green",
});

const churnMinusClass = css({
  color: "red",
});

const tooltipPlusClass = css({
  color: "green",
});

const tooltipMinusClass = css({
  color: "red",
});

const tooltipRowClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "5",
});

const tooltipSectionClass = css({
  paddingBlockStart: "2",
  display: "flex",
  flexDirection: "column",
  gap: "4",
});

const tooltipHeadingClass = css({
  paddingBlockStart: "2",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "border.muted",
  color: "text.muted",
  fontSize: "small",
  fontWeight: "medium",
});

const tooltipListClass = css({
  listStyle: "none",
  padding: "0",
  display: "flex",
  flexDirection: "column",
  gap: "1",
  maxHeight: "[220px]",
  overflowY: "auto",
  "& li": {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "5",
  },
});

const tooltipPathClass = css({
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "text",
});

const tooltipMoreClass = css({
  color: "text.muted",
  paddingBlockStart: "1",
});

/** How many generated files the tooltip lists before collapsing into "+N more". */
export const MAX_LISTED = 10;

/** Compact churn count for the always-visible summary (e.g. `3200` → `3.2k`). */
export const compact = (n: number): string => {
  if (n < 1000) return `${n}`;
  const value = n / 1000;
  return `${value % 1 === 0 ? value.toFixed(0) : value.toFixed(1)}k`;
};

/** @deprecated alias for `TooltipPosition` — the placement math this used to
 * own directly now lives in `lib/useTooltip.ts`, shared with the generic
 * `Tooltip` primitive (`components/Tooltip.tsx`). Kept so existing imports
 * elsewhere don't need to change name. */
export type ChurnTooltipPosition = TooltipPosition;

export { placeTooltip };

/**
 * The churn widgets' own tooltip open/dismiss/position behavior (header,
 * file, folder, commit) — a thin wrapper over the shared `useTooltip`
 * (`lib/useTooltip.ts`) with `hoverDelayMs: 0`: unlike the generic `Tooltip`
 * primitive's browser-title-like hover-intent delay, a churn widget's hover
 * IS the point of the interaction (the always-visible +/- is deliberately
 * terse), so it opens instantly rather than asking the user to linger first.
 * Per WCAG 1.4.13 (content on hover or focus must be dismissible), Escape
 * still closes it without moving the pointer away — see `useTooltip` for the
 * full mechanics (positioning, scroll/resize dismissal, ResizeObserver
 * re-measurement), shared verbatim rather than duplicated here.
 */
export const useChurnTooltip = (): ReturnType<typeof useTooltip> => useTooltip({ hoverDelayMs: 0 });

/**
 * The breakdown content's three sections, shared by every churn widget's
 * rich hover (header, file, folder, commit):
 *
 * 1. Hand-written vs generated totals (a row each; the generated row only
 *    when there's any generated churn).
 * 2. "By file type" — one row per suffix (`ext · N files · +a −d`), shown
 *    only with 2+ distinct suffixes; a single-suffix breakdown would just
 *    repeat the totals above, so it's noise rather than signal.
 * 3. The generated-files list, up to `MAX_LISTED` of them, "+N more" beyond
 *    that (using the server's uncapped `totalFiles`, not `files.length`,
 *    which the server itself already caps at 50).
 */
export const ChurnBreakdownContent = ({ breakdown }: { breakdown: ChurnPayload }): ReactNode => {
  const { handwritten, generated, suffixes } = breakdown;
  const hasGenerated = generated.totalFiles > 0;
  const showSuffixes = suffixes.length >= 2;
  const shown = generated.files.slice(0, MAX_LISTED);
  const extra = generated.totalFiles - shown.length;
  return (
    <>
      <div data-churn-row="" className={tooltipRowClass}>
        <span>Hand-written</span>
        <span>
          <span data-churn-plus="" className={tooltipPlusClass}>
            +{handwritten.additions}
          </span>{" "}
          <span data-churn-minus="" className={tooltipMinusClass}>
            −{handwritten.deletions}
          </span>
        </span>
      </div>
      {hasGenerated && (
        <div data-churn-row="" className={tooltipRowClass}>
          <span>Generated</span>
          <span>
            <span data-churn-plus="" className={tooltipPlusClass}>
              +{generated.additions}
            </span>{" "}
            <span data-churn-minus="" className={tooltipMinusClass}>
              −{generated.deletions}
            </span>
          </span>
        </div>
      )}
      {showSuffixes && (
        <div className={tooltipSectionClass}>
          <div className={tooltipHeadingClass}>By file type</div>
          <ul data-churn-suffixes="" className={tooltipListClass}>
            {suffixes.map((suffix) => (
              <li key={suffix.ext}>
                <span className={tooltipPathClass}>
                  {suffix.ext} · {suffix.files} file{suffix.files === 1 ? "" : "s"}
                </span>
                <span>
                  <span data-churn-plus="" className={tooltipPlusClass}>
                    +{suffix.additions}
                  </span>{" "}
                  <span data-churn-minus="" className={tooltipMinusClass}>
                    −{suffix.deletions}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {hasGenerated && (
        <div className={tooltipSectionClass}>
          <div className={tooltipHeadingClass}>Generated files</div>
          <ul data-churn-files="" className={tooltipListClass}>
            {shown.map((file) => (
              <li key={file.path}>
                <span className={tooltipPathClass}>{file.path}</span>
                <span>
                  <span data-churn-plus="" className={tooltipPlusClass}>
                    +{file.additions}
                  </span>{" "}
                  <span data-churn-minus="" className={tooltipMinusClass}>
                    −{file.deletions}
                  </span>
                </span>
              </li>
            ))}
          </ul>
          {extra > 0 && <div className={tooltipMoreClass}>+{extra} more</div>}
        </div>
      )}
    </>
  );
};

export const churnTooltipProps = (
  id: string,
  position: ChurnTooltipPosition | null,
  tooltipRef: RefCallback<HTMLElement>,
): {
  id: string;
  ref: RefCallback<HTMLElement>;
  role: "tooltip";
  className: string;
  "data-surface": "tooltip";
  "data-churn-tooltip": "";
  "data-above"?: "";
  style: CSSProperties;
} => ({
  id,
  ref: tooltipRef,
  role: "tooltip",
  className: churnTooltipRecipe({ above: Boolean(position?.above) }),
  "data-surface": "tooltip",
  "data-churn-tooltip": "",
  "data-above": position?.above ? "" : undefined,
  style: positionStyle(position),
});

export interface ChurnWidgetProps {
  additions: number;
  deletions: number;
  /**
   * The hand-written-vs-generated split for whatever this widget scopes to
   * (a folder's subtree, a single commit, the whole PR/range) — when given,
   * hovering/focusing opens the full breakdown tooltip, same as the
   * header's. Omit for a single FILE's widget: its visible `+a −d` already
   * IS the file's whole churn, so a tooltip would only repeat those same two
   * numbers — this renders no tooltip at all (see `generated` below for how
   * that information survives instead). `breakdown`'s presence is exactly
   * the file/non-file switch every call site already falls into naturally:
   * `FilePane.tsx`'s file rows and `FolderDiff.tsx`'s per-file section
   * headers never have one; `FilePane.tsx`'s folder rows, `CommitRail.tsx`,
   * and `ContentHead.tsx`'s PR-level widget always do.
   */
  breakdown?: ChurnPayload;
  /** Whether the file this widget describes is itself generated — only
   * meaningful when `breakdown` is omitted (a folder/commit/PR is never
   * itself "generated", only its constituent files are). With no tooltip to
   * carry it, this folds into the widget's own `aria-label` instead. */
  generated?: boolean;
  className?: string;
}

/**
 * The compact `+a −d` churn widget for a file row, a folder row (tree mode),
 * or a commit row — feature 19's per-file/per-folder/per-commit companion to
 * the header's `ChurnIndicator`. Shares its hover/focus/Escape-dismiss
 * tooltip behavior and breakdown rendering with the header via
 * `useChurnTooltip`/`ChurnBreakdownContent` rather than duplicating either.
 *
 * A FILE's widget (no `breakdown`, see the prop doc) skips the tooltip
 * machinery entirely and returns early below: the always-visible `+a −d` is
 * already the file's whole churn, so a hover tooltip that only says
 * "Additions: a / Deletions: d" back is pure noise — screen-reader users
 * still get the equivalent via `aria-label` on the widget itself.
 */
export const ChurnWidget = ({
  additions,
  deletions,
  breakdown,
  generated,
  className,
}: ChurnWidgetProps): ReactNode => {
  // Hooks run unconditionally (before the no-breakdown early return below)
  // so their call order never depends on this render's props.
  const { open, id, position, triggerRef, tooltipRef, triggerProps, close } = useChurnTooltip();
  // Topmost-trigger-wins: a churn widget nested inside another tooltip's own
  // trigger (a file row's path tooltip, wrapping its per-file `ChurnWidget`)
  // closes that ancestor the moment ITS OWN breakdown opens — see
  // `lib/tooltipNesting.ts`. The `TOOLTIP_TRIGGER_ATTR` marker lets an
  // ancestor `Tooltip` (`components/Tooltip.tsx`) recognize a bubbled
  // mouse/focus event actually belongs to this nested trigger and ignore it.
  const descendantAncestors = useTooltipNesting(open, close);

  if (!breakdown) {
    const label = `${additions} addition${additions === 1 ? "" : "s"}, ${deletions} deletion${deletions === 1 ? "" : "s"}${generated ? ", generated file" : ""}`;
    return (
      <span data-churn-widget="" className={cx(churnWidgetClass, className)} aria-label={label}>
        <span data-churn-plus="" className={churnPlusClass}>
          +{additions}
        </span>{" "}
        <span data-churn-minus="" className={churnMinusClass}>
          −{deletions}
        </span>
      </span>
    );
  }

  return (
    <TooltipAncestorsContext.Provider value={descendantAncestors}>
      <span
        ref={triggerRef}
        data-churn-widget=""
        className={cx(churnWidgetClass, className)}
        {...{ [TOOLTIP_TRIGGER_ATTR]: "" }}
        {...triggerProps}
      >
        <span data-churn-plus="" className={churnPlusClass}>
          +{additions}
        </span>{" "}
        <span data-churn-minus="" className={churnMinusClass}>
          −{deletions}
        </span>
        {open && (
          <span {...churnTooltipProps(id, position, tooltipRef)}>
            <ChurnBreakdownContent breakdown={breakdown} />
          </span>
        )}
      </span>
    </TooltipAncestorsContext.Provider>
  );
};
