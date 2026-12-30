// Large-diff policy: which files render collapsed behind "Load diff", and how
// every diff is sliced into row chunks.
//
// Rows render in chunks that mount near the viewport and recycle when they
// leave it (see `RowChunk` in DiffPane and lib/chunkRecycler.ts), so a file's
// size no longer changes what a frame costs. What is left to protect is the
// payload: a huge hand-written diff still has to be produced, sent and
// parsed, so past `COLLAPSE_LINES` changed lines it waits for "Load diff", and
// generated files (lockfiles, bundles) always do. Generated files are never
// syntax-highlighted.

import type { DiffFile, DiffHunk, FileView } from "@purr/api-types";
import { fileInScope } from "./files.ts";
import type { SessionWithRanges } from "./scope.ts";

/**
 * A hand-written file whose churn (additions + deletions) exceeds this renders
 * collapsed by default: past it, the diff payload itself is the cost.
 */
export const COLLAPSE_LINES = 5000;

/** Why a file renders collapsed, if it does. */
export type CollapseReason = "generated" | "large" | null;

/**
 * Whether (and why) a file's diff renders collapsed behind a "Load diff"
 * button. Generated files collapse regardless of size (GitHub does the same);
 * hand-written files collapse only past `COLLAPSE_LINES` of churn.
 */
export const collapseReason = (file: {
  additions: number;
  deletions: number;
  generated: boolean;
}): CollapseReason =>
  file.generated ? "generated" : file.additions + file.deletions > COLLAPSE_LINES ? "large" : null;

/**
 * Whether `file`'s diff is behind its "Load diff" gate right now: it collapses
 * by default and has not been loaded this session. The one predicate the
 * single-file gate, the folder sections and find all use.
 */
export const isGated = (
  file: { path: string; additions: number; deletions: number; generated: boolean },
  loaded: ReadonlySet<string>,
): boolean => collapseReason(file) !== null && !loaded.has(file.path);

/**
 * `path`'s "Load diff" gate: its collapse reason, and whether it is collapsed now. The file is
 * looked up as `scope` lists it, or in `filesOverride` (a commit view's own list, matching a
 * rename's old path too). A path neither lists isn't gated. The one decision for the diff pane
 * (`useLargeDiffGate`) and the artifacts gate.
 */
export const largeDiffGate = (
  session: SessionWithRanges | undefined,
  scope: string,
  path: string | null,
  loaded: ReadonlySet<string>,
  filesOverride?: readonly FileView[],
): { reason: CollapseReason; collapsed: boolean } => {
  const file =
    path === null
      ? null
      : filesOverride
        ? (filesOverride.find((f) => f.path === path || f.oldPath === path) ?? null)
        : session
          ? fileInScope(session, scope, path)
          : null;
  return {
    reason: file ? collapseReason(file) : null,
    collapsed: file !== null && isGated(file, loaded),
  };
};

/** Total rendered diff lines (changed + context) across a file's hunks. */
export const diffLineCount = (file: Pick<DiffFile, "hunks">): number =>
  file.hunks.reduce((total, hunk) => total + hunk.lines.length, 0);

/* --------------------------------------------------------- row windowing */

// Every diff renders WINDOWED: rows are grouped into fixed-size <tbody> chunks, and only chunks near the viewport (or pinned by a focus/flash/composer/note-form/editor target inside them) render real rows — the rest are placeholder rows sized by their measured height, or an estimate before they first render.

/** Rows per chunk. Small enough that one chunk mounting stays within a frame's budget; tuned by the benchmark (`perf/`). */
export const CHUNK_ROWS = 50;

/** One row's comment anchors: its LEFT (old) and/or RIGHT (new) line number. */
export interface RowAnchors {
  left: number | null;
  right: number | null;
}

/** The inclusive anchor ranges one chunk's rows span, per side. A side with
 * no anchors in the chunk has `min > max`, matching nothing. */
export interface ChunkRanges {
  leftMin: number;
  leftMax: number;
  rightMin: number;
  rightMax: number;
}

/** A chunk's ranges among its table's: what the search for a line's chunk needs of every one. */
export interface PlacedChunkRanges extends ChunkRanges {
  /** Highest LEFT line covered by this chunk or any earlier chunk (carried forward when empty on LEFT). */
  cumulativeLeftMax: number;
  /** Highest RIGHT line covered by this chunk or any earlier chunk (carried forward when empty on RIGHT). */
  cumulativeRightMax: number;
}

export const chunkRanges = (anchors: readonly RowAnchors[]): ChunkRanges => {
  let leftMin = Infinity;
  let leftMax = -Infinity;
  let rightMin = Infinity;
  let rightMax = -Infinity;
  for (const anchor of anchors) {
    if (anchor.left !== null) {
      leftMin = Math.min(leftMin, anchor.left);
      leftMax = Math.max(leftMax, anchor.left);
    }
    if (anchor.right !== null) {
      rightMin = Math.min(rightMin, anchor.right);
      rightMax = Math.max(rightMax, anchor.right);
    }
  }
  return { leftMin, leftMax, rightMin, rightMax };
};

/**
 * A chunk's `<tbody>` attributes: the lines it has on each side, and the last line so far on each,
 * which `firstChunkReaching` (panels.ts) searches by.
 */
export const chunkAttributes = (ranges: PlacedChunkRanges) => {
  const rangeOf = (min: number, max: number): string | undefined =>
    min <= max ? `${min}-${max}` : undefined;
  return {
    "data-left-range": rangeOf(ranges.leftMin, ranges.leftMax),
    "data-right-range": rangeOf(ranges.rightMin, ranges.rightMax),
    "data-left-max": String(ranges.cumulativeLeftMax),
    "data-right-max": String(ranges.cumulativeRightMax),
  };
};

/** Whether a side+line anchor falls inside a chunk's ranges. */
export const anchorInRanges = (
  side: "LEFT" | "RIGHT",
  line: number,
  ranges: ChunkRanges,
): boolean =>
  side === "LEFT"
    ? line >= ranges.leftMin && line <= ranges.leftMax
    : line >= ranges.rightMin && line <= ranges.rightMax;

/** Whether a `"SIDE:line"` store key (focusLine/flashLine) falls inside `ranges`. */
export const keyInRanges = (key: string | null, ranges: ChunkRanges): boolean => {
  if (!key) return false;
  const colon = key.indexOf(":");
  const side = key.slice(0, colon);
  if (side !== "LEFT" && side !== "RIGHT") return false;
  return anchorInRanges(side, Number(key.slice(colon + 1)), ranges);
};

/** `items` in consecutive `size`-sized slices (the last one may be shorter). */
export const chunkList = <T>(items: readonly T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
};

/** One windowed chunk's slice of a hunk, with everything a chunk tbody needs. */
export interface HunkChunk<Row> {
  hunkIndex: number;
  /** The hunk whose `@@` head row this chunk carries — patched in by the
   * caller onto each hunk's FIRST chunk (the caller owns the hunk objects). */
  head: DiffHunk | null;
  rows: Row[];
  /** Rows (incl. any head rows) laid out before this chunk, for seeding
   * which chunks start out mounted. */
  startRow: number;
  /** Index of the chunk's first row within its hunk (the row before it is the hunk's row `hunkOffset - 1`). */
  hunkOffset: number;
  ranges: PlacedChunkRanges;
  /**
   * The chunk's React key: the lines it covers. A chunk carries state across
   * renders (whether it is mounted, and its measured height is keyed on this),
   * so a key by position would hand that state to whichever chunk takes the
   * slot when the chunking changes (a context switch turns one chunk per small
   * hunk into `CHUNK_ROWS`-row slices of one long hunk), mounting rows nowhere
   * near the viewport.
   */
  key: string;
}

/**
 * Slices every hunk's rows into `CHUNK_ROWS`-sized `HunkChunk`s, carrying
 * each chunk's anchor ranges (for force-mount checks), the last line so far
 * on each side (for finding a line's chunk) and its cumulative start row (for
 * the initial-mount seed). Chunks never span hunks — huge
 * diffs have few hunks, and keeping the `@@` head row inside its hunk's
 * first chunk stays simple.
 */
export const buildChunks = <Row>(
  rowsByHunk: readonly Row[][],
  anchorsOf: (row: Row) => RowAnchors,
): HunkChunk<Row>[] => {
  const chunks: HunkChunk<Row>[] = [];
  let startRow = 0;
  let cumulativeLeftMax = 0;
  let cumulativeRightMax = 0;
  rowsByHunk.forEach((hunkRows, hunkIndex) => {
    chunkList(hunkRows, CHUNK_ROWS).forEach((rows, chunkIndex) => {
      const own = chunkRanges(rows.map(anchorsOf));
      cumulativeLeftMax = Math.max(cumulativeLeftMax, own.leftMax);
      cumulativeRightMax = Math.max(cumulativeRightMax, own.rightMax);
      const ranges = { ...own, cumulativeLeftMax, cumulativeRightMax };
      chunks.push({
        hunkIndex,
        head: null,
        rows,
        startRow,
        hunkOffset: chunkIndex * CHUNK_ROWS,
        ranges,
        key: `${ranges.leftMin}-${ranges.leftMax}:${ranges.rightMin}-${ranges.rightMax}`,
      });
      startRow += rows.length + (chunkIndex === 0 ? 1 : 0);
    });
  });
  return chunks;
};
