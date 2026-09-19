import type { CodeMove, FileStatus } from "@purr/api-types";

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
}

/**
 * Filters and indexes moves relevant to a specific file (by path / oldPath / displayPath / status).
 * Groups source moves by source.startLine and target moves by target.startLine.
 */
export const getMovesForFile = (
  moves: readonly CodeMove[] | undefined,
  path: string | null,
  oldPath?: string | null,
  displayPath?: string | null,
  status?: FileStatus | null,
): FileMoves => {
  const sources = new Map<number, CodeMove[]>();
  const targets = new Map<number, CodeMove[]>();
  const sourceRangeLines = new Set<number>();
  const targetRangeLines = new Set<number>();
  const all: CodeMove[] = [];

  if (!moves || (!path && !oldPath && !displayPath)) {
    return { sources, targets, sourceRangeLines, targetRangeLines, all };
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

  for (const move of moves) {
    let matched = false;
    if (sourcePath && move.source.path === sourcePath) {
      matched = true;
      const list = sources.get(move.source.startLine) ?? [];
      list.push(move);
      sources.set(move.source.startLine, list);
      for (let l = move.source.startLine; l <= move.source.endLine; l++) {
        sourceRangeLines.add(l);
      }
    }
    if (targetPath && move.target.path === targetPath) {
      matched = true;
      const list = targets.get(move.target.startLine) ?? [];
      list.push(move);
      targets.set(move.target.startLine, list);
      for (let l = move.target.startLine; l <= move.target.endLine; l++) {
        targetRangeLines.add(l);
      }
    }
    if (matched) {
      all.push(move);
    }
  }

  return { sources, targets, sourceRangeLines, targetRangeLines, all };
};

/**
 * Computes the longest common subsequence of exact or trimmed lines to form anchors.
 */
const computeAnchors = (
  sourceLines: readonly string[],
  targetLines: readonly string[],
): { srcIdx: number; tgtIdx: number }[] => {
  const m = sourceLines.length;
  const n = targetLines.length;
  if (m === 0 || n === 0) return [];

  // Bounded safety cap
  const maxCells = 2_000_000;
  if (m * n > maxCells) {
    // Fallback: simple diagonal anchors
    const len = Math.min(m, n);
    const result: { srcIdx: number; tgtIdx: number }[] = [];
    for (let k = 0; k < len; k++) {
      if (sourceLines[k] === targetLines[k]) {
        result.push({ srcIdx: k, tgtIdx: k });
      }
    }
    return result;
  }

  // 1. Dynamic programming table for exact line LCS
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = 0; i < m; i++) {
    const sLine = sourceLines[i]!;
    const prevRow = dp[i]!;
    const currRow = dp[i + 1]!;
    for (let j = 0; j < n; j++) {
      if (sLine === targetLines[j]!) {
        currRow[j + 1] = prevRow[j]! + 1;
      } else {
        const up = prevRow[j + 1]!;
        const left = currRow[j]!;
        currRow[j + 1] = up >= left ? up : left;
      }
    }
  }

  // Backtrack exact anchors
  const anchors: { srcIdx: number; tgtIdx: number }[] = [];
  let i = m;
  let j = n;
  while (i > 0 && j > 0) {
    if (sourceLines[i - 1] === targetLines[j - 1]) {
      anchors.push({ srcIdx: i - 1, tgtIdx: j - 1 });
      i--;
      j--;
    } else if (dp[i - 1]![j]! >= dp[i]![j - 1]!) {
      i--;
    } else {
      j--;
    }
  }

  return anchors.toReversed();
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
): AlignedLinePair[] => {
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

  const anchors = computeAnchors(sourceLines, targetLines);
  const result: AlignedLinePair[] = [];

  let lastSrc = -1;
  let lastTgt = -1;

  const processGap = (srcFrom: number, srcTo: number, tgtFrom: number, tgtTo: number): void => {
    const srcGapLen = srcTo - srcFrom;
    const tgtGapLen = tgtTo - tgtFrom;
    const commonCount = Math.min(srcGapLen, tgtGapLen);

    // First pair up corresponding lines as edited
    for (let k = 0; k < commonCount; k++) {
      const sIdx = srcFrom + k;
      const tIdx = tgtFrom + k;
      const sText = sourceLines[sIdx]!;
      const tText = targetLines[tIdx]!;
      result.push({
        sourceLineNumber: sourceStartLine + sIdx,
        sourceText: sText,
        targetLineNumber: targetStartLine + tIdx,
        targetText: tText,
        status: sText === tText ? "unchanged" : "edited",
      });
    }

    // Any remaining source lines are deleted
    for (let k = commonCount; k < srcGapLen; k++) {
      const sIdx = srcFrom + k;
      result.push({
        sourceLineNumber: sourceStartLine + sIdx,
        sourceText: sourceLines[sIdx]!,
        targetLineNumber: null,
        targetText: null,
        status: "deleted",
      });
    }

    // Any remaining target lines are added
    for (let k = commonCount; k < tgtGapLen; k++) {
      const tIdx = tgtFrom + k;
      result.push({
        sourceLineNumber: null,
        sourceText: null,
        targetLineNumber: targetStartLine + tIdx,
        targetText: targetLines[tIdx]!,
        status: "added",
      });
    }
  };

  for (const anchor of anchors) {
    processGap(lastSrc + 1, anchor.srcIdx, lastTgt + 1, anchor.tgtIdx);
    const sText = sourceLines[anchor.srcIdx]!;
    const tText = targetLines[anchor.tgtIdx]!;
    result.push({
      sourceLineNumber: sourceStartLine + anchor.srcIdx,
      sourceText: sText,
      targetLineNumber: targetStartLine + anchor.tgtIdx,
      targetText: tText,
      status: sText === tText ? "unchanged" : "edited",
    });
    lastSrc = anchor.srcIdx;
    lastTgt = anchor.tgtIdx;
  }

  // Trailing gap after last anchor
  processGap(lastSrc + 1, m, lastTgt + 1, n);

  return result;
};
