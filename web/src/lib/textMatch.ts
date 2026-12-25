// Every match of a search query in texts the client holds.
//
// Why a worker for a regex (AGENTS.md §7): a JS regex can backtrack catastrophically,
// and ending the thread it runs on is the one way to stop it. The deadline's timer
// stays on the main thread, so it fires however busy the worker is. One worker per
// call, ended when the call settles. Plain text matches in linear time and runs inline.
import {
  parseSearchQuery,
  queryProblem,
  type MatchSpan,
  type SearchQuery,
  type SearchQuerySpec,
} from "@purr/search-query";

import { matchEach, type MatchLimits } from "./matchEach.ts";
import type { TextMatchJob, TextMatchReply } from "./textMatchWorker.ts";

/** How long one regex call may match before it answers with what it found. */
export const CLIENT_REGEX_DEADLINE_MS = 2_000;

/** The worker failed, so nothing is known about the texts. */
export class TextMatchError extends Error {}

export interface TextMatches {
  /** Each text's matches, by the text's position. Empty for a text not reached in time. */
  readonly spans: readonly (readonly MatchSpan[])[];
  readonly timedOut: boolean;
  /** Matching stopped at the limit asked for, with more to find. */
  readonly capped?: true;
}

const startWorker = (): Worker =>
  new Worker(new URL("./textMatchWorker.ts", import.meta.url), { type: "module" });

const matchInWorker = (
  job: TextMatchJob,
  signal: AbortSignal | undefined,
  deadlineMs: number,
  createWorker: () => Worker,
): Promise<TextMatches> =>
  new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = createWorker();
    } catch (cause) {
      reject(new TextMatchError("the text match worker did not start", { cause }));
      return;
    }
    const spans: (readonly MatchSpan[])[] = job.texts.map(() => []);

    const end = (): void => {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", onAbort);
      // A terminated worker delivers no further events, so its listeners go with it.
      worker.terminate();
    };
    const fail = (cause?: unknown): void => {
      end();
      reject(new TextMatchError("the text match worker failed", { cause }));
    };
    const onAbort = (): void => {
      end();
      reject(signal?.reason);
    };
    const deadline = setTimeout(() => {
      end();
      resolve({ spans, timedOut: true });
    }, deadlineMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    worker.addEventListener("message", ({ data }: MessageEvent<TextMatchReply>) => {
      if ("done" in data) {
        end();
        resolve({ spans, timedOut: false, ...(data.capped ? { capped: true } : {}) });
      } else {
        spans[data.index] = data.spans;
      }
    });
    worker.addEventListener("error", fail);
    worker.addEventListener("messageerror", fail);
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker's postMessage does not take targetOrigin
      worker.postMessage(job);
    } catch (cause) {
      fail(cause);
    }
  });

/** Whether `matchTexts` answers without a wait: plain text is matched here, a regex in a worker. */
export const matchedAtOnce = (query: SearchQuery): boolean => query.kind === "substring";

/** Every match in each text, in order, or as many as `limit`. Rejects with the signal's reason, or `TextMatchError` when the worker fails. */
export const matchTexts = async (
  query: SearchQuerySpec,
  texts: readonly string[],
  options: MatchLimits & {
    signal?: AbortSignal;
    deadlineMs?: number;
    createWorker?: () => Worker;
  } = {},
): Promise<TextMatches> => {
  const {
    signal,
    deadlineMs = CLIENT_REGEX_DEADLINE_MS,
    createWorker = startWorker,
    ...limits
  } = options;
  signal?.throwIfAborted();
  if (query.text === "" || queryProblem(query)) {
    return { spans: texts.map(() => []), timedOut: false };
  }
  const parsed = parseSearchQuery(query);
  if (matchedAtOnce(parsed)) {
    const spans: (readonly MatchSpan[])[] = texts.map(() => []);
    const capped = matchEach(parsed, texts, limits, (index, found) => {
      spans[index] = found;
    });
    return { spans, timedOut: false, ...(capped ? { capped } : {}) };
  }
  return matchInWorker({ query, texts, ...limits }, signal, deadlineMs, createWorker);
};
