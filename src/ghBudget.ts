// GitHub rate-budget accounting for purr's `gh` calls.
//
// GitHub meters purr's traffic in two independent buckets: the GraphQL budget
// (5000 points/hr, shared by every `gh api graphql` call purr makes — session
// builds, review payloads, polling, and now PR search) and the REST search
// bucket (30 requests/MINUTE, which is what `gh search prs` spent and what the
// finder's 403 came from). Neither is visible to a caller that only looks at
// exit codes, so this module is the one place that:
//
//  - records what GitHub itself reported: `remaining`/`resetAt` from the
//    in-band `rateLimit { cost remaining resetAt }` selection every purr
//    GraphQL query now carries (free — same request), or a `gh api rate_limit`
//    lookup for a REST failure that carries no such field;
//  - classifies a failed call's stderr as a rate limit (primary or secondary)
//    rather than a real error, so the caller degrades instead of retrying;
//  - gates the next call behind a RESERVE, so a chatty surface (the finder)
//    can never eat the headroom the interactive paths (opening a PR, posting a
//    comment) need;
//  - refuses every call in an exhausted bucket until `resetAt`. That last rule
//    is what kills the retry storm: before it, a 403 evicted the failed cache
//    entry, so the next keystroke fired another search INTO the closed window.
//
// Read-only accounting: nothing here spawns a metered call. The `resetAt`
// lookup uses `gh api rate_limit`, documented as not counting against any
// limit.

import { type GhTransport, processGhTransport } from "./ghTransport.ts";
import { defaultContext } from "./github.ts";

/**
 * The meter purr can exhaust. Only `graphql` now: `gh search prs` — the sole
 * spender of GitHub's separate 30-per-minute REST search bucket — is retired,
 * so a `search` member would be a bucket nothing can ever put a point in.
 * Kept as a named union rather than collapsed away because the classifier and
 * the reset lookup are per-bucket by nature, and the REST search bucket comes
 * back the moment anything speaks that API again.
 */
export type GhBucket = "graphql";

/**
 * Points to keep in reserve. A gated caller is refused while spending would dip
 * below this, so interactive work (session builds, review mutations, polling)
 * still has room after a search-happy typing session — ~40 session builds'
 * worth of headroom out of 5000.
 *
 * SCOPE OF THE ACCOUNTING, precisely: every purr GraphQL call that goes through
 * the shared helpers reports here — `withRateLimit` in src/github.ts appends the
 * selection to each query document, so session builds, thread and timeline
 * reads, the viewer lookup and PR search all keep `remaining` current, and any
 * of their failures closes the bucket for the others.
 *
 * The one gap left is deliberate: `rateLimit` is a field on `Query`, so a
 * MUTATION document cannot select it. A review mutation's spend is therefore
 * invisible until the next query reports (its failures are still classified).
 * That is why the reserve is a FLOOR with room to spare rather than an exact
 * ledger — which is all the gate needs, since GitHub's own number is
 * authoritative and arrives with every query.
 */
const RESERVE: Record<GhBucket, number> = { graphql: 200 };

/** What GitHub reported about a bucket, in-band or via `gh api rate_limit`. */
export interface RateLimitReport {
  remaining: number;
  /** ISO 8601 — when the bucket's window resets. */
  resetAt: string;
}

/** A stderr classified as a rate limit rather than a real failure. */
export interface RateLimitVerdict {
  kind: "rate-limited";
  /**
   * True for GitHub's *secondary* limits (burst/concurrency), which have their
   * own much shorter windows and are not reported by `gh api rate_limit`.
   */
  secondary: boolean;
}

/**
 * Secondary-limit shapes. GitHub has renamed this text over the years
 * ("abuse detection mechanism" → "secondary rate limit"); both still appear.
 */
const SECONDARY = /secondary rate limit|abuse detection mechanism/i;

/**
 * Primary-limit shapes across the two transports (the REST shapes are still
 * matched: `gh api rate_limit` and any future REST caller can hit them):
 *
 *   gh api <rest>:
 *     HTTP 403: API rate limit exceeded for user ID 12345. If you reach out
 *     to GitHub Support … (https://api.github.com/search/issues?…)
 *     HTTP 429: You have exceeded a secondary rate limit…   (also 403 sometimes)
 *   gh api graphql:
 *     gh: API rate limit exceeded for user ID 12345.
 *     {"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded…"}]}
 *
 * The GraphQL transport is why this is broader than "HTTP 403 … rate limit":
 * a GraphQL rate limit answers 200 with a `RATE_LIMITED` error type, and gh
 * relays it with no HTTP status in the text at all.
 */
const PRIMARY = /HTTP 403.*rate limit|HTTP 429|rate limit exceeded|RATE_LIMITED/i;

/**
 * Classifies a failed `gh` call's stderr/message: a rate limit (so the caller
 * must back off until `resetAt`) or null (a normal failure — bad query,
 * offline, missing repo — which the caller reports and may retry).
 */
export const classifyRateLimit = (text: string): RateLimitVerdict | null => {
  if (SECONDARY.test(text)) return { kind: "rate-limited", secondary: true };
  return PRIMARY.test(text) ? { kind: "rate-limited", secondary: false } : null;
};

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

/** A bucket's current accounting, for status payloads and tests. */
export interface BucketSnapshot {
  /** Null until GitHub has reported once. */
  remaining: number | null;
  resetAt: string | null;
  /** ISO 8601 while the bucket is refusing everything; null when spendable. */
  exhaustedUntil: string | null;
}

export interface GhBudget {
  /**
   * Records GitHub's own numbers. A report showing healthy headroom also
   * CLEARS an exhaustion — GitHub answering with points to spare is proof the
   * window moved on, whatever the recorded `resetAt` said.
   */
  record: (bucket: GhBucket, report: RateLimitReport) => void;
  /**
   * Gates a call about to spend `points`. Grants optimistically decrement the
   * local `remaining` so concurrent in-flight calls are counted before their
   * responses land; the next `record` overwrites the estimate with the truth.
   */
  reserveFor: (bucket: GhBucket, points?: number) => Reservation;
  /** Refuses everything in `bucket` until `resetAt` (ISO). */
  markExhausted: (bucket: GhBucket, resetAt: string) => void;
  /**
   * The failure path: classifies `stderr` and, when it is a rate limit, marks
   * the bucket exhausted until a `resetAt` — the caller's in-band value when
   * it has one (GraphQL errors can still carry `rateLimit`), else one free
   * `gh api rate_limit` lookup, else a conservative fallback window (60s for
   * a secondary limit, which no endpoint reports). Returns the verdict so the
   * caller can branch without re-classifying.
   */
  noteFailure: (
    bucket: GhBucket,
    stderr: string,
    inBandResetAt?: string,
  ) => Promise<RateLimitVerdict | null>;
  snapshot: (bucket: GhBucket) => BucketSnapshot;
}

/** Secondary limits are reported by no endpoint; GitHub's own advice is ~1 min. */
const SECONDARY_BACKOFF_MS = 60_000;

export interface GhBudgetDeps {
  transport?: GhTransport;
  now?: () => number;
  /**
   * `resetAt` for a bucket without spending metered budget. Resolves null when
   * the lookup itself fails (offline, unauthenticated) — the caller then falls
   * back to a fixed window rather than hammering.
   */
  lookupResetAt?: (bucket: GhBucket) => Promise<string | null>;
}

interface BucketState {
  remaining: number | null;
  resetAt: string | null;
  exhaustedUntil: number | null;
}

function isoFromUnix(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

interface RateLimitResource {
  reset?: number;
}

/**
 * The default `resetAt` lookup: `gh api rate_limit`, documented as not
 * counting against any rate limit. Null on any failure or unexpected shape —
 * never throws into the failure path it is meant to explain.
 */
function ghRateLimitResetAt(transport?: GhTransport): (bucket: GhBucket) => Promise<string | null> {
  return async (bucket: GhBucket): Promise<string | null> => {
    try {
      const t = transport ?? processGhTransport;
      const { stdout } = await t(["api", "rate_limit"], { maxBuffer: 1024 * 1024 });
      // oxlint-disable-next-line no-unsafe-type-assertion -- same trust boundary as `ghJson`: gh's own JSON output
      const parsed = JSON.parse(stdout) as { resources?: Record<string, RateLimitResource> };
      const reset = parsed.resources?.[bucket]?.reset;
      return typeof reset === "number" ? isoFromUnix(reset) : null;
    } catch {
      return null;
    }
  };
}

/**
 * A budget meter. Injectable clock and lookup so tests never spawn gh and can
 * step past a `resetAt` without waiting.
 */
export function createGhBudget({
  transport,
  now = Date.now,
  lookupResetAt = ghRateLimitResetAt(transport),
}: GhBudgetDeps = {}): GhBudget {
  const buckets: Record<GhBucket, BucketState> = {
    graphql: { remaining: null, resetAt: null, exhaustedUntil: null },
  };

  /** Drops an exhaustion whose `resetAt` the clock has passed. */
  const expire = (state: BucketState): void => {
    if (state.exhaustedUntil !== null && now() >= state.exhaustedUntil) {
      state.exhaustedUntil = null;
      // The window moved on; the old count belongs to the closed window.
      state.remaining = null;
    }
  };

  const exhaust = (bucket: GhBucket, resetAt: string): void => {
    const state = buckets[bucket];
    const at = Date.parse(resetAt);
    state.exhaustedUntil = Number.isNaN(at) ? now() + SECONDARY_BACKOFF_MS : at;
    state.resetAt = new Date(state.exhaustedUntil).toISOString();
    state.remaining = 0;
  };

  return {
    record: (bucket, report) => {
      const state = buckets[bucket];
      state.remaining = report.remaining;
      state.resetAt = report.resetAt;
      if (report.remaining > RESERVE[bucket]) state.exhaustedUntil = null;
    },

    reserveFor: (bucket, points = 1) => {
      const state = buckets[bucket];
      expire(state);
      if (state.exhaustedUntil !== null) {
        return {
          ok: false,
          reason: "rate-limited",
          ...(state.resetAt === null ? {} : { resetAt: state.resetAt }),
        };
      }
      if (state.remaining !== null && state.remaining - points < RESERVE[bucket]) {
        return {
          ok: false,
          reason: "budget",
          ...(state.resetAt === null ? {} : { resetAt: state.resetAt }),
        };
      }
      if (state.remaining !== null) state.remaining -= points;
      return { ok: true };
    },

    markExhausted: exhaust,

    noteFailure: async (bucket, stderr, inBandResetAt) => {
      const verdict = classifyRateLimit(stderr);
      if (!verdict) return null;
      // A secondary limit is not the primary window: no endpoint reports when
      // it lifts, so a lookup would only mislead (it answers with the primary
      // bucket's far-off reset).
      const resetAt = verdict.secondary ? null : (inBandResetAt ?? (await lookupResetAt(bucket)));
      exhaust(bucket, resetAt ?? new Date(now() + SECONDARY_BACKOFF_MS).toISOString());
      return verdict;
    },

    snapshot: (bucket) => {
      const state = buckets[bucket];
      expire(state);
      return {
        remaining: state.remaining,
        resetAt: state.resetAt,
        exhaustedUntil:
          state.exhaustedUntil === null ? null : new Date(state.exhaustedUntil).toISOString(),
      };
    },
  };
}

/**
 * The process-wide meter. Every `gh` call site that can spend metered budget
 * reports here (src/github.ts) and every gated surface asks here
 * (src/search.ts) — one shared view of one shared budget, like
 * `src/connectivity.ts`'s online verdict.
 */
export const ghBudget: GhBudget = {
  record: (bucket, report) => defaultContext.github.budget.record(bucket, report),
  reserveFor: (bucket, points) => defaultContext.github.budget.reserveFor(bucket, points),
  markExhausted: (bucket, resetAt) => defaultContext.github.budget.markExhausted(bucket, resetAt),
  noteFailure: (bucket, stderr, inBandResetAt) =>
    defaultContext.github.budget.noteFailure(bucket, stderr, inBandResetAt),
  snapshot: (bucket) => defaultContext.github.budget.snapshot(bucket),
};
