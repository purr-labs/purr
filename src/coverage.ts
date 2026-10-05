// The one effective-coverage function (spec §2.4). Every consumer of "is this
// reviewed" (line shading, hunk toggles, file checkbox, commit rail, progress,
// GitHub Viewed) goes through here and reads the same answer.

import type { CoverageCounts, FileAck } from "@purr/api-types";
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
} from "./incarnations.ts";
import type { Session } from "./review.ts";
import type { ResolvedScopeOids } from "./scope.ts";
import * as store from "./state.ts";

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
}

const pathOf = (file: DiffFileInput): string => (file.path ?? file.oldPath)!;

/**
 * Whether an ack relates to the scope's file (same incarnation, else same
 * path) — see `recordRelates`. The write path matches acks the same way, so
 * a check never dedups against, and an uncheck never removes, an ack of
 * another incarnation of the path.
 */
export const ackRelates = (inc: Incarnations, ack: FileAck, target: RelationTarget): boolean =>
  recordRelates(
    inc,
    {
      path: ack.change.newPath ?? ack.change.oldPath ?? undefined,
      markedAt: ack.markedAt ?? "",
      identityAt: ack.identityAt,
    },
    target,
  );

/**
 * Coverage from the review records (marks, acks) alone, and in All changes
 * the signal's standing lines (`signal`, null elsewhere). `cacheable` is
 * false when the scope diff behind it was not cached (a failed lookup), so
 * the answer is recomputed rather than kept.
 */
const recordCoverage = async (
  session: Session,
  scope: ScopeArg,
  signal: ChangedSinceReview | null,
  markList: store.ReviewState["marks"],
  acks: store.ReviewState["acks"],
): Promise<{ result: Map<string, FileCoverage>; cacheable: boolean }> => {
  const out = new Map<string, FileCoverage>();
  // No record covers anything: skip the scope diff entirely (callers read a
  // missing file as uncovered), so opening an unreviewed PR spawns nothing here.
  if (markList.length === 0 && acks.length === 0) return { result: out, cacheable: true };

  const revs = await marks.scopeRevs(session, scope);
  const { files, cached } = await marks.scopeDiffLoad(session, revs);
  const claimed = claimedPaths(files);
  const projected = markList.length > 0 ? await marks.projectMarks(session, scope) : null;
  let inc: Incarnations | null = null;

  for (const file of files) {
    const path = pathOf(file);
    const outstanding = signal?.outstanding.get(path) ?? 0;
    const renamed = signal?.renamed.has(path) ?? false;
    if (isLineless(file)) {
      out.set(path, {
        path,
        covered: 0,
        total: 0,
        outstanding,
        reviewed:
          outstanding === 0 &&
          acked(session, file, revs, (inc ??= await sessionIncarnations(session)), claimed),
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
  return { result: out, cacheable: cached };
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

const cache = new WeakMap<
  Session,
  Map<
    string,
    {
      marksRef: unknown;
      acksRef: unknown;
      generation: number;
      signal: ChangedSinceReview | null;
      result: Map<string, FileCoverage>;
    }
  >
>();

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
  scope?: ScopeArg,
): Promise<Map<string, FileCoverage>> => {
  let perSession = cache.get(session);
  if (!perSession) {
    perSession = new Map();
    cache.set(session, perSession);
  }
  const gen = historyGeneration(session);
  const name = marks.scopeKeyOf(scope);
  const key = marks.revsKeyOf(scope, await marks.scopeRevs(session, scope));
  // The records this answer is computed from, captured before any await: a
  // write that lands meanwhile replaces the arrays, so the entry kept below
  // is keyed by what was actually read and simply misses afterwards.
  const marksRef = session.state.marks;
  const acksRef = session.state.acks;
  const signal = name === HEAD_SCOPE ? await changedSinceReview(session) : null;
  const entry = perSession.get(key);
  if (
    entry &&
    entry.marksRef === marksRef &&
    entry.acksRef === acksRef &&
    entry.generation === gen &&
    entry.signal === signal
  ) {
    return entry.result;
  }
  const { result, cacheable } = await recordCoverage(session, scope, signal, marksRef, acksRef);
  if (cacheable && historyGeneration(session) === gen) {
    perSession.set(key, { marksRef, acksRef, generation: gen, signal, result });
  } else if (!cacheable) {
    perSession.delete(key);
  }
  return result;
};

/** Whether `path` is reviewed in `scope` (see `scopeCoverage`). */
export const fileReviewedAt = async (
  session: Session,
  scope: ScopeArg,
  path: string,
): Promise<boolean> => (await scopeCoverage(session, scope)).get(path)?.reviewed ?? false;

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
        ...(cov.outstanding > 0 && !cov.renamed && cov.covered >= cov.total
          ? { checkWritesNothing: true as const }
          : {}),
      }
    : { covered: 0, total: file.additions + file.deletions };
