/**
 * The search query language, shared by server and client: the ONE place a
 * typed query becomes a matcher. The server's search (src/diffSearch.ts)
 * and the find bar (web/src/lib/find.ts) both read queries with it, so a
 * query carried from one to the other means the same thing.
 *
 * Plain text is a case-insensitive substring. `/like this/` is a
 * case-sensitive JS regex, `/like this/i` a case-insensitive one.
 */

/** A query wrapped like `/this/` or `/this/i` is a regex; anything else is a substring. */
const REGEX_WRAP = /^\/(.*)\/(i?)$/s;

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

/** Reads a typed query; throws `InvalidRegexError` for a `/…/` that doesn't compile. */
export const parseSearchQuery = (raw: string): SearchQuery => {
  const wrapped = REGEX_WRAP.exec(raw);
  if (!wrapped) return { kind: "substring", text: raw, folded: foldCase(raw) };
  const pattern = wrapped[1] ?? "";
  const ignoreCase = wrapped[2] === "i";
  try {
    return {
      kind: "regex",
      pattern,
      ignoreCase,
      regex: new RegExp(pattern, ignoreCase ? "gi" : "g"),
    };
  } catch (error) {
    throw new InvalidRegexError(error instanceof Error ? error.message : String(error));
  }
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
