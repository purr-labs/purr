// Line-level review marks data model, interval algebra, projection, and rollup.

import { randomUUID } from "node:crypto";
import type {
  DiffFile,
  FileCoveragePayload,
  LineMapHunk,
  LineMapPayload,
  Mark,
  Side,
} from "@purr/api-types";
import * as git from "./git.ts";
import * as review from "./review.ts";
import { parseRangeScope, parseSinceScope, type CommitRange } from "./range.ts";
import type { Session } from "./review.ts";
import { ABSENT_BLOB, type ReviewState } from "./state.ts";

/* ---------------------------------------------------------------- interval algebra */

export type LineInterval = [number, number] | readonly [number, number];

/**
 * Merges a list of 1-based inclusive intervals, sorting and collapsing
 * overlapping and directly adjacent ranges (e.g. [1, 3] and [4, 5] -> [1, 5]).
 */
export const mergeIntervals = (intervals: readonly LineInterval[]): [number, number][] => {
  if (intervals.length === 0) return [];
  const sorted = intervals.toSorted((a, b) => a[0] - b[0] || a[1] - b[1]);
  const result: [number, number][] = [];
  let current: [number, number] = [sorted[0]![0], sorted[0]![1]];

  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    if (next[0] <= current[1] + 1) {
      current[1] = Math.max(current[1], next[1]);
    } else {
      result.push(current);
      current = [next[0], next[1]];
    }
  }
  result.push(current);
  return result;
};

/** Adds a single inclusive interval into an existing set of intervals. */
export const addInterval = (
  intervals: readonly LineInterval[],
  range: LineInterval,
): [number, number][] => mergeIntervals([...intervals, range]);

/**
 * Subtracts an inclusive interval [removeStart, removeEnd] from a list of intervals.
 * Handles exact matches, splits (punching a hole), and truncation from either side.
 */
export const subtractInterval = (
  intervals: readonly LineInterval[],
  remove: LineInterval,
): [number, number][] => {
  const [remStart, remEnd] = remove;
  const result: [number, number][] = [];

  for (const [start, end] of intervals) {
    if (end < remStart || start > remEnd) {
      // Completely disjoint
      result.push([start, end]);
    } else if (start >= remStart && end <= remEnd) {
      // Completely covered - drop
      continue;
    } else if (start < remStart && end <= remEnd) {
      // Overlaps end of interval
      result.push([start, remStart - 1]);
    } else if (start >= remStart && end > remEnd) {
      // Overlaps start of interval
      result.push([remEnd + 1, end]);
    } else {
      // rem is strictly inside [start, end] - split into two
      result.push([start, remStart - 1]);
      result.push([remEnd + 1, end]);
    }
  }
  return mergeIntervals(result);
};

/** Converts a set/iterable of individual line numbers into sorted disjoint intervals. */
export const setToIntervals = (lines: Iterable<number>): [number, number][] => {
  const sorted = Array.from(new Set(lines)).toSorted((a, b) => a - b);
  if (sorted.length === 0) return [];
  const intervals: [number, number][] = [];
  let start = sorted[0]!;
  let end = start;

  for (let i = 1; i < sorted.length; i++) {
    const line = sorted[i]!;
    if (line === end + 1) {
      end = line;
    } else {
      intervals.push([start, end]);
      start = line;
      end = line;
    }
  }
  intervals.push([start, end]);
  return intervals;
};

/* ----------------------------------------------------------------- line map helper */

/**
 * Maps a single 1-based line from `from` blob to `to` blob using -U0 hunks.
 * Pure; mirrors web/src/lib/lineMap.ts mapLine.
 */
export const mapLine = (hunks: readonly LineMapHunk[], line: number): number | null => {
  let delta = 0;
  for (const hunk of hunks) {
    if (hunk.fromCount === 0) {
      if (line <= hunk.fromStart) return line + delta;
    } else {
      if (line < hunk.fromStart) return line + delta;
      if (line < hunk.fromStart + hunk.fromCount) return null;
    }
    delta += hunk.toCount - hunk.fromCount;
  }
  return line + delta;
};

/* ---------------------------------------------------------------- line map caching */

const blobLineMapCache = new WeakMap<Session, Map<string, LineMapPayload>>();
const diffAttrForcesTextCache = new WeakMap<Session, Map<string, boolean>>();

const checkAttrForcesText = (session: Session, path: string): boolean => {
  if (!session.dir) return false;
  let cache = diffAttrForcesTextCache.get(session);
  if (!cache) {
    cache = new Map<string, boolean>();
    diffAttrForcesTextCache.set(session, cache);
  }
  let forced = cache.get(path);
  if (forced === undefined) {
    forced = git.diffAttrForcesText(path, session.dir);
    cache.set(path, forced);
  }
  return forced;
};

export const getBlobLineMap = (
  session: Session,
  fromBlob: string,
  toBlob: string,
  path?: string,
  customLineMap?: (from: string, to: string) => LineMapPayload,
): LineMapPayload => {
  if (customLineMap) return customLineMap(fromBlob, toBlob);
  if (fromBlob === ABSENT_BLOB || toBlob === ABSENT_BLOB) return { status: "absent", hunks: [] };
  if (fromBlob === toBlob) return { status: "same", hunks: [] };

  let cache = blobLineMapCache.get(session);
  if (!cache) {
    cache = new Map<string, LineMapPayload>();
    blobLineMapCache.set(session, cache);
  }
  const key = `${fromBlob}\x1f${toBlob}\x1f${path ?? ""}`;
  const existing = cache.get(key);
  if (existing) return existing;

  const forcedText = path ? checkAttrForcesText(session, path) : false;
  const result = git.lineMapBlobs(fromBlob, toBlob, session.dir, forcedText);
  cache.set(key, result);
  return result;
};

/* --------------------------------------------------------------- rename lineage */

export interface RenameLineage {
  find: (path: string) => string;
}

const sessionLineageCache = new WeakMap<Session, RenameLineage>();

export const buildRenameLineage = (
  session: Session,
  diffFiles?: readonly { path?: string | null; oldPath?: string | null }[],
): RenameLineage => {
  if (!diffFiles && sessionLineageCache.has(session)) {
    return sessionLineageCache.get(session)!;
  }

  const parent = new Map<string, string>();
  const find = (p: string): string => {
    if (!p) return "";
    if (!parent.has(p)) parent.set(p, p);
    if (parent.get(p) !== p) parent.set(p, find(parent.get(p)!));
    return parent.get(p)!;
  };
  const union = (p1: string, p2: string): void => {
    if (!p1 || !p2) return;
    const r1 = find(p1);
    const r2 = find(p2);
    if (r1 !== r2) parent.set(r1, r2);
  };

  if (diffFiles) {
    for (const f of diffFiles) {
      if (f.oldPath && f.path) union(f.path, f.oldPath);
    }
  }

  if (session.dir) {
    try {
      const hFiles = review.headShape(session).files;
      for (const f of hFiles) {
        if (f.oldPath) union(f.path, f.oldPath);
      }
    } catch {
      // Test fixture or shallow fallback
    }

    try {
      const cShapes = review.commitShapes(session);
      for (const cs of cShapes) {
        for (const f of cs.files) {
          if (f.oldPath) union(f.path, f.oldPath);
        }
      }
    } catch {
      // Test fixture or shallow fallback
    }
  }

  const lineage: RenameLineage = { find };
  if (!diffFiles) {
    sessionLineageCache.set(session, lineage);
  }
  return lineage;
};

/* ------------------------------------------------------------- mark mutations */

export interface SideChange {
  side: Side;
  start: number;
  end: number;
  on: boolean;
}

/**
 * Applies a batch of changes to marks for a specific (oldBlob, newBlob) pair.
 * Normalizes coverage independently per side, merging adjacent/overlapping ranges
 * without filling gaps. Deletes the old marks and writes remaining sub-ranges as new one-sided marks.
 */
export const updateMarksForBlobPair = (
  state: ReviewState,
  {
    oldBlob,
    newBlob,
    changes,
    markedAt,
    path,
  }: {
    oldBlob: string;
    newBlob: string;
    changes: SideChange[];
    markedAt: string;
    path?: string;
  },
  lineage?: RenameLineage,
  session?: Session,
): void => {
  state.marks ??= [];
  const targetLineage = path && lineage ? lineage.find(path) : path;

  // Match only marks belonging to THIS file's lineage
  const isMatch = (m: Mark): boolean => {
    if (m.oldBlob !== oldBlob || m.newBlob !== newBlob) return false;
    if (!targetLineage || !m.path) return true;
    const mLineage = lineage ? lineage.find(m.path) : m.path;
    return mLineage === targetLineage;
  };

  const matchingMarks = state.marks.filter(isMatch);

  let leftIntervals: LineInterval[] = [];
  let rightIntervals: LineInterval[] = [];

  for (const m of matchingMarks) {
    if (m.oldRange) leftIntervals.push(m.oldRange);
    if (m.newRange) rightIntervals.push(m.newRange);
  }
  leftIntervals = mergeIntervals(leftIntervals);
  rightIntervals = mergeIntervals(rightIntervals);

  // 2. Apply side changes
  for (const ch of changes) {
    const range: LineInterval = [ch.start, ch.end];
    if (ch.side === "LEFT") {
      leftIntervals = ch.on
        ? addInterval(leftIntervals, range)
        : subtractInterval(leftIntervals, range);
    } else {
      rightIntervals = ch.on
        ? addInterval(rightIntervals, range)
        : subtractInterval(rightIntervals, range);
    }
  }

  // 3. Remove old marks matching this file's lineage
  state.marks = state.marks.filter((m) => !isMatch(m));

  // Also punch holes in any other marks belonging to this file's lineage that share the same blob
  for (const ch of changes) {
    if (ch.on) continue;
    const range: LineInterval = [ch.start, ch.end];

    state.marks = state.marks.flatMap((m) => {
      if (!targetLineage || !m.path) return [m];
      const mLineage = lineage ? lineage.find(m.path) : m.path;
      if (mLineage !== targetLineage) return [m];

      if (ch.side === "RIGHT" && m.newRange !== null) {
        if (m.newBlob === newBlob) {
          const remaining = subtractInterval([m.newRange], range);
          return remaining.map((r) => ({
            ...m,
            id: randomUUID(),
            newRange: r,
          }));
        } else if (session && m.newBlob !== ABSENT_BLOB && newBlob !== ABSENT_BLOB) {
          const lm = getBlobLineMap(session, m.newBlob, newBlob, path);
          if (lm.status === "same") {
            const remaining = subtractInterval([m.newRange], range);
            return remaining.map((r) => ({
              ...m,
              id: randomUUID(),
              newRange: r,
            }));
          } else if (lm.status === "mapped") {
            const linesToSubtract: number[] = [];
            for (let l = m.newRange[0]; l <= m.newRange[1]; l++) {
              const mapped = mapLine(lm.hunks, l);
              if (mapped !== null && mapped >= ch.start && mapped <= ch.end) {
                linesToSubtract.push(l);
              }
            }
            if (linesToSubtract.length > 0) {
              const subIntervals = setToIntervals(linesToSubtract);
              let rem = [m.newRange];
              for (const sub of subIntervals) {
                rem = subtractInterval(rem, sub);
              }
              return rem.map((r) => ({
                ...m,
                id: randomUUID(),
                newRange: r,
              }));
            }
          }
        }
      }

      if (ch.side === "LEFT" && m.oldRange !== null) {
        if (m.oldBlob === oldBlob) {
          const remaining = subtractInterval([m.oldRange], range);
          return remaining.map((r) => ({
            ...m,
            id: randomUUID(),
            oldRange: r,
          }));
        } else if (session && m.oldBlob !== ABSENT_BLOB && oldBlob !== ABSENT_BLOB) {
          const lm = getBlobLineMap(session, m.oldBlob, oldBlob, path);
          if (lm.status === "same") {
            const remaining = subtractInterval([m.oldRange], range);
            return remaining.map((r) => ({
              ...m,
              id: randomUUID(),
              oldRange: r,
            }));
          } else if (lm.status === "mapped") {
            const linesToSubtract: number[] = [];
            for (let l = m.oldRange[0]; l <= m.oldRange[1]; l++) {
              const mapped = mapLine(lm.hunks, l);
              if (mapped !== null && mapped >= ch.start && mapped <= ch.end) {
                linesToSubtract.push(l);
              }
            }
            if (linesToSubtract.length > 0) {
              const subIntervals = setToIntervals(linesToSubtract);
              let rem = [m.oldRange];
              for (const sub of subIntervals) {
                rem = subtractInterval(rem, sub);
              }
              return rem.map((r) => ({
                ...m,
                id: randomUUID(),
                oldRange: r,
              }));
            }
          }
        }
      }

      return [m];
    });
  }

  // 4. Write remaining coverage as new one-sided marks
  for (const range of leftIntervals) {
    state.marks.push({
      id: randomUUID(),
      oldBlob,
      newBlob,
      oldRange: [range[0], range[1]],
      newRange: null,
      markedAt,
      path,
    });
  }
  for (const range of rightIntervals) {
    state.marks.push({
      id: randomUUID(),
      oldBlob,
      newBlob,
      oldRange: null,
      newRange: [range[0], range[1]],
      markedAt,
      path,
    });
  }
};

/**
 * Deletes a file's marks contributing coverage in the scope.
 * Identifies the file's marks through its full file-local blob pair and established lineage;
 * never clears marks by a single matching blob or ABSENT_BLOB alone.
 */
export const clearMarksForFileInScope = (
  session: Session,
  path: string,
  scope?: string | { commit?: string; range?: CommitRange } | null,
  options?: {
    lineMapFn?: (from: string, to: string) => LineMapPayload;
    targetBlobs?: { oldBlob: string; headBlob: string };
    diffFiles?: DiffFileInput[];
  },
): void => {
  if (!session.state.marks || session.state.marks.length === 0) return;
  const lineage = buildRenameLineage(session, options?.diffFiles);
  const targetLineage = lineage.find(path);
  const hasMatchingMark = session.state.marks.some((m) => {
    if (!m.path) return true;
    return lineage.find(m.path) === targetLineage;
  });
  if (!hasMatchingMark) return;

  const revs = resolveScopeRevisions(session, scope);

  let fileDiff: DiffFileInput | undefined;
  if (options?.diffFiles) {
    fileDiff = options.diffFiles.find((f) => (f.path ?? f.oldPath) === path || f.oldPath === path);
  } else if (session.dir) {
    try {
      let diffPath: string | undefined = path;
      let diffPaths: string[] | undefined;
      try {
        const hFiles = review.headShape(session).files;
        const hFile = hFiles.find((f) => f.path === path || f.oldPath === path);
        if (hFile?.oldPath && hFile.oldPath !== path) {
          diffPaths = [hFile.oldPath, path];
          diffPath = undefined;
        }
      } catch {}

      const raw = git.rawDiff({
        base: revs.base,
        head: revs.head,
        path: diffPath,
        paths: diffPaths,
        context: 0,
        dir: session.dir,
        ignoreWhitespace: false,
      });
      const parsed = git.parseDiff(raw);
      fileDiff =
        parsed.find((f) => (f.path ?? f.oldPath) === path || f.oldPath === path) ?? parsed[0];
    } catch {
      // Offline / tests
    }
  }

  // Determine the file's before/after blobs in this scope
  const headBlob = options?.targetBlobs?.headBlob ?? git.blobAt(revs.head, path, session.dir);
  const oldPath = fileDiff?.oldPath ?? path;
  const oldBlob = options?.targetBlobs?.oldBlob ?? git.blobAt(revs.base, oldPath, session.dir);

  const addLines = new Set<number>();
  const delLines = new Set<number>();
  if (fileDiff) {
    for (const hunk of fileDiff.hunks) {
      for (const line of hunk.lines) {
        if (line.type === "add" && line.newNumber !== null) addLines.add(line.newNumber);
        if (line.type === "del" && line.oldNumber !== null) delLines.add(line.oldNumber);
      }
    }
  }
  const hasDiffInfo = fileDiff !== undefined;

  session.state.marks = session.state.marks.filter((m) => {
    const markLineage = m.path ? lineage.find(m.path) : null;
    const matchesLineage = markLineage === targetLineage;

    if (matchesLineage) {
      // If mark was created directly for this scope's exact blob pair, clear it
      if (
        m.oldBlob === oldBlob &&
        m.newBlob === headBlob &&
        (oldBlob !== ABSENT_BLOB || headBlob !== ABSENT_BLOB)
      ) {
        return false; // remove
      }

      let touchesScopeDiff = false;

      // Check if mark projects cleanly via line map onto this scope's actual changed lines
      if (m.newRange !== null && m.newBlob !== ABSENT_BLOB && headBlob !== ABSENT_BLOB) {
        if (m.newBlob === headBlob) {
          for (let l = m.newRange[0]; l <= m.newRange[1]; l++) {
            if (!hasDiffInfo || addLines.has(l)) {
              touchesScopeDiff = true;
              break;
            }
          }
        } else {
          const lm = getBlobLineMap(session, m.newBlob, headBlob, path, options?.lineMapFn);
          if (lm.status === "same") {
            for (let l = m.newRange[0]; l <= m.newRange[1]; l++) {
              if (!hasDiffInfo || addLines.has(l)) {
                touchesScopeDiff = true;
                break;
              }
            }
          } else if (lm.status === "mapped") {
            for (let l = m.newRange[0]; l <= m.newRange[1]; l++) {
              const mapped = mapLine(lm.hunks, l);
              if (mapped !== null && (!hasDiffInfo || addLines.has(mapped))) {
                touchesScopeDiff = true;
                break;
              }
            }
          }
        }
      }

      if (m.oldRange !== null && m.oldBlob !== ABSENT_BLOB && oldBlob !== ABSENT_BLOB) {
        if (m.oldBlob === oldBlob) {
          for (let l = m.oldRange[0]; l <= m.oldRange[1]; l++) {
            if (!hasDiffInfo || delLines.has(l)) {
              touchesScopeDiff = true;
              break;
            }
          }
        } else {
          const lm = getBlobLineMap(session, m.oldBlob, oldBlob, path, options?.lineMapFn);
          if (lm.status === "same") {
            for (let l = m.oldRange[0]; l <= m.oldRange[1]; l++) {
              if (!hasDiffInfo || delLines.has(l)) {
                touchesScopeDiff = true;
                break;
              }
            }
          } else if (lm.status === "mapped") {
            for (let l = m.oldRange[0]; l <= m.oldRange[1]; l++) {
              const mapped = mapLine(lm.hunks, l);
              if (mapped !== null && (!hasDiffInfo || delLines.has(mapped))) {
                touchesScopeDiff = true;
                break;
              }
            }
          }
        }
      }

      if (touchesScopeDiff) return false; // remove
    } else if (!m.path) {
      if (
        m.oldBlob === oldBlob &&
        m.newBlob === headBlob &&
        (oldBlob !== ABSENT_BLOB || headBlob !== ABSENT_BLOB)
      ) {
        return false; // remove
      }
    }
    return true; // keep
  });
};

/**
 * Materializes an approved file's effective coverage as file-local marks for that scope.
 * Converts all add and del lines into inclusive intervals and writes them as marks.
 */
export const materializeApprovalForFile = (
  session: Session,
  path: string,
  scope?: string | { commit?: string; range?: CommitRange } | null,
  diffFiles?: DiffFileInput[],
): { oldBlob: string; newBlob: string } => {
  const revs = resolveScopeRevisions(session, scope);
  session.state.marks ??= [];

  let fileDiff: DiffFileInput | undefined;
  if (diffFiles) {
    fileDiff = diffFiles.find((f) => (f.path ?? f.oldPath) === path || f.oldPath === path);
  } else {
    let diffPath: string | undefined = path;
    let diffPaths: string[] | undefined;
    try {
      const hFiles = review.headShape(session).files;
      const hFile = hFiles.find((f) => f.path === path || f.oldPath === path);
      if (hFile?.oldPath && hFile.oldPath !== path) {
        diffPaths = [hFile.oldPath, path];
        diffPath = undefined;
      }
    } catch {}

    const raw = git.rawDiff({
      base: revs.base,
      head: revs.head,
      path: diffPath,
      paths: diffPaths,
      context: 0,
      dir: session.dir,
      ignoreWhitespace: false,
    });
    const parsed = git.parseDiff(raw);
    fileDiff = parsed[0];
  }

  const newBlob = git.blobAt(revs.head, path, session.dir);
  const oldBlob = git.blobAt(revs.base, fileDiff?.oldPath ?? path, session.dir);

  if (!fileDiff) {
    return { oldBlob, newBlob };
  }

  const addLines: number[] = [];
  const delLines: number[] = [];
  for (const hunk of fileDiff.hunks) {
    for (const line of hunk.lines) {
      if (line.type === "add" && line.newNumber !== null) addLines.push(line.newNumber);
      if (line.type === "del" && line.oldNumber !== null) delLines.push(line.oldNumber);
    }
  }

  const rightIntervals = setToIntervals(addLines);
  const leftIntervals = setToIntervals(delLines);

  for (const range of rightIntervals) {
    session.state.marks.push({
      id: randomUUID(),
      oldBlob,
      newBlob,
      oldRange: null,
      newRange: range,
      markedAt: revs.head,
      path,
    });
  }

  for (const range of leftIntervals) {
    session.state.marks.push({
      id: randomUUID(),
      oldBlob,
      newBlob,
      oldRange: range,
      newRange: null,
      markedAt: revs.head,
      path,
    });
  }

  return { oldBlob, newBlob };
};

/* ----------------------------------------------------------------- projection */

export interface DiffFileInput extends DiffFile {
  blob?: string;
  oldBlob?: string;
}

export interface ProjectMarksOptions {
  lineMapFn?: (fromBlob: string, toBlob: string) => LineMapPayload;
  diffFiles?: DiffFileInput[];
  renameLineage?: RenameLineage;
}

export interface ScopeRevisions {
  base: string;
  head: string;
}

/**
 * Resolves a scope string into its base and head revisions.
 */
export const resolveScopeRevisions = (
  session: Session,
  commitOrRange?: string | { commit?: string; range?: CommitRange } | null,
): ScopeRevisions => {
  if (!commitOrRange || commitOrRange === "head") {
    return { base: session.base, head: session.head };
  }
  if (typeof commitOrRange === "string") {
    if (commitOrRange.startsWith("since:")) {
      const oid = parseSinceScope(commitOrRange);
      return { base: oid ?? session.base, head: session.head };
    }
    if (commitOrRange.includes("..")) {
      const parsed = parseRangeScope(commitOrRange);
      if (parsed) {
        const base = parsed.exclusiveFrom === true ? parsed.from : `${parsed.from}^`;
        return { base, head: parsed.to };
      }
    }
    const parents = git.commitParents(commitOrRange, session.dir);
    const base = parents[0] ? `${commitOrRange}^` : git.EMPTY_TREE_SHA;
    return { base, head: commitOrRange };
  }
  if (commitOrRange.commit) {
    const parents = git.commitParents(commitOrRange.commit, session.dir);
    const base = parents[0] ? `${commitOrRange.commit}^` : git.EMPTY_TREE_SHA;
    return { base, head: commitOrRange.commit };
  }
  if (commitOrRange.range) {
    const range = commitOrRange.range;
    const base = range.exclusiveFrom === true ? range.from : `${range.from}^`;
    return { base, head: range.to };
  }
  return { base: session.base, head: session.head };
};

/**
 * Projects all marks onto the target scope's diff.
 * Server, pure, unit-tested.
 *
 * For each mark and each file in the target scope whose blobs relate to mark:
 * 1. If file.blob === mark.newBlob: newRange is covered.
 * 2. Else compute lineMap(mark.newBlob -> file.blob), map each line with mapLine.
 * 3. Same for oldBlob / oldRange against file pre-image blob.
 * 4. line map 'absent' covers nothing.
 * Coverage is intersected with actual changed lines (add lines by newNumber, del by oldNumber).
 */
const projectMarksCache = new WeakMap<
  Session,
  Map<
    string,
    {
      marksRef: unknown;
      result: Map<string, { newLines: Set<number>; oldLines: Set<number> }>;
    }
  >
>();

export const projectMarks = (
  session: Session,
  commitOrRange?: string | { commit?: string; range?: CommitRange } | null,
  options?: ProjectMarksOptions,
): Map<string, { newLines: Set<number>; oldLines: Set<number> }> => {
  const scopeKey =
    typeof commitOrRange === "string"
      ? commitOrRange
      : commitOrRange?.commit
        ? `commit:${commitOrRange.commit}`
        : commitOrRange?.range
          ? `range:${commitOrRange.range.from}..${commitOrRange.range.to}:${commitOrRange.range.exclusiveFrom ? "ex" : "inc"}`
          : "head";

  let sessionCache = projectMarksCache.get(session);
  if (!options?.diffFiles && !options?.lineMapFn) {
    if (!sessionCache) {
      sessionCache = new Map();
      projectMarksCache.set(session, sessionCache);
    }
    const cached = sessionCache.get(scopeKey);
    if (cached && cached.marksRef === session.state.marks) {
      return cached.result;
    }
  }

  const revs = resolveScopeRevisions(session, commitOrRange);
  let diffFiles: DiffFileInput[];
  if (options?.diffFiles) {
    diffFiles = options.diffFiles;
  } else {
    const raw = git.rawDiff({
      base: revs.base,
      head: revs.head,
      context: 0,
      dir: session.dir,
      ignoreWhitespace: false,
    });
    diffFiles = git.parseDiff(raw);
  }

  const lineage = options?.renameLineage ?? buildRenameLineage(session, diffFiles);

  // Pre-load blobs for diff files if not already set
  const headPaths = diffFiles.filter((f) => f.path && f.status !== "removed").map((f) => f.path!);
  const basePaths = diffFiles
    .filter((f) => (f.oldPath || f.path) && f.status !== "added")
    .map((f) => (f.oldPath ?? f.path)!);

  const needsBlobs = diffFiles.some(
    (f) => (f.status !== "removed" && !f.blob) || (f.status !== "added" && !f.oldBlob),
  );
  let headBlobMap: Record<string, string> = {};
  let baseBlobMap: Record<string, string> = {};
  if (needsBlobs && session.dir) {
    try {
      headBlobMap = git.blobsAt(revs.head, headPaths, session.dir);
      baseBlobMap = git.blobsAt(revs.base, basePaths, session.dir);
    } catch {
      // Tests or offline mock
    }
  }

  const result = new Map<string, { newLines: Set<number>; oldLines: Set<number> }>();
  const marks = session.state.marks ?? [];

  for (const file of diffFiles) {
    const targetPath = file.path ?? file.oldPath!;
    if (!targetPath) continue;

    const fileBlob =
      file.blob ??
      (file.status === "removed" ? ABSENT_BLOB : (headBlobMap[file.path!] ?? ABSENT_BLOB));
    const fileOldBlob =
      file.oldBlob ??
      (file.status === "added"
        ? ABSENT_BLOB
        : (baseBlobMap[(file.oldPath ?? file.path)!] ?? ABSENT_BLOB));

    // Extract actual changed lines
    const addLines = new Set<number>();
    const delLines = new Set<number>();
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.type === "add" && line.newNumber !== null) addLines.add(line.newNumber);
        if (line.type === "del" && line.oldNumber !== null) delLines.add(line.oldNumber);
      }
    }

    const coveredNew = new Set<number>();
    const coveredOld = new Set<number>();
    const targetLineage = lineage.find(targetPath);

    for (const mark of marks) {
      // Check if mark relates to target file through established file/rename lineage
      let relates = false;
      if (mark.path) {
        relates = lineage.find(mark.path) === targetLineage;
      } else {
        // Fallback when path is not directly recorded on mark
        relates =
          (mark.newBlob !== ABSENT_BLOB && mark.newBlob === fileBlob) ||
          (mark.oldBlob !== ABSENT_BLOB && mark.oldBlob === fileOldBlob);
      }
      if (!relates) continue;

      // RIGHT side (newRange) -> targetBlob
      if (mark.newRange !== null) {
        if (mark.newBlob === fileBlob) {
          for (let l = mark.newRange[0]; l <= mark.newRange[1]; l++) {
            if (addLines.has(l)) coveredNew.add(l);
          }
        } else if (mark.newBlob !== ABSENT_BLOB && fileBlob !== ABSENT_BLOB) {
          const lm = getBlobLineMap(
            session,
            mark.newBlob,
            fileBlob,
            targetPath,
            options?.lineMapFn,
          );
          if (lm.status === "same") {
            for (let l = mark.newRange[0]; l <= mark.newRange[1]; l++) {
              if (addLines.has(l)) coveredNew.add(l);
            }
          } else if (lm.status === "mapped") {
            for (let l = mark.newRange[0]; l <= mark.newRange[1]; l++) {
              const mapped = mapLine(lm.hunks, l);
              if (mapped !== null && addLines.has(mapped)) {
                coveredNew.add(mapped);
              }
            }
          }
        }
      }

      // LEFT side (oldRange) -> targetOldBlob
      if (mark.oldRange !== null) {
        if (mark.oldBlob === fileOldBlob) {
          for (let l = mark.oldRange[0]; l <= mark.oldRange[1]; l++) {
            if (delLines.has(l)) coveredOld.add(l);
          }
        } else if (mark.oldBlob !== ABSENT_BLOB && fileOldBlob !== ABSENT_BLOB) {
          const lm = getBlobLineMap(
            session,
            mark.oldBlob,
            fileOldBlob,
            file.oldPath ?? targetPath,
            options?.lineMapFn,
          );
          if (lm.status === "same") {
            for (let l = mark.oldRange[0]; l <= mark.oldRange[1]; l++) {
              if (delLines.has(l)) coveredOld.add(l);
            }
          } else if (lm.status === "mapped") {
            for (let l = mark.oldRange[0]; l <= mark.oldRange[1]; l++) {
              const mapped = mapLine(lm.hunks, l);
              if (mapped !== null && delLines.has(mapped)) {
                coveredOld.add(mapped);
              }
            }
          }
        }
      }
    }

    result.set(targetPath, { newLines: coveredNew, oldLines: coveredOld });
  }

  if (!options?.diffFiles && !options?.lineMapFn && sessionCache) {
    sessionCache.set(scopeKey, {
      marksRef: session.state.marks,
      result,
    });
  }

  return result;
};

/** Serializes projected coverage map into a JSON-safe object sorted by line numbers. */
export const serializeCoverage = (
  coverage: Map<string, { newLines: Set<number>; oldLines: Set<number> }>,
): Record<string, FileCoveragePayload> => {
  const obj: Record<string, FileCoveragePayload> = {};
  for (const [path, cov] of coverage.entries()) {
    obj[path] = {
      newLines: Array.from(cov.newLines).toSorted((a, b) => a - b),
      oldLines: Array.from(cov.oldLines).toSorted((a, b) => a - b),
    };
  }
  return obj;
};

/* ------------------------------------------------------------- stale marks */

/**
 * Counts how many marks in the session no longer match any head or commit file.
 */
const knownBlobsCache = new WeakMap<Session, Set<string>>();

export const staleMarksCount = (session: Session): number => {
  const marks = session.state.marks;
  if (!marks || marks.length === 0) return 0;

  let knownBlobs = knownBlobsCache.get(session);
  if (!knownBlobs) {
    knownBlobs = new Set<string>();
    try {
      if (session.dir) {
        const hFiles = review.headShape(session).files;
        const removedHeadPaths: string[] = [];
        for (const f of hFiles) {
          if (f.blob && f.blob !== ABSENT_BLOB) knownBlobs.add(f.blob);
          if (f.status === "removed") removedHeadPaths.push(f.oldPath || f.path);
        }
        if (removedHeadPaths.length > 0) {
          const baseBlobs = git.blobsAt(session.base, removedHeadPaths, session.dir);
          for (const b of Object.values(baseBlobs)) {
            if (b && b !== ABSENT_BLOB) knownBlobs.add(b);
          }
        }

        const cShapes = review.commitShapes(session);
        for (const cs of cShapes) {
          for (const f of cs.files) {
            if (f.blob && f.blob !== ABSENT_BLOB) knownBlobs.add(f.blob);
          }
        }
      }
    } catch {
      // Tests or shallow environment
    }
    knownBlobsCache.set(session, knownBlobs);
  }

  let stale = 0;
  for (const mark of marks) {
    const hasNew = mark.newBlob !== ABSENT_BLOB && knownBlobs.has(mark.newBlob);
    const hasOld = mark.oldBlob !== ABSENT_BLOB && knownBlobs.has(mark.oldBlob);
    if (!hasNew && !hasOld) {
      stale++;
    }
  }
  return stale;
};
