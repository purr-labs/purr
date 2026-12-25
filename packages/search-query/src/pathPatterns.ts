/**
 * The syntax of search's files to include and exclude: comma-separated glob
 * entries. This module splits, checks and writes them; the server compiles
 * and matches them (src/pathFilter.ts).
 */

export type PathPatternProblem = {
  entry: string;
  reason: "unclosed-brace" | "unclosed-bracket" | "trailing-backslash" | "outside-repository";
};

/** The longest text search's files to include, or to exclude, take, in UTF-16 code units. */
export const MAX_PATH_FILTER_LENGTH = 1000;

/**
 * One piece of a pattern: an escaped character, a whole `[…]` class, an
 * unclosed `[` with all that follows it, or any other character. So a
 * character that is a lone backslash is the last one.
 */
export type PathPatternToken =
  | { kind: "escape" | "character" | "unclosed"; text: string }
  /** `members` is what stands between the brackets, without the `!` or `^` of a negated one. */
  | { kind: "class"; text: string; negated: boolean; members: string };

/** The token at `start` of `pattern`, which is before its end. */
const tokenAt = (pattern: string, start: number): PathPatternToken => {
  const { length } = pattern;
  /** Past the character at `at`, or past the two of an escape. */
  const after = (at: number): number => at + (pattern[at] === "\\" ? 2 : 1);
  if (pattern[start] !== "[") {
    const end = after(start);
    return end - start === 2 && end <= length
      ? { kind: "escape", text: pattern.slice(start, end) }
      : { kind: "character", text: pattern.slice(start, end) };
  }
  const negated = pattern[start + 1] === "!" || pattern[start + 1] === "^";
  const from = start + (negated ? 2 : 1);
  // The first is a member whatever it is, a `]` too.
  let at = after(from);
  while (at < length && pattern[at] !== "]") at = after(at);
  if (at >= length) return { kind: "unclosed", text: pattern.slice(start) };
  return {
    kind: "class",
    text: pattern.slice(start, at + 1),
    negated,
    members: pattern.slice(from, at),
  };
};

/**
 * The pieces of `pattern`, in order. The one reader of its syntax. It takes
 * linear time: an unclosed `[` takes the rest, so no later one looks for a `]`.
 */
export const pathPatternTokens = (pattern: string): PathPatternToken[] => {
  const tokens: PathPatternToken[] = [];
  let at = 0;
  while (at < pattern.length) {
    const token = tokenAt(pattern, at);
    tokens.push(token);
    at += token.text.length;
  }
  return tokens;
};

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
  for (const { text: token } of pathPatternTokens(raw)) {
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

/**
 * The most alternatives read out of braces. Each is matched against every
 * file, and they multiply: `{a,b}` ten times over is 1024.
 */
export const MAX_PATH_ALTERNATIVES = 500;

/**
 * An entry without its braces: `{src/,docs/}*.ts` is `src/*.ts` and
 * `docs/*.ts`, so each alternative means what it would as its own entry. An
 * empty one stays "". Null past `MAX_PATH_ALTERNATIVES`.
 */
export const pathPatternAlternatives = (entry: string): string[] | null => {
  // The open braces, outermost first: the alternatives read so far, and what stood before.
  const open: { before: string[]; done: string[] }[] = [];
  let current = [""];
  for (const { text } of pathPatternTokens(entry)) {
    const brace = open.at(-1);
    if (text === "{") {
      open.push({ before: current, done: [] });
      current = [""];
    } else if (brace && (text === "," || text === "}")) {
      for (const alternative of current) brace.done.push(alternative);
      if (brace.done.length * brace.before.length > MAX_PATH_ALTERNATIVES) return null;
      if (text === ",") {
        current = [""];
      } else {
        open.pop();
        current = brace.before.flatMap((start) => brace.done.map((rest) => start + rest));
      }
    } else {
      current = current.map((start) => start + text);
    }
  }
  return current;
};

/** What a pattern without wildcards names: `text` without its escapes. */
export const unescapePathPattern = (text: string): string => text.replace(/\\([\s\S])/g, "$1");

/** One alternative's names, split at each `/` outside a class, escaped or not. */
export const pathPatternSegments = (alternative: string): string[] => {
  const segments = [""];
  for (const { text } of pathPatternTokens(alternative)) {
    if (text === "/" || text === "\\/") segments.push("");
    else segments[segments.length - 1] += text;
  }
  return segments;
};

const leavesRepository = (alternative: string): boolean => {
  const names = pathPatternSegments(alternative).map(unescapePathPattern);
  return (names.length > 1 && names[0] === "") || names.includes("..");
};

const problemOf = (entry: string): PathPatternProblem["reason"] | null => {
  let depth = 0;
  for (const { kind, text: token } of pathPatternTokens(entry)) {
    if (token === "\\") return "trailing-backslash";
    if (kind === "unclosed") return "unclosed-bracket";
    if (token === "{") depth += 1;
    else if (token === "}" && depth > 0) depth -= 1;
  }
  if (depth > 0) return "unclosed-brace";
  return pathPatternAlternatives(entry)?.some(leavesRepository) ? "outside-repository" : null;
};

/**
 * The first malformed entry of `raw`, and why; null when there is none. Too
 * many alternatives is not a malformed entry: the server refuses that.
 */
export const pathPatternProblem = (raw: string): PathPatternProblem | null => {
  for (const entry of splitPathPatterns(raw)) {
    const reason = problemOf(entry);
    if (reason !== null) return { entry, reason };
  }
  return null;
};

const PROBLEM_TEXTS: Record<PathPatternProblem["reason"], string> = {
  "unclosed-brace": "{ is never closed",
  "unclosed-bracket": "[ is never closed",
  "trailing-backslash": "nothing follows the last backslash",
  "outside-repository": "paths start at the repository root and can't use ..",
};

/** What is wrong with a malformed entry, in words. */
export const pathPatternProblemText = ({ entry, reason }: PathPatternProblem): string =>
  `invalid pattern ${entry}: ${PROBLEM_TEXTS[reason]}`;

/**
 * The one entry that means `path` and nothing beside it (a trailing `/` keeps
 * meaning a folder): `./` anchors it, and a space at its end is escaped so
 * that splitting keeps it. As any entry does, it also covers what is under
 * `path`, which for a file matters only when the diff's other side has a
 * folder of that name.
 */
export const literalPathPattern = (path: string): string =>
  `./${path.replace(/[\\,{}[\]*?!]|\s$/g, "\\$&")}`;
