import type { CodeMove, DiffHunk, DiffLine, FileStatus, MoveLocation } from "@purr/api-types";
import { diffBlock, type Segment, type WhitespaceMarks } from "./blockDiff.ts";
import { splitPairs } from "./diff.ts";
import { frameEdges, moveFrameKey, type FrameEdge, type FrameKeys } from "./moveFrames.ts";
import { buildLaneTable, type LaneRow, type LaneTable } from "./moveLanes.ts";
import { splitLineForMove } from "./movePartial.ts";

declare module "@purr/api-types" {
  interface CodeMove {
    groupId?: string;
    groupRole?: "source" | "target";
    groupSize?: number;
  }
}

export interface MoveGroupInfo {
  groupId: string;
  groupRole: "source" | "target";
  groupSize: number;
}

/**
 * Returns the group metadata for a move if it belongs to a multi-endpoint group (fan-out copy
 * or fan-in consolidation), or null if it is an ordinary single-pair move.
 *
 * Handles both generalised group fields (groupId, groupRole, groupSize) and legacy
 * group fields, so callers work across every group shape.
 */
export function getMoveGroup(move: CodeMove): MoveGroupInfo | null {
  const groupId = move.groupId;
  const groupSize = move.groupSize;
  if (!groupId || !groupSize || groupSize <= 1) {
    return null;
  }
  const groupRole: "source" | "target" = move.groupRole ?? "source";
  return {
    groupId,
    groupRole,
    groupSize,
  };
}

/**
 * Authoritative predicate testing whether a CodeMove is part of a multi-endpoint group
 * (either 1 -> N fan-out copy group, or N -> 1 fan-in consolidation group).
 * Single-pair moves return false.
 */
export function isGroupMove(move: CodeMove): boolean {
  return getMoveGroup(move) !== null;
}

export interface AlignedLinePair {
  sourceLineNumber: number | null;
  sourceText: string | null;
  targetLineNumber: number | null;
  targetText: string | null;
  status: "unchanged" | "edited" | "added" | "deleted";
}

export interface FileMoves {
  sources: Map<number, CodeMove[]>;
  targets: Map<number, CodeMove[]>;
  sourceRangeLines: Set<number>;
  targetRangeLines: Set<number>;
  all: CodeMove[];
  /** Each end's frame edges, per rendered row; keyed by the hunks' own `DiffLine` objects. */
  frames: {
    source: ReadonlyMap<DiffLine, FrameEdge>;
    target: ReadonlyMap<DiffLine, FrameEdge>;
  };
  /**
   * The paths this file's ends of a move sit at (`null` for a side the file does not have): what
   * the rows' lane table (`laneTableFor`) tells which ends sit in this file by.
   */
  paths: { source: string | null; target: string | null };
}

const NO_PIECES: readonly never[] = Object.freeze([]);
/** No arrows: every row's pieces and crossings are empty. */
export const EMPTY_LANES: LaneTable = { pieces: () => NO_PIECES, across: () => NO_PIECES };

const EMPTY_FILE_MOVES: FileMoves = {
  sources: new Map(),
  targets: new Map(),
  sourceRangeLines: new Set(),
  targetRangeLines: new Set(),
  all: [],
  frames: { source: new Map(), target: new Map() },
  paths: { source: null, target: null },
};

/**
 * Filters and indexes moves relevant to a specific file (by path / oldPath / displayPath / status).
 * When `hunks` are provided, anchors each source move at the first `del` row in
 * `[move.source.startLine, move.source.endLine]` and each target move at the first `add` row in
 * `[move.target.startLine, move.target.endLine]` (skipping moves with no rendered changed row in
 * range). When `hunks` are omitted, groups by `source.startLine` and `target.startLine`.
 */
export const getMovesForFile = (
  moves: readonly CodeMove[] | undefined,
  path: string | null,
  oldPath?: string | null,
  displayPath?: string | null,
  status?: FileStatus | null,
  hunks?: readonly DiffHunk[] | null,
  view: "split" | "unified" = "unified",
  whitespace?: WhitespaceMarks,
): FileMoves => {
  if (!moves || moves.length === 0 || (!path && !oldPath && !displayPath)) {
    return EMPTY_FILE_MOVES;
  }

  let sourcePath: string | null = null;
  let targetPath: string | null = null;

  if (status === "added") {
    targetPath = path ?? displayPath ?? null;
  } else if (status === "removed") {
    sourcePath = oldPath ?? path ?? displayPath ?? null;
  } else {
    sourcePath = oldPath ?? path ?? displayPath ?? null;
    targetPath = path ?? displayPath ?? null;
  }

  let sources: Map<number, CodeMove[]> | null = null;
  let targets: Map<number, CodeMove[]> | null = null;
  let sourceRangeLines: Set<number> | null = null;
  let targetRangeLines: Set<number> | null = null;
  let all: CodeMove[] | null = null;
  // Each side's frame key per line, from this file's own ends only (line numbers alone could match
  // another file's): the first move holding a line keys it.
  const sourceFrameKeys = new Map<number, string>();
  const targetFrameKeys = new Map<number, string>();

  let delLinesSet: Set<number> | null = null;
  const getDelLinesSet = (): Set<number> => {
    if (delLinesSet !== null) return delLinesSet;
    delLinesSet = new Set<number>();
    if (hunks) {
      for (const hunk of hunks) {
        for (const line of hunk.lines) {
          if (line.type === "del" && line.oldNumber !== null) {
            delLinesSet.add(line.oldNumber);
          }
        }
      }
    }
    return delLinesSet;
  };

  let addLinesSet: Set<number> | null = null;
  const getAddLinesSet = (): Set<number> => {
    if (addLinesSet !== null) return addLinesSet;
    addLinesSet = new Set<number>();
    if (hunks) {
      for (const hunk of hunks) {
        for (const line of hunk.lines) {
          if (line.type === "add" && line.newNumber !== null) {
            addLinesSet.add(line.newNumber);
          }
        }
      }
    }
    return addLinesSet;
  };

  for (const move of moves) {
    let matched = false;
    if (sourcePath && move.source.path === sourcePath) {
      matched = true;
      sources ??= new Map();
      sourceRangeLines ??= new Set();
      let anchorLine: number | null = null;
      if (hunks == null) {
        anchorLine = move.source.startLine;
      } else {
        const delSet = getDelLinesSet();
        for (let l = move.source.startLine; l <= move.source.endLine; l++) {
          if (delSet.has(l)) {
            anchorLine = l;
            break;
          }
        }
      }
      if (anchorLine !== null) {
        const list = sources.get(anchorLine) ?? [];
        list.push(move);
        sources.set(anchorLine, list);
      }
      const key = moveFrameKey(move);
      for (let l = move.source.startLine; l <= move.source.endLine; l++) {
        sourceRangeLines.add(l);
        if (!sourceFrameKeys.has(l)) sourceFrameKeys.set(l, key);
      }
    }
    if (targetPath && move.target.path === targetPath) {
      matched = true;
      targets ??= new Map();
      targetRangeLines ??= new Set();
      let anchorLine: number | null = null;
      if (hunks == null) {
        anchorLine = move.target.startLine;
      } else {
        const addSet = getAddLinesSet();
        for (let l = move.target.startLine; l <= move.target.endLine; l++) {
          if (addSet.has(l)) {
            anchorLine = l;
            break;
          }
        }
      }
      if (anchorLine !== null) {
        const list = targets.get(anchorLine) ?? [];
        list.push(move);
        targets.set(anchorLine, list);
      }
      const key = moveFrameKey(move);
      for (let l = move.target.startLine; l <= move.target.endLine; l++) {
        targetRangeLines.add(l);
        if (!targetFrameKeys.has(l)) targetFrameKeys.set(l, key);
      }
    }
    if (matched) {
      all ??= [];
      all.push(move);
    }
  }

  if (!all) {
    return EMPTY_FILE_MOVES;
  }

  return {
    sources: sources ?? new Map(),
    targets: targets ?? new Map(),
    sourceRangeLines: sourceRangeLines ?? new Set(),
    targetRangeLines: targetRangeLines ?? new Set(),
    all,
    frames: framesFor(hunks, view, whitespace, sourceFrameKeys, targetFrameKeys),
    paths: { source: sourcePath, target: targetPath },
  };
};

/**
 * The arrow lanes over exactly the display rows a table renders and numbers (split: each hunk's
 * pairs; unified: each hunk's lines as `{ left: line, right: line }`), so a row's flat index `k`
 * reads its own pieces even when threads or symbol expansion splice extra rows in. Empty without
 * moves; `rows` is only called when there are some.
 */
export const laneTableFor = (
  rows: () => readonly LaneRow[],
  fileMoves: FileMoves | null | undefined,
): LaneTable =>
  fileMoves && fileMoves.all.length > 0
    ? buildLaneTable(rows(), fileMoves.all, fileMoves.paths)
    : EMPTY_LANES;

/** Frame edges for both ends, over each hunk's rows as the given view lays them out. */
const framesFor = (
  hunks: readonly DiffHunk[] | null | undefined,
  view: "split" | "unified",
  whitespace: WhitespaceMarks | undefined,
  sourceKeys: FrameKeys,
  targetKeys: FrameKeys,
): FileMoves["frames"] => {
  if (!hunks) return EMPTY_FILE_MOVES.frames;
  const rowsByHunk: (readonly LaneRow[])[] = hunks.map((hunk) =>
    view === "split"
      ? splitPairs(hunk.lines, whitespace)
      : hunk.lines.map((line) => ({ left: line, right: line })),
  );
  const column = (side: "left" | "right"): (readonly (DiffLine | null)[])[] =>
    rowsByHunk.map((rows) => rows.map((row) => row[side]));
  return {
    source: frameEdges(column("left"), "source", sourceKeys),
    target: frameEdges(column("right"), "target", targetKeys),
  };
};

export interface MoveRowLayout extends AlignedLinePair {
  sourceMarks?: readonly Segment[];
  targetMarks?: readonly Segment[];
}

export interface LayoutMoveOptions {
  whitespace?: WhitespaceMarks;
  sourceLocation?: MoveLocation;
  targetLocation?: MoveLocation;
}

/**
 * Lays out source and target lines for side-by-side move comparison using `diffBlock`
 * (the same token-stream block differ `hunkLayout` uses in `DiffPane`), so indentation
 * shifts, internal insertions/deletions, and expressions rewrapped across line breaks
 * align cleanly and share one set of intraline marks.
 */
export const layoutMoveLines = (
  sourceLines: readonly string[],
  targetLines: readonly string[],
  sourceStartLine: number,
  targetStartLine: number,
  options?: LayoutMoveOptions,
): MoveRowLayout[] => {
  const m = sourceLines.length;
  const n = targetLines.length;

  if (m === 0 && n === 0) return [];

  if (m === 0) {
    return targetLines.map((text, idx) => ({
      sourceLineNumber: null,
      sourceText: null,
      targetLineNumber: targetStartLine + idx,
      targetText: text,
      status: "added",
    }));
  }

  if (n === 0) {
    return sourceLines.map((text, idx) => ({
      sourceLineNumber: sourceStartLine + idx,
      sourceText: text,
      targetLineNumber: null,
      targetText: null,
      status: "deleted",
    }));
  }

  const whitespace: WhitespaceMarks = options?.whitespace ?? "all";
  const srcLoc = options?.sourceLocation;
  const tgtLoc = options?.targetLocation;

  const movedSrcLines =
    srcLoc && (srcLoc.startColumn !== undefined || srcLoc.endColumn !== undefined)
      ? sourceLines.map((line, i) => splitLineForMove(line, sourceStartLine + i, srcLoc).moved)
      : sourceLines;
  const movedTgtLines =
    tgtLoc && (tgtLoc.startColumn !== undefined || tgtLoc.endColumn !== undefined)
      ? targetLines.map((line, j) => splitLineForMove(line, targetStartLine + j, tgtLoc).moved)
      : targetLines;

  const block = diffBlock(movedSrcLines, movedTgtLines, { whitespace });
  const rows: MoveRowLayout[] = [];

  for (const [o, k] of block.rows) {
    if (o === null && k !== null) {
      const tMarks = block.newMarks[k] ?? [];
      rows.push({
        sourceLineNumber: null,
        sourceText: null,
        targetLineNumber: targetStartLine + k,
        targetText: targetLines[k]!,
        status: "added",
        ...(tMarks.length > 0 ? { targetMarks: tMarks } : {}),
      });
    } else if (o !== null && k === null) {
      const sMarks = block.oldMarks[o] ?? [];
      rows.push({
        sourceLineNumber: sourceStartLine + o,
        sourceText: sourceLines[o]!,
        targetLineNumber: null,
        targetText: null,
        status: "deleted",
        ...(sMarks.length > 0 ? { sourceMarks: sMarks } : {}),
      });
    } else if (o !== null && k !== null) {
      const sText = sourceLines[o]!;
      const tText = targetLines[k]!;
      const sMoved = movedSrcLines[o]!;
      const tMoved = movedTgtLines[k]!;
      const sMarks = block.oldMarks[o] ?? [];
      const tMarks = block.newMarks[k] ?? [];

      const isUnchanged =
        sMoved === tMoved ||
        (whitespace === "none" &&
          sMarks.length === 0 &&
          tMarks.length === 0 &&
          sMoved.trim().replace(/\s+/g, " ") === tMoved.trim().replace(/\s+/g, " "));

      rows.push({
        sourceLineNumber: sourceStartLine + o,
        sourceText: sText,
        targetLineNumber: targetStartLine + k,
        targetText: tText,
        status: isUnchanged ? "unchanged" : "edited",
        ...(!isUnchanged && sMarks.length > 0 ? { sourceMarks: sMarks } : {}),
        ...(!isUnchanged && tMarks.length > 0 ? { targetMarks: tMarks } : {}),
      });
    }
  }

  return rows;
};

/**
 * Aligns source and target lines for side-by-side move comparison with real line numbers,
 * insertion-aware spacing, and status distinction (unchanged, edited, added, deleted).
 */
export const alignMoveLines = (
  sourceLines: readonly string[],
  targetLines: readonly string[],
  sourceStartLine: number,
  targetStartLine: number,
  options?: LayoutMoveOptions,
): AlignedLinePair[] =>
  layoutMoveLines(sourceLines, targetLines, sourceStartLine, targetStartLine, options).map(
    ({ sourceLineNumber, sourceText, targetLineNumber, targetText, status }) => ({
      sourceLineNumber,
      sourceText,
      targetLineNumber,
      targetText,
      status,
    }),
  );
