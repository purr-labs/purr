import type { FileStatus, FileView } from "@purr/api-types";

import { isSubsequence } from "./fuzzy.ts";
import { parseRangeScope, rangeFilesOf, type SessionWithRanges } from "./scope.ts";

export const statusLetter: Record<FileStatus, string> = {
  added: "A",
  removed: "D",
  renamed: "R",
  modified: "M",
  copied: "C",
};

/** The files the given scope shows: none for the overview, head files, one
 * commit's, or a commit range's (empty until its view has been fetched —
 * see `ensureRangeView` in actions.ts). */
export const filesInScope = (session: SessionWithRanges, scope: string): FileView[] => {
  if (scope === "overview") return [];
  if (scope === "head") return session.headFiles;
  if (parseRangeScope(scope)) return rangeFilesOf(session, scope);
  return session.commits.find((commit) => commit.oid === scope)?.files ?? [];
};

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

/** Path order (server/session order, the default) vs diff size (additions+deletions,
 * descending). Persisted — see `setFileSort` in store.ts. */
export type FileSortMode = "path" | "size";

export const isFileSortMode = (value: string): value is FileSortMode =>
  value === "path" || value === "size";

const diffSize = (file: FileView): number => file.additions + file.deletions;

/** Sorts by diff size descending, ties broken by keeping `files`' incoming relative order
 * (`toSorted` is a stable sort) — "path" mode is a no-op, since path order is whatever
 * order the files already came in. */
export const sortFiles = (files: FileView[], sortMode: FileSortMode): FileView[] =>
  sortMode === "size" ? files.toSorted((a, b) => diffSize(b) - diffSize(a)) : files;

export const visibleFiles = (
  files: FileView[],
  filter: string,
  hideReviewed: boolean,
  sortMode: FileSortMode = "path",
): FileView[] =>
  sortFiles(
    files.filter((file) => {
      if (hideReviewed && file.reviewed) return false;
      return matchesPathQuery(file.path, filter);
    }),
    sortMode,
  );

export const directoryOf = (path: string): string => {
  const parts = path.split("/");
  return parts.length > 1 ? parts.slice(0, -1).join("/") : "";
};

export type FileRow = { kind: "dir"; dir: string } | { kind: "file"; file: FileView };

/** Interleaves directory labels: one before each run of files sharing a directory. */
export const withDirLabels = (files: FileView[]): FileRow[] => {
  let lastDir: string | null = null;
  return files.flatMap((file): FileRow[] => {
    const dir = directoryOf(file.path);
    const header: FileRow[] = dir === lastDir ? [] : [{ kind: "dir", dir }];
    lastDir = dir;
    return [...header, { kind: "file", file }];
  });
};
