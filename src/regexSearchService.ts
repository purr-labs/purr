// Runs a regex search query's matching in a worker, against a deadline.
//
// Why a worker (AGENTS.md §7): a JS regex can backtrack catastrophically, and
// `RegExp` has no way to stop a match once it has started. Run on the server's
// event loop, a slow pattern meeting a file of lines it backtracks on would
// stall every request of every window for as long as the file is long. A
// worker keeps the event loop free, and ending the worker is the one way to
// stop the match. It follows correspondenceService.ts: a worker per job, ended
// when the job runs out of time or is abandoned. Plain-text queries match in
// linear time and stay on the event loop (diffSearch.ts).
//
// One search opens one matcher: one deadline, counted from `open`, and its
// batches run in order in one worker. The matcher's `signal` aborts at the
// deadline (with `SearchTimedOutError`) or with the search's own signal, so
// whatever else the search waits on (git grep) stops with it. A batch cut off
// keeps the matches its worker had found (`SearchTimedOutError.found`), which
// it writes to shared memory as it goes. An idle worker is kept for the next
// search.
import { Worker } from "node:worker_threads";

import type { MatchSpan, SearchQuerySpec } from "@purr/search-query";
import type { RegexSearchJob, RegexSearchReply } from "./regexSearchWorker.ts";

/** How long one regex search may match before it stops with what it found. */
export const REGEX_SEARCH_DEADLINE_MS = 10_000;

/** A regex search ran past its deadline. Not a failure: the search answers with what it found. */
export class SearchTimedOutError extends Error {
  /** The batch it cut off: the matches found in it before the deadline (null elsewhere). */
  readonly found: readonly (MatchSpan | null)[];
  constructor(found: readonly (MatchSpan | null)[] = []) {
    super("the search ran past its deadline");
    this.name = "SearchTimedOutError";
    this.found = found;
  }
}

export interface RegexMatcher {
  /** Aborts at the deadline (reason: `SearchTimedOutError`), or with the search's signal. */
  readonly signal: AbortSignal;
  /**
   * The first match in each of `texts` (null where none), in order. One batch at a time.
   * Rejects with `SearchTimedOutError` past the deadline, or with the signal's reason.
   */
  match(texts: readonly string[]): Promise<(MatchSpan | null)[]>;
  /** Done: the worker goes back for the next search (or ends, if it is still matching). */
  close(): void;
}

export interface RegexSearchService {
  /** A matcher for the validated query `q`, its deadline running from now. */
  open(q: SearchQuerySpec, signal?: AbortSignal): RegexMatcher;
  terminate(): Promise<void>;
}

export const createRegexSearchService = (
  options: { deadlineMs?: number; workerUrl?: URL } = {},
): RegexSearchService => {
  const deadlineMs = options.deadlineMs ?? REGEX_SEARCH_DEADLINE_MS;
  const workerUrl = options.workerUrl ?? new URL("./regexSearchWorker.ts", import.meta.url);
  let stopped = false;
  let idle: Worker | null = null;
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: every worker not yet ended, ended on terminate
  const live = new Set<Worker>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: how to stop each open matcher, on terminate
  const openMatchers = new Set<(reason: unknown) => void>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: workers still ending, which terminate awaits
  const ending = new Set<Promise<unknown>>();

  const retire = (worker: Worker): void => {
    if (!live.delete(worker)) return;
    if (idle === worker) idle = null;
    const ended = worker.terminate().catch(() => {});
    ending.add(ended);
    void ended.finally(() => ending.delete(ended));
  };
  const take = (): Worker => {
    const kept = idle;
    idle = null;
    if (kept) return kept;
    const worker = new Worker(workerUrl);
    // Never what keeps the server (or a test run) alive.
    worker.unref();
    live.add(worker);
    // For its whole life, not just a batch: a worker that dies idle is never handed out.
    worker.once("exit", () => retire(worker));
    worker.on("error", () => retire(worker));
    return worker;
  };
  const give = (worker: Worker): void => {
    if (!live.has(worker)) return;
    if (idle === null && !stopped) idle = worker;
    else retire(worker);
  };

  return {
    open: (q, signal) => {
      if (stopped) throw new Error("the regex search service has stopped");
      const controller = new AbortController();
      let worker: Worker | null = null;
      // The batch in flight, and how to end it.
      let pending: ((reason: unknown) => void) | null = null;
      let nextId = 1;

      const finish = (): void => {
        clearTimeout(deadline);
        signal?.removeEventListener("abort", onAbort);
        openMatchers.delete(stop);
      };
      const stop = (reason: unknown): void => {
        if (controller.signal.aborted) return;
        finish();
        controller.abort(reason);
        if (worker) retire(worker);
        worker = null;
        pending?.(reason);
      };
      const deadline = setTimeout(() => stop(new SearchTimedOutError()), deadlineMs);
      const onAbort = (): void => stop(signal?.reason);
      openMatchers.add(stop);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();

      return {
        signal: controller.signal,
        match: (texts) =>
          new Promise<(MatchSpan | null)[]>((resolve, reject) => {
            if (controller.signal.aborted) {
              reject(controller.signal.reason);
              return;
            }
            if (pending) {
              reject(new Error("a regex matcher matches one batch at a time"));
              return;
            }
            const current = worker && live.has(worker) ? worker : take();
            worker = current;
            const id = nextId++;
            const found = new SharedArrayBuffer(4 * (1 + 3 * texts.length));
            const spans = (): (MatchSpan | null)[] => {
              const view = new Int32Array(found);
              const result: (MatchSpan | null)[] = Array.from({ length: texts.length }, () => null);
              const count = Atomics.load(view, 0);
              for (let i = 0; i < count; i++) {
                const at = 1 + 3 * i;
                result[view[at]!] = { start: view[at + 1]!, end: view[at + 2]! };
              }
              return result;
            };
            const done = (): void => {
              pending = null;
              current.off("message", onMessage);
              current.off("exit", onExit);
            };
            const onMessage = (reply: RegexSearchReply): void => {
              if (reply.id !== id) return;
              done();
              resolve(spans());
            };
            const onExit = (): void => stop(new Error("the regex search worker exited"));
            pending = (reason) => {
              done();
              reject(
                reason instanceof SearchTimedOutError ? new SearchTimedOutError(spans()) : reason,
              );
            };
            current.on("message", onMessage);
            current.once("exit", onExit);
            const job: RegexSearchJob = { id, q, texts, found };
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
            current.postMessage(job);
          }),
        close: () => {
          if (controller.signal.aborted) return;
          finish();
          controller.abort(new Error("the regex matcher is closed"));
          const current = worker;
          worker = null;
          if (!current) return;
          // A worker still matching a batch is never handed to the next search.
          if (pending) {
            retire(current);
            pending(controller.signal.reason);
          } else {
            give(current);
          }
        },
      };
    },
    terminate: async () => {
      stopped = true;
      for (const stop of openMatchers) stop(new Error("the regex search service has stopped"));
      for (const worker of live) retire(worker);
      // Settles once every worker has exited, those already ending included.
      await Promise.all(ending);
    },
  };
};

let shared: RegexSearchService | null = null;

/** The server's one regex search service, started on first use. */
export const regexSearchService = (): RegexSearchService => {
  shared ??= createRegexSearchService();
  return shared;
};
