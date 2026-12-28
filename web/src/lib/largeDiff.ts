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
import { isGoneKey } from "./gonePath.ts";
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
 * single-file gate, the folder sections and find all use. Of a file All
 * changes no longer has nothing is to load, however much was removed from it.
 */
export const isGated = (
  file: { path: string; additions: number; deletions: number; generated: boolean },
  loaded: ReadonlySet<string>,
): boolean => collapseReason(file) !== null && !loaded.has(file.path) && !isGoneKey(file.path);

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
  /** Highest LEFT line covered by this chunk or any earlier chunk (carried forward when empty on LEFT). */
  cumulativeLeftMax?: number;
  /** Highest RIGHT line covered by this chunk or any earlier chunk (carried forward when empty on RIGHT). */
  cumulativeRightMax?: number;
  /** The keys of the rows that show code a later push took away (`lib/removals.ts`). */
  removals?: ReadonlySet<string>;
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

/** Whether a side+line anchor falls inside a chunk's ranges. */
export const anchorInRanges = (
  side: "LEFT" | "RIGHT",
  line: number,
  ranges: ChunkRanges,
): boolean =>
  side === "LEFT"
    ? line >= ranges.leftMin && line <= ranges.leftMax
    : line >= ranges.rightMin && line <= ranges.rightMax;

/** Whether a row's store key (focusLine/flashLine), `"SIDE:line"` or a removal's, falls inside `ranges`. */
export const keyInRanges = (key: string | null, ranges: ChunkRanges): boolean => {
  if (!key) return false;
  if (ranges.removals?.has(key)) return true;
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

/** One windowed chunk's slice of a hunk, or of the gap before one, with everything a chunk tbody needs. */
export interface HunkChunk<Row> {
  /** For a gap's chunk, the hunk it stands before (the number of hunks: after the last). */
  hunkIndex: number;
  /** The gap this chunk is in, or null for a hunk's. */
  gap: number | null;
  /** The hunk whose `@@` head row this chunk carries — patched in by the
   * caller onto each hunk's FIRST chunk (the caller owns the hunk objects). */
  head: DiffHunk | null;
  rows: Row[];
  /** Rows (incl. any head rows) laid out before this chunk, for seeding
   * which chunks start out mounted. */
  startRow: number;
  /** Index of the chunk's first row within its hunk or gap (the row before it is row `hunkOffset - 1`). */
  hunkOffset: number;
  /** How many of the diff's rows its hunk has before this chunk: `hunkOffset` without removals'. */
  codeOffset: number;
  ranges: ChunkRanges;
  /**
   * The chunk's React key: the lines it covers. A chunk carries state across
   * renders (whether it is mounted, and its measured height is keyed on this),
   * so a key by position would hand that state to whichever chunk takes the
   * slot when the chunking changes (a context switch turns one chunk per small
   * hunk into `CHUNK_ROWS`-row slices of one long hunk), mounting rows nowhere
   * near the viewport. A chunk with removals adds the first one's key: one
   * that shows only removed lines covers no line of the diff.
   */
  key: string;
}

/** What a table that shows removals adds to its rows. */
export interface ChunkRemovals<Row> {
  /** The key of a removal's row; null for a row of the diff. */
  keyOf: (row: Row) => string | null;
  /** The rows between hunks, by the hunk they stand before (the number of hunks: after the last). */
  gaps: ReadonlyMap<number, readonly Row[]>;
}

/**
 * Slices every hunk's rows into `CHUNK_ROWS`-sized `HunkChunk`s, carrying
 * each chunk's anchor ranges (for force-mount checks) and its cumulative
 * start row (for the initial-mount seed). Chunks never span hunks — huge
 * diffs have few hunks, and keeping the `@@` head row inside its hunk's
 * first chunk stays simple. The gaps between hunks that hold removals are
 * sliced the same way, and have no head row.
 */
export const buildChunks = <Row>(
  rowsByHunk: readonly (readonly Row[])[],
  anchorsOf: (row: Row) => RowAnchors,
  removals?: ChunkRemovals<Row>,
): HunkChunk<Row>[] => {
  const chunks: HunkChunk<Row>[] = [];
  let startRow = 0;
  const slice = (allRows: readonly Row[], hunkIndex: number, gap: number | null): void => {
    let codeOffset = 0;
    chunkList(allRows, CHUNK_ROWS).forEach((rows, chunkIndex) => {
      const ranges = chunkRanges(rows.map(anchorsOf));
      let key = `${ranges.leftMin}-${ranges.leftMax}:${ranges.rightMin}-${ranges.rightMax}`;
      const removed = removals
        ? rows.map(removals.keyOf).filter((removal) => removal !== null)
        : [];
      if (removed.length > 0) {
        ranges.removals = new Set(removed);
        key += `:${removed[0]!}`;
      }
      chunks.push({
        hunkIndex,
        gap,
        head: null,
        rows,
        startRow,
        hunkOffset: chunkIndex * CHUNK_ROWS,
        codeOffset,
        ranges,
        key,
      });
      startRow += rows.length + (gap === null && chunkIndex === 0 ? 1 : 0);
      codeOffset += rows.length - removed.length;
    });
  };
  const sliceGap = (index: number): void => {
    const rows = removals?.gaps.get(index);
    if (rows) slice(rows, index, index);
  };
  rowsByHunk.forEach((rows, index) => {
    sliceGap(index);
    slice(rows, index, null);
  });
  sliceGap(rowsByHunk.length);
  return chunks;
};
