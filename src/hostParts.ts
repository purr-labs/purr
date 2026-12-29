// One server's part of an answer over several. A server that is slow, fails or isn't started keeps
// nothing from the others: it is listed as what it is, and asked again. With one server there is
// no other to answer, so it is waited for and its failure is the request's.

import type { ListHost } from "@purr/api-types";

import { ListChangedError } from "./errorAnswers.ts";
import { LATE_RETRY_MS, type Grace, type ReadPart } from "./grace.ts";
import type { HostAnswers } from "./hostAnswers.ts";
import { HostFailedError, type HostSlots } from "./hostSlots.ts";

/** How soon an answer is asked for again while a server it is of is loading. */
export const LOADING_HOST_RETRY_MS = 2000;
/**
 * As `LOADING_HOST_RETRY_MS`, for a server that failed to answer and may well fail again: as long
 * as one waits after its own first failed read (`toTierAttemptRecord`).
 */
const FAILED_HOST_RETRY_MS = 30_000;

/** What one server came to. */
export interface HostPart<A> {
  readonly said: ListHost;
  readonly answer?: A;
  /** Why it gave no answer, when it was asked. */
  readonly error?: unknown;
}

const loadingPart = (host: string, retryAfterMs: number): HostPart<never> => ({
  said: { host, status: "loading", retryAfterMs },
});

/**
 * Asks `host` for its part, which the function it resolves with puts together once every server's
 * is there. One that isn't ready says so at once, and so does one that isn't done as `grace` ends,
 * or whose account changed since it was asked (null). A failure is logged as that the host
 * `failure`, which is also all that is said of it: what it threw may name anything.
 */
export const readHostPart = async <A>(
  hosts: HostSlots,
  host: string,
  {
    failure,
    signal,
    grace,
    ask,
  }: {
    failure: string;
    signal: AbortSignal;
    grace?: Grace;
    ask: (engine: HostAnswers) => Promise<ReadPart<A | null>>;
  },
): Promise<ReadPart<HostPart<A>>> => {
  const failed = (message: string, error: unknown, retryAfterMs?: number): HostPart<never> => ({
    said: { host, status: "failed", retryAfterMs, remote: { status: "error", message } },
    error,
  });
  const brokeWith = (error: unknown): HostPart<never> => {
    // It answered: that its list is to be read from the start.
    if (error instanceof ListChangedError) return { said: { host, status: "ok" }, error };
    if (hosts.only() !== undefined || signal.aborted) throw error;
    console.error("purr: %s %s", host, failure, error);
    return failed(failure, error, FAILED_HOST_RETRY_MS);
  };
  const state = hosts.phaseOf(host);
  if (state.phase === "loading") return () => loadingPart(host, LOADING_HOST_RETRY_MS);
  if (state.phase === "failed") {
    const { error } = state;
    return () => failed(`could not be started: ${error}`, new HostFailedError(host, error));
  }
  try {
    const part = ask(state.engine).then((read) => (): HostPart<A> => {
      try {
        const answer = read();
        return answer === null
          ? loadingPart(host, LATE_RETRY_MS)
          : { said: { host, status: "ok" }, answer };
      } catch (error) {
        return brokeWith(error);
      }
    });
    if (grace === undefined) return await part;
    return await Promise.race([
      part,
      grace.over.then(() => () => loadingPart(host, LATE_RETRY_MS)),
    ]);
  } catch (error) {
    const broke = brokeWith(error);
    return () => broke;
  }
};

/** What every server came to, put together at once now that the last of them is there. */
export const readTogether = async <P>(parts: readonly Promise<ReadPart<P>>[]): Promise<P[]> =>
  (await Promise.all(parts)).map((part) => part());

/** Waits for the first of `names` that is ready, unless one is. Rejects when none can be. */
export const oneReady = async (
  hosts: HostSlots,
  names: readonly string[],
  signal: AbortSignal,
): Promise<void> => {
  const phases = names.map((name) => hosts.phaseOf(name).phase);
  if (names.length === 0 || phases.includes("ready")) return;
  const loading = names.filter((_, at) => phases[at] === "loading");
  const awaited = loading.length > 0 ? loading : names;
  await Promise.any(awaited.map((name) => hosts.whenReady(name, signal))).catch(
    (failure: unknown) => {
      throw failure instanceof AggregateError ? failure.errors[0] : failure;
    },
  );
};
