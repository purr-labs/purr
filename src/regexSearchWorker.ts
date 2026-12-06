// A `/regex/` search query's matching, off the server's event loop: a pattern that
// backtracks catastrophically on some line can run for minutes, and only ending the
// thread stops it. See src/regexSearchService.ts.
import { parentPort } from "node:worker_threads";

import { matchSpans, parseSearchQuery, type SearchQuery } from "@purr/search-query";

export interface RegexSearchJob {
  id: number;
  /** The query as typed (`/re/` or `/re/i`), already validated by the server. */
  q: string;
  texts: string[];
}

export interface RegexSearchReply {
  id: number;
  /** `[index, start, end]` of the first match in each text that matches, in order. */
  matches: [number, number, number][];
}

let compiled: { q: string; query: SearchQuery } | null = null;

parentPort?.on("message", (job: RegexSearchJob) => {
  if (compiled?.q !== job.q) compiled = { q: job.q, query: parseSearchQuery(job.q) };
  const { query } = compiled;
  const matches: [number, number, number][] = [];
  job.texts.forEach((text, index) => {
    const span = matchSpans(query, text, 1)[0];
    if (span) matches.push([index, span.start, span.end]);
  });
  const reply: RegexSearchReply = { id: job.id, matches };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
  parentPort?.postMessage(reply);
});
