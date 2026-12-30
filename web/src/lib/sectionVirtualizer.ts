// Pure logic behind the folder view's per-SECTION virtualization: a folder
// document can hold tens of thousands of diff rows, so only sections near the
// viewport render real diff tables — everything else is a fixed-height
// placeholder that keeps the scrollbar honest. Heights are estimated from the
// per-file churn the session already carries (additions/deletions), widened by
// the real row count once that file's diff is in the query cache, and refined
// to the real measured height once a section has rendered. The component
// layer (FolderDiff) drives the ongoing near-set with an IntersectionObserver;
// `nearIndices` computes the same answer from geometry — used for the initial
// render (before any observer fires) and as the tested specification of
// "near".

/**
 * One diff row's rendered height, in px.
 *
 * Exactly 20, not an approximation: `table.diff-table` and `.diff-table td` both
 * set `line-height: 20px`, and the gutter/code cells carry only HORIZONTAL
 * padding (`styles/diff.css`), so an unwrapped row is 20px on the nose. This was
 * 19, which under-reserved every placeholder — section and windowed-chunk alike
 * — by 5%: a 200-row chunk grew 200px the instant it mounted, and a 5,000-row
 * file's placeholder was 5,000px short. That is a permanent, one-directional
 * source of scroll drift, and it is the drift the alignment machinery was
 * chasing rather than something it could ever settle.
 *
 * Note this is the NOWRAP height. With `wrap` on (the default) a long line
 * occupies several rows' worth of height, which no constant can capture — see
 * `sectionHeightEstimate`.
 */
export const ROW_HEIGHT = 20;

/**
 * A hunk's `@@` row: a line, and its cells' padding and borders (`styles/diff-canvas.css`). The row
 * for lines that are folded away in a stop is as tall.
 */
export const HUNK_HEAD_HEIGHT = 28;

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

export const collapsedSectionHeight = (hasSummary: boolean): number =>
  hasSummary ? COLLAPSED_SECTION_HEIGHT + ROW_HEIGHT : COLLAPSED_SECTION_HEIGHT;

/**
 * One section body's height estimate, collapse-aware: a gated (collapsed)
 * section reserves only its gate bar; anything else reserves its diff estimate
 * (see `estimateSectionHeight`).
 *
 * `knownRows`, when given, is the file's ACTUAL rendered row count, taken from
 * an already-fetched diff. It is what makes the estimate survive a context
 * change: churn alone describes a 3-line-context diff, and at full context the
 * same file renders its whole length — a 3,000-line file with 10 changed lines
 * estimated at ~360px and rendered at ~60,000px. The near-set observer's
 * 1,200px overscan is measured against these placeholders, so under-reserving
 * by that margin made a single overscan band span dozens of sections and mount
 * every one of them: virtualization quietly switching itself off exactly when
 * it was needed most.
 *
 * Churn stays a FLOOR rather than being replaced, because a cached diff can
 * legitimately be narrower than the file's churn (a bulk fetch at a narrow
 * context, a stale entry), and under-reserving is the failure mode that hurts.
 */
export const sectionHeightEstimate = (
  file: { additions: number; deletions: number },
  collapsed: boolean,
  knownRows?: number,
): number => (collapsed ? COLLAPSED_SECTION_HEIGHT : estimateSectionHeight(file, knownRows));

/** How far beyond the viewport sections still count as "near" (px). */
export const OVERSCAN_PX = 1200;

/**
 * Estimated height of one file section's diff BODY (the sticky header is
 * always rendered for real, so it is not part of the estimate). The diff
 * shows changed lines plus hunk context; the hunk count is unknowable before
 * the fetch, so a single-hunk allowance is used — close enough for scrollbar
 * honesty, and the real height replaces it once the section renders.
 */
export const estimateSectionHeight = (
  file: { additions: number; deletions: number },
  knownRows?: number,
): number => {
  const churnRows = file.additions + file.deletions + HUNK_OVERHEAD_ROWS;
  const rows = Math.max(churnRows, knownRows ?? 0);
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
