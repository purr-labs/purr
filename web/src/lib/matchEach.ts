// The matches of a query in many texts, up to a limit: shared by the main thread, for plain text,
// and the worker, for a regex (textMatch.ts).
import { matchSpans, visitMatches, type MatchSpan, type SearchQuery } from "@purr/search-query";

export interface MatchLimits {
  /** The most matches in all the texts together; every one without it. */
  readonly limit?: number;
  /**
   * Where matching starts: at a character of one of the texts. It goes on to the last text, then
   * from the first one up to there, so that a limit keeps the matches around it.
   */
  readonly from?: { readonly text: number; readonly start: number };
}

/**
 * Tells `found` of each text that matches: all its matches, in their order. The text it starts in
 * can be told twice, the second time with the matches before `from` too. True when there are more
 * than the limit. Without a limit reached, the matches are the same wherever it starts.
 */
export const matchEach = (
  query: SearchQuery,
  texts: readonly string[],
  { limit = Number.POSITIVE_INFINITY, from = { text: 0, start: 0 } }: MatchLimits,
  found: (index: number, spans: readonly MatchSpan[]) => void,
): boolean => {
  let left = limit;
  /** Keeps what fits of a text's matches; false when there are more. */
  const keep = (index: number, spans: readonly MatchSpan[], after: readonly MatchSpan[] = []) => {
    const kept = spans.slice(0, left);
    if (kept.length > 0) found(index, [...kept, ...after]);
    left -= kept.length;
    return kept.length === spans.length;
  };
  // One more than fits says whether there are more.
  const matchAll = (index: number): boolean =>
    keep(index, matchSpans(query, texts[index]!, left + 1));

  // Read from its beginning, or a repeated text could match elsewhere in it.
  const before: MatchSpan[] = [];
  const after: MatchSpan[] = [];
  visitMatches(query, texts[from.text] ?? "", (span) => {
    if (span.start >= from.start) after.push(span);
    else if (before.length <= limit) before.push(span);
    return after.length <= limit;
  });
  if (!keep(from.text, after)) return true;
  for (let index = from.text + 1; index < texts.length; index++) {
    if (!matchAll(index)) return true;
  }
  for (let index = 0; index < from.text; index++) {
    if (!matchAll(index)) return true;
  }
  return !keep(from.text, before, after);
};
