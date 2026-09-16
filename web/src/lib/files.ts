import type { FileStatus, FileView } from "@purr/api-types";

import { isSubsequence } from "./fuzzy.ts";
import { isFetchedScope, rangeFilesOf, type SessionWithRanges } from "./scope.ts";

export const statusLetter: Record<FileStatus, string> = {
  added: "A",
  removed: "D",
  renamed: "R",
  modified: "M",
  copied: "C",
};

/** The files the given scope shows: head files, one commit's, or a fetched
 * scope's — a commit range's or "since my last review"'s, both empty until
 * their view has been fetched (see `ensureRangeView` in actions.ts). Every
 * scope is a diff scope: the Conversation is a pane, not a scope, so no scope
 * legitimately has an empty file list any more. */
export const filesInScope = (session: SessionWithRanges, scope: string): FileView[] => {
  if (scope === "head") return session.headFiles;
  if (isFetchedScope(scope)) return rangeFilesOf(session, scope);
  return session.commits.find((commit) => commit.oid === scope)?.files ?? [];
};

/**
 * `filesInScope` as a path -> file lookup, built once per file LIST and cached
 * against it.
 *
 * Why this exists: the folder view mounts many `FileDiffBody` sections at once,
 * and several per-file facts (the large-diff gate, the blob oid, the reverted
 * banner) were each doing `filesInScope(...).find(entry => entry.path === path)`.
 * That is O(files) per section per render — O(sections x files) for the document,
 * and in "View all" the file list is the whole PR. Memoizing inside each caller
 * did not fix it either: those memos key on `session`, so one session refetch
 * invalidated every one of them in the same render pass.
 *
 * The cache is a `WeakMap` on the ARRAY `filesInScope` returns, not on
 * `(session, scope)`: every scope's list is a stable reference owned by the
 * session payload (`headFiles`, a commit's `files`, a fetched range view), so
 * the array doubles as the cache key and the invalidation signal — a new session
 * payload brings new arrays, and the old maps become garbage on their own.
 */
const fileMaps = new WeakMap<readonly FileView[], Map<string, FileView>>();

export const fileMapInScope = (
  session: SessionWithRanges,
  scope: string,
): Map<string, FileView> => {
  const files = filesInScope(session, scope);
  const cached = fileMaps.get(files);
  if (cached) return cached;
  const map = new Map(files.map((file) => [file.path, file]));
  fileMaps.set(files, map);
  return map;
};

/** One file's `FileView` in `scope`, via the cached lookup. */
export const fileInScope = (
  session: SessionWithRanges,
  scope: string,
  path: string,
): FileView | null => fileMapInScope(session, scope).get(path) ?? null;

/**
 * Fuzzy path-shard matching: `query` splits on whitespace and `/` into shards, which
 * must match the path's `/`-segments IN ORDER (each shard substring-matches a segment
 * at the same-or-later depth than the previous shard) — like GitHub/VS Code, order is
 * required, not just presence. The last shard gets one extra leniency: against the
 * filename (the final segment) only, a subsequence match is also accepted, so partial
 * abbreviations like "Actions.tsx" → "ac" or "a" keep working.
 *
 * A query with no `/` or space (a single shard) skips segment-alignment entirely and
 * subsequence-matches the whole lowercased path — this covers plain substrings
 * ("common", "actions") as well as loose scatter queries, and is also what a trailing
 * "/" collapses to once the empty trailing shard is dropped.
 *
 * Examples for "src/common/Actions.tsx": "s c a", "s/c/a", and "s/comm/ac" all match;
 * "actions common" (reversed order) does not.
 */
export const matchesPathQuery = (path: string, query: string): boolean => {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const lowerPath = path.toLowerCase();
  const shards = trimmed
    .toLowerCase()
    .split(/[\s/]+/)
    .filter(Boolean);
  if (shards.length === 0) return true;
  const firstShard = shards[0];
  if (shards.length === 1 && firstShard !== undefined) return isSubsequence(firstShard, lowerPath);

  const segments = lowerPath.split("/");
  let segIndex = 0;
  for (let i = 0; i < shards.length; i++) {
    const shard = shards[i];
    if (shard === undefined) continue;
    const isLastShard = i === shards.length - 1;
    let matched = false;
    for (; segIndex < segments.length; segIndex++) {
      const segment = segments[segIndex];
      if (segment === undefined) continue;
      const isFilename = segIndex === segments.length - 1;
      if (segment.includes(shard) || (isLastShard && isFilename && isSubsequence(shard, segment))) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
    // Don't advance segIndex past the matched segment: the next shard may match the
    // same segment too (same-depth alignment is allowed, only backward isn't).
  }
  return true;
};

/** Path order (server/session order, the default) vs diff size (additions+deletions).
 * Persisted — see `setFileSort` in store.ts. */
export type FileSortMode = "path" | "size";

export const isFileSortMode = (value: string): value is FileSortMode =>
  value === "path" || value === "size";

/** Ascending or descending — which way `sortMode` runs. Persisted alongside the mode
 * (see `setFileSort`/`fileSortDirection` in store.ts). */
export type SortDirection = "asc" | "desc";

export const isSortDirection = (value: string): value is SortDirection =>
  value === "asc" || value === "desc";

/** Each mode's sensible starting direction when first switched to: path starts ascending
 * (the incoming/server order, treated as A→Z), diff size starts descending (biggest churn
 * first) — this is also what a pre-direction "purr.filesort" value migrates to, since it's
 * the only direction that mode ever ran in before. */
export const defaultSortDirection = (sortMode: FileSortMode): SortDirection =>
  sortMode === "size" ? "desc" : "asc";

const diffSize = (file: FileView): number => file.additions + file.deletions;

/** Sorts by diff size (ties broken by keeping `files`' incoming relative order — `toSorted`
 * is a stable sort), or by path — "path" mode leaves order untouched in its default
 * ("asc") direction, since path order is whatever order the files already came in; "desc"
 * reverses that incoming order. */
export const sortFiles = (
  files: FileView[],
  sortMode: FileSortMode,
  direction: SortDirection = defaultSortDirection(sortMode),
): FileView[] => {
  if (sortMode === "path") return direction === "desc" ? files.toReversed() : files;
  const sign = direction === "asc" ? 1 : -1;
  return files.toSorted((a, b) => sign * (diffSize(a) - diffSize(b)));
};

export const visibleFiles = (
  files: FileView[],
  filter: string,
  hideReviewed: boolean,
  sortMode: FileSortMode = "path",
  direction: SortDirection = defaultSortDirection(sortMode),
): FileView[] =>
  sortFiles(
    files.filter((file) => {
      if (hideReviewed && file.reviewed) return false;
      return matchesPathQuery(file.path, filter);
    }),
    sortMode,
    direction,
  );

export const directoryOf = (path: string): string => {
  const parts = path.split("/");
  return parts.length > 1 ? parts.slice(0, -1).join("/") : "";
};

export type FileRow = { kind: "dir"; dir: string } | { kind: "file"; file: FileView };

/**
 * Groups `files` into one section per directory — a header followed by that directory's
 * files — regardless of how the incoming order interleaves directories. Section order
 * follows each directory's FIRST appearance in `files`; since `files` already carries the
 * caller's chosen sort (see `sortFiles`), a directory's first appearance is its
 * best-ranked file under that sort, so e.g. size-sort still surfaces the hottest directory
 * first. Files stay in their incoming relative order within a section.
 *
 * In path-sort order, a directory's files are already contiguous, so every directory's
 * first appearance coincides with its only run — this grouping is then a no-op and
 * reproduces the exact same interleaved-labels output. Size sort (or any order that
 * scatters a directory's files into more than one run) is where grouping actually
 * differs: previously each run got its own header, so e.g. root ("/") could appear
 * several times; now every file under a directory lands under that directory's one
 * section.
 */
export const withDirLabels = (files: FileView[], groupByDirectory: boolean = true): FileRow[] => {
  if (!groupByDirectory) {
    return files.map((file): FileRow => ({ kind: "file", file }));
  }
  const order: string[] = [];
  const groups = new Map<string, FileView[]>();
  for (const file of files) {
    const dir = directoryOf(file.path);
    let group = groups.get(dir);
    if (!group) {
      group = [];
      groups.set(dir, group);
      order.push(dir);
    }
    group.push(file);
  }
  return order.flatMap((dir): FileRow[] => [
    { kind: "dir", dir },
    ...(groups.get(dir) ?? []).map((file): FileRow => ({ kind: "file", file })),
  ]);
};

/** The file order flat-view rendering actually produces — `withDirLabels`' sectioned
 * order, files only (headers dropped). j/k navigation in flat mode uses this (see
 * `orderedVisible` in actions.ts) so keyboard traversal always matches what's on screen,
 * even though it differs from `files`' raw sort order whenever grouping reorders (size
 * sort scattering a directory's files into more than one run — see `withDirLabels`). */
export const flatFileOrder = (files: FileView[], groupByDirectory: boolean = true): FileView[] =>
  withDirLabels(files, groupByDirectory).flatMap((row) => (row.kind === "file" ? [row.file] : []));
