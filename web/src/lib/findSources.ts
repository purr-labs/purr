import { useLayoutEffect, useRef } from "react";
// What find searches in a panel, file by file, as descriptors whose identity
// says whether a file's matches can be reused (spec §10.3–10.4).

import type { BlobPayload, DiffFile, DiffHunk, DiffResponse, FileView } from "@purr/api-types";

import { cachedDiff, cachedSession, diffQuery, reviewKey } from "../queries.ts";
import type { ReviewPayload } from "@purr/api-types";
import { queryClient } from "../queryClient.ts";
import { effectiveContext, useUi, type UiState } from "../store.ts";
import { collapsedSections } from "./collapsedSections.ts";
import { pinnedDraftPathsInScope } from "./drafts.ts";
import { cellText, findSegments, type FindFile } from "./find.ts";
import { fileInScope } from "./files.ts";
import { isGated } from "./largeDiff.ts";
import { COMMIT_MAIN_PANEL_ID, reviewModel, type RenderedFindModel } from "./reviewModels.ts";
import { sectionOrder } from "./sectionOrder.ts";

export { COMMIT_MAIN_PANEL_ID };

export interface RegisteredFindSurface {
  readonly docId: () => string | null;
  readonly activePath: () => string | null;
  readonly anchorKey?: () => { section: string; key: string } | null;
  readonly canSearchWholeFile?: () => boolean;
  readonly readSources: (state: UiState) => FindSources;
  readonly searchWholeFile?: (query: string, path: string | null) => void;
}
const surfaces = new Map<string, RegisteredFindSurface>();
const listeners = new Set<() => void>();
export const notifyFindSurface = (_panelId: string): void => {
  listeners.forEach((listener) => listener());
};
export const subscribeFindSurfaces = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const getFindSurface = (panelId: string): RegisteredFindSurface | undefined =>
  surfaces.get(panelId);
export const registerFindSurface = (
  panelId: string,
  surface: RegisteredFindSurface,
): (() => void) => {
  surfaces.set(panelId, surface);
  notifyFindSurface(panelId);
  return () => {
    if (surfaces.get(panelId) !== surface) return;
    surfaces.delete(panelId);
    notifyFindSurface(panelId);
  };
};
export const activeFindPanelId = (state: UiState): string | null => {
  if (state.activeModal !== null || state.searchPanelOpen) return null;
  if (state.activeCommit !== null) {
    if (
      state.commitActiveSurface === "blob" &&
      state.commitBlobPanelId &&
      surfaces.has(state.commitBlobPanelId)
    ) {
      return state.commitBlobPanelId;
    }
    return surfaces.has(COMMIT_MAIN_PANEL_ID) ? COMMIT_MAIN_PANEL_ID : null;
  }
  return state.pr !== null ? state.panels.active || "main" : null;
};

export type Eligibility = "loaded" | "gated" | "collapsed" | "missing";

export interface FindSource {
  readonly path: string;
  readonly blob?: BlobPayload | null;
  readonly eligibility: Eligibility;
  readonly response: DiffResponse | null;
  readonly file: DiffFile | null;
  /** The hunks searched: an accepted model's displayed hunks, or the cached file's. */
  readonly hunks: readonly DiffHunk[] | null;
  readonly whitespace: DiffFile["whitespace"] | undefined;
  readonly renderedFind?: RenderedFindModel;
}

export interface FindSources {
  readonly view: "unified" | "split";
  readonly files: readonly FindSource[];
}

/** The file and folder `panelId` shows ("main" falls back to the top-level slot). */
export const panelPlace = (
  state: UiState,
  panelId: string,
): { path: string | null; dir: string | null } => {
  if (state.activeCommit?.blob?.id === panelId) {
    return { path: state.activeCommit.blob.path, dir: null };
  }
  const panel = state.panels.panels.find((entry) => entry.id === panelId);
  if (panel) return { path: panel.path, dir: panel.dir };
  return panelId === "main" ? { path: state.path, dir: state.dir } : { path: null, dir: null };
};

const none = (path: string, eligibility: Exclude<Eligibility, "loaded">): FindSource => ({
  path,
  eligibility,
  response: null,
  file: null,
  hunks: null,
  whitespace: undefined,
});

/** The panel's sources now: plain cache and registry reads, no index work. */
export const readFindSources = (panelId: string): FindSources => {
  const state = useUi.getState();
  const view = state.view;
  const pr = state.pr;
  if (!pr) return { view, files: [] };
  const { path, dir } = panelPlace(state, panelId);
  const session = cachedSession(queryClient, pr);
  const snapshotId = session?.snapshotId ?? "unbound";
  let shown: { path: string; fileView: FileView | null }[] = [];
  if (dir !== null) {
    if (session) {
      const review = queryClient.getQueryData<ReviewPayload>(reviewKey(pr));
      shown = sectionOrder(session, {
        scope: state.scope,
        filter: state.filter,
        hideReviewed: state.hideReviewed,
        fileSort: state.fileSort,
        fileSortDirection: state.fileSortDirection,
        groupByDirectory: state.groupByDirectory,
        dir,
        pinnedPaths: pinnedDraftPathsInScope(
          state.drafts,
          state.draftMeta,
          review,
          session,
          state.scope,
        ),
      }).map((fileView) => ({ path: fileView.path, fileView }));
    }
  } else if (path !== null) {
    shown = [{ path, fileView: session ? fileInScope(session, state.scope, path) : null }];
  }
  const context = effectiveContext(state);
  const collapsed = dir !== null ? collapsedSections(panelId) : null;
  const files = shown.map(({ path: p, fileView }): FindSource => {
    if (collapsed?.has(p)) return none(p, "collapsed");
    if (fileView !== null && isGated(fileView, state.loadedLargeDiffs)) return none(p, "gated");
    const def = diffQuery(pr, snapshotId, state.scope, p, context, state.hideWhitespace);
    const cached = cachedDiff(def);
    if (!cached) return none(p, "missing");
    const model =
      reviewModel(panelId, p) ?? (panelId === "main" ? reviewModel(undefined, p) : undefined);
    const accepted =
      model?.source !== undefined &&
      model.source.response === cached.response &&
      model.source.file === cached.file;
    return {
      path: p,
      eligibility: "loaded",
      response: cached.response,
      file: cached.file,
      hunks: accepted ? model.hunks : cached.file.hunks,
      whitespace: cached.file.whitespace,
      renderedFind:
        accepted && state.markdownDiffMode === "rendered" ? model.renderedFind : undefined,
    };
  });
  return { view, files };
};

/** Same view and, file by file, the same descriptor (identity). */
export const sameSources = (a: FindSources, b: FindSources): boolean =>
  a.view === b.view &&
  a.files.length === b.files.length &&
  a.files.every((f, i) => {
    const g = b.files[i]!;
    return (
      f.path === g.path &&
      f.eligibility === g.eligibility &&
      f.response === g.response &&
      f.file === g.file &&
      f.hunks === g.hunks &&
      f.blob === g.blob &&
      f.whitespace === g.whitespace &&
      f.renderedFind === g.renderedFind
    );
  });

/**
 * Whether `target` is still a match of `query` in `sources`: its file is
 * loaded and the cell the view renders for it still holds the match at the
 * same start. Uses the index's own cell model (`cellText`), one file's rows,
 * for validating a pending reveal without an index rebuild.
 */
export const matchExists = (
  sources: FindSources,
  target: { section: string; side: "LEFT" | "RIGHT"; line: number; start: number },
  query: string,
): boolean => {
  if (query === "") return false;
  const file = sources.files.find((f) => f.path === target.section);
  if (!file || file.eligibility !== "loaded" || (file.hunks === null && !file.blob)) return false;
  const text = cellText(
    {
      path: file.path,
      hunks: file.hunks ?? [],
      lines: file.blob && !file.blob.tooLarge ? file.blob.lines : undefined,
      whitespace: file.whitespace,
      renderedFind: file.renderedFind,
    },
    sources.view,
    target.side,
    target.line,
  );
  return text !== undefined && findSegments(text, query).some((seg) => seg.start === target.start);
};

/** The files to index and how many are not loaded (missing, gated, collapsed). */
export const findFilesOf = (sources: FindSources): { files: FindFile[]; notLoaded: number } => {
  const files: FindFile[] = [];
  let notLoaded = 0;
  for (const s of sources.files) {
    if (s.eligibility !== "loaded" || (s.hunks === null && !s.blob)) {
      notLoaded++;
      continue;
    }
    files.push({
      path: s.path,
      hunks: s.hunks ?? [],
      lines: s.blob && !s.blob.tooLarge ? s.blob.lines : undefined,
      whitespace: s.whitespace,
      renderedFind: s.renderedFind,
    });
  }
  return { files, notLoaded };
};

export const useRegisteredFindSurface = (panelId: string, surface: RegisteredFindSurface): void => {
  const latest = useRef(surface);
  useLayoutEffect(() => {
    latest.current = surface;
    notifyFindSurface(panelId);
  }, [panelId, surface]);
  useLayoutEffect(
    () =>
      registerFindSurface(panelId, {
        docId: () => latest.current.docId(),
        activePath: () => latest.current.activePath(),
        anchorKey: () => latest.current.anchorKey?.() ?? null,
        canSearchWholeFile: () => latest.current.canSearchWholeFile?.() ?? true,
        readSources: (state) => latest.current.readSources(state),
        get searchWholeFile() {
          return latest.current.searchWholeFile;
        },
      }),
    [panelId],
  );
};
