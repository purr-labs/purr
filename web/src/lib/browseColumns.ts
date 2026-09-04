// The dashboard table's ONE column model (`components/PrBrowser.tsx`).
//
// WHY THIS EXISTS AS DATA, rather than three hand-written lists: the table is
// `table-layout: fixed`, so every column's width comes from a `<col>` in the
// `<colgroup>` — and a fixed-layout table maps cells to columns by POSITION,
// nothing else. The moment the `<colgroup>`, the `<thead>` cells and a row's
// `<td>`s disagree about which columns exist, every cell after the
// disagreement silently inherits the WRONG column's width. That is not a
// hypothetical: the first version of this table hid Author and Created with a
// `@media (max-width: 1024px) { display: none }` while leaving all twelve
// `<col>`s in place, which shifted the tail of every row one column to the
// left — "Updated" rendered inside the 34px glyph column and its text spilled
// 27px across the row-actions column, and the row-actions column landed in
// Created's 76px slot with a gap where Author used to be.
//
// So visibility is decided ONCE, here, and the component derives the
// `<colgroup>`, the header cells and each row's cells from the SAME ordered
// list. Be precise about how much that buys: it makes the three lists agree
// on WHICH columns exist and in what order, which is the class of bug above.
// It does NOT make a desync unrepresentable — the cells are keyed by column
// id and rendered through this list, so the guarantee rests on React's own
// keyed reconciliation, and anything that breaks keying breaks the mapping
// too. A DUPLICATE ROW key is the live example: two rows sharing a
// `prRefKey` (a "load more" page overlapping the first, which happens when a
// PR is updated between the two fetches) made React reuse one row's DOM for
// the other during a resize, desyncing 7 rows for a frame. `PrBrowser`
// therefore dedupes its rows by key before rendering them — see `rows`
// there. `PrBrowser.columns.test.tsx` pins that the three counts agree for
// every combination of the two flags below.

/** Every column the dashboard can render, in visual order. */
export type BrowseColumnId =
  | "court"
  | "repo"
  | "number"
  | "title"
  | "author"
  | "role"
  | "rev"
  | "checks"
  | "comments"
  | "created"
  | "updated"
  | "actions";

export interface BrowseColumn {
  readonly id: BrowseColumnId;
  /**
   * The class on this column's `<col>`, which is where its width lives
   * (`styles.css`, `.pr-browser-col-*`). `null` for Title — the ONE column
   * with no reserved width, so it absorbs whatever the others leave over.
   */
  readonly colClass: string | null;
}

const COLUMNS: readonly BrowseColumn[] = [
  { id: "court", colClass: "pr-browser-col-court" },
  { id: "repo", colClass: "pr-browser-col-repo" },
  { id: "number", colClass: "pr-browser-col-number" },
  { id: "title", colClass: null },
  { id: "author", colClass: "pr-browser-col-author" },
  { id: "role", colClass: "pr-browser-col-glyph" },
  { id: "rev", colClass: "pr-browser-col-glyph" },
  { id: "checks", colClass: "pr-browser-col-glyph" },
  { id: "comments", colClass: "pr-browser-col-comments" },
  { id: "created", colClass: "pr-browser-col-date" },
  { id: "updated", colClass: "pr-browser-col-date" },
  { id: "actions", colClass: "pr-browser-col-actions" },
];

export interface BrowseColumnVisibility {
  /** Repo — shown at owner/global scope, a no-op (every row the same) under a
   * `repo` scope. */
  readonly repo: boolean;
  /** A narrow viewport drops Author and Created, the two lowest-priority
   * columns (the same information is one hovercard/tooltip away), which buys
   * back enough width that the common 1024px case needs no horizontal
   * scroll. `.pr-browser-table-scroll` remains the fallback below the
   * table's `min-width`. */
  readonly compact: boolean;
}

/**
 * The columns actually rendered, in order — the single source the
 * `<colgroup>`, the `<thead>` and every row agree on.
 */
export const browseColumns = (visible: BrowseColumnVisibility): readonly BrowseColumn[] =>
  COLUMNS.filter((column) => {
    if (column.id === "repo") return visible.repo;
    if (column.id === "author" || column.id === "created") return !visible.compact;
    return true;
  });

/**
 * The breakpoint `compact` above is measured against. A media query rather
 * than a container measurement so it matches the CSS the rest of the app
 * breaks at; `lib/useMediaQuery.ts` subscribes to it.
 */
export const BROWSE_COMPACT_QUERY = "(max-width: 1024px)";

/* ------------------------------------------------------------ label chips
 *
 * How many of a row's labels get their OWN chip. A fixed-layout row must not
 * grow with its label list, so the overflow always collapses into one chip.
 * TWO things decide how many chips precede it, and it matters which does what:
 *
 *  1. The width tier below is an UPPER BOUND, and only that. It exists so the
 *     collapse chip is never pushed out of the title cell by a cluster that
 *     wanted more room than the row has (measured before it existed: at 800px
 *     a 3-chip cluster left none of the "+N" visible, and nothing to hover for
 *     the tooltip naming what was hidden).
 *  2. `fitChipCount` below decides the ACTUAL count, by measurement, and it is
 *     what makes a shown chip legible. The tier bound alone was not enough:
 *     chips are `flex: none` inside a cluster that clips, so `text-overflow`
 *     never fires on them and the cluster simply cut them mid-glyph — at
 *     1280px a 7-label row drew chip 1 at ~7ch and chips 2–3 at 0px wide while
 *     claiming "+4", at 800px the single chip slot was a 1.9px sliver, and 13
 *     of 38 rows with EXACTLY 3 labels showed one torn chip and no "+N" at all
 *     (nothing was ever LOST — both affordances' tooltips list every name —
 *     but it read as a rendering glitch).
 *
 * So: a chip is either drawn in full or not drawn. `PrBrowser.tsx` measures
 * the cluster's available width and each chip's own width once per row per
 * layout width, and renders the largest k ≤ the tier bound whose first k chips
 * fit entirely; the collapse chip then counts `total − k`, and k = 0
 * degenerates to the single "N labels" chip.
 *
 * The tier bound, from `lib/useMediaQuery.ts` against these `min-width`
 * queries (evaluated widest-first), so the bounds line up with the widths the
 * rest of the app breaks at:
 *
 *   ≥ 1280px  at most 3 chips
 *   ≥ 1024px  at most 2
 *   ≥  800px  at most 1
 *   below     none — straight to the "N labels" chip, the only form narrow
 *             enough to be drawn in full inside the title cell at 640px.
 *
 * (The 1024px boundary is deliberately inclusive here while
 * `BROWSE_COMPACT_QUERY` is inclusive the other way, so exactly 1024px is
 * both "compact columns" and "at most two label chips" — the two decisions
 * are independent and each wants the wider side of its own boundary.)
 */
export const BROWSE_LABEL_QUERY_WIDE = "(min-width: 1280px)";
export const BROWSE_LABEL_QUERY_MEDIUM = "(min-width: 1024px)";
export const BROWSE_LABEL_QUERY_NARROW = "(min-width: 800px)";

export interface BrowseLabelTierMatches {
  readonly wide: boolean;
  readonly medium: boolean;
  readonly narrow: boolean;
}

/** The chip UPPER BOUND for the widest tier that matches; 0 when none does. */
export const browseLabelChipLimit = (tier: BrowseLabelTierMatches): number =>
  tier.wide ? 3 : tier.medium ? 2 : tier.narrow ? 1 : 0;

/**
 * One whole pixel of headroom the fit must leave, rather than filling the
 * available width exactly.
 *
 * Flex sizes boxes fractionally, but `scrollWidth`/`clientWidth` — what an
 * observer (or a test) uses to ask "is this box clipping anything?" — are
 * integers, and they round in opposite directions: content up, box down. A
 * mathematically exact fit of 171.6px into 171.6px therefore reports
 * `scrollWidth: 172` against `clientWidth: 171` and reads as a 1px clip. This
 * margin makes "fits" mean "fits with the integers agreeing too", which is the
 * property worth having: measured live, a fit without it left 1 of 34 rows
 * reporting a 1px clip. It costs at most one pixel of usable room.
 */
const FIT_MARGIN_PX = 1;

/**
 * The largest k ≤ `limit` such that the first k chips, separated by `gap`, fit
 * within `available` (less `FIT_MARGIN_PX`). All-or-nothing per chip: this is
 * what makes "a shown chip is always legible" true, since the cluster clips
 * rather than ellipsising (chips are `flex: none`).
 *
 * Pure and greedy from the left — chips keep their DOM order, so a later
 * narrow chip is never promoted past an earlier wide one that did not fit.
 * Widths are expected to be FRACTIONAL (`getBoundingClientRect`, not
 * `offsetWidth`) so the arithmetic matches the layout it is predicting.
 */
export const fitChipCount = (
  widths: readonly number[],
  gap: number,
  available: number,
  limit: number,
): number => {
  const budget = available - FIT_MARGIN_PX;
  let used = 0;
  let count = 0;
  for (const width of widths.slice(0, Math.max(0, limit))) {
    const next = used + (count === 0 ? 0 : gap) + width;
    if (next > budget) break;
    used = next;
    count += 1;
  }
  return count;
};

/** The collapse chip's text: "+3" beside real chips, or the whole list's own
 * summary when no chip fit (`shownCount === 0`). */
export const browseLabelSummary = (hidden: number, shownCount: number): string =>
  shownCount === 0 ? `${hidden} ${hidden === 1 ? "label" : "labels"}` : `+${hidden}`;
