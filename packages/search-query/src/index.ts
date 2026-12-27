/**
 * The search query language, shared by server and client: the ONE place a
 * typed query becomes a matcher. The server's search (src/diffSearch.ts)
 * and the find bar (web/src/lib/find.ts) both read queries with it, so a
 * query carried from one to the other means the same thing.
 *
 * With every option off, plain text is a case-insensitive substring,
 * `/like this/` a case-sensitive JS regex and `/like this/i` a
 * case-insensitive one. `SearchQuerySpec` holds the options.
 */

import { RegExpParser, type AST } from "@eslint-community/regexpp";

export { excerptAround, splitLines, type ArtifactContext, type Excerpt } from "./excerpt.ts";
export {
  literalPathPattern,
  MAX_PATH_ALTERNATIVES,
  MAX_PATH_FILTER_LENGTH,
  pathPatternAlternatives,
  pathPatternProblem,
  pathPatternProblemText,
  pathPatternSegments,
  pathPatternTokens,
  splitPathPatterns,
  unescapePathPattern,
  type PathPatternProblem,
} from "./pathPatterns.ts";

/** A query wrapped like `/this/` or `/this/i` is a regex; anything else is a substring. */
const REGEX_WRAP = /^\/(.*)\/(i?)$/s;

/** The longest query search and find take, in UTF-16 code units. */
export const MAX_QUERY_LENGTH = 200;

export interface MatchSpan {
  start: number;
  end: number;
}

/** A query as typed, with its options: what every matcher, worker and key takes. */
export interface SearchQuerySpec {
  readonly text: string;
  /** Has no effect on `/…/` typed with `regex` off: the slashes already say. */
  readonly matchCase: boolean;
  /** No `\w` character (ASCII letter, digit or `_`) directly before or after a match. */
  readonly wholeWord: boolean;
  /** The whole text is the pattern, slashes included. */
  readonly regex: boolean;
}

/** `text` with every option off. */
export const plainQuery = (text: string): SearchQuerySpec => ({
  text,
  matchCase: false,
  wholeWord: false,
  regex: false,
});

/** Equal for equal specs, and only for those. */
export const querySpecKey = ({ text, matchCase, wholeWord, regex }: SearchQuerySpec): string =>
  JSON.stringify([text, matchCase, wholeWord, regex]);

export type SearchQuery =
  | { kind: "substring"; text: string; folded: string; matchCase: boolean; wholeWord: boolean }
  | {
      kind: "regex";
      /** The user's own pattern; `regex` may hold more (`wholeWord`). */
      pattern: string;
      ignoreCase: boolean;
      wholeWord: boolean;
      regex: RegExp;
    };

/** Thrown by `parseSearchQuery` for a regex query that isn't a valid regex. */
export class InvalidRegexError extends Error {}

/**
 * Case folding that keeps every offset: each UTF-16 code unit is lowercased
 * alone, and kept as is when lowercasing would change its length ("İ").
 * An ASCII-only fast path uses whole-string `toLowerCase()`.
 */
export const foldCase = (text: string): string => {
  let isAscii = true;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x80) {
      isAscii = false;
      break;
    }
  }
  if (isAscii) return text.toLowerCase();

  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const unit = text[i]!;
    const lower = unit.toLowerCase();
    out.push(lower.length === 1 ? lower : unit);
  }
  return out.join("");
};

/**
 * Compiles a JS regex with search's error contract (`InvalidRegexError`).
 * Shared by `/…/` search/find queries and the sidebar's regex file filter.
 */
export const compileSearchRegex = (pattern: string, flags: string): RegExp => {
  try {
    return new RegExp(pattern, flags);
  } catch (error) {
    throw new InvalidRegexError(error instanceof Error ? error.message : String(error));
  }
};

/** Reads a query (a string is `plainQuery(it)`); throws `InvalidRegexError` for a regex that doesn't compile. */
export const parseSearchQuery = (query: string | SearchQuerySpec): SearchQuery => {
  const spec = typeof query === "string" ? plainQuery(query) : query;
  const { text, matchCase, wholeWord } = spec;
  const wrapped = spec.regex ? null : REGEX_WRAP.exec(text);
  if (!spec.regex && !wrapped) {
    return { kind: "substring", text, folded: foldCase(text), matchCase, wholeWord };
  }
  const pattern = wrapped ? (wrapped[1] ?? "") : text;
  const ignoreCase = wrapped ? wrapped[2] === "i" : !matchCase;
  const flags = ignoreCase ? "gi" : "g";
  // Alone first, also for whole word: `a)(b` is an error the wrapping would hide.
  const regex = compileSearchRegex(pattern, flags);
  return {
    kind: "regex",
    pattern,
    ignoreCase,
    wholeWord,
    // Adds no capturing group, so the pattern's own references keep their numbers.
    regex: wholeWord ? compileSearchRegex(String.raw`(?<!\w)(?:${pattern})(?!\w)`, flags) : regex,
  };
};

/**
 * Whether every match of `node` holds a line break. Search reads one line at
 * a time, so such a query can never match. Errs toward false: only a
 * certain answer stops a search.
 */
const needsLineBreak = (node: AST.Element | AST.Alternative): boolean => {
  switch (node.type) {
    case "Alternative":
      return node.elements.some(needsLineBreak);
    case "Character":
      return node.value === 0x0a;
    case "CharacterClass":
      return (
        !node.negate &&
        node.elements.length > 0 &&
        node.elements.every((e) => e.type === "Character" && e.value === 0x0a)
      );
    case "Quantifier":
      return node.min > 0 && needsLineBreak(node.element);
    case "Group":
    case "CapturingGroup":
      return node.alternatives.every(needsLineBreak);
    case "Assertion":
      // A lookaround still reads the line it sits in.
      return (
        (node.kind === "lookahead" || node.kind === "lookbehind") &&
        !node.negate &&
        node.alternatives.every(needsLineBreak)
      );
    default:
      return false;
  }
};

const parser = new RegExpParser({ ecmaVersion: 2025 });

/**
 * A regex query's pattern as a syntax tree, read the way search compiles it
 * (no unicode flag), or null if this parser can't read what JS compiled.
 */
export const regexAst = (pattern: string): AST.Pattern | null => {
  try {
    return parser.parsePattern(pattern, 0, pattern.length, { unicode: false, unicodeSets: false });
  } catch {
    return null;
  }
};

/** Why a typed query can't be searched. */
export type QueryProblem =
  /** Longer than `MAX_QUERY_LENGTH`. */
  | { kind: "too-long" }
  | { kind: "invalid-regex"; reason: string }
  /** Every match would hold a line break, and search reads one line at a time. */
  | { kind: "line-break" };

/** Why `spec` can't be searched, or null when it can. The one check search and find both make. */
export const queryProblem = (spec: string | SearchQuerySpec): QueryProblem | null => {
  // First: no pattern past the limit is ever compiled.
  if ((typeof spec === "string" ? spec : spec.text).length > MAX_QUERY_LENGTH) {
    return { kind: "too-long" };
  }
  let query: SearchQuery;
  try {
    query = parseSearchQuery(spec);
  } catch (error) {
    if (error instanceof InvalidRegexError) return { kind: "invalid-regex", reason: error.message };
    throw error;
  }
  if (query.kind === "substring") return query.text.includes("\n") ? { kind: "line-break" } : null;
  // A pattern the parser can't read can't be vouched for as a problem.
  const ast = regexAst(query.pattern);
  return ast?.alternatives.every(needsLineBreak) ? { kind: "line-break" } : null;
};

/** Whether a `\w` character, as a regex reads one, is at `index` of `text`. */
const isWordAt = (text: string, index: number): boolean => /\w/.test(text.charAt(index));

/**
 * Tells `visit` of the non-overlapping matches of `query` in `text`, in order,
 * until it answers false. A regex's empty matches (`^`, `\b`, `x*`) mark
 * nothing and are skipped.
 */
export const visitMatches = (
  query: SearchQuery,
  text: string,
  visit: (span: MatchSpan) => boolean,
): void => {
  if (query.kind === "substring") {
    const needle = query.matchCase ? query.text : query.folded;
    if (needle === "") return;
    const haystack = query.matchCase ? text : foldCase(text);
    let at = haystack.indexOf(needle);
    while (at !== -1) {
      const end = at + needle.length;
      // Of `text`, not `haystack`: folding makes the Kelvin sign a "k".
      const rejected = query.wholeWord && (isWordAt(text, at - 1) || isWordAt(text, end));
      if (!rejected && !visit({ start: at, end })) return;
      at = haystack.indexOf(needle, rejected ? at + 1 : end);
    }
    return;
  }
  const { regex } = query;
  regex.lastIndex = 0;
  for (let found = regex.exec(text); found !== null; found = regex.exec(text)) {
    if (found[0] === "") {
      regex.lastIndex = found.index + 1;
      if (regex.lastIndex > text.length) return;
    } else if (!visit({ start: found.index, end: found.index + found[0].length })) return;
  }
};

/** The matches `visitMatches` tells of, at most `limit`. */
export const matchSpans = (
  query: SearchQuery,
  text: string,
  limit = Number.POSITIVE_INFINITY,
): MatchSpan[] => {
  const spans: MatchSpan[] = [];
  if (limit <= 0) return spans;
  visitMatches(query, text, (span) => spans.push(span) < limit);
  return spans;
};
