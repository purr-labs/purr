// A regex query's matching in the browser, off the main thread: a pattern that
// backtracks catastrophically can only be stopped by ending the thread that runs it.
// See textMatch.ts.
import { parseSearchQuery, type MatchSpan, type SearchQuerySpec } from "@purr/search-query";

import { matchEach, type MatchLimits } from "./matchEach.ts";

export interface TextMatchJob extends MatchLimits {
  /** Already found searchable. */
  readonly query: SearchQuerySpec;
  readonly texts: readonly string[];
}

/**
 * One per text that matches, in order, so what was found outlives a later text that never
 * finishes. A text without a match sends nothing: there can be thousands.
 */
export type TextMatchReply =
  | { readonly index: number; readonly spans: readonly MatchSpan[] }
  /** `capped`: it stopped at the job's limit, with more to find. */
  | { readonly done: true; readonly capped?: true };

const reply = (message: TextMatchReply): void => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker's postMessage does not take targetOrigin
  self.postMessage(message);
};

self.addEventListener("message", ({ data }: MessageEvent<TextMatchJob>) => {
  const capped = matchEach(parseSearchQuery(data.query), data.texts, data, (index, spans) =>
    reply({ index, spans }),
  );
  reply(capped ? { done: true, capped } : { done: true });
});
