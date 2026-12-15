import type { Account, AccountScoped } from "./account/account.ts";
import { AccountChangedError, SignedOutError } from "./account/account.ts";
import { AccountNotWritableError } from "./githubTransport.ts";
import { RateLimitedError } from "./github.ts";
import { isNetworkError } from "./connectivity.ts";

export type Invalidation = { on: "generation" } | { on: "shared" } | { on: "never"; why: string };

export type Classified<V> =
  | { kind: "ok"; value: V }
  | { kind: "failure"; value: V; retryAt?: number }
  | { kind: "account"; value: V };

export interface CachePolicy {
  name: string;
  invalidation: Invalidation;
  okTtlMs: number;
  failureTtlMs: number;
  maxEntries: number;
}

export type WeakCachePolicy = Omit<CachePolicy, "maxEntries">;

export interface Answer<V> {
  value: V;
  kind: "ok" | "failure" | "account";
  /** For failures: the effective expiry (retryAt, else settledAt + failureTtlMs). */
  retryAt?: number;
  /**
   * Limited guarantee: evaluates currency solely with respect to account generation.
   * - `{ on: "generation" }`: true while the account is still in the generation
   *   the answer settled in; it turns false after a generation change.
   * - `{ on: "shared" }`: fixed at settlement. A loaded answer is current iff the
   *   generation of the account it was fetched by (`get`'s `opts.account`, else the
   *   cache's) did not change during its load (it passed the publication gate);
   *   an answer read from a stored entry, or given to `put`, is always current.
   * - `{ on: "never" }`: always true.
   * Does NOT check controller disposal, reset epochs, or session identity;
   * callers needing stronger publication gates must compose this with controller checks (e.g. captureCurrency).
   */
  isCurrent(): boolean;
}

export interface Cache<K, V> {
  /**
   * Retrieves a cached value or executes `load()` to populate it.
   * Concurrent calls for the same key join the in-flight load (single-flight).
   * Reentrant calls from inside `load()` for the same key also join.
   * If the cache is disposed, `get()` rejects immediately with `DisposedError`.
   *
   * `opts.account` (shared caches only; any other policy rejects): the account `load`
   * fetches through, when it is not the cache's own. The publication gate, and whether a
   * later caller joins this load, follow that account's generation instead.
   */
  get(
    k: K,
    load: () => Promise<Classified<V>>,
    opts?: { account?: CacheAccount },
  ): Promise<Answer<V>>;

  /**
   * Returns the cached answer if settled and currently valid, or `undefined`.
   * Returns `undefined` if the cache is disposed.
   */
  peek(k: K): Answer<V> | undefined;

  /**
   * Returns the last settled `"ok"` answer for `k` from the current account
   * generation, even if its TTL has expired, or `undefined` if none exists
   * (or if the cache is disposed).
   */
  peekStale(k: K): Answer<V> | undefined;

  /** Deletes the entry for key `k`. */
  delete(k: K): void;

  /**
   * Stores `value` under the CURRENT generation as a settled entry,
   * replacing any settled or in-flight entry's storage slot identity-safely.
   * In-flight loads for that key will not overwrite the put value.
   */
  put(k: K, value: Classified<V>): void;

  /** Clears all stored and settled entries. In-flight loads will not be retained upon settlement. */
  clear(): void;

  /**
   * Disposes the cache:
   * - Unregisters from the account registry.
   * - Clears internal storage.
   * - Subsequent `get()` calls reject; subsequent `peek()` calls return `undefined`.
   * - In-flight loads already started will still resolve to their callers with generation-based `isCurrent()`, but will not be retained.
   */
  dispose(): void;
}

export interface DisposerScope {
  /**
   * Adds a disposer function to the scope.
   * If the scope is already disposed, the disposer runs immediately.
   */
  add(dispose: () => void): void;

  /**
   * Disposes the scope, executing all registered disposers.
   * Idempotent: subsequent calls have no effect.
   * If any disposer throws, the error is logged and remaining disposers continue.
   */
  dispose(): void;
}

/**
 * Creates a DisposerScope to manage resource lifetimes.
 */
export function createDisposerScope(): DisposerScope {
  const disposers = new Set<() => void>();
  let disposed = false;
  return {
    add(dispose: () => void): void {
      if (disposed) {
        dispose();
        return;
      }
      disposers.add(dispose);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const d of disposers) {
        try {
          d();
        } catch (error) {
          console.error("purr: disposer threw error:", error);
        }
      }
      disposers.clear();
    },
  };
}

export class DisposedError extends Error {
  constructor(message = "disposed") {
    super(message);
    this.name = "DisposedError";
  }
}

export interface DisposeHandle {
  (): void;
  dispose(): void;
}

export type CacheAccount = Pick<Account, "generation" | "registerScoped">;

export function registerAccountScoped(
  account: CacheAccount,
  scope: DisposerScope,
  entry: AccountScoped,
): DisposeHandle {
  let unregister: (() => void) | undefined = account.registerScoped(entry);
  const dispose = (): void => {
    if (unregister) {
      const fn = unregister;
      unregister = undefined;
      fn();
    }
  };
  scope.add(dispose);
  return Object.assign(dispose, { dispose });
}

export interface SessionOwner {
  scope: DisposerScope;
  account: Account;
}

/**
 * What a session's caches are owned by: its scope, and the account it is served as when a GitHub
 * account serves it. A change a local provider serves has none.
 */
export type CacheOwner = SessionOwner | { scope: DisposerScope; account?: undefined };

export interface OwnedSession {
  owner: SessionOwner;
}

export function ownerOf<O extends CacheOwner>(session: { owner: O }): O {
  return session.owner;
}

export function maybeOwnerOf(session: unknown): CacheOwner | undefined {
  if (!session || typeof session !== "object") return undefined;
  if ("owner" in session && session.owner) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- duck-typing optional owner
    return session.owner as CacheOwner;
  }
  return undefined;
}

export interface CurrencyController {
  readonly resetEpoch: number;
  isDisposed?(): boolean;
}

export interface CurrencyCheck {
  check(): boolean;
  readonly resetEpoch: number;
  readonly accountGeneration?: number;
}

export function captureCurrency(
  controller: CurrencyController,
  account?: Pick<Account, "generation"> | null,
): CurrencyCheck {
  const capturedResetEpoch = controller.resetEpoch;
  const capturedAccountGen = account ? account.generation() : undefined;
  return {
    get resetEpoch() {
      return capturedResetEpoch;
    },
    get accountGeneration() {
      return capturedAccountGen;
    },
    check(): boolean {
      if (controller.isDisposed?.()) return false;
      if (controller.resetEpoch !== capturedResetEpoch) return false;
      if (account && account.generation() !== capturedAccountGen) return false;
      return true;
    },
  };
}

/**
 * Memoizes owner-scoped cache or controller bundles on an owner object (such as DisposerScope or Session).
 */
export function createWeakOwnerMemo<O extends object, T>(create: (owner: O) => T): (owner: O) => T {
  const map = new WeakMap<O, T>();
  return (owner: O): T => {
    let cached = map.get(owner);
    if (!cached) {
      cached = create(owner);
      map.set(owner, cached);
    }
    return cached;
  };
}

/**
 * Checks whether an error is a typed account-lifecycle error using error classes, never name strings.
 */
export function isAccountError(
  error: unknown,
): error is SignedOutError | AccountChangedError | AccountNotWritableError {
  return (
    error instanceof SignedOutError ||
    error instanceof AccountChangedError ||
    error instanceof AccountNotWritableError
  );
}

/**
 * Parses an ISO-8601 or date-string reset timestamp into epoch milliseconds.
 * Returns undefined if resetAt is absent or invalid.
 */
export function parseResetAtMs(resetAt: string | undefined): number | undefined {
  if (!resetAt) return undefined;
  const ms = Date.parse(resetAt);
  return Number.isNaN(ms) ? undefined : ms;
}

export interface ReservationDenialPolicy {
  now?: () => number;
  errorTtlMs: number;
  budgetBackoffMs?: number;
  stagger?: number;
  treatBudgetAsRateLimit?: boolean;
}

export interface ClassifiedReservationDenial<R extends string = string> {
  reason: R;
  resetAt?: string;
  retryAt: number;
}

/**
 * Classifies a budget reservation refusal and determines its retry deadline according to provider policy.
 */
export function classifyReservationDenial<R extends string>(
  reservation: { ok: false; reason: R; resetAt?: string },
  policy: ReservationDenialPolicy,
): ClassifiedReservationDenial<R> {
  const now = policy.now?.() ?? Date.now();
  const isRateLimited =
    reservation.reason === "rate-limited" ||
    (policy.treatBudgetAsRateLimit === true && reservation.reason === "budget");
  let retryAt: number;
  if (isRateLimited) {
    const at = parseResetAtMs(reservation.resetAt);
    retryAt = (at !== undefined ? at : now + policy.errorTtlMs) + (policy.stagger ?? 0);
  } else if (policy.budgetBackoffMs !== undefined) {
    retryAt = now + policy.budgetBackoffMs;
  } else {
    retryAt = now + policy.errorTtlMs;
  }
  return {
    reason: reservation.reason,
    ...(reservation.resetAt !== undefined ? { resetAt: reservation.resetAt } : {}),
    retryAt,
  };
}

export interface RemoteErrorClassificationPolicy {
  now?: () => number;
  errorTtlMs: number;
  stagger?: number;
  startGen?: number;
  account?: Pick<Account, "generation">;
  budget?: { markExhausted(resource: "graphql" | "rest", resetAt: string): void };
  resource?: "graphql" | "rest";
}

export type ClassifiedRemoteError =
  | { kind: "rate-limited"; resetAt?: string; retryAt: number }
  | { kind: "account"; error: SignedOutError | AccountChangedError | AccountNotWritableError }
  | { kind: "offline"; retryAt: number }
  | { kind: "error"; error: unknown; retryAt: number };

/**
 * Classifies a remote error (rate-limited, account-change/sign-out, offline, or failure)
 * protecting budget exhaustion writes by account generation.
 */
export function classifyRemoteError(
  error: unknown,
  policy: RemoteErrorClassificationPolicy,
): ClassifiedRemoteError {
  const now = policy.now?.() ?? Date.now();
  const stagger = policy.stagger ?? 0;
  if (error instanceof RateLimitedError) {
    if (
      policy.budget &&
      policy.account &&
      policy.startGen !== undefined &&
      policy.account.generation() === policy.startGen &&
      error.resetAt !== undefined
    ) {
      policy.budget.markExhausted(policy.resource ?? "graphql", error.resetAt);
    }
    const resetAtMs = parseResetAtMs(error.resetAt);
    const retryAt = (resetAtMs !== undefined ? resetAtMs : now + policy.errorTtlMs) + stagger;
    return {
      kind: "rate-limited",
      ...(error.resetAt !== undefined ? { resetAt: error.resetAt } : {}),
      retryAt,
    };
  }
  if (isAccountError(error)) {
    return { kind: "account", error };
  }
  if (isNetworkError(error)) {
    return { kind: "offline", retryAt: now + policy.errorTtlMs };
  }
  return {
    kind: "error",
    error,
    retryAt: now + policy.errorTtlMs,
  };
}

interface CacheEntryInternal<V> {
  settled: boolean;
  generation?: number;
  value?: V;
  kind?: "ok" | "failure" | "account";
  retryAt?: number;
  expiresAt?: number;
  settledAt?: number;
  staleOk?: { value: V; generation?: number };
  /** In flight: the account whose generation gates this load (`generation` is its start). */
  gate?: CacheAccount;
  promise: Promise<Answer<V>>;
}

interface CacheStorage<SK, V> {
  get(key: SK): CacheEntryInternal<V> | undefined;
  set(key: SK, entry: CacheEntryInternal<V>): void;
  delete(key: SK): void;
  clear(): void;
  onSettled?(key: SK, entry: CacheEntryInternal<V>): void;
}

function createMapStorage<V>(
  maxEntries: number,
  makeMap: <MK, MV>() => Map<MK, MV> = () => new Map(),
): CacheStorage<string, V> {
  const entries = makeMap<string, CacheEntryInternal<V>>();
  const settledKeys = new Set<string>();

  return {
    get(sk: string): CacheEntryInternal<V> | undefined {
      return entries.get(sk);
    },
    set(sk: string, entry: CacheEntryInternal<V>): void {
      settledKeys.delete(sk);
      entries.set(sk, entry);
    },
    delete(sk: string): void {
      settledKeys.delete(sk);
      entries.delete(sk);
    },
    clear(): void {
      settledKeys.clear();
      entries.clear();
    },
    onSettled(sk: string, entry: CacheEntryInternal<V>): void {
      // Eviction order is FIFO by settlement time (oldest settled entry evicted first, not access-based LRU):
      settledKeys.delete(sk);
      settledKeys.add(sk);
      entries.set(sk, entry);
      while (settledKeys.size > maxEntries) {
        const oldestKey = settledKeys.values().next().value!;
        settledKeys.delete(oldestKey);
        entries.delete(oldestKey);
      }
    },
  };
}

function createWeakStorage<K extends object, V>(): CacheStorage<K, V> {
  let map = new WeakMap<K, CacheEntryInternal<V>>();

  return {
    get(k: K): CacheEntryInternal<V> | undefined {
      return map.get(k);
    },
    set(k: K, entry: CacheEntryInternal<V>): void {
      map.set(k, entry);
    },
    delete(k: K): void {
      map.delete(k);
    },
    clear(): void {
      map = new WeakMap<K, CacheEntryInternal<V>>();
    },
  };
}

const computeExpiry = <V>(
  classified: Classified<V>,
  settledAt: number,
  policy: { okTtlMs: number; failureTtlMs: number },
): { expiresAt: number | undefined; retryAt: number | undefined } => {
  if (classified.kind === "failure") {
    const effectiveRetryAt =
      classified.retryAt !== undefined ? classified.retryAt : settledAt + policy.failureTtlMs;
    return { expiresAt: effectiveRetryAt, retryAt: effectiveRetryAt };
  }
  if (classified.kind === "ok") {
    return { expiresAt: settledAt + policy.okTtlMs, retryAt: undefined };
  }
  return { expiresAt: undefined, retryAt: undefined };
};

const makeIsCurrent = (
  followsGeneration: boolean,
  account: CacheAccount | undefined,
  accountGeneration: number | undefined,
): (() => boolean) => {
  if (!followsGeneration) return () => true;
  return () => account !== undefined && account.generation() === accountGeneration;
};

function createCacheCore<K, SK, V>(
  policy: {
    name: string;
    invalidation: Invalidation;
    okTtlMs: number;
    failureTtlMs: number;
  },
  deps: { account?: CacheAccount; scope: DisposerScope; now?: () => number },
  toStorageKey: (k: K) => SK,
  storage: CacheStorage<SK, V>,
): Cache<K, V> {
  const now = deps.now ?? Date.now;
  // "generation" and "shared" both gate publication on the generation at load start;
  // only "generation" also ties stored entries to it and registers an account-scoped reset.
  const gatesPublication = policy.invalidation.on !== "never";
  const followsGeneration = policy.invalidation.on === "generation";
  const account = deps.account;

  if (gatesPublication && !account) {
    throw new Error(
      `Cache "${policy.name}" with invalidation { on: "${policy.invalidation.on}" } requires deps.account`,
    );
  }

  let disposed = false;
  let unregisterScoped: (() => void) | undefined;

  const isGenerationCurrent = (generation: number | undefined): boolean => {
    if (!followsGeneration) return true;
    return account !== undefined && generation === account.generation();
  };

  const isEntryValid = (entry: CacheEntryInternal<V>): boolean => {
    if (!entry.settled) return false;
    if (!isGenerationCurrent(entry.generation)) {
      return false;
    }
    if (entry.expiresAt !== undefined && now() >= entry.expiresAt) {
      return false;
    }
    return true;
  };

  // A load that is not published leaves no entry, except that a shared cache keeps the
  // last good answer it carried (still valid across generations) as an expired ok entry.
  const dropFailedLoad = (sk: SK, entry: CacheEntryInternal<V>): void => {
    if (policy.invalidation.on !== "shared" || !entry.staleOk) {
      storage.delete(sk);
      return;
    }
    const kept: CacheEntryInternal<V> = {
      settled: true,
      generation: entry.staleOk.generation,
      value: entry.staleOk.value,
      kind: "ok",
      expiresAt: 0,
      settledAt: 0,
      promise: Promise.resolve({
        value: entry.staleOk.value,
        kind: "ok",
        isCurrent: () => true,
      }),
    };
    storage.set(sk, kept);
    storage.onSettled?.(sk, kept);
  };

  const toAnswer = (entry: CacheEntryInternal<V>): Answer<V> => {
    return {
      value: entry.value!,
      kind: entry.kind!,
      retryAt: entry.retryAt,
      isCurrent: makeIsCurrent(followsGeneration, account, entry.generation),
    };
  };

  const cache: Cache<K, V> = {
    peek(k: K): Answer<V> | undefined {
      if (disposed) return undefined;
      const sk = toStorageKey(k);
      const entry = storage.get(sk);
      if (!entry || !isEntryValid(entry)) {
        return undefined;
      }
      return toAnswer(entry);
    },

    peekStale(k: K): Answer<V> | undefined {
      if (disposed) return undefined;
      const sk = toStorageKey(k);
      const entry = storage.get(sk);
      if (!entry) return undefined;
      if (entry.settled && entry.kind === "ok") {
        if (!isGenerationCurrent(entry.generation)) {
          return undefined;
        }
        return toAnswer(entry);
      }
      if (entry.staleOk && isGenerationCurrent(entry.staleOk.generation)) {
        return {
          value: entry.staleOk.value,
          kind: "ok",
          retryAt: undefined,
          isCurrent: makeIsCurrent(followsGeneration, account, entry.staleOk.generation),
        };
      }
      return undefined;
    },

    async get(
      k: K,
      load: () => Promise<Classified<V>>,
      opts?: { account?: CacheAccount },
    ): Promise<Answer<V>> {
      const runGet = async (): Promise<Answer<V>> => {
        if (opts?.account !== undefined && policy.invalidation.on !== "shared") {
          throw new Error("per-load account needs a shared cache");
        }
        if (disposed) {
          throw new DisposedError(`Cache "${policy.name}" is disposed`);
        }
        const gate = opts?.account ?? account;
        const sk = toStorageKey(k);
        const existing = storage.get(sk);

        if (existing) {
          if (!existing.settled) {
            // Join the in-flight load while its own gate account is still where it started,
            // whichever account this caller has.
            if (
              !gatesPublication ||
              (existing.gate !== undefined && existing.gate.generation() === existing.generation)
            ) {
              const joinerGateGen =
                gatesPublication && gate !== undefined && gate !== existing.gate
                  ? gate.generation()
                  : undefined;
              try {
                const ans = await existing.promise;
                // Another identity's gate moved mid-flight: never hand its stale non-current
                // answer to a joiner whose own gate is still current — start its own load.
                if (
                  joinerGateGen !== undefined &&
                  !ans.isCurrent() &&
                  gate !== undefined &&
                  gate.generation() === joinerGateGen
                ) {
                  return await runGet();
                }
                return ans;
              } catch (error) {
                if (
                  joinerGateGen !== undefined &&
                  error instanceof AccountChangedError &&
                  gate !== undefined &&
                  gate.generation() === joinerGateGen
                ) {
                  return await runGet();
                }
                throw error;
              }
            }
            // Its gate account moved: this caller starts a new load
          } else if (isEntryValid(existing)) {
            return toAnswer(existing);
          }
        }

        const startGen = gatesPublication && gate !== undefined ? gate.generation() : undefined;
        let resolvePromise!: (ans: Answer<V>) => void;
        let rejectPromise!: (err: unknown) => void;
        const promise = new Promise<Answer<V>>((res, rej) => {
          resolvePromise = res;
          rejectPromise = rej;
        });

        const staleOk =
          existing?.settled && existing.kind === "ok" && isGenerationCurrent(existing.generation)
            ? { value: existing.value!, generation: existing.generation }
            : existing?.staleOk && isGenerationCurrent(existing.staleOk.generation)
              ? existing.staleOk
              : undefined;

        const newEntry: CacheEntryInternal<V> = {
          settled: false,
          generation: startGen,
          ...(staleOk ? { staleOk } : {}),
          gate,
          promise,
        };
        storage.set(sk, newEntry);

        void (async () => {
          try {
            const classified = await load();
            const settledAt = now();

            const { expiresAt, retryAt: effectiveRetryAt } = computeExpiry(
              classified,
              settledAt,
              policy,
            );

            const curGenStillMatches =
              !gatesPublication || (gate !== undefined && gate.generation() === startGen);
            // "shared" answers are fixed at settlement: they passed the publication gate or they did not.
            const isCurrent = followsGeneration
              ? makeIsCurrent(true, account, startGen)
              : () => curGenStillMatches;

            const answer: Answer<V> = {
              value: classified.value,
              kind: classified.kind,
              retryAt: effectiveRetryAt,
              isCurrent,
            };
            const isStillOurEntry = storage.get(sk) === newEntry;

            if (curGenStillMatches && classified.kind !== "account" && isStillOurEntry) {
              newEntry.settled = true;
              newEntry.value = classified.value;
              newEntry.kind = classified.kind;
              newEntry.retryAt = effectiveRetryAt;
              newEntry.expiresAt = expiresAt;
              newEntry.settledAt = settledAt;
              delete newEntry.gate;
              if (classified.kind === "ok") {
                delete newEntry.staleOk;
              }
              storage.onSettled?.(sk, newEntry);
            } else if (isStillOurEntry) {
              dropFailedLoad(sk, newEntry);
            }

            resolvePromise(answer);
          } catch (error) {
            if (storage.get(sk) === newEntry) {
              dropFailedLoad(sk, newEntry);
            }
            rejectPromise(error);
          }
        })();

        return await promise;
      };
      return await runGet();
    },

    delete(k: K): void {
      const sk = toStorageKey(k);
      storage.delete(sk);
    },

    put(k: K, value: Classified<V>): void {
      if (disposed) return;
      const sk = toStorageKey(k);
      if (value.kind === "account") {
        storage.delete(sk);
        return;
      }
      const settledAt = now();
      const { expiresAt, retryAt: effectiveRetryAt } = computeExpiry(value, settledAt, policy);

      const curGen = gatesPublication && account !== undefined ? account.generation() : undefined;
      const isCurrent = makeIsCurrent(followsGeneration, account, curGen);

      const answer: Answer<V> = {
        value: value.value,
        kind: value.kind,
        retryAt: effectiveRetryAt,
        isCurrent,
      };

      const newEntry: CacheEntryInternal<V> = {
        settled: true,
        generation: curGen,
        value: value.value,
        kind: value.kind,
        retryAt: effectiveRetryAt,
        expiresAt,
        settledAt,
        promise: Promise.resolve(answer),
      };

      storage.set(sk, newEntry);
      storage.onSettled?.(sk, newEntry);
    },

    clear(): void {
      storage.clear();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (unregisterScoped) {
        unregisterScoped();
        unregisterScoped = undefined;
      }
      storage.clear();
    },
  };

  if (followsGeneration && account) {
    unregisterScoped = account.registerScoped({
      name: policy.name,
      reset(_gen: number): void {
        storage.clear();
      },
    });
  }

  deps.scope.add(() => cache.dispose());

  return cache;
}

function validateMaxEntries(policyName: string, maxEntries: number): void {
  if (
    typeof maxEntries !== "number" ||
    Number.isNaN(maxEntries) ||
    maxEntries < 0 ||
    (!Number.isInteger(maxEntries) && maxEntries !== Infinity)
  ) {
    throw new TypeError(
      `Cache "${policyName}": maxEntries must be a non-negative integer or Infinity, got ${maxEntries}`,
    );
  }
}

export function createCache<K, V>(
  policy: CachePolicy & { invalidation: { on: "generation" | "shared" } },
  deps: {
    account: CacheAccount;
    scope: DisposerScope;
    now?: () => number;
    makeMap?: <MK, MV>() => Map<MK, MV>;
  },
  key: (k: K) => string,
): Cache<K, V>;
export function createCache<K, V>(
  policy: CachePolicy & { invalidation: { on: "never"; why: string } },
  deps: {
    scope: DisposerScope;
    now?: () => number;
    makeMap?: <MK, MV>() => Map<MK, MV>;
  },
  key: (k: K) => string,
): Cache<K, V>;
export function createCache<K, V>(
  policy: CachePolicy,
  deps: {
    account?: CacheAccount;
    scope: DisposerScope;
    now?: () => number;
    makeMap?: <MK, MV>() => Map<MK, MV>;
  },
  key: (k: K) => string,
): Cache<K, V> {
  validateMaxEntries(policy.name, policy.maxEntries);
  const storage = createMapStorage<V>(policy.maxEntries, deps.makeMap);
  return createCacheCore<K, string, V>(policy, deps, key, storage);
}

export function createWeakCache<K extends object, V>(
  policy: WeakCachePolicy & { invalidation: { on: "generation" | "shared" } },
  deps: { account: CacheAccount; scope: DisposerScope; now?: () => number },
): Cache<K, V>;
export function createWeakCache<K extends object, V>(
  policy: WeakCachePolicy & { invalidation: { on: "never"; why: string } },
  deps: { scope: DisposerScope; now?: () => number },
): Cache<K, V>;
export function createWeakCache<K extends object, V>(
  policy: WeakCachePolicy,
  deps: { account?: CacheAccount; scope: DisposerScope; now?: () => number },
): Cache<K, V> {
  const storage = createWeakStorage<K, V>();
  return createCacheCore<K, K, V>(policy, deps, (k) => k, storage);
}

export interface PartitionedCache<O extends object, K, V> {
  get(owner: O, k: K, load: () => Promise<Classified<V>>): Promise<Answer<V>>;
  peek(owner: O, k: K): Answer<V> | undefined;
  peekStale(owner: O, k: K): Answer<V> | undefined;
  put(owner: O, k: K, value: Classified<V>): void;
  delete(owner: O, k?: K): void; // without k: drops the owner's whole partition
  clear(): void;
  dispose(): void;
}

function createPartitionStorage<O extends object, V>(
  maxEntries: number,
  makeMap?: <MK, MV>() => Map<MK, MV>,
): CacheStorage<readonly [O, string], V> & {
  deletePartition(owner: O): void;
} {
  let partitions = new WeakMap<O, CacheStorage<string, V>>();

  const partitionOf = (owner: O): CacheStorage<string, V> => {
    let p = partitions.get(owner);
    if (!p) {
      p = createMapStorage<V>(maxEntries, makeMap);
      partitions.set(owner, p);
    }
    return p;
  };

  return {
    get([owner, subKey]): CacheEntryInternal<V> | undefined {
      const p = partitions.get(owner);
      return p ? p.get(subKey) : undefined;
    },
    set([owner, subKey], entry: CacheEntryInternal<V>): void {
      partitionOf(owner).set(subKey, entry);
    },
    delete([owner, subKey]): void {
      partitions.get(owner)?.delete(subKey);
    },
    clear(): void {
      partitions = new WeakMap<O, CacheStorage<string, V>>();
    },
    onSettled([owner, subKey], entry: CacheEntryInternal<V>): void {
      partitions.get(owner)?.onSettled?.(subKey, entry);
    },
    deletePartition(owner: O): void {
      partitions.delete(owner);
    },
  };
}

export function createPartitionedCache<O extends object, K, V>(
  policy: CachePolicy & { invalidation: { on: "generation" | "shared" } },
  deps: {
    account: CacheAccount;
    scope: DisposerScope;
    now?: () => number;
    makeMap?: <MK, MV>() => Map<MK, MV>;
  },
  key: (k: K) => string,
): PartitionedCache<O, K, V>;
export function createPartitionedCache<O extends object, K, V>(
  policy: CachePolicy & { invalidation: { on: "never"; why: string } },
  deps: {
    scope: DisposerScope;
    now?: () => number;
    makeMap?: <MK, MV>() => Map<MK, MV>;
  },
  key: (k: K) => string,
): PartitionedCache<O, K, V>;
export function createPartitionedCache<O extends object, K, V>(
  policy: CachePolicy,
  deps: {
    account?: CacheAccount;
    scope: DisposerScope;
    now?: () => number;
    makeMap?: <MK, MV>() => Map<MK, MV>;
  },
  key: (k: K) => string,
): PartitionedCache<O, K, V> {
  validateMaxEntries(policy.name, policy.maxEntries);
  const storage = createPartitionStorage<O, V>(policy.maxEntries, deps.makeMap);
  const core = createCacheCore<readonly [O, K], readonly [O, string], V>(
    policy,
    deps,
    ([owner, k]) => [owner, key(k)],
    storage,
  );

  return {
    peek(owner: O, k: K): Answer<V> | undefined {
      return core.peek([owner, k]);
    },
    peekStale(owner: O, k: K): Answer<V> | undefined {
      return core.peekStale([owner, k]);
    },
    get(owner: O, k: K, load: () => Promise<Classified<V>>): Promise<Answer<V>> {
      return core.get([owner, k], load);
    },
    put(owner: O, k: K, value: Classified<V>): void {
      core.put([owner, k], value);
    },
    delete(owner: O, k?: K): void {
      if (k === undefined) {
        storage.deletePartition(owner);
      } else {
        core.delete([owner, k]);
      }
    },
    clear(): void {
      core.clear();
    },
    dispose(): void {
      core.dispose();
    },
  };
}
