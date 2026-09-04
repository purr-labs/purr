import type { ReactNode, RefCallback } from "react";
import type { ChurnPayload } from "@purr/api-types";

import { placeTooltip, useTooltip, type TooltipPosition } from "../lib/useTooltip.ts";
import {
  TOOLTIP_TRIGGER_ATTR,
  TooltipAncestorsContext,
  useTooltipNesting,
} from "../lib/tooltipNesting.ts";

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
      <div className="churn-tooltip-row">
        <span>Hand-written</span>
        <span>
          <span className="plus">+{handwritten.additions}</span>{" "}
          <span className="minus">−{handwritten.deletions}</span>
        </span>
      </div>
      {hasGenerated && (
        <div className="churn-tooltip-row">
          <span>Generated</span>
          <span>
            <span className="plus">+{generated.additions}</span>{" "}
            <span className="minus">−{generated.deletions}</span>
          </span>
        </div>
      )}
      {showSuffixes && (
        <>
          <div className="churn-tooltip-heading">By file type</div>
          <ul className="churn-tooltip-suffixes">
            {suffixes.map((suffix) => (
              <li key={suffix.ext}>
                <span className="churn-tooltip-path">
                  {suffix.ext} · {suffix.files} file{suffix.files === 1 ? "" : "s"}
                </span>
                <span>
                  <span className="plus">+{suffix.additions}</span>{" "}
                  <span className="minus">−{suffix.deletions}</span>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {hasGenerated && (
        <>
          <div className="churn-tooltip-heading">Generated files</div>
          <ul className="churn-tooltip-files">
            {shown.map((file) => (
              <li key={file.path}>
                <span className="churn-tooltip-path">{file.path}</span>
                <span>
                  <span className="plus">+{file.additions}</span>{" "}
                  <span className="minus">−{file.deletions}</span>
                </span>
              </li>
            ))}
          </ul>
          {extra > 0 && <div className="churn-tooltip-more">+{extra} more</div>}
        </>
      )}
    </>
  );
};

/**
 * The tooltip's own `<span>` attributes shared by every call site (header,
 * file, folder, commit): fixed positioning at the computed `position` (or
 * hidden-but-measurable while it's still `null`, i.e. the first render after
 * opening, before the layout effect above has measured this element and set
 * it — avoids a one-frame flash at the wrong spot rather than not rendering
 * at all, which is what lets that effect measure it in the first place), and
 * the `-above` class that flips the hover-bridging padding onto the
 * trigger-facing edge (styles.css) when there wasn't room below.
 */
export const churnTooltipProps = (
  id: string,
  position: ChurnTooltipPosition | null,
  tooltipRef: RefCallback<HTMLElement>,
): {
  id: string;
  ref: RefCallback<HTMLElement>;
  role: "tooltip";
  className: string;
  style: { position: "fixed"; top: number; left: number; visibility: "visible" | "hidden" };
} => ({
  id,
  ref: tooltipRef,
  role: "tooltip",
  className: `churn-tooltip${position?.above ? " churn-tooltip-above" : ""}`,
  style: {
    position: "fixed",
    top: position?.top ?? 0,
    left: position?.left ?? 0,
    visibility: position ? "visible" : "hidden",
  },
});

export interface ChurnWidgetProps {
  additions: number;
  deletions: number;
  /**
   * The hand-written-vs-generated split for whatever this widget scopes to
   * (a folder's subtree, a single commit) — when given, the tooltip shows
   * the full breakdown, same as the header's. Omit for a single file's
   * widget, where the visible +/- already IS the file's whole churn — the
   * tooltip only needs to add whether the file itself is generated.
   */
  breakdown?: ChurnPayload;
  /** Whether the file/folder this widget describes is itself generated —
   * only meaningful (and only rendered) when `breakdown` is omitted. */
  generated?: boolean;
  className?: string;
}

/**
 * The compact `+a −d` churn widget for a file row, a folder row (tree mode),
 * or a commit row — feature 19's per-file/per-folder/per-commit companion to
 * the header's `ChurnIndicator`. Shares its hover/focus/Escape-dismiss
 * tooltip behavior and breakdown rendering with the header via
 * `useChurnTooltip`/`ChurnBreakdownContent` rather than duplicating either.
 */
export const ChurnWidget = ({
  additions,
  deletions,
  breakdown,
  generated,
  className,
}: ChurnWidgetProps): ReactNode => {
  const { open, id, position, triggerRef, tooltipRef, triggerProps, close } = useChurnTooltip();
  // Topmost-trigger-wins: a churn widget nested inside another tooltip's own
  // trigger (a file row's path tooltip, wrapping its per-file `ChurnWidget`)
  // closes that ancestor the moment ITS OWN breakdown opens — see
  // `lib/tooltipNesting.ts`. The `TOOLTIP_TRIGGER_ATTR` marker lets an
  // ancestor `Tooltip` (`components/Tooltip.tsx`) recognize a bubbled
  // mouse/focus event actually belongs to this nested trigger and ignore it.
  const descendantAncestors = useTooltipNesting(open, close);
  return (
    <TooltipAncestorsContext.Provider value={descendantAncestors}>
      <span
        ref={triggerRef}
        className={`churn-widget ${className ?? ""}`.trim()}
        {...{ [TOOLTIP_TRIGGER_ATTR]: "" }}
        {...triggerProps}
      >
        <span className="plus">+{additions}</span> <span className="minus">−{deletions}</span>
        {open && (
          <span {...churnTooltipProps(id, position, tooltipRef)}>
            {breakdown ? (
              <ChurnBreakdownContent breakdown={breakdown} />
            ) : (
              <>
                <div className="churn-tooltip-row">
                  <span>Additions</span>
                  <span className="plus">+{additions}</span>
                </div>
                <div className="churn-tooltip-row">
                  <span>Deletions</span>
                  <span className="minus">−{deletions}</span>
                </div>
                {generated && <div className="churn-tooltip-note">Generated file</div>}
              </>
            )}
          </span>
        )}
      </span>
    </TooltipAncestorsContext.Provider>
  );
};
