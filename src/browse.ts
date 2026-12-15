// The GET /api/prs/browse backend — one filtered, sorted page of the PR
// dashboard (design §3, feedback #18).
//
// Simpler than the finder's search.ts (createPrSearcher): the dashboard has
// no local tiers to merge and no per-keystroke coalescing to worry about —
// every fetch here is a deliberate user action (clicking an involvement
// button, flipping the state toggle, hitting "load more"), never one per
// typed character. So this module is just:
//
//  - a per-(scope, filter, state, sort, recentlyClosed, unresolvedThreads)
//    60s single-flight cache for the FIRST page. "Load more" always spends
//    a call: caching a cursor-keyed page would only save a double-click, and
//    the client's own React Query cache already covers an accidental repeat
//    of the exact same page.
//  - the same `GitHubBudget` gate and failure classification the finder uses
//    (rate limit vs offline vs error), so the two surfaces degrade
//    identically and spend out of one shared budget.
//
// Text relevance never enters here — the dashboard's search box filters the
// fetched rows locally (see web/src/lib/prFilters.ts); this module gathers
// and rations exactly one remote page.

import {
  BROWSE_BUDGET_FLOOR,
  type BrowsePrRow,
  type FinderScope,
  isPrInvolvement,
  isRemoteSearchable,
  type PrInvolvement,
  type PrStackSummaryRead,
  type RemoteSearchState,
} from "@purr/api-types";
import { githubAuthorQualifier, normalizeGitHubLogins, type PrRef } from "@purr/github-refs";

import type { Account } from "./account/account.ts";
import type { GitHubBudget } from "./githubBudget.ts";
import type { GitHub } from "./github.ts";
import { createLatestWins } from "./latestWins.ts";
import { responseError } from "./responseErrors.ts";
import { formatScopeParam } from "./search.ts";
import {
  classifyRemoteError,
  classifyReservationDenial,
  createCache,
  type Answer,
  type Cache,
  type Classified,
  type DisposerScope,
} from "./cache.ts";

/** `filter=`, degrading to the design's default (the superset) rather than 400ing. */
export const parseFilterParam = (raw: string | null): PrInvolvement =>
  raw !== null && isPrInvolvement(raw) ? raw : "involves";

/** `state=`; anything but literally `closed` is `open`. */
export const parseStateParam = (raw: string | null): "open" | "closed" =>
  raw === "closed" ? "closed" : "open";

/** `sort=`; anything but literally `created-desc` is the default `updated-desc`. */
export const parseSortParam = (raw: string | null): "updated-desc" | "created-desc" =>
  raw === "created-desc" ? "created-desc" : "updated-desc";

/** `authors=`: comma-separated GitHub logins, validated and capped at 10. */
export const parseAuthorsParam = (raw: string | null): string[] =>
  raw ? normalizeGitHubLogins(raw.split(",")) : [];

/**
 * "Recently closed" reaches back this many days. A PR merged years ago is
 * search-box territory, not a dashboard toggle — mirrors the design's own
 * qualifier (`updated:<date`, inverted to `>=`).
 */
const RECENTLY_CLOSED_DAYS = 14;

const isoDateDaysAgo = (days: number, now: () => number): string =>
  new Date(now() - days * 86_400_000).toISOString().slice(0, 10);

export interface PrBrowseRequest {
  scope: FinderScope;
  filter: PrInvolvement;
  state: "open" | "closed";
  sort: "updated-desc" | "created-desc";
  /** Author logins (ORed by GitHub); validated and capped at 10. */
  authors?: readonly string[];
  /** Typed search text; when set, runs a `first: 25` text search. */
  q?: string;
  signal?: AbortSignal;
  /** `endCursor` of a previous page — its presence is what skips the cache. */
  after?: string;
  /** Only meaningful with `state: "closed"`. */
  recentlyClosed?: boolean;
  /** The opt-in unresolved-thread count — see github.ts's own doc for why. */
  unresolvedThreads?: boolean;
  /** Automatic refresh (not something the user just asked for): held back under the budget floor. */
  background?: boolean;
}

export interface PrBrowseOutcome {
  rows: BrowsePrRow<PrRef, PrStackSummaryRead>[];
  total: number;
  cursor?: string;
  remote: RemoteSearchState;
  /**
   * Ok answers only: when this answer's GitHub read started (the browser's clock, ms). A cached
   * answer keeps its read's time, which is what the merged browse's coverage needs
   * (`src/browseMerged.ts`). Server-only: the route never sends it.
   */
  readAt?: number;
}

/** What `createPrBrowser` asks its `remote` dependency for — `github.searchPrs`'s
 * own request shape, narrowed to what the dashboard ever varies. */
export interface PrBrowseRemoteRequest {
  scope: FinderScope;
  involvement: PrInvolvement;
  state: "open" | "closed";
  sort: "updated-desc" | "created-desc";
  text?: string;
  after?: string;
  extra?: string[];
  withUnresolvedThreads?: boolean;
  first: number;
}

export interface PrBrowseRemoteOutcome {
  rows: BrowsePrRow<PrRef, PrStackSummaryRead>[];
  total: number;
  cursor?: string;
}

export interface PrBrowserDeps {
  /** The gh-backed search. Rejects; this module classifies. */
  remote: (request: PrBrowseRemoteRequest) => Promise<PrBrowseRemoteOutcome>;
  budget?: Pick<GitHubBudget, "reserveFor" | "markExhausted" | "snapshot">;
  github?: GitHub;
  account: Account;
  scope: DisposerScope;
  ttlMs?: number;
  now?: () => number;
}

export interface PrBrowser {
  (request: PrBrowseRequest): Promise<PrBrowseOutcome>;
  clear?: () => void;
}

/** Filter switches happen; runaway churn (many scopes in one session) should
 * not grow this cache without bound. */
const MAX_CACHE_ENTRIES = 50;

/**
 * One page for every scope. A `repo` scope used to ask for 100 to hold a
 * whole repo at once, but this selection (checks, reviews, labels, stack)
 * at 100 rows makes GitHub time out on busy repos: vercel/next.js answered
 * 502 after ~11 s, so "All" there showed an error. Anything past the first
 * 50 is "load more" or the typed-text search away.
 */
const PAGE_SIZE = 50;
const TEXT_SEARCH_FIRST = 25;

const SUPERSEDED: PrBrowseOutcome = {
  rows: [],
  total: 0,
  remote: { status: "superseded" },
};

/** Same grace period as the finder's text tier: not an instant retry, but
 * not stuck for the full 60s cache TTL either. */
const ERROR_TTL_MS = 10_000;

/**
 * A `budget` refusal (F4) is PURR'S OWN reserve headroom saying no
 * (`GitHubBudget.reserveFor`'s `RESERVE[bucket]` floor) — not GitHub's actual
 * rate limit. The only `resetAt` a refusal carries is the current GraphQL
 * HOUR window's, from the LAST recorded report; caching the refusal until
 * then (as `rate-limited` legitimately does) would wedge this key for up to
 * 60 minutes even if `remaining` recovers well before that — a later report
 * lowering the reserve floor's bite, or another surface's calls simply
 * finishing, both go unnoticed until the wedge itself expires. A short
 * backoff re-checks the meter soon instead.
 */
const BUDGET_BACKOFF_MS = 30_000;

const effectiveAuthors = (request: PrBrowseRequest): string[] =>
  request.filter === "author" ? [] : normalizeGitHubLogins(request.authors ?? []);

const cacheKey = (request: PrBrowseRequest): string => {
  const authors = effectiveAuthors(request)
    .map((login) => login.toLowerCase())
    .join(",");
  return [
    formatScopeParam(request.scope),
    request.filter,
    request.state,
    request.sort,
    request.recentlyClosed === true ? "recent" : "-",
    request.unresolvedThreads === true ? "unresolved" : "-",
    authors || "-",
  ].join("|");
};

/** The key a request's first page is cached under: a text search's also names its text. */
export const browseFirstPageKey = (request: PrBrowseRequest): string => {
  const trimmedQ = request.q?.trim() ?? "";
  return trimmedQ === "" ? cacheKey(request) : `${cacheKey(request)}|${trimmedQ.toLowerCase()}`;
};

const withNextAttemptAt = (
  outcome: Answer<PrBrowseOutcome> | Classified<PrBrowseOutcome>,
): PrBrowseOutcome => {
  if (outcome.kind === "failure" && outcome.retryAt !== undefined) {
    return {
      ...outcome.value,
      remote: {
        ...outcome.value.remote,
        nextAttemptAt: new Date(outcome.retryAt).toISOString(),
      },
    };
  }
  return outcome.value;
};

/**
 * The browse backend. Every remote call passes the budget gate; a first
 * page's outcome is cached per its own key, expiry rewritten once the
 * outcome is known (a rate limit is cached until `resetAt`, same rule the
 * finder relies on to kill a retry storm).
 */
export const createPrBrowser = ({
  remote,
  budget: explicitBudget,
  github,
  account,
  scope,
  ttlMs = 60_000,
  now = Date.now,
}: PrBrowserDeps): PrBrowser => {
  const budget = explicitBudget ?? github?.budget;
  if (!budget) throw new Error("createPrBrowser requires budget or github");

  const cache = createCache<string, PrBrowseOutcome>(
    {
      name: "browse",
      invalidation: { on: "generation" },
      okTtlMs: ttlMs,
      failureTtlMs: ERROR_TTL_MS,
      maxEntries: MAX_CACHE_ENTRIES,
    },
    { account, scope, now },
    (k) => k,
  );

  const textCache = createCache<string, PrBrowseOutcome>(
    {
      name: "browse-text",
      invalidation: { on: "generation" },
      okTtlMs: ttlMs,
      failureTtlMs: ERROR_TTL_MS,
      maxEntries: MAX_CACHE_ENTRIES,
    },
    { account, scope, now },
    (k) => k,
  );

  const coalescedText = createLatestWins({
    name: "browse-text-queues",
    account,
    scope,
    cache: textCache,
    superseded: SUPERSEDED,
  });

  /** The shared meter's last-known GraphQL headroom — rides on EVERY outcome
   * (not just failures), so the client's refresh gate can honor the design's
   * literal "pause under 500 points" rule (`lib/useBrowseRefresh.ts`)
   * instead of approximating it through `status` alone. Null until the
   * first search of the process has reported one; never a `gh api
   * rate_limit` spend of its own. */
  const remaining = (): number | null => budget.snapshot("graphql").remaining;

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

  /** Refusals made by the automatic-refresh headroom floor alone: only automatic requests may
   * be answered with them from a cache; a deliberate request goes on to the ordinary gate. */
  const heldBack = new WeakSet<PrBrowseOutcome>();
  const reusable = <K>(
    store: Cache<K, PrBrowseOutcome>,
    key: K,
    request: PrBrowseRequest,
  ): Answer<PrBrowseOutcome> | undefined => {
    const hit = store.peek(key);
    if (hit === undefined || request.background === true || !heldBack.has(hit.value)) return hit;
    store.delete(key);
    return undefined;
  };

  /** One budget-gated gh call, classified the same way the finder's `attempt` is. */
  const run = async (request: PrBrowseRequest): Promise<Classified<PrBrowseOutcome>> => {
    const startGen = account.generation();
    const budgetSnap = budget.snapshot("graphql");
    // Only automatic refresh keeps the finder's headroom; a deliberate read needs just the
    // ordinary reserve gate below. A held-back read is not sent, so it reserves nothing.
    if (
      request.background === true &&
      budgetSnap.remaining !== null &&
      budgetSnap.remaining < BROWSE_BUDGET_FLOOR
    ) {
      const value: PrBrowseOutcome = {
        rows: [],
        total: 0,
        remote: {
          status: "budget",
          ...(budgetSnap.resetAt ? { resetAt: budgetSnap.resetAt } : {}),
          remaining: budgetSnap.remaining,
        },
      };
      heldBack.add(value);
      return { kind: "failure", value, retryAt: now() + BUDGET_BACKOFF_MS };
    }
    const reservation = budget.reserveFor("graphql", 1);
    if (!reservation.ok) {
      const denial = classifyReservationDenial(reservation, {
        now,
        errorTtlMs: ERROR_TTL_MS,
        budgetBackoffMs: BUDGET_BACKOFF_MS,
      });
      return {
        kind: "failure",
        value: {
          rows: [],
          total: 0,
          remote: {
            status: denial.reason,
            ...(denial.resetAt === undefined ? {} : { resetAt: denial.resetAt }),
            remaining: remaining(),
          },
        },
        retryAt: denial.retryAt,
      };
    }
    const authors = effectiveAuthors(request);
    const extraList = [
      ...authors.flatMap((login) => {
        const qualifier = githubAuthorQualifier(login);
        return qualifier ? [qualifier] : [];
      }),
      ...(request.state === "closed" && request.recentlyClosed === true
        ? [`updated:>=${isoDateDaysAgo(RECENTLY_CLOSED_DAYS, now)}`]
        : []),
    ];
    const extra = extraList.length > 0 ? extraList : undefined;
    const trimmedQ = request.q?.trim();
    const isTextSearch = Boolean(trimmedQ);
    const readAt = now();
    try {
      const { rows, total, cursor } = await remote({
        scope: request.scope,
        involvement: request.filter,
        state: request.state,
        sort: request.sort,
        ...(isTextSearch && trimmedQ ? { text: trimmedQ } : {}),
        after: isTextSearch ? undefined : request.after,
        extra,
        withUnresolvedThreads: request.unresolvedThreads,
        first: isTextSearch ? TEXT_SEARCH_FIRST : PAGE_SIZE,
      });
      const mappedRows = isTextSearch
        ? rows.map((row, index) => ({ ...row, searchRank: index }))
        : rows;
      return {
        kind: "ok",
        value: {
          rows: mappedRows,
          total,
          cursor,
          remote: { status: "ok", remaining: remaining() },
          readAt,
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
      });
      if (classified.kind === "rate-limited") {
        return {
          kind: "failure",
          value: {
            rows: [],
            total: 0,
            remote: {
              status: "rate-limited",
              ...(classified.resetAt === undefined ? {} : { resetAt: classified.resetAt }),
              remaining: remaining(),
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
            rows: [],
            total: 0,
            remote: {
              status: "error",
              message: respErr.message,
              ...(respErr.code ? { code: respErr.code } : {}),
              ...(respErr.url ? { url: respErr.url } : {}),
              ...(respErr.org ? { org: respErr.org } : {}),
              ...(respErr.hint ? { hint: respErr.hint } : {}),
              remaining: remaining(),
            },
          },
        };
      }
      if (classified.kind === "offline") {
        return {
          kind: "failure",
          value: { rows: [], total: 0, remote: { status: "offline", remaining: remaining() } },
          retryAt: classified.retryAt,
        };
      }
      const respErr = toResponseErrorPayload(classified.error);
      return {
        kind: "failure",
        value: {
          rows: [],
          total: 0,
          remote: {
            status: "error",
            message: respErr.message,
            ...(respErr.code ? { code: respErr.code } : {}),
            ...(respErr.url ? { url: respErr.url } : {}),
            ...(respErr.org ? { org: respErr.org } : {}),
            ...(respErr.hint ? { hint: respErr.hint } : {}),
            remaining: remaining(),
          },
        },
        retryAt: classified.retryAt,
      };
    }
  };

  const browser: PrBrowser = async (request) => {
    if (request.filter === "all" && request.scope.kind === "global") {
      return { rows: [], total: 0, remote: { status: "skipped", code: "needs-scope" } };
    }
    const scopeKey = formatScopeParam(request.scope);
    const trimmedQ = request.q?.trim() ?? "";
    if (trimmedQ !== "") {
      if (!isRemoteSearchable(trimmedQ)) {
        return { rows: [], total: 0, remote: { status: "skipped", remaining: remaining() } };
      }
      const textKey = browseFirstPageKey(request);
      const hit = reusable(textCache, textKey, request);
      if (hit !== undefined) return withNextAttemptAt(hit);
      const val = await coalescedText(scopeKey, textKey, () => run(request), request.signal);
      const settled = textCache.peek(textKey);
      return settled ? withNextAttemptAt(settled) : val;
    }
    if (request.after !== undefined) {
      return coalescedText.serial(scopeKey, null, async () =>
        withNextAttemptAt(await run(request)),
      );
    }
    const key = cacheKey(request);
    const hit = reusable(cache, key, request);
    if (hit !== undefined) return withNextAttemptAt(hit);
    return coalescedText.serial(scopeKey, `page:${key}`, async () =>
      withNextAttemptAt(await cache.get(key, () => run(request))),
    );
  };

  browser.clear = () => {
    cache.clear();
    textCache.clear();
  };

  return browser;
};
