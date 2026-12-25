// A regex search query's matching, off the server's event loop: a pattern that
// backtracks catastrophically can hold the thread that runs it for as long as there are
// lines to match, and only ending the thread stops it. See src/regexSearchService.ts.
import { parentPort } from "node:worker_threads";

import {
  matchSpans,
  parseSearchQuery,
  querySpecKey,
  type SearchQuery,
  type SearchQuerySpec,
} from "@purr/search-query";

export interface RegexSearchJob {
  id: number;
  /** The query, already validated by the server. */
  q: SearchQuerySpec;
  texts: readonly string[];
  /**
   * Where the matches go as they are found, so those before a line that never finishes
   * outlive the worker: slot 0 counts them, then `[index, start, end]` for each, in order.
   * Each is written before the count that includes it.
   */
  found: SharedArrayBuffer;
}

/** The batch is done: every match is in `found`. */
export interface RegexSearchReply {
  id: number;
}

let compiled: { key: string; query: SearchQuery } | null = null;

parentPort?.on("message", (job: RegexSearchJob) => {
  const key = querySpecKey(job.q);
  if (compiled?.key !== key) compiled = { key, query: parseSearchQuery(job.q) };
  const { query } = compiled;
  const found = new Int32Array(job.found);
  let count = 0;
  for (let index = 0; index < job.texts.length; index++) {
    const span = matchSpans(query, job.texts[index]!, 1)[0];
    if (!span) continue;
    const at = 1 + 3 * count;
    found[at] = index;
    found[at + 1] = span.start;
    found[at + 2] = span.end;
    count += 1;
    Atomics.store(found, 0, count);
  }
  const reply: RegexSearchReply = { id: job.id };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
  parentPort?.postMessage(reply);
});
