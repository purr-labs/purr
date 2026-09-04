import type { FileView, SearchResult } from "@purr/api-types";

/**
 * A `repo`-mode result is only openable in the diff view when its file is
 * part of the head diff (`base..head`) — the diff view has nothing to show
 * for a file the PR never touched. `diff`/`context` results are always in
 * the head diff by construction (that's what was searched), so they're
 * always openable.
 */
export const isSearchResultOpenable = (
  headFiles: readonly FileView[],
  result: SearchResult,
): boolean => result.kind !== "repo" || headFiles.some((file) => file.path === result.path);
