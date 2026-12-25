/**
 * The search query language, shared by server and client: the ONE place a
 * typed query becomes a matcher. The server's search (src/diffSearch.ts)
 * and the find bar (web/src/lib/find.ts) both read queries with it, so a
 * query carried from one to the other means the same thing.
 *
 * Plain text is a case-insensitive substring. `/like this/` is a
 * case-sensitive JS regex, `/like this/i` a case-insensitive one.
 */

import { RegExpParser, type AST } from "@eslint-community/regexpp";

/** A query wrapped like `/this/` or `/this/i` is a regex; anything else is a substring. */
const REGEX_WRAP = /^\/(.*)\/(i?)$/s;

/** The longest query search and find take, in UTF-16 code units. */
export const MAX_QUERY_LENGTH = 200;

export interface MatchSpan {
  start: number;
  end: number;
}

export type SearchQuery =
  | { kind: "substring"; text: string; folded: string }
  | { kind: "regex"; pattern: string; ignoreCase: boolean; regex: RegExp };

/** Thrown by `parseSearchQuery` for a `/…/` query that isn't a valid regex. */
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

/** Reads a typed query; throws `InvalidRegexError` for a `/…/` that doesn't compile. */
export const parseSearchQuery = (raw: string): SearchQuery => {
  const wrapped = REGEX_WRAP.exec(raw);
  if (!wrapped) return { kind: "substring", text: raw, folded: foldCase(raw) };
  const pattern = wrapped[1] ?? "";
  const ignoreCase = wrapped[2] === "i";
  return {
    kind: "regex",
    pattern,
    ignoreCase,
    regex: compileSearchRegex(pattern, ignoreCase ? "gi" : "g"),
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
  | { kind: "invalid-regex"; reason: string }
  /** Every match would hold a line break, and search reads one line at a time. */
  | { kind: "line-break" };

/** Why `raw` can't be searched, or null when it can. The one check search and find both make. */
export const queryProblem = (raw: string): QueryProblem | null => {
  let query: SearchQuery;
  try {
    query = parseSearchQuery(raw);
  } catch (error) {
    if (error instanceof InvalidRegexError) return { kind: "invalid-regex", reason: error.message };
    throw error;
  }
  if (query.kind === "substring") return raw.includes("\n") ? { kind: "line-break" } : null;
  // A pattern the parser can't read can't be vouched for as a problem.
  const ast = regexAst(query.pattern);
  return ast?.alternatives.every(needsLineBreak) ? { kind: "line-break" } : null;
};

/**
 * The non-overlapping matches of `query` in `text`, in order, at most
 * `limit`. A regex's empty matches (`^`, `\b`, `x*`) mark nothing and are
 * skipped.
 */
export const matchSpans = (
  query: SearchQuery,
  text: string,
  limit = Number.POSITIVE_INFINITY,
): MatchSpan[] => {
  const spans: MatchSpan[] = [];
  if (query.kind === "substring") {
    const needle = query.folded;
    if (needle === "") return spans;
    const haystack = foldCase(text);
    for (
      let at = haystack.indexOf(needle);
      at !== -1 && spans.length < limit;
      at = haystack.indexOf(needle, at + needle.length)
    ) {
      spans.push({ start: at, end: at + needle.length });
    }
    return spans;
  }
  const { regex } = query;
  regex.lastIndex = 0;
  while (spans.length < limit) {
    const found = regex.exec(text);
    if (found === null) break;
    if (found[0] === "") {
      regex.lastIndex = found.index + 1;
      if (regex.lastIndex > text.length) break;
      continue;
    }
    spans.push({ start: found.index, end: found.index + found[0].length });
  }
  return spans;
};
