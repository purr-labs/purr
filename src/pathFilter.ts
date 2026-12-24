// Search's files to include and exclude. `@purr/search-query` owns the entries'
// syntax; here they become `Bun.Glob`s. Bun reads more into a pattern than search
// does, so an entry is rewritten first (`globSource`).

import {
  MAX_PATH_ALTERNATIVES,
  pathPatternAlternatives,
  pathPatternProblem,
  pathPatternSegments,
  splitPathPatterns,
  unescapePathPattern,
  type PathPatternProblem,
} from "@purr/search-query";
import { SearchQueryError } from "./diffSearch.ts";

interface Glob {
  match(path: string): boolean;
}

declare const Bun: {
  Glob: new (pattern: string) => Glob;
};

export interface PathFilter {
  /** Whether a file with these names (a rename has two) is searched. */
  matches(names: readonly (string | null | undefined)[]): boolean;
}

const PROBLEMS: Record<PathPatternProblem["reason"], string> = {
  "unclosed-brace": "{ is never closed",
  "unclosed-bracket": "[ is never closed",
  "trailing-backslash": "nothing follows the last backslash",
  "outside-repository": "paths start at the repository root and can't use ..",
};

/** Escapes as Bun reads them: it takes `\n`, `\t`, `\r` and `\b` for control characters. */
const bunEscapes = (text: string): string => text.replace(/\\([A-Za-z.])/g, "$1");

/**
 * One name of a pattern as Bun must be given it to read what search means: an escaped
 * character is itself, `[!…]` never matches a `/`, and `(`, `)` and `|` are plain
 * characters, where Bun has `@(a|b)`.
 */
const globSegment = (segment: string): string =>
  segment.replace(
    /\\[\s\S]|\[([!^]?)([\]-]?)((?:\\[\s\S]|[^\\\]])*)\]|[()|]/g,
    (token, negation: string | undefined, first: string | undefined, rest: string | undefined) => {
      if (token.startsWith("\\")) return bunEscapes(token);
      if (rest === undefined) return `\\${token}`;
      if (!negation) return bunEscapes(token);
      // After the `/`, a first `]` would close the class and a first `-` make a range.
      return `[!/${first ? `\\${first}` : ""}${bunEscapes(rest)}]`;
    },
  );

/**
 * One alternative of an entry as a glob, or null when it is blank. Empty and `.` names say
 * nothing, but a `.` first anchors at the root, as a second name does.
 */
const globSource = (alternative: string): string | null => {
  if (alternative === "") return null;
  const segments = pathPatternSegments(alternative);
  const isDot = (segment: string): boolean => unescapePathPattern(segment) === ".";
  const names = segments.filter((segment) => segment !== "" && !isDot(segment));
  if (names.length === 0) return "**";
  const path = names.map(globSegment).join("/");
  if (names.length === 1 && !isDot(segments[0]!)) return `**/${path}`;
  // Bun negates a pattern that starts with `!`.
  return path.startsWith("!") ? `\\${path}` : path;
};

/** The alternatives of every entry of `raw`; throws `SearchQueryError` when it can't be matched. */
const alternativesOf = (raw: string): string[] => {
  const problem = pathPatternProblem(raw);
  if (problem) {
    throw new SearchQueryError(`invalid pattern ${problem.entry}: ${PROBLEMS[problem.reason]}`);
  }
  const all: string[] = [];
  for (const entry of splitPathPatterns(raw)) {
    const alternatives = pathPatternAlternatives(entry);
    if (alternatives === null || all.length + alternatives.length > MAX_PATH_ALTERNATIVES) {
      throw new SearchQueryError(
        `too many file patterns: at most ${MAX_PATH_ALTERNATIVES}, counting each alternative in {}`,
      );
    }
    all.push(...alternatives);
  }
  return all;
};

/** Whether a path is at, or under, what one of `alternatives` matches; null when all are blank. */
const compile = (alternatives: readonly string[]): ((path: string) => boolean) | null => {
  const globs = alternatives.flatMap((alternative) => {
    const source = globSource(alternative);
    return source === null ? [] : [new Bun.Glob(source), new Bun.Glob(`${source}/**`)];
  });
  return globs.length === 0 ? null : (path) => globs.some((glob) => glob.match(path));
};

/**
 * The files a search reads: those with a name `include` matches (every file when it is
 * blank) and none `exclude` does. Null when that is every file; throws
 * `SearchQueryError` for a malformed pattern.
 */
export const parsePathFilter = (
  include: string | null,
  exclude: string | null,
): PathFilter | null => {
  const included = compile(alternativesOf(include ?? ""));
  const excluded = compile(alternativesOf(exclude ?? ""));
  if (!included && !excluded) return null;
  return {
    matches: (names) => {
      const own = names.filter((name): name is string => !!name);
      if (included && !own.some(included)) return false;
      return !(excluded && own.some(excluded));
    },
  };
};
