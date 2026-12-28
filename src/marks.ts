// Line-level review marks data model, interval algebra, projection, and rollup.

import { randomUUID } from "node:crypto";
import type {
  DiffFile,
  FileCoveragePayload,
  LineMapHunk,
  LineMapPayload,
  Mark,
  Side,
  WhitespaceMode,
} from "@purr/api-types";
import { formatScope, parseScope, type Scope, type ViewContext } from "@purr/scope";
import * as git from "./git.ts";
import { historyGeneration } from "./historyGeneration.ts";
import { mapBounded } from "./mapBounded.ts";
import {
  claimedPaths,
  indexRecords,
  isLost,
  recordRelates,
  relationTarget,
  sessionIncarnations,
  type Incarnations,
  type RecordIndex,
  type RelatableRecord,
  type RelationTarget,
} from "./incarnations.ts";
import * as review from "./review.ts";
import { recordReadIncomplete } from "./readCollector.ts";
import { shownDiffFiles } from "./shownDiff.ts";
import { diffEntryFor, overlayFilesOf } from "./whitespace.ts";
import type { ResolvedScopeOids } from "./scope.ts";
import { resolvedScope, type ResolvedScope } from "./scopeResolver.ts";
import type { Session } from "./review.ts";
import { ABSENT_BLOB, type ReviewState } from "./state.ts";
import {
  createPartitionedCache,
  createWeakCache,
  createWeakOwnerMemo,
  type Cache,
  type DisposerScope,
  type PartitionedCache,
} from "./cache.ts";
import { sessionScopeOf } from "./review.ts";

export interface MarksCaches {
  blobLineMapCache: PartitionedCache<
    Session,
    string,
    { result: git.BlobLineMap; historyGeneration: number; generation?: number }
  >;
  diffAttrForcesTextCache: PartitionedCache<Session, string, boolean>;
  scopeDiffCache: PartitionedCache<Session, string, DiffFileInput[]>;
  projectMarksCache: PartitionedCache<
    Session,
    string,
    {
      marksRef: unknown;
      historyGeneration: number;
      generation?: number;
      result: Map<string, ProjectedFile>;
    }
  >;
  markIndexCache: Cache<readonly RelatableRecord[], { inc: Incarnations; index: RecordIndex }>;
  knownBlobsCache: Cache<Session, Set<string>>;
}

const marksCachesOf = createWeakOwnerMemo<DisposerScope, MarksCaches>((scope) => ({
  blobLineMapCache: createPartitionedCache<
    Session,
    string,
    { result: git.BlobLineMap; historyGeneration: number; generation?: number }
  >(
    {
      name: "marks-blob-line-map",
      invalidation: {
        on: "never",
        why: "git blob line correspondence between immutable blobs",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 5000,
    },
    { scope },
    (k) => k,
  ),
  diffAttrForcesTextCache: createPartitionedCache<Session, string, boolean>(
    {
      name: "marks-diff-attr-forces-text",
      invalidation: {
        on: "never",
        why: "gitattributes diff setting in clone",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 5000,
    },
    { scope },
    (k) => k,
  ),
  scopeDiffCache: createPartitionedCache<Session, string, DiffFileInput[]>(
    {
      name: "marks-scope-diff",
      invalidation: {
        on: "never",
        why: "scope diff files between immutable revisions",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1000,
    },
    { scope },
    (k) => k,
  ),
  projectMarksCache: createPartitionedCache<
    Session,
    string,
    {
      marksRef: unknown;
      historyGeneration: number;
      generation?: number;
      result: Map<string, ProjectedFile>;
    }
  >(
    {
      name: "marks-project",
      invalidation: {
        on: "never",
        why: "mark projection memoized on immutable mark array reference",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1000,
    },
    { scope },
    (k) => k,
  ),
  markIndexCache: createWeakCache<
    readonly RelatableRecord[],
    { inc: Incarnations; index: RecordIndex }
  >(
    {
      name: "marks-index",
      invalidation: {
        on: "never",
        why: "index memoized on immutable record array",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
    },
    { scope },
  ),
  knownBlobsCache: createWeakCache<Session, Set<string>>(
    {
      name: "marks-known-blobs",
      invalidation: {
        on: "never",
        why: "set of blob OIDs known to exist in clone",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
    },
    { scope },
  ),
}));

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

/** `intervals` without any line of `removed`. */
export const subtractIntervals = (
  intervals: readonly LineInterval[],
  removed: readonly LineInterval[],
): [number, number][] =>
  removed.reduce((left, range) => subtractInterval(left, range), mergeIntervals(intervals));

/** The lines `ranges` names, one by one: what `setToIntervals` puts together. */
export const linesOfRanges = (ranges: readonly (readonly [number, number])[]): number[] =>
  ranges.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, i) => from + i));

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

/**
 * Intersects one requested side range with the view's changed lines. Both
 * directions are clipped: an unclipped `off` range would also punch holes in
 * other views' marks on this view's context lines (a hunk toggle sends one
 * range from its first to its last changed line).
 */
export const clipToChangedLines = (
  change: { side: Side; start: number; end: number; on: boolean },
  addLines: ReadonlySet<number>,
  delLines: ReadonlySet<number>,
): SideChange[] => {
  const target = change.side === "RIGHT" ? addLines : delLines;
  // Walk the changed lines, not the range: a file check sends one range over
  // every line, and a hunk toggle's range spans its context lines too.
  const lines: number[] = [];
  for (const l of target) if (l >= change.start && l <= change.end) lines.push(l);
  return setToIntervals(lines).map(([start, end]) => ({
    side: change.side,
    start,
    end,
    on: change.on,
  }));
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

/**
 * Visits every line of an inclusive `range` that survives into the other
 * blob, with the line it maps to — `mapLine` for each line, but walking the
 * hunks once: lines only increase, so each hunk is passed at most once and a
 * removed region is skipped whole.
 */
export const walkRange = (
  hunks: readonly LineMapHunk[],
  range: readonly [number, number],
  visit: (line: number, mapped: number) => void,
): void => {
  let delta = 0;
  let i = 0;
  let line = range[0];
  while (line <= range[1]) {
    while (i < hunks.length) {
      const hunk = hunks[i]!;
      const passed =
        hunk.fromCount === 0 ? line > hunk.fromStart : line >= hunk.fromStart + hunk.fromCount;
      if (!passed) break;
      delta += hunk.toCount - hunk.fromCount;
      i++;
    }
    const hunk = hunks[i];
    if (hunk && hunk.fromCount > 0 && line >= hunk.fromStart) {
      line = hunk.fromStart + hunk.fromCount;
      continue;
    }
    visit(line, line + delta);
    line++;
  }
};

/** The lines an inclusive `range` maps to, in order (see `walkRange`). */
export const mapRange = (
  hunks: readonly LineMapHunk[],
  range: readonly [number, number],
): number[] => {
  const mapped: number[] = [];
  walkRange(hunks, range, (_line, to) => mapped.push(to));
  return mapped;
};

/**
 * The sub-intervals of an inclusive `range` the hunks remove — the lines
 * `mapLine` answers null for — in order.
 */
export const unmappedIntervals = (
  hunks: readonly LineMapHunk[],
  range: readonly [number, number],
): [number, number][] => {
  const out: [number, number][] = [];
  for (const hunk of hunks) {
    if (hunk.fromCount === 0) continue;
    const start = Math.max(range[0], hunk.fromStart);
    const end = Math.min(range[1], hunk.fromStart + hunk.fromCount - 1);
    if (start <= end) out.push([start, end]);
  }
  return out;
};

/* ---------------------------------------------------------------- line map caching */

/** Line maps git is still computing, per key: concurrent readers share one call. */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: line map in-flight map
const inFlightLineMaps = new WeakMap<Session, Map<string, Promise<git.BlobLineMap>>>();
/** `check-attr` lookups git is still answering, per path. */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: check-attr in-flight map
const inFlightAttrs = new WeakMap<Session, Map<string, Promise<boolean>>>();

/** Whether a `diff` attribute forces `path` to be diffed as text; cached per session, shared in flight. */
export const checkAttrForcesText = async (session: Session, path: string): Promise<boolean> => {
  if (!session.dir) return false;
  const scope = sessionScopeOf(session);
  const cache = marksCachesOf(scope).diffAttrForcesTextCache;
  const forced = cache.peek(session, path)?.value;
  if (forced !== undefined) return forced;
  let inFlight = inFlightAttrs.get(session);
  if (!inFlight) {
    inFlight = new Map<string, Promise<boolean>>();
    inFlightAttrs.set(session, inFlight);
  }
  const pending = inFlight.get(path);
  if (pending) return pending;
  const promise = (async () => {
    const value = await git.diffAttrForcesText(path, session.dir);
    cache.put(session, path, { kind: "ok", value });
    return value;
  })().finally(() => {
    inFlight.delete(path);
  });
  inFlight.set(path, promise);
  return promise;
};

/** A blob's line map to itself. */
const SAME_LINE_MAP: LineMapPayload = { status: "same", hunks: [] };

/**
 * The line map between two blobs when it needs no git: trivial pairs and the
 * session's cached answers. Hot loops read this first, so a cache hit costs no
 * promise; undefined means `getBlobLineMap` must ask git.
 */
export const peekBlobLineMap = (
  session: Session,
  fromBlob: string,
  toBlob: string,
  path?: string,
): git.BlobLineMap | undefined => {
  if (fromBlob === ABSENT_BLOB || toBlob === ABSENT_BLOB) return { status: "absent", hunks: [] };
  if (fromBlob === toBlob) return { status: "same", hunks: [] };
  const scope = session.owner.scope;
  const sessionCache = marksCachesOf(scope).blobLineMapCache;
  const existing = sessionCache.peek(session, `${fromBlob}\x1f${toBlob}\x1f${path ?? ""}`)?.value;
  if (!existing) return undefined;
  return existing.result.status !== "absent" ||
    (existing.historyGeneration ?? existing.generation) === historyGeneration(session)
    ? existing.result
    : undefined;
};

/**
 * The line map between two blobs, cached per session and shared in flight. An
 * `absent` answer is kept only for the history generation it was read at.
 */
export const getBlobLineMap = async (
  session: Session,
  fromBlob: string,
  toBlob: string,
  path?: string,
  customLineMap?: (from: string, to: string) => LineMapPayload,
): Promise<git.BlobLineMap> => {
  if (customLineMap) return customLineMap(fromBlob, toBlob);
  if (fromBlob === ABSENT_BLOB || toBlob === ABSENT_BLOB) return { status: "absent", hunks: [] };
  if (fromBlob === toBlob) return { status: "same", hunks: [] };

  const p = path ?? "";
  const gen = historyGeneration(session);
  const scope = sessionScopeOf(session);
  const cache = marksCachesOf(scope).blobLineMapCache;
  const key = `${fromBlob}\x1f${toBlob}\x1f${p}`;
  const existing = cache.peek(session, key)?.value;
  if (existing) {
    if (
      existing.result.status !== "absent" ||
      (existing.historyGeneration ?? existing.generation) === gen
    ) {
      return existing.result;
    }
  }

  let inFlight = inFlightLineMaps.get(session);
  if (!inFlight) {
    inFlight = new Map<string, Promise<git.BlobLineMap>>();
    inFlightLineMaps.set(session, inFlight);
  }
  const inFlightKey = `${gen}\x1f${fromBlob}\x1f${toBlob}\x1f${p}`;
  const pending = inFlight.get(inFlightKey);
  if (pending) return pending;

  let promise: Promise<git.BlobLineMap>;
  promise = (async () => {
    const forcedText = path ? await checkAttrForcesText(session, path) : false;
    const result = await git.lineMapBlobs(fromBlob, toBlob, session.dir, forcedText);
    const currentGen = historyGeneration(session);
    // What git gave no answer for is asked again.
    if (!result.unread && (currentGen === gen || result.status !== "absent")) {
      cache.put(session, key, {
        kind: "ok",
        value: { result, historyGeneration: currentGen, generation: currentGen },
      });
    }
    return result;
  })().finally(() => {
    if (inFlight.get(inFlightKey) === promise) {
      inFlight.delete(inFlightKey);
    }
  });

  inFlight.set(inFlightKey, promise);
  return promise;
};

/* ------------------------------------------------------------- mark mutations */

export interface SideChange {
  side: Side;
  start: number;
  end: number;
  on: boolean;
}

/**
 * Stands in for a session's incarnations when a write has no session: every
 * revision counts as resolvable but no path resolves, so records relate by
 * their stored incarnation when they carry one and by blob otherwise.
 */
const SESSIONLESS: Incarnations = {
  at: () => null,
  atParent: () => null,
  pathAt: () => null,
  hasRev: () => true,
  continuedAs: (id) => id,
};

/**
 * Applies a batch of changes to marks for a specific (oldBlob, newBlob) pair.
 * Normalizes coverage independently per side, merging adjacent/overlapping ranges
 * without filling gaps. Deletes the old marks and writes remaining sub-ranges as new one-sided marks.
 *
 * `target` is the written file's relation target in the view (see
 * `relationTarget`); `identityAt` is the revision its identity was read at,
 * stored on every record this write produces.
 */
const sameInterval = (a: LineInterval, b: LineInterval): boolean => a[0] === b[0] && a[1] === b[1];

/**
 * `m` with its new-side range replaced by `pieces`, each a fresh record — or
 * `m` itself, id and all, when the cut missed it. An unchanged record keeps
 * its id, so an older Undo entry that added it stays safe to revert.
 */
const cutNew = (m: Mark, pieces: readonly LineInterval[]): Mark[] =>
  pieces.length === 1 && m.newRange !== null && sameInterval(pieces[0]!, m.newRange)
    ? [m]
    : pieces.map((r) => ({ ...m, id: randomUUID(), newRange: [r[0], r[1]] }));

/** `cutNew` for the old side. */
const cutOld = (m: Mark, pieces: readonly LineInterval[]): Mark[] =>
  pieces.length === 1 && m.oldRange !== null && sameInterval(pieces[0]!, m.oldRange)
    ? [m]
    : pieces.map((r) => ({ ...m, id: randomUUID(), oldRange: [r[0], r[1]] }));

/** `marks` without `cuts`: per record, old-side lines it is to say nothing of any more. */
export const withoutOldLines = (
  marks: readonly Mark[],
  cuts: ReadonlyMap<Mark, Iterable<number>>,
): Mark[] =>
  marks.flatMap((m) => {
    const lines = cuts.get(m);
    if (!lines || m.oldRange === null) return [m];
    return cutOld(m, subtractIntervals([m.oldRange], setToIntervals(lines)));
  });

const updateMarksSync = (
  state: ReviewState,
  {
    oldBlob,
    newBlob,
    changes,
    markedAt,
    path,
    context,
    target,
    identityAt,
    nameId,
    exact,
  }: {
    oldBlob: string;
    newBlob: string;
    changes: SideChange[];
    markedAt: string;
    path?: string;
    context: ViewContext;
    target: RelationTarget;
    identityAt?: string | null;
    nameId?: string | null;
    /** Writes exact marks (`Mark.exact`). */
    exact?: true;
  },
  inc: Incarnations,
  lineMapOf: ((from: string, to: string) => LineMapPayload) | null,
): void => {
  state.marks ??= [];

  // Match only marks belonging to THIS file target AND this view context.
  // A mark from a different context is a different owner's coverage record;
  // normalizing it into this write would merge checklists that must stay
  // independent (§4). An exact mark says less than an ordinary one, so the two never merge.
  const isMatch = (m: Mark): boolean =>
    m.context === context &&
    m.exact === exact &&
    m.oldBlob === oldBlob &&
    m.newBlob === newBlob &&
    recordRelates(inc, m, target);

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

  // 3. Remove old marks matching this file incarnation
  state.marks = state.marks.filter((m) => !isMatch(m));

  // Also punch holes in any other owner's marks on this file incarnation.
  // Each related mark takes every `off` change in turn, its pieces staying
  // where it was: the file identity is checked once per mark, not once per
  // mark per change (a file uncheck sends one change per changed interval).
  const punch = (m: Mark, ch: SideChange): Mark[] => {
    const range: LineInterval = [ch.start, ch.end];

    if (ch.side === "RIGHT" && m.newRange !== null) {
      if (m.newBlob === newBlob) {
        const remaining = subtractInterval([m.newRange], range);
        return cutNew(m, remaining);
      } else if (lineMapOf && m.newBlob !== ABSENT_BLOB && newBlob !== ABSENT_BLOB) {
        const lm = lineMapOf(m.newBlob, newBlob);
        if (lm.status === "same") {
          const remaining = subtractInterval([m.newRange], range);
          return cutNew(m, remaining);
        } else if (lm.status === "mapped") {
          const linesToSubtract: number[] = [];
          walkRange(lm.hunks, m.newRange, (l, mapped) => {
            if (mapped >= ch.start && mapped <= ch.end) linesToSubtract.push(l);
          });
          if (linesToSubtract.length > 0) {
            const subIntervals = setToIntervals(linesToSubtract);
            let rem = [m.newRange];
            for (const sub of subIntervals) {
              rem = subtractInterval(rem, sub);
            }
            return cutNew(m, rem);
          }
        }
      }
    }

    if (ch.side === "LEFT" && m.oldRange !== null && reachesOld(m, oldBlob)) {
      if (m.oldBlob === oldBlob) {
        const remaining = subtractInterval([m.oldRange], range);
        return cutOld(m, remaining);
      } else if (lineMapOf && m.oldBlob !== ABSENT_BLOB && oldBlob !== ABSENT_BLOB) {
        const lm = lineMapOf(m.oldBlob, oldBlob);
        if (lm.status === "same") {
          const remaining = subtractInterval([m.oldRange], range);
          return cutOld(m, remaining);
        } else if (lm.status === "mapped") {
          const linesToSubtract: number[] = [];
          walkRange(lm.hunks, m.oldRange, (l, mapped) => {
            if (mapped >= ch.start && mapped <= ch.end) linesToSubtract.push(l);
          });
          if (linesToSubtract.length > 0) {
            const subIntervals = setToIntervals(linesToSubtract);
            let rem = [m.oldRange];
            for (const sub of subIntervals) {
              rem = subtractInterval(rem, sub);
            }
            return cutOld(m, rem);
          }
        }
      }
    }

    return [m];
  };
  const offs = changes.filter((ch) => !ch.on);
  if (offs.length > 0) {
    state.marks = state.marks.flatMap((m) => {
      if (!recordRelates(inc, m, target)) return [m];
      let pieces = [m];
      for (const ch of offs) pieces = pieces.flatMap((piece) => punch(piece, ch));
      return pieces;
    });
  }

  // 4. Write remaining coverage as one-sided marks. An interval a matching
  // record already holds exactly, on the same path, keeps that record, id and
  // all, whichever head it was made at (the same blob pair means the file is
  // unchanged since): a re-check (the Viewed import re-applying a verdict,
  // before or after a push) then changes nothing, and an older Undo entry
  // that added the record stays safe to revert. File acks are kept the same way.
  const keptLeft = (range: LineInterval): Mark | undefined =>
    matchingMarks.find(
      (m) =>
        m.newRange === null &&
        m.oldRange !== null &&
        sameInterval(m.oldRange, range) &&
        m.path === path,
    );
  const keptRight = (range: LineInterval): Mark | undefined =>
    matchingMarks.find(
      (m) =>
        m.oldRange === null &&
        m.newRange !== null &&
        sameInterval(m.newRange, range) &&
        m.path === path,
    );
  for (const range of leftIntervals) {
    const kept = keptLeft(range);
    if (kept) {
      state.marks.push(kept);
    } else {
      let markNameId: string | undefined;
      if (nameId) {
        markNameId = nameId;
      } else {
        const source =
          matchingMarks.find(
            (m) => m.oldRange !== null && m.oldRange[0] <= range[0] && m.oldRange[1] >= range[1],
          ) ??
          matchingMarks.find(
            (m) =>
              m.oldRange !== null &&
              Math.max(m.oldRange[0], range[0]) <= Math.min(m.oldRange[1], range[1]),
          );
        markNameId = source?.nameId;
      }
      state.marks.push({
        id: randomUUID(),
        oldBlob,
        newBlob,
        oldRange: [range[0], range[1]],
        newRange: null,
        markedAt,
        path,
        context,
        ...(identityAt ? { identityAt } : {}),
        ...(markNameId ? { nameId: markNameId } : {}),
        ...(exact ? { exact } : {}),
      });
    }
  }
  for (const range of rightIntervals) {
    const kept = keptRight(range);
    if (kept) {
      state.marks.push(kept);
    } else {
      let markNameId: string | undefined;
      if (nameId) {
        markNameId = nameId;
      } else {
        const source =
          matchingMarks.find(
            (m) => m.newRange !== null && m.newRange[0] <= range[0] && m.newRange[1] >= range[1],
          ) ??
          matchingMarks.find(
            (m) =>
              m.newRange !== null &&
              Math.max(m.newRange[0], range[0]) <= Math.min(m.newRange[1], range[1]),
          );
        markNameId = source?.nameId;
      }
      state.marks.push({
        id: randomUUID(),
        oldBlob,
        newBlob,
        oldRange: null,
        newRange: [range[0], range[1]],
        markedAt,
        path,
        context,
        ...(identityAt ? { identityAt } : {}),
        ...(markNameId ? { nameId: markNameId } : {}),
        ...(exact ? { exact } : {}),
      });
    }
  }
};

/**
 * Applies `changes` to the marks of one blob pair. Every git read it needs
 * (the session's incarnations, the line maps between each related mark's
 * blobs and this pair's) happens first; the state is then rewritten in one
 * synchronous pass, so no reader ever sees it half-updated.
 */
/** A line map's key in a write's prefetched set. */
const pairKey = (from: string, to: string): string => `${from}\x1f${to}`;

/**
 * The session's line maps for one read that may want a pair many times. What git gives no answer
 * for is asked once, so all of its lines are read alike, and leaves the read incomplete.
 */
export const lineMapReader = (
  session: Session,
): {
  of: (from: string, to: string, path?: string) => git.BlobLineMap | Promise<git.BlobLineMap>;
  isComplete: () => boolean;
} => {
  const unread = new Map<string, git.BlobLineMap>();
  return {
    of: (from, to, path) => {
      const key = (): string => `${from}\x1f${to}\x1f${path ?? ""}`;
      // Before the session's: another read may have compared the pair since.
      const failed = unread.size > 0 ? unread.get(key()) : undefined;
      return (
        failed ??
        peekBlobLineMap(session, from, to, path) ??
        getBlobLineMap(session, from, to, path).then((map) => {
          if (map.unread) unread.set(key(), map);
          return map;
        })
      );
    },
    isComplete: () => unread.size === 0,
  };
};

export const updateMarksForBlobPair = async (
  state: ReviewState,
  args: Parameters<typeof updateMarksSync>[1],
  session?: Session,
): Promise<void> => {
  const inc = session ? await sessionIncarnations(session) : SESSIONLESS;
  let lineMapOf: ((from: string, to: string) => LineMapPayload) | null = null;
  if (session) {
    const maps = new Map<string, LineMapPayload>();
    const want = async (from: string, to: string): Promise<void> => {
      if (from === ABSENT_BLOB || to === ABSENT_BLOB || from === to || maps.has(pairKey(from, to)))
        return;
      maps.set(pairKey(from, to), await getBlobLineMap(session, from, to, args.path));
    };
    for (const m of state.marks ?? []) {
      if (!recordRelates(inc, m, args.target)) continue;
      if (m.newRange !== null) await want(m.newBlob, args.newBlob);
      if (m.oldRange !== null) await want(m.oldBlob, args.oldBlob);
    }
    lineMapOf = (from, to) =>
      maps.get(pairKey(from, to)) ??
      (from === to ? { status: "same", hunks: [] } : { status: "absent", hunks: [] });
  }
  updateMarksSync(state, args, inc, lineMapOf);
};

/* ----------------------------------------------------------------- projection */

/** A diff file, optionally carrying its head-side blob under `blob` (tests pass it directly). */
export interface DiffFileInput extends DiffFile {
  blob?: string;
  /** Set by the hidden overlay on a file the hidden pane leaves out (`whitespaceOnly`). */
  suppressed?: true;
}

export interface ProjectMarksOptions {
  lineMapFn?: (fromBlob: string, toBlob: string) => LineMapPayload;
  diffFiles?: DiffFileInput[];
  /** Overrides the session's incarnations (pure tests without a clone). */
  incarnations?: Incarnations;
  /** Projects these records instead of the session's own. */
  marks?: readonly Mark[];
}

/** Every form of scope projection and coverage accept: a scope string, a parsed `Scope`, or a scope `resolvedScope` already resolved. */
export type ScopeArg = ResolvedScope | Scope | string | null | undefined;

const isResolved = (scope: ScopeArg): scope is ResolvedScope =>
  typeof scope === "object" && scope !== null && "left" in scope;

/**
 * A key naming a scope argument: equal scopes share it, whichever form names
 * them. A string `parseScope` rejects keys as itself (resolving it throws
 * before anything is cached).
 */
export const scopeKeyOf = (scope: ScopeArg): string => {
  if (isResolved(scope)) return formatScope(scope.scope);
  if (typeof scope === "string") {
    const parsed = parseScope(scope);
    return parsed ? formatScope(parsed) : scope;
  }
  if (scope) return formatScope(scope);
  return formatScope({ kind: "head" });
};

/**
 * The two revisions a scope diffs, its resolved left and right sides. The
 * resolver owns a scope's resolution, which can move (a provisional since
 * settles, a replay is redone), so nothing here memoises it: a cache over a
 * scope keys on these revisions too (`revsKeyOf`).
 */
export const scopeRevs = async (session: Session, scope: ScopeArg): Promise<ResolvedScopeOids> => {
  const resolved = isResolved(scope) ? scope : await resolvedScope(session, scope);
  return { base: resolved.left, head: resolved.right };
};

/** A cache key for `scope` as resolved now: its name and the revisions it diffs. */
export const revsKeyOf = (scope: ScopeArg, revs: ResolvedScopeOids): string =>
  `${scopeKeyOf(scope)}\x1f${revs.base}\x1f${revs.head}`;

/** Collects paths that lack a resolved blob and must be queried via git. */
const pendingBlobLookups = (
  files: DiffFileInput[],
): { headPaths: string[]; basePaths: string[] } => {
  const headPaths: string[] = [];
  const basePaths: string[] = [];
  for (const f of files) {
    const removed = f.status === "removed";
    const added = f.status === "added";
    const hasHead = f.blob != null || f.newBlob != null || removed;
    const hasBase = f.oldBlob != null || added;
    if (!hasHead && f.path) headPaths.push(f.path);
    if (!hasBase && (f.oldPath || f.path)) basePaths.push((f.oldPath ?? f.path)!);
  }
  return { headPaths, basePaths };
};

/** Merges parseDiff blobs and looked-up blobs into each file. */
const mergeFileBlobs = (
  files: DiffFileInput[],
  headBlobMap: Record<string, string> = Object.create(null),
  baseBlobMap: Record<string, string> = Object.create(null),
): DiffFileInput[] =>
  files.map((f) => {
    const removed = f.status === "removed";
    const added = f.status === "added";
    const headBlob =
      (Object.hasOwn(headBlobMap, f.path!) ? headBlobMap[f.path!] : undefined) ?? ABSENT_BLOB;
    const baseKey = (f.oldPath ?? f.path)!;
    const baseBlob =
      (Object.hasOwn(baseBlobMap, baseKey) ? baseBlobMap[baseKey] : undefined) ?? ABSENT_BLOB;
    return {
      ...f,
      blob: f.blob ?? f.newBlob ?? (removed ? ABSENT_BLOB : headBlob),
      oldBlob: f.oldBlob ?? (added ? ABSENT_BLOB : baseBlob),
    };
  });

/** Collects paths that lack a resolved mode and must be queried via git. */
const pendingModeLookups = (
  files: DiffFileInput[],
): { headModePaths: string[]; baseModePaths: string[] } => {
  const headModePaths: string[] = [];
  const baseModePaths: string[] = [];
  for (const f of files) {
    const removed = f.status === "removed";
    const added = f.status === "added";
    if (!removed && f.newMode === undefined && f.path) {
      headModePaths.push(f.path);
    }
    if (!added && f.oldMode === undefined && (f.oldPath || f.path)) {
      baseModePaths.push((f.oldPath ?? f.path)!);
    }
  }
  return {
    headModePaths: [...new Set(headModePaths)],
    baseModePaths: [...new Set(baseModePaths)],
  };
};

/** Merges parseDiff modes and looked-up modes into each file. */
const mergeFileModes = (
  files: DiffFileInput[],
  headModeMap: Record<string, string> = Object.create(null),
  baseModeMap: Record<string, string> = Object.create(null),
): DiffFileInput[] =>
  files.map((f) => {
    const removed = f.status === "removed";
    const added = f.status === "added";
    const oldKey = (f.oldPath ?? f.path)!;
    const oldMode = added
      ? null
      : f.oldMode !== undefined
        ? f.oldMode
        : ((Object.hasOwn(baseModeMap, oldKey) ? baseModeMap[oldKey] : undefined) ?? null);
    const newKey = f.path!;
    const newMode = removed
      ? null
      : f.newMode !== undefined
        ? f.newMode
        : ((Object.hasOwn(headModeMap, newKey) ? headModeMap[newKey] : undefined) ?? null);
    return {
      ...f,
      oldMode,
      newMode,
    };
  });

/**
 * Fills in each file's pre- and post-image blobs (`ABSENT_BLOB` for a side
 * the file lacks), using parseDiff's blobs and looking up any that remain.
 * Also completes missing modes for existing sides via `git ls-tree`.
 * `complete` is false when a blob or mode lookup failed (see `git.blobsAtChecked`
 * and `git.modesAt`), so a caller caching the result can skip it. Prefetched
 * by `prefetchScopeDiff` before writes and coverage reads.
 */
const withBlobs = async (
  session: Session,
  revs: ResolvedScopeOids,
  files: DiffFileInput[],
): Promise<{ files: DiffFileInput[]; complete: boolean }> => {
  const { headPaths, basePaths } = pendingBlobLookups(files);
  let headBlobMap: Record<string, string> = Object.create(null);
  let baseBlobMap: Record<string, string> = Object.create(null);
  let complete = true;
  if (session.dir) {
    const [head, base] = await Promise.all([
      headPaths.length > 0
        ? git.blobsAtChecked(revs.head, headPaths, session.dir)
        : Promise.resolve(Object.create(null)),
      basePaths.length > 0
        ? git.blobsAtChecked(revs.base, basePaths, session.dir)
        : Promise.resolve(Object.create(null)),
    ]);
    if (head) headBlobMap = head;
    else complete = false;
    if (base) baseBlobMap = base;
    else complete = false;
  }
  const filesWithBlobs = mergeFileBlobs(files, headBlobMap, baseBlobMap);

  const { headModePaths, baseModePaths } = pendingModeLookups(filesWithBlobs);
  let headModeMap: Record<string, string> = Object.create(null);
  let baseModeMap: Record<string, string> = Object.create(null);
  if (session.dir) {
    const [headModes, baseModes] = await Promise.all([
      headModePaths.length > 0
        ? git.modesAt(revs.head, headModePaths, session.dir)
        : Promise.resolve(Object.create(null)),
      baseModePaths.length > 0
        ? git.modesAt(revs.base, baseModePaths, session.dir)
        : Promise.resolve(Object.create(null)),
    ]);
    if (headModes && headModePaths.every((p) => Object.hasOwn(headModes, p)))
      headModeMap = headModes;
    else complete = false;
    if (baseModes && baseModePaths.every((p) => Object.hasOwn(baseModes, p)))
      baseModeMap = baseModes;
    else complete = false;
  }
  return {
    files: mergeFileModes(filesWithBlobs, headModeMap, baseModeMap),
    complete,
  };
};

/** A file's changed lines in its diff: added new-side and removed old-side lines. */
export function changedLinesOf(file: DiffFileInput): { add: Set<number>; del: Set<number> } {
  const add = new Set<number>();
  const del = new Set<number>();
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type === "add" && line.newNumber !== null) add.add(line.newNumber);
      if (line.type === "del" && line.oldNumber !== null) del.add(line.oldNumber);
    }
  }
  return { add, del };
}

export const fileKeyOf = (f: { oldPath: string | null; path: string | null }): string =>
  `${f.oldPath}\0${f.path}`;

/**
 * Warms the `scopeDiffCache` entry `scopeDiffLoad` reads, ahead of critical
 * sections; concurrent loads of one entry share one run.
 */
export const prefetchScopeDiff = async (
  session: Session,
  revs: ResolvedScopeOids,
  mode: WhitespaceMode,
): Promise<void> => {
  await scopeDiffLoad(session, revs, mode);
};

/**
 * A scope's `-U1` diff, every file carrying its blobs — what projection,
 * coverage and the shape read. `"hidden"` is the review overlay: each file of
 * the shown load with its hidden view's hunks, `suppressed` on a file the
 * hidden pane leaves out (design 2026-12-09 §4.1); it runs no git of its own.
 * Cached per session and revision pair for the session's lifetime: revisions
 * never change, so no review write invalidates it. Concurrent loads join one
 * run. A failed diff or blob lookup is not cached (a successful empty diff
 * is), so a transient git failure does not stick; `cached` says which it was.
 * Records' consumers (projection, coverage, writes) need the blobs, so what
 * they derive from an uncached load is not cached either; the shape reads
 * rows only, so it caches whenever git diff itself succeeded (see
 * `scopeDiffFailed`). Callers must not mutate the files.
 */
export const scopeDiffLoad = async (
  session: Session,
  revs: ResolvedScopeOids,
  mode: WhitespaceMode,
): Promise<{ files: DiffFileInput[]; cached: boolean }> => {
  const cache = marksCachesOf(sessionScopeOf(session)).scopeDiffCache;
  const key = `${revs.base}\x1f${revs.head}\x1f${mode}`;
  const answer = await cache.get(session, key, async () => {
    if (mode === "hidden") {
      const shown = await scopeDiffLoad(session, revs, "shown");
      const value = overlayFilesOf(shown.files.map((f) => diffEntryFor(f, 1, true)));
      return { kind: shown.cached ? "ok" : "failure", value } as const;
    }
    const raw = await git.rawDiffOrNull({
      base: revs.base,
      head: revs.head,
      context: 1,
      dir: session.dir,
    });
    // A diff whose files can't all be read is a failed diff: no rows at all,
    // never rows the pane would align differently.
    const shown =
      raw === null
        ? null
        : await shownDiffFiles(raw, { context: 1, dir: session.dir }).catch(() => null);
    const { files, complete } = await withBlobs(session, revs, shown ?? []);
    return { kind: shown !== null && complete ? "ok" : "failure", value: files } as const;
  });
  return { files: answer.value, cached: answer.kind === "ok" };
};

/**
 * Whether a `scopeDiffLoad` answer means git diff itself failed: an uncached
 * load with no files (a successful empty diff is cached, and an uncached load
 * with files only missed a blob lookup — its files are valid).
 */
export const scopeDiffFailed = (load: { files: readonly unknown[]; cached: boolean }): boolean =>
  !load.cached && load.files.length === 0;

/** The files of `scopeDiffLoad`. */
export const scopeDiffFiles = async (
  session: Session,
  revs: ResolvedScopeOids,
  mode: WhitespaceMode,
): Promise<DiffFileInput[]> => (await scopeDiffLoad(session, revs, mode)).files;

/** The scope diff `prefetchScopeDiff` cached for `revs`, or null when it has none. */
export const cachedScopeDiff = (
  session: Session,
  revs: ResolvedScopeOids,
  mode: WhitespaceMode,
): DiffFileInput[] | null => {
  const scope = session.owner.scope;
  return (
    marksCachesOf(scope).scopeDiffCache.peek(session, `${revs.base}\x1f${revs.head}\x1f${mode}`)
      ?.value ?? null
  );
};

/** One file's projected coverage in a scope. */
export interface ProjectedFile {
  newLines: Set<number>;
  oldLines: Set<number>;
  /** Each covered new-side line's owners: the contexts of the marks covering it ("" for none). */
  newOwners: Map<number, Set<ViewContext>>;
  /** Each covered old-side line's owners, as `newOwners`. */
  oldOwners: Map<number, Set<ViewContext>>;
}

/** A scope file's identity as `recordRelates` compares a record against it. */
type ProjectionTarget = RelationTarget & {
  oldBlob: string;
  newBlob: string;
};

const projectionTarget = (
  inc: Incarnations,
  file: DiffFileInput,
  revs: ResolvedScopeOids,
  claimed: ReadonlySet<string>,
): ProjectionTarget => ({
  ...relationTarget(inc, file, revs, claimed),
  oldBlob: file.oldBlob ?? ABSENT_BLOB,
  newBlob: file.blob ?? ABSENT_BLOB,
});

/**
 * `indexRecords` over `session.state.marks`, kept while that array and the
 * session's incarnations are the same: every projection of one write (every
 * view `viewsOf` reports) shares one index.
 */
export const markIndex = (
  inc: Incarnations,
  records: readonly RelatableRecord[],
  cache?: Cache<readonly RelatableRecord[], { inc: Incarnations; index: RecordIndex }>,
): RecordIndex => {
  const hit = cache?.peek(records)?.value;
  if (hit && hit.inc === inc) return hit.index;
  const index = indexRecords(inc, records);
  cache?.put(records, { kind: "ok", value: { inc, index } });
  return index;
};

/** Whether `mark`'s old lines say anything of `oldBlob`: an exact mark's stay in their own. */
export const reachesOld = (mark: Mark, oldBlob: string): boolean =>
  !mark.exact || mark.oldBlob === oldBlob;

export interface RelatedRecordSide {
  mark: Mark;
  markBlob: string;
  targetBlob: string;
  path: string;
  range: readonly [number, number];
  owner: ViewContext;
  file: DiffFileInput;
  targetPath: string;
  side: "new" | "old";
}

function* walkRelatedRecordSides(
  revs: ResolvedScopeOids,
  diffFiles: readonly DiffFileInput[],
  records: readonly Mark[],
  inc: Incarnations,
  scope?: DisposerScope,
): Generator<RelatedRecordSide> {
  if (records.length === 0 || diffFiles.length === 0) return;
  const claimed = claimedPaths(diffFiles);
  const cache = scope ? marksCachesOf(scope).markIndexCache : undefined;
  const index = markIndex(inc, records, cache);

  for (const file of diffFiles) {
    const targetPath = file.path ?? file.oldPath!;
    if (!targetPath) continue;

    const fileBlob = file.blob ?? ABSENT_BLOB;
    const fileOldBlob = file.oldBlob ?? ABSENT_BLOB;
    const target = projectionTarget(inc, file, revs, claimed);

    for (const i of index.candidates(target)) {
      const mark = records[i]!;
      if (!recordRelates(inc, mark, target)) continue;
      const owner = mark.context ?? "";
      if (mark.newRange !== null) {
        yield {
          mark,
          markBlob: mark.newBlob,
          targetBlob: fileBlob,
          path: targetPath,
          range: mark.newRange,
          owner,
          file,
          targetPath,
          side: "new",
        };
      }
      if (mark.oldRange !== null && reachesOld(mark, fileOldBlob)) {
        yield {
          mark,
          markBlob: mark.oldBlob,
          targetBlob: fileOldBlob,
          path: file.oldPath ?? targetPath,
          range: mark.oldRange,
          owner,
          file,
          targetPath,
          side: "old",
        };
      }
    }
  }
}

/**
 * The line maps projecting `records` onto `scope` reads: distinct
 * (from blob, to blob, path) pairs whose blobs differ and are both present.
 * Reads the scope diff from the cache `prefetchScopeDiff` warms.
 */
export const lineMapPairsFor = async (
  session: Session,
  scope: ScopeArg,
  records: readonly Mark[],
): Promise<{ from: string; to: string; path: string }[]> => {
  if (records.length === 0) return [];
  const revs = await scopeRevs(session, scope);
  const diffFiles = (await scopeDiffLoad(session, revs, "shown")).files;
  const inc = await sessionIncarnations(session);
  const seen = new Set<string>();
  const pairs: { from: string; to: string; path: string }[] = [];
  const sc = session.owner.scope;
  for (const item of walkRelatedRecordSides(revs, diffFiles, records, inc, sc)) {
    if (
      item.markBlob !== item.targetBlob &&
      item.markBlob !== ABSENT_BLOB &&
      item.targetBlob !== ABSENT_BLOB
    ) {
      const key = `${item.markBlob}\x1f${item.targetBlob}\x1f${item.path}`;
      if (!seen.has(key)) {
        seen.add(key);
        pairs.push({ from: item.markBlob, to: item.targetBlob, path: item.path });
      }
    }
  }
  return pairs;
};

/** Scopes whose diffs `prefetchLineMaps` loads at once (each a few short git reads). */
const SCOPE_PREFETCH_CONCURRENCY = 4;

/** Line maps `prefetchLineMaps` reads at once (one `git diff` each). */
const LINE_MAP_PREFETCH_CONCURRENCY = 8;

/**
 * Warms every line map projecting the session's marks (plus `planned`, the
 * records a write is about to create) onto each of `scopes` will read: the
 * scopes' diffs four at a time, then the line maps eight at a time.
 */
export const prefetchLineMaps = async (
  session: Session,
  scopes: readonly ScopeArg[],
  planned: readonly Mark[] = [],
  mode: WhitespaceMode,
): Promise<void> => {
  const currentMarks = session.state.marks ?? [];
  const hasRecords = currentMarks.length > 0 || planned.length > 0;
  if (!hasRecords && mode !== "hidden") return;

  const allRecords = hasRecords ? [...currentMarks, ...planned] : [];
  const pairMap = new Map<string, { from: string; to: string; path: string }>();

  const scopePairs = await mapBounded(scopes, SCOPE_PREFETCH_CONCURRENCY, async (scope) => {
    try {
      if (hasRecords) {
        await prefetchScopeDiff(session, await scopeRevs(session, scope), "shown");
      }
      if (mode !== "shown") {
        await prefetchScopeDiff(session, await scopeRevs(session, scope), mode);
      }
    } catch {
      // Errors are swallowed
    }
    return hasRecords ? lineMapPairsFor(session, scope, allRecords) : [];
  });

  if (!hasRecords) return;

  for (const pairs of scopePairs) {
    for (const pair of pairs) {
      const key = `${pair.from}\x1f${pair.to}\x1f${pair.path}`;
      if (!pairMap.has(key)) {
        pairMap.set(key, pair);
      }
    }
  }

  await mapBounded([...pairMap.values()], LINE_MAP_PREFETCH_CONCURRENCY, (pair) =>
    getBlobLineMap(session, pair.from, pair.to, pair.path).then(
      () => {},
      () => {},
    ),
  );
};

/**
 * Runs `prepare` until the records and history it prepared against are
 * still current, at most three times (spec F5): a write or deepen that lands
 * during the awaits makes it prepare again; after the third try the caller
 * proceeds and projects synchronously against the current state.
 */
export const prepareUntilStable = async (
  session: Session,
  prepare: () => Promise<void>,
): Promise<void> => {
  for (let tryCount = 0; tryCount < 3; tryCount++) {
    const marksBefore = session.state.marks;
    const acksBefore = session.state.acks;
    const genBefore = historyGeneration(session);

    await prepare();

    const marksAfter = session.state.marks;
    const acksAfter = session.state.acks;
    const genAfter = historyGeneration(session);

    if (marksBefore === marksAfter && acksBefore === acksAfter && genBefore === genAfter) {
      return;
    }
  }
};

/**
 * Projects all marks onto the target scope's diff.
 * Server, pure, unit-tested.
 *
 * For each mark and each file in the target scope whose blobs relate to mark:
 * 1. If file.blob === mark.newBlob: newRange is covered.
 * 2. Else compute lineMap(mark.newBlob -> file.blob), map the range with mapRange.
 * 3. Same for oldBlob / oldRange against file pre-image blob.
 * 4. line map 'absent' covers nothing.
 * Coverage is intersected with actual changed lines (add lines by newNumber,
 * del by oldNumber), and each covered line records the contexts of the marks
 * covering it.
 */
export const projectMarks = async (
  session: Session,
  commitOrRange: ScopeArg,
  mode: WhitespaceMode,
  options?: ProjectMarksOptions,
): Promise<Map<string, ProjectedFile>> =>
  (await readProjection(session, commitOrRange, mode, options)).files;

/** `projectMarks`, saying whether git answered all it was asked: without that, lines may be missing. */
export const readProjection = async (
  session: Session,
  commitOrRange: ScopeArg,
  mode: WhitespaceMode,
  options?: ProjectMarksOptions,
): Promise<{ files: Map<string, ProjectedFile>; complete: boolean }> => {
  const marksRef = session.state.marks;
  const marks = options?.marks ?? marksRef ?? [];
  if (marks.length === 0) {
    return { files: new Map(), complete: true };
  }

  const cacheable =
    !options?.diffFiles && !options?.lineMapFn && !options?.incarnations && !options?.marks;
  const revs = await scopeRevs(session, commitOrRange);
  const scopeKey = `${revsKeyOf(commitOrRange, revs)}\x1f${mode}`;
  const gen = historyGeneration(session);

  const scope = sessionScopeOf(session);
  const cache = cacheable ? marksCachesOf(scope).projectMarksCache : undefined;

  if (cacheable && cache) {
    const cached = cache.peek(session, scopeKey)?.value;
    if (
      cached &&
      cached.marksRef === session.state.marks &&
      (cached.historyGeneration ?? cached.generation) === gen
    ) {
      return { files: cached.result, complete: true };
    }
  }

  let diffFiles: DiffFileInput[];
  /** Whether git gave the diff and its blobs in full. */
  let diffRead: boolean;
  if (options?.diffFiles) {
    ({ files: diffFiles, complete: diffRead } = await withBlobs(session, revs, options.diffFiles));
  } else {
    ({ files: diffFiles, cached: diffRead } = await scopeDiffLoad(session, revs, mode));
  }

  const inc = options?.incarnations ?? (await sessionIncarnations(session));

  const result = new Map<string, ProjectedFile>();

  const lineMaps = lineMapReader(session);

  /**
   * The line map from a record's blob to the target's: none needed for the
   * same blob or an absent side, and read from the session's cache without
   * waiting when it is already there.
   */
  const lineMapOf = (
    markBlob: string,
    targetBlob: string,
    path: string,
  ): LineMapPayload | Promise<LineMapPayload> | null => {
    if (markBlob === targetBlob) return SAME_LINE_MAP;
    if (markBlob === ABSENT_BLOB || targetBlob === ABSENT_BLOB) return null;
    if (options?.lineMapFn) return options.lineMapFn(markBlob, targetBlob);
    return lineMaps.of(markBlob, targetBlob, path);
  };

  /** Adds `range`'s lines that land on `changed` in the target blob, owned by `owner`. */
  const cover = (
    range: readonly [number, number],
    lm: LineMapPayload | null,
    changed: ReadonlySet<number>,
    covered: Set<number>,
    owners: Map<number, Set<ViewContext>>,
    owner: ViewContext,
  ): void => {
    const add = (line: number): void => {
      if (!changed.has(line)) return;
      covered.add(line);
      const set = owners.get(line);
      if (set) set.add(owner);
      else owners.set(line, new Set([owner]));
    };
    if (lm === null) return;
    if (lm.status === "same") {
      for (let l = range[0]; l <= range[1]; l++) add(l);
    } else if (lm.status === "mapped") {
      for (const l of mapRange(lm.hunks, range)) add(l);
    }
  };

  const fileLines = new Map<DiffFileInput, { add: Set<number>; del: Set<number> }>();
  for (const file of diffFiles) {
    const targetPath = file.path ?? file.oldPath!;
    if (!targetPath) continue;

    fileLines.set(file, changedLinesOf(file));

    result.set(targetPath, {
      newLines: new Set(),
      oldLines: new Set(),
      newOwners: new Map(),
      oldOwners: new Map(),
    });
  }

  for (const item of walkRelatedRecordSides(revs, diffFiles, marks, inc, scope)) {
    const projected = result.get(item.targetPath);
    if (!projected) continue;
    const lines = fileLines.get(item.file)!;
    const pending = lineMapOf(item.markBlob, item.targetBlob, item.path);
    const lm = pending instanceof Promise ? await pending : pending;
    if (item.side === "new") {
      cover(item.range, lm, lines.add, projected.newLines, projected.newOwners, item.owner);
    } else {
      cover(item.range, lm, lines.del, projected.oldLines, projected.oldOwners, item.owner);
    }
  }

  // A projection over a load that was not cached, or over versions git could
  // not compare (a failed lookup), is not cached either, so the next read
  // retries instead of keeping its gaps. It is keyed by the marks it read: a
  // write that landed while it ran makes the entry miss rather than serve a
  // stale projection as current.
  const complete = diffRead && lineMaps.isComplete();
  if (!complete) recordReadIncomplete();
  if (cacheable && complete && cache && historyGeneration(session) === gen) {
    cache.put(session, scopeKey, {
      kind: "ok",
      value: { marksRef, historyGeneration: gen, generation: gen, result },
    });
  }

  return { files: result, complete };
};

/** One side of a projection as sorted lines and each line's sorted owners, in parallel. */
const serializeSide = (
  lines: Set<number>,
  owners: Map<number, Set<ViewContext>>,
): { lines: number[]; owners: string[][] } => {
  const sorted = Array.from(lines).toSorted((a, b) => a - b);
  return {
    lines: sorted,
    owners: sorted.map((line) => Array.from(owners.get(line) ?? []).toSorted()),
  };
};

/**
 * Serializes projected coverage into a JSON-safe object: each side's lines
 * sorted, with each line's owning contexts (sorted) in a parallel array.
 */
export const serializeCoverage = (
  coverage: Map<string, ProjectedFile>,
): Record<string, FileCoveragePayload> => {
  const obj: Record<string, FileCoveragePayload> = Object.create(null);
  for (const [path, cov] of coverage.entries()) {
    const n = serializeSide(cov.newLines, cov.newOwners);
    const o = serializeSide(cov.oldLines, cov.oldOwners);
    obj[path] = { newLines: n.lines, oldLines: o.lines, newOwners: n.owners, oldOwners: o.owners };
  }
  return obj;
};

/* -------------------------------------------------------- unplaced reviews */

/**
 * How many marks match no file of this PR at any revision (spec §5.9): their
 * blobs are neither at head, nor in any commit, nor at base for a file
 * removed at head — typically reviews made before a force-push.
 */
export const unplacedReviewCount = async (session: Session): Promise<number> => {
  const marks = session.state.marks;
  if (!marks || marks.length === 0) return 0;
  const scope = sessionScopeOf(session);
  const cache = marksCachesOf(scope).knownBlobsCache;

  const answer = await cache.get(session, async () => {
    const knownBlobs = new Set<string>();
    try {
      if (session.dir) {
        const hFiles = (await review.headShape(session)).files;
        const removedHeadPaths: string[] = [];
        for (const f of hFiles) {
          if (f.blob && f.blob !== ABSENT_BLOB) knownBlobs.add(f.blob);
          if (f.status === "removed") removedHeadPaths.push(f.oldPath || f.path);
        }
        if (removedHeadPaths.length > 0) {
          const baseBlobs = await git.blobsAt(session.base, removedHeadPaths, session.dir);
          for (const b of Object.values(baseBlobs)) {
            if (b && b !== ABSENT_BLOB) knownBlobs.add(b);
          }
        }

        const cShapes = await review.commitShapes(session);
        for (const cs of cShapes) {
          for (const f of cs.files) {
            if (f.blob && f.blob !== ABSENT_BLOB) knownBlobs.add(f.blob);
          }
        }
      }
    } catch {
      // Tests or shallow environment
    }
    return { kind: "ok", value: knownBlobs };
  });

  const knownBlobs = answer.value;
  let unplaced = 0;
  for (const mark of marks) {
    if (isLost(mark)) continue;
    const hasNew = mark.newBlob !== ABSENT_BLOB && knownBlobs.has(mark.newBlob);
    const hasOld = mark.oldBlob !== ABSENT_BLOB && knownBlobs.has(mark.oldBlob);
    if (!hasNew && !hasOld) {
      unplaced++;
    }
  }
  return unplaced;
};
