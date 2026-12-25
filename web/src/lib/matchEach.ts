// The matches of a query in many texts, up to a limit: shared by the main thread, for plain text,
// and the worker, for a regex (textMatch.ts).
import { matchSpans, type MatchSpan, type SearchQuery } from "@purr/search-query";

export interface MatchLimits {
  /** The most matches in all the texts together; every one without it. */
  readonly limit?: number;
  /** Where in the first text matching starts. */
  readonly start?: number;
}

/** Tells `found` of each text that matches, in order. True when there are more than the limit. */
export const matchEach = (
  query: SearchQuery,
  texts: readonly string[],
  { limit = Number.POSITIVE_INFINITY, start = 0 }: MatchLimits,
  found: (index: number, spans: readonly MatchSpan[]) => void,
): boolean => {
  let left = limit;
  for (const [index, text] of texts.entries()) {
    // One more than fits says whether there are more.
    const spans = matchSpans(query, text, left + 1, index === 0 ? start : 0);
    const kept = spans.slice(0, left);
    if (kept.length > 0) found(index, kept);
    if (spans.length > left) return true;
    left -= kept.length;
  }
  return false;
};
