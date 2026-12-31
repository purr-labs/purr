// The app environment each panel's find controller runs in: store, query
// cache and registry reads, frames, timers and gestures.

import { LANDING_DEADLINE_MS } from "../navTransaction.ts";
import { isArea, keyArea, keyPr, prKey } from "../queries.ts";
import { effectiveContext, openSearchSheet, projectFind, useUi, type UiState } from "../store.ts";
import { subscribeCollapsedSections } from "./collapsedSections.ts";
import type { FindEnv } from "./findController.ts";
import { clearFindTail, closeFindTail } from "./findGeometry.ts";
import {
  getFindSurface,
  subscribeFindSurfaces,
  panelPlace,
  readFindSources,
} from "./findSources.ts";
import { isGestureActive, onGestureIdle } from "./gesture.ts";
import { readerAnchor } from "./readerAnchors.ts";
import { subscribeReviewModels } from "./reviewModels.ts";
import { isAiWalkthroughKeyOf } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";

import type { PrTab } from "./prRef.ts";
/** A pane's document for find: the PR, the scope, and the file, folder or stop it shows. */
export const docIdOf = (
  pr: PrTab | null,
  scope: string,
  path: string | null,
  dir: string | null,
  stop?: string,
): string | null => {
  if (pr === null) return null;
  const doc = stop !== undefined ? `s:${stop}` : dir !== null ? `d:${dir}` : `f:${path ?? ""}`;
  return `${prKey(pr)}\u0000${scope}\u0000${doc}`;
};

/** Every store input of a panel's document and row sources, compared by identity. */
const inputsOf = (state: UiState, panelId: string): readonly unknown[] => {
  const { path, dir } = panelPlace(state, panelId);
  return [
    state.pr,
    state.activeCommit,
    state.commitBlobPanelId,
    state.commitActiveSurface,
    state.panels,
    state.scope,
    state.view,
    effectiveContext(state),
    state.hideWhitespace,
    state.filter,
    state.hideReviewed,
    state.fileSort,
    state.fileSortDirection,
    state.groupByDirectory,
    state.loadedLargeDiffs,
    state.markdownDiffMode,
    state.svgDiffMode,
    state.mermaidDiffMode,
    path,
    dir,
    state.openedFolds,
  ];
};

export const appFindEnv = (panelId: string): FindEnv => ({
  docId: () => {
    const surface = getFindSurface(panelId);
    if (surface) return surface.docId();
    const state = useUi.getState();
    const { path, dir, stop } = panelPlace(state, panelId);
    return docIdOf(state.pr, state.scope, path, dir, stop);
  },
  sources: () => getFindSurface(panelId)?.readSources(useUi.getState()) ?? readFindSources(panelId),
  anchorRow: (index) => {
    const surfaceAnchor = getFindSurface(panelId)?.anchorKey?.();
    if (surfaceAnchor) {
      return index.rowOfKey(surfaceAnchor.section, surfaceAnchor.key) ?? 0;
    }
    const anchor = readerAnchor(panelId);
    if (!anchor) return 0;
    const surface = getFindSurface(panelId);
    const section =
      anchor.sectionPath ??
      (surface ? surface.activePath() : panelPlace(useUi.getState(), panelId).path) ??
      "";
    return index.rowOfKey(section, anchor.key) ?? 0;
  },
  activePath: () => {
    const surface = getFindSurface(panelId);
    return surface ? surface.activePath() : panelPlace(useUi.getState(), panelId).path;
  },
  watch: (onChange) => {
    let last = inputsOf(useUi.getState(), panelId);
    const offUi = useUi.subscribe((state) => {
      const next = inputsOf(state, panelId);
      if (next.every((value, i) => Object.is(value, last[i]))) return;
      last = next;
      onChange();
    });
    const offQueries = queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey;
      const pr = useUi.getState().pr;

      const relevant =
        event.type === "added" ||
        event.type === "removed" ||
        (event.type === "updated" && event.action.type === "success");
      if (!relevant) return;
      const area = keyArea(key);
      if (area === "blob" || area === "commitDiff") {
        onChange();
        return;
      }
      if (!pr || keyPr(key) !== prKey(pr)) return;
      if (
        area === "session" ||
        area === "range" ||
        isArea(key, "diff") ||
        isAiWalkthroughKeyOf(pr, key)
      )
        onChange();
    });
    const offSurfaces = subscribeFindSurfaces(onChange);
    const offModels = subscribeReviewModels(onChange);
    const offCollapsed = subscribeCollapsedSections(onChange);
    return () => {
      offUi();
      offQueries();
      offModels();
      offSurfaces();
      offCollapsed();
    };
  },
  frame: (callback) => {
    const id = requestAnimationFrame(() => callback());
    return () => cancelAnimationFrame(id);
  },
  timer: (callback, ms) => {
    const id = setTimeout(callback, ms);
    return () => clearTimeout(id);
  },
  isGestureActive,
  onGestureIdle,
  project: (projection) => projectFind(panelId, projection),
  handOff: ({ query, path }) => {
    const surface = getFindSurface(panelId);
    if (surface?.searchWholeFile) surface.searchWholeFile(query, path);
    else openSearchSheet({ query, path });
  },
  tail: {
    close: () => closeFindTail(panelId),
    clear: () => clearFindTail(panelId),
  },
  landingDeadlineMs: LANDING_DEADLINE_MS,
});
