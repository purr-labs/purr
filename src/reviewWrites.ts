// The one code path that mutates review records (marks and acks) for a review
// gesture: line marks, file checks, bulk checks, and the GitHub Viewed import
// (spec §3). Routes are thin over it. A write pins the view's revisions,
// applies every change as a unit — a failure restores the exact prior arrays
// and records no transaction — persists once, pushes the Undo entry, and
// reports each affected file's All-changes transition for the Viewed push.

import { randomUUID } from "node:crypto";
import type {
  FileAck,
  FileRollupResult,
  FileStatus,
  FileViewUpdate,
  Mark,
  MarkBatchResponse,
  MarkChange,
  OpStepReviewResponse,
  ReviewSummary,
  ScopeOpsListPayload,
  Side,
  UndoLocation,
  UndoTop,
  WhitespaceMode,
} from "@purr/api-types";
import { resolveFirstParentOid } from "@purr/ops";
import { formatScope, HEAD_SCOPE, parseScope, type Scope } from "@purr/scope";
import { ownerOf } from "./cache.ts";
import {
  ackRelates,
  coverageCounts,
  fileReviewedAt,
  nothingToReviewWhileHidden,
  scopeCoverage,
} from "./coverage.ts";
import * as git from "./git.ts";
import { currentWhitespaceMode } from "./whitespaceMode.ts";
import {
  identityOf,
  resolutionOf,
  resolvedScope,
  ensureScope,
  createScopeDeps,
  type ResolvedScope,
} from "./scopeResolver.ts";
import {
  claimedPaths,
  fileIncarnation,
  identityRevOf,
  recordRelates,
  relationTarget,
  sessionIncarnations,
  type Incarnations,
  type RelationTarget,
} from "./incarnations.ts";
import { ensureSignalScopes, standingItemsOf } from "./changedSinceReview.ts";
import * as marks from "./marks.ts";
import type { DiffFileInput, ScopeArg, SideChange } from "./marks.ts";
import {
  parseScopeArg as parseOpsScopeArg,
  resolveScopeOpsInternal,
  toScopeOpsListPayload,
  type ResolvedScopeOps,
} from "./ops.ts";
import { deriveResidualFilesFromShown, diffsForOpStep } from "./opsView.ts";
import { changeIdentityOf, isLineless, sameChange } from "./records.ts";
import * as review from "./review.ts";
import type { Session } from "./review.ts";
import type { RecordFields } from "./ledger.ts";
import {
  prepareTransaction,
  prepareUndo,
  stackDepth,
  topTransactionId,
  undoTop,
  type PreparedTransaction,
  type RecordSet,
  type TransactionMeta,
} from "./reviewUndo.ts";
import { BadRequest } from "./scope.ts";
import * as store from "./state.ts";
import { viewContextOf } from "./viewContext.ts";
import { modeFlipChanges, verdictChanges, type Verdicts } from "./viewedPolicy.ts";
import type { ViewedChange } from "./viewedSync.ts";
import type { CarryOverPlan, CarryPiece } from "./carryOver.ts";

export class CommittedError extends Error {
  readonly committed: number;
  override readonly cause: unknown;
  constructor(committed: number, cause: unknown) {
    super(`review write committed at revision ${committed} but failed to answer`, { cause });
    this.name = "CommittedError";
    this.committed = committed;
    this.cause = cause;
  }
}

export class BusyError extends BadRequest {}

export interface ReviewWrite {
  /** The canonical scope string ("head" for All changes). */
  scope: string;
  /** A marks batch pins both revisions; a file check pins the head alone. */
  expectedBase?: string;
  /**
   * The view's resolved head the client last saw; a mismatch rejects the
   * write before anything changes. Every HTTP route requires it; only
   * in-process writers that read the head in the same tick may omit it.
   */
  expectedHead?: string;
  /** Line gestures. */
  changes: MarkChange[];
  /** File checks and unchecks. */
  files?: { path: string; reviewed: boolean }[];
  /** Reviewed renames (head scope only). */
  names?: { path: string }[];
  /**
   * Default true. A background write (the Viewed import) passes false: it
   * pushes no Undo entry, so it never takes the reviewer's Undo away (though
   * touching records an entry added makes that entry unsafe, which
   * `prepareUndo` detects), and it does not count as an interaction.
   */
  undoable?: boolean;
  /** Whitespace mode pinned for this write. */
  mode: WhitespaceMode;
  /** Guard evaluated before write publication; false abandons publication without writing. */
  stillCurrent?: () => boolean;
}

export interface ReviewWriteResult {
  response: MarkBatchResponse;
  /** Files whose All-changes verdict flipped: what the GitHub Viewed push needs. */
  headChanges: ViewedChange[];
  committed: number;
}

/** The key Undo transactions are held under: one per PR, stable across session rebuilds. */
export const reviewKey = (session: Session): string =>
  `${session.repo}#${session.pr.number}`.toLowerCase();

type Shape = { status: FileStatus; path: string; oldPath?: string | null };

/** A diff file's path: its new one, or its old one for a removal. */
export const pathOf = (file: { path?: string | null; oldPath?: string | null }): string =>
  (file.path ?? file.oldPath)!;

export const findFile = (files: DiffFileInput[], path: string): DiffFileInput | undefined =>
  files.find((f) => f.path === path || f.oldPath === path || f.displayPath === path);

/** A range covering every line; `clipToChangedLines` reduces it to the changed ones. */
const EVERY_LINE = { start: 1, end: Number.MAX_SAFE_INTEGER };

/** One (path, blob pair) a write touches, with its clipped side changes. */
interface Endpoint {
  path: string;
  oldBlob: string;
  newBlob: string;
  target: RelationTarget;
  identityAt: string;
  lines: { add: Set<number>; del: Set<number> };
  sideChanges: SideChange[];
  hiddenOnlyChanges: SideChange[];
}

/**
 * One affected file: its diff entry in the written scope and every head
 * path its incarnation has. One incarnation can hold several head entries:
 * a file rewritten and then renamed shows in the cumulative diff as a
 * removal plus an addition, both of it. `headPaths` is the written path
 * alone when the file is not at head. Head verdicts before the write live
 * in a shared map keyed by head path (`headBefore`).
 */
interface Affected {
  file: DiffFileInput;
  target: RelationTarget;
  identityAt: string;
  headPaths: string[];
}

/** A view's diff files with their incarnations, loaded once per write. */
interface HeadFiles {
  revs: { base: string; head: string };
  files: { file: DiffFileInput; incarnation: string | null }[];
  claimed?: ReadonlySet<string>;
}

/**
 * A scope's diff with every blob resolved. A diff or blob lookup that failed
 * would leave `ABSENT_BLOB` in a record's anchors, so the write is refused
 * before anything changes.
 */
const checkedDiff = async (
  session: Session,
  revs: { base: string; head: string },
  what: string,
  mode: WhitespaceMode,
): Promise<DiffFileInput[]> => {
  const { files, cached } = await marks.scopeDiffLoad(session, revs, mode);
  if (!cached) throw new Error(`could not read the ${what} diff or its blobs; nothing written`);
  return files;
};

/**
 * The incarnation a commit shape's file is, read straight off the chain:
 * a removal's pre-image at the commit's first parent, otherwise the file at
 * the commit (what `fileIncarnation` resolves for the commit's own scope).
 */
const shapeIncarnation = (inc: Incarnations, oid: string, file: Shape): string | null =>
  file.status === "removed"
    ? inc.atParent(oid, file.oldPath || file.path)
    : inc.at(oid, file.path || file.oldPath || "");

/** One file entry of a head or commit view a write may report. */
interface ViewCandidate {
  scope: string;
  scopeArg: ScopeArg;
  key: string;
  incarnation: string | null;
  file: { additions: number; deletions: number };
}

/**
 * Every head and commit view each affected file appears in, with its verdict
 * and coverage there after the write. Files match across views by
 * incarnation (by path when none resolves). The candidates are looked up by
 * incarnation (or path) before any view's coverage is read, so only the
 * views that actually hold an affected file are projected.
 */
const viewsOf = async (
  session: Session,
  inc: Incarnations,
  head: HeadFiles,
  affected: ReadonlyMap<string, Affected>,
  changedPaths: ReadonlySet<string>,
  mode: WhitespaceMode,
): Promise<FileViewUpdate[]> => {
  const byIncarnation = new Map<string, ViewCandidate[]>();
  const byKey = new Map<string, ViewCandidate[]>();
  const add = (c: ViewCandidate): void => {
    const push = (map: Map<string, ViewCandidate[]>, k: string): void => {
      const list = map.get(k);
      if (list) list.push(c);
      else map.set(k, [c]);
    };
    if (c.incarnation !== null) push(byIncarnation, c.incarnation);
    push(byKey, c.key);
  };
  for (const { file, incarnation } of head.files) {
    add({ scope: "head", scopeArg: undefined, key: pathOf(file), incarnation, file });
  }
  for (const shape of await review.commitShapes(session)) {
    for (const f of shape.files) {
      add({
        scope: shape.oid,
        scopeArg: { kind: "commit", oid: shape.oid },
        key: f.path,
        incarnation: shapeIncarnation(inc, shape.oid, f),
        file: f,
      });
    }
  }
  const views: FileViewUpdate[] = [];
  const seen = new Set<string>();
  for (const [path, { target }] of affected) {
    const candidateList: ViewCandidate[] = [
      ...((target.incarnation !== null ? byIncarnation.get(target.incarnation) : byKey.get(path)) ??
        []),
      ...(byKey.get(path) ?? []),
      ...(target.oldPath !== null ? (byKey.get(target.oldPath) ?? []) : []),
    ];
    for (const p of changedPaths) {
      const matches = byKey.get(p);
      if (matches) candidateList.push(...matches);
    }
    for (const c of candidateList) {
      const viewKey = `${c.scope}\x1f${c.key}`;
      if (seen.has(viewKey)) continue;
      seen.add(viewKey);
      const cov = (await scopeCoverage(session, c.scopeArg, mode)).get(c.key);
      views.push({
        scope: c.scope,
        path: c.key,
        reviewed: cov?.reviewed ?? false,
        coverage: coverageCounts(cov, c.file),
      });
    }
  }
  return views;
};

/**
 * Reports { scope, path, reviewed, coverage } for every head and commit
 * candidate whose key is in paths. Used by Undo to report rows of restored files.
 */
const rowsForPaths = async (
  session: Session,
  paths: ReadonlySet<string>,
  mode: WhitespaceMode,
): Promise<FileViewUpdate[]> => {
  if (paths.size === 0) return [];
  const candidates: {
    scope: string;
    scopeArg?: ScopeArg;
    key: string;
    file: { additions: number; deletions: number };
  }[] = [];
  const head = (await review.headShape(session)).files;
  for (const file of head) {
    const key = pathOf(file);
    if (paths.has(key)) {
      candidates.push({ scope: "head", scopeArg: undefined, key, file });
    }
  }
  for (const shape of await review.commitShapes(session)) {
    for (const file of shape.files) {
      if (paths.has(file.path)) {
        candidates.push({
          scope: shape.oid,
          scopeArg: { kind: "commit", oid: shape.oid },
          key: file.path,
          file,
        });
      }
    }
  }
  const views: FileViewUpdate[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const viewKey = `${c.scope}\x1f${c.key}`;
    if (seen.has(viewKey)) continue;
    seen.add(viewKey);
    const cov = (await scopeCoverage(session, c.scopeArg, mode)).get(c.key);
    views.push({
      scope: c.scope,
      path: c.key,
      reviewed: cov?.reviewed ?? false,
      coverage: coverageCounts(cov, c.file),
    });
  }
  return views;
};

/**
 * What the Undo stack says about a write, and where it takes the reviewer
 * back to (spec §7.2): a file check names its file, a bulk check its count,
 * a line gesture how many changed lines it covered or uncovered. The
 * location is the first file in request order and, for a line gesture, its
 * first changed line, with the blob that line numbers.
 */
const transactionMeta = (
  write: ReviewWrite,
  scope: Scope,
  diffFiles: DiffFileInput[],
  endpoints: Iterable<Endpoint>,
): TransactionMeta => {
  const where = formatScope(scope);
  const files = write.files ?? [];
  if (files.length > 0) {
    const verb = files[0]!.reviewed ? "reviewed" : "unreviewed";
    const found = findFile(diffFiles, files[0]!.path);
    const first = found ? pathOf(found) : files[0]!.path;
    const label =
      files.length === 1 ? `Marked ${first} ${verb}` : `Marked ${files.length} files ${verb}`;
    return { label, location: { scope: where, path: first } };
  }
  let lines = 0;
  let first: { ep: Endpoint; side: Side; line: number } | null = null;
  for (const ep of endpoints) {
    for (const ch of ep.sideChanges) {
      lines += ch.end - ch.start + 1;
      first ??= { ep, side: ch.side, line: ch.start };
    }
    for (const ch of ep.hiddenOnlyChanges) {
      lines += ch.end - ch.start + 1;
      first ??= { ep, side: ch.side, line: ch.start };
    }
  }
  if (lines > 0) {
    const verb = write.changes[0]?.on === false ? "unreviewed" : "reviewed";
    const label = `Marked ${lines} ${lines === 1 ? "line" : "lines"} ${verb}`;
    if (!first) return { label, location: { scope: where, path: write.changes[0]?.path ?? "" } };
    return {
      label,
      location: { scope: where, path: first.ep.path, side: first.side, line: first.line },
      lineBlob: first.side === "RIGHT" ? first.ep.newBlob : first.ep.oldBlob,
    };
  }
  const names = write.names ?? [];
  if (names.length > 0) {
    const firstPath = names[0]!.path;
    const label = `Reviewed rename of ${firstPath}`;
    return { label, location: { scope: where, path: firstPath } };
  }
  const verb = write.changes[0]?.on === false ? "unreviewed" : "reviewed";
  const label = `Marked ${lines} ${lines === 1 ? "line" : "lines"} ${verb}`;
  return { label, location: { scope: where, path: write.changes[0]?.path ?? "" } };
};

/**
 * Where an undone action happened, as the PR stands now: its scope, or All
 * changes once that scope no longer resolves (a force-push dropped its
 * commit) or no longer holds the file; its line re-mapped onto that side's
 * current blob, and left out once the line is gone.
 */
const locationNow = async (session: Session, meta: TransactionMeta): Promise<UndoLocation> => {
  const { scope, path, side, line } = meta.location;
  const fileIn = async (where: string): Promise<DiffFileInput | undefined> => {
    try {
      const parsed = parseScope(where);
      if (!parsed) return undefined;
      const { files } = await marks.scopeDiffLoad(
        session,
        await marks.scopeRevs(session, parsed),
        "shown",
      );
      return findFile(files, path);
    } catch {
      return undefined;
    }
  };
  let where = scope;
  let file = await fileIn(scope);
  if (!file && scope !== HEAD_SCOPE) {
    where = HEAD_SCOPE;
    file = await fileIn(HEAD_SCOPE);
  }
  if (!file) return { scope: where, path };
  const at: UndoLocation = { scope: where, path: pathOf(file) };
  if (side === undefined || line === undefined || meta.lineBlob === undefined) return at;
  const blob = (side === "RIGHT" ? file.blob : file.oldBlob) ?? store.ABSENT_BLOB;
  const lm = await marks.getBlobLineMap(session, meta.lineBlob, blob, at.path);
  const now =
    lm.status === "same" ? line : lm.status === "mapped" ? marks.mapLine(lm.hunks, line) : null;
  return now === null ? at : { ...at, side, line: now };
};

const staleRevisions = (write: ReviewWrite, revs: { base: string; head: string }): BadRequest =>
  new BadRequest(
    `stale revisions: expected base ${write.expectedBase ?? "(any)"}, head ${write.expectedHead ?? "(any)"}, got base ${revs.base}, head ${revs.head}`,
    "stale_revisions",
  );

/** How many heads `ReviewState.heads` keeps. */
export const REVIEW_HEADS_LIMIT = 10;

/** `heads` with `head` moved to the end, keeping the last `REVIEW_HEADS_LIMIT`. */
export const withHead = (heads: readonly string[] | undefined, head: string): string[] =>
  [...(heads ?? []).filter((h) => h !== head), head].slice(-REVIEW_HEADS_LIMIT);

/**
 * Caches the diffs a write reads, its scope's and the head's, off the event
 * loop, so `applyReviewWrite` finds them cached. A failure is left for
 * `applyReviewWrite` to report, as it does without the prefetch.
 */
export const prefetchWriteDiffs = async (session: Session, write: ReviewWrite): Promise<void> => {
  try {
    const scope = parseScope(write.scope);
    if (!scope) return;
    const mode = write.mode;
    const revs = await marks.scopeRevs(session, scope);
    await marks.prefetchScopeDiff(session, revs, mode);
    const { files: scopeFiles } = await marks.scopeDiffLoad(session, revs, mode);

    const writtenPaths = new Set<string>();
    for (const f of write.files ?? []) writtenPaths.add(f.path);
    for (const c of write.changes ?? []) writtenPaths.add(c.path);
    for (const n of write.names ?? []) writtenPaths.add(n.path);

    const context = await viewContextOf(session, scope);
    const planned: Mark[] = [];
    const seenFiles = new Set<DiffFileInput>();
    const allWrittenPaths = new Set(writtenPaths);

    for (const p of writtenPaths) {
      const file = findFile(scopeFiles, p);
      if (file && !seenFiles.has(file)) {
        seenFiles.add(file);
        if (file.path) allWrittenPaths.add(file.path);
        if (file.oldPath) allWrittenPaths.add(file.oldPath);
        planned.push({
          id: "planned",
          path: pathOf(file),
          oldBlob: file.oldBlob ?? store.ABSENT_BLOB,
          newBlob: file.blob ?? file.newBlob ?? store.ABSENT_BLOB,
          newRange: [1, Number.MAX_SAFE_INTEGER],
          oldRange: [1, Number.MAX_SAFE_INTEGER],
          markedAt: revs.head,
          identityAt: identityRevOf(file, revs),
          context,
          ...(mode === "hidden" ? { hiddenOnly: true as const } : {}),
        });
      }
    }

    const scopesToWarm: ScopeArg[] = [scope, undefined];
    const shapes = await review.commitShapes(session);
    for (const shape of shapes) {
      const hasWrittenPath = shape.files.some(
        (f) =>
          allWrittenPaths.has(f.path) ||
          (f.oldPath !== null && f.oldPath !== undefined && allWrittenPaths.has(f.oldPath)),
      );
      if (hasWrittenPath) {
        scopesToWarm.push({ kind: "commit", oid: shape.oid });
      }
    }

    await marks.prefetchLineMaps(session, scopesToWarm, planned, write.mode);

    await ensureSignalScopes(session);
  } catch {
    // applyReviewWrite reports it.
  }
};

/**
 * The PR's review writers (a write, an undo, a carry-over) run one at a time:
 * each reads the records, awaits git, and then replaces them, so two of them
 * interleaving would lose one's update. Keyed by the PR (`reviewKey`), whose
 * state every session of it shares. A writer's failure does not stop the next.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: review write serialization chains
const writeChains = new Map<string, Promise<unknown>>();
/** Writers waiting or running, per PR. */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: review write chain depth counters
const writeDepth = new Map<string, number>();
const serialized = <T>(session: Session, run: () => Promise<T>): Promise<T> => {
  const key = reviewKey(session);
  writeDepth.set(key, (writeDepth.get(key) ?? 0) + 1);
  const next = (writeChains.get(key) ?? Promise.resolve()).then(run, run);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  writeChains.set(key, settled);
  void settled.then(() => {
    const depth = (writeDepth.get(key) ?? 1) - 1;
    if (depth === 0) writeDepth.delete(key);
    else writeDepth.set(key, depth);
    if (writeChains.get(key) === settled) writeChains.delete(key);
  });
  return next;
};

/** How many of the PR's review writers are waiting or running: what a test waits on. */
export const queuedReviewWrites = (session: Session): number =>
  writeDepth.get(reviewKey(session)) ?? 0;

/**
 * Applies one review write. Throws `BadRequest` (nothing written) for a
 * malformed scope, stale revisions, or a path outside the scope's diff.
 * Serialized with the PR's other review writers; the stale-revision check runs
 * once the write holds its turn.
 */
export const applyReviewWrite = (
  session: Session,
  write: ReviewWrite,
): Promise<ReviewWriteResult> => serialized(session, () => applyReviewWriteNow(session, write));

/**
 * A write decided once it holds its turn: `decide` sees the records every
 * write queued ahead of it left, and answers the write to apply, or null for
 * none. For a background writer whose choice depends on the records (the
 * Viewed import), so a gesture queued ahead of it is never overwritten.
 */
export const applyDecidedReviewWrite = (
  session: Session,
  decide: () => ReviewWrite | null,
): Promise<ReviewWriteResult | null> =>
  serialized(session, async () => {
    const write = decide();
    return write ? applyReviewWriteNow(session, write) : null;
  });

// Contiguous runs of a set of line numbers.
const runs = (lines: number[]): [number, number][] =>
  marks.mergeIntervals(lines.map((n): [number, number] => [n, n]));

/** A write drafted against one revision of the records, not yet published. */
interface PreparedWrite {
  /** The revision the draft read: the publish installs it only there. */
  base: number;
  session: Session;
  scope: Scope;
  revs: { base: string; head: string };
  diffFiles: DiffFileInput[];
  inc: Incarnations;
  head: HeadFiles;
  affected: Map<string, Affected>;
  headBefore: Map<string, boolean>;
  /** The record fields to install; empty when the write changes no record. */
  fields: Partial<RecordFields>;
  transaction: PreparedTransaction | null;
  /** Paths whose records the write added or removed. */
  changedPaths: Set<string>;
  /** The rows the answer reports, as they are before the write (spec §2.4 `before`). */
  before: FileViewUpdate[];
  preparedIdentities: Record<string, string>;
}

/** Whether two record lists hold the same ids in the same order. */
const sameIds = (a: readonly { id: string }[], b: readonly { id: string }[]): boolean =>
  a.length === b.length && a.every((r, i) => r.id === b[i]?.id);

const markPaths = (m: Mark): string[] => (m.path ? [m.path] : []);
const ackPaths = (a: FileAck): string[] =>
  [a.change.oldPath, a.change.newPath].flatMap((p) => (p ? [p] : []));
const namePaths = (n: store.NameObservation): string[] => (n.path ? [n.path] : []);

/** Paths whose marks, acks or name observations `after` adds or removes relative to `before`. */
const changedPathsOf = (before: RecordSet, after: RecordSet): Set<string> => {
  const paths = new Set<string>();
  const diffBy = <T extends { id: string }>(
    x: readonly T[],
    y: readonly T[],
    of: (r: T) => string[],
  ) => {
    const yIds = new Set(y.map((r) => r.id));
    const xIds = new Set(x.map((r) => r.id));
    for (const r of x) if (!yIds.has(r.id)) for (const p of of(r)) paths.add(p);
    for (const r of y) if (!xIds.has(r.id)) for (const p of of(r)) paths.add(p);
  };
  diffBy(before.marks, after.marks, markPaths);
  diffBy(before.acks, after.acks, ackPaths);
  diffBy(before.names ?? [], after.names ?? [], namePaths);
  return paths;
};

/**
 * Drafts a write against the session's records as they are now: every git
 * read, the records it would install, the Undo entry it would push, and the
 * rows it reports as they are before it. Changes nothing.
 */
const prepareReviewWrite = async (session: Session, write: ReviewWrite): Promise<PreparedWrite> => {
  const mode = write.mode;
  if (mode !== currentWhitespaceMode()) {
    throw new BadRequest(
      `stale mode: wrote in ${mode}, now ${currentWhitespaceMode()}`,
      "stale_mode",
    );
  }
  const scope: Scope | null = parseScope(write.scope);
  if (!scope) throw new BadRequest(`invalid scope: ${write.scope}`);
  const revs = await marks.scopeRevs(session, scope);
  const context = await viewContextOf(session, scope);

  if (write.expectedBase !== undefined) {
    const baseMatches =
      revs.base === write.expectedBase ||
      (revs.base === git.EMPTY_TREE_SHA && write.expectedBase === `${revs.head}^`);
    if (!baseMatches) throw staleRevisions(write, revs);
  }
  if (write.expectedHead !== undefined && write.expectedHead !== revs.head) {
    throw staleRevisions(write, revs);
  }

  const diffFiles = await checkedDiff(session, revs, "scope", mode);
  const realDiffFiles =
    mode === "hidden" ? await checkedDiff(session, revs, "scope", "shown") : null;
  const realByKey = realDiffFiles
    ? new Map(realDiffFiles.map((f) => [marks.fileKeyOf(f), f]))
    : null;
  const claimed = claimedPaths(diffFiles);
  const inc = await sessionIncarnations(session);
  const headRevs = await marks.scopeRevs(session, undefined);
  const headFiles = await checkedDiff(session, headRevs, "head", mode);
  const headClaimed = claimedPaths(headFiles);
  const head: HeadFiles = {
    revs: headRevs,
    files: headFiles.map((file) => ({
      file,
      incarnation: fileIncarnation(inc, file, headRevs),
    })),
    claimed: headClaimed,
  };
  /** Every head path an incarnation has, or `fallback` alone when it is not at head. */
  const headPathsOf = (incarnation: string | null, fallback: string): string[] => {
    if (incarnation === null) return [fallback];
    const paths = new Set(
      head.files.filter((h) => h.incarnation === incarnation).map((h) => pathOf(h.file)),
    );
    return paths.size > 0 ? [...paths] : [fallback];
  };
  // The revision the draft reads (part 2 plan revision 10): after every git
  // and resolver read above, before the first read of the records below.
  const base = session.ledger.revision;
  const state = session.state;
  // The exact prior records: `updateMarksForBlobPair` and every write below
  // assign new arrays rather than mutating these.
  const priorMarks = state.marks;
  const priorAcks = state.acks;
  const priorHeads = state.heads;
  const priorNames = state.names ?? [];
  let draftNames = priorNames;

  {
    const affected = new Map<string, Affected>();
    // The All-changes verdict is the file's, not the pathname's: a file
    // renamed by a later commit is judged (and pushed) under its head paths,
    // each captured once before the write.
    const headBefore = new Map<string, boolean>();
    const touch = async (file: DiffFileInput): Promise<Affected> => {
      const p = pathOf(file);
      let entry = affected.get(p);
      if (!entry) {
        const target = relationTarget(inc, file, revs, claimed);
        const identityAt = identityRevOf(file, revs);
        const headHas = (hp: string): boolean => head.files.some((h) => pathOf(h.file) === hp);
        const headPathsSet = new Set(headPathsOf(target.incarnation, p));
        if (headHas(p)) headPathsSet.add(p);
        if (target.oldPath !== null && headHas(target.oldPath)) headPathsSet.add(target.oldPath);
        const headPaths = [...headPathsSet];
        for (const headPath of headPaths) {
          if (!headBefore.has(headPath)) {
            headBefore.set(headPath, await fileReviewedAt(session, undefined, headPath, mode));
          }
        }
        entry = { file, target, identityAt, headPaths };
        affected.set(p, entry);
      }
      return entry;
    };

    const newNames: store.NameObservation[] = [];
    const fileObs = new Map<string, store.NameObservation>();
    const getFileObs = (file: DiffFileInput): store.NameObservation => {
      const p = pathOf(file);
      const fileMode = (file.status === "removed" ? file.oldMode : file.newMode) ?? undefined;
      let obs =
        fileObs.get(p) ??
        newNames.find(
          (o) =>
            o.seen === p &&
            o.path === p &&
            o.identityAt === revs.head &&
            o.markedAt === revs.head &&
            o.seenMode === fileMode,
        );
      if (!obs) {
        obs = {
          id: randomUUID(),
          seen: p,
          path: p,
          identityAt: identityRevOf(file, revs),
          markedAt: revs.head,
          ...(fileMode !== undefined ? { seenMode: fileMode } : {}),
        };
        fileObs.set(p, obs);
      }
      return obs;
    };

    if (write.names && write.names.length > 0) {
      if (scope.kind !== "head") {
        throw new BadRequest("names only accepted in head scope");
      }
      for (const item of write.names) {
        const file = diffFiles.find((f) => f.path === item.path);
        if (!file || file.status === "removed") {
          throw new BadRequest(`cannot review rename of missing or removed file: ${item.path}`);
        }
        await touch(file);
        const p = file.path!;
        const headMode = file.newMode ?? undefined;
        const exists =
          (state.names ?? []).some(
            (o) =>
              o.seen === p &&
              o.path === p &&
              o.identityAt === revs.head &&
              o.markedAt === revs.head &&
              o.seenMode === headMode,
          ) ||
          newNames.some(
            (o) =>
              o.seen === p &&
              o.path === p &&
              o.identityAt === revs.head &&
              o.markedAt === revs.head &&
              o.seenMode === headMode,
          );
        if (!exists) {
          newNames.push({
            id: randomUUID(),
            seen: p,
            path: p,
            identityAt: revs.head,
            markedAt: revs.head,
            ...(headMode !== undefined ? { seenMode: headMode } : {}),
          });
        }
      }
    }

    // File checks: an ack for a line-less change, otherwise every changed
    // line on both sides (clipping turns the whole-file range into exactly
    // those lines). Acks match as coverage reads them (`ackRelates`): the
    // same change on the same incarnation. A check adds nothing when this
    // context already acked it; an uncheck removes every such ack, whatever
    // its context (stage 1). Another incarnation's ack — the same bytes
    // recreated after a delete — is neither a duplicate nor a target.
    const lineChanges: MarkChange[] = [...write.changes];
    let acks = state.acks;
    // An uncheck in All changes forgets the file's whole review: every
    // record coverage relates to it, whatever view or revision made it, so
    // the changed-since entry it raised clears (uncheck-forgets spec §2).
    const forgotten: RelationTarget[] = [];
    // A check in All changes acknowledges what is left of its file's
    // changed-since entry, below (changed-since-noise spec §3).
    const acknowledging: {
      file: DiffFileInput;
      target: RelationTarget;
      identityAt: string | undefined;
      obs: store.NameObservation | null;
    }[] = [];
    for (const entry of write.files ?? []) {
      const file = findFile(diffFiles, entry.path);
      if (!file) throw new BadRequest(`unknown path in scope: ${entry.path}`);
      if (
        entry.reviewed &&
        mode === "hidden" &&
        nothingToReviewWhileHidden(file, realByKey?.get(marks.fileKeyOf(file)))
      ) {
        continue;
      }
      const { target, identityAt } = await touch(file);
      if (!entry.reviewed && scope.kind === "head") forgotten.push(target);
      const path = pathOf(file);
      const newBlob = file.blob ?? store.ABSENT_BLOB;
      const obs = entry.reviewed ? getFileObs(file) : null;
      if (entry.reviewed && scope.kind === "head") {
        acknowledging.push({ file, target, identityAt, obs });
      }
      if (isLineless(file)) {
        const change = changeIdentityOf(file, file.oldBlob ?? store.ABSENT_BLOB, newBlob);
        const equal = (a: FileAck): boolean =>
          sameChange(a.change, change) && ackRelates(inc, a, target);
        if (entry.reviewed) {
          if (!acks.some((a) => a.context === context && equal(a))) {
            const ack: FileAck = {
              id: randomUUID(),
              change,
              context,
              ...(identityAt ? { identityAt } : {}),
              markedAt: revs.head,
              ...(obs ? { nameId: obs.id } : {}),
            };
            acks = [...acks, ack];
          }
        } else if (acks.some(equal)) {
          acks = acks.filter((a) => !equal(a));
        }
      } else {
        lineChanges.push(
          { path, side: "RIGHT", ...EVERY_LINE, on: entry.reviewed },
          { path, side: "LEFT", ...EVERY_LINE, on: entry.reviewed },
        );
      }
    }

    // A write that forgets a file and also adds review to it contradicts
    // itself (spec §2.3). An ON operation's records are anchored at the
    // file's path, this head and its identity revision; the write is
    // refused when the sweep's own relation would remove them.
    if (forgotten.length > 0) {
      const anchorOf = (file: DiffFileInput) => ({
        path: pathOf(file),
        markedAt: revs.head,
        identityAt: identityRevOf(file, revs),
      });
      const onAnchors: ReturnType<typeof anchorOf>[] = [];
      for (const ch of write.changes) {
        const file = ch.on ? findFile(diffFiles, ch.path) : undefined;
        if (file) onAnchors.push(anchorOf(file));
      }
      for (const entry of write.files ?? []) {
        const file = entry.reviewed ? findFile(diffFiles, entry.path) : undefined;
        if (file) onAnchors.push(anchorOf(file));
      }
      for (const item of write.names ?? []) {
        const file = diffFiles.find((f) => f.path === item.path);
        if (file) onAnchors.push(anchorOf(file));
      }
      if (onAnchors.some((on) => forgotten.some((target) => recordRelates(inc, on, target)))) {
        throw new BadRequest("a write cannot both uncheck a file and add review to it");
      }
    }

    const realLinesOf = (file: DiffFileInput): { add: Set<number>; del: Set<number> } => {
      const real = realByKey?.get(marks.fileKeyOf(file));
      return marks.changedLinesOf(real ?? file);
    };

    const endpoints = new Map<string, Endpoint>();
    for (const ch of lineChanges) {
      const file = findFile(diffFiles, ch.path);
      if (!file) throw new BadRequest(`unknown ${ch.side} path in scope: ${ch.path}`);
      const { target, identityAt } = await touch(file);
      const oldBlob = file.oldBlob ?? store.ABSENT_BLOB;
      const path = pathOf(file);
      const newBlob = file.blob ?? store.ABSENT_BLOB;
      const key = `${path}\x1f${oldBlob}\x1f${newBlob}`;
      let ep = endpoints.get(key);
      if (!ep) {
        ep = {
          path,
          oldBlob,
          newBlob,
          target,
          identityAt,
          lines: marks.changedLinesOf(file),
          sideChanges: [],
          hiddenOnlyChanges: [],
        };
        endpoints.set(key, ep);
      }
      const clipped = marks.clipToChangedLines(ch, ep.lines.add, ep.lines.del);
      if (mode === "shown" || !ch.on) {
        ep.sideChanges.push(...clipped);
      } else {
        const real = realLinesOf(file);
        for (const piece of clipped) {
          const set = piece.side === "RIGHT" ? real.add : real.del;
          const inReal: number[] = [];
          const notReal: number[] = [];
          for (let l = piece.start; l <= piece.end; l++) (set.has(l) ? inReal : notReal).push(l);
          for (const [start, end] of marks.setToIntervals(inReal))
            ep.sideChanges.push({ ...piece, start, end });
          for (const [start, end] of marks.setToIntervals(notReal))
            ep.hiddenOnlyChanges.push({ ...piece, start, end });
        }
      }
    }

    // The records are rewritten on a draft, and replace the state's in one
    // synchronous step once every git read is done: a read that runs while
    // this write awaits never sees it half applied.
    const draft: store.ReviewState = { ...state };
    for (const ep of endpoints.values()) {
      // A gesture that clips to nothing (context lines only) changes no record.
      if (ep.sideChanges.length === 0 && ep.hiddenOnlyChanges.length === 0) continue;
      const file = findFile(diffFiles, ep.path)!;
      let nameId: string | null = null;
      if (ep.sideChanges.some((c) => c.on) || ep.hiddenOnlyChanges.some((c) => c.on)) {
        nameId = getFileObs(file).id;
      }
      if (ep.sideChanges.length > 0) {
        await marks.updateMarksForBlobPair(
          draft,
          {
            oldBlob: ep.oldBlob,
            newBlob: ep.newBlob,
            changes: ep.sideChanges,
            markedAt: revs.head,
            path: ep.path,
            context,
            target: ep.target,
            identityAt: ep.identityAt,
            nameId,
          },
          session,
        );
      }
      if (ep.hiddenOnlyChanges.length > 0) {
        await marks.updateMarksForBlobPair(
          draft,
          {
            oldBlob: ep.oldBlob,
            newBlob: ep.newBlob,
            changes: ep.hiddenOnlyChanges,
            markedAt: revs.head,
            path: ep.path,
            context,
            target: ep.target,
            identityAt: ep.identityAt,
            nameId,
            hiddenOnly: true,
          },
          session,
        );
      }
    }
    if (forgotten.length > 0) {
      const relatesToForgotten = (record: {
        path?: string;
        markedAt: string;
        identityAt?: string;
      }): boolean => forgotten.some((target) => recordRelates(inc, record, target));
      draft.marks = draft.marks.filter((m) => !relatesToForgotten(m));
      acks = acks.filter((a) => !forgotten.some((target) => ackRelates(inc, a, target)));
      const kept = draftNames.filter((n) => !relatesToForgotten(n));
      if (kept.length !== draftNames.length) draftNames = kept;
    }
    // For each item still standing on a checked file once its head lines
    // are drafted, the record that clears it under §5.5, written straight
    // from the item: a removal of a gone run (the reviewed blob's lines), a
    // covering of an undone run's lines at head. Once per incarnation; a
    // file of unknown identity is not acknowledged (it stays blocked). An
    // item a record already clears does not stand, so nothing repeats.
    const ackIds = new Set(
      acknowledging.flatMap((a) => (a.target.incarnation === null ? [] : [a.target.incarnation])),
    );
    if (ackIds.size > 0) {
      const standing = await standingItemsOf(session, draft.marks, ackIds);
      const added: Mark[] = [];
      for (const a of acknowledging) {
        const incarnation = a.target.incarnation;
        const found = incarnation === null ? undefined : standing?.get(incarnation);
        if (!found || incarnation === null) continue;
        // A split removal-plus-addition is acknowledged from the row that
        // holds its head blob: the removed row's records would cover the
        // added row's lines, which nobody reviewed there.
        if ((a.file.blob ?? store.ABSENT_BLOB) !== found.H) continue;
        standing?.delete(incarnation);
        const anchor = {
          markedAt: revs.head,
          path: pathOf(a.file),
          context,
          ...(a.identityAt ? { identityAt: a.identityAt } : {}),
          ...(a.obs ? { nameId: a.obs.id } : {}),
        };
        const goneByBlob = new Map<string, number[]>();
        const undone: number[] = [];
        for (const it of found.items) {
          if (it.kind === "gone") {
            const lines = goneByBlob.get(it.mark.newBlob);
            if (lines) lines.push(it.line);
            else goneByBlob.set(it.mark.newBlob, [it.line]);
          } else {
            undone.push(...it.now);
          }
        }
        for (const [blob, lines] of goneByBlob) {
          for (const range of runs(lines)) {
            added.push({
              id: randomUUID(),
              oldBlob: blob,
              newBlob: found.H,
              oldRange: range,
              newRange: null,
              ...anchor,
            });
          }
        }
        for (const range of runs(undone)) {
          added.push({
            id: randomUUID(),
            oldBlob: found.H,
            newBlob: found.H,
            oldRange: null,
            newRange: range,
            ...anchor,
          });
        }
      }
      if (added.length > 0) draft.marks = [...draft.marks, ...added];
    }
    const priorMarkIds = new Set(priorMarks.map((m) => m.id));
    const priorAckIds = new Set(priorAcks.map((a) => a.id));
    const usedObsIds = new Set<string>();
    for (const m of draft.marks) {
      if (m.nameId && !priorMarkIds.has(m.id)) usedObsIds.add(m.nameId);
    }
    for (const a of acks) {
      if (a.nameId && !priorAckIds.has(a.id)) usedObsIds.add(a.nameId);
    }
    for (const obs of fileObs.values()) {
      if (usedObsIds.has(obs.id) && !newNames.some((n) => n.id === obs.id)) {
        newNames.push(obs);
      }
    }
    const names = newNames.length > 0 ? [...draftNames, ...newNames] : draftNames;
    const prior: RecordSet = { marks: priorMarks, acks: priorAcks, names: priorNames };
    const drafted: RecordSet = { marks: draft.marks, acks, names };
    const changed =
      !sameIds(priorMarks, draft.marks) || !sameIds(priorAcks, acks) || !sameIds(priorNames, names);
    const changedPaths = changedPathsOf(prior, drafted);
    // The records are still the prior ones: these are the rows the answer
    // reports, as they were (what an Undo of this write restores).
    const before = changed ? await viewsOf(session, inc, head, affected, changedPaths, mode) : [];
    return {
      base,
      session,
      scope,
      revs,
      diffFiles,
      inc,
      head,
      affected,
      headBefore,
      // `heads` moves only with the records (part 2 plan revision 12).
      fields: changed
        ? { marks: draft.marks, acks, names, heads: withHead(priorHeads, session.head) }
        : {},
      transaction:
        write.undoable === false
          ? null
          : prepareTransaction(
              prior,
              drafted,
              transactionMeta(write, scope, diffFiles, endpoints.values()),
            ),
      changedPaths,
      before,
      preparedIdentities: await (async () => {
        const map: Record<string, string> = {};
        const writtenScopeKey = marks.scopeKeyOf(scope);
        map[writtenScopeKey] = await identityOf(session, scope);
        for (const row of before) {
          if (!map[row.scope]) {
            const parsed = parseScope(row.scope);
            if (parsed) {
              map[row.scope] = await identityOf(session, parsed);
            }
          }
        }
        return map;
      })(),
    };
  }
};

const currentSession = (requested: Session): Session => {
  const ledger = requested.ledger;
  if (ledger.standing(requested) === "current") return requested;
  try {
    return ledger.session;
  } catch {
    ledger.attach(requested);
    return requested;
  }
};

const asVerdicts = (m: ReadonlyMap<string, boolean>): Verdicts =>
  new Map([...m].map(([p, reviewed]) => [p, { reviewed }]));

const applyReviewWriteNow = async (
  requested: Session,
  write: ReviewWrite,
): Promise<ReviewWriteResult> => {
  for (let attempt = 0; ; attempt += 1) {
    // #252: a write validates and projects against the PR's current session,
    // never the one its request captured.
    const session = currentSession(requested);
    const attemptRevision = session.ledger.revision;
    const prepared = await prepareReviewWrite(session, write);
    if (session.ledger.standing(prepared.session) !== "current") {
      if (attempt < 9) continue;
      throw new BusyError("the review kept changing while this was saved; try again");
    }
    const outcome = await session.ledger.publish({
      fields: prepared.fields,
      interaction: write.undoable !== false,
      expectRevision: attemptRevision,
      expectCurrent: session,
      ...(write.stillCurrent !== undefined ? { stillCurrent: write.stillCurrent } : {}),
      ...(prepared.transaction && Object.keys(prepared.fields).length > 0
        ? { undo: { kind: "push" as const, entry: prepared.transaction } }
        : {}),
    });
    if (outcome.abandoned) {
      return answerReviewWrite(session, write, prepared, outcome.revision, false, {
        abandoned: true,
      });
    }
    if (outcome.moved) {
      if (attempt < 9) continue;
      throw new BusyError("the review kept changing while this was saved; try again");
    }
    return answerReviewWrite(session, write, prepared, outcome.revision, outcome.published);
  }
};

const answerReviewWrite = async (
  session: Session,
  write: ReviewWrite,
  prepared: PreparedWrite,
  committed: number,
  published: boolean,
  options?: { abandoned?: boolean },
): Promise<ReviewWriteResult> => {
  try {
    const mode = write.mode;
    const { value, stamp } = await session.ledger.read(async (s) => {
      if (s !== prepared.session) {
        throw new CommittedError(
          committed,
          new Error("the session changed while the write was answered"),
        );
      }
      const projected = await marks.projectMarks(s, prepared.scope, mode);
      const scopeCov = await scopeCoverage(s, prepared.scope, mode);
      // Head coverage for every affected file that exists at head, from the
      // head view itself — a file with no covering record reads as
      // `{ covered: 0, total: <head churn> }` there, never as missing.
      const headCoverageByPath = new Map(
        (await review.headView(s, mode)).map((f) => [f.path, f.coverage] as const),
      );
      // One transition per head path whose verdict flipped, whichever and
      // however many affected files share it.
      const headAfter = new Map<string, boolean>();
      for (const headPath of prepared.headBefore.keys()) {
        headAfter.set(headPath, await fileReviewedAt(s, undefined, headPath, mode));
      }
      const headChanges = options?.abandoned
        ? []
        : verdictChanges(asVerdicts(prepared.headBefore), asVerdicts(headAfter));
      const files: FileRollupResult[] = [];
      for (const [path, { file, headPaths }] of prepared.affected) {
        // The rollup's head fields follow the written path when it is one of
        // the file's head paths, else its first head entry.
        const headPath = headPaths.includes(path) ? path : headPaths[0]!;
        const nowHeadReviewed = headAfter.get(headPath) ?? false;
        const cov = scopeCov.get(path);
        const headCoverage = headCoverageByPath.get(headPath);
        files.push({
          path,
          reviewed: cov?.reviewed ?? false,
          headReviewed: nowHeadReviewed,
          coverage: coverageCounts(cov, file),
          ...(headCoverage ? { headCoverage } : {}),
          headChanged: headPaths.some((p) => headAfter.get(p) !== prepared.headBefore.get(p)),
        });
      }
      const views = await viewsOf(
        s,
        prepared.inc,
        prepared.head,
        prepared.affected,
        prepared.changedPaths,
        mode,
      );

      const pushedId = published && prepared.transaction ? prepared.transaction.id : "";
      const isNamesNoOp =
        (write.names?.length ?? 0) > 0 &&
        (write.files?.length ?? 0) === 0 &&
        (write.changes?.length ?? 0) === 0 &&
        pushedId === "";
      const key = reviewKey(s);
      const transactionId = options?.abandoned
        ? ""
        : write.undoable === false
          ? (topTransactionId(key) ?? "")
          : pushedId !== ""
            ? pushedId
            : isNamesNoOp
              ? (topTransactionId(key) ?? "")
              : "";

      const summary = await review.summary(s, mode);
      // The checked files a standing entry still blocks, by their All-changes
      // paths: a known incarnation's own head entries only (none when it has
      // none at head), a file of unknown identity its own path (spec §3.2).
      const standing = new Set(
        summary.changedSinceReview.flatMap((entry) =>
          entry.headPath === null ? [] : [entry.headPath],
        ),
      );
      const blocked = new Set<string>();
      for (const entry of write.files ?? []) {
        if (!entry.reviewed) continue;
        const file = findFile(prepared.diffFiles, entry.path);
        const path = file ? pathOf(file) : entry.path;
        const incarnation = prepared.affected.get(path)?.target.incarnation ?? null;
        const headPaths =
          incarnation !== null
            ? prepared.head.files
                .filter((h) => h.incarnation === incarnation)
                .map((h) => pathOf(h.file))
            : [path];
        for (const headPath of headPaths) if (standing.has(headPath)) blocked.add(headPath);
      }

      const top = undoTop(key);

      for (const [scopeKey, expectedId] of Object.entries(prepared.preparedIdentities)) {
        const parsed = parseScope(scopeKey);
        const currentId = parsed ? await identityOf(s, parsed) : await identityOf(s, undefined);
        if (currentId !== expectedId) {
          throw new CommittedError(
            committed,
            new Error("a view moved while the write was answered"),
          );
        }
      }

      const readScopeResolution = await resolvedScope(s, prepared.scope);
      const readScopeIdentity = resolutionOf(readScopeResolution);

      const identities: Record<string, string> = {};
      identities.head = await identityOf(s, undefined);
      identities[marks.scopeKeyOf(prepared.scope)] = readScopeIdentity;
      for (const v of views) {
        if (v.scope !== "head" && !identities[v.scope]) {
          const parsed = parseScope(v.scope);
          if (parsed) identities[v.scope] = await identityOf(s, parsed);
        }
      }
      for (const v of prepared.before) {
        if (v.scope !== "head" && !identities[v.scope]) {
          const parsed = parseScope(v.scope);
          if (parsed) identities[v.scope] = await identityOf(s, parsed);
        }
      }

      return {
        response: {
          snapshotId: s.snapshotId,
          base: readScopeResolution.left,
          head: readScopeResolution.right,
          coverage: marks.serializeCoverage(projected),
          files,
          summary,
          views,
          transactionId,
          blocked: [...blocked],
          identities,
          mode,
        },
        headChanges,
        undoTop: top,
      };
    });

    return {
      response: {
        ...value.response,
        committed,
        at: stamp.revision,
        epoch: stamp.epoch,
        undoTop: value.undoTop,
        ...(published && prepared.before.length > 0 ? { before: prepared.before } : {}),
      },
      headChanges: value.headChanges,
      committed,
    };
  } catch (error) {
    if (error instanceof CommittedError) throw error;
    throw new CommittedError(committed, error);
  }
};

export interface UndoOutcome {
  snapshotId?: string;
  undone: boolean;
  reason?: "empty" | "notTop" | "unsafe";
  label?: string;
  location?: UndoLocation;
  /** The stack's depth after the call. */
  remaining: number;
  /** Files whose All-changes verdict flipped: what the GitHub Viewed push needs. */
  headChanges: ViewedChange[];
  views: FileViewUpdate[];
  summary: ReviewSummary;
  committed: number;
  at: number;
  epoch: number;
  undoTop: UndoTop | null;
  identities: Record<string, string>;
  mode: WhitespaceMode;
}

/**
 * Reverts the newest transaction on the PR's Undo stack (see `prepareUndo`);
 * `transactionId`, when given, must name it. Reports every file whose
 * All-changes verdict flipped, and where the undone action happened as the
 * PR stands now. The revert is persisted before the entry is popped: a
 * persist that fails hands back the prior arrays and leaves the entry for a
 * retry. An unsafe revert changes nothing and clears the stack.
 */
export const undoReviewWrite = (
  session: Session,
  transactionId: string | undefined,
  mode: WhitespaceMode,
): Promise<UndoOutcome> =>
  serialized(session, () => undoReviewWriteNow(session, transactionId, mode));

const undoReviewWriteNow = async (
  requested: Session,
  transactionId: string | undefined,
  mode: WhitespaceMode,
): Promise<UndoOutcome> => {
  if (mode !== currentWhitespaceMode()) {
    throw new BadRequest(
      `stale mode: wrote in ${mode}, now ${currentWhitespaceMode()}`,
      "stale_mode",
    );
  }
  const session = currentSession(requested);
  const key = reviewKey(session);
  const state = session.state;
  const prepared = prepareUndo(key, transactionId, state);

  let committed = session.ledger.revision;
  let published = false;
  let paths: ReadonlySet<string> = new Set();
  let before: ReadonlyMap<string, { reviewed: boolean }> = new Map();

  if (prepared.kind === "unsafe") {
    const outcome = await session.ledger.publish({ undo: { kind: "clear" } });
    committed = outcome.revision;
    published = true;
  } else if (prepared.kind === "ok") {
    before = await scopeCoverage(session, undefined, mode);
    const beforeRecords: RecordSet = {
      marks: state.marks,
      acks: state.acks,
      names: state.names ?? [],
    };
    paths = changedPathsOf(beforeRecords, prepared.restored);
    const outcome = await session.ledger.publish({
      fields: {
        marks: prepared.restored.marks,
        acks: prepared.restored.acks,
        names: prepared.restored.names ?? [],
      },
      undo: { kind: "pop", id: prepared.id },
    });
    committed = outcome.revision;
    published = true;
  }

  try {
    const { value, stamp } = await session.ledger.read(async (s) => {
      const summary = await review.summary(s, mode);
      const top = undoTop(key);
      const remaining = stackDepth(key);
      const headChanges =
        prepared.kind === "ok"
          ? verdictChanges(before, await scopeCoverage(s, undefined, mode))
          : [];
      const location = prepared.kind === "ok" ? await locationNow(s, prepared.meta) : undefined;
      const views = prepared.kind === "ok" ? await rowsForPaths(s, paths, mode) : [];
      const identities: Record<string, string> = {};
      identities.head = await identityOf(s, undefined);
      for (const v of views) {
        if (v.scope !== "head" && !identities[v.scope]) {
          const parsed = parseScope(v.scope);
          if (parsed) identities[v.scope] = await identityOf(s, parsed);
        }
      }
      return {
        snapshotId: s.snapshotId,
        headChanges,
        location,
        remaining,
        undoTop: top,
        views,
        summary,
        identities,
      };
    });
    return {
      snapshotId: value.snapshotId,
      undone: prepared.kind === "ok",
      ...(prepared.kind !== "ok" ? { reason: prepared.kind } : {}),
      ...(prepared.kind === "ok" ? { label: prepared.meta.label } : {}),
      ...(value.location !== undefined ? { location: value.location } : {}),
      remaining: value.remaining,
      headChanges: value.headChanges,
      views: value.views,
      summary: value.summary,
      committed,
      at: stamp.revision,
      epoch: stamp.epoch,
      undoTop: value.undoTop,
      identities: value.identities,
      mode,
    };
  } catch (error) {
    if (published) {
      if (error instanceof CommittedError) throw error;
      throw new CommittedError(committed, error);
    }
    throw error;
  }
};

export interface CarryOverResult {
  /** False when the session is at other revisions than the plan: nothing was written. */
  applied: boolean;
  /** Whether any review record changed. */
  changed: boolean;
  /** The log entry written, when applied. */
  entry?: store.CarryOverLogEntry;
  /** Files whose All-changes verdict flipped: what the GitHub Viewed push needs. */
  headChanges: ViewedChange[];
}

/** How many carry-overs `ReviewState.carryOvers` keeps. */
const CARRY_OVER_LOG_LIMIT = 10;

/**
 * Writes a carry-over plan (see `planCarryOver`), serialized with the PR's
 * other review writers; the records are replaced in one step. A plan made at
 * other revisions is discarded. Each source record is re-read by
 * id first, so one a reviewer removed or changed while the plan was being
 * made stays as the reviewer left it, and its replacement is dropped: writers
 * never change a record in place, and one that changes a record's lines gives
 * it a new id, so a source still present holds the lines the plan read.
 * Carried pieces go through `updateMarksForBlobPair`, so each merges into its
 * owner's record. The write replaces records the Undo stack's entries may
 * name, so it clears the stack; it is not an interaction.
 */
export const applyCarryOver = (
  session: Session,
  plan: CarryOverPlan,
  options?: { stillCurrent?: () => boolean },
): Promise<CarryOverResult> => serialized(session, () => applyCarryOverNow(session, plan, options));

const applyCarryOverNow = async (
  requested: Session,
  plan: CarryOverPlan,
  options?: { stillCurrent?: () => boolean },
): Promise<CarryOverResult> => {
  const mode = currentWhitespaceMode();
  const session = currentSession(requested);
  if (plan.base !== session.base || plan.head !== session.head) {
    return { applied: false, changed: false, headChanges: [] };
  }
  const state = session.state;
  const markIds = new Set(state.marks.map((m) => m.id));
  const ackIds = new Set(state.acks.map((a) => a.id));
  const live = plan.sources.filter((s) => (s.kind === "mark" ? markIds : ackIds).has(s.id));
  const counted = new Set(live.flatMap((s) => s.counted));
  const kept = new Set(live.flatMap((s) => s.kept));
  const ackSources = live.filter((s) => s.kind === "ack");
  const keptChecks = ackSources.filter((s) => s.acks.length > 0).length;
  const lostChecks = ackSources.length - keptChecks;
  const entry: store.CarryOverLogEntry = {
    oldTips: plan.oldTips,
    head: plan.head,
    mode: plan.mode,
    ...(plan.reason ? { reason: plan.reason } : {}),
    ...(plan.incomplete ? { incomplete: true } : {}),
    matched: plan.matched,
    unmatched: plan.unmatched,
    keptLines: kept.size,
    lostLines: counted.size - kept.size,
    ...(keptChecks > 0 ? { keptChecks } : {}),
    ...(lostChecks > 0 ? { lostChecks } : {}),
    at: new Date().toISOString(),
    revisions: plan.revisions,
  };

  const liveIds = new Set(live.map((s) => s.id));
  const placedNames = new Map<string, { path: string; identityAt: string; markedAt: string }>();
  for (const n of plan.names ?? []) {
    if (n.destination !== "keep") {
      if (!n.sourceId || liveIds.has(n.sourceId)) {
        placedNames.set(n.id, n.destination);
      }
    }
  }

  let namesChanged = false;
  if (placedNames.size > 0 && state.names && state.names.length > 0) {
    for (const obs of state.names) {
      const dest = placedNames.get(obs.id);
      if (
        dest &&
        (obs.path !== dest.path ||
          obs.identityAt !== dest.identityAt ||
          obs.markedAt !== dest.markedAt)
      ) {
        namesChanged = true;
        break;
      }
    }
  }

  const before =
    live.length > 0 || namesChanged ? await scopeCoverage(session, undefined, mode) : null;
  const priorMarks = state.marks;
  const priorAcks = state.acks;
  const priorLog = state.carryOvers;
  const priorHeads = state.heads;
  const priorNames = state.names ?? [];

  let draftMarks = priorMarks;
  let draftAcks = priorAcks;
  let draftNames = priorNames;
  let draftHeads = priorHeads;

  if (live.length > 0 || namesChanged) {
    if (live.length > 0) {
      const gone = new Set(live.map((s) => s.id));
      // As in a write: the records change on a draft and replace the
      // state's in one step once every git read is done.
      const draft: store.ReviewState = {
        ...state,
        marks: state.marks.filter((m) => !gone.has(m.id)),
        acks: state.acks.filter((a) => !gone.has(a.id)),
      };
      // One write per owner and blob pair: pieces two sources carry to one place merge.
      const groups = new Map<
        string,
        { piece: CarryPiece; left: Set<number>; right: Set<number> }
      >();
      for (const piece of live.flatMap((s) => s.pieces)) {
        const key = [
          piece.oldBlob,
          piece.newBlob,
          piece.context,
          piece.identityAt,
          piece.path,
          piece.markedAt,
          piece.nameId ?? "",
          piece.hiddenOnly ? "hiddenOnly" : "",
        ].join("\x1f");
        let group = groups.get(key);
        if (!group) {
          group = { piece, left: new Set(), right: new Set() };
          groups.set(key, group);
        }
        for (const line of piece.left) group.left.add(line);
        for (const line of piece.right) group.right.add(line);
      }
      for (const { piece, left, right } of groups.values()) {
        const changes: SideChange[] = [
          ...marks
            .setToIntervals(left)
            .map(([start, end]): SideChange => ({ side: "LEFT", start, end, on: true })),
          ...marks
            .setToIntervals(right)
            .map(([start, end]): SideChange => ({ side: "RIGHT", start, end, on: true })),
        ];
        await marks.updateMarksForBlobPair(
          draft,
          {
            oldBlob: piece.oldBlob,
            newBlob: piece.newBlob,
            changes,
            markedAt: piece.markedAt,
            path: piece.path,
            context: piece.context,
            target: piece.target,
            identityAt: piece.identityAt,
            nameId: piece.nameId,
            ...(piece.hiddenOnly ? { hiddenOnly: true } : {}),
          },
          session,
        );
      }
      const acks = [...draft.acks];
      for (const ack of live.flatMap((s) => s.acks)) {
        const duplicate = acks.some(
          (a) =>
            a.context === ack.context &&
            sameChange(a.change, ack.change) &&
            a.identityAt === ack.identityAt &&
            a.nameId === ack.nameId,
        );
        if (!duplicate) acks.push(ack);
      }
      draftMarks = draft.marks;
      draftAcks = acks;
    }
    if (namesChanged && state.names) {
      draftNames = state.names.map((obs) => {
        const dest = placedNames.get(obs.id);
        if (!dest) return obs;
        return {
          ...obs,
          path: dest.path,
          identityAt: dest.identityAt,
          markedAt: dest.markedAt,
        };
      });
    }
    draftHeads = withHead(priorHeads, session.head);
  }

  const draftCarryOvers = [...(priorLog ?? []), entry].slice(-CARRY_OVER_LOG_LIMIT);
  const recordsChanged = live.length > 0 || namesChanged;
  const fields: Partial<RecordFields> = {
    carryOvers: draftCarryOvers,
    ...(recordsChanged
      ? {
          marks: draftMarks,
          acks: draftAcks,
          names: draftNames,
          heads: draftHeads,
        }
      : {}),
  };

  const stillCurrent = options?.stillCurrent ?? plan.stillCurrent;
  const outcome = await session.ledger.publish({
    fields,
    interaction: false,
    ...(stillCurrent !== undefined ? { stillCurrent } : {}),
    ...(recordsChanged ? { undo: { kind: "clear" as const } } : {}),
  });

  if (outcome.abandoned) {
    return { applied: false, changed: false, headChanges: [] };
  }

  if (before === null) return { applied: true, changed: false, entry, headChanges: [] };
  return {
    applied: true,
    changed: true,
    entry,
    headChanges: verdictChanges(before, await scopeCoverage(session, undefined, mode)),
  };
};

export const pushViewedForModeFlip = (
  session: Session,
  beforeMode: WhitespaceMode,
  afterMode: WhitespaceMode,
): Promise<ViewedChange[]> =>
  serialized(session, async () => {
    const before = await scopeCoverage(session, undefined, beforeMode);
    const after = await scopeCoverage(session, undefined, afterMode);

    return modeFlipChanges(before, after);
  });

const isDiffFileCovered = (
  file: DiffFileInput,
  cov: marks.ProjectedFile | undefined,
  acks: readonly FileAck[],
): boolean => {
  const changed = marks.changedLinesOf(file);
  if (changed.add.size === 0 && changed.del.size === 0) {
    if (!isLineless(file)) return true;
    const expected = changeIdentityOf(
      file,
      file.oldBlob ?? store.ABSENT_BLOB,
      file.blob ?? file.newBlob ?? store.ABSENT_BLOB,
    );
    return acks.some((a) => sameChange(a.change, expected));
  }
  if (!cov) return false;
  for (const ln of changed.add) {
    if (!cov.newLines.has(ln)) return false;
  }
  for (const ln of changed.del) {
    if (!cov.oldLines.has(ln)) return false;
  }
  return true;
};

/**
 * Populates exact `reviewed` and `reviewedCount` fields on a resolved ops list
 * using `projectMarks` (never marking residual reviewed when only ops were marked).
 */
export const hydrateOpsListReviewed = async (
  session: Session,
  resolved: ResolvedScope,
  resolvedOps: ResolvedScopeOps,
  mode: WhitespaceMode,
): Promise<ScopeOpsListPayload> => {
  const stateMarks = session.state.marks ?? [];
  const stateAcks = session.state.acks ?? [];
  if (
    (stateMarks.length === 0 && stateAcks.length === 0) ||
    (resolvedOps.ops.length === 0 && resolvedOps.residualFiles.length === 0)
  ) {
    return toScopeOpsListPayload(resolvedOps);
  }

  const reviewedKeys = new Set<string>();
  const inc = await sessionIncarnations(session);
  const ackList = stateAcks;

  for (const op of resolvedOps.ops) {
    if (op.files.length === 0) continue;
    const diffs = await diffsForOpStep(
      session,
      resolved,
      resolvedOps,
      op.stepId,
      undefined,
      0,
      false,
    );
    const opDiffFiles: DiffFileInput[] = diffs.flatMap((d) =>
      d.files.map((f) => ({ ...f, ...(f.newBlob ? { blob: f.newBlob } : {}) })),
    );
    if (opDiffFiles.length === 0) continue;
    const opHead = op.commitOid ?? resolved.right;
    const opBase = op.commitOid
      ? await resolveFirstParentOid(session.dir, op.commitOid)
      : resolved.left;
    const stepScope: Scope = op.commitOid ? { kind: "commit", oid: op.commitOid } : resolved.scope;
    const projected = await marks.projectMarks(session, stepScope, mode, {
      diffFiles: opDiffFiles,
      incarnations: inc,
    });
    void opHead;
    void opBase;
    for (const f of opDiffFiles) {
      const p = pathOf(f);
      if (isDiffFileCovered(f, projected.get(p), ackList)) {
        reviewedKeys.add(`${op.stepId}\x1f${p}`);
      }
    }
  }

  if (resolvedOps.residualFiles.length > 0) {
    const shownFiles = await marks.scopeDiffFiles(
      session,
      { base: resolved.left, head: resolved.right },
      mode,
    );
    const derived = await deriveResidualFilesFromShown(
      session,
      resolved,
      resolvedOps,
      shownFiles,
      0,
    );
    const resDiffFiles: DiffFileInput[] = derived.files.map((f) => ({
      ...f,
      ...(f.newBlob ? { blob: f.newBlob } : {}),
    }));
    const projectedRes = await marks.projectMarks(session, resolved, mode, {
      diffFiles: resDiffFiles,
      incarnations: inc,
    });
    for (const f of resDiffFiles) {
      const p = pathOf(f);
      if (isDiffFileCovered(f, projectedRes.get(p), ackList)) {
        reviewedKeys.add(`residual\x1f${p}`);
      }
    }
  }

  return toScopeOpsListPayload(resolvedOps, (path, _oldBlob, _newBlob, stepId) =>
    stepId ? reviewedKeys.has(`${stepId}\x1f${path}`) : false,
  );
};

export interface MarkOpStepReviewedInput {
  scope?: Scope | string | null;
  stepId: string;
  reviewed: boolean;
  paths?: string[];
  expectedBase?: string;
  expectedHead?: string;
  mode: WhitespaceMode;
  stillCurrent?: () => boolean;
}

/**
 * One-click review/unreview for a single verified op step or residual step
 * within any scope, composing exact blob-pair marks through `marks.ts`.
 */
export const markOpStepReviewed = (
  requested: Session,
  input: MarkOpStepReviewedInput,
): Promise<OpStepReviewResponse> =>
  serialized(requested, async () => {
    const mode = input.mode;
    if (mode !== currentWhitespaceMode()) {
      throw new BadRequest(
        `stale mode: wrote in ${mode}, now ${currentWhitespaceMode()}`,
        "stale_mode",
      );
    }
    const scopeObj = parseOpsScopeArg(input.scope);

    for (let attempt = 0; ; attempt += 1) {
      const session = currentSession(requested);
      const attemptRevision = session.ledger.revision;
      const scopeDeps = createScopeDeps({
        connectivity: session.deps?.connectivity,
        account: session.account,
        scope: ownerOf(session).scope,
      });
      const resolved = await ensureScope(session, scopeObj, scopeDeps);
      if (
        (input.expectedBase !== undefined && input.expectedBase !== resolved.left) ||
        (input.expectedHead !== undefined && input.expectedHead !== resolved.right)
      ) {
        throw staleRevisions(
          {
            scope: formatScope(resolved.scope),
            expectedBase: input.expectedBase,
            expectedHead: input.expectedHead,
            changes: [],
            mode,
          },
          { base: resolved.left, head: resolved.right },
        );
      }

      const resolvedOps = await resolveScopeOpsInternal(session, resolved.scope);
      const pathFilter = input.paths ? new Set(input.paths) : null;
      let stepDiffFiles: DiffFileInput[];
      let markedAt: string;
      let stepRevs: { base: string; head: string };

      if (input.stepId !== "residual") {
        const op = resolvedOps.ops.find((o) => o.stepId === input.stepId);
        if (!op) {
          throw new BadRequest(`unknown operation step: ${input.stepId}`);
        }
        const diffs = await diffsForOpStep(
          session,
          resolved,
          resolvedOps,
          input.stepId,
          input.paths,
          0,
          false,
        );
        stepDiffFiles = diffs.flatMap((d) =>
          d.files.map((f) => ({ ...f, ...(f.newBlob ? { blob: f.newBlob } : {}) })),
        );
        markedAt = op.commitOid ?? resolved.right;
        const opBase = op.commitOid
          ? ((await resolveFirstParentOid(session.dir, op.commitOid)) ?? resolved.left)
          : resolved.left;
        stepRevs = { base: opBase, head: markedAt };
      } else {
        const shownFiles = await marks.scopeDiffFiles(
          session,
          { base: resolved.left, head: resolved.right },
          mode,
        );
        const derived = await deriveResidualFilesFromShown(
          session,
          resolved,
          resolvedOps,
          shownFiles,
          0,
        );
        stepDiffFiles = derived.files
          .filter((f) => !pathFilter || pathFilter.has(pathOf(f)))
          .map((f) => ({ ...f, ...(f.newBlob ? { blob: f.newBlob } : {}) }));
        markedAt = resolved.right;
        stepRevs = { base: resolved.left, head: resolved.right };
      }

      const inc = await sessionIncarnations(session);
      const claimed = claimedPaths(stepDiffFiles);
      const context = await viewContextOf(session, resolved.scope);
      const headRevs = await marks.scopeRevs(session, undefined);
      const headFiles = await checkedDiff(session, headRevs, "head", mode);
      const head: HeadFiles = {
        revs: headRevs,
        files: headFiles.map((file) => ({
          file,
          incarnation: fileIncarnation(inc, file, headRevs),
        })),
      };

      const draft: store.ReviewState = {
        ...session.state,
        marks: [...(session.state.marks ?? [])],
        acks: [...(session.state.acks ?? [])],
      };
      let draftAcks = [...(draft.acks ?? [])];
      const changedPaths = new Set<string>();
      const affected = new Map<string, Affected>();

      for (const f of stepDiffFiles) {
        const p = pathOf(f);
        changedPaths.add(p);
        const target = relationTarget(inc, f, stepRevs, claimed);
        const incarnation = target.incarnation;
        const headPaths =
          incarnation === null
            ? [p]
            : [
                ...new Set(
                  head.files
                    .filter((h) => h.incarnation === incarnation)
                    .map((h) => pathOf(h.file)),
                ),
              ];
        affected.set(p, {
          file: f,
          target,
          identityAt: identityRevOf(f, stepRevs),
          headPaths: headPaths.length > 0 ? headPaths : [p],
        });

        const oldBlob = f.oldBlob ?? store.ABSENT_BLOB;
        const newBlob = f.blob ?? f.newBlob ?? store.ABSENT_BLOB;
        const changed = marks.changedLinesOf(f);
        const sideChanges: SideChange[] = [
          ...marks
            .setToIntervals(changed.del)
            .map(([start, end]): SideChange => ({ side: "LEFT", start, end, on: input.reviewed })),
          ...marks
            .setToIntervals(changed.add)
            .map(([start, end]): SideChange => ({ side: "RIGHT", start, end, on: input.reviewed })),
        ];

        if (sideChanges.length > 0) {
          await marks.updateMarksForBlobPair(
            draft,
            {
              oldBlob,
              newBlob,
              changes: sideChanges,
              markedAt,
              path: p,
              context,
              target,
              identityAt: identityRevOf(f, stepRevs),
              ...(mode === "hidden" ? { hiddenOnly: true as const } : {}),
            },
            session,
          );
        } else if (isLineless(f)) {
          const identity = changeIdentityOf(f, oldBlob, newBlob);
          if (input.reviewed) {
            const exists = draftAcks.some(
              (a) => a.context === context && sameChange(a.change, identity),
            );
            if (!exists) {
              draftAcks.push({
                id: randomUUID(),
                context,
                change: identity,
                markedAt,
                identityAt: identityRevOf(f, stepRevs),
              });
            }
          } else {
            draftAcks = draftAcks.filter(
              (a) => !(a.context === context && sameChange(a.change, identity)),
            );
          }
        }
      }

      if (session.ledger.standing(session) !== "current") {
        if (attempt < 9) continue;
        throw new BusyError("the review kept changing while this was saved; try again");
      }

      const outcome = await session.ledger.publish({
        fields: {
          marks: draft.marks,
          acks: draftAcks,
          heads: withHead(session.state.heads, session.head),
        },
        interaction: true,
        expectRevision: attemptRevision,
        expectCurrent: session,
        ...(input.stillCurrent !== undefined ? { stillCurrent: input.stillCurrent } : {}),
      });
      if (outcome.moved) {
        if (attempt < 9) continue;
        throw new BusyError("the review kept changing while this was saved; try again");
      }

      const ops = await hydrateOpsListReviewed(session, resolved, resolvedOps, mode);
      const summary = await review.summary(session, mode);
      const views = await viewsOf(session, inc, head, affected, changedPaths, mode);
      return {
        snapshotId: session.snapshotId,
        scope: resolvedOps.scope,
        stepId: input.stepId,
        reviewed: input.reviewed,
        committed: outcome.revision,
        at: outcome.revision,
        epoch: session.ledger.epoch,
        ops,
        summary,
        views,
        undoTop: undoTop(reviewKey(session)),
        mode,
      };
    }
  });
