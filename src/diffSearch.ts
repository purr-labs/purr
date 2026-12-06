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
import {
  regexSearchService,
  SearchTimedOutError,
  type RegexSearchService,
} from "./regexSearchService.ts";

/** Thrown for a bad `q` (one `queryProblem` names), `mode`, or `ctx` — mapped to an HTTP 400. */
export class SearchQueryError extends Error {}

export const MAX_QUERY_LENGTH = 200;
export const MAX_RESULTS = 500;
/** Lines matched per batch, and the characters they may hold: what one worker round trip carries. */
const BATCH_LINES = 1000;
const BATCH_CHARS = 1 << 20;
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
 * case-sensitive regex, `/re/i` a case-insensitive one. A regex query runs
 * in a worker against a deadline (`runSearch`), since a pattern can backtrack
 * for as long as it likes.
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

/**
 * The first match in each of `texts` (null where none), in order: at once on the event
 * loop for a plain-text query, from the regex worker for a regex one. A regex search past
 * its deadline rejects with `SearchTimedOutError`.
 */
export type MatchBatch = (
  texts: readonly string[],
) => (MatchSpan | null)[] | Promise<(MatchSpan | null)[]>;

const matchInline =
  ({ match }: ParsedQuery): MatchBatch =>
  (texts) =>
    texts.map(match);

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
  for (const candidate of diffCandidates(files, mode, ctx)) {
    const span = query.match(candidate.text);
    if (span) results.push(withSpan(candidate, span));
  }
  return results;
};

/** A line a search may match, as its result reads but for the match's span. */
type Candidate = Omit<SearchResult, "matchStart" | "matchEnd">;

const withSpan = (candidate: Candidate, span: MatchSpan): SearchResult => ({
  ...candidate,
  matchStart: span.start,
  matchEnd: span.end,
});

/** The lines of a diff `searchDiff` matches against, in order, one at a time. */
function* diffCandidates(
  files: DiffFile[],
  mode: "diff" | "context",
  ctx: number,
): Generator<Candidate> {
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
      for (const [index, line] of lines.entries()) {
        const isChange = line.type === "add" || line.type === "del";
        if (!isChange) {
          if (line.type !== "context") continue; // skip "meta" (\ No newline at end of file) rows
          if (mode !== "context") continue;
          const withinDistance = changeIndices.some(
            (changeIndex) => Math.abs(changeIndex - index) <= ctx,
          );
          if (!withinDistance) continue;
        }
        const side: Side = line.type === "del" ? "LEFT" : "RIGHT";
        const lineNumber = line.type === "del" ? line.oldNumber : line.newNumber;
        if (lineNumber === null) continue;
        const blob = (line.type === "del" ? file.oldBlob : file.newBlob) || undefined;
        yield {
          path,
          ...(line.type === "del" && oldPath !== undefined ? { oldPath } : {}),
          ...(blob !== undefined ? { blob } : {}),
          line: lineNumber,
          side,
          text: line.text,
          kind: line.type === "add" || line.type === "del" ? line.type : "context",
        };
      }
    }
  }
}

/**
 * Matches `candidates` a batch at a time, keeping the first `MAX_RESULTS` matches and
 * counting the rest. Past a regex search's deadline it keeps what it matched before,
 * the batch cut off included, and says so (`timedOut`).
 */
const matchCandidates = async (
  candidates: Iterable<Candidate>,
  matchBatch: MatchBatch,
): Promise<{ results: SearchResult[]; total: number; timedOut: boolean }> => {
  const results: SearchResult[] = [];
  let total = 0;
  const record = (batch: readonly Candidate[], spans: readonly (MatchSpan | null)[]): void => {
    batch.forEach((candidate, index) => {
      const span = spans[index];
      if (!span) return;
      total += 1;
      if (results.length < MAX_RESULTS) results.push(withSpan(candidate, span));
    });
  };
  let batch: Candidate[] = [];
  let chars = 0;
  const flush = async (): Promise<void> => {
    const lines = batch;
    batch = [];
    chars = 0;
    try {
      record(lines, await matchBatch(lines.map((candidate) => candidate.text)));
    } catch (error) {
      if (error instanceof SearchTimedOutError) record(lines, error.found);
      throw error;
    }
  };
  try {
    for (const candidate of candidates) {
      batch.push(candidate);
      chars += candidate.text.length;
      if (batch.length >= BATCH_LINES || chars >= BATCH_CHARS) await flush();
    }
    if (batch.length > 0) await flush();
  } catch (error) {
    if (error instanceof SearchTimedOutError) return { results, total, timedOut: true };
    throw error;
  }
  return { results, total, timedOut: false };
};

export interface RepoSearchScope {
  rev: string;
  dir?: string;
  paths?: readonly string[];
  signal?: AbortSignal;
  /** How lines are matched; the query's own matcher, on the event loop, by default. */
  matchBatch?: MatchBatch;
}

/**
 * Searches the tree at `rev`. `git grep -F` streams the lines holding the
 * strings every match must contain (`prefilterFor`), and the JS matcher
 * decides which of them match — so a query means the same here as in every
 * other mode, whatever git and platform run it. The first `MAX_RESULTS`
 * matches are kept and the rest only counted, so memory stays flat however
 * many lines git grep returns. Lines are matched a batch at a time, git's
 * output waiting while one is. Past a regex search's deadline (its matcher's
 * `signal`, passed as `signal`) git is stopped and what was matched is kept
 * (`timedOut`).
 */
export const searchRepo = async (
  parsed: ParsedQuery,
  { rev, dir, paths, signal, matchBatch = matchInline(parsed) }: RepoSearchScope,
): Promise<{ results: SearchResult[]; total: number; timedOut?: true }> => {
  const { query } = parsed;
  const results: SearchResult[] = [];
  let total = 0;
  let batch: { path: string; line: number; text: string }[] = [];
  let batchChars = 0;
  const record = (
    lines: readonly { path: string; line: number; text: string }[],
    spans: readonly (MatchSpan | null)[],
  ): void => {
    lines.forEach(({ path, line, text }, index) => {
      const span = spans[index];
      if (!span) return;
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
    });
  };
  const flush = (): Promise<void> | undefined => {
    const lines = batch;
    batch = [];
    batchChars = 0;
    const spans = matchBatch(lines.map((l) => l.text));
    if (spans instanceof Promise) {
      return spans.then(
        (found) => record(lines, found),
        (error: unknown) => {
          // The batch cut off keeps what it matched.
          if (error instanceof SearchTimedOutError) record(lines, error.found);
          throw error;
        },
      );
    }
    record(lines, spans);
    return undefined;
  };
  try {
    await git.grepAtRev(
      rev,
      grepPatternArgs(prefilterFor(query)),
      (path, line, text) => {
        batch.push({ path, line, text });
        batchChars += text.length;
        return batch.length >= BATCH_LINES || batchChars >= BATCH_CHARS ? flush() : undefined;
      },
      {
        // A case-sensitive regex is the only query git grep should match by case.
        ignoreCase: query.kind === "substring" || query.ignoreCase,
        ...(dir !== undefined ? { dir } : {}),
        ...(paths !== undefined ? { paths } : {}),
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    if (batch.length > 0) await flush();
  } catch (error) {
    if (error instanceof SearchTimedOutError) return { results, total, timedOut: true };
    throw error;
  }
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
  /** The scope's diff at `-U<ctx>`, for `context` mode. */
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

/**
 * Runs a validated search and caps the results, counting them all. `signal` stops it,
 * the whole-tree grep included. A regex query is matched by `regex`'s worker against a
 * deadline counted from its first line (loading the diff it searches is the view's cost,
 * not the regex's), and past it answers with what it found (`timedOut`).
 */
export const runSearch = async (
  sources: SearchSources,
  options: SearchOptions,
  signal?: AbortSignal,
  regex: RegexSearchService = regexSearchService(),
): Promise<SearchResponse> => {
  const query = parseQuery(options.q);
  const parsedMode = parseMode(options.mode);
  const parsedCtx = parseCtx(options.ctx);
  const at = parseSearchPath(options.path);
  const revs = { left: sources.left, right: sources.right };
  // Matching, with the signal that stops whatever feeds it: a regex query's matcher's,
  // which aborts at its deadline too.
  const matching = async <T>(
    run: (matchBatch: MatchBatch, signal: AbortSignal | undefined) => Promise<T>,
  ): Promise<T> => {
    if (query.query.kind !== "regex") return run(matchInline(query), signal);
    const matcher = regex.open(options.q!, signal);
    try {
      return await run((texts) => matcher.match(texts), matcher.signal);
    } finally {
      matcher.close();
    }
  };

  if (parsedMode === "repo") {
    const [{ results, total, timedOut }, inScope, addedLines] = await Promise.all([
      matching((matchBatch, searchSignal) =>
        searchRepo(query, {
          matchBatch,
          rev: sources.right,
          ...(sources.dir !== undefined ? { dir: sources.dir } : {}),
          ...(at ? { paths: [at.path] } : {}),
          ...(searchSignal !== undefined ? { signal: searchSignal } : {}),
        }),
      ),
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
      ...(timedOut ? { timedOut } : {}),
    };
  }

  const files =
    parsedMode === "context" ? await sources.contextFiles(parsedCtx) : await sources.changedFiles();
  const { results, total, timedOut } = await matching((matchBatch) =>
    matchCandidates(diffCandidates(withinPath(files, at), parsedMode, parsedCtx), matchBatch),
  );
  return { results, total, revs, ...(timedOut ? { timedOut: true } : {}) };
};
