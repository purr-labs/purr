// One highlight job at a time, off the server's event loop: a 5,000-line
// file is ~0.45s of highlight.js, which on the main thread would stall
// every other request. See src/highlightService.ts.
import { parentPort } from "node:worker_threads";

import { highlightLines } from "@purr/highlight";

export interface HighlightJob {
  id: number;
  text: string;
  language: string;
}

export interface HighlightResult {
  id: number;
  lines: string[] | null;
}

parentPort?.on("message", (job: HighlightJob) => {
  const result: HighlightResult = { id: job.id, lines: highlightLines(job.text, job.language) };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
  parentPort?.postMessage(result);
});
