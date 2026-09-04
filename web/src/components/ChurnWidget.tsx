import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefCallback,
} from "react";
import type { ChurnPayload } from "@purr/api-types";

/** How many generated files the tooltip lists before collapsing into "+N more". */
export const MAX_LISTED = 10;

/** Compact churn count for the always-visible summary (e.g. `3200` → `3.2k`). */
export const compact = (n: number): string => {
  if (n < 1000) return `${n}`;
  const value = n / 1000;
  return `${value % 1 === 0 ? value.toFixed(0) : value.toFixed(1)}k`;
};

/** Kept between a churn tooltip and the viewport edge when clamping it
 * horizontally, and how far above/below the trigger it's willing to sit
 * flush without margin (see `placeTooltip` below). */
const VIEWPORT_MARGIN = 8;

export interface ChurnTooltipPosition {
  top: number;
  left: number;
  /** True when there wasn't room below the trigger, so the tooltip sits
   * above it instead — callers add a class so the hover-bridging padding
   * (see `.churn-tooltip` in styles.css) swaps to the trigger-facing edge. */
  above: boolean;
}

/**
 * Fixed-position placement for a churn tooltip, anchored off its trigger's
 * own `getBoundingClientRect()` — the same convention as the mention
 * autocomplete popup and the user hovercard (`MentionAutocomplete.tsx`,
 * `Hovercard.tsx`). Unlike those two, a churn tooltip's content (and thus
 * height) varies a lot — a single-file note vs. a full breakdown with a
 * scrolling file list — so this also takes the tooltip's own measured size
 * and flips it above the trigger when there isn't room below, and clamps
 * left/right into the viewport with a margin. Escaping `position: fixed`
 * (rather than the old `position: absolute`, relative to the trigger) is
 * the point: an absolutely-positioned tooltip gets clipped by any scrolling
 * ancestor's `overflow: hidden` — exactly what the sidebar's
 * file-pane/commit-rail panes do to a tooltip near their edge.
 */
const placeTooltip = (
  triggerRect: DOMRect,
  tooltipSize: { width: number; height: number },
): ChurnTooltipPosition => {
  const viewportHeight = window.innerHeight;
  const viewportWidth = window.innerWidth;

  const fitsBelow = triggerRect.bottom + tooltipSize.height <= viewportHeight;
  const above = !fitsBelow;
  // Flush against the trigger's far edge either way (no gap) — the visual
  // gap is the tooltip's own padding (styles.css), which keeps it part of
  // the tooltip's hoverable box so the pointer's path from the trigger never
  // crosses a dead zone that would fire `mouseleave` before arriving.
  const top = above ? triggerRect.top - tooltipSize.height : triggerRect.bottom;

  const maxLeft = Math.max(viewportWidth - tooltipSize.width - VIEWPORT_MARGIN, VIEWPORT_MARGIN);
  const left = Math.min(Math.max(triggerRect.left, VIEWPORT_MARGIN), maxLeft);

  return { top, left, above };
};

/**
 * Shared open/dismiss behavior for every churn tooltip (header, file, folder,
 * commit): hover/focus opens it, and — per WCAG 1.4.13 (content on hover or
 * focus must be dismissible) — Escape closes it without moving the pointer
 * away. Each caller gets its own `id` (via `useId`), so many widgets can
 * render on screen at once (one per file row) without colliding on
 * `aria-describedby`/tooltip ids.
 *
 * Also computes the tooltip's `position` (see `placeTooltip`): callers wire
 * `triggerRef`/`tooltipRef` onto the trigger element and the rendered
 * tooltip respectively, and render the tooltip with `position: fixed` at the
 * returned coordinates. A fixed-position tooltip doesn't scroll along with
 * its row (unlike the old absolute one, which did), so it also closes on any
 * scroll outside itself — a capture-phase window listener, same pattern as
 * the mention autocomplete popup (`MentionAutocomplete.tsx`) — and on any
 * viewport resize, rather than trying to track the trigger's new position.
 * While open, a `ResizeObserver` on the tooltip node keeps `position` in
 * sync with the tooltip's own size, not just its trigger's — necessary
 * because the tooltip's content can change size without a re-open (e.g. a
 * session refresh landing mid-hover), which would otherwise leave a stale
 * placement (a flipped-above tooltip growing downward into its trigger).
 */
export const useChurnTooltip = (): {
  open: boolean;
  id: string;
  position: ChurnTooltipPosition | null;
  triggerRef: RefCallback<HTMLElement>;
  tooltipRef: RefCallback<HTMLElement>;
  triggerProps: {
    tabIndex: 0;
    "aria-describedby": string | undefined;
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    onFocus: () => void;
    onBlur: () => void;
  };
} => {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<ChurnTooltipPosition | null>(null);
  const triggerNode = useRef<HTMLElement | null>(null);
  const tooltipNode = useRef<HTMLElement | null>(null);
  const triggerRef = useCallback<RefCallback<HTMLElement>>((node) => {
    triggerNode.current = node;
  }, []);
  const tooltipRef = useCallback<RefCallback<HTMLElement>>((node) => {
    tooltipNode.current = node;
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    // Capture phase + stopPropagation: one Escape closes only the tooltip,
    // never also the drawer/panels behind it (the global keymap is a
    // bubble-phase document listener and would otherwise see it too).
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    // A fixed-position tooltip doesn't track its trigger's pane scrolling
    // out from under it — dismissing is simpler and just as correct as
    // repositioning (the trigger is still right where it was; hovering it
    // again reopens the tooltip in the right spot). Capture so a scroll on
    // any nested scrollable ancestor (the file pane, the commit rail) is
    // caught, not just window-level scrolling. Scrolling INSIDE the tooltip
    // itself (the generated-files list is its own `overflow-y: auto`) must
    // not count — that's the whole point of a scrollable list — so a scroll
    // whose target lives inside the tooltip node is ignored rather than
    // treated as "the trigger's pane moved".
    const onScroll = (event: Event): void => {
      if (
        tooltipNode.current &&
        event.target instanceof Node &&
        tooltipNode.current.contains(event.target)
      ) {
        return;
      }
      setOpen(false);
    };
    window.addEventListener("scroll", onScroll, true);
    return () => window.removeEventListener("scroll", onScroll, true);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    // A fixed-position tooltip is anchored to a snapshot of the trigger's
    // rect, taken while open — a viewport resize invalidates that snapshot
    // (the trigger itself may have moved or reflowed), so dismissing is
    // simpler and just as correct as re-measuring, same tradeoff as the
    // scroll-dismiss above.
    const onResize = (): void => setOpen(false);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open]);

  // Measures the trigger + the tooltip's own rendered size once both are
  // mounted, in a layout effect so the placement lands before the browser
  // paints (no visible jump from a wrong first guess to the right spot).
  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    const trigger = triggerNode.current;
    const tooltip = tooltipNode.current;
    if (!trigger || !tooltip) return;
    setPosition(placeTooltip(trigger.getBoundingClientRect(), tooltip.getBoundingClientRect()));
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    // The tooltip's own content can change size while it's open — a
    // just-landed session refresh can add/remove generated-file rows mid
    // hover — which the one-shot measurement above (keyed only on `open`)
    // never sees, leaving `top`/`left` stale: for a tooltip flipped above
    // its trigger, a stale `top` means it grows DOWNWARD into the trigger
    // instead of staying anchored to its bottom edge. A ResizeObserver on
    // the tooltip node re-measures on every size change, not just on open.
    // jsdom has no ResizeObserver (guarded below; tests stub it directly).
    if (typeof ResizeObserver === "undefined") return undefined;
    const tooltip = tooltipNode.current;
    if (!tooltip) return undefined;
    const observer = new ResizeObserver(() => {
      const trigger = triggerNode.current;
      const node = tooltipNode.current;
      if (!trigger || !node) return;
      setPosition(placeTooltip(trigger.getBoundingClientRect(), node.getBoundingClientRect()));
    });
    observer.observe(tooltip);
    return () => observer.disconnect();
  }, [open]);

  return {
    open,
    id,
    position,
    triggerRef,
    tooltipRef,
    triggerProps: {
      tabIndex: 0,
      "aria-describedby": open ? id : undefined,
      onMouseEnter: () => setOpen(true),
      onMouseLeave: () => setOpen(false),
      onFocus: () => setOpen(true),
      onBlur: () => setOpen(false),
    },
  };
};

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
  const { open, id, position, triggerRef, tooltipRef, triggerProps } = useChurnTooltip();
  return (
    <span ref={triggerRef} className={`churn-widget ${className ?? ""}`.trim()} {...triggerProps}>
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
  );
};
