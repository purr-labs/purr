// The display preferences that re-lay out the diff in place: the same
// document on screen, its rows added, removed or resized. The diff pane holds
// the reader's place across a change to any of them and keys its scroll
// memory by them, all from this one list. A new preference that moves rows
// belongs here, and nowhere else.

import { useShallow } from "zustand/react/shallow";

import {
  effectiveContext,
  useUi,
  type ImageZoomMode,
  type RenderedDiffViewMode,
  type UiState,
} from "../store.ts";
import type { ViewMode } from "./hash.ts";
import type { CommentsMode } from "./threadCollapse.ts";
import { LAYOUT_CORRECTION_MS } from "./readerPlace.ts";
import { CONTEXT_CORRECTION_MS } from "./useReaderPlace.ts";

export interface DisplayPrefs {
  /** Context lines around each hunk (reveals or hides rows; refetches). */
  readonly context: number;
  /** Split or unified (rebuilds the table). */
  readonly view: ViewMode;
  /** Soft wrap (every row changes height). */
  readonly wrap: boolean;
  /** Whitespace-only hunks hidden (they appear or vanish; refetches). */
  readonly hideWhitespace: boolean;
  /** Collapse-all (every thread card resizes). */
  readonly commentsMode: CommentsMode;
  /** CI annotation rows shown. */
  readonly showCiAnnotations: boolean;
  /** Dependency insight rows shown. */
  readonly showDependencyInsights: boolean;
  /** Rendered vs Raw mode for Markdown files. */
  readonly markdownDiffMode: RenderedDiffViewMode;
  /** Rendered vs Raw mode for SVG files. */
  readonly svgDiffMode: RenderedDiffViewMode;
  /** Rendered vs Raw mode for standalone Mermaid (.mmd/.mermaid) files. */
  readonly mermaidDiffMode: RenderedDiffViewMode;
  /** Zoom mode for image diffs (resizes rendered image blocks). */
  readonly imageZoom: ImageZoomMode;
  /** Pinned opening lines (the rows above a hunk that starts inside blocks). */
  readonly pinOpeningLines: boolean;
}

/**
 * How a change reaches the screen: its rows are fetched again (`refetch`),
 * keep arriving after the change commits (`arrives`), or re-lay out at once
 * (`relayout`).
 */
type Settling = "refetch" | "arrives" | "relayout";

/** Every preference's settling, when it differs between `prev` and `next`. */
const SETTLING: {
  readonly [Name in keyof DisplayPrefs]: (prev: DisplayPrefs, next: DisplayPrefs) => Settling;
} = {
  context: () => "refetch",
  hideWhitespace: () => "refetch",
  // The rebuilt table's sections re-measure as they mount (folder view).
  view: () => "arrives",
  wrap: () => "relayout",
  commentsMode: () => "relayout",
  // Shown annotations wait on line maps wherever the annotated commit isn't
  // this view's; hidden ones just go.
  showCiAnnotations: (_prev, next) => (next.showCiAnnotations ? "arrives" : "relayout"),
  showDependencyInsights: (_prev, next) => (next.showDependencyInsights ? "arrives" : "relayout"),
  markdownDiffMode: () => "relayout",
  svgDiffMode: () => "relayout",
  mermaidDiffMode: () => "relayout",
  imageZoom: () => "relayout",
  pinOpeningLines: () => "relayout",
};

const NAMES = [
  "context",
  "view",
  "wrap",
  "hideWhitespace",
  "commentsMode",
  "showCiAnnotations",
  "showDependencyInsights",
  "markdownDiffMode",
  "svgDiffMode",
  "mermaidDiffMode",
  "imageZoom",
  "pinOpeningLines",
] as const satisfies readonly (keyof DisplayPrefs)[];
type Unlisted = Exclude<keyof DisplayPrefs, (typeof NAMES)[number]>;

/** Every preference; one missing from the list fails to compile. */
export const DISPLAY_PREF_NAMES: [Unlisted] extends [never]
  ? readonly (keyof DisplayPrefs)[]
  : never = NAMES;

export const selectDisplayPrefs = (state: UiState): DisplayPrefs => ({
  context: effectiveContext(state),
  view: state.view,
  wrap: state.wrap,
  hideWhitespace: state.hideWhitespace,
  commentsMode: state.commentsMode,
  showCiAnnotations: state.showCiAnnotations,
  showDependencyInsights: state.showDependencyInsights,
  markdownDiffMode: state.markdownDiffMode,
  svgDiffMode: state.svgDiffMode,
  mermaidDiffMode: state.mermaidDiffMode,
  imageZoom: state.imageZoom,
  pinOpeningLines: state.pinOpeningLines,
});

/** The current preferences: a new object only when one of them changes. */
export const useDisplayPrefs = (): DisplayPrefs => useUi(useShallow(selectDisplayPrefs));

/** The preferences as part of a scroll-memory slot's key. */
export const displayPrefsKey = (prefs: DisplayPrefs): string =>
  DISPLAY_PREF_NAMES.map((name) => String(prefs[name])).join(" ");

export interface DisplayPrefsChange {
  /** How long the reader's place is held: long while content arrives, short when it re-lays out at once. */
  readonly windowMs: number;
  /** The rows are fetched again, so a single file's may arrive after the window. */
  readonly refetches: boolean;
}

const settlingOf = (
  name: keyof DisplayPrefs,
  prev: DisplayPrefs,
  next: DisplayPrefs,
): Settling | null => (prev[name] === next[name] ? null : SETTLING[name](prev, next));

/** What moving from `prev` to `next` asks of the reader's place; null when nothing moved. */
export const displayPrefsChange = (
  prev: DisplayPrefs,
  next: DisplayPrefs,
): DisplayPrefsChange | null => {
  const settlings = DISPLAY_PREF_NAMES.map((name) => settlingOf(name, prev, next)).filter(
    (settling) => settling !== null,
  );
  if (settlings.length === 0) return null;
  // oxlint-disable-next-line purr/query-definitions -- DisplayPrefsChange layout settling metadata, not a query definition
  return {
    windowMs: settlings.every((settling) => settling === "relayout")
      ? LAYOUT_CORRECTION_MS
      : CONTEXT_CORRECTION_MS,
    refetches: settlings.includes("refetch"),
  };
};
