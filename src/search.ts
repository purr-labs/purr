// The /api/prs/search backend, under a scope chip.
//
// The finder's old shape multiplied keystrokes by gh calls: 2-3 REST searches
// per settled query against a 30/minute bucket, half of them refetching the
// same query-independent `--involves @me` set, and a failure path that evicted
// immediately so the next keystroke retried INTO the closed window. Typing a
// 22-character query was enough to earn a 403.
//
// The shape here is built so that the common case spends NOTHING:
//
//  - **The scope prefetch.** Setting a repo (or owner) chip costs one call for
//    that scope's open PRs with no text at all. GitHub's `issueCount` tells us
//    whether we hold the WHOLE set; when we do — true for the vast majority of
//    repos — every subsequent keystroke in that scope is answered from it, zero
//    calls, instantly. That is the GitHub-palette feel, and it is also why
//    scope is a hard filter rather than a ranking boost.
//  - **The `yours` tier**, promoted out of the per-query path: the viewer's own
//    open PRs, fetched at most once per 5 minutes, fuzzy-matched client-side.
//    It covers "my PR, I forget the title" for free. Skipped entirely when a
//    complete scope prefetch already contains it.
//  - **Latest-wins coalescing per scope.** One in-flight and one pending text
//    search per scope; a newer query replaces the pending one without
//    spawning, so an abandoned query costs nothing (it used to run to
//    completion and still be billed).
//  - **The budget gate.** No call is spawned while `GitHubBudget` says the bucket
//    is exhausted or below its reserve, and a rate-limited answer is cached
//    UNTIL `resetAt` rather than evicted — the two rules that turn the old
//    retry storm into silence plus a countdown.
//
// Text relevance stays the client's job (fuzzy ranking); this module gathers,
// merges and rations.

import {
  isRemoteSearchable,
  mergeSearchPrs,
  type FinderScope,
  type PrInvolvement,
  type RecentPr,
  type RemoteSearchState,
  type RemoteSearchStatus,
  type SearchPrsPayload,
  type SearchResultPr,
} from "@purr/api-types";

import { AccountChangedError, type Account } from "./account/account.ts";
import { isOnline as defaultIsOnline } from "./connectivity.ts";
import type { GitHubBudget } from "./githubBudget.ts";
import type { GitHub } from "./github.ts";
import { responseError } from "./responseErrors.ts";
import { isValidRepoSegment } from "@purr/github-refs";
import { mergeRecentPrs } from "./sessions.ts";
import {
  captureCurrency,
  classifyRemoteError,
  classifyReservationDenial,
  createCache,
  DisposedError,
  registerAccountScoped,
  type Cache,
  type Classified,
  type CurrencyCheck,
  type DisposerScope,
} from "./cache.ts";

/* ------------------------------------------------------------- scope params */

/**
 * The `scope=` query parameter's wire form — the GitHub qualifier itself
 * (`repo:owner/name`, `user:owner`) or `all`. Doubling as the cache key means
 * there is one spelling of a scope on the server, not two.
 */
export const formatScopeParam = (scope: FinderScope): string => {
  if (scope.kind === "repo") return `repo:${scope.owner}/${scope.repo}`;
  return scope.kind === "owner" ? `user:${scope.owner}` : "all";
};

/**
 * Parses `scope=`. Anything unrecognized — including a repo name purr would
 * refuse elsewhere — falls back to `global` rather than erroring: a bad scope
 * must degrade the search, never fail the request.
 */
export const parseScopeParam = (raw: string | null): FinderScope => {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value || value === "all" || value === "global") return { kind: "global" };
  const repo = /^repo:([^/\s]+)\/([^/\s]+)$/.exec(value);
  if (repo?.[1] && repo[2] && isValidRepoSegment(repo[1]) && isValidRepoSegment(repo[2])) {
    return { kind: "repo", owner: repo[1], repo: repo[2] };
  }
  const owner = /^(?:user|owner|org):([^/\s]+)$/.exec(value);
  if (owner?.[1] && isValidRepoSegment(owner[1])) return { kind: "owner", owner: owner[1] };
  return { kind: "global" };
};

/* --------------------------------------------------------------------- deps */

/** One scoped GraphQL search's results, plus GitHub's full match count. */
export interface RemoteSearchOutcome {
  prs: SearchResultPr[];
  /** `issueCount` — how many PRs MATCH, not how many were returned. */
  total: number;
}

/** What a scoped remote search is asked for. Empty `text` is the scope prefetch. */
export interface RemoteSearchRequest {
  scope: FinderScope;
  text?: string;
  involvement?: PrInvolvement;
  first?: number;
}

/** Everything the searcher touches, injectable so tests need no gh. */
export interface PrSearcherDeps {
  /** The gh-backed scoped search. Rejects; the searcher classifies. */
  remote: (request: RemoteSearchRequest) => Promise<RemoteSearchOutcome>;
  /** Recents load asynchronously — gh calls must never block the event loop. */
  recents: (() => SearchResultPr[] | Promise<SearchResultPr[]>) | RecentsProvider;
  account: Account;
  scope: DisposerScope;
  /** The shared rate budget. Defaults to the process-wide meter. */
  budget?: Pick<GitHubBudget, "reserveFor" | "markExhausted">;
  github?: GitHub;
  /** Online predicate. Defaults to the shared connectivity tracker. */
  isOnline?: () => boolean;
  connectivity?: { isOnline: () => boolean };
  /**
   * Identifies WHOSE `involves:@me` set the `yours` tier holds, so a
   * `gh auth switch` cannot serve one account's PRs to another. Defaults to a
   * constant: with a single login the key is redundant, and purr does not yet
   * fetch `viewer { login }` — the browse layer adds a process-cached one and
   * wires it here, at which point this becomes a real discriminator.
   */
  viewerKey?: () => string;
  /** Per-(scope, query) text-hit TTL. */
  ttlMs?: number;
  /** Scope-prefetch TTL. */
  scopeTtlMs?: number;
  /** `yours`-tier TTL — long, because it is query-independent. */
  yoursTtlMs?: number;
  now?: () => number;
}

/** One selector request: a query under a scope. */
export interface PrSearchInput {
  query: string;
  scope: FinderScope;
  /**
   * Aborted when the client goes away (see the route's own controller). A
   * request parked behind an in-flight search releases its slot rather than
   * being run for nobody.
   */
  signal?: AbortSignal;
}

export interface PrSearcher {
  (input: PrSearchInput): Promise<SearchPrsPayload>;
}

/** Typing produces few distinct queries; anything past this is churn to drop. */
const MAX_CACHE_ENTRIES = 50;

/** GitHub's own per-page search cap — and the completeness threshold. */
const SCOPE_PREFETCH_FIRST = 100;

/** A text search's page size: the selector shows 20 rows. */
const TEXT_SEARCH_FIRST = 25;

/**
 * An ordinary gh failure is worth retrying soon, but not on the very next
 * keystroke — that was the old storm's cadence.
 */
const ERROR_TTL_MS = 10_000;

/**
 * How long the query-INDEPENDENT tiers wait past `resetAt` before they retry.
 *
 * Without it, every tier's rate-limited cache entry expires at the same instant,
 * so the moment a window reopens purr fires two or three calls at once — the
 * shape of the storm it just got out of, and the worst possible moment for it
 * (a secondary limit may still be in force). The tier the user is actually
 * waiting on — the current query's text search — goes first and alone; `yours`
 * and the scope prefetch follow on a later request.
 */
const RECOVERY_STAGGER_MS = 5_000;

/** Statuses that mean "the remote tier did not answer", worth surfacing. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: search failure status strings
const FAILED: ReadonlySet<RemoteSearchStatus> = new Set([
  "rate-limited",
  "budget",
  "offline",
  "error",
]);

/** One tier's contribution: its rows and how it went. */
interface TierOutcome {
  prs: SearchResultPr[];
  total: number;
  state: RemoteSearchState;
}

/**
 * The answer to a request that a newer query in the same scope replaced before
 * it ever reached gh. Not an error and not a design-level skip — nobody will
 * render it (the client always shows the newest query), but it must resolve,
 * and it must not be cached as if it were an answer.
 */
const SUPERSEDED: TierOutcome = { prs: [], total: 0, state: { status: "superseded" } };

/**
 * The one parked slot per scope. `waiters` is a LIST because two requests for
 * the same query must share one eventual answer instead of displacing each
 * other — and because a displacement has to resolve every waiter it actually
 * owns, and only those.
 */
interface ParkedSlot {
  cacheKey: string;
  run: () => Promise<Classified<TierOutcome>>;
  waiters: ((outcome: TierOutcome) => void)[];
  rejecters: ((err: unknown) => void)[];
}

interface ScopeQueue {
  busy: boolean;
  runningKey: string | null;
  pending: ParkedSlot | null;
}

type StaleLookup<V> =
  | { immediate: V; refresh?: () => Promise<void> }
  | { pending: () => Promise<V> };

/**
 * Uses a fresh `"ok"` cache entry when one exists; when the fresh entry is a
 * failure and a prior `"ok"` answer from the current generation exists, serves
 * the stale `"ok"` value without starting another load; when the entry has
 * expired and a stale `"ok"` answer exists, returns it immediately along with
 * a `refresh()` thunk returning the load's settlement promise so the caller can
 * chain background refreshes sequentially after the user-awaited text search
 * settles; awaits a load only when nothing usable is cached yet.
 */
const readOrRefresh = <V>(
  cache: Cache<string, V>,
  cacheKey: string,
  load: () => Promise<Classified<V>>,
): StaleLookup<V> => {
  const fresh = cache.peek(cacheKey);
  if (fresh !== undefined) {
    if (fresh.kind === "ok") return { immediate: fresh.value };
    const stale = cache.peekStale(cacheKey);
    if (stale !== undefined) return { immediate: stale.value };
    return { immediate: fresh.value };
  }
  const stale = cache.peekStale(cacheKey);
  if (stale !== undefined) {
    return {
      immediate: stale.value,
      refresh: () =>
        cache.get(cacheKey, load).then(
          () => {},
          () => {},
        ),
    };
  }
  return { pending: () => cache.get(cacheKey, load).then((ans) => ans.value) };
};

/**
 * The scope-aware searcher. Every remote call passes the budget gate, every
 * result is cached per its own key, and the scope prefetch's completeness is
 * what lets most keystrokes spend nothing at all.
 */
export const createPrSearcher = ({
  remote,
  recents,
  budget: explicitBudget,
  github,
  account,
  scope: disposerScope,
  isOnline,
  connectivity,
  viewerKey = () => "@me",
  ttlMs = 60_000,
  scopeTtlMs = 300_000,
  yoursTtlMs = 300_000,
  now = Date.now,
}: PrSearcherDeps): PrSearcher => {
  const budget = explicitBudget ?? github?.budget;
  if (!budget) throw new Error("createPrSearcher requires budget or github");
  if (!account) throw new Error("createPrSearcher requires account");
  if (!disposerScope) throw new Error("createPrSearcher requires scope");

  const onlineCheck = isOnline ?? connectivity?.isOnline ?? defaultIsOnline;

  const textCache = createCache<string, TierOutcome>(
    {
      name: "search-text",
      invalidation: { on: "generation" },
      okTtlMs: ttlMs,
      failureTtlMs: ERROR_TTL_MS,
      maxEntries: MAX_CACHE_ENTRIES,
    },
    { account, scope: disposerScope, now },
    (k) => k,
  );

  const scopeCache = createCache<string, TierOutcome>(
    {
      name: "search-scope",
      invalidation: { on: "generation" },
      okTtlMs: scopeTtlMs,
      failureTtlMs: ERROR_TTL_MS,
      maxEntries: MAX_CACHE_ENTRIES,
    },
    { account, scope: disposerScope, now },
    (k) => k,
  );

  const yoursCache = createCache<string, TierOutcome>(
    {
      name: "search-yours",
      invalidation: { on: "generation" },
      okTtlMs: yoursTtlMs,
      failureTtlMs: ERROR_TTL_MS,
      maxEntries: MAX_CACHE_ENTRIES,
    },
    { account, scope: disposerScope, now },
    (k) => k,
  );

  let resetEpoch = 0;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: search scope request queues
  let queues = new Map<string, ScopeQueue>();
  let disposed = false;

  const controller = {
    get resetEpoch() {
      return resetEpoch;
    },
    isDisposed() {
      return disposed;
    },
  };

  const abandonQueues = (err: Error): void => {
    resetEpoch += 1;
    const oldQueues = queues;
    queues = new Map<string, ScopeQueue>();
    for (const queue of oldQueues.values()) {
      if (queue.pending) {
        for (const reject of queue.pending.rejecters) {
          reject(err);
        }
        queue.pending.waiters.length = 0;
        queue.pending.rejecters.length = 0;
        queue.pending = null;
      }
    }
  };

  const unregisterScoped = registerAccountScoped(account, disposerScope, {
    name: "search-queues",
    reset(_accountGeneration: number) {
      abandonQueues(new AccountChangedError("search cancelled: account changed"));
    },
  });

  disposerScope.add(() => {
    if (disposed) return;
    disposed = true;
    unregisterScoped();
    abandonQueues(new DisposedError("search disposed"));
  });

  /** Hands every waiter on a displaced/abandoned slot the same non-answer. */
  const supersede = (slot: ParkedSlot): void => {
    for (const waiter of slot.waiters) waiter(SUPERSEDED);
    slot.waiters.length = 0;
    slot.rejecters.length = 0;
  };

  /**
   * Latest-wins per scope: one text search in flight, one parked. A NEWER query
   * displaces the parked one, whose waiters get `SUPERSEDED` — the whole point
   * being that abandoned keystrokes never reach gh.
   */
  const drain = (scopeKey: string, queueInstance: ScopeQueue, currency: CurrencyCheck): void => {
    if (!currency.check() || queues.get(scopeKey) !== queueInstance) return;
    const next = queueInstance.pending;
    queueInstance.pending = null;
    if (!next || next.waiters.length === 0) {
      // A slot whose only waiter went away (an unmounted selector) is dropped
      // rather than run — spending a call on a query nobody is waiting for is
      // exactly the waste latest-wins exists to prevent.
      queueInstance.busy = false;
      queueInstance.runningKey = null;
      return;
    }
    // Publishing happens HERE, not at park time: the call is starting now.
    queueInstance.runningKey = next.cacheKey;
    const nextCurrency = captureCurrency(controller, account);
    const promise = textCache.get(next.cacheKey, next.run);
    for (let i = 0; i < next.waiters.length; i++) {
      const resolve = next.waiters[i]!;
      const reject = next.rejecters[i]!;
      promise.then((ans) => resolve(ans.value), reject);
    }
    void promise.then(
      () => drain(scopeKey, queueInstance, nextCurrency),
      () => drain(scopeKey, queueInstance, nextCurrency),
    );
  };

  /**
   * The text tier's gate. A running call is shared through the cache; a query
   * arriving while one is in flight parks in a slot that belongs to ITS waiters
   * alone, so a displacement can never answer a live request for a different
   * query.
   */
  const coalesced = (
    scopeKey: string,
    cacheKey: string,
    run: () => Promise<Classified<TierOutcome>>,
    signal?: AbortSignal,
  ): Promise<TierOutcome> => {
    if (disposed) return Promise.reject(new DisposedError("search disposed"));
    const queue = queues.get(scopeKey) ?? { busy: false, runningKey: null, pending: null };
    queues.set(scopeKey, queue);
    if (!queue.busy) {
      const currency = captureCurrency(controller, account);
      const curQueue = queue;
      queue.busy = true;
      queue.runningKey = cacheKey;
      const promise = textCache.get(cacheKey, run);
      void promise.then(
        () => drain(scopeKey, curQueue, currency),
        () => drain(scopeKey, curQueue, currency),
      );
      return promise.then((ans) => ans.value);
    }
    // Already gone before it even parked — a request aborted during the await
    // that got us here. `addEventListener` would never fire for it, so the slot
    // must not be taken out on its behalf at all.
    if (signal?.aborted === true) return Promise.resolve(SUPERSEDED);
    // Same query as the currently running one: join it.
    if (queue.runningKey === cacheKey) {
      return textCache.get(cacheKey, run).then((ans) => ans.value);
    }
    // Same query as the parked one: join it instead of displacing it.
    if (queue.pending?.cacheKey !== cacheKey) {
      if (queue.pending) supersede(queue.pending);
      queue.pending = { cacheKey, run, waiters: [], rejecters: [] };
    }
    const slot = queue.pending;
    return new Promise<TierOutcome>((resolve, reject) => {
      slot.waiters.push(resolve);
      slot.rejecters.push(reject);
      // An abandoned request (the selector unmounted, the client aborted)
      // releases its place. When it was the slot's last waiter, `drain` drops
      // the slot entirely and no call is ever made for it.
      signal?.addEventListener("abort", () => {
        const at = slot.waiters.indexOf(resolve);
        if (at !== -1) {
          slot.waiters.splice(at, 1);
          slot.rejecters.splice(at, 1);
        }
        resolve(SUPERSEDED);
      });
    });
  };

  const toResponseErrorPayload = (err: unknown) => {
    const st = account.state();
    return responseError(err, {
      accountHost: account.host().host,
      accountSource: st.kind === "signed-in" ? st.source : undefined,
      scope: "read:prs",
      login:
        st.kind === "signed-in" ? st.principal.login : (account.lastKnownPrincipal()?.login ?? ""),
    });
  };

  /**
   * One budget-gated gh call. A refusal and a rate limit both answer with a
   * status and `resetAt` instead of throwing: the caller degrades to local
   * tiers, and NOTHING retries until the window reopens.
   */
  const attempt = async (
    request: RemoteSearchRequest,
    source: SearchResultPr["source"],
    stagger = 0,
  ): Promise<Classified<TierOutcome>> => {
    const startGen = account.generation();
    // Offline is known BEFORE spending anything: purr already tracks whether
    // gh can reach GitHub (every gh call reports in), so the three tiers of a
    // single keystroke used to spawn three doomed processes and wait out their
    // DNS timeouts to rediscover it. The connectivity poller owns the retry.
    if (!onlineCheck()) {
      return {
        kind: "failure",
        value: { prs: [], total: 0, state: { status: "offline" } },
        retryAt: now() + ERROR_TTL_MS,
      };
    }
    const reservation = budget.reserveFor("graphql", 1);
    if (!reservation.ok) {
      const denial = classifyReservationDenial(reservation, {
        now,
        errorTtlMs: ERROR_TTL_MS,
        stagger,
        treatBudgetAsRateLimit: true,
      });
      return {
        kind: "failure",
        value: {
          prs: [],
          total: 0,
          state: {
            status: denial.reason,
            ...(denial.resetAt === undefined ? {} : { resetAt: denial.resetAt }),
          },
        },
        retryAt: denial.retryAt,
      };
    }
    try {
      const { prs, total } = await remote(request);
      return {
        kind: "ok",
        value: {
          prs:
            source === "search"
              ? prs.map((pr, index) => ({ ...pr, source, searchRank: index }))
              : prs.map((pr) => ({ ...pr, source })),
          total,
          state: { status: "ok" },
        },
      };
    } catch (error) {
      const classified = classifyRemoteError(error, {
        startGen,
        account,
        budget,
        resource: "graphql",
        now,
        errorTtlMs: ERROR_TTL_MS,
        stagger,
      });
      if (classified.kind === "rate-limited") {
        return {
          kind: "failure",
          value: {
            prs: [],
            total: 0,
            state: {
              status: "rate-limited",
              ...(classified.resetAt === undefined ? {} : { resetAt: classified.resetAt }),
            },
          },
          retryAt: classified.retryAt,
        };
      }
      if (classified.kind === "account") {
        const respErr = toResponseErrorPayload(classified.error);
        return {
          kind: "account",
          value: {
            prs: [],
            total: 0,
            state: {
              status: "error",
              message: respErr.message,
              ...(respErr.code ? { code: respErr.code } : {}),
              ...(respErr.url ? { url: respErr.url } : {}),
              ...(respErr.org ? { org: respErr.org } : {}),
              ...(respErr.hint ? { hint: respErr.hint } : {}),
            },
          },
        };
      }
      if (classified.kind === "offline") {
        return {
          kind: "failure",
          value: { prs: [], total: 0, state: { status: "offline" } },
          retryAt: classified.retryAt,
        };
      }
      const respErr = toResponseErrorPayload(classified.error);
      return {
        kind: "failure",
        value: {
          prs: [],
          total: 0,
          state: {
            status: "error",
            message: respErr.message,
            ...(respErr.code ? { code: respErr.code } : {}),
            ...(respErr.url ? { url: respErr.url } : {}),
            ...(respErr.org ? { org: respErr.org } : {}),
            ...(respErr.hint ? { hint: respErr.hint } : {}),
          },
        },
        retryAt: classified.retryAt,
      };
    }
  };

  /**
   * The scope's open PRs, no text. One call per scope per TTL, and the
   * `total <= first` check is what licenses answering later keystrokes with
   * zero calls. Meaningless globally — "every open PR on GitHub" is not a set
   * anyone can hold — so `global` has no prefetch.
   */
  const scopePrefetch = (scope: FinderScope): StaleLookup<TierOutcome | null> =>
    scope.kind === "global"
      ? { immediate: null }
      : readOrRefresh(scopeCache, formatScopeParam(scope), () =>
          attempt({ scope, first: SCOPE_PREFETCH_FIRST }, "scope", RECOVERY_STAGGER_MS),
        );

  /** The viewer's own open PRs in this scope — query-independent, so cached long. */
  const yoursTier = (scope: FinderScope): StaleLookup<TierOutcome> =>
    readOrRefresh(yoursCache, `${viewerKey()} ${formatScopeParam(scope)}`, () =>
      attempt(
        { scope, involvement: "involves", first: SCOPE_PREFETCH_FIRST },
        "yours",
        RECOVERY_STAGGER_MS,
      ),
    );

  const searcher: PrSearcher = async ({ query, scope, signal }) => {
    if (disposed) throw new Error("search disposed");
    const key = formatScopeParam(scope);
    const trimmed = query.trim();

    // When a fresh or stale prefetch answer exists (or scope is global),
    // completeness is decided from it immediately. Only when NO prefetch
    // answer exists at all (first open of a scope) await the prefetch first.
    const prefetchLookup = scopePrefetch(scope);
    const prefetch =
      "immediate" in prefetchLookup ? prefetchLookup.immediate : await prefetchLookup.pending();
    const complete =
      prefetch !== null && prefetch.state.status === "ok" && prefetch.total <= SCOPE_PREFETCH_FIRST;

    // The text tier (what the user is waiting on) starts first and alone so a
    // 403 closes the budget gate before any background tier can fire.
    const text = await (async (): Promise<TierOutcome> => {
      if (!isRemoteSearchable(trimmed)) {
        return { prs: [], total: 0, state: { status: "skipped" } };
      }
      if (complete) return { prs: [], total: 0, state: { status: "local-complete" } };
      const cacheKey = `${key} ${trimmed.toLowerCase()}`;
      const hit = textCache.peek(cacheKey);
      if (hit !== undefined) {
        return hit.value;
      }
      return coalesced(
        key,
        cacheKey,
        () => attempt({ scope, text: trimmed, first: TEXT_SEARCH_FIRST }, "search"),
        signal,
      );
    })();

    const yoursLookup = complete ? null : yoursTier(scope);
    let yours: TierOutcome | null = null;
    if (yoursLookup !== null) {
      yours = "immediate" in yoursLookup ? yoursLookup.immediate : await yoursLookup.pending();
    }

    const recentResult: { prs: SearchResultPr[]; refresh?: () => Promise<void> } =
      "withDeferredRefresh" in recents
        ? await recents.withDeferredRefresh()
        : { prs: await recents() };

    const prefetchRefresh = "immediate" in prefetchLookup ? prefetchLookup.refresh : undefined;
    const yoursRefresh =
      yoursLookup !== null && "immediate" in yoursLookup ? yoursLookup.refresh : undefined;
    const recentsRefresh = recentResult.refresh;

    // Custom sequential chain (AGENTS.md §7): `GitHubBudget` only learns about a
    // 403 after the call that earned it settles and calls `markExhausted`.
    // Firing background refreshes concurrently in the same tick let all three
    // pass `reserveFor` before the first 403 returned; chaining them
    // sequentially (off the response path) ensures a 403 on an earlier refresh
    // closes the gate before the next one starts.
    if (prefetchRefresh || yoursRefresh || recentsRefresh) {
      void (async () => {
        if (prefetchRefresh) await prefetchRefresh();
        // A scope that the refresh just found complete already holds the
        // viewer's PRs, so its `yours` refresh is a call the tier skips.
        const refreshed = prefetchRefresh ? scopeCache.peek(key)?.value : undefined;
        const nowComplete =
          refreshed?.state.status === "ok" && refreshed.total <= SCOPE_PREFETCH_FIRST;
        if (yoursRefresh && !nowComplete) await yoursRefresh();
        // The recents load reserves its own budget (`gatedLoad`).
        if (recentsRefresh) await recentsRefresh();
      })();
    }

    const prs = mergeSearchPrs(recentResult.prs, yours?.prs ?? [], prefetch?.prs ?? [], text.prs);

    // Whose failure the user hears about. The text tier is the one they are
    // waiting on: if it answered, the search is NOT degraded, even while a
    // staggered background tier still holds a rate-limited outcome (that is the
    // normal state for a few seconds after a window reopens). Only when the
    // text tier did not answer at all does a background failure explain why the
    // remaining tiers look thin.
    const background = [prefetch?.state, yours?.state].find(
      (state) => state !== undefined && FAILED.has(state.status),
    );
    const failure = FAILED.has(text.state.status)
      ? text.state
      : text.state.status === "ok"
        ? undefined
        : background;
    const remoteState: RemoteSearchState = {
      ...(failure ?? text.state),
      ...(complete ? { complete: true, scopeTotal: prefetch?.total } : {}),
    };
    return remoteState.status === "error" && remoteState.message !== undefined
      ? { prs, remote: remoteState, remoteError: remoteState.message }
      : { prs, remote: remoteState };
  };

  return searcher;
};

export interface CwdOpenPrs {
  cwdRepo: string | null;
  openPrs: { number: number; title: string; updatedAt: string; headRefName?: string }[];
}

export interface RecentsProviderDeps {
  account: Account;
  scope: DisposerScope;
  sessions?: () => Parameters<typeof mergeRecentPrs>[0];
  budget?: Pick<GitHubBudget, "reserveFor" | "markExhausted">;
  ttlMs?: number;
  failureTtlMs?: number;
  now?: () => number;
}

export interface RecentsProvider {
  (): Promise<RecentPr[]>;
  withDeferredRefresh(): Promise<{ prs: RecentPr[]; refresh?: () => Promise<void> }>;
}

/**
 * A single-flight TTL cache around the GitHub half of recents (`currentRepo` +
 * `listPullRequests`), merged on every call with fresh local sessions
 * (`store.listSessions`) so a just-opened PR appears immediately while typing
 * never blocks on a refresh once a stale `"ok"` entry exists.
 */
export const createRecentsProvider = (
  load: () => Promise<Classified<CwdOpenPrs>>,
  deps: RecentsProviderDeps,
): RecentsProvider => {
  const ttlMs = deps.ttlMs ?? 300_000;
  const failureTtlMs = deps.failureTtlMs ?? 10_000;
  const account = deps.account;
  const scope = deps.scope;
  const sessions = deps.sessions ?? (() => []);
  const budget = deps.budget;
  const now = deps.now ?? Date.now;

  const cache = createCache<string, CwdOpenPrs>(
    {
      name: "recents",
      invalidation: { on: "generation" },
      okTtlMs: ttlMs,
      failureTtlMs,
      maxEntries: 1,
    },
    { account, scope, now },
    () => "",
  );

  const gatedLoad = (): Promise<Classified<CwdOpenPrs>> => {
    if (budget) {
      const reservation = budget.reserveFor("graphql", 1);
      if (!reservation.ok) {
        const denial = classifyReservationDenial(reservation, {
          now,
          errorTtlMs: failureTtlMs,
          treatBudgetAsRateLimit: true,
        });
        return Promise.resolve({
          kind: "failure",
          value: { cwdRepo: null, openPrs: [] },
          retryAt: denial.retryAt,
        });
      }
    }
    return load();
  };

  const withDeferredRefresh = async (): Promise<{
    prs: RecentPr[];
    refresh?: () => Promise<void>;
  }> => {
    const lookup = readOrRefresh(cache, "", gatedLoad);
    if ("immediate" in lookup) {
      return {
        prs: mergeRecentPrs(sessions(), lookup.immediate.cwdRepo, lookup.immediate.openPrs),
        ...(lookup.refresh ? { refresh: lookup.refresh } : {}),
      };
    }
    const { cwdRepo, openPrs } = await lookup.pending();
    return { prs: mergeRecentPrs(sessions(), cwdRepo, openPrs) };
  };

  return Object.assign(
    async (): Promise<RecentPr[]> => {
      const { prs, refresh } = await withDeferredRefresh();
      void refresh?.();
      return prs;
    },
    { withDeferredRefresh },
  );
};
