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

/** The horizontal extent of one tab — the only part of a `DOMRect` this needs. */
export interface TabExtent {
  left: number;
  right: number;
}

/**
 * The index a drop at `clientX` targets, in `moveTab`'s splice terms: the tab
 * the pointer is currently OVER (so a drag has to leave the source tab
 * entirely before the strip proposes any change at all — which is what keeps
 * a short, deliberate drag from flickering between two targets), clamped to
 * the strip at either end.
 *
 * `-1` when there are no tabs at all — a caller with no tabs has nothing to
 * drag, and returning 0 there would name an index that does not exist.
 */
export const dropIndexAt = (clientX: number, extents: readonly TabExtent[]): number => {
  if (extents.length === 0) return -1;
  // `extents` is in strip order, so the first tab the pointer has not yet
  // passed the RIGHT edge of is the answer for all three cases at once: over
  // that tab, in the gap just before it, or off the left end of the strip
  // entirely.
  for (const [index, extent] of extents.entries()) {
    if (clientX <= extent.right) return index;
  }
  return extents.length - 1;
};

/**
 * How close to the strip's own left/right edge the pointer has to get before
 * a drag starts scrolling the strip under it. Wider than the 2px inter-tab
 * gap by a lot — this is a zone the user aims INTO, not one they have to hit.
 */
export const AUTOSCROLL_EDGE_PX = 36;

/** How far one autoscroll tick moves the strip, and how often ticks land.
 * ~12px every 16ms is roughly 750px/s: fast enough to cross an overflowing
 * strip in about a second, slow enough to stop on the tab you meant. */
export const AUTOSCROLL_STEP_PX = 12;
export const AUTOSCROLL_INTERVAL_MS = 16;

/**
 * Which way a drag at `clientX` should scroll a strip occupying `strip`:
 * `-1` (left), `1` (right), or `0` for the whole middle of it.
 *
 * Why this exists at all: `.pr-tabs` is `overflow-x: auto`, so on a strip
 * with more tabs than fit, the tabs a drag wants to reach are off-screen —
 * and the dragged tab itself is CLIPPED at the edge rather than following the
 * pointer out of view. Nudging `scrollLeft` while the pointer sits in an edge
 * zone is what makes the far end of an overflowing strip reachable.
 *
 * Deliberately does not ask whether there is anywhere left to scroll: the
 * caller assigns to `scrollLeft`, which the DOM clamps for it, and comparing
 * against `scrollWidth` here would mean this function needed the element
 * rather than two numbers.
 */
export const autoscrollDirection = (clientX: number, strip: TabExtent): -1 | 0 | 1 => {
  if (clientX < strip.left + AUTOSCROLL_EDGE_PX) return -1;
  if (clientX > strip.right - AUTOSCROLL_EDGE_PX) return 1;
  return 0;
};

/**
 * The snapshot shifted to account for the strip having scrolled by `delta`
 * CSS px since it was taken (positive = scrolled right, so the tabs moved
 * left).
 *
 * Shifting the snapshot rather than re-measuring is not an optimisation, it
 * is the only correct option: the dragged tab carries a `translateX` to
 * follow the pointer, so its live `getBoundingClientRect()` reports where the
 * transform put it, not where the strip's layout has it. A scroll moves every
 * tab by exactly the same amount, which is precisely what a uniform shift
 * expresses — and it keeps the "snapshot, never re-measure" invariant this
 * module is built on.
 */
export const shiftExtents = (extents: readonly TabExtent[], delta: number): readonly TabExtent[] =>
  delta === 0
    ? extents
    : extents.map((extent) => ({ left: extent.left - delta, right: extent.right - delta }));
