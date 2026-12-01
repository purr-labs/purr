import { createContext, useContext, useLayoutEffect, useMemo } from "react";

type CloseFn = () => void;

/** Every open tooltip-like popover ancestor's own `close`, provided fresh by
 * each one (via `useTooltipNesting` below) for its own subtree — consumed
 * by whichever popover renders next, however deep, whether or not anything
 * else sits between them in the DOM. */
export const TooltipAncestorsContext = createContext<readonly CloseFn[]>([]);

/** Marks every tooltip-like trigger's own DOM node — the `Tooltip` primitive
 * AND the churn widgets — so a trigger's own mouse/focus handler can tell,
 * via `closest()`, that a bubbled event's REAL target belongs to a more
 * deeply nested trigger rather than to itself, and ignore it outright. */
export const TOOLTIP_TRIGGER_ATTR = "data-tooltip-trigger";

/**
 * The nearest ancestor `useTooltip()`'s own `registerPortal` (see
 * `lib/useTooltip.ts`'s doc) — `null` where nothing has provided one.
 * Consumed by a descendant that portals ITS OWN content elsewhere in the
 * DOM (today, only `PersonPicker`'s candidate list, escaping the reviewer/
 * assignee popover's `overflow: auto` row list) so that portaled subtree
 * still counts as part of the ANCESTOR popover's widget for dismissal
 * purposes — a click inside it must not read as "outside the tooltip"
 * (adversarial review, C1/C2: it did, closing the popover before the click
 * it was reacting to ever ran).
 *
 * A plain context rather than a prop drilled through every intermediate
 * component (`ReviewStatusPill` → `AddReviewerRow` → `PersonPicker`,
 * `AssigneeStrip` → `AddAssigneeRow` → `PersonPicker`): the intermediate
 * row components have no reason to know this plumbing exists at all.
 */
export const TooltipPortalContext = createContext<((node: HTMLElement) => () => void) | null>(null);

/**
 * Wires a tooltip-like popover (the `Tooltip` primitive in
 * `components/Tooltip.tsx`, and the churn widgets' own breakdown via
 * `ChurnWidget.tsx`/`ChurnIndicator.tsx`) into a shared "topmost trigger
 * wins" chain: opening ANY of them closes every ancestor of the SAME kind
 * currently open above it. Without this, a file row's path tooltip and its
 * churn widget's breakdown tooltip — one nested inside the other — could
 * both end up open at once: hovering from the row's own text onto the
 * nested churn widget is a genuine boundary-crossing for the widget (its
 * own `mouseenter` fires), but NOT a boundary-crossing for the row (the
 * pointer never left the row's bounds, so the row's `mouseleave` never
 * fires) — the row's tooltip would just sit there, stacked underneath.
 *
 * Two things happen, from a nested trigger's own hook call:
 * 1. A LAYOUT effect (not a plain effect) closes every registered ancestor
 *    the moment THIS popover opens — before paint, so there's no one-frame
 *    flash of both being open at once. React runs effects child-first
 *    within a commit, so the nested popover's own closing-effect always
 *    runs before its ancestor's next paint, even when both flip `open` in
 *    the very same render (e.g. a bubbled focus event, see `Tooltip`).
 * 2. The list this component must provide (via `TooltipAncestorsContext`,
 *    re-exported above) for its OWN descendants — this popover's own
 *    `close` appended to whatever ancestors were already passed down to it.
 *
 * Callers MUST render `<TooltipAncestorsContext.Provider value={ancestors}>`
 * around their own trigger + popover, where `ancestors` is this hook's
 * return value.
 */
export const useTooltipNesting = (open: boolean, close: CloseFn): readonly CloseFn[] => {
  const ancestors = useContext(TooltipAncestorsContext);

  useLayoutEffect(() => {
    if (!open) return;
    for (const closeAncestor of ancestors) closeAncestor();
  }, [open, ancestors]);

  return useMemo(() => (open ? [...ancestors, close] : ancestors), [open, ancestors, close]);
};
