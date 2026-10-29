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

import type {
  FinderScope,
  PrInvolvement,
  RemoteSearchState,
  RemoteSearchStatus,
  SearchPrsPayload,
  SearchResultPr,
} from "@purr/api-types";

import type { Account } from "./account/account.ts";
import { isNetworkError, isOnline as defaultIsOnline } from "./connectivity.ts";
import type { GitHubBudget } from "./githubBudget.ts";
import { RateLimitedError, type GitHub } from "./github.ts";
import { responseError } from "./responseErrors.ts";
import { isValidRepoSegment } from "@purr/github-refs";
import { refKey } from "./sessions.ts";

/**
 * Recents first, then remote hits, deduplicated by canonical ref. A duplicate
 * still contributes fields the kept entry lacks — a saved session carries no
 * title, but the search hit for the same PR does.
 */
export const mergeSearchPrs = (...lists: SearchResultPr[][]): SearchResultPr[] => {
  const byKey = new Map<string, SearchResultPr>();
  for (const pr of lists.flat()) {
    const existing = byKey.get(refKey(pr));
    if (!existing) {
      byKey.set(refKey(pr), { ...pr });
      continue;
    }
    existing.title ??= pr.title;
    existing.branch ??= pr.branch;
    existing.updatedAt ??= pr.updatedAt;
    existing.author ??= pr.author;
    existing.isDraft ??= pr.isDraft;
  }
  return [...byKey.values()];
};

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
  recents: () => SearchResultPr[] | Promise<SearchResultPr[]>;
  /** The shared rate budget. Defaults to the process-wide meter. */
  budget?: Pick<GitHubBudget, "reserveFor" | "markExhausted">;
  github?: GitHub;
  account?: Account;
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
  dropViewerKeys?: () => void;
}

/** Typing produces few distinct queries; anything past this is churn to drop. */
const MAX_CACHE_ENTRIES = 50;

/**
 * A query shorter than this matches too much to be worth a round trip — and
 * the local tiers already answer it.
 */
const MIN_REMOTE_QUERY = 2;

/**
 * Digits-only queries never reach GitHub: text-searching "42" returns noise,
 * and a PR NUMBER is served by the local tiers plus the pasted-ref row.
 */
const DIGITS_ONLY = /^#?\d+$/;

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

interface CacheEntry {
  expiresAt: number;
  promise: Promise<TierOutcome>;
}

/**
 * The one parked slot per scope. `waiters` is a LIST because two requests for
 * the same query must share one eventual answer instead of displacing each
 * other — and because a displacement has to resolve every waiter it actually
 * owns, and only those.
 */
interface ParkedSlot {
  cacheKey: string;
  run: () => Promise<TierOutcome>;
  waiters: ((outcome: TierOutcome | PromiseLike<TierOutcome>) => void)[];
}

interface ScopeQueue {
  busy: boolean;
  pending: ParkedSlot | null;
}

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
  account: explicitAccount,
  isOnline,
  connectivity,
  viewerKey = () => "@me",
  ttlMs = 60_000,
  scopeTtlMs = 60_000,
  yoursTtlMs = 300_000,
  now = Date.now,
}: PrSearcherDeps): PrSearcher => {
  const budget = explicitBudget ?? github?.budget;
  if (!budget) throw new Error("createPrSearcher requires budget or github");
  const account = explicitAccount ?? github?.account;
  const onlineCheck = isOnline ?? connectivity?.isOnline ?? defaultIsOnline;
  const textCache = new Map<string, CacheEntry>();
  const scopeCache = new Map<string, CacheEntry>();
  const yoursCache = new Map<string, CacheEntry>();
  const queues = new Map<string, ScopeQueue>();

  /**
   * How long an outcome may be reused. A rate limit is cached until GitHub's
   * own `resetAt` — the eviction rule that stops the retry storm, since
   * "evict on failure so the next keystroke retries" is exactly what extended
   * the closed window. A superseded parking slot is never cached; other
   * failures get a short grace period instead of an instant retry.
   */
  const expiryFor = (outcome: TierOutcome, ttl: number, stagger = 0): number | null => {
    const { status, resetAt } = outcome.state;
    if (status === "superseded") return null;
    if (status === "rate-limited" || status === "budget") {
      const at = resetAt === undefined ? NaN : Date.parse(resetAt);
      return Number.isNaN(at) ? now() + ERROR_TTL_MS : at + stagger;
    }
    if (status === "offline" || status === "error") return now() + ERROR_TTL_MS;
    return now() + ttl;
  };

  const sweep = (cache: Map<string, CacheEntry>): void => {
    for (const [key, entry] of cache) {
      if (now() >= entry.expiresAt) cache.delete(key);
    }
    while (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest: string | undefined = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  /**
   * Starts `run` and publishes it as the cache entry for `key`. The in-flight
   * promise IS the entry, so concurrent identical requests share one call, and
   * the expiry is rewritten once the outcome is known (see `expiryFor`).
   *
   * Only ever called for a call that is ACTUALLY STARTING. A parked slot must
   * never be published here: it may still be displaced, and a displacement
   * resolves `superseded` — which a later same-key request sharing the entry
   * would then receive as its answer, silently losing its remote tier for a
   * query that is still on screen (and having the client cache that for 60s).
   */
  const startCached = (
    cache: Map<string, CacheEntry>,
    key: string,
    ttl: number,
    run: () => Promise<TierOutcome>,
    stagger = 0,
  ): Promise<TierOutcome> => {
    sweep(cache);
    const startGen = account?.generation();
    const entry: CacheEntry = { expiresAt: now() + ttl, promise: Promise.resolve().then(run) };
    cache.set(key, entry);
    void entry.promise.then(
      (outcome) => {
        if (cache.get(key) !== entry) return;
        if (account && account.generation() !== startGen) {
          cache.delete(key);
          return;
        }
        const until = expiryFor(outcome, ttl, stagger);
        if (until === null) cache.delete(key);
        else entry.expiresAt = until;
      },
      () => {
        if (cache.get(key) === entry) cache.delete(key);
      },
    );
    return entry.promise;
  };

  /** A fresh cache entry's promise, or null when nothing usable is cached. */
  const cacheHit = (cache: Map<string, CacheEntry>, key: string): Promise<TierOutcome> | null => {
    const hit = cache.get(key);
    return hit && now() < hit.expiresAt ? hit.promise : null;
  };

  /** Cached-or-start, for the tiers that never park (prefetch, `yours`). */
  const cached = (
    cache: Map<string, CacheEntry>,
    key: string,
    ttl: number,
    run: () => Promise<TierOutcome>,
    stagger = 0,
  ): Promise<TierOutcome> => cacheHit(cache, key) ?? startCached(cache, key, ttl, run, stagger);

  /** Hands every waiter on a displaced/abandoned slot the same non-answer. */
  const supersede = (slot: ParkedSlot): void => {
    for (const waiter of slot.waiters) waiter(SUPERSEDED);
    slot.waiters.length = 0;
  };

  /**
   * Latest-wins per scope: one text search in flight, one parked. A NEWER query
   * displaces the parked one, whose waiters get `SUPERSEDED` — the whole point
   * being that abandoned keystrokes never reach gh.
   */
  const drain = (key: string): void => {
    const queue = queues.get(key);
    if (!queue) return;
    const next = queue.pending;
    queue.pending = null;
    if (!next || next.waiters.length === 0) {
      // A slot whose only waiter went away (an unmounted selector) is dropped
      // rather than run — spending a call on a query nobody is waiting for is
      // exactly the waste latest-wins exists to prevent.
      queue.busy = false;
      return;
    }
    // Publishing happens HERE, not at park time: the call is starting now.
    const promise = startCached(textCache, next.cacheKey, ttlMs, next.run);
    for (const waiter of next.waiters) waiter(promise);
    void promise.then(
      () => drain(key),
      () => drain(key),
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
    run: () => Promise<TierOutcome>,
    signal?: AbortSignal,
  ): Promise<TierOutcome> => {
    const queue = queues.get(scopeKey) ?? { busy: false, pending: null };
    queues.set(scopeKey, queue);
    if (!queue.busy) {
      queue.busy = true;
      const promise = startCached(textCache, cacheKey, ttlMs, run);
      void promise.then(
        () => drain(scopeKey),
        () => drain(scopeKey),
      );
      return promise;
    }
    // Already gone before it even parked — a request aborted during the await
    // that got us here. `addEventListener` would never fire for it, so the slot
    // must not be taken out on its behalf at all.
    if (signal?.aborted === true) return Promise.resolve(SUPERSEDED);
    // Same query as the parked one: join it instead of displacing it.
    if (queue.pending?.cacheKey !== cacheKey) {
      if (queue.pending) supersede(queue.pending);
      queue.pending = { cacheKey, run, waiters: [] };
    }
    const slot = queue.pending;
    return new Promise<TierOutcome>((resolve) => {
      slot.waiters.push(resolve);
      // An abandoned request (the selector unmounted, the client aborted)
      // releases its place. When it was the slot's last waiter, `drain` drops
      // the slot entirely and no call is ever made for it.
      signal?.addEventListener("abort", () => {
        const at = slot.waiters.indexOf(resolve);
        if (at !== -1) slot.waiters.splice(at, 1);
        resolve(SUPERSEDED);
      });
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
  ): Promise<TierOutcome> => {
    // Offline is known BEFORE spending anything: purr already tracks whether
    // gh can reach GitHub (every gh call reports in), so the three tiers of a
    // single keystroke used to spawn three doomed processes and wait out their
    // DNS timeouts to rediscover it. The connectivity poller owns the retry.
    if (!onlineCheck()) return { prs: [], total: 0, state: { status: "offline" } };
    const reservation = budget.reserveFor("graphql", 1);
    if (!reservation.ok) {
      return {
        prs: [],
        total: 0,
        state: {
          status: reservation.reason,
          ...(reservation.resetAt === undefined ? {} : { resetAt: reservation.resetAt }),
        },
      };
    }
    try {
      const { prs, total } = await remote(request);
      return {
        prs: source === "search" ? prs : prs.map((pr) => ({ ...pr, source })),
        total,
        state: { status: "ok" },
      };
    } catch (error) {
      if (error instanceof RateLimitedError) {
        // The gate, not just this cache entry, has to learn: the next
        // keystroke is a DIFFERENT cache key, and it must be refused without
        // spawning. (github.ts already told the process-wide meter; saying it
        // here too is what makes the injected budget authoritative, and is
        // idempotent when they are the same object.)
        if (error.resetAt !== undefined) budget.markExhausted("graphql", error.resetAt);
        return {
          prs: [],
          total: 0,
          state: {
            status: "rate-limited",
            ...(error.resetAt === undefined ? {} : { resetAt: error.resetAt }),
          },
        };
      }
      if (isNetworkError(error)) return { prs: [], total: 0, state: { status: "offline" } };
      const st = account?.state();
      const classified = responseError(error, {
        accountHost: account?.host().host,
        accountSource: st?.kind === "signed-in" ? st.source : undefined,
        scope: "read:prs",
        login:
          st?.kind === "signed-in"
            ? st.principal.login
            : (account?.lastKnownPrincipal()?.login ?? ""),
      });
      return {
        prs: [],
        total: 0,
        state: {
          status: "error",
          message: classified.message,
          ...(classified.code ? { code: classified.code } : {}),
          ...(classified.url ? { url: classified.url } : {}),
          ...(classified.org ? { org: classified.org } : {}),
          ...(classified.hint ? { hint: classified.hint } : {}),
        },
      };
    }
  };

  /**
   * The scope's open PRs, no text. One call per scope per TTL, and the
   * `total <= first` check is what licenses answering later keystrokes with
   * zero calls. Meaningless globally — "every open PR on GitHub" is not a set
   * anyone can hold — so `global` has no prefetch.
   */
  const scopePrefetch = (scope: FinderScope): Promise<TierOutcome> | null =>
    scope.kind === "global"
      ? null
      : cached(
          scopeCache,
          formatScopeParam(scope),
          scopeTtlMs,
          () => attempt({ scope, first: SCOPE_PREFETCH_FIRST }, "search"),
          RECOVERY_STAGGER_MS,
        );

  /** The viewer's own open PRs in this scope — query-independent, so cached long. */
  const yoursTier = (scope: FinderScope): Promise<TierOutcome> =>
    cached(
      yoursCache,
      `${viewerKey()} ${formatScopeParam(scope)}`,
      yoursTtlMs,
      () => attempt({ scope, involvement: "involves", first: SCOPE_PREFETCH_FIRST }, "yours"),
      RECOVERY_STAGGER_MS,
    );

  const searcher: PrSearcher = async ({ query, scope, signal }) => {
    const key = formatScopeParam(scope);
    const trimmed = query.trim();

    // The prefetch runs first because its answer decides whether anything
    // else needs to run at all.
    const prefetch = await (scopePrefetch(scope) ?? Promise.resolve(null));
    const complete =
      prefetch !== null && prefetch.state.status === "ok" && prefetch.total <= SCOPE_PREFETCH_FIRST;

    // A complete prefetch already CONTAINS the viewer's PRs in this scope;
    // fetching them again would spend a call to learn nothing.
    const yours = complete ? null : await yoursTier(scope);

    const text = await (async (): Promise<TierOutcome> => {
      if (trimmed.length < MIN_REMOTE_QUERY || DIGITS_ONLY.test(trimmed)) {
        return { prs: [], total: 0, state: { status: "skipped" } };
      }
      if (complete) return { prs: [], total: 0, state: { status: "local-complete" } };
      const cacheKey = `${key} ${trimmed.toLowerCase()}`;
      return (
        cacheHit(textCache, cacheKey) ??
        coalesced(
          key,
          cacheKey,
          () => attempt({ scope, text: trimmed, first: TEXT_SEARCH_FIRST }, "search"),
          signal,
        )
      );
    })();

    const prs = mergeSearchPrs(await recents(), yours?.prs ?? [], prefetch?.prs ?? [], text.prs);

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

  searcher.dropViewerKeys = () => {
    yoursCache.clear();
  };

  return searcher;
};

/**
 * A single-flight TTL cache around the recents loader, so the search hot path
 * neither re-runs gh per keystroke nor ever awaits more than one load at a
 * time. Failures are not cached — the next request retries.
 */
export const createRecentsProvider = <T extends SearchResultPr>(
  load: () => Promise<T[]>,
  { ttlMs = 30_000, now = Date.now }: { ttlMs?: number; now?: () => number } = {},
): (() => Promise<T[]>) => {
  // Generic in the element type so the ONE provider can serve both consumers
  // without either losing precision: the searcher widens its rows to
  // `SearchResultPr`, while `GET /api/prs/recent` still promises `RecentPr[]`
  // (whose `source` cannot be `"search"`).
  let cachedEntry: { at: number; promise: Promise<T[]> } | null = null;
  return () => {
    if (cachedEntry && now() - cachedEntry.at < ttlMs) return cachedEntry.promise;
    const entry = { at: now(), promise: Promise.resolve().then(load) };
    cachedEntry = entry;
    entry.promise.catch(() => {
      if (cachedEntry === entry) cachedEntry = null;
    });
    return entry.promise;
  };
};
