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
// list — a desync is unrepresentable rather than merely tested for.
// `PrBrowser.columns.test.tsx` pins that the three counts agree for every
// combination of the two flags below.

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

/** How many of a row's labels get their own chip before the rest collapse
 * into a single "+N" — a fixed-layout row must not grow with its label list
 * (see `.pr-browser-labels` in styles.css). */
export const BROWSE_LABEL_CHIP_LIMIT = 3;
