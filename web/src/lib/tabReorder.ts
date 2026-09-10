/**
 * The PR tab strip's drag-to-reorder geometry, kept out of `PrTabs.tsx` so it
 * can be reasoned about (and tested) without a DOM: given where the pointer
 * is and where the tabs WERE when the drag began, which index would a drop
 * land the dragged tab at.
 *
 * The rects are a SNAPSHOT taken at `pointerdown`, never re-measured
 * mid-drag: the dragged tab is `translateX`-ed to follow the pointer
 * (`.pr-tab.dragging`), so its live `getBoundingClientRect()` moves with the
 * gesture and re-measuring would make the drop target chase itself.
 */

/**
 * How far the pointer must travel before a press becomes a DRAG rather than a
 * click. Small enough that a deliberate drag feels immediate, large enough
 * that the 1–2px of travel a normal click carries still activates the tab
 * (`PrTabs.tsx` only suppresses the synthesised click once this is exceeded).
 */
export const DRAG_THRESHOLD_PX = 4;

export interface HorizontalExtent {
  left: number;
  right: number;
}

export interface VerticalExtent {
  top: number;
  bottom: number;
}

/** The extent of one tab or row — along the X or Y axis. */
export type TabExtent = HorizontalExtent | VerticalExtent;

export const isVerticalExtent = (extent: TabExtent): extent is VerticalExtent =>
  "top" in extent && "bottom" in extent;

export const isHorizontalExtent = (extent: TabExtent): extent is HorizontalExtent =>
  "left" in extent && "right" in extent;

/**
 * The index a drop at `coord` targets, in `moveTab`'s splice terms: the tab
 * or row the pointer is currently OVER, clamped to the list at either end.
 *
 * Supports both horizontal strips (X axis, default) and vertical lists (Y axis).
 *
 * `-1` when there are no tabs at all — a caller with no tabs has nothing to
 * drag, and returning 0 there would name an index that does not exist.
 */
export const dropIndexAt = (
  coord: number,
  extents: readonly TabExtent[],
  axis: "x" | "y" = "x",
): number => {
  if (extents.length === 0) return -1;
  const first = extents[0];
  const isY = axis === "y" || (first !== undefined && isVerticalExtent(first));
  for (const [index, extent] of extents.entries()) {
    const edge =
      isY && isVerticalExtent(extent)
        ? extent.bottom
        : isHorizontalExtent(extent)
          ? extent.right
          : 0;
    if (coord <= edge) return index;
  }
  return extents.length - 1;
};

/**
 * How close to the strip's or popover's own edge the pointer has to get before
 * a drag starts scrolling the container under it.
 */
export const AUTOSCROLL_EDGE_PX = 36;

/** How far one autoscroll tick moves the strip, and how often ticks land.
 * ~12px every 16ms is roughly 750px/s: fast enough to cross an overflowing
 * strip in about a second, slow enough to stop on the tab you meant. */
export const AUTOSCROLL_STEP_PX = 12;
export const AUTOSCROLL_INTERVAL_MS = 16;

/**
 * Which way a drag at `coord` should scroll a container occupying `container`:
 * `-1` (left/up), `1` (right/down), or `0` for the whole middle of it.
 */
export const autoscrollDirection = (
  coord: number,
  container: TabExtent,
  axis: "x" | "y" = "x",
): -1 | 0 | 1 => {
  const isY = axis === "y" || isVerticalExtent(container);
  if (isY && isVerticalExtent(container)) {
    if (coord < container.top + AUTOSCROLL_EDGE_PX) return -1;
    if (coord > container.bottom - AUTOSCROLL_EDGE_PX) return 1;
    return 0;
  }
  if (isHorizontalExtent(container)) {
    if (coord < container.left + AUTOSCROLL_EDGE_PX) return -1;
    if (coord > container.right - AUTOSCROLL_EDGE_PX) return 1;
  }
  return 0;
};

/**
 * The snapshot shifted to account for the container having scrolled by `delta`
 * CSS px since it was taken.
 */
export const shiftExtents = (
  extents: readonly TabExtent[],
  delta: number,
  axis: "x" | "y" = "x",
): readonly TabExtent[] => {
  if (delta === 0) return extents;
  const first = extents[0];
  const isY = axis === "y" || (first !== undefined && isVerticalExtent(first));
  return extents.map((extent) => {
    if (isY && isVerticalExtent(extent)) {
      return { top: extent.top - delta, bottom: extent.bottom - delta };
    }
    if (isHorizontalExtent(extent)) {
      return { left: extent.left - delta, right: extent.right - delta };
    }
    return extent;
  });
};
