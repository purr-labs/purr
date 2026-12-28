// The changed-since-review signal (spec §5): reviewed lines a later push
// took away — an added or changed line head no longer has, or a reviewed
// deletion head brings back — standing out until the change that did it is
// reviewed, in any view and in any order. Worked out from the review
// records and the PR's history; nothing about it is stored.

import type {
  ChangedSinceReviewEntry,
  FileAck,
  LineMapHunk,
  LineMapPayload,
  Mark,
  NameObservation,
  Side,
  WhitespaceMode,
} from "@purr/api-types";
import { changedRowsOf, type ChangedRows } from "./changedRows.ts";
import { recordReadIncomplete } from "./readCollector.ts";
import { ALL_CONTEXT, parseContext } from "@purr/scope";
import * as git from "./git.ts";
import { mapBounded } from "./mapBounded.ts";
import { historyGeneration } from "./historyGeneration.ts";
import {
  basePathOf,
  claimedPaths,
  fileIncarnation,
  identityAtHead,
  indexRecords,
  isLost,
  lostIdentity,
  namesakesOf,
  recordIdentity,
  recordRelates,
  recordRelatesAtHead,
  relationTarget,
  sessionIncarnations,
  type Incarnations,
  type RelatableRecord,
  type RelationTarget,
} from "./incarnations.ts";
import {
  changedLinesOf,
  getBlobLineMap,
  peekBlobLineMap,
  mapLine,
  mapRange,
  mergeIntervals,
  prefetchScopeDiff,
  scopeDiffFailed,
  scopeDiffLoad,
  scopeRevs,
  subtractIntervals,
  unmappedIntervals,
  walkRange,
  type DiffFileInput,
} from "./marks.ts";
import type { ResolvedScopeOids } from "./scope.ts";
import * as review from "./review.ts";
import { createScopeDeps, ensureScope, type ScopeDeps } from "./scopeResolver.ts";
import type { Session } from "./review.ts";
import { ancestryBy, parentMapOf } from "./parentMap.ts";
import {
  blobOf,
  isAllIn,
  newLinesIn,
  removalRunsOf,
  unreadRun,
  type RemovalRun,
} from "./removalItems.ts";
import { droppedLines, isStructural } from "./replacedLines.ts";
import { blobsOfSaved, marksOf, replayed, restoreVersions } from "./savedReviews.ts";
import { ABSENT_BLOB, carryOversNow, type ReturnedFile, type SavedReview } from "./state.ts";
import {
  createPartitionedCache,
  createWeakCache,
  createWeakOwnerMemo,
  type Cache,
  type DisposerScope,
  type PartitionedCache,
} from "./cache.ts";

export interface ChangedSinceReview {
  /** One entry per file with items standing out, by head path (else last reviewed path). */
  entries: ChangedSinceReviewEntry[];
  /** Standing items per All changes path (a removal under its old path). */
  outstanding: ReadonlyMap<string, number>;
  /** Head paths with a standing rename item. */
  renamed: ReadonlySet<string>;
}

const NONE: ChangedSinceReview = { entries: [], outstanding: new Map(), renamed: new Set() };

/** A line with nothing left to ask, by the id of its record (`Mark`, `SavedReview`). */
interface SettledLine {
  id: string;
  kind: keyof SettledLines;
  line: number;
}

/** What `compute` worked out, and whether every step answered: a partial answer shows, but is not kept. */
interface Computed {
  signal: ChangedSinceReview;
  complete: boolean;
  /** Whether git gave every line map asked for. */
  allMapped: boolean;
  /** Per incarnation asked for (`only`), its items, the reviewed ones included, and its blob at head. */
  runs: Map<string, FileRuns>;
  /** The lines with nothing left to ask: what took one away, or brought it back, was reviewed. */
  settled: readonly SettledLine[];
}

const NOTHING_FOUND: Computed = {
  signal: NONE,
  complete: true,
  allMapped: true,
  runs: new Map(),
  settled: [],
};

/** One file's items at head, those that were reviewed since included. */
export interface FileRuns {
  /** Its blob at head. */
  H: string;
  /** How many lines that has. */
  lineCount: number;
  runs: RemovalRun[];
  /** Per standing line, the other reviews of it, which the signal does not list again. */
  copies: ReadonlyMap<Item, readonly Item[]>;
  /** Per gone line reviewed as a removal, a record that says so. */
  clearedBy: ReadonlyMap<Item, Removal>;
}

/** One reviewed line a later push took away. */
export interface Item {
  kind: "gone" | "undone";
  mark: Mark;
  /** The review revision's place in the PR's commits: newer is higher. */
  rank: number;
  /** Gone: the line in `mark.newBlob`. Undone: the line in `mark.oldBlob`. */
  line: number;
  /** Undone: the head lines to look at. Empty for a gone line. */
  now: number[];
  /** Undone: `now` is this very line, back; false when it only may be. */
  sure: boolean;
}

/** A reviewed deletion head still lacks, on a file the base holds (§5.4 step 2). */
interface Rewrite {
  mark: Mark;
  rank: number;
  /** The deleted lines head lacks, in `mark.oldBlob`. */
  lines: [number, number][];
  /** The merge base of the review revision and the PR's base, or null. */
  reviewedBase: string | null;
  reviewedPath: string | null;
  /** The file in that base, when the review itself says (`SavedReview.base`). */
  reviewedBlob?: string;
  /** Nothing says what that base was: `reviewedBlob` is only what the review was compared with. */
  isBaseUnknown?: boolean;
}

export interface ChangedSinceReviewResultEntry {
  revision: number;
  marks: readonly Mark[];
  acks: readonly FileAck[];
  names: readonly NameObservation[];
  saved: readonly SavedReview[];
  base: string;
  head: string;
  generation: number;
  result: ChangedSinceReview;
}

interface ChangedSinceReviewCaches {
  resultCache: Cache<Session, ChangedSinceReviewResultEntry>;
  mergeBaseCache: PartitionedCache<Session, string, string>;
  blobCache: PartitionedCache<Session, string, string>;
  copiesCache: PartitionedCache<Session, string, readonly string[]>;
  blobLinesCache: PartitionedCache<Session, string, string[]>;
  /** The trees that saved reviews are compared from (`savedTree`). */
  savedTreeCache: PartitionedCache<Session, string, string>;
}

const changedSinceReviewCachesOf = createWeakOwnerMemo<DisposerScope, ChangedSinceReviewCaches>(
  (scope) => ({
    resultCache: createWeakCache<Session, ChangedSinceReviewResultEntry>(
      {
        name: "changed-since-review-result",
        invalidation: {
          on: "never",
          why: "pure diff of review marks against git diff at head",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
      },
      { scope },
    ),
    mergeBaseCache: createPartitionedCache<Session, string, string>(
      {
        name: "changed-since-review-merge-base",
        invalidation: {
          on: "never",
          why: "git commit merge bases and blob contents are immutable",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: 1000,
      },
      { scope },
      (k) => k,
    ),
    blobCache: createPartitionedCache<Session, string, string>(
      {
        name: "changed-since-review-blobs",
        invalidation: {
          on: "never",
          why: "git commit merge bases and blob contents are immutable",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: 5000,
      },
      { scope },
      (k) => k,
    ),
    blobLinesCache: createPartitionedCache<Session, string, string[]>(
      {
        name: "changed-since-review-blob-lines",
        invalidation: {
          on: "never",
          why: "git commit merge bases and blob contents are immutable",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: 1000,
      },
      { scope },
      (k) => k,
    ),
    copiesCache: createPartitionedCache<Session, string, readonly string[]>(
      {
        name: "changed-since-review-copies",
        invalidation: {
          on: "never",
          why: "keyed by two commits and a blob, all immutable; one the clone lacks is asked for with the next head",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: 1000,
      },
      { scope },
      (k) => k,
    ),
    savedTreeCache: createPartitionedCache<Session, string, string>(
      {
        name: "changed-since-review-saved-trees",
        invalidation: {
          on: "never",
          why: "a merge of immutable blobs into an immutable tree",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: 200,
      },
      { scope },
      (k) => k,
    ),
  }),
);

/**
 * `load` memoized per key. `now` reads a settled answer without a promise:
 * `compute`'s per-line loops run millions of times on a large PR, and there a
 * promise per call (each one tracked by async hooks) costs more than the
 * lookup it waits on. Callers read `now(key) ?? (await get(key))`.
 */
const memoAsync = <K, V>(
  load: (key: K) => Promise<V>,
): { now: (key: K) => V | undefined; get: (key: K) => Promise<V> } => {
  const settled = new Map<K, V>();
  const pending = new Map<K, Promise<V>>();
  return {
    now: (key) => settled.get(key),
    get: (key) => {
      let promise = pending.get(key);
      if (!promise) {
        promise = load(key).then((value) => {
          settled.set(key, value);
          return value;
        });
        pending.set(key, promise);
      }
      return promise;
    },
  };
};

/** The merge base of `rev` and the PR's base. Only answers are kept: a failed lookup asks again. */
/** `line` through `map`, or null when it does not survive there or no line map says. */
const lineIn = (map: LineMapPayload, line: number): number | null => {
  if (map.status === "same") return line;
  if (map.status === "absent") return null;
  return mapLine(map.hunks, line);
};

/** Lines identical to line `n` and adjacent to it: a diff may pick any of them. */
const twinsIn = (lines: string[], n: number): number[] => {
  const text = lines[n - 1];
  if (text === undefined) return [];
  const twins: number[] = [];
  for (let i = n - 1; i >= 1 && lines[i - 1] === text; i--) twins.push(i);
  for (let i = n + 1; i <= lines.length && lines[i - 1] === text; i++) twins.push(i);
  return twins;
};

const mergeBaseFor = async (session: Session, rev: string): Promise<string | null> => {
  const scope = review.sessionScopeOf(session);
  const cache = changedSinceReviewCachesOf(scope).mergeBaseCache;
  const key = `${rev}\0${session.base}`;
  const hit = cache.peek(session, key);
  if (hit !== undefined) return hit.value;
  const found = await git.mergeBaseOf(rev, session.base, session.dir);
  if (found !== null) cache.put(session, key, { kind: "ok", value: found });
  return found;
};

/** Blobs at `rev` for `paths`, each read once per session; null when git cannot say. */
const blobsFor = async (
  session: Session,
  rev: string,
  paths: Iterable<string>,
): Promise<ReadonlyMap<string, string> | null> => {
  const scope = review.sessionScopeOf(session);
  const cache = changedSinceReviewCachesOf(scope).blobCache;
  // Answered from here, as the cache may drop what it has.
  const blobs = new Map<string, string>();
  const unread: string[] = [];
  for (const path of new Set(paths)) {
    const known = cache.peek(session, `${rev}\0${path}`)?.value;
    if (known === undefined) unread.push(path);
    else blobs.set(path, known);
  }
  if (unread.length > 0) {
    const read = await git.blobsAtChecked(rev, unread, session.dir);
    if (!read) return null;
    for (const path of unread) {
      const value = read[path] ?? ABSENT_BLOB;
      cache.put(session, `${rev}\0${path}`, { kind: "ok", value });
      blobs.set(path, value);
    }
  }
  return blobs;
};

/** Commits compared with head at a time, each by one git call. */
const REVIEWED_COMMITS_AT_ONCE = 4;

/**
 * For each of `saved` with reviewed deletions, where head has the version they were reviewed against, or
 * the one in the base then, and the reviewed commit did not. Whatever the file was called in between, it
 * is back there. Null for one that git cannot say it of.
 */
const copiesOf = async (
  session: Session,
  saved: readonly SavedReview[],
): Promise<(each: SavedReview) => readonly string[] | null> => {
  const cache = changedSinceReviewCachesOf(review.sessionScopeOf(session)).copiesCache;
  // A commit the clone lacks can be fetched later.
  const gen = historyGeneration(session);
  const keyOf = (rev: string, blob: string): string => `${rev}\0${session.head}\0${blob}\0${gen}`;
  // Read from here, as the cache may drop what it has.
  const found = new Map<string, readonly string[]>();
  const blobsAt = new Map<string, Set<string>>();
  for (const { reviewedAt, before, base } of saved) {
    if (before.lines.length === 0) continue;
    const blobs = blobsAt.get(reviewedAt) ?? new Set();
    blobsAt.set(reviewedAt, blobs.add(before.blob));
    if (base !== null) blobs.add(base);
  }
  await mapBounded([...blobsAt], REVIEWED_COMMITS_AT_ONCE, async ([rev, blobs]) => {
    const unread = [...blobs].filter((blob) => {
      const known = cache.peek(session, keyOf(rev, blob))?.value;
      if (known) found.set(keyOf(rev, blob), known);
      return !known;
    });
    if (unread.length === 0) return;
    const since = await git.blobsSince(rev, session.head, session.dir);
    if (!since) return;
    for (const blob of unread) {
      const value = [...since].flatMap(([path, at]) => (at === blob ? [path] : []));
      cache.put(session, keyOf(rev, blob), { kind: "ok", value });
      found.set(keyOf(rev, blob), value);
    }
  });
  return ({ reviewedAt, before, base }) => {
    if (before.lines.length === 0) return [];
    const paths = new Set<string>();
    for (const blob of [before.blob, base]) {
      if (blob === null) continue;
      const at = found.get(keyOf(reviewedAt, blob));
      if (!at) return null;
      for (const path of at) paths.add(path);
    }
    return [...paths];
  };
};

const pathOf = (file: { path?: string | null; oldPath?: string | null }): string =>
  (file.path ?? file.oldPath)!;

interface SeenItem {
  fileId: string;
  headPath: string;
  renamedFrom: string | null;
  modeFrom: string | null;
  headMode: string | null;
}

const computeSeenItems = async (
  session: Session,
  marks: readonly Mark[],
  acks: readonly FileAck[],
  names: readonly NameObservation[],
): Promise<{ items: SeenItem[]; complete: boolean }> => {
  if (names.length === 0 || (marks.length === 0 && acks.length === 0)) {
    return { items: [], complete: true };
  }
  const inc = await sessionIncarnations(session);
  const headRevs = await scopeRevs(session, undefined);
  const { files, cached } = await scopeDiffLoad(session, headRevs, "shown");
  if (!files || files.length === 0) return { items: [], complete: cached };
  const claimed = claimedPaths(files);

  const markRelatable: RelatableRecord[] = marks.map((m) => ({
    path: m.path,
    markedAt: m.markedAt,
    identityAt: m.identityAt,
  }));
  const ackRelatable: RelatableRecord[] = acks.map((a) => ({
    path: a.change.newPath ?? a.change.oldPath ?? undefined,
    markedAt: a.markedAt ?? "",
    identityAt: a.identityAt,
  }));
  const obsRelatable: RelatableRecord[] = names.map((n) => ({
    path: n.path,
    markedAt: n.markedAt,
    identityAt: n.identityAt,
  }));

  const allRecords: RelatableRecord[] = [...markRelatable, ...ackRelatable, ...obsRelatable];
  const markAckCount = markRelatable.length + ackRelatable.length;
  const index = indexRecords(inc, allRecords);

  const result: SeenItem[] = [];

  for (const file of files) {
    if (file.status === "removed") continue;
    if (file.additions + file.deletions === 0) continue;
    const headPath = pathOf(file);
    const headMode = file.newMode ?? null;

    const target = relationTarget(inc, file, headRevs, claimed);
    const candidates = index.candidates(target);
    const related = candidates.filter((c) => recordRelates(inc, allRecords[c]!, target));

    const hasReviewRecord = related.some((c) => c < markAckCount);
    if (!hasReviewRecord) continue;

    const obsIndices = related.filter((c) => c >= markAckCount).map((c) => c - markAckCount);
    if (obsIndices.length === 0) continue;

    const relatedObs = obsIndices.map((i) => names[i]!);
    const cleared = relatedObs.some(
      (o) => o.seen === headPath && (o.seenMode === headMode || o.seenMode === undefined),
    );
    if (cleared) continue;

    const headWitness = relatedObs.findLast((o) => o.seen === headPath);
    const witness = headWitness ?? relatedObs.at(-1)!;

    const headNameSeen = headWitness !== undefined;
    const renamedFrom = headNameSeen ? null : witness.seen;
    const modeFrom =
      witness.seenMode !== undefined && witness.seenMode !== headMode ? witness.seenMode : null;

    result.push({
      fileId: target.incarnation ?? headPath,
      headPath,
      renamedFrom,
      modeFrom,
      headMode,
    });
  }

  return { items: result, complete: cached };
};

/**
 * Resolves, and warms the diff of, the since scope of every earlier review
 * revision, so `compute` maps each group into its since view's coordinates
 * from the cache (a since scope can be replayed onto the current base). A
 * scope that cannot be resolved is left to `compute`, which then offers its
 * groups for navigation only.
 */
export const ensureSignalScopes = async (session: Session, deps?: ScopeDeps): Promise<void> => {
  const commits = new Set((session.pr.commits ?? []).map((c) => c.oid));
  const reviewed = new Set(
    session.state.marks
      .map((m) => m.markedAt)
      .filter((rev) => rev !== session.head && commits.has(rev)),
  );
  const scopeDeps =
    deps ??
    session.deps?.scopeDeps ??
    createScopeDeps({
      connectivity: session.deps?.connectivity,
      account: session.account,
      scope: review.sessionScopeOf(session),
    });
  await Promise.all(
    [...reviewed].map(async (oid) => {
      try {
        const resolved = await ensureScope(session, { kind: "since", oid }, scopeDeps);
        await prefetchScopeDiff(session, { base: resolved.left, head: resolved.right }, "shown");
      } catch {
        // `compute` reports the scope's groups unmapped.
      }
    }),
  );
};

const NO_NAMES: readonly NameObservation[] = [];
const NO_SAVED: readonly SavedReview[] = [];

/**
 * The signal for the session as it is now, memoized on the marks, acks and
 * names arrays, base and head.
 */
export const changedSinceReview = async (session: Session): Promise<ChangedSinceReview> => {
  const revision = session.ledger.revision;
  const { marks, acks } = session.state;
  const names = session.state.names ?? NO_NAMES;
  const saved = session.state.saved ?? NO_SAVED;
  // First: it can change what git answers.
  if (session.dir) await restoreVersions(session, saved);
  const gen = historyGeneration(session);
  const scope = review.sessionScopeOf(session);
  const caches = changedSinceReviewCachesOf(scope);
  const hit = caches.resultCache.peek(session)?.value;
  if (
    hit &&
    hit.revision === session.ledger.revision &&
    hit.marks === marks &&
    hit.acks === acks &&
    hit.names === names &&
    hit.saved === saved &&
    hit.base === session.base &&
    hit.head === session.head &&
    hit.generation === gen
  ) {
    return hit.result;
  }

  if (marks.length === 0 && acks.length === 0 && saved.length === 0) {
    caches.resultCache.put(session, {
      kind: "ok",
      value: {
        revision,
        marks,
        acks,
        names,
        saved,
        base: session.base,
        head: session.head,
        generation: gen,
        result: NONE,
      },
    });
    return NONE;
  }

  let seenItemsComplete = true;
  let seenItems: SeenItem[] = [];
  try {
    const seen = await computeSeenItems(session, marks, acks, names);
    seenItems = seen.items;
    seenItemsComplete = seen.complete;
  } catch {
    seenItems = [];
    seenItemsComplete = false;
  }

  let computed: Computed | null;
  try {
    computed = await compute(session, marks);
  } catch {
    // Fails quiet (§5.1): a signal git could not work out shows nothing for line items.
    computed = null;
  }

  const entries: ChangedSinceReviewEntry[] = computed ? [...computed.signal.entries] : [];
  const outstanding = new Map<string, number>(computed ? computed.signal.outstanding : []);
  const renamedSet = new Set<string>();

  for (const { fileId, headPath, renamedFrom, modeFrom, headMode } of seenItems) {
    renamedSet.add(headPath);
    outstanding.set(headPath, (outstanding.get(headPath) ?? 0) + 1);
    const existing = entries.find((e) => e.headPath === headPath);
    if (existing) {
      existing.renamedFrom = renamedFrom;
      existing.modeFrom = modeFrom;
      existing.headMode = headMode;
    } else {
      entries.push({
        path: headPath,
        headPath,
        status: "changed",
        lines: 0,
        groups: [],
        renamedFrom,
        modeFrom,
        headMode,
        fileId,
        items: [],
      });
    }
  }

  for (const entry of entries) {
    if (entry.headPath !== null && !renamedSet.has(entry.headPath)) {
      entry.renamedFrom ??= null;
      entry.modeFrom ??= null;
      entry.headMode ??= null;
    } else if (entry.headPath === null) {
      entry.renamedFrom = null;
      entry.modeFrom = null;
      entry.headMode = null;
    }
  }

  const signal: ChangedSinceReview = {
    entries: entries.toSorted((x, y) => (x.headPath ?? x.path).localeCompare(y.headPath ?? y.path)),
    outstanding,
    renamed: renamedSet,
  };

  const complete =
    computed !== null && computed.complete && computed.allMapped && seenItemsComplete;
  if (!complete) recordReadIncomplete();
  // Kept only for the inputs it was computed from: the arrays read at the
  // start (a write replaces them) and an unmoved history generation.
  if (complete && historyGeneration(session) === gen) {
    caches.resultCache.put(session, {
      kind: "ok",
      value: {
        revision,
        marks,
        acks,
        names,
        saved,
        base: session.base,
        head: session.head,
        generation: gen,
        result: signal,
      },
    });
  }
  return signal;
};

/** Before every commit of the PR. */
const SAVED_RANK = -1;

/** The name of the lost file `related` are about; null when it is not one (`isLost`). */
const lostPath = (related: readonly Mark[]): string | null => related.find(isLost)?.path ?? null;

/** The session's saved reviews: those of which git has, or now gets, every version, and the others. */
const savedIn = async (
  session: Session,
): Promise<Record<"readable" | "unreadable", readonly SavedReview[]>> => {
  const saved = session.state.saved ?? NO_SAVED;
  const missing = await restoreVersions(session, saved);
  if (missing.size === 0) return { readable: saved, unreadable: NO_SAVED };
  const lacks = (each: SavedReview): boolean =>
    blobsOfSaved([each]).some((blob) => missing.has(blob));
  return { readable: saved.filter((each) => !lacks(each)), unreadable: saved.filter(lacks) };
};

/** A file that may be a lost one, by its identity in the session, with its version at the head. */
export type Namesake = ReturnedFile & { id: string; blob: string };

/** Where the file of a record is at the head of `session`; null when it is not there. */
export const pathAtHead = (
  inc: Incarnations,
  head: string,
  record: RelatableRecord,
): string | null => {
  const own = recordIdentity(inc, record);
  return own === null ? null : inc.pathAt(head, identityAtHead(inc, head, own));
};

/**
 * For one of `saved` with reviewed deletions, the other files that may be the one that was reviewed:
 * those noted at an earlier rewrite, and those of `session` that had a name of its, or have its contents
 * (`copiesOf`). That is for each one, lost or not (`isLost`): a rewrite can have had another file at its
 * path. Which of them it is, nothing says for sure, so what is deleted is looked for in each.
 * `isWhole` is false for one whose contents git could not look for: only names led to its files. Null
 * when git could not say of any.
 */
export const namesakesFor = async (
  session: Session,
  inc: Incarnations,
  saved: readonly SavedReview[],
): Promise<{
  filesOf: (each: SavedReview) => Namesake[];
  isWhole: (each: SavedReview) => boolean;
} | null> => {
  const { base, head } = session;
  const copies = await copiesOf(session, saved);
  const namesOf = (each: SavedReview): string[] => {
    if (each.before.lines.length === 0) return [];
    const lost = (each.returned ?? []).filter(isLost).map(({ path }) => path);
    return [...new Set([each.reviewedPath, each.path, ...lost, ...(copies(each) ?? [])])];
  };
  const inBase = await blobsFor(session, base, saved.flatMap(namesOf));
  if (!inBase) return null;
  type Found = Omit<Namesake, "blob">;
  const findFor = (each: SavedReview): Found[] => {
    if (each.before.lines.length === 0) return [];
    const itself = recordIdentity(inc, each);
    const own = itself === null ? null : identityAtHead(inc, head, itself);
    const found = new Map<string, Found>();
    for (const file of each.returned ?? []) {
      const noted = isLost(file) ? null : recordIdentity(inc, file);
      const id = noted === null ? null : identityAtHead(inc, head, noted);
      if (id !== null && id !== own && !found.has(id)) found.set(id, { ...file, id });
    }
    for (const path of namesOf(each)) {
      const isInBase = inBase.get(path) !== ABSENT_BLOB;
      for (const { id, identityAt } of namesakesOf(inc, session, path, isInBase)) {
        if (id === own || found.has(id)) continue;
        const settled = { blob: ABSENT_BLOB, lines: [] };
        found.set(id, { id, path, identityAt, markedAt: each.markedAt, settled });
      }
    }
    return [...found.values()];
  };
  const files = new Map(saved.map((each) => [each.id, findFor(each)]));
  const paths = [...files.values()].flat().flatMap(({ id }) => inc.pathAt(head, id) ?? []);
  const atHead = await blobsFor(session, head, paths);
  if (!atHead) return null;
  return {
    filesOf: (each) =>
      files.get(each.id)!.map((file) => ({
        ...file,
        blob: atHead.get(inc.pathAt(head, file.id) ?? "") ?? ABSENT_BLOB,
      })),
    isWhole: (each) => copies(each) !== null,
  };
};

/**
 * `saved`, each with the names its contents are under at the head (`copiesOf`) kept among those it is
 * looked for by, since once such a file is edited its contents say nothing. One with none to add is
 * the same object. `isComplete` says whether git could look for them all.
 */
export const withCopiesNamed = async (
  session: Session,
  saved: readonly SavedReview[],
): Promise<{ named: SavedReview[]; isComplete: boolean }> => {
  const copies = await copiesOf(session, saved);
  const { head } = session;
  const named = saved.map((each): SavedReview => {
    const returned = each.returned ?? [];
    const lost = returned.filter(isLost).map(({ path }) => path);
    const known = new Set([each.reviewedPath, each.path, ...lost]);
    const names = (copies(each) ?? []).filter((path) => !known.has(path));
    if (names.length === 0) return each;
    const added = names.map((path) => ({
      path,
      identityAt: lostIdentity(`${head}:${path}`),
      markedAt: head,
      settled: { blob: ABSENT_BLOB, lines: [] },
    }));
    return { ...each, returned: [...returned, ...added] };
  });
  return { named, isComplete: saved.every((each) => copies(each) !== null) };
};

/** Those of `lines` that `settled` does not answer for while the file is `blob`. */
const linesLeft = (
  lines: SavedReview["before"]["lines"],
  settled: SavedReview["settled"],
  blob: string,
): [number, number][] =>
  settled?.blob === blob ? subtractIntervals(lines, settled.lines) : [...lines];

/** What `saved` has deleted as a review of `file`, which may be its own; null when all is settled. */
export const partOf = (saved: SavedReview, file: Namesake): SavedReview | null => {
  const { id, path, identityAt, markedAt, settled, blob } = file;
  const lines = linesLeft(saved.before.lines, settled, blob);
  return lines.length === 0
    ? null
    : {
        ...saved,
        id: `${saved.id}@${id}`,
        path,
        identityAt,
        markedAt,
        after: { ...saved.after, lines: [] },
        before: { ...saved.before, lines },
      };
};

/**
 * Each of `saved` by the files its lines are of now. That is one, but for a lost file that may be
 * back (`namesakesFor`): what was reviewed as deleted in it is looked for in every file that may be
 * it, while what was reviewed as added stays with the one that went, so that no line of another
 * counts as reviewed. Also those that git could not look for everywhere (`unplaced`): there can be more
 * to say of them. Null when it could say of none.
 */
const savedByFile = async (
  session: Session,
  inc: Incarnations,
  saved: readonly SavedReview[],
): Promise<{ byFile: SavedReview[]; unplaced: SavedReview[] } | null> => {
  const { head } = session;
  const namesakes = await namesakesFor(session, inc, saved);
  const paths = saved.flatMap((each) => (each.settled && pathAtHead(inc, head, each)) ?? []);
  const atHead = await blobsFor(session, head, paths);
  if (!namesakes || !atHead) return null;
  const own = saved.map((each): SavedReview => {
    if (!each.settled) return each;
    const blob = atHead.get(pathAtHead(inc, head, each) ?? "") ?? ABSENT_BLOB;
    const lines = linesLeft(each.before.lines, each.settled, blob);
    return { ...each, before: { ...each.before, lines } };
  });
  const parts = saved.flatMap((each) =>
    namesakes.filesOf(each).flatMap((file) => partOf(each, file) ?? []),
  );
  const unplaced = saved.filter((each) => !namesakes.isWhole(each));
  // Last: a file is compared from its own review, not from one that may be of it (`savedTree`).
  return { byFile: [...own, ...parts], unplaced };
};

/**
 * Those of `marks` a rewrite left behind that a carry-over to the head of now could not compare. Not
 * the removal of a line that had been added (`Mark.exact`): All changes shows the line if it is back.
 */
const uncarried = (tried: ReadonlySet<string>, marks: readonly Mark[]): Mark[] =>
  tried.size === 0 ? [] : marks.filter((m) => m.path && !m.exact && tried.has(m.markedAt));

/** The commits before a rewrite whose reviews a carry-over to the head of now has gone through. */
const triedAt = ({ state, head }: Session): ReadonlySet<string> =>
  new Set(carryOversNow(state, head).flatMap(({ revisions }) => revisions));

/** A gone line has no place at head: one list for them all. */
const NOWHERE: number[] = [];

const within = (range: readonly [number, number] | null, n: number | null): boolean =>
  range !== null && n !== null && n >= range[0] && n <= range[1];

/** Null when git could not answer the reads every file needs. */
// Gone lines count in the reviewed post-image, undone ones in the pre-image.
const rangeOf = (start: number, count: number): number[] =>
  Array.from({ length: count }, (_, i) => start + i);

/** How many of the ascending `xs` are below `x`. */
const countBelow = (xs: readonly number[], x: number): number => {
  let [low, high] = [0, xs.length];
  while (low < high) {
    const mid = (low + high) >> 1;
    if (xs[mid]! < x) low = mid + 1;
    else high = mid;
  }
  return low;
};

/**
 * The record that reviews a removed line, and the line of `mark.oldBlob` it does it by. An ordinary
 * removal also stands in for the identical lines beside it, since a diff may pick any of them. An
 * exact one (`Mark.exact`) is that line's alone, read from its own blob: a line map from another
 * may name an identical line elsewhere.
 */
export interface Removal {
  mark: Mark;
  line: number;
}

/** Ordinary marks first: they answer for more, and the search stops at the first hit. */
const ordinaryFirst = (x: Mark, y: Mark): number =>
  Number(x.exact ?? false) - Number(y.exact ?? false);

const note = (seen: Map<string, Map<number, Item>>, it: Item): void => {
  const lines = seen.get(blobOf(it));
  if (lines) lines.set(it.line, it);
  else seen.set(blobOf(it), new Map([[it.line, it]]));
};

const compute = async (
  session: Session,
  marks: readonly Mark[],
  only?: ReadonlySet<string>,
): Promise<Computed | null> => {
  const { dir, base, head } = session;
  if (!dir) return NOTHING_FOUND;
  const rankOf = new Map((session.pr.commits ?? []).map((c, i) => [c.oid, i] as const));
  // A saved review is a record older than every commit whose lines may stand, and nothing more: it
  // reviews no removal and covers no line.
  const versions = await savedIn(session);
  // One git could not place stays at a commit the PR no longer has.
  const tried = triedAt(session);
  const isLeft = ({ markedAt }: SavedReview): boolean =>
    tried.has(markedAt) && !rankOf.has(markedAt);
  const readable = versions.readable.filter((each) => !isLeft(each));
  const unreadable = [...versions.unreadable, ...versions.readable.filter(isLeft)];
  // One mark stands for the whole of a saved review.
  const wholeOf = (saved: SavedReview): Mark[] =>
    marksOf(saved)
      .slice(0, 1)
      .map((m): Mark => {
        const { id, uncomparedSeen } = saved;
        return { ...m, id, ...(uncomparedSeen ? { uncomparedSeen } : {}) };
      });
  const uncompared = [...uncarried(tried, marks), ...unreadable.flatMap(wholeOf)];
  const isFromBefore = (m: Mark): boolean => m.markedAt !== head && rankOf.has(m.markedAt);
  /** The commit the view `m` was made in starts from; null for the base. */
  const startOf = (m: Mark): string | null => {
    const view = parseContext(m.context ?? ALL_CONTEXT);
    return view?.kind === "since" ? view.oid : view?.kind === "pair" ? view.before : null;
  };
  // Only a review from an earlier push of this PR can have lost lines to a later one.
  if (readable.length + uncompared.length === 0 && !marks.some(isFromBefore)) return NOTHING_FOUND;
  const inc = await sessionIncarnations(session);
  const placed = await savedByFile(session, inc, readable);
  if (!placed) return null;
  const { byFile, unplaced } = placed;
  uncompared.push(...unplaced.flatMap(wholeOf));
  const savedMarks = byFile.flatMap((part) => marksOf(part).map((m) => [m, part] as const));
  const savedOf = new Map<RelatableRecord, SavedReview>(savedMarks);
  const rankIn = (m: Mark): number | undefined =>
    savedOf.has(m) ? SAVED_RANK : rankOf.get(m.markedAt);
  const isCandidate = (m: Mark): boolean => savedOf.has(m) || isFromBefore(m);
  // One that git could not look for is tried again.
  let complete = unplaced.length === 0;

  // Every record of each file incarnation. A record from a revision a
  // force-push dropped resolves none and takes no part (§5.1).
  const byId = new Map<string, Mark[]>();
  for (const m of [...marks, ...savedMarks.map(([mark]) => mark)]) {
    const own = recordIdentity(inc, m);
    if (own === null) continue;
    const id = identityAtHead(inc, head, own);
    const list = byId.get(id);
    if (list) list.push(m);
    else byId.set(id, [m]);
  }
  /** By file, the reviews that could not be compared with head. */
  const uncomparedOf = new Map<string, Mark[]>();
  for (const m of uncompared) {
    // Of commits no one can read: all that is known of its file is the name.
    const own = recordIdentity(inc, m) ?? inc.at(head, m.path!) ?? lostIdentity(m.path!);
    const id = identityAtHead(inc, head, own);
    const list = uncomparedOf.get(id);
    if (list) list.push(m);
    else uncomparedOf.set(id, [m]);
    if (!byId.has(id)) byId.set(id, []);
  }
  const ids = [...byId]
    .filter(
      ([id, list]) =>
        (list.some(isCandidate) || uncomparedOf.has(id)) && (only === undefined || only.has(id)),
    )
    .map(([id]) => id);
  if (ids.length === 0) return NOTHING_FOUND;
  const commitParents = await parentMapOf(session);
  const isAncestor = ancestryBy((oid) => commitParents.get(oid)?.parents);

  const pathModeRemovalMarks = marks.filter(
    (m) => m.oldRange !== null && m.oldBlob !== ABSENT_BLOB && recordIdentity(inc, m) === null,
  );

  interface SinceInfo {
    revs: ResolvedScopeOids;
    files: DiffFileInput[];
    claimed: Set<string>;
    targets: RelationTarget[];
    /** Git could not diff it: no files then means nothing about the PR. */
    failed: boolean;
  }
  const sinceInfoCache = new Map<string, SinceInfo | null>();
  /** The view of what changed since `m` was made. */
  const getSinceInfo = async (m: RelatableRecord): Promise<SinceInfo | null> => {
    const saved = savedOf.get(m);
    const rev = saved?.reviewedAt ?? m.markedAt;
    // The commit can be in the PR again, with reviews of now.
    const key = saved ? `saved:${rev}` : rev;
    let info = sinceInfoCache.get(key);
    if (info !== undefined) return info;
    try {
      const revs = saved
        ? { base: await savedTree(rev), head }
        : await scopeRevs(session, `since:${rev}`);
      const load = await scopeDiffLoad(session, revs, "shown");
      const { files } = load;
      if (!load.cached) complete = false;
      const claimed = claimedPaths(files);
      const targets = files.map((f) => relationTarget(inc, f, revs, claimed));
      info = { revs, files, claimed, targets, failed: scopeDiffFailed(load) };
      sinceInfoCache.set(key, info);
      return info;
    } catch {
      complete = false;
      sinceInfoCache.set(key, null);
      return null;
    }
  };

  interface RelatingFiles {
    /** False when git could not answer for the since view: it says nothing then. */
    known: boolean;
    /** The since view's file whose left side holds what was reviewed; null when none does. */
    left: { file: DiffFileInput; target: RelationTarget } | null;
    /** The one whose right side is the file at head. */
    right: { file: DiffFileInput; target: RelationTarget } | null;
  }
  const relatingSinceFilesCache = new Map<RelatableRecord, Promise<RelatingFiles>>();
  /**
   * The since view's files a record is about: one file, or two when a rewrite
   * under a new name shows as a removal plus an add of one incarnation.
   */
  const relatingSinceFiles = (record: RelatableRecord): Promise<RelatingFiles> => {
    let pending = relatingSinceFilesCache.get(record);
    if (pending) return pending;
    pending = (async () => {
      const info = await getSinceInfo(record);
      const relating = (info?.targets ?? []).flatMap((target, i) =>
        recordRelatesAtHead(inc, head, record, target) ? [{ file: info!.files[i]!, target }] : [],
      );
      return {
        known: info !== null && !info.failed,
        left: relating.find(({ file }) => (file.oldBlob ?? ABSENT_BLOB) !== ABSENT_BLOB) ?? null,
        right: relating.find(({ file }) => file.status !== "removed") ?? null,
      };
    })();
    relatingSinceFilesCache.set(record, pending);
    return pending;
  };

  // Where each incarnation stands at head: its All changes path (a removal
  // under its old path) and its blob there.
  const headPathOf = new Map<string, string>();
  const headBlob = new Map<string, string>();
  for (const file of (await review.headShape(session)).files) {
    const id = fileIncarnation(inc, file, session);
    if (id === null) continue;
    const removed = file.status === "removed";
    // A file rewritten and renamed can show as a removal plus an add under
    // one incarnation: the add is where it is now.
    if (removed && headPathOf.has(id)) continue;
    headPathOf.set(id, removed ? file.oldPath || file.path : file.path);
    if (!removed) headBlob.set(id, file.blob);
  }
  const nowPath = new Map(ids.map((id) => [id, inc.pathAt(head, id)] as const));
  const unread: string[] = [];
  for (const id of ids) {
    const path = nowPath.get(id);
    if (path != null && !headBlob.has(id)) unread.push(path);
  }
  // What has a lost file's name now is another file, whose lines All changes shows.
  const namesakes = ids.flatMap((id) => {
    const path = lostPath(byId.get(id)!);
    return path === null ? [] : [path];
  });
  const readAtHead = await blobsFor(session, head, [...unread, ...namesakes]);
  if (!readAtHead) return null;
  const blobAtHead = (id: string): string => {
    const listed = headBlob.get(id);
    if (listed !== undefined) return listed;
    const path = nowPath.get(id);
    return path == null ? ABSENT_BLOB : (readAtHead.get(path) ?? ABSENT_BLOB);
  };
  /** The file in the PR's base that an incarnation is, or that it has the place of. */
  const inBase = (id: string): string | null =>
    basePathOf(id) ??
    byId
      .get(id)!
      .map((m) => basePathOf(recordIdentity(inc, m)!))
      .find((path) => path !== null && path === nowPath.get(id)) ??
    null;
  const savedIds = ids.filter((id) => byId.get(id)!.some((m) => savedOf.has(m)));
  const savedPaths = savedIds.flatMap((id) => inBase(id) ?? []);
  const nowInBase = await blobsFor(session, base, savedPaths);
  if (!nowInBase) return null;
  /** The file of a saved review in the PR's base of now. */
  const inBaseOf = new Map(
    savedIds.flatMap((id) => {
      const blob = nowInBase.get(inBase(id) ?? "") ?? ABSENT_BLOB;
      return byId.get(id)!.flatMap((m) => {
        const saved = savedOf.get(m);
        return saved ? [[saved, blob] as const] : [];
      });
    }),
  );
  /**
   * The tree that the reviews saved of `reviewedAt` are compared from: head's, with their files as a
   * since view has them on its left, which is the reviewed version with the base's later changes.
   */
  const savedTree = async (reviewedAt: string): Promise<string> => {
    const files = new Map<string, SavedReview>();
    for (const [m, saved] of savedOf) {
      const own = saved.reviewedAt === reviewedAt ? recordIdentity(inc, m) : null;
      const path = own === null ? null : nowPath.get(identityAtHead(inc, head, own));
      if (path == null) continue;
      // Of two files that are one by now the other is not on the left, which its lines are read by.
      if (!files.has(path)) files.set(path, saved);
    }
    const cache = changedSinceReviewCachesOf(review.sessionScopeOf(session)).savedTreeCache;
    const key = [base, head, ...[...files].flatMap(([at, s]) => [at, s.after.blob, s.base])].join(
      "\0",
    );
    const known = cache.peek(session, key)?.value;
    if (known !== undefined) return known;
    const blobs = new Map<string, string | null>();
    for (const [at, saved] of files) {
      const blob = await replayed(saved, inBaseOf.get(saved) ?? ABSENT_BLOB, dir);
      blobs.set(at, blob === ABSENT_BLOB ? null : blob);
    }
    const tree = await git.treeWithBlobs(head, blobs, dir);
    if (tree === null) throw new Error("cannot compare the saved reviews");
    cache.put(session, key, { kind: "ok", value: tree });
    return tree;
  };
  /** The name a file has at head, or had in the last commit that has it. */
  const lastPathOf = (id: string): string | null =>
    [head, ...(session.pr.commits ?? []).map(({ oid }) => oid).toReversed()]
      .map((rev) => inc.pathAt(rev, id))
      .find((path) => path !== null) ?? null;
  /** The path a line map reads git attributes by: at head, else where it was reviewed. */
  const attrPath = (id: string): string | undefined =>
    nowPath.get(id) ?? byId.get(id)?.find((m) => m.path)?.path;

  const lm = (from: string, to: string, path: string | undefined): Promise<git.BlobLineMap> =>
    getBlobLineMap(session, from, to, path);
  /** `lm` when the session already holds the map: the hot loops below read this first. */
  const lmNow = (from: string, to: string, path: string | undefined): git.BlobLineMap | undefined =>
    peekBlobLineMap(session, from, to, path);

  /**
   * One file's line maps, keyed by blob pair: `now` and `get` as in
   * `memoAsync`, with the session's cache read before git is asked.
   */
  const lineMaps = (
    path: string | undefined,
  ): {
    now: (from: string, to: string) => git.BlobLineMap | undefined;
    get: (from: string, to: string) => Promise<git.BlobLineMap>;
  } => {
    const cache = new Map<string, Map<string, git.BlobLineMap>>();
    const insert = (from: string, to: string, map: git.BlobLineMap): git.BlobLineMap => {
      let byFrom = cache.get(from);
      if (!byFrom) {
        byFrom = new Map();
        cache.set(from, byFrom);
      }
      byFrom.set(to, map);
      if (map.unread) allMapped = false;
      return map;
    };
    const now = (from: string, to: string): git.BlobLineMap | undefined => {
      const hit = cache.get(from)?.get(to);
      if (hit) return hit;
      const held = lmNow(from, to, path);
      return held ? insert(from, to, held) : undefined;
    };
    const get = async (from: string, to: string): Promise<git.BlobLineMap> =>
      now(from, to) ?? insert(from, to, await lm(from, to, path));
    return { now, get };
  };

  let allMapped = true;
  const lineCache = changedSinceReviewCachesOf(review.sessionScopeOf(session)).blobLinesCache;
  const failed = new Set<string>();
  /** A blob's lines, or null when git cannot read it. */
  const linesOf = async (blob: string): Promise<string[] | null> => {
    const hit = lineCache.peek(session, blob);
    if (hit) return hit.value;
    if (failed.has(blob)) return null;
    const content = await git.blobContentOrNull(blob, dir);
    if (content === null) {
      complete = false;
      failed.add(blob);
      return null;
    }
    const lines = git.blobLineArray(content);
    lineCache.put(session, blob, { kind: "ok", value: lines });
    return lines;
  };
  /**
   * The other lines of the run of identical lines around line `n` (§5.5): a
   * diff may pick any of them. Null when git cannot read the blob.
   */
  const twinsOf = async (blob: string, n: number): Promise<number[] | null> => {
    const lines = lineCache.peek(session, blob)?.value ?? (await linesOf(blob));
    return lines === null ? null : twinsIn(lines, n);
  };

  /** A blob's line numbers by text; built once per blob, since many reviews ask of one head. */
  const placesOf = memoAsync(async (blob: string): Promise<ReadonlyMap<string, number[]>> => {
    const places = new Map<string, number[]>();
    ((await linesOf(blob)) ?? []).forEach((text, i) => {
      const at = places.get(text);
      if (at) at.push(i + 1);
      else places.set(text, [i + 1]);
    });
    return places;
  });

  const addedIn = new Map<DiffFileInput, ReadonlySet<number>>();
  /**
   * The head lines the since view of `m`'s review shows as added, read off the
   * diff it displays: that is aligned for reading, so git's own line map can
   * pick other copies of a line, which nobody could then mark. Null when git
   * could not answer.
   */
  const addedInView = async (m: Mark): Promise<ReadonlySet<number> | null> => {
    const { known, right } = await relatingSinceFiles(m);
    if (!known) return null;
    // A file the view does not list has not changed since the review.
    if (!right) return new Set();
    let added = addedIn.get(right.file);
    if (!added) {
      added = changedLinesOf(right.file).add;
      addedIn.set(right.file, added);
    }
    return added;
  };

  /** The changed lines All changes shows of the head file at `path`: null when it does not list the file. */
  const changedInPr = memoAsync(async (path: string): Promise<ChangedRows | null> => {
    const load = await scopeDiffLoad(session, await scopeRevs(session, "head"), "shown");
    if (!load.cached) complete = false;
    const file = load.files.find((f) => f.path === path && f.status !== "removed");
    return file ? changedRowsOf(file.hunks) : null;
  });

  /**
   * The lines the since view shows as added and All changes does not: what to
   * look at when a reviewed removal may have come back and nothing says where.
   */
  const unseenIn = memoAsync(async (file: DiffFileInput): Promise<number[]> => {
    const inPr = file.path ? (await changedInPr.get(file.path))?.added : null;
    const lines = file.blob ? await linesOf(file.blob) : null;
    return [...changedLinesOf(file).add].filter(
      (n) => !inPr?.has(n) && !isStructural(lines?.[n - 1] ?? ""),
    );
  });

  /**
   * For a head line the reviewed version held: the lines head takes from
   * before the review that stood on its other side when reviewed. Putting two
   * statements back in their old order shows as either one moving, and it can
   * be the one whose move nobody was asked about.
   */
  const swappedAround = async (
    maps: ReturnType<typeof lineMaps>,
    m: Mark,
    H: string,
    inView: ReadonlySet<number> | null,
  ): Promise<(n: number) => number[]> => {
    const fromOld = maps.now(m.oldBlob, H) ?? (await maps.get(m.oldBlob, H));
    const toReviewed = maps.now(H, m.newBlob) ?? (await maps.get(H, m.newBlob));
    const lines = (await linesOf(H)) ?? [];
    const reviewed = placesOf.now(m.newBlob) ?? (await placesOf.get(m.newBlob));
    const isOld = (n: number): boolean =>
      fromOld.status === "same" ||
      (fromOld.status === "mapped" &&
        !fromOld.hunks.some((h) => n >= h.toStart && n < h.toStart + h.toCount));
    const moved = (
      inView ? [...inView] : lines.map((_, i) => i + 1).filter((x) => !lineIn(toReviewed, x))
    ).flatMap((at) => {
      const places = isOld(at) ? reviewed.get(lines[at - 1] ?? "") : undefined;
      return places ? [{ at, first: places[0]!, last: places.at(-1)! }] : [];
    });
    const ascending = (xs: number[]): number[] => xs.toSorted((x, y) => x - y);
    const ats = ascending(moved.map(({ at }) => at));
    const firsts = ascending(moved.map(({ first }) => first));
    const lasts = ascending(moved.map(({ last }) => last));
    // Keyed by all the answer depends on, so that the lines of a block that
    // moved whole share one list instead of each holding a copy.
    const crossed = new Map<string, number[]>();
    return (n) => {
      const held = lineIn(toReviewed, n);
      const was = held === null ? (reviewed.get(lines[n - 1] ?? "") ?? []) : [held];
      if (moved.length === 0 || was.length === 0) return [];
      // Places ascend, so their ends tell whether any pair is crossed.
      const [first, last] = [was[0]!, was.at(-1)!];
      const key = `${countBelow(ats, n)} ${countBelow(lasts, first + 1)} ${countBelow(firsts, last)}`;
      let across = crossed.get(key);
      if (!across) {
        across = moved
          .filter((x) => (x.at < n ? x.last > first : x.first < last))
          .map(({ at }) => at);
        crossed.set(key, across);
      }
      return across;
    };
  };

  /**
   * Per head line in `back`, the head lines on which its return has to be
   * looked at: none when it did not come back, `m`'s reviewed version having
   * held it already. A line map may pair a line with any of several identical
   * ones, so unless the since view shows this very line as added, a line with
   * copies asks for every copy that view does: which one came back is unknown.
   * The view's left side is the reviewed version with the base's later changes
   * on it, so a copy the base added or moved is not asked for. Brackets alone
   * are too common for that: only the run around them counts. `sure` when it is
   * the line itself that came back, not one of several lines to look at.
   */
  const cameBack = async (
    maps: ReturnType<typeof lineMaps>,
    m: Mark,
    H: string,
    back: readonly number[],
  ): Promise<{ now: number[]; sure: boolean }[]> => {
    if (back.length === 0 || m.newBlob === ABSENT_BLOB) {
      return back.map((n) => ({ now: [n], sure: true }));
    }
    const toReviewed = maps.now(H, m.newBlob) ?? (await maps.get(H, m.newBlob));
    const isNew = (n: number): boolean => lineIn(toReviewed, n) === null;
    const lines = (await linesOf(H)) ?? [];
    const places = placesOf.now(H) ?? (await placesOf.get(H));
    const inView = await addedInView(m);
    const { right } = await relatingSinceFiles(m);
    const exact = inView !== null && right?.file.oldBlob === m.newBlob;
    const isShown = (n: number): boolean => (inView ? inView.has(n) : isNew(n));
    const shownCopies = new Map<string, number[]>();
    const swapped = await swappedAround(maps, m, H, inView);
    const unseen = inView && right ? await unseenIn.get(right.file) : [];
    /** The lines to look at for `n`, when it is not itself one the since view shows as added. */
    const lookFor = (n: number): number[] => {
      const text = lines[n - 1] ?? "";
      let copies: number[] | undefined;
      if (isStructural(text)) copies = [n, ...twinsIn(lines, n)].filter(isShown);
      else {
        copies = shownCopies.get(text);
        if (!copies) {
          const all = places.get(text) ?? [];
          copies = all.length > 1 ? all.filter(isShown) : [];
          shownCopies.set(text, copies);
        }
      }
      if (copies.length > 0) return copies;
      // The line stayed and others moved around it: the reviewed order is undone.
      const around = swapped(n);
      if (around.length > 0) return around;
      // Nothing shown: with the reviewed version itself on the view's left, the
      // line was there. With the base's changes on it too, that is not known.
      if (isNew(n) && !exact) return [n];
      return isStructural(text) ? [] : unseen;
    };
    return back.map((n) =>
      isNew(n) && isShown(n) ? { now: [n], sure: true } : { now: lookFor(n), sure: false },
    );
  };

  // Pass 1 (§5.4 step 1): per incarnation, the reviewed lines head took
  // away, and the reviewed deletions head lacks that the base may have
  // rewritten.
  const found: {
    id: string;
    related: Mark[];
    H: string;
    path: string | undefined;
    maps: ReturnType<typeof lineMaps>;
    items: Item[];
    rewrites: Rewrite[];
  }[] = [];
  for (const id of ids) {
    const related = byId.get(id) ?? [];
    const H = blobAtHead(id);
    const path = attrPath(id);
    const maps = lineMaps(path);
    const items: Item[] = [];
    const rewrites: Rewrite[] = [];
    for (const m of related) {
      const rank = rankIn(m);
      if (rank === undefined || !isCandidate(m)) continue;
      // Gone: a reviewed added or changed line head no longer has.
      if (m.newRange && m.newBlob !== ABSENT_BLOB && m.newBlob !== H) {
        let lost: [number, number][] = [];
        const at = H === ABSENT_BLOB && isLost(m) ? (readAtHead.get(m.path!) ?? H) : H;
        if (at === ABSENT_BLOB) lost = [[m.newRange[0], m.newRange[1]]];
        else {
          const map = maps.now(m.newBlob, at) ?? (await maps.get(m.newBlob, at));
          if (map.status === "mapped") lost = unmappedIntervals(map.hunks, m.newRange);
        }
        // All changes shows the deletion of what the base has by now.
        const nowBase = inBaseOf.get(savedOf.get(m)!) ?? ABSENT_BLOB;
        if (lost.length > 0 && nowBase !== ABSENT_BLOB) {
          const map = maps.now(m.newBlob, nowBase) ?? (await maps.get(m.newBlob, nowBase));
          if (map.status === "same") lost = [];
          else if (map.status === "mapped") {
            lost = lost.flatMap((range) => unmappedIntervals(map.hunks, range));
          }
        }
        for (const [start, end] of lost) {
          for (let line = start; line <= end; line++) {
            items.push({ kind: "gone", mark: m, rank, line, now: NOWHERE, sure: false });
          }
        }
      }
      // Undone: a reviewed deletion head brings back.
      if (m.oldRange && m.oldBlob !== ABSENT_BLOB) {
        let lost: [number, number][] = [];
        if (H === m.newBlob) {
          // Head is the reviewed post-image, so every reviewed deletion
          // stands; a line map from the old side might realign a run of
          // identical lines and read one of them back.
          lost = [[m.oldRange[0], m.oldRange[1]]];
        } else {
          const map = maps.now(m.oldBlob, H) ?? (await maps.get(m.oldBlob, H));
          if (map.status !== "absent") {
            const back: [number, number][] = [];
            walkRange(map.hunks, m.oldRange, (line, mapped) => back.push([line, mapped]));
            const asked = await cameBack(
              maps,
              m,
              H,
              back.map(([, mapped]) => mapped),
            );
            for (const [i, [line]] of back.entries()) {
              const { now, sure } = asked[i]!;
              if (now.length > 0) items.push({ kind: "undone", mark: m, rank, line, now, sure });
            }
            lost = unmappedIntervals(map.hunks, m.oldRange);
          }
        }
        if (lost.length > 0 && H !== ABSENT_BLOB && inBase(id) !== null) {
          rewrites.push({ mark: m, rank, lines: lost, reviewedBase: null, reviewedPath: null });
        }
      }
    }
    found.push({ id, related, H, path, maps, items, rewrites });
  }

  // Pass 2 (§5.4 step 2): which base blobs the rewrite check reads, read in
  // one batch per revision.
  const wanted = new Map<string, Set<string>>();
  const want = (rev: string, path: string): void => {
    const paths = wanted.get(rev);
    if (paths) paths.add(path);
    else wanted.set(rev, new Set([path]));
  };
  const mergeBases = memoAsync((rev: string) => mergeBaseFor(session, rev));
  for (const f of found) {
    const basePath = inBase(f.id);
    if (basePath === null) continue;
    for (const w of f.rewrites) {
      const saved = savedOf.get(w.mark);
      if (saved) {
        w.reviewedBlob = saved.base ?? saved.before.blob;
        w.isBaseUnknown = saved.base === null;
        want(base, basePath);
        continue;
      }
      const rev = w.mark.markedAt;
      const b = mergeBases.now(rev) ?? (await mergeBases.get(rev));
      if (b === null) {
        complete = false;
        continue;
      }
      // A shortcut, not a rule: with the base unmoved since the review, the
      // base's blob is the one reviewed against, which the check skips anyway.
      if (b === base) continue;
      w.reviewedBase = b;
      w.reviewedPath = inc.pathAt(b, f.id) ?? basePath;
      want(b, w.reviewedPath);
      want(base, basePath);
    }
  }
  const blobsAtRev = new Map<string, ReadonlyMap<string, string>>();
  for (const [rev, paths] of wanted) {
    const read = await blobsFor(session, rev, paths);
    if (!read) return null;
    blobsAtRev.set(rev, read);
  }

  /** The file's blob in the PR's base; null when the base has none, or git did not say. */
  const blobInBase = async (id: string): Promise<string | null> => {
    const path = inBase(id);
    if (path === null) return null;
    const read =
      blobsAtRev.get(base)?.get(path) ?? (await blobsFor(session, base, [path]))?.get(path);
    if (read === undefined) complete = false;
    return read === undefined || read === ABSENT_BLOB ? null : read;
  };

  const entries: ChangedSinceReviewEntry[] = [];
  const outstanding = new Map<string, number>();
  const runsById = new Map<string, FileRuns>();
  const settled: SettledLine[] = [];
  const settle = ({ kind, mark, line }: Item): void => {
    settled.push({ id: savedOf.get(mark)?.id ?? mark.id, kind, line });
  };
  for (const { id, related: records, H, maps, items, rewrites } of found) {
    const related = records.filter((m) => !savedOf.has(m));
    const mapVia = async (from: string, to: string, line: number): Promise<number | null> =>
      lineIn(maps.now(from, to) ?? (await maps.get(from, to)), line);

    // A reviewed deletion head lacks is still undone when the base rewrote
    // the deleted line and head carries the base's version whole: the merge
    // or rebase that took the base brought the code back under a new text.
    const basePath = inBase(id);
    for (const w of rewrites) {
      if (basePath === null) continue;
      const ob =
        w.reviewedBlob ??
        blobsAtRev.get(w.reviewedBase ?? "")?.get(w.reviewedPath ?? basePath) ??
        ABSENT_BLOB;
      const bp = blobsAtRev.get(base)?.get(basePath) ?? ABSENT_BLOB;
      if (ob === ABSENT_BLOB || bp === ABSENT_BLOB || ob === bp) continue;
      const toOb = await maps.get(w.mark.oldBlob, ob);
      const toBp = await maps.get(w.mark.oldBlob, bp);
      const toHead = await maps.get(bp, H);
      const rewrite = await maps.get(ob, bp);
      if (toOb.status === "absent" || toBp.status === "absent" || toHead.status === "absent") {
        continue;
      }
      if (rewrite.status !== "mapped") continue;
      const newIn = memoAsync(async (h: LineMapHunk): Promise<number[]> => {
        // Undone only when head carries the base's rewrite whole.
        const whole = mapRange(toHead.hunks, [h.toStart, h.toStart + h.toCount - 1]);
        if (whole.length !== h.toCount) return [];
        return [...new Set((await cameBack(maps, w.mark, H, whole)).flatMap(({ now }) => now))];
      });
      // What the first commits did is unknown then too, and may be what the base did since: all that
      // head has of the base and the reviewed version had not is asked for. All changes hides it.
      const brought = memoAsync(async (blob: string): Promise<number[]> => {
        const has = mapRange(toHead.hunks, [1, (await linesOf(blob))?.length ?? 0]);
        // Many lines can share a list: each list once.
        const lists = new Set((await cameBack(maps, w.mark, H, has)).map(({ now }) => now));
        return [...new Set([...lists].flat())];
      });
      for (const lost of w.lines) {
        for (const gone of unmappedIntervals(toBp.hunks, lost)) {
          if (w.isBaseUnknown) {
            const now = await brought.get(bp);
            if (now.length === 0) continue;
            for (const line of rangeOf(gone[0], gone[1] - gone[0] + 1)) {
              items.push({ kind: "undone", mark: w.mark, rank: w.rank, line, now, sure: false });
            }
            continue;
          }
          const rewritten: [number, LineMapHunk][] = [];
          walkRange(toOb.hunks, gone, (line, atReviewedBase) => {
            const h = rewrite.hunks.find(
              (x) =>
                x.fromCount > 0 &&
                atReviewedBase >= x.fromStart &&
                atReviewedBase < x.fromStart + x.fromCount,
            );
            if (h && h.toCount > 0) rewritten.push([line, h]);
          });
          for (const [line, h] of rewritten) {
            const now = newIn.now(h) ?? (await newIn.get(h));
            if (now.length > 0) {
              items.push({ kind: "undone", mark: w.mark, rank: w.rank, line, now, sure: false });
            }
          }
        }
      }
    }

    // An item clears once the change that took the line away is reviewed:
    // a gone line when some record of the file reviews its removal, an
    // undone deletion when some record reviews the line back — in any view,
    // in any order (§5.5). A record of another version than the reviewed one
    // counts only when its view started from it (`canTell`). Equal lines
    // beside each other can answer for one another (`twinReviewed`).
    const reviewsOf = new Map<string, { range: [number, number]; at: string }[]>();
    for (const { newBlob, newRange, markedAt } of related) {
      if (!newRange || !rankOf.has(markedAt)) continue;
      const reviews = reviewsOf.get(newBlob);
      const reviewed = { range: newRange, at: markedAt };
      if (reviews) reviews.push(reviewed);
      else reviewsOf.set(newBlob, [reviewed]);
    }
    /**
     * The commits line `x` of `blob` was reviewed at. Not those where only another line of it was:
     * two branches can hold the same version, and what became of `x` on one says nothing of the other.
     */
    const reviewedAt = (blob: string, x: number): ReadonlySet<string> =>
      new Set(
        (reviewsOf.get(blob) ?? []).flatMap(({ range, at }) => (within(range, x) ? [at] : [])),
      );
    /**
     * Whether `r`'s removals can be of a line of `blob` reviewed at `commits`: its view starts from
     * a commit that has one of those in its history. One that starts before them, as All changes
     * does, or on a branch beside them, shows lines the reviewed version never had, and a line map
     * may still pair one of those with an equal line of it. The PR's list of commits does not say
     * which of two branches a commit is on.
     */
    const canTell = (r: Mark, blob: string, commits: ReadonlySet<string>): boolean => {
      // Reviewed on none of now, it is a saved line: older than every commit. What a review on those
      // that are gone says of it was settled when they went.
      const isSaved = commits.size === 0;
      if (isSaved && !rankOf.has(r.markedAt)) return false;
      if (r.oldBlob === blob) return true;
      const start = startOf(r);
      if (start === null) return false;
      if (isSaved) return rankOf.has(start);
      for (const commit of commits) if (isAncestor(commit, start)) return true;
      return false;
    };
    const relatedOld = related
      .filter(
        (r): r is Mark & { oldRange: [number, number] } =>
          r.oldRange !== null && r.oldBlob !== ABSENT_BLOB,
      )
      .toSorted(ordinaryFirst);
    const removalReviewedCache = new Map<string, Map<number, Removal | null>>();
    const removalReviewed = async (blob: string, x: number): Promise<Removal | null> => {
      let byBlob = removalReviewedCache.get(blob);
      if (!byBlob) {
        byBlob = new Map();
        removalReviewedCache.set(blob, byBlob);
      }
      const known = byBlob.get(x);
      if (known !== undefined) return known;
      // Line maps are read record by record and the search stops at the first
      // hit: a file with many reviews of one line needs only the first map.
      let hit: Removal | null = null;
      const commits = reviewedAt(blob, x);
      for (const r of relatedOld) {
        if (!canTell(r, blob, commits)) continue;
        if (r.exact) {
          if (r.oldBlob !== blob || !within(r.oldRange, x)) continue;
          hit = { mark: r, line: x };
          break;
        }
        const map = maps.now(blob, r.oldBlob) ?? (await maps.get(blob, r.oldBlob));
        const line = lineIn(map, x);
        if (line !== null && within(r.oldRange, line)) {
          hit = { mark: r, line };
          break;
        }
      }
      byBlob.set(x, hit);
      return hit;
    };

    /** The path-mode removal marks that relate to a mark's since file. */
    const pathRemovals = memoAsync(
      async (mark: Mark): Promise<(Mark & { oldRange: [number, number] })[]> => {
        // Most PRs have none: then there is no since file to look up.
        if (pathModeRemovalMarks.length === 0) return [];
        const { left } = await relatingSinceFiles(mark);
        if (!left) return [];
        return pathModeRemovalMarks
          .filter(
            (m): m is Mark & { oldRange: [number, number] } =>
              recordRelates(inc, m, left.target) &&
              m.oldRange !== null &&
              m.oldBlob !== ABSENT_BLOB,
          )
          .toSorted(ordinaryFirst);
      },
    );

    const pathRemovalReviewedCache = new Map<Mark, Map<number, Removal | null>>();
    const pathRemovalReviewed = async (it: Item, x: number): Promise<Removal | null> => {
      let byMark = pathRemovalReviewedCache.get(it.mark);
      if (!byMark) {
        byMark = new Map();
        pathRemovalReviewedCache.set(it.mark, byMark);
      }
      const known = byMark.get(x);
      if (known !== undefined) return known;

      const removals = pathRemovals.now(it.mark) ?? (await pathRemovals.get(it.mark));
      let hit: Removal | null = null;
      const blob = it.mark.newBlob;
      const commits = reviewedAt(blob, x);
      for (const m of removals) {
        if (!canTell(m, blob, commits)) continue;
        if (m.exact) {
          if (m.oldBlob !== blob || !within(m.oldRange, x)) continue;
          hit = { mark: m, line: x };
          break;
        }
        const toOld = maps.now(blob, m.oldBlob) ?? (await maps.get(blob, m.oldBlob));
        const lineInOld = lineIn(toOld, x);
        if (lineInOld !== null && within(m.oldRange, lineInOld)) {
          hit = { mark: m, line: lineInOld };
          break;
        }
        const revMap = maps.now(m.oldBlob, blob) ?? (await maps.get(m.oldBlob, blob));
        if (revMap.status === "same") {
          if (within(m.oldRange, x)) {
            hit = { mark: m, line: x };
            break;
          }
        } else if (revMap.status === "mapped") {
          let covering: number | null = null;
          walkRange(revMap.hunks, m.oldRange, (oldLine, mappedToBlob) => {
            if (mappedToBlob === x) covering = oldLine;
          });
          if (covering !== null) {
            hit = { mark: m, line: covering };
            break;
          }
        }
      }
      byMark.set(x, hit);
      return hit;
    };

    // Each memo's answer is read before its function is awaited (`memoAsync`).
    const goneReviewed = async (it: Item, line: number): Promise<Removal | null> => {
      const known = removalReviewedCache.get(it.mark.newBlob)?.get(line);
      const own = known !== undefined ? known : await removalReviewed(it.mark.newBlob, line);
      if (own && !own.mark.exact) return own;
      const held = pathRemovalReviewedCache.get(it.mark)?.get(line);
      return (held !== undefined ? held : await pathRemovalReviewed(it, line)) ?? own;
    };

    const relatedNew = related.filter(
      (r): r is Mark & { newRange: [number, number] } =>
        r.newRange !== null && r.newBlob !== ABSENT_BLOB,
    );

    const coveredAt = new Map<number, boolean>();
    const covered = async (n: number): Promise<boolean> => {
      const known = coveredAt.get(n);
      if (known !== undefined) return known;
      let hit = false;
      for (const r of relatedNew) {
        const map = maps.now(H, r.newBlob) ?? (await maps.get(H, r.newBlob));
        if (within(r.newRange, lineIn(map, n))) {
          hit = true;
          break;
        }
      }
      coveredAt.set(n, hit);
      return hit;
    };
    /**
     * Whether `lines` are all reviewed. A diff may pick any line of a run of
     * identical ones, so a reviewed neighbour stands in for one that is not,
     * but each for one only: a run needs as many reviewed as are asked for.
     */
    const everyCovered = async (lines: readonly number[]): Promise<boolean> => {
      const asked = new Set(lines);
      const spent = new Set<number>();
      for (const n of asked) {
        if (coveredAt.get(n) ?? (await covered(n))) continue;
        let standIn: number | undefined;
        for (const x of (await twinsOf(H, n)) ?? []) {
          if (asked.has(x) || spent.has(x) || !(coveredAt.get(x) ?? (await covered(x)))) continue;
          standIn = x;
          break;
        }
        if (standIn === undefined) return false;
        spent.add(standIn);
      }
      return true;
    };
    /**
     * The hunk of `blob → H` that lost `line`, whose `to` range took its place
     * (empty for a plain deletion; changed-since-noise spec §2). Null when
     * head has no such file, or still has the line.
     */
    const lostHunk = async (blob: string, line: number): Promise<LineMapHunk | null> => {
      if (H === ABSENT_BLOB) return null;
      const map = maps.now(blob, H) ?? (await maps.get(blob, H));
      if (map.status !== "mapped") return null;
      return (
        map.hunks.find(
          (h) => h.fromCount > 0 && line >= h.fromStart && line < h.fromStart + h.fromCount,
        ) ?? null
      );
    };
    const isStructuralItem = async (it: Item): Promise<boolean> =>
      isStructural((await linesOf(it.mark.newBlob))?.[it.line - 1] ?? "");
    const headFile = nowPath.get(id) ?? null;
    const newLines = memoAsync(async (hunk: LineMapHunk): Promise<number[]> =>
      headFile === null ? [] : newLinesIn(hunk, await changedInPr.get(headFile)),
    );
    /**
     * The lines `hunk` put in place of what it took, as All changes has them to review. It shows
     * none of them when head has the base's own lines there: then they are all of them.
     */
    const newLinesOf = memoAsync(async (hunk: LineMapHunk): Promise<number[]> => {
      const lines = await newLines.get(hunk);
      return lines.length > 0 ? lines : rangeOf(hunk.toStart, hunk.toCount);
    });
    const coveredHunks = new Map<LineMapHunk, boolean>();
    /** Whether every line `hunk` put in place of what it took is reviewed. */
    const replacementCovered = async (hunk: LineMapHunk): Promise<boolean> => {
      let known = coveredHunks.get(hunk);
      if (known === undefined) {
        known = hunk.toCount > 0 && (await everyCovered(await newLinesOf.get(hunk)));
        coveredHunks.set(hunk, known);
      }
      return known;
    };
    const droppedByHunk = new Map<LineMapHunk, ReadonlySet<number>>();
    /** Whether `hunk`, which lost `line` of `blob`, has nothing in its place (`droppedLines`). */
    const droppedIn = async (blob: string, line: number, hunk: LineMapHunk): Promise<boolean> => {
      let dropped = droppedByHunk.get(hunk);
      if (!dropped) {
        const from = await linesOf(blob);
        const to = await linesOf(H);
        if (from === null || to === null) return true;
        dropped = droppedLines(
          from.slice(hunk.fromStart - 1, hunk.fromStart - 1 + hunk.fromCount),
          (await newLinesOf.get(hunk)).map((n) => to[n - 1] ?? ""),
        );
        droppedByHunk.set(hunk, dropped);
      }
      return dropped.has(line - hunk.fromStart);
    };

    /** `everyCovered` for the lines an item asks for; the items of one moved block share a list. */
    const askedCovered = memoAsync(everyCovered);

    /** The lines of a blob that stand in for an equal one, and the line each answers for. */
    const standIns = new Map<string, Map<number, number>>();
    /**
     * Whether an equal line beside `it` answers for it: a diff may pick any line of a run of equal
     * ones. It does when it was reviewed as removed in a view that still showed `it` and head has
     * it, or so git's line map says; and for one line only.
     */
    const twinReviewed = async (it: Item, twins: readonly number[]): Promise<Removal | null> => {
      const blob = it.mark.newBlob;
      if (H === ABSENT_BLOB || twins.length === 0) return null;
      const own = related.filter((r) => r.oldBlob === blob && r.oldRange && !r.exact);
      if (own.length === 0) return null;
      let taken = standIns.get(blob);
      if (!taken) standIns.set(blob, (taken = new Map()));
      for (const x of twins) {
        if ((taken.get(x) ?? it.line) !== it.line || (await lostHunk(blob, x))) continue;
        for (const r of own) {
          if (!within(r.oldRange, x) || (await mapVia(blob, r.newBlob, it.line)) === null) continue;
          taken.set(x, it.line);
          return { mark: r, line: x };
        }
      }
      return null;
    };

    // An item whose blob git cannot read raises nothing (§5.1). Items that
    // clear are kept aside: a line one of whose duplicates cleared is not
    // listed (changed-since-noise spec §2).
    const standing: Item[] = [];
    const cleared: Item[] = [];
    // Cleared by an exact mark, which names every copy of its line: no line map may carry it on.
    const alone = new Set<Item>();
    const clearedBy = new Map<Item, Removal>();
    // Two diffs of one removed block can disagree on which blank line or
    // bracket at its edge went with it, so a structural gone line follows its
    // hunk: it clears once every other line there has.
    const loose: { it: Item; hunk: LineMapHunk }[] = [];
    const clearedHunks = new Set<LineMapHunk>();
    const standingHunks = new Set<LineMapHunk>();
    for (const it of items) {
      if (it.kind === "undone") {
        if ((await linesOf(H)) === null) continue;
        if (askedCovered.now(it.now) ?? (await askedCovered.get(it.now))) cleared.push(it);
        else standing.push(it);
        continue;
      }
      const hitLines = lineCache.peek(session, it.mark.newBlob)?.value;
      const twins = hitLines ? twinsIn(hitLines, it.line) : await twinsOf(it.mark.newBlob, it.line);
      if (twins === null) continue;
      // A rewrite is one change: reviewing what replaced the line clears it.
      // A deletion git put in the same hunk is not part of the rewrite.
      const hunk = await lostHunk(it.mark.newBlob, it.line);
      const replaced =
        hunk !== null &&
        (await replacementCovered(hunk)) &&
        !(await droppedIn(it.mark.newBlob, it.line, hunk));
      const removal = replaced
        ? null
        : ((await goneReviewed(it, it.line)) ?? (await twinReviewed(it, twins)));
      if (removal) clearedBy.set(it, removal);
      if (removal?.mark.exact) alone.add(it);
      const reviewed = replaced || removal !== null;
      if (hunk && (await isStructuralItem(it))) {
        if (reviewed) cleared.push(it);
        else loose.push({ it, hunk });
        continue;
      }
      (reviewed ? cleared : standing).push(it);
      if (hunk) (reviewed ? clearedHunks : standingHunks).add(hunk);
    }
    for (const { it, hunk } of loose) {
      if (clearedHunks.has(hunk) && !standingHunks.has(hunk)) cleared.push(it);
      else standing.push(it);
    }

    // A line two reviews covered stands out once, under the newer review
    // (§5.6) — and not at all when one of its duplicates cleared.
    const kept: Item[] = [];
    const keptLines = {
      gone: new Map<string, Map<number, Item>>(),
      undone: new Map<string, Map<number, Item>>(),
    };
    const clearedLines = {
      gone: new Map<string, Map<number, Item>>(),
      undone: new Map<string, Map<number, Item>>(),
    };
    /** The line of `seen` that `line` of `blob` is a copy of, or null. */
    const copyIn = async (
      seen: Map<string, Map<number, Item>>,
      blob: string,
      line: number,
    ): Promise<Item | null> => {
      for (const [seenBlob, lines] of seen) {
        const n = seenBlob === blob ? line : await mapVia(blob, seenBlob, line);
        const at = n === null ? undefined : lines.get(n);
        if (at) return at;
      }
      return null;
    };
    const copies = new Map<Item, Item[]>();
    for (const it of cleared) {
      if (!alone.has(it)) note(clearedLines[it.kind], it);
      settle(it);
    }
    for (const it of standing.toSorted((x, y) => y.rank - x.rank)) {
      const blob = blobOf(it);
      if (await copyIn(clearedLines[it.kind], blob, it.line)) {
        settle(it);
        continue;
      }
      const copied = await copyIn(keptLines[it.kind], blob, it.line);
      if (copied) {
        const others = copies.get(copied);
        if (others) others.push(it);
        else copies.set(copied, [it]);
        continue;
      }
      kept.push(it);
      note(keptLines[it.kind], it);
    }
    const notCompared = uncomparedOf.get(id);
    const unreadItem = notCompared && unreadRun(id, notCompared);
    if (only === undefined && kept.length === 0 && !unreadItem?.item.left) continue;
    const baseBlob = await blobInBase(id);
    const runs = await removalRunsOf({
      H,
      changed: headFile === null ? null : await changedInPr.get(headFile),
      inBase: async (blob, line) => (baseBlob === null ? null : mapVia(blob, baseBlob, line)),
      lines: [...standing, ...cleared],
      standing: new Set(kept),
      identityOf: (mark) => recordIdentity(inc, mark) ?? id,
      textOf: linesOf,
      lineIn: mapVia,
      lostHunk,
      newLines: newLines.get,
      isDropped: droppedIn,
      isCovered: covered,
    });
    if (unreadItem) runs.unshift(unreadItem);
    if (only !== undefined) {
      if (runs.length > 0) {
        const lineCount = H === ABSENT_BLOB ? 0 : ((await linesOf(H))?.length ?? 0);
        runsById.set(id, { H, lineCount, runs, copies, clearedBy });
      }
      continue;
    }

    const headPath = headPathOf.get(id) ?? null;
    const byRev = new Map<string, Item[]>();
    for (const it of kept) {
      // No since view opens on one: its commit is not in the PR.
      if (savedOf.has(it.mark)) continue;
      const list = byRev.get(it.mark.markedAt);
      if (list) list.push(it);
      else byRev.set(it.mark.markedAt, [it]);
    }
    const groups: ChangedSinceReviewEntry["groups"] = [];
    for (const [rev, revItems] of [...byRev].toSorted(
      ([x], [y]) => (rankOf.get(y) ?? 0) - (rankOf.get(x) ?? 0),
    )) {
      {
        const since = `since:${rev}`;
        // The path it had when reviewed, under the identity it had then.
        const reviewedAs = recordIdentity(inc, revItems[0]!.mark) ?? id;
        const originalPath =
          inc.pathAt(rev, reviewedAs) ?? nowPath.get(id) ?? revItems[0]!.mark.path ?? id;
        const { left, right } = await relatingSinceFiles(revItems[0]!.mark);
        const gone = revItems.filter((it) => it.kind === "gone");
        const undone = revItems.filter((it) => it.kind === "undone");
        const goneRows = rowsOf(
          "LEFT",
          gone.map((it) => it.line),
        );
        const undoneRows = rowsOf(
          "RIGHT",
          // Copies of one line share their list: each list once.
          [...new Set(undone.map((it) => it.now))].flat(),
        );
        const viewLeft: number[] = [];
        if (left) {
          for (const it of gone) {
            const mapped = await mapVia(it.mark.newBlob, left.file.oldBlob!, it.line);
            if (mapped === null) continue;
            viewLeft.push(mapped);
          }
        }
        const goneView = rowsOf("LEFT", viewLeft);
        const undoneView = right ? undoneRows : [];
        const groupOf = (
          file: DiffFileInput | undefined,
          rows: typeof goneRows,
          viewRows: typeof goneRows,
        ): (typeof groups)[number] => ({
          since,
          path: originalPath,
          viewPath: file && viewRows.length > 0 ? pathOf(file) : null,
          rows,
          viewRows,
        });
        if (left && right && left.file !== right.file && gone.length > 0 && undone.length > 0) {
          // Removed lines are in one file of the view, restored ones in the other.
          groups.push(
            groupOf(left.file, goneRows, goneView),
            groupOf(right.file, undoneRows, undoneView),
          );
        } else {
          groups.push(
            groupOf(
              (goneView.length > 0 ? left : right)?.file,
              [...goneRows, ...undoneRows],
              [...goneView, ...undoneView],
            ),
          );
        }
      }
    }
    const pathNow = nowPath.get(id);
    const reviewedAs =
      groups[0]?.path ??
      (kept[0] && savedOf.get(kept[0].mark)?.reviewedPath) ??
      notCompared?.[0]?.path ??
      id;
    const unreadLeft = unreadItem?.item.left ?? 0;
    const left = kept.length + unreadLeft;
    const savedLeft = kept.filter((it) => savedOf.has(it.mark)).length + unreadLeft;
    entries.push({
      // One All changes does not list goes by one name, whichever of its reviews still stands.
      path: headPath === null ? (lastPathOf(id) ?? reviewedAs) : reviewedAs,
      headPath,
      ...(headPath === null && pathNow != null && H !== ABSENT_BLOB
        ? { atHead: { path: pathNow, blob: H } }
        : {}),
      status: H === ABSENT_BLOB ? "removed" : "changed",
      lines: left,
      ...(savedLeft > 0 ? { linesBeforeForcePush: savedLeft } : {}),
      groups,
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
      fileId: id,
      items: runs.flatMap(({ item }) => (item.left > 0 ? [item] : [])),
    });
    if (headPath !== null) outstanding.set(headPath, (outstanding.get(headPath) ?? 0) + left);
  }
  return {
    signal: {
      entries: entries.toSorted((x, y) =>
        (x.headPath ?? x.path).localeCompare(y.headPath ?? y.path),
      ),
      outstanding,
      renamed: new Set(),
    },
    complete,
    allMapped,
    runs: runsById,
    settled,
  };
};

/** The commits a PR had before they were rewritten, oldest first. */
export interface OldChain {
  base: string;
  commits: readonly { oid: string }[];
}

/** `session` as if the PR still had the commits of `chain`, with the records of now. */
export const sessionOn = (session: Session, { base, commits }: OldChain): Session => ({
  ...session,
  base,
  head: commits.at(-1)?.oid ?? base,
  pr: { ...session.pr, commits: [...commits] },
});

/** Reviewed lines there is nothing to ask of any more: by the number each has in its own version. */
export interface SettledLines {
  /** Those that went, and that was reviewed. */
  gone: ReadonlySet<number>;
  /**
   * Reviewed deletions that were undone, or may have been, and what is there was reviewed. It is
   * settled for that version of the file only: in another it can be the line itself that is back, and
   * the path alone says that a file is the same after a rewrite.
   */
  undone: ReadonlySet<number>;
}

/**
 * By the id of a record, saved ones included, its lines that were settled by the end of
 * `old` (`sessionOn`), by the rules the signal has for the commits of now. Null when git could not say.
 */
export const settledOn = async (
  old: Session,
): Promise<ReadonlyMap<string, SettledLines> | null> => {
  await ensureSignalScopes(old);
  let computed: Computed | null;
  try {
    computed = await compute(old, old.state.marks);
  } catch {
    computed = null;
  }
  if (!computed?.complete) return null;
  const lines = new Map<string, Record<keyof SettledLines, Set<number>>>();
  for (const { id, kind, line } of computed.settled) {
    let known = lines.get(id);
    if (!known) {
      lines.set(id, (known = { gone: new Set(), undone: new Set() }));
    }
    known[kind].add(line);
  }
  return lines;
};

/** The signal's entries for a view that hides whitespace or not: whether each place is on changes there. */
export const entriesInMode = async (
  session: Session,
  mode: WhitespaceMode,
): Promise<ChangedSinceReviewEntry[]> => {
  const { entries } = await changedSinceReview(session);
  const isOnChanges = ({ items }: ChangedSinceReviewEntry): boolean =>
    items.some(({ placements }) => placements.some(({ onChanged }) => onChanged));
  // A view that hides whitespace has the same changes or fewer.
  if (mode === "shown" || !entries.some(isOnChanges)) return entries;
  const { files } = await scopeDiffLoad(session, await scopeRevs(session, "head"), mode);
  return entries.map((entry) => {
    if (!isOnChanges(entry)) return entry;
    const file = files.find((f) => f.path === entry.headPath && f.status !== "removed");
    const added = file && changedLinesOf(file).add;
    return {
      ...entry,
      items: entry.items.map((item) => ({
        ...item,
        placements: item.placements.map((place) =>
          place.onChanged ? { ...place, onChanged: isAllIn(place.look, added) } : place,
        ),
      })),
    };
  });
};

/** How many of `entry`'s lines are read as part of a changed line, which the file counts already. */
export const linesOnChanges = ({ items }: ChangedSinceReviewEntry): number =>
  items.reduce(
    (sum, { left, placements }) =>
      sum + (placements.every(({ onChanged }) => onChanged) ? left : 0),
    0,
  );

/**
 * The items of the incarnations `ids`, those that were reviewed since included, over `marks` — a
 * write's draft records, not the session's stored ones — with each incarnation's blob at head.
 * Never cached, and builds no entries. What a write in All changes clears (changed-since-noise
 * spec §3). Null when git could not answer.
 */
export const removalsOf = async (
  session: Session,
  marks: readonly Mark[],
  ids: ReadonlySet<string>,
): Promise<Map<string, FileRuns> | null> => {
  if (ids.size === 0) return new Map();
  const computed = await compute(session, marks, ids);
  return computed?.runs ?? null;
};

/**
 * `removalsOf`, or null too when git could not read something it asks about: an item that is not
 * there, or not reviewed, is then really so.
 */
export const allRemovalsOf = async (
  session: Session,
  marks: readonly Mark[],
  ids: ReadonlySet<string>,
): Promise<Map<string, FileRuns> | null> => {
  if (ids.size === 0) return new Map();
  const computed = await compute(session, marks, ids);
  return computed?.complete && computed.allMapped ? computed.runs : null;
};

/** Where a removed item's lines are read: a run of a blob, and a commit and path that hold it. */
export interface RemovedTextSource {
  blob: string;
  start: number;
  count: number;
  at: { rev: string; path: string } | null;
}

/** The source of the removal `id` of the signal as it is now; null when no such removal stands. */
export const removedTextSource = async (
  session: Session,
  id: string,
  version: string,
): Promise<RemovedTextSource | null> => {
  const { entries } = await changedSinceReview(session);
  const fileId = entries.find(({ items }) => items.some((item) => item.id === id))?.fileId;
  if (fileId === undefined) return null;
  const file = (await removalsOf(session, session.state.marks, new Set([fileId])))?.get(fileId);
  const run = file?.runs.find(({ item }) => item.id === id && item.version === version);
  if (!run || (run.item.kind !== "removed" && run.item.kind !== "rewritten")) return null;
  const { blob, start } = run.source;
  // The blob is one some review of the file read, not always the review of the item's own lines.
  const commits = new Set(session.pr.commits.map((c) => c.oid));
  const inc = await sessionIncarnations(session);
  const read = session.state.marks.find((m) => {
    if (m.newBlob !== blob || !commits.has(m.markedAt)) return false;
    const own = recordIdentity(inc, m);
    return own !== null && identityAtHead(inc, session.head, own) === fileId;
  });
  return {
    blob,
    start,
    count: run.item.count,
    at: read?.path === undefined ? null : { rev: read.markedAt, path: read.path },
  };
};

const rowsOf = (side: Side, lines: number[]): { side: Side; start: number; end: number }[] =>
  mergeIntervals(lines.map((n): [number, number] => [n, n])).map(([start, end]) => ({
    side,
    start,
    end,
  }));
