// The one wait of a request that asks several accounts: once one has answered well, the others get
// this long, whichever server they are on. And what each gives, which is put together after it.

/** `retryAfterMs` for what missed the wait: it is under way, and lands in a cache of its own. */
export const LATE_RETRY_MS = 1000;

/**
 * What was read for a part of an answer, put together by the one that sends it, as the last thing
 * it does: whatever it has waited for since, no part of an account that changed or is gone goes
 * out (`IdentityContexts.stands`). `null`: the account it was all read as is another now.
 */
export type ReadPart<A> = () => A;

/** One wait for one request. The first account anywhere that answers well starts the clock. */
export interface Grace {
  answered(): void;
  /** Resolves once the time is up. Never, while no account has answered well. */
  readonly over: Promise<void>;
}

export const createGrace = (ms: number): Grace => {
  const { promise, resolve } = Promise.withResolvers<void>();
  let started = false;
  return {
    answered: () => {
      if (started) return;
      started = true;
      // The answer goes out without it once every account has settled: nothing is kept waiting.
      setTimeout(resolve, ms).unref();
    },
    over: promise,
  };
};
