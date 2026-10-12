// The app environment each panel's find controller runs in: store, query
// cache and registry reads, frames, timers and gestures.

import type { PrRefPayload } from "@purr/api-types";

import { LANDING_DEADLINE_MS } from "../navTransaction.ts";
import { queryClient } from "../queryClient.ts";
import { prKey } from "../queries.ts";
import { effectiveContext, openSearchSheet, projectFind, useUi, type UiState } from "../store.ts";
import { subscribeCollapsedSections } from "./collapsedSections.ts";
import type { FindEnv } from "./findController.ts";
import { clearFindTail, closeFindTail } from "./findGeometry.ts";
import { panelPlace, readFindSources } from "./findSources.ts";
import { isGestureActive, onGestureIdle } from "./gesture.ts";
import { readerAnchor } from "./readerAnchors.ts";
import { subscribeReviewModels } from "./reviewModels.ts";

/** A pane's document for find: the PR, the scope, and the file or folder it shows. */
export const docIdOf = (
  pr: PrRefPayload | null,
  scope: string,
  path: string | null,
  dir: string | null,
): string | null =>
  pr === null
    ? null
    : `${prKey(pr)}\u0000${scope}\u0000${dir !== null ? `d:${dir}` : `f:${path ?? ""}`}`;

/** Every store input of a panel's document and row sources, compared by identity. */
const inputsOf = (state: UiState, panelId: string): readonly unknown[] => {
  const { path, dir } = panelPlace(state, panelId);
  return [
    state.pr,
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
    path,
    dir,
  ];
};

export const appFindEnv = (panelId: string): FindEnv => ({
  docId: () => {
    const state = useUi.getState();
    const { path, dir } = panelPlace(state, panelId);
    return docIdOf(state.pr, state.scope, path, dir);
  },
  sources: () => readFindSources(panelId),
  anchorRow: (index) => {
    const anchor = readerAnchor(panelId);
    if (!anchor) return 0;
    const section = anchor.sectionPath ?? panelPlace(useUi.getState(), panelId).path ?? "";
    return index.rowOfKey(section, anchor.key) ?? 0;
  },
  activePath: () => panelPlace(useUi.getState(), panelId).path,
  watch: (onChange) => {
    let last = inputsOf(useUi.getState(), panelId);
    const offUi = useUi.subscribe((state) => {
      const next = inputsOf(state, panelId);
      if (next.every((value, i) => Object.is(value, last[i]))) return;
      last = next;
      onChange();
    });
    const offQueries = queryClient.getQueryCache().subscribe((event) => {
      const pr = useUi.getState().pr;
      if (!pr) return;
      const relevant =
        event.type === "added" ||
        event.type === "removed" ||
        (event.type === "updated" && event.action.type === "success");
      if (!relevant) return;
      const key = event.query.queryKey;
      // `cachedSession` composes the session with the fetched scopes' range
      // views, so a range view arriving or changing is a source change too.
      if ((key[0] === "diff" || key[0] === "session" || key[0] === "range") && key[1] === prKey(pr))
        onChange();
    });
    const offModels = subscribeReviewModels(onChange);
    const offCollapsed = subscribeCollapsedSections(onChange);
    return () => {
      offUi();
      offQueries();
      offModels();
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
  handOff: openSearchSheet,
  tail: {
    close: () => closeFindTail(panelId),
    clear: () => clearFindTail(panelId),
  },
  landingDeadlineMs: LANDING_DEADLINE_MS,
});
