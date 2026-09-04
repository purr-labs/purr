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
//  - **The budget gate.** No call is spawned while `GhBudget` says the bucket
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

import { isNetworkError } from "./connectivity.ts";
import { ghBudget, type GhBudget } from "./ghBudget.ts";
import { RateLimitedError } from "./github.ts";
import { isValidRepoSegment } from "./repoName.ts";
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
  budget?: Pick<GhBudget, "reserveFor" | "markExhausted">;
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
}

export type PrSearcher = (input: PrSearchInput) => Promise<SearchPrsPayload>;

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

interface ScopeQueue {
  busy: boolean;
  pending: {
    resolve: (outcome: TierOutcome | PromiseLike<TierOutcome>) => void;
    run: () => Promise<TierOutcome>;
  } | null;
}

/**
 * The scope-aware searcher. Every remote call passes the budget gate, every
 * result is cached per its own key, and the scope prefetch's completeness is
 * what lets most keystrokes spend nothing at all.
 */
export const createPrSearcher = ({
  remote,
  recents,
  budget = ghBudget,
  ttlMs = 60_000,
  scopeTtlMs = 60_000,
  yoursTtlMs = 300_000,
  now = Date.now,
}: PrSearcherDeps): PrSearcher => {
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
  const expiryFor = (outcome: TierOutcome, ttl: number): number | null => {
    const { status, resetAt } = outcome.state;
    if (status === "superseded") return null;
    if (status === "rate-limited" || status === "budget") {
      const at = resetAt === undefined ? NaN : Date.parse(resetAt);
      return Number.isNaN(at) ? now() + ERROR_TTL_MS : at;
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
   * Single-flight TTL caching: the in-flight promise IS the cache entry, so
   * concurrent identical requests share one call. The entry's expiry is
   * rewritten once the outcome is known (see `expiryFor`).
   */
  const cached = (
    cache: Map<string, CacheEntry>,
    key: string,
    ttl: number,
    run: () => Promise<TierOutcome>,
  ): Promise<TierOutcome> => {
    const hit = cache.get(key);
    if (hit && now() < hit.expiresAt) return hit.promise;
    sweep(cache);
    const entry: CacheEntry = {
      expiresAt: now() + ttl,
      promise: Promise.resolve().then(run),
    };
    cache.set(key, entry);
    void entry.promise.then(
      (outcome) => {
        if (cache.get(key) !== entry) return;
        const until = expiryFor(outcome, ttl);
        if (until === null) cache.delete(key);
        else entry.expiresAt = until;
      },
      () => {
        if (cache.get(key) === entry) cache.delete(key);
      },
    );
    return entry.promise;
  };

  /**
   * Latest-wins per scope: one text search in flight, one parked. A third
   * query displaces the parked one, which resolves `SUPERSEDED` — the whole
   * point being that abandoned keystrokes never reach gh.
   */
  const drain = (key: string): void => {
    const queue = queues.get(key);
    if (!queue) return;
    const next = queue.pending;
    queue.pending = null;
    if (!next) {
      queue.busy = false;
      return;
    }
    const promise = next.run();
    next.resolve(promise);
    void promise.then(
      () => drain(key),
      () => drain(key),
    );
  };

  const coalesced = (key: string, run: () => Promise<TierOutcome>): Promise<TierOutcome> => {
    const queue = queues.get(key) ?? { busy: false, pending: null };
    queues.set(key, queue);
    if (!queue.busy) {
      queue.busy = true;
      const promise = run();
      void promise.then(
        () => drain(key),
        () => drain(key),
      );
      return promise;
    }
    return new Promise<TierOutcome>((resolve) => {
      queue.pending?.resolve(SUPERSEDED);
      queue.pending = { resolve, run };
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
      return {
        prs: [],
        total: 0,
        state: {
          status: "error",
          message: error instanceof Error ? error.message : String(error),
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
      : cached(scopeCache, formatScopeParam(scope), scopeTtlMs, () =>
          attempt({ scope, first: SCOPE_PREFETCH_FIRST }, "search"),
        );

  /** The viewer's own open PRs in this scope — query-independent, so cached long. */
  const yoursTier = (scope: FinderScope): Promise<TierOutcome> =>
    cached(yoursCache, formatScopeParam(scope), yoursTtlMs, () =>
      attempt({ scope, involvement: "involves", first: SCOPE_PREFETCH_FIRST }, "yours"),
    );

  return async ({ query, scope }) => {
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
      return cached(textCache, `${key} ${trimmed.toLowerCase()}`, ttlMs, () =>
        coalesced(key, () => attempt({ scope, text: trimmed, first: TEXT_SEARCH_FIRST }, "search")),
      );
    })();

    const prs = mergeSearchPrs(await recents(), yours?.prs ?? [], prefetch?.prs ?? [], text.prs);

    // A failure anywhere in the remote half is more useful to report than the
    // text tier's own "skipped": the user needs to know the tiers are thin.
    const failure = [text.state, prefetch?.state, yours?.state].find(
      (state) => state !== undefined && FAILED.has(state.status),
    );
    const remoteState: RemoteSearchState = {
      ...(failure ?? text.state),
      ...(complete ? { complete: true, scopeTotal: prefetch?.total } : {}),
    };
    return remoteState.status === "error" && remoteState.message !== undefined
      ? { prs, remote: remoteState, remoteError: remoteState.message }
      : { prs, remote: remoteState };
  };
};

/**
 * A single-flight TTL cache around the recents loader, so the search hot path
 * neither re-runs gh per keystroke nor ever awaits more than one load at a
 * time. Failures are not cached — the next request retries.
 */
export const createRecentsProvider = (
  load: () => Promise<SearchResultPr[]>,
  { ttlMs = 30_000, now = Date.now }: { ttlMs?: number; now?: () => number } = {},
): (() => Promise<SearchResultPr[]>) => {
  let cachedEntry: { at: number; promise: Promise<SearchResultPr[]> } | null = null;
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
