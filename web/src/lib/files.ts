import type { FileStatus, FileView } from "@purr/api-types";
import {
  compileSearchRegex,
  foldCase,
  InvalidRegexError,
  matchSpans,
  type MatchSpan,
  type SearchQuery,
} from "@purr/search-query";

import { isSubsequence } from "./fuzzy.ts";
import { isFetchedScope, rangeFilesOf, type SessionWithRanges } from "./scope.ts";

export type { MatchSpan };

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

const oldPathMaps = new WeakMap<readonly FileView[], Map<string, FileView>>();

/** `fileInScope` by the name a file has before the change. */
export const fileInScopeBefore = (
  session: SessionWithRanges,
  scope: string,
  oldPath: string,
): FileView | null => {
  const files = filesInScope(session, scope);
  let map = oldPathMaps.get(files);
  if (map === undefined) {
    // The first of several: a file can be copied to more than one place.
    map = new Map(files.toReversed().map((file) => [file.oldPath, file]));
    oldPathMaps.set(files, map);
  }
  return map.get(oldPath) ?? null;
};

export interface FileFilter {
  readonly query: string;
  readonly regex: boolean;
  readonly caseSensitive: boolean;
}

export const EMPTY_FILE_FILTER: FileFilter = Object.freeze({
  query: "",
  regex: false,
  caseSensitive: false,
});

export const fileFilter = (
  query: string,
  opts: { readonly regex?: boolean; readonly caseSensitive?: boolean } = {},
): FileFilter => {
  const regex = opts.regex ?? false;
  const caseSensitive = opts.caseSensitive ?? false;
  if (query === "" && !regex && !caseSensitive) return EMPTY_FILE_FILTER;
  return { query, regex, caseSensitive };
};

export interface PathFilterSpec {
  readonly query: string;
  readonly regex?: boolean;
  readonly caseSensitive?: boolean;
}

export interface CompiledPathFilter {
  readonly active: boolean;
  readonly error: string | null;
  readonly test: (path: string) => boolean;
  readonly spans: (path: string) => readonly MatchSpan[];
}

/** Input accepted by unit-level path helpers (`matchesPathQuery`, `matchPathSpans`, `compilePathFilter`). */
export type PathFilterInput = string | PathFilterSpec | CompiledPathFilter;

/**
 * Input required by list/document filtering (`visibleFiles`, `sectionOrder`):
 * disallows bare strings so callers cannot accidentally drop `regex` or `caseSensitive`.
 */
export type ActiveFileFilter = FileFilter | CompiledPathFilter;

const isCompiledPathFilter = (input: PathFilterInput): input is CompiledPathFilter =>
  typeof input === "object" && "test" in input && "spans" in input;

const normalizePathFilter = (input: string | PathFilterSpec): FileFilter =>
  typeof input === "string" ? fileFilter(input) : fileFilter(input.query, input);

export const EMPTY_MATCH_SPANS: readonly MatchSpan[] = Object.freeze([]);

const INACTIVE_PATH_FILTER: CompiledPathFilter = Object.freeze({
  active: false,
  error: null,
  test: () => true,
  spans: () => EMPTY_MATCH_SPANS,
});

/** Sorts and coalesces overlapping or adjacent `[start, end)` spans. */
export const mergeMatchSpans = (spans: readonly MatchSpan[]): MatchSpan[] => {
  if (spans.length === 0) return [];
  const sorted = spans
    .filter((s) => s.end > s.start)
    .toSorted((a, b) => a.start - b.start || a.end - b.end);
  if (sorted.length === 0) return [];
  const merged: MatchSpan[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
};

/** Clips path-level `[start, end)` spans to `[sliceStart, sliceEnd)` in local slice coordinates. */
export const sliceMatchSpans = (
  spans: readonly MatchSpan[],
  sliceStart: number,
  sliceEnd: number,
): MatchSpan[] => {
  if (spans.length === 0 || sliceStart >= sliceEnd) return [];
  const out: MatchSpan[] = [];
  for (const span of spans) {
    if (span.end <= sliceStart) continue;
    if (span.start >= sliceEnd) break;
    out.push({
      start: Math.max(span.start, sliceStart) - sliceStart,
      end: Math.min(span.end, sliceEnd) - sliceStart,
    });
  }
  return out;
};

const subsequenceSpans = (needle: string, hay: string, offset = 0): MatchSpan[] | null => {
  if (needle.length === 0) return [];
  const spans: MatchSpan[] = [];
  let ni = 0;
  for (let hi = 0; hi < hay.length && ni < needle.length; hi++) {
    if (hay[hi] === needle[ni]) {
      const start = offset + hi;
      const prev = spans[spans.length - 1];
      if (prev && prev.end === start) prev.end = start + 1;
      else spans.push({ start, end: start + 1 });
      ni++;
    }
  }
  return ni === needle.length ? spans : null;
};

const isBoundaryChar = (ch: string | undefined): boolean => ch === "." || ch === "-" || ch === "_";

interface ScoredAlignment {
  readonly score: number;
  readonly spans: readonly MatchSpan[];
}

/**
 * Single scored DP aligner over non-decreasing `(shardIdx, segIdx)` pairs:
 * explores every valid ordered segment alignment and picks the globally
 * highest-scoring one (distinct segments > segment prefixes > word/dot
 * boundaries > contiguous runs > earlier segments), returning `null` iff no
 * valid ordered alignment exists.
 */
const alignShardsToSegments = (
  shards: readonly string[],
  segments: readonly string[],
  segStarts: readonly number[],
): readonly MatchSpan[] | null => {
  const matchSeg = (
    shard: string,
    segIdx: number,
    isLast: boolean,
    from: number,
  ): { spans: MatchSpan[]; nextFrom: number } | null => {
    const seg = segments[segIdx];
    const base = segStarts[segIdx];
    if (seg === undefined || base === undefined) return null;
    let idx = seg.indexOf(shard, from);
    if (idx === -1 && from > 0) idx = seg.indexOf(shard, 0);
    if (idx !== -1) {
      return {
        spans: [{ start: base + idx, end: base + idx + shard.length }],
        nextFrom: idx + shard.length,
      };
    }
    if (isLast && segIdx === segments.length - 1) {
      const sub =
        subsequenceSpans(shard, seg.slice(from), base + from) ??
        (from > 0 ? subsequenceSpans(shard, seg, base) : null);
      if (sub !== null) {
        const lastEnd = sub[sub.length - 1]?.end ?? base;
        return { spans: sub, nextFrom: lastEnd - base };
      }
    }
    return null;
  };

  const memo = new Map<string, ScoredAlignment | null>();

  const solve = (
    shardIdx: number,
    prevSeg: number,
    sameSegFrom: number,
  ): ScoredAlignment | null => {
    if (shardIdx >= shards.length) return { score: 0, spans: EMPTY_MATCH_SPANS };
    const key = `${shardIdx}:${prevSeg}:${sameSegFrom}`;
    if (memo.has(key)) return memo.get(key) ?? null;

    const shard = shards[shardIdx]!;
    const isLast = shardIdx === shards.length - 1;
    const minSeg = Math.max(0, prevSeg);
    let best: ScoredAlignment | null = null;

    for (let s = minSeg; s < segments.length; s++) {
      const from = s === prevSeg ? sameSegFrom : 0;
      const hit = matchSeg(shard, s, isLast, from);
      if (!hit) continue;
      const rest = solve(shardIdx + 1, s, hit.nextFrom);
      if (!rest) continue;

      const localStart = hit.spans[0]!.start - segStarts[s]!;
      const distinctBonus = s > prevSeg ? 1000 : 0;
      const boundaryBonus =
        localStart === 0 ? 100 : isBoundaryChar(segments[s]?.[localStart - 1]) ? 30 : 0;
      const contiguityScore = -hit.spans.length * 5;
      const score = distinctBonus + boundaryBonus + contiguityScore - s + rest.score;

      if (best === null || score > best.score) {
        best = { score, spans: [...hit.spans, ...rest.spans] };
      }
    }

    memo.set(key, best);
    return best;
  };

  const aligned = solve(0, -1, 0);
  return aligned ? mergeMatchSpans(aligned.spans) : null;
};

/**
 * The single owner of file-filter parsing, matching, error reporting, and
 * highlight spans:
 * - `regex: false` (default): fuzzy path-shard matching (`query` splits on
 *   whitespace and `/` into ordered segment shards; a single shard matches the
 *   whole path, and a multi-shard query aligns across segments via
 *   `alignShardsToSegments`). Both `test` and `spans` read from one alignment
 *   pass so whether a path matches and which characters matched never disagree.
 *   A word that starts with `!` hides the paths that contain the rest of it, slashes included, as
 *   plain text: matched in order as well, its letters would hide paths that never say it.
 * - `regex: true`: a single JS `RegExp` (via `@purr/search-query`'s
 *   `compileSearchRegex`, same engine as Search/Find) serves both `test` and
 *   `spans`. Slashes stay unescaped; zero-width assertions (`^(?!test/)`) match
 *   via `test` with empty highlight spans; invalid syntax populates `error`.
 * - `caseSensitive`: honored in both modes (case-insensitive by default).
 */
export const compilePathFilter = (input: PathFilterInput): CompiledPathFilter => {
  if (isCompiledPathFilter(input)) return input;
  const { query, regex, caseSensitive } = normalizePathFilter(input);

  if (regex) {
    if (query === "") return INACTIVE_PATH_FILTER;
    try {
      const compiled = compileSearchRegex(query, caseSensitive ? "g" : "gi");
      const spanQuery: SearchQuery = {
        kind: "regex",
        pattern: query,
        ignoreCase: !caseSensitive,
        wholeWord: false,
        regex: compiled,
      };
      return {
        active: true,
        error: null,
        test: (path: string) => {
          compiled.lastIndex = 0;
          return compiled.test(path);
        },
        spans: (path: string) => matchSpans(spanQuery, path),
      };
    } catch (error) {
      if (error instanceof InvalidRegexError) {
        return {
          active: true,
          error: error.message,
          test: () => false,
          spans: () => EMPTY_MATCH_SPANS,
        };
      }
      throw error;
    }
  }

  const words = (caseSensitive ? query : foldCase(query)).split(/\s+/).filter(Boolean);
  const hidden = words
    .filter((word) => word.startsWith("!") && word !== "!")
    .map((word) => word.slice(1));
  const shards = words
    .filter((word) => !word.startsWith("!"))
    .flatMap((word) => word.split("/"))
    .filter(Boolean);
  if (shards.length === 0 && hidden.length === 0) return INACTIVE_PATH_FILTER;
  const isHidden = (path: string): boolean => {
    const norm = caseSensitive ? path : foldCase(path);
    return hidden.some((word) => norm.includes(word));
  };
  if (shards.length === 0) {
    return {
      active: true,
      error: null,
      test: (path: string) => !isHidden(path),
      spans: () => EMPTY_MATCH_SPANS,
    };
  }
  const firstShard = shards[0]!;

  const matchFuzzy =
    shards.length === 1
      ? (path: string): readonly MatchSpan[] | null => {
          const norm = caseSensitive ? path : foldCase(path);
          if (!isSubsequence(firstShard, norm)) return null;
          const fileStart = norm.lastIndexOf("/") + 1;
          const filename = norm.slice(fileStart);
          const inFile = filename.indexOf(firstShard);
          if (inFile !== -1) {
            return [{ start: fileStart + inFile, end: fileStart + inFile + firstShard.length }];
          }
          const inPath = norm.indexOf(firstShard);
          if (inPath !== -1) {
            return [{ start: inPath, end: inPath + firstShard.length }];
          }
          return (
            subsequenceSpans(firstShard, filename, fileStart) ??
            subsequenceSpans(firstShard, norm, 0)
          );
        }
      : (path: string): readonly MatchSpan[] | null => {
          const norm = caseSensitive ? path : foldCase(path);
          const segments = norm.split("/");
          const segStarts: number[] = [];
          let pos = 0;
          for (const seg of segments) {
            segStarts.push(pos);
            pos += seg.length + 1;
          }
          return alignShardsToSegments(shards, segments, segStarts);
        };

  return {
    active: true,
    error: null,
    test: (path: string) => !isHidden(path) && matchFuzzy(path) !== null,
    spans: (path: string) => matchFuzzy(path) ?? EMPTY_MATCH_SPANS,
  };
};

export const pathFilterError = (input: PathFilterInput): string | null =>
  compilePathFilter(input).error;

export const matchesPathQuery = (path: string, query: PathFilterInput): boolean =>
  compilePathFilter(query).test(path);

export const matchPathSpans = (path: string, query: PathFilterInput): readonly MatchSpan[] =>
  compilePathFilter(query).spans(path);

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
  filter: ActiveFileFilter,
  hideReviewed: boolean,
  sortMode: FileSortMode = "path",
  direction: SortDirection = defaultSortDirection(sortMode),
  pinnedPaths?: ReadonlySet<string>,
): FileView[] => {
  const compiled = compilePathFilter(filter);
  return sortFiles(
    files.filter((file) => {
      if (hideReviewed && file.reviewed && !pinnedPaths?.has(file.path)) return false;
      return compiled.test(file.path);
    }),
    sortMode,
    direction,
  );
};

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
