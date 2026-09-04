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
