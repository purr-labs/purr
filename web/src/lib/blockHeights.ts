// One height registry per diff pane. A block (a row chunk, a folder section)
// measures its rendered height under one combination of display prefs at a
// time; the same block can measure differently under another combination
// (context, wrap, the split ratio…), so a height is only reusable at the
// LAYOUT it was measured at. Before this registry, the recycler and
// `FolderDiff` each kept their own height map with their own, different key —
// neither included comment collapse, CI annotations, the blame gutter or the
// split ratio, so toggling any of those could hand back a stale height. This
// registry is the one place that builds a layout key, and the one place both
// callers store and read a measured height.

import type { CommentsMode } from "./threadCollapse.ts";
import type { ViewMode } from "./hash.ts";
import type { ImageZoomMode, RenderedDiffViewMode } from "./uiState.ts";

export type LayoutViewMode = ViewMode | "one-column";

/** Every display pref that can change a block's rendered height, plus the pane's exact width. */
export interface LayoutPrefs {
  view: LayoutViewMode;
  context: number;
  hideWhitespace: boolean;
  wrap: boolean;
  commentsMode: CommentsMode;
  showCiAnnotations: boolean;
  showDependencyInsights: boolean;
  markdownDiffMode: RenderedDiffViewMode;
  svgDiffMode: RenderedDiffViewMode;
  mermaidDiffMode: RenderedDiffViewMode;
  imageZoom: ImageZoomMode;
  blameGutterOpen: boolean;
  /** How many pinned opening lines a hunk has room for above it; 0 where the file has no room. */
  pinRoom: 0 | 2 | 5;
  /** The split divider's ratio (0-100). A folder section that has never rendered assumes 50. */
  splitRatio: number;
  /** The pane's width, in exact px: no bucketing here (the registry's own bound is what's bounded). */
  width: number;
}

/**
 * The prefs half of a layout key: every `LayoutPrefs` field but the width,
 * in a fixed order, so a change to any one of them produces a different key.
 */
export const prefsKey = (prefs: Omit<LayoutPrefs, "width">): string =>
  [
    prefs.view,
    prefs.context,
    prefs.hideWhitespace,
    prefs.wrap,
    prefs.commentsMode,
    prefs.showCiAnnotations,
    prefs.showDependencyInsights,
    prefs.markdownDiffMode,
    prefs.svgDiffMode,
    prefs.mermaidDiffMode,
    prefs.imageZoom,
    prefs.blameGutterOpen,
    prefs.pinRoom,
    prefs.splitRatio,
  ].join("|");

/**
 * A prefs key at a width. The width is always the pane's own (`.diff`'s
 * clientWidth, exact px), for chunks and sections alike: the place keeper
 * reads it when it records a height, and a reader reads the same quantity
 * (`PaneWidthContext`) when it looks one up.
 */
export const withWidth = (prefs: string, width: number): string => `${prefs}|${width}`;

/** One string per distinct combination of `LayoutPrefs`. */
export const layoutKey = (prefs: LayoutPrefs): string => withWidth(prefsKey(prefs), prefs.width);

/**
 * What a block's height belongs to besides its file and span: the scope and
 * the revisions it compares. A file's diff in another scope (all changes
 * against one commit), after a push, or after a rebase onto a new base, is
 * another document with other heights.
 */
export const blockScope = (
  scope: string,
  base: string | null | undefined,
  head: string | null | undefined,
): string => `${scope}@${base ?? ""}..${head ?? ""}`;

/** A row chunk's identity: its scope, its file and its line span (`chunk.key`). */
export const chunkId = (scope: string, path: string, span: string): string =>
  `${scope}|${path}|${span}`;

/** A folder section body's identity: its scope and its file. */
export const sectionId = (scope: string, path: string): string => `section:${scope}|${path}`;

/** Measured heights kept per pane, across every block and layout: bounded, oldest first out. */
const MAX_HEIGHTS = 5000;

export interface BlockHeights {
  /** A block's measured height at this layout key, if it has ever been measured there. */
  get: (id: string, layout: string) => number | undefined;
  /** Records a block's measured height at this layout key, evicting the oldest entry past the bound. */
  set: (id: string, layout: string, height: number) => void;
}

// `\u0000` cannot appear in either an id or a layout key built above (neither
// ever contains raw NUL), so it safely joins the two into one map key.
const compositeKey = (id: string, layout: string): string => `${id}\u0000${layout}`;

/** One registry per diff pane, created in `DiffPane` and passed through context. */
export const createBlockHeights = (): BlockHeights => {
  const heights = new Map<string, number>();
  return {
    get: (id, layout) => heights.get(compositeKey(id, layout)),
    set: (id, layout, height) => {
      const key = compositeKey(id, layout);
      // Re-inserted last, so the map's iteration order (oldest-first) still
      // reflects recency for eviction, not just first-write order.
      heights.delete(key);
      heights.set(key, height);
      if (heights.size > MAX_HEIGHTS) {
        const oldest = heights.keys().next().value;
        if (oldest !== undefined) heights.delete(oldest);
      }
    },
  };
};
