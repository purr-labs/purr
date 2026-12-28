import type { CommitRefPayload } from "@purr/api-types";
import { literalPathPattern, MAX_PATH_FILTER_LENGTH } from "@purr/search-query";

import type { UiState } from "../store.ts";
import { getFindSurface } from "./findSurfaces.ts";
import { isGoneKey } from "./gonePath.ts";
import { COMMIT_MAIN_PANEL_ID } from "./reviewModels.ts";
import { viewSearchPath } from "./searchSheet.ts";
import type { PanelMode, SearchToggles } from "./uiState.ts";

/** One tab's search, kept for the session: it outlives closing the panel and goes with the tab. */
export interface SearchTab {
  readonly open: boolean;
  readonly query: string;
  /** The selected result's id. */
  readonly selected: string | null;
  /** The query text it was selected in: among the results of another it says nothing. */
  readonly selectedFor: string | null;
  readonly scope: string;
  /** Files to include and exclude, as typed; "" for every file and none. */
  readonly include: string;
  readonly exclude: string;
  /**
   * The mode a prefill asked for, over the remembered `searchMode`; null once the reader picks a
   * mode. Editing the prefilled query keeps it.
   */
  readonly modeOverride: PanelMode | null;
  /**
   * The options a prefill asked for, all off, over the remembered `searchToggles`; null once the
   * reader changes one or types.
   */
  readonly toggleOverride: SearchToggles | null;
  /** The commit tab's commit and parent these results belong to; null in a PR. */
  readonly target: string | null;
}

export type SearchTabs = Readonly<Record<string, SearchTab>>;

/**
 * The Include that means the file or folder (`src/`) at `path` and nothing else; "" for none,
 * for one whose pattern is too long, since a cut one would name another file, and for one All
 * changes no longer has: no file is there to search.
 */
export const includeOf = (path: string | null): string => {
  const pattern = path === null || isGoneKey(path) ? "" : literalPathPattern(path);
  return pattern.length > MAX_PATH_FILTER_LENGTH ? "" : pattern;
};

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

/** The mode the active tab searches in. A commit tab has no discussion: it uses Changed lines. */
export const selectSearchMode = (s: UiState): PanelMode => {
  const mode = selectSearch(s)?.modeOverride ?? s.searchMode;
  return mode === "discussion" && s.activeCommit !== null ? "diff" : mode;
};

/** The options the active tab searches with. */
export const selectSearchToggles = (s: UiState): SearchToggles =>
  selectSearch(s)?.toggleOverride ?? s.searchToggles;

export const searchTargetOf = (
  commit: Pick<CommitRefPayload, "oid" | "parent"> | null,
): string | null => (commit === null ? null : `${commit.oid}^${commit.parent ?? ""}`);

/** A tab's first search, closed: over the revision and the file or folder its view shows. */
export const searchFromView = (s: UiState): SearchTab => ({
  open: false,
  query: "",
  selected: null,
  selectedFor: null,
  scope: s.scope,
  include: includeOf(
    s.activeCommit !== null
      ? (getFindSurface(COMMIT_MAIN_PANEL_ID)?.activePath() ?? s.activeCommit.path ?? null)
      : viewSearchPath(s.path, s.dir),
  ),
  exclude: "",
  modeOverride: null,
  toggleOverride: null,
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
