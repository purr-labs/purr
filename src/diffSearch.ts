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
  literalPathPattern,
  matchSpans,
  MAX_QUERY_LENGTH,
  parseSearchQuery,
  plainQuery,
  queryProblem,
  type MatchSpan,
  type SearchQuery,
  type SearchQuerySpec,
} from "@purr/search-query";
import { findUsesQuery } from "@purr/symbols";
import { parsePathFilter, type PathFilter } from "./pathFilter.ts";
import { grepIgnoresCase, grepPatternArgs, prefilterFor } from "./searchPrefilter.ts";
import {
  regexSearchService,
  SearchTimedOutError,
  type RegexSearchService,
} from "./regexSearchService.ts";

/** Thrown for a bad `q` (one `queryProblem` names), `mode`, `ctx`, or file filter — mapped to an HTTP 400. */
export class SearchQueryError extends Error {}

export const MAX_RESULTS = 500;
/** Lines matched per batch, and the characters they may hold: what one worker round trip carries. */
const BATCH_LINES = 1000;
const BATCH_CHARS = 1 << 20;
export const DEFAULT_CONTEXT = 3;
export const MAX_CONTEXT = 50;

/** A validated query: as asked, and as the shared query language reads it. */
export interface ParsedQuery {
  spec: SearchQuerySpec;
  query: SearchQuery;
}

/**
 * Validates and compiles a query in the shared query language
 * (`@purr/search-query`); a string, as the `q` param is, has every option
 * off. Lines are matched against it through `openMatching`.
 */
export const parseQuery = (query: string | SearchQuerySpec | null): ParsedQuery => {
  const spec = typeof query === "string" ? plainQuery(query) : query;
  if (spec === null || spec.text === "") throw new SearchQueryError("q is required");
  if (spec.text.length > MAX_QUERY_LENGTH) {
    throw new SearchQueryError(`q must be at most ${MAX_QUERY_LENGTH} characters`);
  }
  const problem = queryProblem(spec);
  if (problem?.kind === "invalid-regex") {
    throw new SearchQueryError(`invalid regex: ${problem.reason}`);
  }
  if (problem?.kind === "line-break") {
    throw new SearchQueryError("search matches one line at a time, so a line break never matches");
  }
  return { spec, query: parseSearchQuery(spec) };
};

/** How one search's lines are matched against its query (`openMatching`). */
export interface Matching {
  /**
   * The first match in each of `texts` (null where none), in order. Past a regex search's
   * deadline it rejects with `SearchTimedOutError`, carrying what it matched of the batch.
   */
  match(texts: readonly string[]): (MatchSpan | null)[] | Promise<(MatchSpan | null)[]>;
  /** Aborts when the search must stop feeding it: the search's own signal, or the deadline. */
  readonly signal: AbortSignal | undefined;
  /** Done matching. */
  close(): void;
}

/**
 * The one way a search matches lines. A plain-text query matches in linear time, on the
 * event loop. A regex one can backtrack for as long as it likes, so it is matched in
 * `regex`'s worker against a deadline from now; the matcher's signal aborts at it.
 */
export const openMatching = (
  { spec, query }: ParsedQuery,
  signal?: AbortSignal,
  regex: RegexSearchService = regexSearchService(),
): Matching => {
  if (query.kind === "regex") {
    const matcher = regex.open(spec, signal);
    return {
      match: (texts) => matcher.match(texts),
      signal: matcher.signal,
      close: () => matcher.close(),
    };
  }
  return {
    match: (texts) => texts.map((text) => matchSpans(query, text, 1)[0] ?? null),
    signal,
    close: () => {},
  };
};

/**
 * Matches `lines` a batch at a time, keeping the first `MAX_RESULTS` matches as results and
 * counting the rest. Past a regex search's deadline it keeps what it matched, the batch cut
 * off included, and says so (`timedOut`); the lines not read yet are left, which stops
 * their source.
 */
const collectMatches = async <L extends { text: string }>(
  lines: Iterable<L> | AsyncIterable<L>,
  matching: Matching,
  toResult: (line: L, span: MatchSpan) => SearchResult,
): Promise<{ results: SearchResult[]; total: number; timedOut: boolean }> => {
  const results: SearchResult[] = [];
  let total = 0;
  const record = (batch: readonly L[], spans: readonly (MatchSpan | null)[]): void => {
    batch.forEach((line, index) => {
      const span = spans[index];
      if (!span) return;
      total += 1;
      if (results.length < MAX_RESULTS) results.push(toResult(line, span));
    });
  };
  let batch: L[] = [];
  let chars = 0;
  const flush = async (): Promise<void> => {
    const pending = batch;
    batch = [];
    chars = 0;
    try {
      record(pending, await matching.match(pending.map((line) => line.text)));
    } catch (error) {
      if (error instanceof SearchTimedOutError) record(pending, error.found);
      throw error;
    }
  };
  // Plain text never looks at the signal, and no lines never reach the matcher, so the
  // consumer checks it itself: a search abandoned before or between batches stops there.
  try {
    matching.signal?.throwIfAborted();
    for await (const line of lines) {
      batch.push(line);
      chars += line.text.length;
      if (batch.length >= BATCH_LINES || chars >= BATCH_CHARS) {
        await flush();
        matching.signal?.throwIfAborted();
      }
    }
    if (batch.length > 0) await flush();
    matching.signal?.throwIfAborted();
  } catch (error) {
    if (error instanceof SearchTimedOutError) return { results, total, timedOut: true };
    throw error;
  }
  return { results, total, timedOut: false };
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
  matching: Matching,
  mode: "diff" | "context",
  ctx: number,
): Promise<{ results: SearchResult[]; total: number; timedOut: boolean }> =>
  collectMatches(diffCandidates(files, mode, ctx), matching, withSpan);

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

/** The files a whole-tree search reads: those `filter` takes, by their names on both sides. */
export interface RepoFileFilter {
  filter: PathFilter;
  /** Each changed file's old name, by its path at the searched rev (`scopePathsOf`). */
  oldPaths: ReadonlyMap<string, string | null>;
}

/** The records of the files `files` takes. A file's records come together, so each is asked about once. */
async function* recordsWithin(
  records: AsyncIterable<git.GrepRecord>,
  { filter, oldPaths }: RepoFileFilter,
): AsyncGenerator<git.GrepRecord> {
  let path: string | undefined;
  let taken = false;
  for await (const record of records) {
    if (record.path !== path) {
      path = record.path;
      taken = filter.matches([path, oldPaths.get(path)]);
    }
    if (taken) yield record;
  }
}

/** The most characters of paths put on git's command line; Windows allows 32,767 in all. */
const MAX_NARROWING_CHARS = 8000;

/**
 * Whether git finds `path` as we write it. Not with a NUL, which no argument holds; nor with
 * U+FFFD, which stands for bytes that aren't UTF-8; nor decomposed, since git on macOS may
 * compose its arguments.
 */
const isGitArgument = (path: string): boolean =>
  !/[\0\uFFFD]/.test(path) && path === path.normalize("NFC");

/**
 * Paths holding every file `files` takes, to spare git the rest of the tree: an Include of
 * literal paths, and the names now of files it takes by their old one. Undefined when it
 * isn't that, or git can't be given them. The records are still filtered.
 */
const narrowingPaths = ({ filter, oldPaths }: RepoFileFilter): string[] | undefined => {
  if (filter.literalPaths === null) return undefined;
  const renamed = [...oldPaths].flatMap(([path, oldPath]) =>
    !filter.matches([path]) && filter.matches([path, oldPath]) ? [path] : [],
  );
  const paths = [...new Set([...filter.literalPaths, ...renamed])];
  const chars = paths.reduce((sum, path) => sum + git.literalPathspec(path).length + 1, 0);
  return chars <= MAX_NARROWING_CHARS && paths.every(isGitArgument) ? paths : undefined;
};

export interface RepoSearchScope {
  rev: string;
  dir?: string;
  paths?: readonly string[];
  signal?: AbortSignal;
}

/**
 * Searches the tree at `rev`. `git grep -F` streams the lines holding the
 * strings every match must contain (`prefilterFor`), and `matching` decides
 * which of them match — so a query means the same here as in every other
 * mode, whatever git and platform run it. git's output waits while a batch is
 * matched, and git stops with the matching's signal (a regex search's
 * deadline included). Lines of files `files` leaves out are never matched.
 */
export const searchRepo = (
  { query }: ParsedQuery,
  matching: Matching,
  { rev, dir, files }: { rev: string; dir?: string; files?: RepoFileFilter },
): Promise<{ results: SearchResult[]; total: number; timedOut: boolean }> => {
  const paths = files && narrowingPaths(files);
  const records = git.grepRecordsAtRev(rev, grepPatternArgs(prefilterFor(query)), {
    ignoreCase: grepIgnoresCase(query),
    ...(dir !== undefined ? { dir } : {}),
    ...(paths !== undefined ? { paths } : {}),
    ...(matching.signal !== undefined ? { signal: matching.signal } : {}),
  });
  return collectMatches(
    files === undefined ? records : recordsWithin(records, files),
    matching,
    ({ path, line, text }, span): SearchResult => ({
      path,
      line,
      text,
      matchStart: span.start,
      matchEnd: span.end,
      kind: "repo",
    }),
  );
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
  /** The files of the scope's diff, as `scopePathsOf` reads them. */
  scopePaths: () => Promise<ReadonlyMap<string, string | null>>;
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
  // Loads the whole-scope diff for `mode`, failing when git diff did.
  const load = async (mode: "shown" | "hidden") => {
    const l = await marks.scopeDiffLoad(session, revs, mode);
    if (marks.scopeDiffFailed(l)) throw new Error("git diff failed");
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
  /** One file or folder (`parseSearchPath`), read as the Include that means exactly it. */
  path: string | null;
  /** Files to include and exclude, as comma-separated patterns; `path` replaces `include`. */
  include?: string | null;
  exclude?: string | null;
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

/**
 * The paths a diff lists (each file's `path ?? oldPath`), which `inDiff` asks about, each
 * with the file's old name: a file filter reads both names of a rename.
 */
export const scopePathsOf = (files: readonly DiffFile[]): Map<string, string | null> =>
  new Map(
    files.flatMap((f): [string, string | null][] => {
      const name = f.path ?? f.oldPath;
      return name ? [[name, f.oldPath]] : [];
    }),
  );

/**
 * Runs a validated search and caps the results, counting them all. `signal` stops it,
 * the whole-tree grep included. Lines are matched through `openMatching`: a regex query in
 * `regex`'s worker against a deadline counted from its first line (loading the diff it
 * searches is the view's cost, not the regex's), and past it the search answers with what
 * it found (`timedOut`).
 */
export const runSearch = async (
  sources: SearchSources,
  options: SearchOptions,
  signal?: AbortSignal,
  regex: RegexSearchService = regexSearchService(),
): Promise<SearchResponse> => {
  const parsed = parseQuery(options.q);
  const parsedMode = parseMode(options.mode);
  const parsedCtx = parseCtx(options.ctx);
  const at = parseSearchPath(options.path);
  const filter = parsePathFilter(
    at ? literalPathPattern(at.folder ? `${at.path}/` : at.path) : (options.include ?? null),
    options.exclude ?? null,
  );
  const revs = { left: sources.left, right: sources.right };
  const matched = async (
    search: (matching: Matching) => Promise<{
      results: SearchResult[];
      total: number;
      timedOut: boolean;
    }>,
  ) => {
    const matching = openMatching(parsed, signal, regex);
    try {
      return await search(matching);
    } finally {
      matching.close();
    }
  };

  if (parsedMode === "repo") {
    // Loaded before the matching opens: its deadline is for the lines, not for the diff.
    const files = filter ? { filter, oldPaths: await sources.scopePaths() } : undefined;
    const [{ results, total, timedOut }, inScope, addedLines] = await Promise.all([
      matched((matching) =>
        searchRepo(parsed, matching, {
          rev: sources.right,
          ...(sources.dir !== undefined ? { dir: sources.dir } : {}),
          ...(files ? { files } : {}),
        }),
      ),
      files?.oldPaths ?? sources.scopePaths(),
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
    // The blob lookup is the last read: a search abandoned during it answers nothing.
    signal?.throwIfAborted();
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
      ...(timedOut ? { timedOut: true as const } : {}),
    };
  }

  // A zero radius needs exactly the changed rows: those of the changed-lines
  // load (a positive context), never a `-U0` diff, whose edit script can
  // place a change elsewhere (design 2026-12-09 §4.1).
  const all =
    parsedMode === "context" && parsedCtx > 0
      ? await sources.contextFiles(parsedCtx)
      : await sources.changedFiles();
  const files = filter ? all.filter((f) => filter.matches([f.path, f.oldPath])) : all;
  const { results, total, timedOut } = await matched((matching) =>
    searchDiff(files, matching, parsedMode, parsedCtx),
  );
  return { results, total, revs, ...(timedOut ? { timedOut: true as const } : {}) };
};
