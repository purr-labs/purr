// The one code path that mutates review records (marks and acks) for a review
// gesture: line marks, file checks, bulk checks, and the GitHub Viewed import
// (spec §3). Routes are thin over it. A write pins the view's revisions,
// applies every change as a unit — a failure restores the exact prior arrays
// and records no transaction — persists once, pushes the Undo entry, and
// reports each affected file's All-changes transition for the Viewed push.

import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import type {
  FileAck,
  FileRollupResult,
  FileStatus,
  FileViewUpdate,
  ItemWrite,
  RemovalItem,
  RemovalPlacement,
  Mark,
  MarkBatchResponse,
  MarkChange,
  MovedSinceReview,
  MovedWrite,
  ReviewSummary,
  Side,
  UndoLocation,
  UndoTop,
  WhitespaceMode,
} from "@purr/api-types";
import { formatScope, HEAD_SCOPE, parseScope, type Scope } from "@purr/scope";
import {
  ackRecord,
  ackRelates,
  coverageCounts,
  fileReviewedAt,
  hasNoLinesWhileHidden,
  headCoverageInFull,
  readCoverage,
  scopeCoverage,
  type CoverageRead,
} from "./coverage.ts";
import * as git from "./git.ts";
import { currentWhitespaceMode } from "./whitespaceMode.ts";
import { identityOf, resolutionOf, resolvedScope } from "./scopeResolver.ts";
import {
  claimedPaths,
  fileIncarnation,
  identityAtHead,
  identityRevOf,
  isLost,
  recordIdentity,
  recordRelatesAtHead,
  relationTarget,
  sessionIncarnations,
  type Incarnations,
  type RelatableRecord,
  type RelationTarget,
} from "./incarnations.ts";
import {
  allRemovalsOf,
  ensureSignalScopes,
  removalsOf,
  namesakesFor,
  withCopiesNamed,
  type FileRuns,
  type Item,
  type Namesake,
} from "./changedSinceReview.ts";
import type { RemovalRun } from "./removalItems.ts";
import * as marks from "./marks.ts";
import type { DiffFileInput, ScopeArg, SideChange } from "./marks.ts";
import { changeIdentityOf, isLineless, sameChange } from "./records.ts";
import * as review from "./review.ts";
import type { GitHubSession, Session } from "./review.ts";
import type { ChangeKey } from "./providers/dispatch.ts";
import type { RecordFields } from "./ledger.ts";
import { versionsOf } from "./savedReviews.ts";
import {
  prepareTransaction,
  prepareUndo,
  replaceUndoableSaved,
  stackDepth,
  topTransactionId,
  undoTop,
  undoableSaved,
  type PreparedTransaction,
  type RecordSet,
  type TransactionMeta,
} from "./reviewUndo.ts";
import { legacyKeyOfSlug } from "./providers/github/prKeys.ts";
import { BadRequest } from "./scope.ts";
import * as store from "./state.ts";
import { runningOperation } from "./operations.ts";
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
  /** Items of the changed-since signal to review (head scope only), as they were shown. */
  items?: ItemWrite[];
  /** `MarkBatchRequest.moved` (head scope only), and the moves as they are when it is made. */
  moved?: { writes: MovedWrite[]; now: (session: Session) => Promise<readonly MovedSinceReview[]> };
  /** `MarkBatchRequest.withRemovals` (head scope, and only with lines unmarked). */
  withRemovals?: true;
  /**
   * File checks cover the files' lines and leave their changed-since items standing. The Viewed
   * import sets it: GitHub never showed the reviewer what a push removed.
   */
  keepsRemovals?: true;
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

/**
 * The key Undo transactions and the write lane are held under: its ledger's, which publishes Undo
 * under it. One per change, so a local change and a GitHub PR showing the same owner, repo and
 * number never share one, and stable across session rebuilds: a rebuild that finds the PR's
 * repository renamed changes `session.repo`, never the ledger.
 */
export const reviewKey = (session: Session): ChangeKey => session.ledger.key;

/**
 * What `session`'s owed-Viewed record is kept under, in memory and as its file's stem: the
 * `legacyKey` earlier versions named the file by, within one host's directory (`viewedFile`).
 * The name its ledger was acquired by, which the pushes are queued under, not `session.repo`: a
 * repository renamed since would leave the record where nothing looks for it.
 */
export const viewedKey = (session: GitHubSession): string =>
  legacyKeyOfSlug(session.ledger.repo, session.ledger.number);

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
  for (const [path, { target, headPaths }] of affected) {
    const candidateList: ViewCandidate[] = [
      ...((target.incarnation !== null ? byIncarnation.get(target.incarnation) : byKey.get(path)) ??
        []),
      ...headPaths.flatMap((p) => byKey.get(p)?.filter((c) => c.scope === "head") ?? []),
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
 * candidate whose key is in paths, and for the head file a merge continued
 * one of `records` as. Used by Undo to report rows of restored files.
 */
const rowsForPaths = async (
  session: Session,
  paths: ReadonlySet<string>,
  records: readonly RelatableRecord[],
  mode: WhitespaceMode,
): Promise<FileViewUpdate[]> => {
  if (paths.size === 0) return [];
  const candidates: {
    scope: string;
    scopeArg?: ScopeArg;
    key: string;
    file: { additions: number; deletions: number };
  }[] = [];
  const inc = await sessionIncarnations(session);
  const continued = new Set<string>();
  for (const record of records) {
    const id = record.path && paths.has(record.path) ? recordIdentity(inc, record) : null;
    if (id !== null) continued.add(identityAtHead(inc, session.head, id));
  }
  const head = (await review.headShape(session)).files;
  for (const file of head) {
    const key = pathOf(file);
    const id = fileIncarnation(inc, file, session);
    if (paths.has(key) || (id !== null && continued.has(id))) {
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
 * What a write's items cleared, and where the first of them is: its file's path, and the row it
 * goes above when All changes shows one.
 */
interface ClearedItems {
  removedLines: number;
  /** Whether it reviewed that some lines could not be compared, which no count has. */
  isUncompared: boolean;
  /** Lines at the old place of moved code: not among `removedLines`. */
  movedLines: number;
  /** Head lines reviewed because an item asked for them. */
  lookedAt: number;
  place: Pick<TransactionMeta, "location" | "lineBlob"> | null;
}

/**
 * What the Undo stack says about a write, and where it takes the reviewer
 * back to (spec §7.2): a file check names its file, a bulk check its count,
 * a line gesture how many changed and removed lines it covered or uncovered. The
 * location is the first file in request order and, for a line gesture, its
 * first changed line, with the blob that line numbers.
 */
const transactionMeta = (
  write: ReviewWrite,
  scope: Scope,
  diffFiles: DiffFileInput[],
  endpoints: Iterable<Endpoint>,
  cleared: ClearedItems,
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
  let lines = cleared.lookedAt;
  let first: { ep: Endpoint; side: Side; line: number } | null = null;
  for (const ep of endpoints) {
    for (const ch of ep.sideChanges) {
      lines += ch.end - ch.start + 1;
      first ??= { ep, side: ch.side, line: ch.start };
    }
  }
  const { removedLines, place, isUncompared } = cleared;
  if (lines + removedLines > 0) {
    const verb = write.changes[0]?.on === false ? "unreviewed" : "reviewed";
    const counts = [
      ...(lines > 0 ? [`${lines} ${lines === 1 ? "line" : "lines"}`] : []),
      ...(removedLines > 0
        ? [`${removedLines} removed ${removedLines === 1 ? "line" : "lines"}`]
        : []),
    ];
    const label = `Marked ${counts.join(" and ")} ${verb}`;
    if (!first && place) return { label, ...place };
    if (!first) return { label, location: { scope: where, path: write.changes[0]?.path ?? "" } };
    return {
      label,
      location: { scope: where, path: first.ep.path, side: first.side, line: first.line },
      lineBlob: first.side === "RIGHT" ? first.ep.newBlob : first.ep.oldBlob,
    };
  }
  if (isUncompared) {
    const label = "Marked lines that could not be compared reviewed";
    return { label, ...(place ?? { location: { scope: where, path: "" } }) };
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
  const { scope, path, side, line, fileId } = meta.location;
  if (fileId !== undefined) return { scope, path, fileId };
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

/** An item that is not as it was shown: the client refreshes, as for any stale write. */
const staleItem = ({ id }: ItemWrite): BadRequest =>
  new BadRequest(`item ${id} is no longer as it was shown`, "stale_revisions");

/** The row a placement goes above; past the file's last line, that line. */
const destinationOf = (
  above: RemovalPlacement["above"],
  lineCount: number,
): RemovalPlacement["above"] => {
  if (above === null || above.side === "LEFT") return above;
  return lineCount === 0 ? null : { side: "RIGHT", line: Math.min(above.line, lineCount) };
};

/** How many heads `ReviewState.heads` keeps. */
export const REVIEW_HEADS_LIMIT = 10;

/** `heads` with `head` moved to the end, keeping the last `REVIEW_HEADS_LIMIT`. */
export const withHead = (heads: readonly string[] | undefined, head: string): string[] =>
  [...(heads ?? []).filter((h) => h !== head), head].slice(-REVIEW_HEADS_LIMIT);

/**
 * What `state` says of the heads of the PR once a review is made in `session`. The carry-overs to its
 * head are past when another was opened in between (`carryOversNow`).
 */
const reviewedUnder = (
  state: store.ReviewState,
  { base, head }: Session,
): Pick<RecordFields, "heads" | "bases" | "carryOvers"> => {
  const heads = withHead(state.heads, head);
  const bases = { ...state.bases, [head]: base };
  return {
    heads,
    bases: Object.fromEntries(heads.flatMap((h) => (bases[h] ? [[h, bases[h]]] : []))),
    ...(state.heads && state.heads.at(-1) !== head && state.carryOvers
      ? {
          carryOvers: state.carryOvers.map((entry) =>
            entry.head === head ? { ...entry, past: true as const } : entry,
          ),
        }
      : {}),
  };
};

/**
 * Keeps the head of `session` in a PR with reviews, or with ones an undo may bring back, though
 * nothing is reviewed under it: a file renamed by then is followed through it when a force-push takes
 * it away. No answer shows it, so the revision stays.
 */
export const noteHead = (session: Session): void => {
  const { state, ledger } = session;
  const reviews = state.marks.length + state.acks.length + (state.saved?.length ?? 0);
  if (reviews + stackDepth(reviewKey(session)) === 0) return;
  if (ledger.readOnly || ledger.closing || ledger.standing(session) !== "current") return;
  const under = reviewedUnder(state, session);
  if (isDeepStrictEqual([under.heads, under.bases], [state.heads, state.bases])) return;
  Object.assign(state, under);
  ledger.persist({ interaction: false });
};

/**
 * Keeps what the head of `session` says of the reviews before it, once it is opened and what there is
 * to carry over is: the head itself (`noteHead`), and the names that reviewed files are found under,
 * also those of a review that an undo would bring back. False when git could not say all, to be tried
 * again.
 */
export const noteOpened = (session: Session): Promise<boolean> =>
  serialized(session, async () => {
    noteHead(session);
    const { state, ledger } = session;
    const key = reviewKey(session);
    const saved = state.saved ?? [];
    const all = [...saved, ...undoableSaved(key)];
    const { named, isComplete } = await withCopiesNamed(session, all);
    if (ledger.readOnly || ledger.closing || ledger.standing(session) !== "current") return true;
    const byId = new Map(named.map((each) => [each.id, each]));
    replaceUndoableSaved(key, byId);
    if (saved.some((each) => byId.get(each.id) !== each)) {
      state.saved = saved.map((each) => byId.get(each.id)!);
      ledger.persist({ interaction: false });
    }
    return isComplete;
  });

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
    if (write.items && write.items.length > 0) {
      const inc = await sessionIncarnations(session);
      const itemFiles = new Set(write.items.map((w) => w.fileId));
      for (const file of scopeFiles) {
        const id = fileIncarnation(inc, file, revs);
        if (id !== null && itemFiles.has(id)) writtenPaths.add(pathOf(file));
      }
    }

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
const writeChains = new Map<ChangeKey, Promise<unknown>>();
/** Writers waiting or running, per PR. */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: review write chain depth counters
const writeDepth = new Map<ChangeKey, number>();
/**
 * Runs `run` in the change's write lane: once every writer queued ahead of it settled. A review
 * write enters it through `applyReviewWrite`; a local change's provider writes (its threads, its
 * pending review, its declared operations) enter it here, exactly once each, never around
 * `applyReviewWrite` (which would wait on itself).
 */
export const serialized = <T>(session: Session, run: () => Promise<T>): Promise<T> => {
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
 * once the write holds its turn, after `first` (what must hold before it: a local change's
 * session made current).
 */
export const applyReviewWrite = (
  session: Session,
  write: ReviewWrite,
  first?: () => Promise<unknown>,
): Promise<ReviewWriteResult> => {
  // The gesture's operation, taken now: its publish records the receipt, and nothing else does.
  const op = runningOperation();
  return serialized(session, async () => {
    await first?.();
    return applyReviewWriteNow(session, write, op);
  });
};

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

/** What a write reviews of one file's items. */
interface Chosen {
  /** Lines reviewed as a file check does it. */
  lines: readonly Item[];
  /** Removed lines the write names, each reviewed alone (`Mark.exact`). */
  picked: readonly Item[];
  /** Head lines of one place of an item. */
  look: readonly number[];
  /** Whether it is that a review could not be compared (`RemovalKind` "unread"). */
  isUnread?: boolean;
}

/** Every line that still stands. */
const standingOf = (all: readonly RemovalRun[]): Chosen => ({
  lines: all.flatMap(({ item, evidence }) =>
    item.kind === "unread"
      ? []
      : evidence.flatMap(({ line, standing }) => (standing ? [line] : [])),
  ),
  picked: [],
  look: [],
  isUnread: all.some(({ item }) => item.kind === "unread" && item.left > 0),
});

const numbersIn = (ranges: [number, number][]): number[] =>
  marks
    .mergeIntervals(ranges)
    .flatMap(([start, end]) => Array.from({ length: end - start + 1 }, (_, i) => start + i));

/** What `wanted` names of `run`, had still to be reviewed when it was shown, and has to now. */
const chosenOf = ({ item, evidence }: RemovalRun, wanted: ItemWrite): Chosen => {
  if (item.kind === "unread") {
    return { lines: [], picked: [], look: [], isUnread: item.left > 0 && wanted.done.length === 0 };
  }
  const place = item.placements.find((p) => p.key === wanted.at);
  const skipped = new Set(numbersIn([...wanted.done, ...(place?.done ?? [])]));
  if (place) {
    return { lines: [], picked: [], look: numbersIn(place.look).filter((n) => !skipped.has(n)) };
  }
  const picked = numbersIn(wanted.lines ?? [[1, item.count]]).flatMap((n) => {
    const { line, standing } = evidence[n - 1]!;
    return standing && !skipped.has(n) ? [line] : [];
  });
  return { lines: [], picked, look: [] };
};

/** Whether `item` has the lines, or the place and its lines, that `wanted` names. */
const isAsShown = ({ count, placements }: RemovalItem, wanted: ItemWrite): boolean => {
  const within =
    (all: [number, number][]) =>
    ([start, end]: [number, number]): boolean =>
      start <= end && all.some(([first, last]) => start >= first && end <= last);
  if (wanted.at === undefined) {
    return [...wanted.done, ...(wanted.lines ?? [])].every(within([[1, count]]));
  }
  const place = placements.find((p) => p.key === wanted.at);
  return place !== undefined && wanted.done.every(within(place.look));
};

/**
 * The records that review `chosen` (§5.5), written straight from its lines: a removal of a gone
 * run (the reviewed blob's lines), a covering of an undone run's lines at head.
 */
const clearingMarks = (
  { H, copies }: FileRuns,
  { lines, picked, look }: Chosen,
  anchor: Pick<Mark, "markedAt" | "path" | "context" | "identityAt" | "nameId">,
): { marks: Mark[]; removedLines: number; lookedAt: ReadonlySet<number> } => {
  const added: Mark[] = [];
  const undone = new Set(look);
  const remove = (gone: readonly Item[], exact: boolean): void => {
    const byBlob = new Map<string, number[]>();
    for (const it of gone) {
      const at = byBlob.get(it.mark.newBlob);
      if (at) at.push(it.line);
      else byBlob.set(it.mark.newBlob, [it.line]);
    }
    for (const [blob, at] of byBlob) {
      for (const range of runs(at)) {
        added.push({
          id: randomUUID(),
          oldBlob: blob,
          newBlob: H,
          oldRange: range,
          newRange: null,
          ...anchor,
          ...(exact ? { exact } : {}),
        });
      }
    }
  };
  for (const it of lines) if (it.kind === "undone") for (const n of it.now) undone.add(n);
  const gone = lines.filter((it) => it.kind === "gone");
  remove(gone, false);
  // The signal lists a line several reviews covered once: all of its copies go with it.
  remove(
    picked.flatMap((it) => [it, ...(copies.get(it) ?? [])]),
    true,
  );
  for (const range of runs([...undone])) {
    added.push({
      id: randomUUID(),
      oldBlob: H,
      newBlob: H,
      oldRange: null,
      newRange: range,
      ...anchor,
    });
  }
  return { marks: added, removedLines: gone.length + picked.length, lookedAt: undone };
};

const unreadRemovals = (): Error =>
  new Error("could not read the lines removed since the review; nothing written");

const lineKey = (it: Item): string => `${it.mark.newBlob}\x1f${String(it.line)}`;

/**
 * What was reviewed of the items that belong to one of `lines`, the changed lines a write unmarks:
 * the lines that are gone (`lineKey`), in each version they were reviewed in, and the head lines
 * that came back.
 */
const reviewedBeside = (
  items: readonly RemovalRun[],
  lines: readonly marks.SideChange[],
): { gone: string[]; restored: number[] } => {
  const isUnmarked = ({ owner }: RemovalPlacement): boolean =>
    lines.some(
      (ch) => owner?.side === ch.side && !ch.on && owner.line >= ch.start && owner.line <= ch.end,
    );
  const gone: string[] = [];
  const restored: number[] = [];
  for (const { item, evidence } of items) {
    const beside = item.placements.filter(isUnmarked);
    if (beside.length === 0) continue;
    if (item.kind === "back" || item.kind === "check") {
      restored.push(...beside.flatMap(({ done }) => numbersIn(done)));
      continue;
    }
    for (const { reviews, standing } of evidence) {
      if (!standing) gone.push(...reviews.map(lineKey));
    }
  }
  return { gone, restored };
};

/**
 * `records` without what they say of the removed `lines` (`lineKey`), by file. A line's review is
 * whichever record the signal reads it from: a line map, an equal line beside it or another version
 * can stand between the two. So the signal is asked, until it names no more.
 */
const withoutRemovalsOf = async (
  session: Session,
  records: Mark[],
  lines: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<Mark[]> => {
  let kept = records;
  for (;;) {
    const found = await allRemovalsOf(session, kept, new Set(lines.keys()));
    if (!found) throw unreadRemovals();
    const cuts = new Map<Mark, number[]>();
    for (const [id, { clearedBy }] of found) {
      for (const [it, { mark, line }] of clearedBy) {
        if (!lines.get(id)?.has(lineKey(it))) continue;
        const cut = cuts.get(mark);
        if (cut) cut.push(line);
        else cuts.set(mark, [line]);
      }
    }
    if (cuts.size === 0) return kept;
    kept = marks.withoutOldLines(kept, cuts);
  }
};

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
  /** Lines removed since their review that this write reviews. */
  removedLines: number;
  /** Lines whose reviewed removal was undone, that this write reviews as such. */
  restoredLines: number;
  /** Lines at the old place of code whose new place this write finishes. */
  movedLines: number;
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
  diffBy(before.saved ?? [], after.saved ?? [], ({ path }) => [path]);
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
      head.files
        .filter((h) => h.incarnation === identityAtHead(inc, session.head, incarnation))
        .map((h) => pathOf(h.file)),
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
  const priorNames = state.names ?? [];
  let draftNames = priorNames;
  const priorSaved = state.saved ?? [];
  let draftSaved = priorSaved;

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
    const forgets = (record: RelatableRecord, target: RelationTarget): boolean =>
      recordRelatesAtHead(inc, session.head, record, target);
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
      const acknowledges = entry.reviewed && scope.kind === "head" && !write.keepsRemovals;
      const hasNoLines = hasNoLinesWhileHidden(file);
      if (entry.reviewed && hasNoLines && !acknowledges) continue;
      const { target, identityAt } = await touch(file);
      if (!entry.reviewed && scope.kind === "head") forgotten.push(target);
      const path = pathOf(file);
      const newBlob = file.blob ?? store.ABSENT_BLOB;
      const obs = entry.reviewed ? getFileObs(file) : null;
      if (acknowledges) acknowledging.push({ file, target, identityAt, obs });
      // What whitespace hides was not shown, so only what a push removed is reviewed.
      if (entry.reviewed && hasNoLines) continue;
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
      if (onAnchors.some((on) => forgotten.some((target) => forgets(on, target)))) {
        throw new BadRequest("a write cannot both uncheck a file and add review to it");
      }
    }

    // The items named are looked up as the records stand, before anything is drafted: one that is
    // not as it was shown rejects the whole write. Reviewed ones are among them, so that an item
    // the write queued ahead reviewed does not reject what was ticked with it.
    const wantedItems = write.items ?? [];
    if (wantedItems.length > 0 && scope.kind !== "head") {
      throw new BadRequest("items only accepted in head scope");
    }
    if (write.withRemovals && (scope.kind !== "head" || write.changes.some(({ on }) => on))) {
      throw new BadRequest("removals only come back with lines unmarked in head scope");
    }
    const itemFiles = new Set(wantedItems.map((w) => w.fileId));
    if (
      new Set(wantedItems.map((w) => [w.fileId, w.id, w.at ?? ""].join("\x1f"))).size <
      wantedItems.length
    ) {
      throw new BadRequest("a write cannot name an item twice");
    }
    for (const { incarnation } of forgotten) {
      if (incarnation !== null && itemFiles.has(identityAtHead(inc, session.head, incarnation))) {
        throw new BadRequest("a write cannot both uncheck a file and review its items");
      }
    }
    /** The items of the files `ids` by id, over `records`: null for one that is not as it was shown. */
    const itemsOver = async (records: readonly Mark[], ids: ReadonlySet<string>) => {
      const found = await removalsOf(session, records, ids);
      const byFile = new Map(
        [...(found ?? [])].map(([id, file]) => [
          id,
          { ...file, byId: new Map(file.runs.map((run) => [run.item.id, run] as const)) },
        ]),
      );
      return (wanted: ItemWrite): { file: FileRuns; run: RemovalRun } | null => {
        const file = byFile.get(wanted.fileId);
        const run = file?.byId.get(wanted.id);
        return file && run?.item.version === wanted.version ? { file, run } : null;
      };
    };
    const shown = itemFiles.size > 0 ? await itemsOver(state.marks, itemFiles) : null;
    for (const wanted of wantedItems) {
      const found = shown!(wanted);
      if (!found) throw staleItem(wanted);
      const { run } = found;
      if ((wanted.at === undefined) !== (run.evidence[0]!.line.kind === "gone")) {
        throw new BadRequest("code that came back is reviewed by place, and only that");
      }
      if (wanted.lines && wanted.at !== undefined) {
        throw new BadRequest("only removed lines are reviewed line by line");
      }
      if (!isAsShown(run.item, wanted)) throw staleItem(wanted);
    }

    const movedWrites = write.moved?.writes ?? [];
    if (movedWrites.length > 0 && scope.kind !== "head") {
      throw new BadRequest("moved only accepted in head scope");
    }
    /**
     * What the write names of the old places of the moves whose new place `records`, its drafted
     * lines, finish: some of its lines were unreviewed until then, and none is any more. Nothing
     * of a move that is not as it was shown.
     */
    const finishedMoves = async (records: readonly Mark[]): Promise<ItemWrite[]> => {
      if (!write.moved || movedWrites.length === 0 || records === state.marks) return [];
      const moves = await write.moved.now(session);
      const find = await itemsOver(
        state.marks,
        new Set(movedWrites.flatMap(({ items }) => items.map(({ fileId }) => fileId))),
      );
      const isShown = (wanted: ItemWrite, move: MovedSinceReview): boolean => {
        const found = find(wanted);
        return (
          found !== null &&
          isAsShown(found.run.item, wanted) &&
          move.items.some(({ fileId, id }) => fileId === wanted.fileId && id === wanted.id)
        );
      };
      const coveredIn = async (file: DiffFileInput, of: readonly Mark[]) => {
        const { files, complete } = await marks.readProjection(session, undefined, mode, {
          marks: of,
          diffFiles: [file],
          incarnations: inc,
        });
        return complete ? new Set(files.get(pathOf(file))?.newLines) : null;
      };
      // Several moves can have one new file.
      const coverage = new Map<DiffFileInput, Promise<(ReadonlySet<number> | null)[]>>();
      const coverageOf = (file: DiffFileInput) => {
        let read = coverage.get(file);
        if (!read) {
          read = Promise.all([coveredIn(file, state.marks), coveredIn(file, records)]);
          coverage.set(file, read);
        }
        return read;
      };
      const items: ItemWrite[] = [];
      for (const named of movedWrites) {
        const move = moves.find(({ id }) => id === named.id);
        const file = headFiles.find((f) => f.path === move?.target.path && f.status !== "removed");
        if (!move || !file || !named.items.every((wanted) => isShown(wanted, move))) continue;
        const { add } = marks.changedLinesOf(file);
        const target = numbersIn(move.changed).filter((n) => add.has(n));
        const [before, after] = await coverageOf(file);
        const isFinished = (covered: ReadonlySet<number> | null | undefined): boolean =>
          covered != null && target.every((n) => covered.has(n));
        if (before && !isFinished(before) && isFinished(after)) items.push(...named.items);
      }
      return items;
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
        };
        endpoints.set(key, ep);
      }
      // The hidden set lies inside the real one (design 2026-12-09 §7): a
      // hidden-mode write clips to it and writes ordinary marks.
      ep.sideChanges.push(...marks.clipToChangedLines(ch, ep.lines.add, ep.lines.del));
    }

    const unmarkedIn = new Set(
      [...endpoints.values()].flatMap(({ target: { incarnation } }) =>
        write.withRemovals && incarnation !== null ? [incarnation] : [],
      ),
    );
    const unmarkedRuns = await allRemovalsOf(session, state.marks, unmarkedIn);
    if (!unmarkedRuns) throw unreadRemovals();
    /** The removed lines to bring back, by file. */
    const broughtBack = new Map<string, Set<string>>();

    // The records are rewritten on a draft, and replace the state's in one
    // synchronous step once every git read is done: a read that runs while
    // this write awaits never sees it half applied.
    const draft: store.ReviewState = { ...state };
    for (const ep of endpoints.values()) {
      // A gesture that clips to nothing (context lines only) changes no record.
      if (ep.sideChanges.length === 0) continue;
      const file = findFile(diffFiles, ep.path)!;
      const nameId = ep.sideChanges.some((c) => c.on) ? getFileObs(file).id : null;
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
      const { incarnation } = ep.target;
      const found = incarnation === null ? undefined : unmarkedRuns.get(incarnation);
      if (incarnation === null || !found) continue;
      const { gone, restored } = reviewedBeside(found.runs, ep.sideChanges);
      const lines = broughtBack.get(incarnation) ?? new Set();
      broughtBack.set(incarnation, lines);
      for (const line of gone) lines.add(line);
      if (restored.length === 0) continue;
      await marks.updateMarksForBlobPair(
        draft,
        {
          oldBlob: ep.oldBlob,
          newBlob: ep.newBlob,
          changes: runs(restored).map(([start, end]) => ({
            side: "RIGHT",
            start,
            end,
            on: false,
          })),
          markedAt: revs.head,
          path: ep.path,
          context,
          target: ep.target,
          identityAt: ep.identityAt,
        },
        session,
      );
    }
    if (broughtBack.size > 0) {
      draft.marks = await withoutRemovalsOf(session, draft.marks, broughtBack);
    }
    if (forgotten.length > 0) {
      const relatesToForgotten = (record: {
        path?: string;
        markedAt: string;
        identityAt?: string;
      }): boolean => forgotten.some((target) => forgets(record, target));
      draft.marks = draft.marks.filter((m) => !relatesToForgotten(m));
      acks = acks.filter((a) => !forgotten.some((target) => forgets(ackRecord(a), target)));
      const kept = draftNames.filter((n) => !relatesToForgotten(n));
      if (kept.length !== draftNames.length) draftNames = kept;
      const namesakes = await namesakesFor(session, inc, draftSaved);
      const filesOf = (saved: store.SavedReview): Namesake[] => {
        if (!namesakes?.isWhole(saved)) {
          throw new Error("could not read which files were reviewed; nothing written");
        }
        return namesakes.filesOf(saved);
      };
      draftSaved = draftSaved.flatMap((saved) => {
        if (relatesToForgotten(saved)) return [];
        const files = filesOf(saved);
        if (!files.some(relatesToForgotten)) return [saved];
        // It may be another file that went: only here is there nothing to ask any more.
        const returned = files.map((file): store.ReturnedFile => {
          const { id: _, blob, ...place } = file;
          const settled = { blob, lines: saved.before.lines };
          return relatesToForgotten(file) ? { ...place, settled } : place;
        });
        const lost = (saved.returned ?? []).filter(isLost);
        return [{ ...saved, id: randomUUID(), returned: [...lost, ...returned] }];
      });
    }
    // Each item still standing on a checked file once its head lines are
    // drafted is cleared, once per incarnation; a file of unknown identity
    // is not acknowledged (it stays blocked). An item a record already
    // clears does not stand, so nothing repeats.
    const ackIds = new Set(
      acknowledging.flatMap((a) => (a.target.incarnation === null ? [] : [a.target.incarnation])),
    );
    const added: Mark[] = [];
    const cleared: ClearedItems = {
      removedLines: 0,
      movedLines: 0,
      lookedAt: 0,
      isUncompared: false,
      place: null,
    };
    /** By file, the head lines looked at again: several items can ask for one. */
    const lookedAtIn = new Map<string, Set<number>>();
    /** The records of which it is reviewed that they could not be compared. */
    const seenUncompared = new Set<string>();
    /** Drafts what clears `chosen` of `file`; whether there was anything to clear. */
    const clear = (
      fileId: string,
      file: FileRuns,
      chosen: Chosen,
      anchor: Parameters<typeof clearingMarks>[2],
    ): boolean => {
      const { marks: records, removedLines, lookedAt } = clearingMarks(file, chosen, anchor);
      if (chosen.isUnread) {
        const unread = file.runs.find(({ item }) => item.kind === "unread");
        for (const id of unread?.records ?? []) seenUncompared.add(id);
        cleared.isUncompared = true;
      }
      for (const m of records) added.push(m);
      cleared.removedLines += removedLines;
      const known = lookedAtIn.get(fileId) ?? new Set();
      const before = known.size;
      for (const line of lookedAt) known.add(line);
      lookedAtIn.set(fileId, known);
      cleared.lookedAt += known.size - before;
      return records.length > 0 || chosen.isUnread === true;
    };
    const lineDraft = draft.marks;
    /** The files a check covered every item of. */
    const checked = new Set<string>();
    if (ackIds.size > 0) {
      const standing = await removalsOf(session, draft.marks, ackIds);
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
        clear(incarnation, found, standingOf(found.runs), anchor);
        checked.add(incarnation);
      }
    }
    /** Where All changes has each of the files `ids`. */
    const listedOf = (ids: ReadonlySet<string>): ReadonlyMap<string, DiffFileInput> => {
      const listed = new Map<string, DiffFileInput>();
      for (const { file, incarnation } of head.files) {
        if (incarnation === null || !ids.has(incarnation)) continue;
        // Of a split removal-plus-addition, the row that holds the file as it is now.
        if (!listed.has(incarnation) || file.status !== "removed") listed.set(incarnation, file);
      }
      return listed;
    };
    /** Drafts what clears `wanted`, of a file All changes has `at`; whether there was anything. */
    const clearItem = async (
      { file, run }: { file: FileRuns; run: RemovalRun },
      wanted: ItemWrite,
      at: DiffFileInput | undefined,
    ): Promise<boolean> => {
      // A file All changes does not list keeps the path and identity it was reviewed under.
      const { path: reviewedPath, identityAt: reviewedAt } = run.evidence[0]!.line.mark;
      const identityAt = at ? (await touch(at)).identityAt : reviewedAt;
      const path = at ? pathOf(at) : reviewedPath;
      return clear(wanted.fileId, file, chosenOf(run, wanted), {
        markedAt: revs.head,
        context,
        ...(path === undefined ? {} : { path }),
        // No name observation: an item says nothing of the file's name or mode.
        ...(identityAt ? { identityAt } : {}),
      });
    };
    if (shown) {
      // The same items once this write's lines are drafted: what those already cleared is done.
      const find = lineDraft === state.marks ? shown : await itemsOver(lineDraft, itemFiles);
      const listed = listedOf(itemFiles);
      for (const wanted of wantedItems) {
        if (checked.has(wanted.fileId)) continue;
        const found = find(wanted);
        if (!found) throw staleItem(wanted);
        const at = listed.get(wanted.fileId);
        if (!(await clearItem(found, wanted, at)) || cleared.place) continue;
        const { file, run } = found;
        const { placements } = run.item;
        const place = placements.find((p) => p.key === wanted.at) ?? placements[0];
        const row = at ? destinationOf(place?.above ?? null, file.lineCount) : null;
        const path = at ? pathOf(at) : run.evidence[0]!.line.mark.path;
        cleared.place = {
          location: {
            scope: HEAD_SCOPE,
            path: path ?? "",
            ...(at ? row : { fileId: wanted.fileId }),
          },
          ...(at && row
            ? { lineBlob: row.side === "RIGHT" ? file.H : (at.oldBlob ?? store.ABSENT_BLOB) }
            : {}),
        };
      }
    }
    // The old place of moved code goes with the write that finishes the new one, unless the write
    // names it as a removal too.
    const finished = await finishedMoves(lineDraft);
    if (finished.length > 0) {
      const ids = new Set(finished.map(({ fileId }) => fileId));
      const find = await itemsOver(lineDraft, ids);
      const listed = listedOf(ids);
      for (const wanted of finished) {
        if (wantedItems.some(({ fileId, id }) => fileId === wanted.fileId && id === wanted.id)) {
          continue;
        }
        const found = find(wanted);
        if (!found) continue;
        const lines = chosenOf(found.run, wanted).picked.length;
        if (!checked.has(wanted.fileId)) {
          await clearItem(found, wanted, listed.get(wanted.fileId));
        }
        // Either way they were counted as removed, and are here only as moved.
        cleared.removedLines -= lines;
        cleared.movedLines += lines;
      }
    }
    if (added.length > 0) draft.marks = [...draft.marks, ...added];
    if (seenUncompared.size > 0) {
      const seen = <T extends Mark | store.SavedReview>(record: T): T =>
        seenUncompared.has(record.id)
          ? { ...record, id: randomUUID(), uncomparedSeen: true }
          : record;
      draft.marks = draft.marks.map(seen);
      draftSaved = draftSaved.map(seen);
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
    const prior: RecordSet = {
      marks: priorMarks,
      acks: priorAcks,
      names: priorNames,
      saved: priorSaved,
      versions: state.versions,
    };
    const drafted: RecordSet = {
      marks: draft.marks,
      acks,
      names,
      saved: draftSaved,
      versions: versionsOf(draftSaved, state.versions),
    };
    const changed =
      !sameIds(priorMarks, draft.marks) ||
      !sameIds(priorAcks, acks) ||
      !sameIds(priorNames, names) ||
      !sameIds(priorSaved, draftSaved);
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
      fields: changed ? { ...drafted, ...reviewedUnder(state, session) } : {},
      transaction:
        write.undoable === false
          ? null
          : prepareTransaction(
              prior,
              drafted,
              transactionMeta(write, scope, diffFiles, endpoints.values(), cleared),
            ),
      changedPaths,
      before,
      removedLines: cleared.removedLines,
      restoredLines: cleared.lookedAt,
      movedLines: cleared.movedLines,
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

/**
 * The files whose All-changes verdict differs from `before`: what GitHub's
 * Viewed flags are told. Nothing when either diff could not be read, where
 * every file would read as unreviewed; the next sync sends what differs.
 */
const headChangesSince = async (
  session: Session,
  before: CoverageRead,
  mode: WhitespaceMode,
): Promise<ViewedChange[]> => {
  const after = await readCoverage(session, undefined, mode);
  return before.diffRead && after.diffRead ? verdictChanges(before.coverage, after.coverage) : [];
};

const asVerdicts = (m: ReadonlyMap<string, boolean>): Verdicts =>
  new Map([...m].map(([p, reviewed]) => [p, { reviewed }]));

const applyReviewWriteNow = async (
  requested: Session,
  write: ReviewWrite,
  op?: string,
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
      ...(op === undefined ? {} : { op }),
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
      const { coverage: headNow, diffRead } = await readCoverage(s, undefined, mode);
      for (const headPath of prepared.headBefore.keys()) {
        headAfter.set(headPath, headNow.get(headPath)?.reviewed ?? false);
      }
      const headChanges =
        options?.abandoned || !diffRead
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
                .filter((h) => h.incarnation === identityAtHead(prepared.inc, s.head, incarnation))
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
          removedLines: prepared.removedLines,
          restoredLines: prepared.restoredLines,
          movedLines: prepared.movedLines,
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
  first?: () => Promise<unknown>,
): Promise<UndoOutcome> => {
  const op = runningOperation();
  return serialized(session, async () => {
    await first?.();
    return undoReviewWriteNow(session, transactionId, mode, op);
  });
};

const undoReviewWriteNow = async (
  requested: Session,
  transactionId: string | undefined,
  mode: WhitespaceMode,
  op: string | undefined,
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
  let records: readonly RelatableRecord[] = [];
  let before: CoverageRead = { coverage: new Map(), diffRead: true };

  if (prepared.kind === "unsafe") {
    const outcome = await session.ledger.publish({
      undo: { kind: "clear" },
      ...(op === undefined ? {} : { op }),
    });
    committed = outcome.revision;
    published = true;
  } else if (prepared.kind === "ok") {
    before = await readCoverage(session, undefined, mode);
    const beforeRecords: RecordSet = {
      marks: state.marks,
      acks: state.acks,
      names: state.names ?? [],
      saved: state.saved,
      versions: state.versions,
    };
    paths = changedPathsOf(beforeRecords, prepared.restored);
    records = [beforeRecords, prepared.restored].flatMap((set) => [
      ...set.marks,
      ...set.acks.map(ackRecord),
      ...(set.names ?? []),
      ...(set.saved ?? []),
    ]);
    const outcome = await session.ledger.publish({
      fields: prepared.restored,
      undo: { kind: "pop", id: prepared.id },
      ...(op === undefined ? {} : { op }),
    });
    committed = outcome.revision;
    published = true;
  } else if (op !== undefined) {
    // Nothing to undo: the operation is done all the same, and its receipt says so.
    committed = (await session.ledger.publish({ op })).revision;
    published = true;
  }

  try {
    const { value, stamp } = await session.ledger.read(async (s) => {
      const summary = await review.summary(s, mode);
      const top = undoTop(key);
      const remaining = stackDepth(key);
      const headChanges = prepared.kind === "ok" ? await headChangesSince(s, before, mode) : [];
      const location = prepared.kind === "ok" ? await locationNow(s, prepared.meta) : undefined;
      const views = prepared.kind === "ok" ? await rowsForPaths(s, paths, records, mode) : [];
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
  /** The records changed while it was planned: nothing was written, and it is to be planned again. */
  moved?: true;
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

  const { saved } = plan;
  const recordsChanged = live.length > 0 || namesChanged || saved !== undefined;
  const before = recordsChanged ? await readCoverage(session, undefined, mode) : null;
  const priorMarks = state.marks;
  const priorAcks = state.acks;
  const priorLog = state.carryOvers;
  const priorNames = state.names ?? [];

  let draftMarks = priorMarks;
  let draftAcks = priorAcks;
  let draftNames = priorNames;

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
          piece.exact ? "exact" : "",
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
            ...(piece.exact ? { exact: piece.exact } : {}),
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
  }

  const under = reviewedUnder(state, session);
  const draftCarryOvers = [...(under.carryOvers ?? priorLog ?? []), entry].slice(
    -CARRY_OVER_LOG_LIMIT,
  );
  const fields: Partial<RecordFields> = {
    ...under,
    carryOvers: draftCarryOvers,
    ...(recordsChanged
      ? {
          marks: draftMarks,
          acks: draftAcks,
          names: draftNames,
          ...saved,
        }
      : {}),
  };

  const stillCurrent = options?.stillCurrent ?? plan.stillCurrent;
  const outcome = await session.ledger.publish({
    fields,
    interaction: false,
    // What was settled when it was planned may not be any more, all of it included.
    expectRevision: plan.revision,
    ...(stillCurrent !== undefined ? { stillCurrent } : {}),
    ...(recordsChanged ? { undo: { kind: "clear" as const } } : {}),
  });

  if (outcome.abandoned) {
    return { applied: false, changed: false, headChanges: [] };
  }
  if (outcome.moved) return { applied: false, changed: false, headChanges: [], moved: true };

  if (before === null) return { applied: true, changed: false, entry, headChanges: [] };
  return {
    applied: true,
    changed: true,
    entry,
    headChanges: await headChangesSince(session, before, mode),
  };
};

export const pushViewedForModeFlip = (
  session: Session,
  beforeMode: WhitespaceMode,
  afterMode: WhitespaceMode,
): Promise<ViewedChange[]> =>
  serialized(session, async () => {
    const before = await headCoverageInFull(session, beforeMode);
    const after = await headCoverageInFull(session, afterMode);

    return modeFlipChanges(before, after);
  });
