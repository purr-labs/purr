// GET /api/pr/.../search — three search modes over one query parser:
// `diff` and `context` scan the parsed head diff (base..head) for changed
// lines, optionally including nearby context lines; `repo` shells out to
// `git grep` at the head commit. Repo-mode search runs at head regardless of
// whatever commit/range scope the diff view is currently on — the alternative
// (grepping at an arbitrary historical commit) would make results depend on
// UI state the search panel doesn't even show, so head is the one predictable
// answer. Validation and caps live here rather than in server.ts so they can
// be unit-tested without booting an HTTP server.

import * as git from "./git.ts";
import type { DiffFile, SearchMode, SearchResponse, SearchResult, Side } from "@purr/api-types";

/** Thrown for a bad `q`, `mode`, or `ctx`, or an invalid repo-mode regex — mapped to an HTTP 400. */
export class SearchQueryError extends Error {}

export const MAX_QUERY_LENGTH = 200;
export const MAX_RESULTS = 500;
export const DEFAULT_CONTEXT = 3;
export const MAX_CONTEXT = 50;

/** A query wrapped like `/this/` is a regex; anything else is a substring. */
const REGEX_WRAP = /^\/(.*)\/$/s;

interface MatchSpan {
  start: number;
  end: number;
}

/** A validated, ready-to-run query: a JS matcher plus the raw pattern for `git grep`. */
export interface ParsedQuery {
  isRegex: boolean;
  /** The pattern text as `git grep` should see it — unwrapped, no case flag (grep gets `-i` separately). */
  pattern: string;
  /** First match span in `text`, case-insensitively, or `null` if it doesn't match. */
  match: (text: string) => MatchSpan | null;
}

/**
 * Validates and compiles the `q` param. Case-insensitive substring by default;
 * `/like this/` is treated as a regex, validated by attempting to construct it
 * (this is a local tool, so no ReDoS mitigation beyond the length cap).
 */
export const parseQuery = (raw: string | null): ParsedQuery => {
  if (raw === null || raw === "") throw new SearchQueryError("q is required");
  if (raw.length > MAX_QUERY_LENGTH) {
    throw new SearchQueryError(`q must be at most ${MAX_QUERY_LENGTH} characters`);
  }
  const wrapped = REGEX_WRAP.exec(raw);
  if (wrapped) {
    const pattern = wrapped[1] ?? "";
    let compiled: RegExp;
    try {
      compiled = new RegExp(pattern, "i");
    } catch (error) {
      throw new SearchQueryError(
        `invalid regex: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return {
      isRegex: true,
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
        results.push({
          path,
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
}

/** Runs `git grep` at `rev`, mapping its `-z --null` records into results. */
export const searchRepo = async (
  query: ParsedQuery,
  { rev, dir }: RepoSearchScope,
): Promise<SearchResult[]> => {
  // `query.pattern` is JS-regex syntax (already validated by `parseQuery` via
  // `RegExp`); `git grep -E` speaks POSIX ERE, so it's translated on the way
  // in — never on `query.match`, which still highlights using the original
  // JS semantics.
  const pattern = query.isRegex ? toEreCompatible(query.pattern) : query.pattern;
  const result = await git.grepAtRev(rev, pattern, { regex: query.isRegex, dir });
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

/** The two revisions (plus the clone dir) `runSearch` needs — a subset of `Session`. */
export interface SearchScope {
  base: string;
  head: string;
  dir?: string;
}

export interface SearchOptions {
  q: string | null;
  mode: string | null;
  ctx: string | null;
}

/** Runs a validated search and caps the results, flagging truncation. */
export const runSearch = async (
  scope: SearchScope,
  { q, mode, ctx }: SearchOptions,
): Promise<SearchResponse> => {
  const query = parseQuery(q);
  const parsedMode = parseMode(mode);
  const parsedCtx = parseCtx(ctx);

  if (parsedMode === "repo") {
    const results = await searchRepo(query, { rev: scope.head, dir: scope.dir });
    const truncated = results.length > MAX_RESULTS;
    return { results: results.slice(0, MAX_RESULTS), truncated };
  }

  const raw = await git.rawDiffOrNull({
    base: scope.base,
    head: scope.head,
    dir: scope.dir,
    context: parsedMode === "context" ? parsedCtx : 0,
  });
  if (raw === null) throw new Error("git diff failed");

  const results = searchDiff(git.parseDiff(raw), query, parsedMode, parsedCtx);

  const truncated = results.length > MAX_RESULTS;
  return { results: results.slice(0, MAX_RESULTS), truncated };
};
