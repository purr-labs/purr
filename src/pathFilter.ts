// Search's files to include and exclude. `@purr/search-query` owns the entries'
// syntax; here they become `Bun.Glob`s. Bun reads more into a pattern than search
// does, so an entry is rewritten first (`globSource`).

import { pathPatternProblem, splitPathPatterns, type PathPatternProblem } from "@purr/search-query";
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
const bunEscapes = (text: string): string => text.replace(/\\([A-Za-z/.])/g, "$1");

/**
 * `entry` as a glob that means to Bun what it means to search: an escaped character is
 * itself, `[!…]` never matches a `/`, and `(`, `)`, `|` and a leading `!` are plain
 * characters, where Bun has `@(a|b)` and negation.
 */
const globSource = (entry: string): string => {
  const source = entry.replace(
    /\\[\s\S]|\[([!^]?)(\]?)((?:\\[\s\S]|[^\\\]])*)\]|[()|]/g,
    (
      token,
      negation: string | undefined,
      bracket: string | undefined,
      rest: string | undefined,
    ) => {
      if (token.startsWith("\\")) return bunEscapes(token);
      if (rest === undefined) return `\\${token}`;
      if (!negation) return bunEscapes(token);
      return `[!/${bracket ? "\\]" : ""}${bunEscapes(rest)}]`;
    },
  );
  const anchored = source.startsWith("./");
  const path = source.replace(/^\.\//, "").replace(/\/$/, "");
  if (path === "") return "**";
  if (!anchored && !/\//.test(entry.replace(/\/$/, ""))) return `**/${path}`;
  return path.startsWith("!") ? `\\${path}` : path;
};

/** Whether a path is at, or under, what one of the entries of `raw` matches; null without entries. */
const compile = (raw: string | null): ((path: string) => boolean) | null => {
  if (raw === null) return null;
  const problem = pathPatternProblem(raw);
  if (problem) {
    throw new SearchQueryError(`invalid pattern ${problem.entry}: ${PROBLEMS[problem.reason]}`);
  }
  const globs = splitPathPatterns(raw).flatMap((entry) => {
    const source = globSource(entry);
    return [new Bun.Glob(source), new Bun.Glob(`${source}/**`)];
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
  const included = compile(include);
  const excluded = compile(exclude);
  if (!included && !excluded) return null;
  return {
    matches: (names) => {
      const own = names.filter((name): name is string => !!name);
      if (included && !own.some(included)) return false;
      return !(excluded && own.some(excluded));
    },
  };
};
