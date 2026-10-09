// Review writes' optimism while their requests are queued or out: kept
// beside the cached session, in click order, and composed on read
// (pending-optimism spec §2) — the stored session holds only what the
// server said, so no write of it has to know what is pending.

import { create } from "zustand";
import type {
  FileCoveragePayload,
  FileView,
  MarkChange,
  MarksPayload,
  PrRefPayload,
} from "@purr/api-types";
import { EMPTY_TREE_SHA } from "@purr/scope";

import { filesInScope } from "./files.ts";
import { prRefKey } from "./prRef.ts";
import { scopeRevs, type SessionWithRanges } from "./scope.ts";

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
   * an unmarked line reads unchecked at head and in its commit.
   */
  | { kind: "lines"; changes: readonly MarkChange[]; marks: { base: string; head: string } };

export interface PendingReview {
  readonly scope: string;
  /** The scope's diff as the gesture saw it. */
  readonly revs: ScopeRevs;
  /** All changes' diff as the gesture saw it (a line write's head-files effect). */
  readonly headRevs: ScopeRevs;
  readonly change: PendingChange;
}

export const NO_PENDING: readonly PendingReview[] = [];

const usePendingStore = create<{ byPr: Readonly<Record<string, readonly PendingReview[]>> }>(
  () => ({ byPr: {} }),
);

export const pendingFor = (ref: PrRefPayload): readonly PendingReview[] =>
  usePendingStore.getState().byPr[prRefKey(ref)] ?? NO_PENDING;

/** `ref`'s pending list, re-rendering only when that PR's list changes. */
export const usePendingReview = (ref: PrRefPayload | null): readonly PendingReview[] =>
  usePendingStore((state) =>
    ref === null ? NO_PENDING : (state.byPr[prRefKey(ref)] ?? NO_PENDING),
  );

const setFor = (ref: PrRefPayload, list: readonly PendingReview[]): void => {
  const key = prRefKey(ref);
  usePendingStore.setState((state) => {
    const byPr = { ...state.byPr };
    if (list.length > 0) byPr[key] = list;
    else delete byPr[key];
    return { byPr };
  });
};

export const addPending = (ref: PrRefPayload, entry: PendingReview): void =>
  setFor(ref, [...pendingFor(ref), entry]);

export const removePending = (ref: PrRefPayload, entry: PendingReview): void => {
  const list = pendingFor(ref);
  if (list.includes(entry))
    setFor(
      ref,
      list.filter((each) => each !== entry),
    );
};

/** Drops every PR's pending list — test isolation only. */
export const resetPendingReview = (): void => usePendingStore.setState({ byPr: {} });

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

const uncheckEdit =
  (paths: ReadonlySet<string>) =>
  (file: FileView): FileView | null =>
    paths.has(file.path) ? { ...file, reviewed: false } : null;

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

/**
 * The session with every pending entry applied in click order, each only
 * while the view it touches still resolves to the revisions it saw; the
 * input itself when nothing applies. Copies only what changes.
 */
export const applyPendingReview = (
  session: SessionWithRanges,
  pending: readonly PendingReview[],
): SessionWithRanges => {
  let out = session;
  for (const entry of pending) {
    const { change, scope } = entry;
    const scopeHolds = sameRevs(scopeRevs(out, scope), entry.revs);
    if (change.kind === "check") {
      if (scopeHolds)
        out = withScopeFiles(out, scope, checkEdit(change.verdicts, scope === "head"));
      continue;
    }
    const unmarked = new Set(change.changes.filter((c) => !c.on).map((c) => c.path));
    if (unmarked.size === 0) continue;
    const edit = uncheckEdit(unmarked);
    if (sameRevs(scopeRevs(out, "head"), entry.headRevs)) out = withScopeFiles(out, "head", edit);
    if (scope !== "head" && scopeHolds) {
      const commit = out.commits.find((c) => c.oid === scope);
      if (commit) out = withScopeFiles(out, scope, edit);
    }
  }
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

/** `pending`'s line writes made in `scope`, in click order. */
export const lineWritesIn = (
  pending: readonly PendingReview[],
  scope: string,
): readonly PendingReview[] => {
  const want = marksScopeOf(scope);
  return pending.filter(
    (entry) => entry.change.kind === "lines" && marksScopeOf(entry.scope) === want,
  );
};

/**
 * Whether a marks payload is for the revisions a line write pinned. The
 * server answers a root commit's base as the empty tree where the write
 * named it `<head>^`.
 */
const sameMarksRevs = (
  payload: { base: string; head: string },
  pin: { base: string; head: string },
): boolean =>
  payload.head === pin.head &&
  (payload.base === pin.base ||
    (payload.base === EMPTY_TREE_SHA && pin.base === `${pin.head}^`) ||
    (pin.base === EMPTY_TREE_SHA && payload.base === `${payload.head}^`));

/**
 * The marks of `scope` as the reviewer sees them: the stored payload (what
 * the server said) with the line writes still pending in that scope applied
 * in click order, each only while the payload is for the revisions it
 * pinned. With nothing stored yet, the writes apply over an empty payload
 * at the first write's revisions. The stored payload itself when nothing
 * applies (pending-optimism spec §2.7).
 */
export const composeMarks = (
  stored: MarksPayload | undefined,
  scope: string,
  pending: readonly PendingReview[],
): MarksPayload | undefined => {
  const writes = lineWritesIn(pending, scope);
  if (writes.length === 0) return stored;
  const first = writes[0]!.change;
  if (first.kind !== "lines") return stored;
  const base: MarksPayload = stored ?? {
    base: first.marks.base,
    head: first.marks.head,
    coverage: {},
    stamp: { epoch: 0, revision: 0 },
    identity: "",
    complete: true,
  };
  const changes = writes.flatMap((entry) =>
    entry.change.kind === "lines" && sameMarksRevs(base, entry.change.marks)
      ? entry.change.changes
      : [],
  );
  if (changes.length === 0) return stored;
  return { ...base, coverage: withMarkChanges(base.coverage, changes) };
};
