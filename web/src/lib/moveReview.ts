import type {
  CodeMove,
  FileView,
  MarkBatchResponse,
  MarkChange,
  MarksPayload,
  Side,
} from "@purr/api-types";
import * as actions from "../actions.ts";
import { filesInScope } from "./files.ts";
import { getMoveGroup } from "./movedCode.ts";
import type { SessionWithRanges } from "./scope.ts";

export interface SideCoverageInfo {
  path: string;
  canonicalPath: string;
  oldPath: string | null;
  isFileReviewed: boolean;
  coveredLines: Set<number>;
  totalLines: number;
  coveredCount: number;
}

export interface MoveCoverageInfo {
  source: SideCoverageInfo;
  target: SideCoverageInfo;
  sources?: SideCoverageInfo[];
  targets?: SideCoverageInfo[];
  totalLines: number;
  totalCovered: number;
  state: "checked" | "partial" | "unchecked";
}

/**
 * Resolves a file in the session matching path either by current path or renamed oldPath.
 */
export const resolveCanonicalFile = (
  session: SessionWithRanges | undefined,
  scope: string,
  path: string,
): FileView | null => {
  if (!session || !path) return null;
  const files = filesInScope(session, scope);
  return files.find((f) => f.path === path || f.oldPath === path) ?? null;
};

/**
 * Calculates covered lines and review status for one side of a move comparison.
 * Inherits whole-file approval if the file is marked reviewed.
 */
export const getSideCoverage = (
  session: SessionWithRanges | undefined,
  marks: MarksPayload | undefined,
  scope: string,
  path: string,
  side: Side,
  startLine: number,
  endLine: number,
  startColumn?: number,
  endColumn?: number,
): SideCoverageInfo => {
  const file = resolveCanonicalFile(session, scope, path);
  const canonicalPath = file?.path ?? path;
  const oldPath = file?.oldPath ?? null;
  const isFileReviewed = file?.reviewed ?? false;

  const effectiveStart = startLine + (startColumn !== undefined ? 1 : 0);
  const effectiveEnd = endLine - (endColumn !== undefined ? 1 : 0);
  const totalLines = Math.max(0, effectiveEnd - effectiveStart + 1);
  const coveredLines = new Set<number>();

  if (totalLines > 0) {
    if (isFileReviewed) {
      for (let l = effectiveStart; l <= effectiveEnd; l++) {
        coveredLines.add(l);
      }
    } else if (marks?.coverage) {
      const fileCov =
        marks.coverage[canonicalPath] ??
        (oldPath ? marks.coverage[oldPath] : undefined) ??
        marks.coverage[path];

      if (fileCov) {
        const lineList = side === "RIGHT" ? fileCov.newLines : fileCov.oldLines;
        if (lineList) {
          for (const l of lineList) {
            if (l >= effectiveStart && l <= effectiveEnd) {
              coveredLines.add(l);
            }
          }
        }
      }
    }
  }

  return {
    path,
    canonicalPath,
    oldPath,
    isFileReviewed,
    coveredLines,
    totalLines,
    coveredCount: coveredLines.size,
  };
};

/**
 * Derives aggregate tri-state coverage for a code move comparison or copy group.
 * For copy groups (1 -> N, groupSize > 1), review is group-level:
 * incorporates source and all destination endpoints into total lines, total covered,
 * and checked/partial/unchecked state.
 */
export const deriveMoveCoverage = (
  move: CodeMove,
  session: SessionWithRanges | undefined,
  marks: MarksPayload | undefined,
  scope: string,
  allMoves?: readonly CodeMove[],
): MoveCoverageInfo => {
  const group = getMoveGroup(move);
  const groupMoves =
    group && allMoves ? allMoves.filter((m) => getMoveGroup(m)?.groupId === group.groupId) : [move];

  // Collect unique source endpoints across all pairs in the group
  const uniqueSourcesMap = new Map<string, typeof move.source>();
  for (const m of groupMoves) {
    const key = `${m.source.path}:${m.source.startLine}–${m.source.endLine}:${m.source.startColumn ?? ""}:${m.source.endColumn ?? ""}`;
    if (!uniqueSourcesMap.has(key)) {
      uniqueSourcesMap.set(key, m.source);
    }
  }

  // Collect unique target endpoints across all pairs in the group
  const uniqueTargetsMap = new Map<string, typeof move.target>();
  for (const m of groupMoves) {
    const key = `${m.target.path}:${m.target.startLine}–${m.target.endLine}:${m.target.startColumn ?? ""}:${m.target.endColumn ?? ""}`;
    if (!uniqueTargetsMap.has(key)) {
      uniqueTargetsMap.set(key, m.target);
    }
  }

  const sources = Array.from(uniqueSourcesMap.values()).map((src) =>
    getSideCoverage(
      session,
      marks,
      scope,
      src.path,
      "LEFT",
      src.startLine,
      src.endLine,
      src.startColumn,
      src.endColumn,
    ),
  );

  const targets = Array.from(uniqueTargetsMap.values()).map((tgt) =>
    getSideCoverage(
      session,
      marks,
      scope,
      tgt.path,
      "RIGHT",
      tgt.startLine,
      tgt.endLine,
      tgt.startColumn,
      tgt.endColumn,
    ),
  );

  const source =
    sources.find((s) => s.path === move.source.path) ??
    sources[0] ??
    getSideCoverage(
      session,
      marks,
      scope,
      move.source.path,
      "LEFT",
      move.source.startLine,
      move.source.endLine,
      move.source.startColumn,
      move.source.endColumn,
    );

  const target =
    targets.find((t) => t.path === move.target.path) ??
    targets[0] ??
    getSideCoverage(
      session,
      marks,
      scope,
      move.target.path,
      "RIGHT",
      move.target.startLine,
      move.target.endLine,
      move.target.startColumn,
      move.target.endColumn,
    );

  const totalLines =
    sources.reduce((sum, s) => sum + s.totalLines, 0) +
    targets.reduce((sum, t) => sum + t.totalLines, 0);
  const totalCovered =
    sources.reduce((sum, s) => sum + s.coveredCount, 0) +
    targets.reduce((sum, t) => sum + t.coveredCount, 0);

  let state: "checked" | "partial" | "unchecked" = "unchecked";
  if (totalLines > 0 && totalCovered === totalLines) {
    state = "checked";
  } else if (totalCovered > 0) {
    state = "partial";
  }

  return {
    source,
    target,
    sources: group !== null ? sources : undefined,
    targets: group !== null ? targets : undefined,
    totalLines,
    totalCovered,
    state,
  };
};

/**
 * Generates atomic batch mark changes across all unique endpoints for a code move
 * or multi-endpoint group (fan-out copy group or fan-in consolidation group).
 */
export const createBothSidesMarkChanges = (
  coverage: MoveCoverageInfo,
  move: CodeMove,
  on: boolean,
  allMoves?: readonly CodeMove[],
): MarkChange[] => {
  const group = getMoveGroup(move);
  const groupMoves =
    group && allMoves ? allMoves.filter((m) => getMoveGroup(m)?.groupId === group.groupId) : [move];

  const changes: MarkChange[] = [];

  // Collect unique source endpoints
  const uniqueSourcesMap = new Map<string, typeof move.source>();
  for (const m of groupMoves) {
    const key = `${m.source.path}:${m.source.startLine}–${m.source.endLine}`;
    if (!uniqueSourcesMap.has(key)) {
      uniqueSourcesMap.set(key, m.source);
    }
  }

  // Collect unique target endpoints
  const uniqueTargetsMap = new Map<string, typeof move.target>();
  for (const m of groupMoves) {
    const key = `${m.target.path}:${m.target.startLine}–${m.target.endLine}`;
    if (!uniqueTargetsMap.has(key)) {
      uniqueTargetsMap.set(key, m.target);
    }
  }

  for (const src of uniqueSourcesMap.values()) {
    const srcStart = src.startLine + (src.startColumn !== undefined ? 1 : 0);
    const srcEnd = src.endLine - (src.endColumn !== undefined ? 1 : 0);
    if (srcEnd >= srcStart) {
      const srcCov = coverage.sources?.find((s) => s.path === src.path);
      const srcPath =
        srcCov?.canonicalPath ??
        (src.path === move.source.path ? coverage.source.canonicalPath : src.path);
      changes.push({
        path: srcPath,
        side: "LEFT",
        start: srcStart,
        end: srcEnd,
        on,
      });
    }
  }

  for (const tgt of uniqueTargetsMap.values()) {
    const tgtStart = tgt.startLine + (tgt.startColumn !== undefined ? 1 : 0);
    const tgtEnd = tgt.endLine - (tgt.endColumn !== undefined ? 1 : 0);
    if (tgtEnd >= tgtStart) {
      const targetCov = coverage.targets?.find((t) => t.path === tgt.path);
      const targetPath =
        targetCov?.canonicalPath ??
        (tgt.path === move.target.path ? coverage.target.canonicalPath : tgt.path);
      changes.push({
        path: targetPath,
        side: "RIGHT",
        start: tgtStart,
        end: tgtEnd,
        on,
      });
    }
  }

  return changes;
};

/**
 * Marks or unmarks a code move or copy group atomically at pinned revisions.
 */
export const markBothSidesReviewed = async (options: {
  move: CodeMove;
  session: SessionWithRanges | undefined;
  marks: MarksPayload | undefined;
  scope: string;
  expectedBase?: string;
  expectedHead?: string;
  allMoves?: readonly CodeMove[];
}): Promise<MarkBatchResponse | undefined> => {
  const coverage = deriveMoveCoverage(
    options.move,
    options.session,
    options.marks,
    options.scope,
    options.allMoves,
  );
  if (coverage.totalLines === 0) return undefined;
  const nextOn = coverage.state !== "checked";
  const changes = createBothSidesMarkChanges(coverage, options.move, nextOn, options.allMoves);
  if (changes.length === 0) return undefined;

  return actions.batchSetMarks(changes, {
    expectedBase: options.expectedBase,
    expectedHead: options.expectedHead,
  });
};

/**
 * Toggles an individual line or shift-click range on one side of a move comparison independently.
 * Does not mirror to the other side.
 */
export const toggleMoveSideLineMark = async (options: {
  path: string;
  side: Side;
  line: number;
  shiftKey?: boolean;
  anchorLine?: number | null;
  isCovered: boolean;
  expectedBase?: string;
  expectedHead?: string;
}): Promise<MarkBatchResponse | undefined> => {
  const { path, side, line, shiftKey, anchorLine, isCovered, expectedBase, expectedHead } = options;

  let start = line;
  let end = line;
  if (shiftKey && typeof anchorLine === "number") {
    start = Math.min(anchorLine, line);
    end = Math.max(anchorLine, line);
  }

  const on = !isCovered;
  const changes: MarkChange[] = [{ path, side, start, end, on }];
  return actions.batchSetMarks(changes, { expectedBase, expectedHead });
};
