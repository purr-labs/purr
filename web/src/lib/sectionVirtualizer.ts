// Pure logic behind the folder view's per-SECTION virtualization: a folder
// document can hold tens of thousands of diff rows, so only sections near the
// viewport render real diff tables — everything else is a fixed-height
// placeholder that keeps the scrollbar honest. Heights are estimated from the
// per-file churn the session already carries (additions/deletions), refined
// to the real measured height once a section has rendered. The component
// layer (FolderDiff) drives the ongoing near-set with an IntersectionObserver;
// `nearIndices` computes the same answer from geometry — used for the initial
// render (before any observer fires) and as the tested specification of
// "near".

/** One diff row's approximate rendered height (px, mono 12px + padding). */
export const ROW_HEIGHT = 19;

/** Per-hunk overhead: the `@@` header row plus surrounding context lines. */
const HUNK_OVERHEAD_ROWS = 8;

/** The smallest body a section placeholder reserves (empty/binary states). */
export const MIN_SECTION_HEIGHT = 40;

/**
 * The body height of a section whose diff is gated behind "Load diff" (large
 * or generated files — see `lib/largeDiff.ts`): the one-line gate bar, not
 * the diff's churn-derived height. Keeping the estimate collapsed-aware is
 * what keeps the folder document's scrollbar honest when most of its bulk is
 * a collapsed lockfile.
 */
export const COLLAPSED_SECTION_HEIGHT = 48;

/**
 * One section body's height estimate, collapse-aware: a gated (collapsed)
 * section reserves only its gate bar; anything else reserves its churn-based
 * diff estimate (see `estimateSectionHeight`).
 */
export const sectionHeightEstimate = (
  file: { additions: number; deletions: number },
  collapsed: boolean,
): number => (collapsed ? COLLAPSED_SECTION_HEIGHT : estimateSectionHeight(file));

/** How far beyond the viewport sections still count as "near" (px). */
export const OVERSCAN_PX = 1200;

/**
 * Estimated height of one file section's diff BODY (the sticky header is
 * always rendered for real, so it is not part of the estimate). The diff
 * shows changed lines plus hunk context; the hunk count is unknowable before
 * the fetch, so a single-hunk allowance is used — close enough for scrollbar
 * honesty, and the real height replaces it once the section renders.
 */
export const estimateSectionHeight = (file: { additions: number; deletions: number }): number => {
  const rows = file.additions + file.deletions + HUNK_OVERHEAD_ROWS;
  return Math.max(MIN_SECTION_HEIGHT, rows * ROW_HEIGHT);
};

/**
 * Which sections intersect the viewport extended by `overscan` on both ends.
 * `heights` are the sections' current heights (estimated or measured) laid
 * out contiguously from offset 0.
 */
export const nearIndices = (
  heights: readonly number[],
  scrollTop: number,
  viewportHeight: number,
  overscan: number = OVERSCAN_PX,
): Set<number> => {
  const near = new Set<number>();
  const min = scrollTop - overscan;
  const max = scrollTop + viewportHeight + overscan;
  let top = 0;
  for (let index = 0; index < heights.length; index++) {
    const bottom = top + (heights[index] ?? 0);
    if (bottom >= min && top <= max) near.add(index);
    if (top > max) break;
    top = bottom;
  }
  return near;
};
