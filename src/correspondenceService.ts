// Runs `previousLine` in one worker with a per-call time budget (design
// 2026-10-03 §2.4). Calls run one at a time, in order. A call past its budget
// terminates the worker and answers `timeout` — a load-dependent result the
// walk treats as a retryable pause, never as a fact about the history. The
// next call starts a fresh worker.
import { Worker } from "node:worker_threads";

import type { CorrespondenceInput, PreviousLine } from "./lineCorrespondence.ts";
import type { CorrespondenceJob, CorrespondenceResult } from "./lineCorrespondenceWorker.ts";

export type CorrespondenceAnswer = PreviousLine | { kind: "timeout" };

export interface CorrespondenceService {
  run(input: CorrespondenceInput, signal?: AbortSignal): Promise<CorrespondenceAnswer>;
  terminate(): Promise<void>;
}

const DEFAULT_BUDGET_MS = 200;

interface Pending {
  input: CorrespondenceInput;
  signal: AbortSignal | undefined;
  resolve: (answer: CorrespondenceAnswer) => void;
  reject: (reason: unknown) => void;
}

export const createCorrespondenceService = (
  options: { budgetMs?: number; workerUrl?: URL } = {},
): CorrespondenceService => {
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const workerUrl = options.workerUrl ?? new URL("./lineCorrespondenceWorker.ts", import.meta.url);
  const queue: Pending[] = [];
  let worker: Worker | null = null;
  let running = false;
  let nextId = 1;
  let stopped = false;

  const kill = (): void => {
    const current = worker;
    worker = null;
    if (current) void current.terminate();
  };

  const pump = (): void => {
    if (running || stopped) return;
    const pending = queue.shift();
    if (!pending) return;
    if (pending.signal?.aborted) {
      pending.reject(pending.signal.reason);
      pump();
      return;
    }
    running = true;
    const current = worker ?? new Worker(workerUrl);
    // Never what keeps the server (or a test run) alive.
    current.unref();
    worker = current;
    const id = nextId++;
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pending.signal?.removeEventListener("abort", onAbort);
      current.off("message", onMessage);
      current.off("error", onError);
      current.off("exit", onExit);
      running = false;
      settle();
      pump();
    };
    const onMessage = (reply: CorrespondenceResult): void => {
      if (reply.id === id) finish(() => pending.resolve(reply.result));
    };
    const onError = (error: unknown): void => {
      if (worker === current) worker = null;
      finish(() => pending.reject(error));
    };
    const onExit = (): void => {
      if (worker === current) worker = null;
      finish(() => pending.reject(new Error("the line correspondence worker exited")));
    };
    const onAbort = (): void => {
      kill();
      finish(() => pending.reject(pending.signal?.reason));
    };
    const timer = setTimeout(() => {
      kill();
      finish(() => pending.resolve({ kind: "timeout" }));
    }, budgetMs);
    current.on("message", onMessage);
    current.on("error", onError);
    current.on("exit", onExit);
    pending.signal?.addEventListener("abort", onAbort, { once: true });
    const job: CorrespondenceJob = { id, input: pending.input };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
    current.postMessage(job);
  };

  return {
    run: (input, signal) =>
      new Promise<CorrespondenceAnswer>((resolve, reject) => {
        if (stopped) {
          reject(new Error("the line correspondence service has stopped"));
          return;
        }
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        queue.push({ input, signal, resolve, reject });
        pump();
      }),
    terminate: async () => {
      stopped = true;
      for (const pending of queue.splice(0)) {
        pending.reject(new Error("the line correspondence service has stopped"));
      }
      const current = worker;
      worker = null;
      if (current) await current.terminate();
    },
  };
};

let shared: CorrespondenceService | null = null;

/** The server's one correspondence service, started on first use. */
export const correspondenceService = (): CorrespondenceService => {
  shared ??= createCorrespondenceService();
  return shared;
};
