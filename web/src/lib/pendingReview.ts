// Review writes' optimism while their requests are queued or out: kept
// beside the cached session, in click order, and composed on read
// (pending-optimism spec §2) — the stored session holds only what the
// server said, so no write of it has to know what is pending.

import { create } from "zustand";
import type {
  FileCoveragePayload,
  FileView,
  FileViewUpdate,
  MarkChange,
  MarksPayload,
  PrLocated,
  WhitespaceMode,
  ReviewSummary,
  UndoTop,
} from "@purr/api-types";
import { EMPTY_TREE_SHA } from "@purr/scope";

import { filesInScope } from "./files.ts";

import { scopeRevs, sessionHasCommit, type SessionWithRanges } from "./scope.ts";

/** A view's resolved diff: what an entry's effect is pinned to. */
export interface ScopeRevs {
  base: string | null;
  head: string;
}

export type PendingChange =
  /** A file or folder check: each path's new verdict, in the view it was made in. */
  | { kind: "check"; verdicts: ReadonlyMap<string, boolean> }
  /**
   * A line write: its marks and unmarks, composed over the stored marks
   * payload for `scope` while it is for `marks`' revisions; every file with
   * an unmarked line reads unchecked at head and in its commit. `verdicts` are of the files that
   * the same write checks whole.
   */
  | {
      kind: "lines";
      changes: readonly MarkChange[];
      verdicts?: ReadonlyMap<string, boolean>;
      marks: { base: string; head: string; mode: WhitespaceMode };
    }
  /** An undo intent (revision 12), composing to nothing. */
  | { kind: "undo" }
  /** An instant undo intent (revision 6), restoring previous rows. */
  | { kind: "restore"; rows: readonly FileViewUpdate[] };

export interface PendingReviewAck {
  readonly at: number;
  readonly epoch: number;
  readonly identities: Readonly<Record<string, string>>;
  readonly rows?:
    | ReadonlyMap<string, ReadonlyMap<string, FileViewUpdate>>
    | readonly FileViewUpdate[];
  readonly summary?: ReviewSummary;
  readonly marks?: { scope: string; coverage: MarksPayload["coverage"] };
  readonly undoTop?: UndoTop | null;
  readonly mode?: WhitespaceMode;
}

export interface PendingReview {
  readonly scope: string;
  /** The scope's diff as the gesture saw it. */
  readonly revs: ScopeRevs;
  /** All changes' diff as the gesture saw it (a line write's head-files effect). */
  readonly headRevs: ScopeRevs;
  readonly change: PendingChange;
  readonly ack?: PendingReviewAck;
  readonly seq?: number;
  readonly requestedPin?: string;
}

export const NO_PENDING: readonly PendingReview[] = [];

let nextSeq = 1;
export const nextPendingSeq = (): number => nextSeq++;
export const resetPendingSeq = (): void => {
  nextSeq = 1;
};

const usePendingStore = create<{ byPr: Readonly<Record<string, readonly PendingReview[]>> }>(
  () => ({ byPr: {} }),
);

export const subscribePending = (listener: () => void): (() => void) =>
  usePendingStore.subscribe(listener);

export const pendingFor = (ref: PrLocated): readonly PendingReview[] =>
  usePendingStore.getState().byPr[ref.locator] ?? NO_PENDING;

/** `ref`'s pending list, re-rendering only when that PR's list changes. */
export const usePendingReview = (ref: PrLocated | null): readonly PendingReview[] =>
  usePendingStore((state) => (ref === null ? NO_PENDING : (state.byPr[ref.locator] ?? NO_PENDING)));

const setFor = (ref: PrLocated, list: readonly PendingReview[]): void => {
  const key = ref.locator;
  usePendingStore.setState((state) => {
    const byPr = { ...state.byPr };
    if (list.length > 0) byPr[key] = list;
    else delete byPr[key];
    return { byPr };
  });
};

export const addPending = (ref: PrLocated, entry: PendingReview): void => {
  const withSeq: PendingReview =
    entry.seq !== undefined ? entry : { ...entry, seq: nextPendingSeq() };
  setFor(ref, [...pendingFor(ref), withSeq]);
};

export const removePending = (ref: PrLocated, entry: PendingReview): void => {
  const list = pendingFor(ref);
  if (list.includes(entry))
    setFor(
      ref,
      list.filter((each) => each !== entry),
    );
};

const isFileViewUpdateList = (val: unknown): val is readonly FileViewUpdate[] => Array.isArray(val);

export const normalizeRows = (
  rows?: ReadonlyMap<string, ReadonlyMap<string, FileViewUpdate>> | readonly FileViewUpdate[],
): ReadonlyMap<string, ReadonlyMap<string, FileViewUpdate>> | undefined => {
  if (!rows) return undefined;
  if (!isFileViewUpdateList(rows)) return rows;
  const map = new Map<string, Map<string, FileViewUpdate>>();
  for (const update of rows) {
    let byScope = map.get(update.scope);
    if (!byScope) {
      byScope = new Map();
      map.set(update.scope, byScope);
    }
    byScope.set(update.path, update);
  }
  return map;
};

export const acknowledge = (
  ref: PrLocated,
  entry: PendingReview,
  ack: NonNullable<PendingReview["ack"]>,
): PendingReview => {
  const normalizedAck: NonNullable<PendingReview["ack"]> = {
    ...ack,
    rows: normalizeRows(ack.rows),
  };
  const acknowledged: PendingReview = { ...entry, ack: normalizedAck };
  const list = pendingFor(ref);
  const nextList = list.map((item) =>
    item === entry || (item.seq !== undefined && item.seq === entry.seq) ? acknowledged : item,
  );
  setFor(ref, nextList);
  return acknowledged;
};

export const dropLayersUpTo = (ref: PrLocated, epoch: number, revision: number): void => {
  const list = pendingFor(ref);
  const remaining = list.filter((item) => {
    if (!item.ack) return true;
    if (item.ack.epoch !== epoch) return true;
    return item.ack.at > revision;
  });
  if (remaining.length !== list.length) {
    setFor(ref, remaining);
  }
};

export const dropAllLayers = (ref: PrLocated): void => {
  const list = pendingFor(ref);
  const remaining = list.filter((item) => !item.ack);
  if (remaining.length !== list.length) {
    setFor(ref, remaining);
  }
};

export const captureIdentities = (
  session: SessionWithRanges | undefined,
  scope?: string,
  marksPayload?: MarksPayload,
): Record<string, string> => {
  const identities: Record<string, string> = {};
  if (session?.identities?.head) {
    identities["head"] = session.identities.head;
  } else if (session) {
    identities["head"] = "head";
  }
  if (session?.commits) {
    for (const commit of session.commits) {
      identities[commit.oid] = session.identities?.commits?.[commit.oid] ?? commit.oid;
    }
  }
  if (session?.ranges) {
    for (const [rng, view] of Object.entries(session.ranges)) {
      if (view?.identity) identities[rng] = view.identity;
      else identities[rng] = rng;
    }
  }
  if (marksPayload?.identity) {
    const norm = marksScopeOf(scope ?? "head");
    identities[`marks:${norm}`] = marksPayload.identity;
    if (identities[norm] === undefined) {
      identities[norm] = marksPayload.identity;
    }
  }
  return identities;
};

/** Drops every PR's pending list — test isolation only. */
export const resetPendingReview = (): void => {
  resetPendingSeq();
  usePendingStore.setState({ byPr: {} });
};

const sameRevs = (a: ScopeRevs, b: ScopeRevs): boolean => a.base === b.base && a.head === b.head;

/** `files` with `edit` applied to copies of the entries it changes; the same array when none. */
const editFiles = (files: FileView[], edit: (file: FileView) => FileView | null): FileView[] => {
  let out: FileView[] | null = null;
  files.forEach((file, index) => {
    const next = edit(file);
    if (next === null) return;
    out ??= files.slice();
    out[index] = next;
  });
  return out ?? files;
};

const checkEdit =
  (verdicts: ReadonlyMap<string, boolean>, allChanges: boolean) =>
  (file: FileView): FileView | null => {
    const reviewed = verdicts.get(file.path);
    if (reviewed === undefined) return null;
    const total = file.coverage?.total ?? file.additions + file.deletions;
    if (!reviewed) {
      // What an uncheck does to the entry is the server's to report.
      return { ...file, reviewed: false, coverage: { ...file.coverage, covered: 0, total } };
    }
    // A check in All changes acknowledges what stood out, so the file reads
    // reviewed and loses its marker (changed-since-noise spec §3); in other
    // views nothing stands out.
    return allChanges
      ? { ...file, reviewed: true, coverage: { covered: total, total } }
      : {
          ...file,
          reviewed: (file.coverage?.outstanding ?? 0) === 0,
          coverage: { ...file.coverage, covered: total, total },
        };
  };

/** What a line write does to one file: the lines it adds to the covered ones, and whether it unmarks any. */
interface FileLineEdit {
  delta: number;
  hasUnmark: boolean;
}

const lineEditsMemo = new WeakMap<readonly MarkChange[], ReadonlyMap<string, FileLineEdit>>();

/** `changes` summed up by path, once: a write may have thousands, and every file of every view asks. */
const lineEditsByPath = (changes: readonly MarkChange[]): ReadonlyMap<string, FileLineEdit> => {
  const known = lineEditsMemo.get(changes);
  if (known) return known;
  const byPath = new Map<string, FileLineEdit>();
  for (const { path, start, end, on } of changes) {
    const edit = byPath.get(path) ?? { delta: 0, hasUnmark: false };
    const count = Math.max(1, end - start + 1);
    edit.delta += on ? count : -count;
    edit.hasUnmark ||= !on;
    byPath.set(path, edit);
  }
  lineEditsMemo.set(changes, byPath);
  return byPath;
};

const linesEdit =
  (changes: readonly MarkChange[]) =>
  (file: FileView): FileView | null => {
    const edit = lineEditsByPath(changes).get(file.path);
    if (!edit?.hasUnmark) return null;

    const total = file.coverage?.total ?? file.additions + file.deletions;
    const currentCovered = file.coverage?.covered ?? (file.reviewed ? total : 0);
    const covered = Math.max(0, Math.min(total, currentCovered + edit.delta));
    if (!file.reviewed && file.coverage?.covered === covered) {
      return null;
    }
    return {
      ...file,
      reviewed: false,
      coverage: file.coverage ? { ...file.coverage, covered } : { covered, total, outstanding: 0 },
    };
  };

const layerFileEdit =
  (scope: string, layer: PendingReview, rowsForScope?: ReadonlyMap<string, FileViewUpdate>) =>
  (file: FileView): FileView | null => {
    const row = rowsForScope?.get(file.path);
    if (row) {
      if (
        file.reviewed === row.reviewed &&
        file.coverage?.covered === row.coverage?.covered &&
        file.coverage?.total === row.coverage?.total &&
        file.coverage?.outstanding === row.coverage?.outstanding
      ) {
        return null;
      }
      return {
        ...file,
        reviewed: row.reviewed,
        coverage: row.coverage,
      };
    }
    if (layer.change.kind === "check" && layer.scope === scope) {
      return checkEdit(layer.change.verdicts, scope === "head")(file);
    }
    if (layer.change.kind === "lines") {
      const { changes, verdicts } = layer.change;
      return verdicts?.has(file.path) && layer.scope === scope
        ? checkEdit(verdicts, scope === "head")(file)
        : linesEdit(changes)(file);
    }
    if (layer.change.kind === "restore") {
      const rowsMap = normalizeRows(layer.change.rows);
      const restoredRow = rowsMap?.get(scope)?.get(file.path);
      if (restoredRow) {
        return {
          ...file,
          reviewed: restoredRow.reviewed,
          coverage: restoredRow.coverage,
        };
      }
    }
    return null;
  };

/** Replaces `scope`'s file list in `session` (head, a commit, or a fetched view), recounting a commit. */
const withScopeFiles = (
  session: SessionWithRanges,
  scope: string,
  edit: (file: FileView) => FileView | null,
): SessionWithRanges => {
  const before = filesInScope(session, scope);
  const after = editFiles(before, edit);
  if (after === before) return session;
  if (before === session.headFiles) return { ...session, headFiles: after };
  const commitIndex = session.commits.findIndex((commit) => commit.files === before);
  if (commitIndex >= 0) {
    const commits = session.commits.slice();
    const commit = commits[commitIndex]!;
    commits[commitIndex] = {
      ...commit,
      files: after,
      reviewedCount: after.filter((f) => f.reviewed).length,
    };
    return { ...session, commits };
  }
  const view = session.ranges?.[scope];
  if (!view) return session;
  return { ...session, ranges: { ...session.ranges, [scope]: { ...view, files: after } } };
};

const sessionMemo = new WeakMap<
  SessionWithRanges,
  WeakMap<readonly PendingReview[], SessionWithRanges>
>();

const getSessionMemo = (
  session: SessionWithRanges,
  pending: readonly PendingReview[],
): SessionWithRanges | undefined => sessionMemo.get(session)?.get(pending);

const setSessionMemo = (
  session: SessionWithRanges,
  pending: readonly PendingReview[],
  result: SessionWithRanges,
): void => {
  let byPending = sessionMemo.get(session);
  if (!byPending) {
    byPending = new WeakMap();
    sessionMemo.set(session, byPending);
  }
  byPending.set(pending, result);
};

const UNDEFINED_MARKS_TARGET = Object.freeze({});
const marksMemo = new WeakMap<
  object,
  Map<string, WeakMap<readonly PendingReview[], MarksPayload | undefined>>
>();

const getMarksMemo = (
  stored: MarksPayload | undefined,
  scope: string,
  pending: readonly PendingReview[],
): MarksPayload | undefined => {
  const target = stored ?? UNDEFINED_MARKS_TARGET;
  return marksMemo.get(target)?.get(scope)?.get(pending);
};

const setMarksMemo = (
  stored: MarksPayload | undefined,
  scope: string,
  pending: readonly PendingReview[],
  result: MarksPayload | undefined,
): void => {
  const target = stored ?? UNDEFINED_MARKS_TARGET;
  let byScope = marksMemo.get(target);
  if (!byScope) {
    byScope = new Map();
    marksMemo.set(target, byScope);
  }
  let byPending = byScope.get(scope);
  if (!byPending) {
    byPending = new WeakMap();
    byScope.set(scope, byPending);
  }
  byPending.set(pending, result);
};

const hasAck = (
  item: PendingReview,
): item is PendingReview & { ack: NonNullable<PendingReview["ack"]> } => item.ack !== undefined;

/**
 * The session with every pending entry applied in revision order for layers
 * and click order for intents, each only while the view it touches still
 * matches its identity or revisions; the input itself when nothing applies.
 * Copies only what changes. Layers the session has outgrown are dropped from
 * `pr`'s pending list (when given: the session itself does not name its PR).
 */
export const applyPendingReview = (
  session: SessionWithRanges,
  pending: readonly PendingReview[],
  pr: PrLocated | null = null,
): SessionWithRanges => {
  if (pending.length === 0) return session;

  const cached = getSessionMemo(session, pending);
  if (cached) return cached;

  const epoch = session.stamp?.epoch ?? 1;
  const revision = session.stamp?.revision ?? 0;

  const rangeRevisions: number[] = [];
  if (session.ranges) {
    for (const view of Object.values(session.ranges)) {
      if (view?.stamp?.revision !== undefined) {
        rangeRevisions.push(view.stamp.revision);
      }
    }
  }
  const minRevision = Math.min(revision, ...rangeRevisions);

  let hasOutdatedLayers = false;
  let hasOutdatedEpoch = false;
  const ackedLayers: (PendingReview & { ack: NonNullable<PendingReview["ack"]> })[] = [];
  const intents: PendingReview[] = [];

  for (const item of pending) {
    if (hasAck(item)) {
      if (item.ack.epoch < epoch) {
        hasOutdatedEpoch = true;
        continue;
      }
      if (item.ack.epoch === epoch) {
        if (item.ack.at <= minRevision) {
          hasOutdatedLayers = true;
        } else {
          ackedLayers.push(item);
        }
      }
    } else {
      intents.push(item);
    }
  }

  if (pr !== null && (hasOutdatedEpoch || hasOutdatedLayers)) {
    if (hasOutdatedEpoch) {
      setTimeout(() => dropAllLayers(pr), 0);
    } else {
      setTimeout(() => dropLayersUpTo(pr, epoch, minRevision), 0);
    }
  }

  ackedLayers.sort((a, b) => {
    const atDiff = a.ack.at - b.ack.at;
    if (atDiff !== 0) return atDiff;
    return (a.seq ?? 0) - (b.seq ?? 0);
  });

  intents.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

  let out = session;

  for (const layer of ackedLayers) {
    const ack = layer.ack;
    const identities = ack.identities ?? {};
    const rowsMap = ack.rows instanceof Map ? ack.rows : normalizeRows(ack.rows);

    // Head and Commits compare with the session's own snapshot (epoch, revision)
    if (ack.epoch === epoch && ack.at > revision) {
      // Head
      const headIdentity = session.identities?.head ?? "head";
      const headMatches =
        identities["head"] !== undefined
          ? identities["head"] === headIdentity
          : sameRevs(scopeRevs(out, "head"), layer.headRevs);
      if (headMatches) {
        out = withScopeFiles(out, "head", layerFileEdit("head", layer, rowsMap?.get("head")));
        if (ack.summary) {
          out = { ...out, summary: ack.summary };
        }
        if (ack.undoTop !== undefined) {
          out = { ...out, undoTop: ack.undoTop };
        }
      }

      // Commits
      for (const commit of session.commits) {
        const commitIdentity = session.identities?.commits?.[commit.oid] ?? commit.oid;
        const commitMatches =
          identities[commit.oid] !== undefined
            ? identities[commit.oid] === commitIdentity
            : rowsMap?.has(commit.oid) ||
              (layer.scope === commit.oid && sameRevs(scopeRevs(out, commit.oid), layer.revs));
        if (commitMatches) {
          out = withScopeFiles(
            out,
            commit.oid,
            layerFileEdit(commit.oid, layer, rowsMap?.get(commit.oid)),
          );
        }
      }
    }
  }

  // Ranges: each range view compares with its own snapshot stamp (viewEpoch, viewRevision)
  if (session.ranges) {
    for (const [scope, view] of Object.entries(session.ranges)) {
      if (!view) continue;
      const viewEpoch = view.stamp?.epoch ?? epoch;
      const viewRevision = view.stamp?.revision ?? 0;
      const rangeIdentity = view.identity ?? scope;

      for (const layer of ackedLayers) {
        const ack = layer.ack;
        if (ack.epoch !== viewEpoch || ack.at <= viewRevision) continue;
        const identities = ack.identities ?? {};
        const rowsMap = ack.rows instanceof Map ? ack.rows : normalizeRows(ack.rows);

        const rangeMatches =
          identities[scope] !== undefined
            ? identities[scope] === rangeIdentity
            : rowsMap?.has(scope) ||
              (layer.scope === scope && sameRevs(scopeRevs(out, scope), layer.revs));
        if (rangeMatches) {
          out = withScopeFiles(out, scope, layerFileEdit(scope, layer, rowsMap?.get(scope)));
        }
      }
    }
  }

  for (const intent of intents) {
    if (intent.change.kind === "undo") {
      continue;
    }
    const { change, scope } = intent;
    if (change.kind === "restore") {
      const intentIndex = intents.indexOf(intent);
      const isRestoredOver = intents.slice(intentIndex + 1).some((i) => i.change.kind !== "undo");
      if (isRestoredOver) continue;

      const rowsMap = normalizeRows(change.rows);
      if (!rowsMap) continue;
      const headRows = rowsMap.get("head");
      if (headRows && sameRevs(scopeRevs(out, "head"), intent.headRevs)) {
        out = withScopeFiles(out, "head", (file) => {
          const row = headRows.get(file.path);
          return row ? { ...file, reviewed: row.reviewed, coverage: row.coverage } : null;
        });
      }
      for (const commit of out.commits) {
        const commitRows = rowsMap.get(commit.oid);
        if (commitRows) {
          out = withScopeFiles(out, commit.oid, (file) => {
            const row = commitRows.get(file.path);
            return row ? { ...file, reviewed: row.reviewed, coverage: row.coverage } : null;
          });
        }
      }
      if (out.ranges) {
        for (const scopeKey of Object.keys(out.ranges)) {
          const rangeRows = rowsMap.get(scopeKey);
          if (rangeRows) {
            out = withScopeFiles(out, scopeKey, (file) => {
              const row = rangeRows.get(file.path);
              return row ? { ...file, reviewed: row.reviewed, coverage: row.coverage } : null;
            });
          }
        }
      }
      continue;
    }
    const scopeHolds = sameRevs(scopeRevs(out, scope), intent.revs);
    if (change.kind === "check") {
      if (scopeHolds) {
        out = withScopeFiles(out, scope, checkEdit(change.verdicts, scope === "head"));
      }
      continue;
    }
    if (change.kind === "lines") {
      if (change.verdicts !== undefined && scopeHolds) {
        out = withScopeFiles(out, scope, checkEdit(change.verdicts, scope === "head"));
      }
      if (!change.changes.some((c) => !c.on)) continue;
      const edit = linesEdit(change.changes);
      if (sameRevs(scopeRevs(out, "head"), intent.headRevs)) {
        out = withScopeFiles(out, "head", edit);
      }
      if (scope !== "head" && scopeHolds) {
        if (sessionHasCommit(out, scope) || (out.ranges && scope in out.ranges)) {
          out = withScopeFiles(out, scope, edit);
        }
      }
    }
  }

  setSessionMemo(session, pending, out);
  return out;
};

/* ------------------------------------------------------------ line marks */

/** One file's coverage as editable line → owners maps (owners [] when unknown). */
interface OwnedCoverage {
  newLines: Map<number, string[]>;
  oldLines: Map<number, string[]>;
}

const ownedCoverage = (cov: FileCoveragePayload): OwnedCoverage => ({
  newLines: new Map(cov.newLines.map((line, i) => [line, cov.newOwners?.[i] ?? []])),
  oldLines: new Map(cov.oldLines.map((line, i) => [line, cov.oldOwners?.[i] ?? []])),
});

/** One side back to the wire shape: sorted lines with their owners in parallel. */
const payloadSide = (lines: Map<number, string[]>): { lines: number[]; owners: string[][] } => {
  const sorted = [...lines.keys()].toSorted((a, b) => a - b);
  return { lines: sorted, owners: sorted.map((line) => lines.get(line) ?? []) };
};

const coveragePayload = (cov: OwnedCoverage): FileCoveragePayload => {
  const n = payloadSide(cov.newLines);
  const o = payloadSide(cov.oldLines);
  return { newLines: n.lines, oldLines: o.lines, newOwners: n.owners, oldOwners: o.owners };
};

/**
 * `coverage` with `changes` applied in order (a line turned on has unknown
 * owners). Only the files the changes name are rebuilt; every other file
 * keeps its object, so a row reading it does not re-render.
 */
export const withMarkChanges = (
  coverage: Record<string, FileCoveragePayload>,
  changes: readonly MarkChange[],
): Record<string, FileCoveragePayload> => {
  if (changes.length === 0) return coverage;
  const editing = new Map<string, OwnedCoverage>();
  for (const ch of changes) {
    let fileCov = editing.get(ch.path);
    if (!fileCov) {
      const stored = coverage[ch.path];
      fileCov = stored ? ownedCoverage(stored) : { newLines: new Map(), oldLines: new Map() };
      editing.set(ch.path, fileCov);
    }
    const side = ch.side === "RIGHT" ? fileCov.newLines : fileCov.oldLines;
    for (let l = ch.start; l <= ch.end; l++) {
      if (!ch.on) side.delete(l);
      else if (!side.has(l)) side.set(l, []);
    }
  }
  const next = { ...coverage };
  for (const [p, cov] of editing) next[p] = coveragePayload(cov);
  return next;
};

/** A scope string as the marks registry keys it: no scope is All changes. */
export const marksScopeOf = (scope: string): string => scope || "head";

const lineWritesMemo = new WeakMap<
  readonly PendingReview[],
  Map<string, readonly PendingReview[]>
>();

/**
 * `pending`'s line writes made in `scope`, in click order: the same array for the same list, so
 * that all the tables on screen share one composed payload (`composeMarks`).
 */
export const lineWritesIn = (
  pending: readonly PendingReview[],
  scope: string,
): readonly PendingReview[] => {
  const want = marksScopeOf(scope);
  let byScope = lineWritesMemo.get(pending);
  if (!byScope) {
    byScope = new Map();
    lineWritesMemo.set(pending, byScope);
  }
  let writes = byScope.get(want);
  if (!writes) {
    writes = pending.filter(
      (entry) => entry.change.kind === "lines" && marksScopeOf(entry.scope) === want,
    );
    byScope.set(want, writes);
  }
  return writes;
};

/**
 * Whether a marks payload is for the revisions a line write pinned. The
 * server answers a root commit's base as the empty tree where the write
 * named it `<head>^`.
 */
export const sameMarksRevs = (
  payload: { base: string; head: string },
  pin: { base: string; head: string },
): boolean =>
  payload.head === pin.head &&
  (payload.base === pin.base ||
    (payload.base === EMPTY_TREE_SHA && pin.base === `${pin.head}^`) ||
    (pin.base === EMPTY_TREE_SHA && payload.base === `${payload.head}^`));

/**
 * The marks of `scope` as the reviewer sees them: the stored payload (what
 * the server said) with layers and line writes still pending in that scope
 * applied. Memoized on (stored, scope, pending).
 */
export const composeMarks = (
  stored: MarksPayload | undefined,
  scope: string,
  pending: readonly PendingReview[],
): MarksPayload | undefined => {
  const normScope = marksScopeOf(scope);
  const cached = getMarksMemo(stored, normScope, pending);
  if (cached !== undefined) return cached;

  let base = stored;

  const validLayers: PendingReview[] = [];
  const lineIntents: PendingReview[] = [];

  for (const item of pending) {
    if (item.ack) {
      const ack = item.ack;
      if (ack.marks && marksScopeOf(ack.marks.scope) === normScope) {
        if (
          !base ||
          !base.stamp ||
          (ack.epoch === base.stamp.epoch && ack.at > base.stamp.revision)
        ) {
          const targetId = ack.identities[`marks:${normScope}`] ?? ack.identities[normScope];
          const identityMatches =
            !base || !base.identity || !targetId || targetId === base.identity;
          if (identityMatches) {
            validLayers.push(item);
          }
        }
      }
    } else {
      if (item.change.kind === "lines" && marksScopeOf(item.scope) === normScope) {
        lineIntents.push(item);
      }
    }
  }

  // Sort layers by at then seq
  validLayers.sort((a, b) => {
    const atDiff = a.ack!.at - b.ack!.at;
    if (atDiff !== 0) return atDiff;
    return (a.seq ?? 0) - (b.seq ?? 0);
  });

  // Apply latest layer's coverage
  if (validLayers.length > 0) {
    const latest = validLayers[validLayers.length - 1]!;
    const ack = latest.ack!;
    base = base
      ? {
          ...base,
          coverage: ack.marks!.coverage,
          stamp: { epoch: ack.epoch, revision: ack.at },
        }
      : {
          base: latest.change.kind === "lines" ? latest.change.marks.base : "base-sha",
          head: latest.change.kind === "lines" ? latest.change.marks.head : "head-sha",
          coverage: ack.marks!.coverage,
          stamp: { epoch: ack.epoch, revision: ack.at },
          identity: ack.identities[normScope] ?? "",
          complete: true,
          mode: ack.mode ?? (latest.change.kind === "lines" ? latest.change.marks.mode : "shown"),
        };
  }

  if (!base && lineIntents.length === 0) {
    setMarksMemo(stored, normScope, pending, stored);
    return stored;
  }

  if (!base && lineIntents.length > 0) {
    const first = lineIntents[0]!.change;
    if (first.kind === "lines") {
      base = {
        base: first.marks.base,
        head: first.marks.head,
        coverage: {},
        stamp: { epoch: 0, revision: 0 },
        identity: "",
        complete: true,
        mode: first.marks.mode,
      };
    }
  }

  if (!base) {
    setMarksMemo(stored, normScope, pending, stored);
    return stored;
  }

  // Line intents in click order
  lineIntents.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const changes = lineIntents.flatMap((entry) =>
    entry.change.kind === "lines" && sameMarksRevs(base, entry.change.marks)
      ? entry.change.changes
      : [],
  );

  const result =
    changes.length === 0 ? base : { ...base, coverage: withMarkChanges(base.coverage, changes) };
  setMarksMemo(stored, normScope, pending, result);
  return result;
};
