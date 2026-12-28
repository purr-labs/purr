// The one effective-coverage function (spec §2.4). Every consumer of "is this
// reviewed" (line shading, hunk toggles, file checkbox, commit rail, progress,
// GitHub Viewed) goes through here and reads the same answer.

import type { CoverageCounts, FileAck, WhitespaceMode } from "@purr/api-types";
import { HEAD_SCOPE } from "@purr/scope";
import { changedSinceReview, type ChangedSinceReview } from "./changedSinceReview.ts";
import { historyGeneration } from "./historyGeneration.ts";
import * as marks from "./marks.ts";
import type { DiffFileInput, ScopeArg } from "./marks.ts";
import { changeIdentityOf, isLineless, sameChange } from "./records.ts";
import {
  claimedPaths,
  recordRelates,
  relationTarget,
  sessionIncarnations,
  type Incarnations,
  type RelationTarget,
  type RelatableRecord,
} from "./incarnations.ts";
import { sessionScopeOf, type Session } from "./review.ts";
import type { ResolvedScopeOids } from "./scope.ts";
import { recordReadIncomplete } from "./readCollector.ts";
import * as store from "./state.ts";
import {
  createPartitionedCache,
  createWeakOwnerMemo,
  type DisposerScope,
  type PartitionedCache,
} from "./cache.ts";

/** One file's effective coverage in a scope. */
export interface FileCoverage {
  path: string;
  /** Changed lines covered by projected marks. */
  covered: number;
  /** Changed lines in the scope's whitespace-sensitive diff (0 for a line-less change). */
  total: number;
  /**
   * All changes only: reviewed lines a later push took away that still stand
   * out (spec §5.7); 0 in every other scope.
   */
  outstanding: number;
  /**
   * Every changed line covered — or, for a line-less change, an ack with an
   * equal ChangeIdentity — and nothing outstanding.
   */
  reviewed: boolean;
  /** All changes only: whether a rename item stands for the file. */
  renamed?: boolean;
  /** Hidden mode only: every change of the file is whitespace and nothing it lost since a review is left, so nothing is asked of the reader; out of every count. */
  nothingToReview?: true;
  /** A line-less change (rename, mode change, binary): reviewed by an ack with an equal ChangeIdentity. */
  lineless?: true;
}

const pathOf = (file: DiffFileInput): string => (file.path ?? file.oldPath)!;

/**
 * Whether an ack relates to the scope's file (same incarnation, else same
 * path) — see `recordRelates`. The write path matches acks the same way, so
 * a check never dedups against, and an uncheck never removes, an ack of
 * another incarnation of the path.
 */
export const ackRelates = (inc: Incarnations, ack: FileAck, target: RelationTarget): boolean =>
  recordRelates(inc, ackRecord(ack), target);

/** An ack's anchor, as relation reads it. */
export const ackRecord = (ack: FileAck): RelatableRecord => ({
  path: ack.change.newPath ?? ack.change.oldPath ?? undefined,
  markedAt: ack.markedAt ?? "",
  identityAt: ack.identityAt,
});

/**
 * Whether hiding whitespace leaves the file no line to review: the hidden
 * overlay's file is one the hidden pane leaves out (`overlayFilesOf`). What a
 * push removed since its review can still be left of it.
 */
export const hasNoLinesWhileHidden = (file: DiffFileInput): boolean => file.suppressed === true;

/** Whether a file asks something of the reader: everything but a file with nothing to review in this mode. The one predicate for counting. */
export const countsForReview = (cov: FileCoverage | undefined): boolean =>
  cov?.nothingToReview !== true;

export interface TallyFile {
  path: string;
  additions: number;
  deletions: number;
  generated: boolean;
}

export interface ScopeTally {
  /** Paths that count, in input order. */
  counted: string[];
  /** Counted files that read reviewed. */
  reviewed: number;
  lines: { total: number; reviewed: number };
  linesExcludingGenerated: { total: number; reviewed: number };
}

/**
 * What a scope's listed files ask of the reader and how much is done. Pure:
 * callers already hold the files and the coverage map. A file's units are
 * its numstat churn with whitespace shown, the numbers its row in the file
 * list carries, and its coverage total with whitespace hidden (0 when absent).
 * A repaired file (realign.ts) has a few more rows than its churn, so what is
 * covered counts in proportion; a reviewed file counts all of them.
 */
export const scopeTally = (
  files: readonly TallyFile[],
  coverage: ReadonlyMap<string, FileCoverage>,
  mode: WhitespaceMode,
): ScopeTally => {
  const tally: ScopeTally = {
    counted: [],
    reviewed: 0,
    lines: { total: 0, reviewed: 0 },
    linesExcludingGenerated: { total: 0, reviewed: 0 },
  };
  for (const file of files) {
    const cov = coverage.get(file.path);
    if (!countsForReview(cov)) continue;
    tally.counted.push(file.path);
    const churn = file.additions + file.deletions;
    const units = mode === "hidden" ? (cov?.total ?? 0) : churn;
    // Rounded down: a file with a line left never counts all its units.
    const covered = cov?.reviewed
      ? units
      : cov && cov.total > 0
        ? Math.floor((cov.covered * units) / cov.total)
        : 0;
    if (cov?.reviewed) tally.reviewed += 1;
    tally.lines.total += units;
    tally.lines.reviewed += covered;
    if (!file.generated) {
      tally.linesExcludingGenerated.total += units;
      tally.linesExcludingGenerated.reviewed += covered;
    }
  }
  return tally;
};

/**
 * Coverage from the review records (marks, acks) alone, and in All changes
 * the signal's standing lines (`signal`, null elsewhere). `cacheable` is
 * false when git failed to give the scope diff behind it, or to compare two
 * versions of a file, so the answer is recomputed rather than kept.
 */
const recordCoverage = async (
  session: Session,
  scope: ScopeArg,
  signal: ChangedSinceReview | null,
  markList: store.ReviewState["marks"],
  acks: store.ReviewState["acks"],
  mode: WhitespaceMode,
): Promise<{ result: Map<string, FileCoverage>; cacheable: boolean }> => {
  const out = new Map<string, FileCoverage>();
  // No record covers anything: skip the scope diff entirely (callers read a
  // missing file as uncovered), so opening an unreviewed PR spawns nothing here.
  // The "no records → empty map" shortcut applies only in shown mode (hidden
  // mode needs every file's total, spec §4.2).
  if (mode === "shown" && markList.length === 0 && acks.length === 0) {
    return { result: out, cacheable: true };
  }

  const revs = await marks.scopeRevs(session, scope);
  const { files, cached } = await marks.scopeDiffLoad(session, revs, mode);
  const claimed = claimedPaths(files);
  const projection = markList.length > 0 ? await marks.readProjection(session, scope, mode) : null;
  const projected = projection?.files;
  let inc: Incarnations | null = null;

  for (const file of files) {
    const path = pathOf(file);
    const outstanding = signal?.outstanding.get(path) ?? 0;
    const renamed = signal?.renamed.has(path) ?? false;

    if (hasNoLinesWhileHidden(file)) {
      out.set(path, {
        path,
        covered: 0,
        total: 0,
        outstanding,
        reviewed: false,
        ...(outstanding === 0 ? { nothingToReview: true } : {}),
      });
      continue;
    }

    if (isLineless(file)) {
      out.set(path, {
        path,
        covered: 0,
        total: 0,
        outstanding,
        reviewed:
          outstanding === 0 &&
          acked(session, file, revs, (inc ??= await sessionIncarnations(session)), claimed),
        lineless: true,
        ...(renamed ? { renamed: true } : {}),
      });
      continue;
    }
    const cov = projected?.get(path);
    const covered = (cov?.newLines.size ?? 0) + (cov?.oldLines.size ?? 0);
    const total = file.additions + file.deletions;
    out.set(path, {
      path,
      covered,
      total,
      outstanding,
      reviewed: covered === total && outstanding === 0,
      ...(renamed ? { renamed: true } : {}),
    });
  }
  return { result: out, cacheable: cached && (projection?.complete ?? true) };
};

/** Whether some ack reviews a line-less file: an equal ChangeIdentity on the same file. */
const acked = (
  session: Session,
  file: DiffFileInput,
  revs: ResolvedScopeOids,
  inc: Incarnations,
  claimed: ReadonlySet<string>,
): boolean => {
  if (session.state.acks.length === 0) return false;
  const change = changeIdentityOf(
    file,
    file.oldBlob ?? store.ABSENT_BLOB,
    file.blob ?? store.ABSENT_BLOB,
  );
  const target = relationTarget(inc, file, revs, claimed);
  return session.state.acks.some((a) => sameChange(a.change, change) && ackRelates(inc, a, target));
};

export interface ScopeCoverageEntry {
  revision: number;
  marksRef: unknown;
  acksRef: unknown;
  generation: number;
  signal: ChangedSinceReview | null;
  result: Map<string, FileCoverage>;
}

const scopeCoverageCacheOf = createWeakOwnerMemo<
  DisposerScope,
  PartitionedCache<Session, string, ScopeCoverageEntry>
>((scope) =>
  createPartitionedCache<Session, string, ScopeCoverageEntry>(
    {
      name: "scope-coverage",
      invalidation: {
        on: "never",
        why: "coverage calculation is a pure function of review marks and git diff",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 100,
    },
    { scope },
    (k) => k,
  ),
);

/**
 * Every changed file's effective coverage in `scope` (default: all changes),
 * keyed by path (the old path for a removal). A file no record touches may
 * be missing: read a missing entry as nothing covered and not reviewed.
 *
 * Memoised per session and scope while `session.state.marks` and
 * `session.state.acks` are the same arrays — every writer replaces them
 * rather than mutating them — and, in All changes, while the signal is the
 * same answer: a complete one is memoised on the same arrays, and one git
 * only half gave is a new object on every call, so the coverage built on it
 * is recomputed until git answers in full.
 */
export const scopeCoverage = async (
  session: Session,
  scope: ScopeArg,
  mode: WhitespaceMode,
): Promise<Map<string, FileCoverage>> => (await readCoverage(session, scope, mode)).coverage;

/** A scope's coverage, and whether git gave the diff behind it. */
export interface CoverageRead {
  coverage: Map<string, FileCoverage>;
  /** False when the diff could not be read: a file missing from it says nothing about the file. */
  diffRead: boolean;
}

/** `scopeCoverage`, saying whether its diff was read. */
export const readCoverage = async (
  session: Session,
  scope: ScopeArg,
  mode: WhitespaceMode,
): Promise<CoverageRead> => {
  const revision = session.ledger.revision;
  const marksRef = session.state.marks;
  const acksRef = session.state.acks;
  const ownerScope = sessionScopeOf(session);
  const cache = scopeCoverageCacheOf(ownerScope);
  const gen = historyGeneration(session);
  const name = marks.scopeKeyOf(scope);
  const revsKey = marks.revsKeyOf(scope, await marks.scopeRevs(session, scope));
  const key = `${revsKey}\x1f${mode}`;
  const signal = name === HEAD_SCOPE ? await changedSinceReview(session) : null;
  const entry = cache.peek(session, key)?.value;
  if (
    entry &&
    entry.revision === session.ledger.revision &&
    entry.marksRef === marksRef &&
    entry.acksRef === acksRef &&
    entry.generation === gen &&
    entry.signal === signal
  ) {
    return { coverage: entry.result, diffRead: true };
  }
  const { result, cacheable } = await recordCoverage(
    session,
    scope,
    signal,
    marksRef,
    acksRef,
    mode,
  );
  if (!cacheable) {
    recordReadIncomplete();
    cache.delete(session, key);
  } else if (historyGeneration(session) === gen) {
    cache.put(session, key, {
      kind: "ok",
      value: { revision, marksRef, acksRef, generation: gen, signal, result },
    });
  }
  return { coverage: result, diffRead: cacheable };
};

/**
 * All changes' coverage, for deciding GitHub's Viewed flags from it or purr's
 * records from them. Throws when git could not give the diff: every file would
 * read as unreviewed.
 */
export const headCoverageInFull = async (
  session: Session,
  mode: WhitespaceMode,
): Promise<Map<string, FileCoverage>> => {
  const { coverage, diffRead } = await readCoverage(session, undefined, mode);
  if (!diffRead) throw new Error("could not read the diff; Viewed flags left as they are");
  return coverage;
};

/** Whether `path` is reviewed in `scope` (see `scopeCoverage`). */
export const fileReviewedAt = async (
  session: Session,
  scope: ScopeArg,
  path: string,
  mode: WhitespaceMode,
): Promise<boolean> => (await scopeCoverage(session, scope, mode)).get(path)?.reviewed ?? false;

/**
 * A file's coverage as a payload carries it. A file without an entry has
 * nothing covered, and its own churn stands in as the total. `outstanding`
 * is present only when something stands out.
 */
export const coverageCounts = (
  cov: FileCoverage | undefined,
  file: { additions: number; deletions: number },
): CoverageCounts =>
  cov
    ? {
        covered: cov.covered,
        total: cov.total,
        ...(cov.outstanding > 0 ? { outstanding: cov.outstanding } : {}),
      }
    : { covered: 0, total: file.additions + file.deletions };
