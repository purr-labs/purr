// Runs a `/regex/` search query's matching in a worker, against a deadline.
//
// Why a worker (AGENTS.md §7): a JS regex can backtrack catastrophically, and
// `RegExp` has no way to stop a match once it has started. Run on the server's
// event loop, one slow pattern meeting one long line would stall every request
// of every window until the match ended. A worker keeps the event loop free,
// and ending the worker is the one way to stop the match. It follows
// correspondenceService.ts: a worker per job, ended when the job runs out of
// time or is abandoned. Plain-text queries match in linear time and stay on
// the event loop (diffSearch.ts).
//
// One search opens one matcher: its batches run in order in one worker, all
// against one deadline. A search past its deadline ends the worker and fails
// its next batch with `SearchTimedOutError`; the search keeps what it matched
// before. An idle worker is kept for the next search.
import { Worker } from "node:worker_threads";

import type { MatchSpan } from "@purr/search-query";
import type { RegexSearchJob, RegexSearchReply } from "./regexSearchWorker.ts";

/** How long one regex search may take before it stops with what it found. */
export const REGEX_SEARCH_DEADLINE_MS = 10_000;

/** A regex search ran past its deadline. Not a failure: the search answers with what it found. */
export class SearchTimedOutError extends Error {
  constructor() {
    super("the search ran past its deadline");
    this.name = "SearchTimedOutError";
  }
}

export interface RegexMatcher {
  /**
   * The first match in each of `texts` (null where none), in order. Rejects with
   * `SearchTimedOutError` past the deadline, or with the signal's reason.
   */
  match(texts: readonly string[]): Promise<(MatchSpan | null)[]>;
  /** Done: the worker goes back for the next search (or ends, if it could not finish). */
  close(): void;
}

export interface RegexSearchService {
  /** A matcher for the validated query `q`, its deadline running from now. */
  open(q: string, signal?: AbortSignal): RegexMatcher;
  terminate(): Promise<void>;
}

export const createRegexSearchService = (
  options: { deadlineMs?: number; workerUrl?: URL } = {},
): RegexSearchService => {
  const deadlineMs = options.deadlineMs ?? REGEX_SEARCH_DEADLINE_MS;
  const workerUrl = options.workerUrl ?? new URL("./regexSearchWorker.ts", import.meta.url);
  let idle: Worker | null = null;
  let stopped = false;
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: the workers searches are using, ended on terminate
  const running = new Set<Worker>();

  const take = (): Worker => {
    const worker = idle ?? new Worker(workerUrl);
    idle = null;
    // Never what keeps the server (or a test run) alive.
    worker.unref();
    running.add(worker);
    return worker;
  };
  const end = (worker: Worker): void => {
    running.delete(worker);
    void worker.terminate();
  };
  const give = (worker: Worker): void => {
    running.delete(worker);
    if (idle === null && !stopped) idle = worker;
    else void worker.terminate();
  };

  return {
    open: (q, signal) => {
      if (stopped) throw new Error("the regex search service has stopped");
      const expires = Date.now() + deadlineMs;
      let worker: Worker | null = null;
      // Why the matcher can't go on: it timed out, was abandoned, or its worker failed.
      let ended: { reason: unknown } | null = null;
      let nextId = 1;
      let fail: ((reason: unknown) => void) | null = null;
      const stop = (reason: unknown): void => {
        if (ended) return;
        ended = { reason };
        if (worker) end(worker);
        worker = null;
        fail?.(reason);
      };
      const onAbort = (): void => stop(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();

      return {
        match: (texts) =>
          new Promise<(MatchSpan | null)[]>((resolve, reject) => {
            if (ended) {
              reject(ended.reason);
              return;
            }
            const remaining = expires - Date.now();
            if (remaining <= 0) {
              stop(new SearchTimedOutError());
              reject(ended!.reason);
              return;
            }
            const current = (worker ??= take());
            const id = nextId++;
            const settle = (): void => {
              clearTimeout(timer);
              fail = null;
              current.off("message", onMessage);
              current.off("error", onError);
              current.off("exit", onExit);
            };
            const onMessage = (reply: RegexSearchReply): void => {
              if (reply.id !== id) return;
              settle();
              const spans: (MatchSpan | null)[] = Array.from({ length: texts.length }, () => null);
              for (const [index, from, to] of reply.matches)
                spans[index] = { start: from, end: to };
              resolve(spans);
            };
            const onError = (error: unknown): void => stop(error);
            const onExit = (): void => stop(new Error("the regex search worker exited"));
            fail = (reason) => {
              settle();
              reject(reason);
            };
            const timer = setTimeout(() => stop(new SearchTimedOutError()), remaining);
            current.on("message", onMessage);
            current.on("error", onError);
            current.on("exit", onExit);
            const job: RegexSearchJob = { id, q, texts: [...texts] };
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
            current.postMessage(job);
          }),
        close: () => {
          signal?.removeEventListener("abort", onAbort);
          if (ended) return;
          const reason = new Error("the regex matcher is closed");
          ended = { reason };
          // A worker still matching a batch is never handed to the next search.
          if (worker) (fail ? end : give)(worker);
          worker = null;
          fail?.(reason);
        },
      };
    },
    terminate: async () => {
      stopped = true;
      const all = [...running, ...(idle ? [idle] : [])];
      running.clear();
      idle = null;
      await Promise.all(all.map((worker) => worker.terminate()));
    },
  };
};

let shared: RegexSearchService | null = null;

/** The server's one regex search service, started on first use. */
export const regexSearchService = (): RegexSearchService => {
  shared ??= createRegexSearchService();
  return shared;
};
