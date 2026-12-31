// What each displayed diff table is reviewing, published by the table and read
// by everything that acts on its rows: the pane's hover strip (which renders
// outside every table) and every review write (hunk, line, range, keyboard,
// drag). Published, not recomputed: the table stays the only owner of what
// its rows are and what counts as covered (lib/reviewProgress.ts).

import type { DiffFile, DiffHunk, DiffLine, DiffResponse, Side } from "@purr/api-types";

import type { DraftPlacements } from "./drafts.ts";
import type { ShownStop } from "./walkPart.ts";
import type { Coverage, effectiveCoverage, WriteBounds } from "./reviewProgress.ts";

export interface RenderedFindModel {
  readonly unified: {
    readonly cells: readonly (readonly { side: Side; line: number; text: string }[])[];
    readonly keys: ReadonlyMap<string, number>;
  };
  readonly split: {
    readonly cells: readonly (readonly { side: Side; line: number; text: string }[])[];
    readonly keys: ReadonlyMap<string, number>;
  };
}

export interface RenderedNavModel {
  readonly rows: readonly string[];
  readonly targets: (coverage: Coverage) => readonly string[];
  readonly unified?: {
    readonly rows: readonly string[];
    readonly targets: (coverage: Coverage) => readonly string[];
  };
  readonly split?: {
    readonly rows: readonly string[];
    readonly targets: (coverage: Coverage) => readonly string[];
  };
}

/** One displayed table's review state. */
export interface ReviewModel {
  /** The table's path (its `data-path`): the file's current name. */
  path: string;
  /** The scope this table's rows belong to (e.g. `"head"`, commit oid, `"since:..."`). */
  scope?: string;
  /** The revisions the rows come from; writes pin them. */
  revs: { left: string; right: string } | undefined;
  /** The stop of a walkthrough the rows are a part for; none for a whole file. */
  stop?: ShownStop | null;
  /** The rows as displayed, spliced context included. */
  hunks: readonly DiffHunk[];
  /** The rows' coverage, or `mismatch` while the marks are for other revisions. */
  coverage: ReturnType<typeof effectiveCoverage>;
  /** Each covered new-side line's provenance hover. */
  titlesNew: ReadonlyMap<number, string>;
  /** As `titlesNew`, for old-side lines. */
  titlesOld: ReadonlyMap<number, string>;
  /**
   * The cached response and file the table started from. Find uses `hunks`
   * only while both are still what the query cache holds for this path.
   */
  source?: { response: DiffResponse; file: DiffFile };
  lineSpan?: (
    side: Side,
    bounds: WriteBounds,
  ) => { rows: readonly DiffLine[]; bounds: Partial<Record<Side, WriteBounds>> };
  commentTarget?: (
    side: Side,
    start: number,
    end: number,
  ) => {
    side: Side;
    line: number;
    startLine?: number;
    startSide?: Side;
    rightStartLine?: number;
    leftEndLine?: number;
  };
  /** Where the file's saved line drafts stand on these rows, as of the call. */
  placedDrafts?: () => DraftPlacements;
  renderedFind?: RenderedFindModel;
  renderedNav?: RenderedNavModel;
  /** Confirmed displayed symbol expansion IDs (`splicedSymbols`) for this table (§3). */
  splicedSymbolIds?: ReadonlySet<string>;
  /** Lines pinned by placed threads, notes, annotations, composer or note form. */
  pinnedLineKeys?: ReadonlySet<string>;
  /** Foldable member header lines (`RIGHT` line -> `SymbolFoldInfo`) for this table (§3). */
  foldsByRightLine?: ReadonlyMap<number, { readonly symbolId: string; readonly folded?: boolean }>;
}

const models = new Map<string, ReviewModel>();
const listeners = new Set<() => void>();

/** A table's key: its pane (none in single-pane tests) and its path. */
const keyOf = (panelId: string | undefined, path: string): string => `${panelId ?? ""}\0${path}`;

export const COMMIT_MAIN_PANEL_ID = "commit-main";

/** Returns the path of the single published model in `panelId`, if any. */
export const panelModelPath = (panelId: string): string | null => {
  const prefix = `${panelId}\0`;
  for (const [key, model] of models) {
    if (key.startsWith(prefix)) return model.path;
  }
  return null;
};

/** Publishes `model` for the table at `path` in `panelId`; the returned call withdraws it. */
export const publishReviewModel = (
  panelId: string | undefined,
  model: ReviewModel,
): (() => void) => {
  const key = keyOf(panelId, model.path);
  models.set(key, model);
  listeners.forEach((listener) => listener());
  return () => {
    if (models.get(key) !== model) return;
    models.delete(key);
    listeners.forEach((listener) => listener());
  };
};

/** The model of the table at `path` in `panelId`, if one is displayed. */
export const reviewModel = (panelId: string | undefined, path: string): ReviewModel | undefined =>
  models.get(keyOf(panelId, path));

const replaced = new Map<string, number>();

/** Says that the rows of `path` in `panelId` went and others are read; the call says they came. */
export const awaitRows = (panelId: string | undefined, path: string): (() => void) => {
  const key = keyOf(panelId, path);
  const count = (by: 1 | -1): void => {
    const next = (replaced.get(key) ?? 0) + by;
    if (next === 0) replaced.delete(key);
    else replaced.set(key, next);
    listeners.forEach((listener) => listener());
  };
  count(1);
  return () => count(-1);
};

/** Whether the table at `path` in `panelId` is without rows because others are to take their place. */
export const isAwaitingRows = (panelId: string | undefined, path: string): boolean =>
  replaced.has(keyOf(panelId, path));

export const subscribeReviewModels = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
