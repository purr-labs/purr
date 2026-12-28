import { queryClient } from "./queryClient.ts";
// Whether review navigation may trust what the cache holds (spec §3.3): a
// scope's file list and verdicts, and per file its diff and marks at matching
// revisions. Data that is invalidated, mid-refresh, a placeholder, failed or
// at other revisions is not ready, and is never read as "nothing left".

import type {
  ChangedSinceReviewEntry,
  DiffResponse,
  FileView,
  MarksPayload,
} from "@purr/api-types";

import { ApiError } from "./api.ts";
import { effectiveView, isMarkdownFilename } from "./lib/diff.ts";
import { isInflight, refreshKey, whenSettled } from "./lib/inflight.ts";
import { buildMarkdownDiff, buildRenderedNavModel } from "./lib/markdownDiff.ts";
import { composeMarks, pendingFor } from "./lib/pendingReview.ts";
import { reviewModel } from "./lib/reviewModels.ts";
import { placeRemovals, spotOfKey } from "./lib/removals.ts";
import {
  effectiveCoverage,
  isWhollyReviewed,
  removalRows,
  rowOrder,
  targetKeys,
} from "./lib/reviewProgress.ts";
import type { FileData } from "./lib/reviewNav.ts";
import { fetchedScopeQuery, isFetchedScope } from "./lib/scope.ts";
import { prBlobQuery } from "./queries/blob.ts";
import { diffQuery, marksQuery, rangeViewQuery, sessionQuery } from "./queries.ts";
import { useUi } from "./store.ts";
import { modeOf } from "./lib/whitespaceMode.ts";

import type { PrTab } from "./lib/prRef.ts";
export interface NavInputs {
  pr: PrTab;
  scope: string;
  context: number;
  hideWhitespace: boolean;
  view: "unified" | "split";
  markdownDiffMode?: "rendered" | "raw";
}

/** What changes when the data under a navigation changes (never the composed session: it is new per read). */
export interface Generations {
  session: unknown;
  rangeView: unknown;
  writeGen: number;
  marksGen: number;
  /** The PR's pending review writes (a new list whenever one is added or settles). */
  pending: unknown;
  markdownDiffMode: "rendered" | "raw";
}

const rangeDefOf = (i: NavInputs) => {
  const session = queryClient.getQueryData(sessionQuery(i.pr).queryKey);
  const snapshotId = session?.snapshotId ?? "unbound";
  const ws = session?.mode ?? (i.hideWhitespace ? "hidden" : "shown");
  return rangeViewQuery(i.pr, snapshotId, i.scope, ws);
};

const marksDefOf = (i: NavInputs | { pr: PrTab; scope: string }) => {
  const session = queryClient.getQueryData(sessionQuery(i.pr).queryKey);
  const snapshotId = session?.snapshotId ?? "unbound";
  return marksQuery(i.pr, snapshotId, i.scope, modeOf(useUi.getState()));
};

export const generations = (i: NavInputs): Generations => ({
  session: queryClient.getQueryData(sessionQuery(i.pr).queryKey),
  rangeView: isFetchedScope(i.scope) ? queryClient.getQueryData(rangeDefOf(i).queryKey) : null,
  writeGen: 0,
  marksGen: 0,
  pending: pendingFor(i.pr),
  markdownDiffMode: useUi.getState().markdownDiffMode,
});

export const sameGenerations = (a: Generations, b: Generations): boolean =>
  a.session === b.session &&
  a.rangeView === b.rangeView &&
  a.writeGen === b.writeGen &&
  a.marksGen === b.marksGen &&
  a.pending === b.pending &&
  a.markdownDiffMode === b.markdownDiffMode;

/** Why a scope could not be made ready: the server refused it, or it is just unavailable now. */
export type ScopeReadiness = "ready" | { failed: "refused" | "unavailable"; status?: number };

const refusedStatus = (error: unknown): number | null =>
  error instanceof ApiError &&
  (error.status === 400 || error.status === 404 || error.status === 422)
    ? error.status
    : null;

const rangeViewReady = (i: NavInputs): boolean => {
  const def = rangeDefOf(i);
  const data = queryClient.getQueryData(def.queryKey);
  if (data === undefined) return false;
  const state = queryClient.getQueryState(def.queryKey);
  return (
    state !== undefined &&
    state.status === "success" &&
    !state.isInvalidated &&
    state.fetchStatus === "idle"
  );
};

/** Waits out a refresh, then makes the scope's file list ready, refetching a fetched scope's view once. */
export const readyScope = async (i: NavInputs): Promise<ScopeReadiness> => {
  const refresh = refreshKey(i.pr);
  while (isInflight(refresh)) await whenSettled((key) => key === refresh);
  if (!isFetchedScope(i.scope)) return "ready";
  if (fetchedScopeQuery(i.scope) === null) return { failed: "refused" };
  if (rangeViewReady(i)) return "ready";
  try {
    // A view query never goes stale on its own (`staleTime: Infinity`); this
    // forces the one retry readiness allows. Never `ensureRangeView`, which
    // can switch the scope on failure.
    await queryClient.fetchQuery({ ...rangeDefOf(i), staleTime: 0 });
  } catch (error) {
    const status = refusedStatus(error);
    return status === null ? { failed: "unavailable" } : { failed: "refused", status };
  }
  return rangeViewReady(i) ? "ready" : { failed: "unavailable" };
};

/** A query's cached data, unless it is invalidated (a refresh asked for it again). */
const freshDiff = (def: ReturnType<typeof diffQuery>): DiffResponse | undefined => {
  const data = queryClient.getQueryData(def.queryKey);
  if (data === undefined) return undefined;
  const state = queryClient.getQueryState(def.queryKey);
  return state && !state.isInvalidated ? data : undefined;
};
const freshMarks = (pr: PrTab, scope: string): MarksPayload | undefined => {
  const def = marksDefOf({ pr, scope });
  const data = queryClient.getQueryData(def.queryKey);
  if (data === undefined) return undefined;
  const state = queryClient.getQueryState(def.queryKey);
  return state && !state.isInvalidated ? data : undefined;
};

const fileOf = (diff: DiffResponse, file: FileView) =>
  diff.files.find((f) => (f.path ?? f.oldPath) === file.path) ?? diff.files[0];

/**
 * Each diff payload's derived rows and targets, by the marks payload, view and
 * verdict they were derived under: a held `n` walks the same files press after
 * press, and the derivation (split pairing included) is the walk's real cost.
 */
const derived = new WeakMap<
  DiffResponse,
  WeakMap<MarksPayload, Map<string, { items: RemovedItems; data: FileData }>>
>();

type RemovedItems = ChangedSinceReviewEntry["items"] | undefined;

const diffDefOf = (i: NavInputs, path: string) => {
  const session = queryClient.getQueryData(sessionQuery(i.pr).queryKey);
  const snapshotId = session?.snapshotId ?? "unbound";
  return diffQuery(i.pr, snapshotId, i.scope, path, i.context, i.hideWhitespace);
};

/**
 * One file's navigation data, if every piece of it is ready now. `removed` is what its rows show a
 * later push took away, if they do.
 */
export const fileData = (
  i: NavInputs,
  file: FileView,
  removed?: Pick<ChangedSinceReviewEntry, "fileId" | "items">,
): FileData => {
  const diff = freshDiff(diffDefOf(i, file.path));
  const stored = freshMarks(i.pr, i.scope);
  if (!diff || !stored) return { state: "unloaded" };
  // The marks as the reviewer sees them: what the server said, with this
  // scope's pending line writes applied (lib/pendingReview.ts). With nothing
  // pending it is the stored payload itself, so the cache below still hits.
  const marks = composeMarks(stored, i.scope, pendingFor(i.pr), modeOf(i)) ?? stored;
  let byMarks = derived.get(diff);
  if (!byMarks) {
    byMarks = new WeakMap();
    derived.set(diff, byMarks);
  }
  let byKey = byMarks.get(marks);
  if (!byKey) {
    byKey = new Map();
    byMarks.set(marks, byKey);
  }
  const mdMode = isMarkdownFilename(file.path)
    ? (i.markdownDiffMode ?? useUi.getState().markdownDiffMode)
    : "raw";
  const session = queryClient.getQueryData(sessionQuery(i.pr).queryKey);
  const isReviewed = isWhollyReviewed(file, session, marks);
  const key = `${i.view}|${mdMode}|${file.path}|${String(isReviewed)}`;
  const hit = byKey.get(key);
  if (hit && hit.items === removed?.items) return hit.data;
  const result = deriveFileData(i, file, isReviewed, diff, marks, removed);
  // Only a ready answer is worth keeping: an unready one is retried.
  if (result.state === "ready") byKey.set(key, { items: removed?.items, data: result });
  return result;
};

const deriveFileData = (
  i: NavInputs,
  file: FileView,
  isReviewed: boolean,
  diff: DiffResponse,
  marks: MarksPayload,
  removed?: Pick<ChangedSinceReviewEntry, "fileId" | "items">,
): FileData => {
  const shown = fileOf(diff, file);
  // The diff has no rows for the file at all: hide-whitespace emptied it.
  if (!shown && !removed) {
    return { state: "ready", rows: [], targets: [], whitespaceOnly: diff.whitespaceOnly };
  }
  const coverage = effectiveCoverage({
    revs: diff.revs,
    marks,
    fileReviewed: isReviewed,
    path: file.path,
    hunks: shown?.hunks ?? [],
  });
  if (coverage.state !== "ready") return { state: "unloaded" };

  if (!shown || removed) {
    const rowsOf = shown ?? { hunks: [] };
    const placed = placeRemovals(rowsOf.hunks, removed?.fileId ?? "", removed?.items ?? []);
    return {
      state: "ready",
      ...removalRows(rowsOf, i.view, placed, coverage.coverage),
      whitespaceOnly: diff.whitespaceOnly,
      spotOf: (key) => spotOfKey(placed, key)?.key,
    };
  }

  if (
    isMarkdownFilename(file.path) &&
    !shown.binary &&
    (i.markdownDiffMode ?? useUi.getState().markdownDiffMode) === "rendered"
  ) {
    const state = useUi.getState();
    const hasBefore = shown.status !== "added" && Boolean(shown.oldPath);
    const hasAfter = shown.status !== "removed" && Boolean(shown.path);
    const published =
      reviewModel(state.panels.active, file.path) ?? reviewModel(undefined, file.path);
    if (
      published?.renderedNav &&
      published.revs?.left === diff.revs.left &&
      published.revs?.right === diff.revs.right
    ) {
      const isSplit =
        effectiveView(i.view, { ...shown, hunks: published.hunks }) === "split" &&
        hasBefore &&
        hasAfter;
      const navBranch =
        isSplit && published.renderedNav.split
          ? published.renderedNav.split
          : !isSplit && published.renderedNav.unified
            ? published.renderedNav.unified
            : published.renderedNav;
      return {
        state: "ready",
        rows: [...navBranch.rows],
        targets: [...navBranch.targets(coverage.coverage)],
        whitespaceOnly: diff.whitespaceOnly,
      };
    }

    const session = queryClient.getQueryData(sessionQuery(i.pr).queryKey);
    const snapshotId = session?.snapshotId ?? "unbound";
    const beforeBlob = hasBefore
      ? queryClient.getQueryData(
          prBlobQuery(i.pr, snapshotId, shown.oldPath!, diff.revs.left).queryKey,
        )
      : undefined;
    const afterBlob = hasAfter
      ? queryClient.getQueryData(
          prBlobQuery(i.pr, snapshotId, shown.path!, diff.revs.right).queryKey,
        )
      : undefined;
    if ((hasBefore && !beforeBlob) || (hasAfter && !afterBlob)) {
      return { state: "unloaded" };
    }
    if (beforeBlob?.tooLarge || afterBlob?.tooLarge) {
      // The rendered view shows a notice for a file past the server's limit: no rows.
      return { state: "ready", rows: [], targets: [], whitespaceOnly: diff.whitespaceOnly };
    }
    const mdModel = buildMarkdownDiff({
      file: shown,
      baseText: beforeBlob ? `${beforeBlob.lines.join("\n")}\n` : null,
      headText: afterBlob ? `${afterBlob.lines.join("\n")}\n` : null,
    });
    const isSplit =
      effectiveView(i.view, { ...shown, hunks: mdModel.hunks }) === "split" &&
      hasBefore &&
      hasAfter;
    const navModel = buildRenderedNavModel(mdModel, { splitView: isSplit });
    return {
      state: "ready",
      rows: [...navModel.rows],
      targets: [...navModel.targets(coverage.coverage)],
      whitespaceOnly: diff.whitespaceOnly,
    };
  }

  return {
    state: "ready",
    rows: rowOrder(shown, i.view),
    targets: targetKeys(shown, coverage.coverage, i.view),
    whitespaceOnly: diff.whitespaceOnly,
  };
};

/** Makes one file's data ready: its diff and the scope's marks, with one forced marks refetch on a mismatch. */
export const readyFile = async (i: NavInputs, file: FileView): Promise<"ready" | "failed"> => {
  const diffDef = diffDefOf(i, file.path);
  try {
    if (freshDiff(diffDef) === undefined) {
      await queryClient.fetchQuery({ ...diffDef, staleTime: 0 });
    }
    if (
      isMarkdownFilename(file.path) &&
      (i.markdownDiffMode ?? useUi.getState().markdownDiffMode) === "rendered"
    ) {
      const diff = freshDiff(diffDef);
      const shown = diff ? fileOf(diff, file) : undefined;
      if (diff && shown && !shown.binary) {
        const session = queryClient.getQueryData(sessionQuery(i.pr).queryKey);
        const snapshotId = session?.snapshotId ?? "unbound";
        if (shown.status !== "added" && shown.oldPath) {
          const leftDef = prBlobQuery(i.pr, snapshotId, shown.oldPath, diff.revs.left);
          if (queryClient.getQueryData(leftDef.queryKey) === undefined) {
            await queryClient.fetchQuery(leftDef);
          }
        }
        if (shown.status !== "removed" && shown.path) {
          const rightDef = prBlobQuery(i.pr, snapshotId, shown.path, diff.revs.right);
          if (queryClient.getQueryData(rightDef.queryKey) === undefined) {
            await queryClient.fetchQuery(rightDef);
          }
        }
      }
    }
    if (freshMarks(i.pr, i.scope) === undefined) {
      await queryClient.fetchQuery({ ...marksDefOf(i), staleTime: 0 });
    }
    if (fileData(i, file).state === "ready") return "ready";
    await queryClient.fetchQuery({ ...marksDefOf(i), staleTime: 0 });
  } catch {
    return "failed";
  }
  return fileData(i, file).state === "ready" ? "ready" : "failed";
};
