// The `GET /api/prs/identity` backend — one batched answer for every open tab
// (docs/superpowers/specs/2026-09-03-tab-identity-design.md §3.3).
//
// The same discipline as src/browse.ts, smaller: ONE `GitHubBudget` reservation per
// call whatever N is, the same rate-limit/offline/error classification the
// finder and the dashboard use, and a 30s single-flight cache keyed by the
// (sorted, deduplicated) key list so a StrictMode double mount, a reload, or a
// second window on the same cwd within 30s share one spend.
//
// What makes this route worth its one point: nothing else on the client can
// learn a RESTORED tab's title without building that PR's session — three `gh`
// subprocesses and, on a cold cache, a bare clone. This is one call for the
// whole strip, and it never touches a session.
//
// The saved-title fallback (`state.savedIdentity`) is not a cache of this
// route: it is what answers when GitHub is unreachable, and on the very first
// boot after this feature shipped, when no client snapshot exists yet.

import type {
  PrIdentitiesPayload,
  PrIdentity,
  PrRefPayload,
  RemoteSearchState,
} from "@purr/api-types";

import type { GitHubBudget } from "./githubBudget.ts";
import {
  classifyRemoteError,
  classifyReservationDenial,
  createCache,
  type CacheAccount,
  type Classified,
  type DisposerScope,
} from "./cache.ts";

export interface PrIdentityDeps {
  /** `github.pullRequestIdentities` — ONE gh call for every ref. Rejects; this
   * module classifies. */
  remote: (refs: PrRefPayload[]) => Promise<Record<string, PrIdentity>>;
  /** `state.savedIdentity` — the title the last session build recorded, dated
   * by the state file's mtime (§3.4). Never spawns anything. */
  saved: (ref: PrRefPayload) => PrIdentity | null;
  budget: Pick<GitHubBudget, "reserveFor" | "markExhausted" | "snapshot">;
  account: CacheAccount;
  scope: DisposerScope;
  ttlMs?: number;
  now?: () => number;
}

export type PrIdentityProvider = (refs: PrRefPayload[]) => Promise<PrIdentitiesPayload>;

/** `owner/repo#number`, the key the route was given and the key the payload
 * answers with — `sessions.refKey`'s form, spelled out here so this module
 * stays a leaf (sessions imports github, which imports the budget…). */
const identityKey = ({ owner, repo, number }: PrRefPayload): string =>
  `${owner}/${repo}#${number}`.toLowerCase();

/** A boot answers one key list; a tab opened later answers another. Eight is
 * plenty for one page session's worth of distinct strips, and the oldest is
 * evicted rather than letting a long-lived server grow this without bound. */
const MAX_CACHE_ENTRIES = 8;

/** Same grace period the finder's text tier and the dashboard both use: not an
 * instant retry, but not stuck for the full TTL either. */
const ERROR_TTL_MS = 10_000;

/** A `budget` refusal is PURR'S OWN reserve floor saying no, not GitHub's rate
 * limit — see `browse.ts`'s `BUDGET_BACKOFF_MS` for why honoring the GraphQL
 * hour window for one would wedge this key for up to an hour. */
const BUDGET_BACKOFF_MS = 30_000;

/**
 * Deduplicates and sorts `refs` into the cache key AND the request order, so
 * two clients naming the same tabs in different strip order share one call.
 */
const dedupe = (refs: readonly PrRefPayload[]): PrRefPayload[] => {
  const byKey = new Map<string, PrRefPayload>();
  for (const ref of refs) byKey.set(identityKey(ref), ref);
  return [...byKey.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, ref]) => ref);
};

export const createPrIdentityProvider = ({
  remote,
  saved,
  budget,
  account,
  scope,
  ttlMs = 30_000,
  now = Date.now,
}: PrIdentityDeps): PrIdentityProvider => {
  const cache = createCache<string, PrIdentitiesPayload>(
    {
      name: "prIdentity",
      invalidation: { on: "generation" },
      okTtlMs: ttlMs,
      failureTtlMs: ERROR_TTL_MS,
      maxEntries: MAX_CACHE_ENTRIES,
    },
    { account, scope, now },
    (k) => k,
  );

  /** The shared meter's last-known GraphQL headroom, riding every outcome —
   * same free ride `browse.ts` gives it, never a `gh api rate_limit` spend. */
  const remaining = (): number | null => budget.snapshot("graphql").remaining;

  /** Every requested ref's saved title, for the outcomes with no remote answer
   * — and as the floor under a remote answer that omitted some keys. */
  const savedFallbacks = (refs: readonly PrRefPayload[]): Record<string, PrIdentity> => {
    const identities: Record<string, PrIdentity> = {};
    for (const ref of refs) {
      const fallback = saved(ref);
      if (fallback) identities[identityKey(ref)] = fallback;
    }
    return identities;
  };

  const failed = (
    refs: readonly PrRefPayload[],
    outcome: RemoteSearchState,
  ): PrIdentitiesPayload => ({
    identities: savedFallbacks(refs),
    remote: outcome,
  });

  /** ONE budget-gated gh call for the whole list. */
  const run = async (refs: PrRefPayload[]): Promise<Classified<PrIdentitiesPayload>> => {
    const startGen = account.generation();
    // ONE reservation regardless of N: the whole point of the batched document
    // is that a 50-tab strip costs what a 1-tab strip costs (measured live: 1
    // point for 50 aliases).
    const reservation = budget.reserveFor("graphql", 1);
    if (!reservation.ok) {
      const denial = classifyReservationDenial(reservation, {
        now,
        errorTtlMs: ERROR_TTL_MS,
        budgetBackoffMs: BUDGET_BACKOFF_MS,
      });
      return {
        kind: "failure",
        value: failed(refs, {
          status: denial.reason,
          ...(denial.resetAt === undefined ? {} : { resetAt: denial.resetAt }),
          remaining: remaining(),
        }),
        retryAt: denial.retryAt,
      };
    }
    try {
      const answered = await remote(refs);
      // Saved titles UNDER the remote answer, never over it: a key GitHub
      // could not answer keeps whatever purr knew from the last time this PR
      // was open, and every key it did answer wins.
      return {
        kind: "ok",
        value: {
          identities: { ...savedFallbacks(refs), ...answered },
          remote: { status: "ok", remaining: remaining() },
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
          value: failed(refs, {
            status: "rate-limited",
            ...(classified.resetAt === undefined ? {} : { resetAt: classified.resetAt }),
            remaining: remaining(),
          }),
          retryAt: classified.retryAt,
        };
      }
      if (classified.kind === "account") {
        return {
          kind: "account",
          value: failed(refs, {
            status: "error",
            message: classified.error.message,
            remaining: remaining(),
          }),
        };
      }
      if (classified.kind === "offline") {
        return {
          kind: "failure",
          value: failed(refs, { status: "offline", remaining: remaining() }),
          retryAt: classified.retryAt,
        };
      }
      return {
        kind: "failure",
        value: failed(refs, {
          status: "error",
          message:
            classified.error instanceof Error ? classified.error.message : String(classified.error),
          remaining: remaining(),
        }),
        retryAt: classified.retryAt,
      };
    }
  };

  const provider: PrIdentityProvider = async (
    refs: PrRefPayload[],
  ): Promise<PrIdentitiesPayload> => {
    const wanted = dedupe(refs);
    if (wanted.length === 0)
      return { identities: {}, remote: { status: "ok", remaining: remaining() } };
    const key = wanted.map(identityKey).join(",");
    const answer = await cache.get(key, () => run(wanted));
    if (answer.kind === "failure" && answer.retryAt !== undefined) {
      return {
        ...answer.value,
        remote: {
          ...answer.value.remote,
          nextAttemptAt: new Date(answer.retryAt).toISOString(),
        },
      };
    }
    return answer.value;
  };

  return provider;
};
