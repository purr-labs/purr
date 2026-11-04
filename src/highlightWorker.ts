// One highlight job at a time per worker, off the server's event loop, backed
// by tree-sitter WebAssembly grammars. See src/highlightService.ts and
// src/highlight/engine.ts.
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parentPort, workerData } from "node:worker_threads";

import { createEngine, type HighlightEngine } from "./highlight/engine.ts";
import type { GrammarId } from "./highlight/policy.ts";

/**
 * WebAssembly linear memory grows to a file's peak and never shrinks (§4.5).
 * A worker that has just highlighted a file larger than this threshold marks
 * its result `retire: true` so the pool replaces it after resolving the job.
 */
export const WORKER_RETIRE_THRESHOLD_CHARS = 512 * 1024;

export interface HighlightWorkerData {
  retireThresholdChars?: number;
}

export interface HighlightJob {
  id: number;
  text: string;
  language: string;
}

export interface HighlightWarmMessage {
  type: "warm";
  grammars: GrammarId[];
}

export type HighlightWorkerMessage = HighlightJob | HighlightWarmMessage;

/** Sent when a warm-up has finished (or failed): the worker is ready for jobs. */
export interface HighlightWarmedMessage {
  type: "warmed";
}

export interface HighlightResult {
  id: number;
  lines?: string[] | null;
  error?: string;
  retire?: boolean;
  loadedGrammars?: GrammarId[];
}

export type HighlightWorkerReply = HighlightResult | HighlightWarmedMessage;

/**
 * Resolves the tree-sitter grammars directory in precedence order (§8):
 * 1. `PURR_GRAMMARS_DIR` environment variable;
 * 2. `./grammars` next to the worker module (desktop sidecar bundle);
 * 3. `@purr-labs/purr-grammars` resolved via `import.meta.resolve`;
 * 4. `../grammars/dist` relative to the worker module (`bun grammars/build.ts` output).
 */
export const resolveGrammarsDir = (
  moduleUrl: string = import.meta.url,
  resolvePackage: (specifier: string) => string = (specifier) => import.meta.resolve(specifier),
): string => {
  const envDir = process.env.PURR_GRAMMARS_DIR?.trim();
  if (envDir) {
    if (!existsSync(envDir)) {
      throw new Error(
        `Tree-sitter grammars directory from PURR_GRAMMARS_DIR does not exist: ${envDir}`,
      );
    }
    return envDir;
  }

  const bundledDir = fileURLToPath(new URL("./grammars", moduleUrl));
  if (existsSync(bundledDir)) {
    return bundledDir;
  }

  for (const specifier of [
    "@purr-labs/purr-grammars/package.json",
    "@purr-labs/purr-grammars/manifest.json",
    "@purr-labs/purr-grammars",
  ]) {
    try {
      const resolved = fileURLToPath(resolvePackage(specifier));
      const dir = specifier.endsWith(".json") ? dirname(resolved) : resolved;
      if (existsSync(dir)) return dir;
    } catch {
      // Try next candidate.
    }
  }

  const repoDistDir = fileURLToPath(new URL("../grammars/dist", moduleUrl));
  if (existsSync(repoDistDir)) {
    return repoDistDir;
  }

  throw new Error(
    "Unable to locate tree-sitter grammars: install @purr-labs/purr-grammars, run `bun grammars/build.ts`, or set PURR_GRAMMARS_DIR",
  );
};

/**
 * Resolves the `web-tree-sitter.wasm` runtime binary (§8):
 * 1. `./grammars/web-tree-sitter.wasm` next to the worker module (desktop bundle);
 * 2. `web-tree-sitter/web-tree-sitter.wasm` via `import.meta.resolve`.
 */
export const resolveRuntimeWasm = (
  moduleUrl: string = import.meta.url,
  resolvePackage: (specifier: string) => string = (specifier) => import.meta.resolve(specifier),
): string => {
  const bundledWasm = fileURLToPath(new URL("./grammars/web-tree-sitter.wasm", moduleUrl));
  if (existsSync(bundledWasm)) {
    return bundledWasm;
  }
  try {
    const resolved = fileURLToPath(resolvePackage("web-tree-sitter/web-tree-sitter.wasm"));
    if (existsSync(resolved)) return resolved;
  } catch {
    // Fall through to descriptive error.
  }
  throw new Error(
    "Unable to locate web-tree-sitter.wasm: bundle ./grammars/web-tree-sitter.wasm next to highlightWorker or install web-tree-sitter",
  );
};

let engine: HighlightEngine | null = null;
let engineGrammarsDir: string | null = null;

const getEngine = (): HighlightEngine => {
  const grammarsDir = resolveGrammarsDir();
  if (!engine || engineGrammarsDir !== grammarsDir) {
    const runtimeWasm = resolveRuntimeWasm();
    engine = createEngine({ grammarsDir, runtimeWasm });
    engineGrammarsDir = grammarsDir;
  }
  return engine;
};

const isWarmMessage = (msg: HighlightWorkerMessage): msg is HighlightWarmMessage =>
  "type" in msg && msg.type === "warm";

const handleWarm = async (msg: HighlightWarmMessage): Promise<void> => {
  try {
    await getEngine().warmGrammars(msg.grammars);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`purr: highlight worker warm-up failed: ${message}`);
  }
  const warmed: HighlightWarmedMessage = { type: "warmed" };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
  parentPort?.postMessage(warmed);
};

const readRetireThresholdChars = (data: unknown): number => {
  if (
    typeof data === "object" &&
    data !== null &&
    "retireThresholdChars" in data &&
    typeof data.retireThresholdChars === "number"
  ) {
    return data.retireThresholdChars;
  }
  return WORKER_RETIRE_THRESHOLD_CHARS;
};

const retireThresholdChars = readRetireThresholdChars(workerData);

const handleJob = async (job: HighlightJob): Promise<void> => {
  try {
    const eng = getEngine();
    const lines = await eng.highlightLines(job.text, job.language);
    const loadedGrammars = eng.loadedGrammars();
    const result: HighlightResult =
      lines !== null && job.text.length > retireThresholdChars
        ? { id: job.id, lines, retire: true, loadedGrammars }
        : { id: job.id, lines, loadedGrammars };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
    parentPort?.postMessage(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const loadedGrammars = engine?.loadedGrammars() ?? [];
    const result: HighlightResult =
      job.text.length > retireThresholdChars
        ? { id: job.id, error: message, retire: true, loadedGrammars }
        : { id: job.id, error: message, loadedGrammars };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
    parentPort?.postMessage(result);
  }
};

let jobChain = Promise.resolve();

parentPort?.on("message", (msg: HighlightWorkerMessage) => {
  jobChain = jobChain.then(() => (isWarmMessage(msg) ? handleWarm(msg) : handleJob(msg)));
});
