// GitHub rate-budget accounting for purr.
//
// GitHub meters purr's traffic in independent buckets: the GraphQL budget
// (shared by every GraphQL query purr makes) and REST buckets (core, search,
// etc.). This module:
//
//  - records what GitHub itself reported: `remaining`/`resetAt` from headers
//    (`x-ratelimit-*`), in-band GraphQL `rateLimit` selection, or a `rate_limit`
//    API lookup;
//  - classifies failures as primary or secondary rate limits;
//  - gates the next call behind a RESERVE, so chatty surfaces do not starve
//    interactive work;
//  - enforces secondary limit cooldown across all buckets;
//  - refuses every call in an exhausted bucket until `resetAt`. That last rule
//    is what kills the retry storm: before it, a 403 evicted the failed cache
//    entry, so the next keystroke fired another search INTO the closed window;
//  - fences updates by account generation so stale responses from previous
//    credentials never corrupt the current account's budget.

import {
  type GitHubApiError,
  classifyRateLimit as classifyApiRateLimit,
  RateLimitedError,
  type RateLimitClass,
} from "./githubErrors.ts";

/**
 * Bucket identifier for rate limiting (e.g. "graphql", "core", "search").
 */
export type GitHubBucket = string;

/**
 * Points to keep in reserve per bucket. A gated caller is refused while spending
 * would dip below this, so interactive work (session builds, review mutations,
 * polling, user searches) still has room:
 *
 *  - `graphql: 200` — ~40 session builds' worth of headroom out of 5000;
 *  - `core: 100` — keeps REST headroom out of 5000 while background reach pages run;
 *  - `search: 5` — keeps search headroom out of 30/min while routing checks past
 *    repo involvement.
 *
 * SCOPE OF THE ACCOUNTING, precisely: every purr GraphQL call that goes through
 * the shared helpers reports here — `withRateLimit` in src/github.ts appends the
 * selection to each query document, so session builds, thread and timeline
 * reads, the viewer lookup and PR search all keep `remaining` current, and any
 * of their failures closes the bucket for the others. REST `core` and `search`
 * calls report via `x-ratelimit-*` headers.
 *
 * The one gap left is deliberate: `rateLimit` is a field on `Query`, so a
 * MUTATION document cannot select it. A review mutation's spend is therefore
 * invisible until the next query reports (its failures are still classified).
 * That is why the reserve is a FLOOR with room to spare rather than an exact
 * ledger — which is all the gate needs, since GitHub's own number is
 * authoritative and arrives with every query.
 */
const RESERVE: Record<string, number> = { graphql: 200, core: 100, search: 5 };

/** What GitHub reported about a bucket, in-band or via `rate_limit` endpoint. */
export interface RateLimitReport {
  remaining: number;
  /** ISO 8601 — when the bucket's window resets. */
  resetAt: string;
  /** Window size (`x-ratelimit-limit`), when known; caps `RESERVE` on low-limit hosts. */
  limit?: number;
}

/** A stderr classified as a rate limit rather than a real failure. */
export interface RateLimitVerdict {
  kind: "rate-limited";
  /**
   * True for GitHub's *secondary* limits (burst/concurrency), which have their
   * own much shorter windows and are not reported by `rate_limit`.
   */
  secondary: boolean;
}

/**
 * Secondary-limit shapes. GitHub has renamed this text over the years
 * ("abuse detection mechanism" → "secondary rate limit"); both still appear.
 */
const SECONDARY = /secondary rate limit|abuse detection mechanism/i;

/**
 * Primary-limit shapes across transports.
 */
const PRIMARY = /HTTP 403.*rate limit|HTTP 429|rate limit exceeded|RATE_LIMITED/i;

/**
 * Classifies a failed `gh` call's stderr/message (legacy) or a GitHubApiError.
 */
export function classifyRateLimit(text: string): RateLimitVerdict | null;
export function classifyRateLimit(error: GitHubApiError): RateLimitClass | null;
export function classifyRateLimit(
  input: string | GitHubApiError,
): RateLimitVerdict | RateLimitClass | null {
  if (typeof input === "string") {
    if (SECONDARY.test(input)) return { kind: "rate-limited", secondary: true };
    return PRIMARY.test(input) ? { kind: "rate-limited", secondary: false } : null;
  }
  return classifyApiRateLimit(input);
}

/** A granted reservation, or a refusal with the time it becomes grantable. */
export type Reservation =
  | { ok: true }
  | {
      ok: false;
      /** `rate-limited`: GitHub said no. `budget`: purr's own reserve said no. */
      reason: "rate-limited" | "budget";
      /** ISO 8601 when the refusal lifts — absent only when GitHub never told us. */
      resetAt?: string;
    };

/**
 * How long to back off when GitHub names no deadline: no endpoint reports a
 * secondary limit's, and GitHub's own advice is about a minute.
 */
const RATE_LIMIT_FALLBACK_MS = 60_000;

/** A bucket's current accounting, for status payloads and tests. */
export interface BucketSnapshot {
  /** Null until GitHub has reported once. */
  remaining: number | null;
  resetAt: string | null;
  /** ISO 8601 while the bucket is refusing everything; null when spendable. */
  exhaustedUntil: string | null;
}

export interface GitHubBudget {
  /**
   * Records GitHub's own numbers. A report showing healthy headroom also
   * CLEARS an exhaustion — GitHub answering with points to spare is proof the
   * window moved on, whatever the recorded `resetAt` said.
   */
  record: (bucket: GitHubBucket, report: RateLimitReport, generation?: number) => void;
  /**
   * Gates a call about to spend `points`. Grants optimistically decrement the
   * local `remaining` so concurrent in-flight calls are counted before their
   * responses land; the next `record` overwrites the estimate with the truth.
   */
  reserveFor: (bucket: GitHubBucket, points?: number) => Reservation;
  /**
   * What `reserveFor` would answer for `points`, spending nothing: a refusal and its
   * deadline, or `{ ok: true }`.
   */
  refusalFor: (bucket: GitHubBucket, points?: number) => Reservation;
  /** Refuses everything in `bucket` until `resetAt` (ISO). */
  markExhausted: (bucket: GitHubBucket, resetAt: string, generation?: number) => void;
  /**
   * The legacy failure path: classifies `stderr` and, when it is a rate limit, marks
   * the bucket exhausted until a `resetAt`.
   */
  noteFailure: (
    bucket: GitHubBucket,
    stderr: string,
    inBandResetAt?: string,
    generation?: number,
  ) => Promise<RateLimitVerdict | null>;
  snapshot: (bucket: GitHubBucket) => BucketSnapshot;

  /**
   * Records HTTP response headers from GitHub (x-ratelimit-* and retry-after).
   */
  recordHeaders: (
    resource: string | null,
    headers: Headers,
    generation: number,
    status?: number,
  ) => void;
  /**
   * The structured API failure path: classifies GitHubApiError and enforces
   * primary bucket exhaustion or global secondary cooldown.
   */
  noteApiFailure: (
    error: GitHubApiError,
    generation: number,
    fallbackResource?: string,
  ) => Promise<RateLimitClass | null>;
  /**
   * Resets all buckets to unknown for a new generation.
   * Updates carrying a lower generation are ignored.
   */
  resetForGeneration: (generation: number) => void;
}

export interface GitHubBudgetDeps {
  now?: () => number;
  /**
   * `resetAt` for a bucket without spending metered budget. Resolves null when
   * the lookup itself fails (offline, unauthenticated) — the caller then falls
   * back to a fixed window rather than hammering.
   */
  lookupResetAt?: (bucket: GitHubBucket) => Promise<string | null>;
}

interface BucketState {
  remaining: number | null;
  limit: number | null;
  resetAt: string | null;
  exhaustedUntil: number | null;
}

/**
 * A budget meter. Injectable clock and lookup so tests never touch the network
 * and can step past a `resetAt` without waiting.
 */
export function createGitHubBudget({
  now = Date.now,
  lookupResetAt = async () => null,
}: GitHubBudgetDeps = {}): GitHubBudget {
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: rate limit bucket accounting
  const buckets = new Map<string, BucketState>();
  let secondaryUntil: number | null = null;
  let highestGeneration = 0;

  const getBucket = (bucket: string): BucketState => {
    let state = buckets.get(bucket);
    if (!state) {
      state = { remaining: null, limit: null, resetAt: null, exhaustedUntil: null };
      buckets.set(bucket, state);
    }
    return state;
  };

  /**
   * Effective reserve floor for `bucket`: `min(RESERVE[bucket], floor(limit / 2))` once GitHub
   * reports a positive `x-ratelimit-limit`, so a low-limit host (`limit <= 100` on `core`) never
   * refuses every `reserveFor("core")` forever while still keeping half its window for foreground work.
   */
  const effectiveReserve = (bucket: string, state: BucketState): number => {
    const floor = RESERVE[bucket] ?? 0;
    return state.limit !== null ? Math.min(floor, Math.floor(state.limit / 2)) : floor;
  };

  // Seed legacy default bucket
  getBucket("graphql");

  const isStale = (generation?: number): boolean => {
    return generation !== undefined && generation < highestGeneration;
  };

  const isSecondaryActive = (): boolean => {
    if (secondaryUntil !== null) {
      if (now() >= secondaryUntil) {
        secondaryUntil = null;
        return false;
      }
      return true;
    }
    return false;
  };

  /** Drops what a closed window left behind: an exhaustion whose time has passed, and a
   * remaining count whose reported `resetAt` the clock has passed. Secondary-limit cooldowns
   * are tracked apart (`secondaryUntil`) and are not touched here. */
  const expire = (state: BucketState): void => {
    if (state.exhaustedUntil !== null && now() >= state.exhaustedUntil) {
      state.exhaustedUntil = null;
      // The window moved on; the old count belongs to the closed window.
      state.remaining = null;
    }
    if (state.remaining !== null && state.resetAt !== null) {
      const at = Date.parse(state.resetAt);
      if (!Number.isNaN(at) && now() >= at) state.remaining = null;
    }
  };

  /**
   * When `bucket` stops refusing, as ISO 8601, or null while it is spendable:
   * the later of its own exhaustion and the global secondary cooldown. The one
   * deadline every refusal and every rate-limit error names.
   */
  const refusedUntil = (bucket: string): string | null => {
    const secondary = isSecondaryActive() ? secondaryUntil : null;
    const state = getBucket(bucket);
    expire(state);
    const until = Math.max(state.exhaustedUntil ?? 0, secondary ?? 0);
    return until > 0 ? new Date(until).toISOString() : null;
  };

  /** `reserveFor`'s answer for `points`, spending nothing. */
  const refusalOf = (bucket: string, points: number): Reservation => {
    const until = refusedUntil(bucket);
    const state = getBucket(bucket);
    const reserve = effectiveReserve(bucket, state);
    const belowReserve = state.remaining !== null && state.remaining - points < reserve;
    if (until !== null) {
      // A secondary cooldown over a balance below the reserve: the reserve outlasts it, so
      // name the later deadline. (An exhausted bucket's count is dropped when it lapses.)
      const reserveUntil = belowReserve && state.exhaustedUntil === null ? state.resetAt : null;
      const later =
        reserveUntil !== null && Date.parse(reserveUntil) > Date.parse(until)
          ? reserveUntil
          : until;
      return { ok: false, reason: "rate-limited", resetAt: later };
    }
    if (belowReserve) {
      return {
        ok: false,
        reason: "budget",
        ...(state.resetAt === null ? {} : { resetAt: state.resetAt }),
      };
    }
    return { ok: true };
  };

  const exhaust = (bucket: string, resetAt: string): void => {
    const state = getBucket(bucket);
    const at = Date.parse(resetAt);
    state.exhaustedUntil = Number.isNaN(at) ? now() + RATE_LIMIT_FALLBACK_MS : at;
    state.resetAt = new Date(state.exhaustedUntil).toISOString();
    state.remaining = 0;
  };

  return {
    record: (bucket, report, generation) => {
      if (isStale(generation)) return;
      const state = getBucket(bucket);
      state.remaining = report.remaining;
      state.resetAt = report.resetAt;
      if (typeof report.limit === "number" && report.limit > 0) {
        state.limit = report.limit;
      }
      const reserve = effectiveReserve(bucket, state);
      if (report.remaining > reserve) state.exhaustedUntil = null;
    },

    refusalFor: (bucket, points = 1) => refusalOf(bucket, points),

    reserveFor: (bucket, points = 1) => {
      const refusal = refusalOf(bucket, points);
      if (!refusal.ok) return refusal;
      const state = getBucket(bucket);
      if (state.remaining !== null) state.remaining -= points;
      return { ok: true };
    },

    markExhausted: (bucket, resetAt, generation) => {
      if (isStale(generation)) return;
      exhaust(bucket, resetAt);
    },

    noteFailure: async (bucket, stderr, inBandResetAt, generation) => {
      if (isStale(generation)) return null;
      const verdict = classifyRateLimit(stderr);
      if (!verdict) return null;
      // A secondary limit is not the primary window: no endpoint reports when
      // it lifts, so a lookup would only mislead (it answers with the primary
      // bucket's far-off reset).
      const resetAt = verdict.secondary ? null : (inBandResetAt ?? (await lookupResetAt(bucket)));
      exhaust(bucket, resetAt ?? new Date(now() + RATE_LIMIT_FALLBACK_MS).toISOString());
      return verdict;
    },

    snapshot: (bucket) => {
      const effectiveExhausted = refusedUntil(bucket);
      const state = getBucket(bucket);
      return {
        remaining: state.remaining,
        resetAt: state.resetAt,
        exhaustedUntil: effectiveExhausted,
      };
    },

    recordHeaders: (resource, headers, generation, status) => {
      if (isStale(generation)) return;

      const getHeader = (name: string): string | null => {
        if (typeof headers?.get === "function") {
          return headers.get(name);
        }
        return null;
      };

      const retryAfter = getHeader("retry-after");
      if (retryAfter && (status === 403 || status === 429)) {
        const seconds = Number.parseFloat(retryAfter);
        if (!Number.isNaN(seconds) && seconds >= 0) {
          const until = now() + Math.round(seconds * 1000);
          if (secondaryUntil === null || until > secondaryUntil) {
            secondaryUntil = until;
          }
        }
      }

      const resourceHeader = getHeader("x-ratelimit-resource");
      const bucketName = resourceHeader || resource || "core";

      const remainingHeader = getHeader("x-ratelimit-remaining");
      const limitHeader = getHeader("x-ratelimit-limit");
      const resetHeader = getHeader("x-ratelimit-reset");

      if (limitHeader !== null) {
        const limit = Number.parseInt(limitHeader, 10);
        if (!Number.isNaN(limit) && limit > 0) {
          getBucket(bucketName).limit = limit;
        }
      }

      if (remainingHeader !== null) {
        const remaining = Number.parseInt(remainingHeader, 10);
        if (!Number.isNaN(remaining)) {
          let resetAtIso: string | null = null;
          let resetAtMs: number | null = null;
          if (resetHeader !== null) {
            const resetSec = Number.parseInt(resetHeader, 10);
            if (!Number.isNaN(resetSec) && resetSec > 0) {
              resetAtMs = resetSec * 1000;
              resetAtIso = new Date(resetAtMs).toISOString();
            }
          }

          const state = getBucket(bucketName);
          state.remaining = remaining;
          if (resetAtIso !== null) {
            state.resetAt = resetAtIso;
          } else if (state.resetAt === null || Date.parse(state.resetAt) <= now()) {
            // No reset named (or only one already passed): the reading lasts the fallback
            // minute, so a low balance never refuses for good (expire drops it after).
            state.resetAt = new Date(now() + RATE_LIMIT_FALLBACK_MS).toISOString();
          }

          const reserve = effectiveReserve(bucketName, state);
          if (remaining === 0) {
            state.exhaustedUntil = resetAtMs ?? now() + RATE_LIMIT_FALLBACK_MS;
            if (state.resetAt === null) {
              state.resetAt = new Date(state.exhaustedUntil).toISOString();
            }
          } else if (remaining > reserve) {
            state.exhaustedUntil = null;
          }
        }
      }
    },

    noteApiFailure: async (error, generation, fallbackResource) => {
      if (isStale(generation)) return null;

      const classification = classifyApiRateLimit(error);
      if (!classification) return null;

      if (classification.kind === "secondary") {
        const until = now() + classification.retryAfterMs;
        if (secondaryUntil === null || until > secondaryUntil) {
          secondaryUntil = until;
        }
        return classification;
      }

      const bucketName = classification.resource ?? fallbackResource ?? "core";

      let resetAtIso: string | null = null;
      if (classification.resetAt !== null) {
        resetAtIso = new Date(classification.resetAt).toISOString();
      } else {
        try {
          resetAtIso = await lookupResetAt(bucketName);
          if (resetAtIso !== null) {
            const parsedMs = Date.parse(resetAtIso);
            if (!Number.isNaN(parsedMs)) {
              classification.resetAt = parsedMs;
            }
          }
        } catch {
          resetAtIso = null;
        }
      }

      exhaust(bucketName, resetAtIso ?? new Date(now() + RATE_LIMIT_FALLBACK_MS).toISOString());
      return classification;
    },

    resetForGeneration: (generation) => {
      if (generation <= highestGeneration) return;
      highestGeneration = generation;
      buckets.clear();
      secondaryUntil = null;
    },
  };
}

/**
 * Refuses a call to GitHub while `budget` is in a rate-limit cooldown, naming its deadline.
 * For foreground work: purr's reserve does not apply, only the limit itself.
 */
export const refuseDuringCooldown = (
  budget: GitHubBudget,
  bucket: GitHubBucket = "graphql",
): void => {
  const until = budget.snapshot(bucket).exhaustedUntil;
  if (until !== null) {
    throw new RateLimitedError("GitHub's rate limit is reached; try again later", {
      resetAt: until,
      secondary: false,
    });
  }
};
