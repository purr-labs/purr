import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parentPort } from "node:worker_threads";

import { createEngine, type HighlightEngine } from "../../src/highlight/engine.ts";
import {
  resolveGrammarsDir,
  resolveRuntimeWasm,
  type HighlightJob,
  type HighlightResult,
} from "../../src/highlightWorker.ts";

export const CRASH_MARKER = join(tmpdir(), "purr-crashing-worker-flag");

let engine: HighlightEngine | null = null;

parentPort?.on("message", (job: HighlightJob) => {
  if (!existsSync(CRASH_MARKER)) {
    writeFileSync(CRASH_MARKER, "1");
    process.exit(1);
  }
  void (async () => {
    engine ??= createEngine({
      grammarsDir: resolveGrammarsDir(),
      runtimeWasm: resolveRuntimeWasm(),
    });
    const lines = await engine.highlightLines(job.text, job.language);
    const result: HighlightResult = { id: job.id, lines };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
    parentPort?.postMessage(result);
  })();
});
