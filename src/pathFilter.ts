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
  /**
   * When Include is only anchored paths without wildcards, those paths: every file it takes
   * is at or under one, by one of its names. Null when Include says anything else.
   */
  readonly literalPaths: readonly string[] | null;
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

interface Reading {
  glob: string;
  /** The path it names, when it is anchored and has no wildcard. */
  literal: string | null;
}

/**
 * One alternative of an entry, or null when it is blank. Empty and `.` names say nothing,
 * but a `.` first anchors at the root, as a second name does.
 */
const readAlternative = (alternative: string): Reading | null => {
  if (alternative === "") return null;
  const segments = pathPatternSegments(alternative);
  const isDot = (segment: string): boolean => unescapePathPattern(segment) === ".";
  const names = segments.filter((segment) => segment !== "" && !isDot(segment));
  if (names.length === 0) return { glob: "**", literal: null };
  const path = names.map(globSegment).join("/");
  if (names.length === 1 && !isDot(segments[0]!)) return { glob: `**/${path}`, literal: null };
  const wild = names.some((name) => /[*?[]/.test(name.replace(/\\[\s\S]/g, "")));
  return {
    // Bun negates a pattern that starts with `!`.
    glob: path.startsWith("!") ? `\\${path}` : path,
    literal: wild ? null : names.map(unescapePathPattern).join("/"),
  };
};

/** Every alternative of `raw`'s entries; throws `SearchQueryError` when they can't be matched. */
const readPatterns = (raw: string | null): Reading[] => {
  if (raw === null) return [];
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
  return all.map(readAlternative).filter((reading) => reading !== null);
};

/** Whether a path is at, or under, what one of `readings` matches. */
const compile = (readings: readonly Reading[]): ((path: string) => boolean) => {
  const globs = readings.flatMap(({ glob }) => [new Bun.Glob(glob), new Bun.Glob(`${glob}/**`)]);
  return (path) => globs.some((glob) => glob.match(path));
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
  const including = readPatterns(include);
  const excluding = readPatterns(exclude);
  if (including.length === 0 && excluding.length === 0) return null;
  const included = including.length === 0 ? () => true : compile(including);
  const excluded = compile(excluding);
  const literals = including.flatMap(({ literal }) => (literal === null ? [] : [literal]));
  return {
    matches: (names) => {
      const own = names.filter((name): name is string => !!name);
      return own.some(included) && !own.some(excluded);
    },
    literalPaths: including.length > 0 && literals.length === including.length ? literals : null,
  };
};
