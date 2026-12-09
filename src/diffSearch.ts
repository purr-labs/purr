// GET /api/pr/.../search — three search modes over one query parser.
// Every mode searches the scope the request names: diff modes the diff its
// view renders (changed lines, optionally nearby context), whole tree the
// tree at the scope's right side (via git grep). Validation and caps live
// here rather than in server.ts so they can be unit-tested without booting
// an HTTP server.

import * as git from "./git.ts";
import * as marks from "./marks.ts";
import * as review from "./review.ts";
import type { ResolvedScope } from "./scopeResolver.ts";
import type { DiffFile, SearchMode, SearchResponse, SearchResult, Side } from "@purr/api-types";
import {
  matchSpans,
  parseSearchQuery,
  queryProblem,
  type MatchSpan,
  type SearchQuery,
} from "@purr/search-query";
import { findUsesQuery } from "@purr/symbols";
import { grepPatternArgs, prefilterFor } from "./searchPrefilter.ts";

/** Thrown for a bad `q` (one `queryProblem` names), `mode`, or `ctx` — mapped to an HTTP 400. */
export class SearchQueryError extends Error {}

export const MAX_QUERY_LENGTH = 200;
export const MAX_RESULTS = 500;
export const DEFAULT_CONTEXT = 3;
export const MAX_CONTEXT = 50;

/** A validated, ready-to-run query: the parsed query and its JS matcher. */
export interface ParsedQuery {
  query: SearchQuery;
  /** First match span in `text`, or `null` if it doesn't match. */
  match: (text: string) => MatchSpan | null;
}

/**
 * Validates and compiles the `q` param in the shared query language
 * (`@purr/search-query`): case-insensitive substring by default, `/re/` a
 * case-sensitive regex, `/re/i` a case-insensitive one (this is a local
 * tool, so no ReDoS mitigation beyond the length cap).
 */
export const parseQuery = (raw: string | null): ParsedQuery => {
  if (raw === null || raw === "") throw new SearchQueryError("q is required");
  if (raw.length > MAX_QUERY_LENGTH) {
    throw new SearchQueryError(`q must be at most ${MAX_QUERY_LENGTH} characters`);
  }
  const problem = queryProblem(raw);
  if (problem?.kind === "invalid-regex") {
    throw new SearchQueryError(`invalid regex: ${problem.reason}`);
  }
  if (problem?.kind === "line-break") {
    throw new SearchQueryError("search matches one line at a time, so a line break never matches");
  }
  const query = parseSearchQuery(raw);
  return { query, match: (text) => matchSpans(query, text, 1)[0] ?? null };
};

/** Validates the `mode` param. */
export const parseMode = (raw: string | null): SearchMode => {
  if (raw !== "diff" && raw !== "context" && raw !== "repo") {
    throw new SearchQueryError("mode must be one of diff, context, repo");
  }
  return raw;
};

/** Validates the `ctx` param, defaulting when absent. */
export const parseCtx = (raw: string | null): number => {
  if (raw === null) return DEFAULT_CONTEXT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > MAX_CONTEXT) {
    throw new SearchQueryError(`ctx must be an integer between 0 and ${MAX_CONTEXT}`);
  }
  return value;
};

/** A validated search path: a file, or a folder matched at segment boundaries. */
export interface SearchPath {
  path: string;
  folder: boolean;
}

/**
 * Validates the `path` param. One trailing `/` marks a folder; a leading `/`
 * is dropped. Empty, `.` and `..` segments and NUL are rejected, so nothing
 * odd reaches a pathspec. Null or empty means "all files".
 */
export const parseSearchPath = (raw: string | null): SearchPath | null => {
  if (raw === null || raw === "") return null;
  const folder = raw.endsWith("/");
  const path = (folder ? raw.slice(0, -1) : raw).replace(/^\/+/, "");
  if (path === "" || path.includes("\0")) throw new SearchQueryError(`invalid path: ${raw}`);
  if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new SearchQueryError(`invalid path: ${raw}`);
  }
  return { path, folder };
};

/** Whether repo path `name` lies at `at`: equal, or under it when it's a folder. */
export const pathMatches = (name: string | null | undefined, at: SearchPath): boolean => {
  if (!name) return false;
  if (name === at.path) return true;
  return at.folder && name.startsWith(`${at.path}/`);
};

/**
 * Searches a parsed diff's lines. In `diff` mode only add/del lines are
 * candidates; in `context` mode, context lines within `ctx` positions of the
 * nearest add/del line in the same hunk are candidates too. Distance is
 * measured by position within the hunk's own line list — hunks are
 * contiguous, so that position distance agrees with "adjacent lines" in the
 * source, and (since the diff was fetched with `--unified=ctx` for this mode)
 * every context line in a hunk is already within `ctx` of some change.
 */
export const searchDiff = (
  files: DiffFile[],
  query: ParsedQuery,
  mode: "diff" | "context",
  ctx: number,
): SearchResult[] => {
  const results: SearchResult[] = [];
  for (const file of files) {
    const path = file.displayPath ?? file.path ?? file.oldPath ?? "";
    const oldPath =
      file.oldPath !== null && file.oldPath !== "" && file.oldPath !== path
        ? file.oldPath
        : undefined;
    for (const hunk of file.hunks) {
      const { lines } = hunk;
      const changeIndices = lines.flatMap((line, index) =>
        line.type === "add" || line.type === "del" ? [index] : [],
      );
      lines.forEach((line, index) => {
        const isChange = line.type === "add" || line.type === "del";
        if (!isChange) {
          if (line.type !== "context") return; // skip "meta" (\ No newline at end of file) rows
          if (mode !== "context") return;
          const withinDistance = changeIndices.some(
            (changeIndex) => Math.abs(changeIndex - index) <= ctx,
          );
          if (!withinDistance) return;
        }
        const span = query.match(line.text);
        if (!span) return;
        const side: Side = line.type === "del" ? "LEFT" : "RIGHT";
        const lineNumber = line.type === "del" ? line.oldNumber : line.newNumber;
        if (lineNumber === null) return;
        const blob = (line.type === "del" ? file.oldBlob : file.newBlob) || undefined;
        results.push({
          path,
          ...(line.type === "del" && oldPath !== undefined ? { oldPath } : {}),
          ...(blob !== undefined ? { blob } : {}),
          line: lineNumber,
          side,
          text: line.text,
          matchStart: span.start,
          matchEnd: span.end,
          kind: line.type === "add" || line.type === "del" ? line.type : "context",
        });
      });
    }
  }
  return results;
};

export interface RepoSearchScope {
  rev: string;
  dir?: string;
  paths?: readonly string[];
  signal?: AbortSignal;
}

/**
 * Searches the tree at `rev`. `git grep -F` streams the lines holding the
 * strings every match must contain (`prefilterFor`), and the JS matcher
 * decides which of them match — so a query means the same here as in every
 * other mode, whatever git and platform run it. The first `MAX_RESULTS`
 * matches are kept and the rest only counted, so memory stays flat however
 * many lines git grep returns.
 */
export const searchRepo = async (
  { query, match }: ParsedQuery,
  { rev, dir, paths, signal }: RepoSearchScope,
): Promise<{ results: SearchResult[]; total: number }> => {
  const results: SearchResult[] = [];
  let total = 0;
  await git.grepAtRev(
    rev,
    grepPatternArgs(prefilterFor(query)),
    (path, line, text) => {
      const span = match(text);
      if (span === null) return;
      total += 1;
      if (results.length < MAX_RESULTS) {
        results.push({
          path,
          line,
          text,
          matchStart: span.start,
          matchEnd: span.end,
          kind: "repo",
        });
      }
    },
    {
      // A case-sensitive regex is the only query git grep should match by case.
      ignoreCase: query.kind === "substring" || query.ignoreCase,
      ...(dir !== undefined ? { dir } : {}),
      ...(paths !== undefined ? { paths } : {}),
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return { results, total };
};

const ASCII_WORD_EDGES_RE = /^[A-Za-z0-9_](?:[\s\S]*[A-Za-z0-9_])?$/;

/**
 * Whole-tree prefilter for definition lookup (§4): runs `git grep -l -w <name>`
 * at `rev` using `prefilterFor` + `grepPatternArgs` so only files containing
 * the identifier as a word are inspected.
 */
export const grepFilesWithWord = async (
  name: string,
  { rev, dir, paths, signal }: RepoSearchScope,
): Promise<string[]> => {
  if (!name) return [];
  const patternArgs = grepPatternArgs(prefilterFor(parseSearchQuery(findUsesQuery(name))));
  return git.grepFilesAtRev(rev, patternArgs, {
    ignoreCase: false,
    wordRegexp: ASCII_WORD_EDGES_RE.test(name),
    ...(dir !== undefined ? { dir } : {}),
    ...(paths !== undefined ? { paths } : {}),
    ...(signal !== undefined ? { signal } : {}),
  });
};

/**
 * Where a search reads: the resolved scope's two sides and the diffs its view
 * renders. The server wires these from its caches (`searchSourcesFor`); tests
 * wire them from git directly.
 */
export interface SearchSources {
  left: string;
  right: string;
  dir?: string;
  /** The scope's diff as the view renders it; its add/del rows are what `diff` mode reads. */
  changedFiles: () => Promise<DiffFile[]>;
  /** The scope's diff at `-U<ctx>`, for `context` mode with a positive `ctx`. */
  contextFiles: (ctx: number) => Promise<DiffFile[]>;
  /** The paths of the scope's diff (each file's `path ?? oldPath`), for `inDiff`. */
  scopePaths: () => Promise<ReadonlySet<string>>;
  /** Resolves right-side blob oids for `paths` (for `repo` mode results). */
  blobsAtRight?: (paths: readonly string[]) => Promise<Record<string, string>>;
}

/**
 * Right-side blob oids for `paths`: the shown diff's new blobs first (no git
 * call for a changed file), then `git.blobsAt` for the rest. A failed lookup
 * leaves its paths out rather than failing the search.
 */
const blobsAtRightOf =
  (shown: () => Promise<DiffFile[]>, right: string, dir: string) =>
  async (paths: readonly string[]): Promise<Record<string, string>> => {
    if (paths.length === 0) return {};
    const files = await shown().catch((): DiffFile[] => []);
    const known: Record<string, string> = {};
    for (const file of files) {
      if (file.path && file.newBlob) known[file.path] = file.newBlob;
    }
    const missing = paths.filter((p) => !known[p]);
    if (missing.length === 0) return known;
    const fromGit = await git
      .blobsAt(right, missing, dir)
      .catch((): Record<string, string> => ({}));
    return { ...known, ...fromGit };
  };

/**
 * The view's own diffs for `resolved`: changed lines read the cached
 * whole-scope load coverage uses (with `ws`, its hidden overlay); context
 * reads GET diff's whole-scope producer at `-U<ctx>`; membership reads the
 * "shown" load, whose file set the hidden overlay keeps (a whitespace-only
 * file is still listed by the view). A load answering `cached: false` still
 * carries valid files; search uses them.
 */
export const searchSourcesFor = (
  session: review.Session,
  resolved: ResolvedScope,
  ws: boolean,
): SearchSources => {
  const revs = { base: resolved.left, head: resolved.right };
  // Loads the whole-scope diff for `mode`. An uncached load with an empty
  // file list means git diff failed (a successful empty diff is cached, and an
  // uncached load with files only means the blob lookup was incomplete, and
  // those files are valid).
  const load = async (mode: "shown" | "hidden") => {
    const l = await marks.scopeDiffLoad(session, revs, mode);
    if (!l.cached && l.files.length === 0) throw new Error("git diff failed");
    return l.files;
  };
  return {
    left: resolved.left,
    right: resolved.right,
    dir: session.dir,
    changedFiles: async () => load(ws ? "hidden" : "shown"),
    contextFiles: async (ctx) =>
      (await review.diffFor(session, { scope: resolved, context: ctx, ignoreWhitespace: ws }))
        .files,
    scopePaths: async () => scopePathsOf(await load("shown")),
    blobsAtRight: blobsAtRightOf(() => load("shown"), resolved.right, session.dir),
  };
};

/**
 * A commit's search sources: the diffs the commit view renders (`commitDiffFor`
 * against `parent`, the first parent when absent, the empty tree for a root),
 * so a commit searches what its view shows. `oid` is a resolved commit. A
 * `parent` that names no parent of `oid` rejects with `UnknownParentError`.
 * Each whitespace mode's diff loads at most once per search.
 */
export const commitSearchSourcesFor = async (
  dir: string,
  oid: string,
  { ws, parent: requested }: { ws: boolean; parent?: string | null },
): Promise<SearchSources> => {
  const { parent } = await review.commitParentFor(dir, oid, requested);
  const diffOf = async (options: { context?: number; ignoreWhitespace: boolean }) =>
    (await review.commitDiffFor(dir, oid, { ...options, parent })).files;
  let shownLoad: Promise<DiffFile[]> | undefined;
  let hiddenLoad: Promise<DiffFile[]> | undefined;
  const shown = (): Promise<DiffFile[]> => (shownLoad ??= diffOf({ ignoreWhitespace: false }));
  const hidden = (): Promise<DiffFile[]> => (hiddenLoad ??= diffOf({ ignoreWhitespace: true }));
  return {
    left: parent ?? git.EMPTY_TREE_SHA,
    right: oid,
    dir,
    changedFiles: ws ? hidden : shown,
    contextFiles: (ctx) => diffOf({ context: ctx, ignoreWhitespace: ws }),
    scopePaths: async () => scopePathsOf(await shown()),
    blobsAtRight: blobsAtRightOf(shown, oid, dir),
  };
};

export interface SearchOptions {
  q: string | null;
  mode: string | null;
  ctx: string | null;
  path: string | null;
}

/** Each file's added line numbers (new side), by the file's new path. */
export const addedLinesOf = (files: readonly DiffFile[]): Map<string, Set<number>> => {
  const added = new Map<string, Set<number>>();
  for (const file of files) {
    if (!file.path) continue;
    const lines = new Set<number>();
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.type === "add" && line.newNumber !== null) lines.add(line.newNumber);
      }
    }
    if (lines.size > 0) added.set(file.path, lines);
  }
  return added;
};

/** The paths a diff lists (each file's `path ?? oldPath`): what `inDiff` asks about. */
export const scopePathsOf = (files: readonly DiffFile[]): Set<string> =>
  new Set(
    files.flatMap((f) => {
      const name = f.path ?? f.oldPath;
      return name ? [name] : [];
    }),
  );

const withinPath = (files: DiffFile[], at: SearchPath | null): DiffFile[] =>
  at === null ? files : files.filter((f) => pathMatches(f.path, at) || pathMatches(f.oldPath, at));

const capped = (results: SearchResult[], revs: SearchResponse["revs"]): SearchResponse => ({
  results: results.slice(0, MAX_RESULTS),
  total: results.length,
  revs,
});

/** Runs a validated search and caps the results, counting them all. `signal` stops a whole-tree grep. */
export const runSearch = async (
  sources: SearchSources,
  { q, mode, ctx, path }: SearchOptions,
  signal?: AbortSignal,
): Promise<SearchResponse> => {
  const query = parseQuery(q);
  const parsedMode = parseMode(mode);
  const parsedCtx = parseCtx(ctx);
  const at = parseSearchPath(path);
  const revs = { left: sources.left, right: sources.right };

  if (parsedMode === "repo") {
    const [{ results, total }, inScope, addedLines] = await Promise.all([
      searchRepo(query, {
        rev: sources.right,
        ...(sources.dir !== undefined ? { dir: sources.dir } : {}),
        ...(at ? { paths: [at.path] } : {}),
        ...(signal !== undefined ? { signal } : {}),
      }),
      sources.scopePaths(),
      // Which matches the diff adds; without the diff, none are marked.
      sources
        .changedFiles()
        .then(addedLinesOf)
        .catch(() => new Map<string, Set<number>>()),
    ]);
    const uniquePaths = [...new Set(results.map((r) => r.path))];
    const blobs: Record<string, string> =
      uniquePaths.length === 0
        ? {}
        : sources.blobsAtRight
          ? await sources.blobsAtRight(uniquePaths).catch((): Record<string, string> => ({}))
          : sources.dir
            ? await git
                .blobsAt(sources.right, uniquePaths, sources.dir)
                .catch((): Record<string, string> => ({}))
            : {};
    return {
      results: results.map((r) => {
        const blob = blobs[r.path];
        return {
          ...r,
          ...(blob ? { blob } : {}),
          inDiff: inScope.has(r.path),
          ...(addedLines.get(r.path)?.has(r.line) ? { added: true } : {}),
        };
      }),
      total,
      revs,
    };
  }

  // A zero radius needs exactly the changed rows: those of the changed-lines
  // load (a positive context), never a `-U0` diff, whose edit script can
  // place a change elsewhere (design 2026-12-09 §4.1).
  const files =
    parsedMode === "context" && parsedCtx > 0
      ? await sources.contextFiles(parsedCtx)
      : await sources.changedFiles();
  return capped(searchDiff(withinPath(files, at), query, parsedMode, parsedCtx), revs);
};
