import type { CommitRefPayload, SearchMode } from "@purr/api-types";

import type { UiState } from "../store.ts";
import { getFindSurface } from "./findSurfaces.ts";
import { COMMIT_MAIN_PANEL_ID } from "./reviewModels.ts";
import { viewSearchPath } from "./searchSheet.ts";

/** One tab's search, kept for the session: it outlives closing the panel and goes with the tab. */
export interface SearchTab {
  readonly open: boolean;
  readonly query: string;
  /** The selected result's id. */
  readonly selected: string | null;
  readonly scope: string;
  readonly path: string | null;
  /**
   * The mode a prefill asked for, over the remembered `searchMode`; null once the reader picks a
   * mode or types.
   */
  readonly modeOverride: SearchMode | null;
  /** The commit tab's commit and parent these results belong to; null in a PR. */
  readonly target: string | null;
}

export type SearchTabs = Readonly<Record<string, SearchTab>>;

export const commitSearchKey = (tab: string): string => `commit:${tab}`;

/** The active tab's key in `searches`: `pr.locator`, or its commit tab's; null on the landing page. */
export const searchTabKey = (s: Pick<UiState, "pr" | "activeCommit">): string | null =>
  s.activeCommit !== null ? commitSearchKey(s.activeCommit.tab) : (s.pr?.locator ?? null);

/** The active tab's search, or null before its first open. */
export const selectSearch = (s: UiState): SearchTab | null => {
  const key = searchTabKey(s);
  return key === null ? null : (s.searches[key] ?? null);
};

export const selectSearchOpen = (s: UiState): boolean => selectSearch(s)?.open ?? false;

/** The mode the active tab searches in. */
export const selectSearchMode = (s: UiState): SearchMode =>
  selectSearch(s)?.modeOverride ?? s.searchMode;

export const searchTargetOf = (
  commit: Pick<CommitRefPayload, "oid" | "parent"> | null,
): string | null => (commit === null ? null : `${commit.oid}^${commit.parent ?? ""}`);

/** A tab's first search, closed: over the revision and the file or folder its view shows. */
export const searchFromView = (s: UiState): SearchTab => ({
  open: false,
  query: "",
  selected: null,
  scope: s.scope,
  path:
    s.activeCommit !== null
      ? (getFindSurface(COMMIT_MAIN_PANEL_ID)?.activePath() ?? s.activeCommit.path ?? null)
      : viewSearchPath(s.path, s.dir),
  modeOverride: null,
  target: searchTargetOf(s.activeCommit),
});

/** `searches` without the closed tabs `keys`. */
export const dropSearches = (searches: SearchTabs, keys: Iterable<string>): SearchTabs => {
  const gone = new Set(keys);
  const kept = Object.entries(searches).filter(([key]) => !gone.has(key));
  return kept.length === Object.keys(searches).length ? searches : Object.fromEntries(kept);
};

/**
 * `searches` once a commit tab shows `commit`: a move keeps its query, not its results' selection.
 * `sameView` says the tab already showed it, its first parent named or not: the selection stays.
 */
export const retargetSearch = (
  searches: SearchTabs,
  commit: Pick<CommitRefPayload, "oid" | "parent"> & { readonly tab: string },
  { sameView = false }: { sameView?: boolean } = {},
): SearchTabs => {
  const key = commitSearchKey(commit.tab);
  const search = searches[key];
  const target = searchTargetOf(commit);
  if (search === undefined || search.target === target) return searches;
  return { ...searches, [key]: { ...search, target, ...(sameView ? {} : { selected: null }) } };
};
