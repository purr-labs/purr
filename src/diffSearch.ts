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

/** Thrown for a bad `q`, `mode`, or `ctx`, or an invalid repo-mode regex — mapped to an HTTP 400. */
export class SearchQueryError extends Error {}

export const MAX_QUERY_LENGTH = 200;
export const MAX_RESULTS = 500;
export const DEFAULT_CONTEXT = 3;
export const MAX_CONTEXT = 50;

/** A query wrapped like `/this/` or `/this/i` is a regex; anything else is a substring. */
const REGEX_WRAP = /^\/(.*)\/(i?)$/s;

interface MatchSpan {
  start: number;
  end: number;
}

/** A validated, ready-to-run query: a JS matcher plus the raw pattern for `git grep`. */
export interface ParsedQuery {
  isRegex: boolean;
  ignoreCase: boolean;
  /** The pattern text as `git grep` should see it — unwrapped, no case flag (grep gets `-i` separately when ignoreCase is true). */
  pattern: string;
  /** First match span in `text`, honoring `ignoreCase`, or `null` if it doesn't match. */
  match: (text: string) => MatchSpan | null;
}

/**
 * Validates and compiles the `q` param. Case-insensitive substring by default;
 * `/like this/` is treated as a case-sensitive regex, and `/like this/i` as
 * case-insensitive, validated by attempting to construct it (this is a local
 * tool, so no ReDoS mitigation beyond the length cap).
 */
export const parseQuery = (raw: string | null): ParsedQuery => {
  if (raw === null || raw === "") throw new SearchQueryError("q is required");
  if (raw.length > MAX_QUERY_LENGTH) {
    throw new SearchQueryError(`q must be at most ${MAX_QUERY_LENGTH} characters`);
  }
  const wrapped = REGEX_WRAP.exec(raw);
  if (wrapped) {
    const pattern = wrapped[1] ?? "";
    const ignoreCase = wrapped[2] === "i";
    let compiled: RegExp;
    try {
      compiled = new RegExp(pattern, ignoreCase ? "i" : "");
    } catch (error) {
      throw new SearchQueryError(
        `invalid regex: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return {
      isRegex: true,
      ignoreCase,
      pattern,
      match: (text) => {
        const found = compiled.exec(text);
        return found ? { start: found.index, end: found.index + found[0].length } : null;
      },
    };
  }
  const needle = raw.toLowerCase();
  return {
    isRegex: false,
    ignoreCase: true,
    pattern: raw,
    match: (text) => {
      const index = text.toLowerCase().indexOf(needle);
      return index === -1 ? null : { start: index, end: index + raw.length };
    },
  };
};

/**
 * PCRE-style shorthand classes JS regex supports that POSIX ERE (what
 * `git grep -E` speaks) does not. This is NOT merely "unsupported and
 * rejected" — glibc's ERE engine treats an unrecognized `\<letter>` as that
 * letter with its backslash simply dropped (`\d` becomes a literal `d`), so
 * an untranslated `/\d+/` doesn't error in repo mode; it silently searches
 * for the letter "d" and returns different, wrong results with no error at
 * all. Translating these before they ever reach `git grep` is the only way
 * repo-mode search means the same thing `/\d+/` means in `diff`/`context`
 * mode (which run through JS `RegExp` directly, untouched).
 */
const ERE_TRANSLATIONS: Readonly<Record<string, string>> = {
  d: "[0-9]",
  D: "[^0-9]",
  w: "[A-Za-z0-9_]",
  W: "[^A-Za-z0-9_]",
  s: "[[:space:]]",
  S: "[^[:space:]]",
};

/**
 * Rewrites `\d`/`\D`/`\w`/`\W`/`\s`/`\S` into their POSIX ERE bracket-class
 * equivalents; every other escape (`\.`, `\(`, `\\`, …) passes through
 * unchanged. Scans in escape PAIRS — a backslash always consumes exactly the
 * next character — so a literal double backslash (`\\d`, meaning "a literal
 * backslash, then d") is handled correctly: the first pair is `\\` (kept as
 * `\\`, since `\` isn't in the translation table), then `d` is emitted on
 * its own, untranslated. Regex features PCRE has that ERE has no equivalent
 * for at all (lookaheads, `\b`, backreferences, named groups…) are left for
 * `git grep` itself to reject — `searchRepo` turns that failure into a
 * `SearchQueryError` naming POSIX ERE, rather than a silent wrong answer.
 */
export const toEreCompatible = (pattern: string): string => {
  let result = "";
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i];
    if (char === "\\" && i + 1 < pattern.length) {
      const next = pattern[i + 1] ?? "";
      result += ERE_TRANSLATIONS[next] ?? `\\${next}`;
      i += 2;
      continue;
    }
    result += char;
    i += 1;
  }
  return result;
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
}

/** Runs `git grep` at `rev`, mapping its `-z --null` records into results. */
export const searchRepo = async (
  query: ParsedQuery,
  { rev, dir, paths }: RepoSearchScope,
): Promise<SearchResult[]> => {
  // `query.pattern` is JS-regex syntax (already validated by `parseQuery` via
  // `RegExp`); `git grep -E` speaks POSIX ERE, so it's translated on the way
  // in — never on `query.match`, which still highlights using the original
  // JS semantics.
  const pattern = query.isRegex ? toEreCompatible(query.pattern) : query.pattern;
  const result = await git.grepAtRev(rev, pattern, {
    regex: query.isRegex,
    ignoreCase: query.ignoreCase,
    dir,
    paths,
  });
  if (result.status !== 0 && result.status !== 1) {
    const detail = (result.stderr || "git grep failed").trim();
    throw new SearchQueryError(
      query.isRegex
        ? `invalid regex for repo-mode search (git grep uses POSIX ERE, not JS regex): ${detail}`
        : detail,
    );
  }
  const prefix = `${rev}:`;
  const results: SearchResult[] = [];
  for (const record of result.stdout.split("\n")) {
    if (!record.startsWith(prefix)) continue;
    const [pathPart, linePart, ...textParts] = record.slice(prefix.length).split("\0");
    if (pathPart === undefined || linePart === undefined) continue;
    const text = textParts.join("\0");
    const line = Number(linePart);
    if (!Number.isInteger(line)) continue;
    const span = query.match(text);
    results.push({
      path: pathPart,
      line,
      text,
      matchStart: span?.start,
      matchEnd: span?.end,
      kind: "repo",
    });
  }
  return results;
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
    blobsAtRight: async (paths) => {
      if (paths.length === 0) return {};
      const shown = await load("shown").catch(() => []);
      const known: Record<string, string> = {};
      for (const file of shown) {
        if (file.path && file.newBlob) known[file.path] = file.newBlob;
      }
      const missing = paths.filter((p) => !known[p]);
      if (missing.length === 0) return known;
      const fromGit = await git
        .blobsAt(resolved.right, missing, session.dir)
        .catch((): Record<string, string> => ({}));
      return { ...known, ...fromGit };
    },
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
  truncated: results.length > MAX_RESULTS,
  revs,
});

/** Runs a validated search and caps the results, flagging truncation. */
export const runSearch = async (
  sources: SearchSources,
  { q, mode, ctx, path }: SearchOptions,
): Promise<SearchResponse> => {
  const query = parseQuery(q);
  const parsedMode = parseMode(mode);
  const parsedCtx = parseCtx(ctx);
  const at = parseSearchPath(path);
  const revs = { left: sources.left, right: sources.right };

  if (parsedMode === "repo") {
    const [results, inScope, addedLines] = await Promise.all([
      searchRepo(query, {
        rev: sources.right,
        dir: sources.dir,
        paths: at ? [at.path] : undefined,
      }),
      sources.scopePaths(),
      // Which matches the diff adds; without the diff, none are marked.
      sources
        .changedFiles()
        .then(addedLinesOf)
        .catch(() => new Map<string, Set<number>>()),
    ]);
    const sliced = results.slice(0, MAX_RESULTS);
    const uniquePaths = [...new Set(sliced.map((r) => r.path))];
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
      results: sliced.map((r) => {
        const blob = blobs[r.path];
        return {
          ...r,
          ...(blob ? { blob } : {}),
          inDiff: inScope.has(r.path),
          ...(addedLines.get(r.path)?.has(r.line) ? { added: true } : {}),
        };
      }),
      truncated: results.length > MAX_RESULTS,
      revs,
    };
  }

  const files =
    parsedMode === "context" ? await sources.contextFiles(parsedCtx) : await sources.changedFiles();
  return capped(searchDiff(withinPath(files, at), query, parsedMode, parsedCtx), revs);
};
