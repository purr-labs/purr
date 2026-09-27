import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parentPort } from "node:worker_threads";

import { highlightLines } from "@purr/highlight";

import type { HighlightJob, HighlightResult } from "../../src/highlightWorker.ts";

export const CRASH_MARKER = join(tmpdir(), "purr-crashing-worker-flag");

parentPort?.on("message", (job: HighlightJob) => {
  if (!existsSync(CRASH_MARKER)) {
    writeFileSync(CRASH_MARKER, "1");
    process.exit(1);
  }
  const result: HighlightResult = { id: job.id, lines: highlightLines(job.text, job.language) };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
  parentPort?.postMessage(result);
});
