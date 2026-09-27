// Large-diff policy (feature: large-file perf): the thresholds and
// classification behind GitHub-style progressive disclosure of big diffs.
//
// Measured on PR #1's pnpm-lock.yaml inflated to 20k lines (4x CPU throttle,
// production build): rendering every row eagerly froze the main thread for
// ~16s on open (hljs ≈ 0.09ms/line unthrottled — ~7s of that — the rest React
// element creation + 20k <tr> DOM build), and every focus click re-rendered
// all rows for ~9.6s. Hence three tiers:
//
//  1. Files whose diff churn exceeds `COLLAPSE_LINES` — or that are
//     `generated` (lockfiles, bundles; `FileView.generated`) — render
//     COLLAPSED: a summary bar with a "Load diff" button, like GitHub's
//     "Large diffs are not rendered by default". Loading is per-file,
//     per-PR-tab session state (`loadedLargeDiffs` in the store).
//  2. Loaded diffs above `PLAIN_RENDER_LINES` rendered lines skip syntax
//     highlighting and intraline marks (plain escaped text) — hljs is pure
//     per-line overhead at that size and the highlight is unreadable noise in
//     a 5k-line lockfile anyway.
//  3. The same huge-diff class renders its rows in windowed chunks (see
//     `DiffPane`'s row chunking) so the initial DOM stays small.

import type { DiffFile, DiffHunk } from "@purr/api-types";

/**
 * A file whose diff churn (additions + deletions) exceeds this renders
 * collapsed by default. Mirrors GitHub's ~400-line "Large diffs are not
 * rendered by default" cutoff. Churn comes from `FileView`, so the decision
 * needs no diff fetch.
 */
export const COLLAPSE_LINES = 400;

/**
 * Above this many RENDERED diff lines (changed + context, from the fetched
 * hunks), highlighting is disabled: hljs costs ~0.09ms/line, so this cap
 * keeps the highlight pass under ~0.5s on an unthrottled machine.
 */
export const PLAIN_RENDER_LINES = 5000;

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

/** Total rendered diff lines (changed + context) across a file's hunks. */
export const diffLineCount = (file: Pick<DiffFile, "hunks">): number =>
  file.hunks.reduce((total, hunk) => total + hunk.lines.length, 0);

/** Whether a loaded diff of `renderedLines` lines renders without highlighting. */
export const renderPlain = (renderedLines: number): boolean => renderedLines > PLAIN_RENDER_LINES;

/**
 * Above this many RENDERED diff lines (changed + context), rows are rendered
 * in windowed (CHUNK_ROWS) chunks so the initial DOM stays small and scrolling stays snappy.
 */
export const WINDOWED_RENDER_LINES = 800;

/** Whether a loaded diff of `renderedLines` lines renders in windowed chunks. */
export const renderWindowed = (renderedLines: number): boolean =>
  renderedLines > WINDOWED_RENDER_LINES;

/* --------------------------------------------------------- row windowing */

// The same huge-diff class that renders plain also renders WINDOWED: rows are
// grouped into fixed-size <tbody> chunks, and only chunks near the viewport
// (or force-mounted by a focus/flash/composer/note-form target inside them)
// render real rows — the rest are single fixed-height placeholder rows, the
// FolderDiff section-virtualizer pattern applied within one file. Measured
// with collapse + plain rendering alone, a loaded 20k-line diff still blocked
// the main thread ~10.6s on load and ~0.6s per focus click (4x CPU throttle)
// purely on React element creation, 20k-<tr> DOM build, and layout over a
// ~400k-px table; windowing bounds all of those by the mounted chunk count.
// Chunks mount permanently (never back to placeholder): composer/editor
// drafts live in uncontrolled textareas inside them, and unmounting would
// discard those (same reason FolderDiff pins its editing sections).

/** Rows per windowed chunk: one chunk mounting must stay well under a frame
 * budget-ish block (~200 plain rows ≈ 100ms at 4x throttle). */
export const CHUNK_ROWS = 200;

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
  ranges: ChunkRanges;
  /**
   * The chunk's React key: the lines it covers. A chunk's mounted state is
   * permanent, so a key by position would hand it to whichever chunk takes
   * that slot when the chunking changes (a context switch turns one chunk per
   * small hunk into 200-row slices), mounting rows nowhere near the viewport.
   */
  key: string;
}

/**
 * Slices every hunk's rows into `CHUNK_ROWS`-sized `HunkChunk`s, carrying
 * each chunk's anchor ranges (for force-mount checks) and its cumulative
 * start row (for the initial-mount seed). Chunks never span hunks — huge
 * diffs have few hunks, and keeping the `@@` head row inside its hunk's
 * first chunk stays simple.
 */
export const buildChunks = <Row>(
  rowsByHunk: readonly Row[][],
  anchorsOf: (row: Row) => RowAnchors,
): HunkChunk<Row>[] => {
  const chunks: HunkChunk<Row>[] = [];
  let startRow = 0;
  rowsByHunk.forEach((hunkRows, hunkIndex) => {
    chunkList(hunkRows, CHUNK_ROWS).forEach((rows, chunkIndex) => {
      const ranges = chunkRanges(rows.map(anchorsOf));
      chunks.push({
        hunkIndex,
        head: null,
        rows,
        startRow,
        ranges,
        key: `${ranges.leftMin}-${ranges.leftMax}:${ranges.rightMin}-${ranges.rightMax}`,
      });
      startRow += rows.length + (chunkIndex === 0 ? 1 : 0);
    });
  });
  return chunks;
};
