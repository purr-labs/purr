/**
 * The syntax of search's files to include and exclude: comma-separated glob
 * entries. This module splits, checks and writes them; the server compiles
 * and matches them (src/pathFilter.ts).
 */

export type PathPatternProblem = {
  entry: string;
  reason: "unclosed-brace" | "unclosed-bracket" | "trailing-backslash" | "outside-repository";
};

/**
 * One piece of a pattern: an escaped character, a whole `[…]` class (a `]`
 * first in it is a member), an unclosed `[` with all that follows it, or any
 * other character. So a lone backslash is the last character. Taking the rest
 * at an unclosed `[` keeps reading linear: no later `[` looks for a `]` again.
 */
const TOKEN_RE =
  /\\[\s\S]|\[(?:[!^]|(?![!^]))(?:\\[\s\S]|[^\\])(?:\\[\s\S]|[^\\\]])*\]|(?<unclosed>\[[\s\S]*)|[\s\S]/g;

interface Token {
  text: string;
  unclosed: boolean;
}

const tokensOf = (pattern: string): Token[] =>
  Array.from(pattern.matchAll(TOKEN_RE), ({ 0: text, groups }) => ({
    text,
    unclosed: groups?.["unclosed"] !== undefined,
  }));

/** An unescaped space: an escaped one is a longer token. */
const isSpace = (text: string | undefined): boolean => text !== undefined && /^\s$/.test(text);

/**
 * The entries of `raw`, without the blank ones and the spaces around them. A
 * comma inside `{}` or `[]`, or after a backslash, belongs to its entry; an
 * unclosed `{` or `[` therefore takes the rest of `raw`.
 */
export const splitPathPatterns = (raw: string): string[] => {
  const entries: string[] = [];
  let entry: string[] = [];
  let depth = 0;
  const end = (): void => {
    let from = 0;
    let to = entry.length;
    while (from < to && isSpace(entry[from])) from += 1;
    while (to > from && isSpace(entry[to - 1])) to -= 1;
    if (to > from) entries.push(entry.slice(from, to).join(""));
    entry = [];
  };
  for (const { text: token } of tokensOf(raw)) {
    if (token === "," && depth === 0) {
      end();
      continue;
    }
    if (token === "{") depth += 1;
    else if (token === "}" && depth > 0) depth -= 1;
    entry.push(token);
  }
  end();
  return entries;
};

const problemOf = (entry: string): PathPatternProblem["reason"] | null => {
  let depth = 0;
  for (const { text: token, unclosed } of tokensOf(entry)) {
    if (token === "\\") return "trailing-backslash";
    if (unclosed) return "unclosed-bracket";
    if (token === "{") depth += 1;
    else if (token === "}" && depth > 0) depth -= 1;
  }
  if (depth > 0) return "unclosed-brace";
  const path = entry.replace(/\\([\s\S])/g, "$1");
  return path.startsWith("/") || path.split("/").includes("..") ? "outside-repository" : null;
};

/** The first entry of `raw` that can't be matched against, and why; null when all can. */
export const pathPatternProblem = (raw: string): PathPatternProblem | null => {
  for (const entry of splitPathPatterns(raw)) {
    const reason = problemOf(entry);
    if (reason !== null) return { entry, reason };
  }
  return null;
};

/**
 * The pattern that means exactly `path` (a trailing `/` keeps meaning a
 * folder), as one entry: `./` anchors it, and a space at its end is escaped
 * so that splitting keeps it.
 */
export const literalPathPattern = (path: string): string =>
  `./${path.replace(/[\\,{}[\]*?!]|\s$/g, "\\$&")}`;
