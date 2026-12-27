// A `/regex/` query's matching in the browser, off the main thread: a pattern that
// backtracks catastrophically can only be stopped by ending the thread that runs it.
// See textMatch.ts.
import { matchSpans, parseSearchQuery, type MatchSpan } from "@purr/search-query";

export interface TextMatchJob {
  /** The query as typed (`/re/` or `/re/i`), already found searchable. */
  readonly query: string;
  readonly texts: readonly string[];
}

/** One per text, in order, so what was found outlives a later text that never finishes. */
export type TextMatchReply =
  | { readonly index: number; readonly spans: readonly MatchSpan[] }
  | { readonly done: true };

const reply = (message: TextMatchReply): void => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker's postMessage does not take targetOrigin
  self.postMessage(message);
};

self.addEventListener("message", ({ data }: MessageEvent<TextMatchJob>) => {
  const query = parseSearchQuery(data.query);
  data.texts.forEach((text, index) => reply({ index, spans: matchSpans(query, text) }));
  reply({ done: true });
});
