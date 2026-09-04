// Background polling of open PRs for upstream changes (new commits, pushed
// comments, anything that moves `updatedAt`) — the data behind the
// refresh-indicator badge on the Header's Refresh button.
//
// Polling is scoped to PRs that have actually been touched recently: every
// PR-scoped request calls `track`, which both (re)seeds the baseline a PR's
// session was built from and marks the PR "hot". A tick that finds a PR has
// gone untouched for longer than `idleMs` skips the `gh` call entirely — a
// long-lived server never spends `gh` calls on abandoned tabs, however many
// PRs it has ever opened.

import { refKey, type PrRef } from "./sessions.ts";
import type {
  AssigneePayload,
  ChecksRollupPayload,
  PrChecksPayload,
  PrGithubState,
  PrStatusPayload,
  ReviewerStatusPayload,
} from "@purr/api-types";

/**
 * The two fields a poll compares against the tracked baseline, plus the
 * CI-checks rollup and reviewer strip a tick can piggyback off the SAME
 * `gh` call (see `fetchStatus`'s doc below and `github.pullRequestStatusFor`)
 * — optional because a caller that only cares about drift (most callers)
 * needn't compute either.
 */
export interface PrStatus {
  headOid: string;
  updatedAt: string;
  checks?: ChecksRollupPayload;
  reviewers?: ReviewerStatusPayload[];
  /** OPEN/MERGED/CLOSED + draftness, riding the same `gh` call — what lets
   * the header's status chip notice a merge/close without a session refresh. */
  prState?: PrGithubState;
  isDraft?: boolean;
  /** Current assignees, riding the same `gh` call — see `PrChecksPayload.assignees`. */
  assignees?: AssigneePayload[];
}

const EMPTY_CHECKS: ChecksRollupPayload = { overall: "none", checks: [] };

export interface PollerDeps {
  /** `gh pr view --json headRefOid,updatedAt`, faked in tests. */
  fetchStatus: (ref: PrRef) => Promise<PrStatus>;
  /** How often a hot PR is re-polled. Defaults to `PURR_POLL_INTERVAL_MS`, or 60s. */
  intervalMs?: number;
  /** A PR untouched by a request for longer than this is skipped by a tick. */
  idleMs?: number;
  /** Called at most once per PR per failure streak — never crashes the poller. */
  log?: (message: string) => void;
}

export interface Poller {
  /**
   * An explicit (re)seed: when `baseline` actually differs (by headOid or
   * updatedAt) from what's currently tracked, resets `latest` to match it —
   * intended for the two genuinely-fresh moments only: a PR's very first
   * open, and `POST refresh`'s explicit re-track after a rebuild ("I've seen
   * the changes", see `statusBaseline`'s doc in `src/server.ts`). Calling
   * this with the SAME baseline repeatedly only bumps the PR's last-access
   * time and never disturbs whatever the poller has since detected — but a
   * DIFFERING baseline always resets, which is exactly right for those two
   * moments and exactly WRONG for the routine repeat-access case below,
   * where the difference is never a real rebuild but `acknowledgeOwnUpdate`
   * having since advanced `updatedAt` (and checks/reviewers) past what a
   * session's own, never-changing `pr` snapshot still says. Callers other
   * than the two fresh moments should use `touch` instead.
   */
  track: (ref: PrRef, baseline: PrStatus) => void;
  /**
   * Called once per PR-scoped request — the routine, repeat-access
   * counterpart to `track`: marks the PR hot and, ONLY for a ref never
   * tracked before, seeds it exactly like `track` would (there is nothing
   * yet to clobber). For an ALREADY-tracked ref this only bumps the
   * last-access time — it never resets `latest`/`baseline`, however much
   * `baseline` (recomputed fresh off the session's own fields on every call)
   * happens to differ from what's currently tracked; see `track`'s doc for
   * why that difference must never trigger a reset here.
   */
  touch: (ref: PrRef, baseline: PrStatus) => void;
  /**
   * Called after one of purr's own mutations that bumps the PR's
   * `updatedAt` without moving `headRefOid` (a published reply, resolve/
   * unresolve, a conversation comment, a submitted review). Advances BOTH
   * the baseline's and the latest-observed `updatedAt` to `updatedAt` — the
   * real value GitHub just assigned — so this self-caused bump is never
   * flagged as upstream drift. `headOid` on both sides is left untouched,
   * so any head-move drift already detected (real, unrelated upstream
   * activity) survives exactly as it was. A no-op for an untracked ref.
   */
  acknowledgeOwnUpdate: (
    ref: PrRef,
    updatedAt: string,
    extra?: {
      checks?: ChecksRollupPayload;
      reviewers?: ReviewerStatusPayload[];
      prState?: PrGithubState;
      isDraft?: boolean;
      assignees?: AssigneePayload[];
    },
  ) => void;
  /** The refresh-indicator payload: drift last observed vs. the tracked baseline. */
  status: (ref: PrRef) => PrStatusPayload;
  /**
   * The header's CI-checks rollup and reviewer strip, last observed by this
   * SAME poll loop (`fetchStatus`'s checks/reviewers, when the caller
   * computes them) — an empty rollup and an empty reviewer list for an
   * untracked ref, never a `gh` call of its own.
   */
  checks: (ref: PrRef) => PrChecksPayload;
  /**
   * GitHub's current head oid for `ref`, for the viewed-sync stale-head
   * guard. Served from the poller's last observation when it is fresh
   * (younger than the poll interval) — the common case, costing no `gh`
   * call — and otherwise fetched directly (also refreshing the tracked
   * observation, so back-to-back checks stay cheap). Rejects only when the
   * direct fetch does.
   */
  currentHeadOid: (ref: PrRef) => Promise<string>;
  /** Clears every interval. Call on server shutdown to avoid leaking timers. */
  stop: () => void;
}

/** Any PR untouched for 5 minutes is idle — cheap to check, avoids unbounded `gh` calls. */
const DEFAULT_IDLE_MS = 5 * 60 * 1000;

const defaultIntervalMs = (): number => {
  const raw = process.env.PURR_POLL_INTERVAL_MS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60_000;
};

interface TrackedPr {
  baseline: PrStatus;
  /** The freshest status the poller has observed; equals `baseline` until a poll sees drift. */
  latest: PrStatus;
  /** When `latest` was observed — at track time (off a just-built session) or a successful poll. */
  latestAt: number;
  lastAccess: number;
  timer: ReturnType<typeof setInterval>;
  /** True once a poll has failed since the last success — caps the log to once per streak. */
  errored: boolean;
}

export const createPoller = (deps: PollerDeps): Poller => {
  const intervalMs = deps.intervalMs ?? defaultIntervalMs();
  const idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
  const log = deps.log ?? ((message: string) => console.error(message));
  const tracked = new Map<string, TrackedPr>();
  /** In-flight direct fetches for `currentHeadOid`, single-flighted per PR key. */
  const headFetches = new Map<string, Promise<PrStatus>>();

  // A tracked PR's `setInterval` stays armed for as long as it's tracked,
  // even while idle — a tick just becomes a cheap no-op (the lastAccess
  // check below) rather than a `gh` call. Deliberate: PRs are never
  // explicitly closed server-side (see sessions.ts), so there is no clean
  // hook to clear the timer itself, only to skip its work. The cost is one
  // no-op wakeup per idle PR per interval, which is negligible next to the
  // `gh` calls it's saving.
  const pollOnce = async (ref: PrRef, key: string): Promise<void> => {
    const state = tracked.get(key);
    if (!state) return; // stopped/evicted between scheduling and firing
    if (Date.now() - state.lastAccess >= idleMs) return; // idle: no `gh` call
    try {
      state.latest = await deps.fetchStatus(ref);
      state.latestAt = Date.now();
      state.errored = false;
    } catch (error) {
      // `latest` is left as the last known-good value; `status()` reports that.
      if (!state.errored) {
        state.errored = true;
        const detail = error instanceof Error ? error.message : String(error);
        log(`purr: poll failed for ${key}: ${detail}`);
      }
    }
  };

  /** The unconditional (re)seed shared by `track`'s fresh-baseline case and `touch`'s first-ever-seen case. */
  const seed = (
    ref: PrRef,
    key: string,
    baseline: PrStatus,
    existing: TrackedPr | undefined,
  ): void => {
    const now = Date.now();
    if (existing) clearInterval(existing.timer);
    const timer = setInterval(() => {
      void pollOnce(ref, key);
    }, intervalMs);
    tracked.set(key, {
      baseline,
      latest: baseline,
      latestAt: now,
      lastAccess: now,
      timer,
      errored: false,
    });
  };

  return {
    track: (ref, baseline) => {
      const key = refKey(ref);
      const existing = tracked.get(key);
      const isFreshBaseline =
        !existing ||
        existing.baseline.headOid !== baseline.headOid ||
        existing.baseline.updatedAt !== baseline.updatedAt;
      if (!isFreshBaseline) {
        existing.lastAccess = Date.now();
        return;
      }
      seed(ref, key, baseline, existing);
    },

    touch: (ref, baseline) => {
      const key = refKey(ref);
      const existing = tracked.get(key);
      if (existing) {
        existing.lastAccess = Date.now();
        return;
      }
      seed(ref, key, baseline, undefined);
    },

    acknowledgeOwnUpdate: (ref, updatedAt, extra) => {
      const state = tracked.get(refKey(ref));
      if (!state) return;
      state.baseline = { ...state.baseline, updatedAt };
      state.latest = { ...state.latest, updatedAt, ...extra };
    },

    currentHeadOid: async (ref) => {
      const key = refKey(ref);
      const state = tracked.get(key);
      if (state && Date.now() - state.latestAt < intervalMs) return state.latest.headOid;
      // Single-flight per PR: concurrent checks (two batches dispatching
      // close together) share one `gh` call — cheaper, and their answers
      // can't interleave out of order.
      let inFlight = headFetches.get(key);
      if (!inFlight) {
        inFlight = deps.fetchStatus(ref).finally(() => headFetches.delete(key));
        headFetches.set(key, inFlight);
      }
      const fetched = await inFlight;
      if (state) {
        state.latest = fetched;
        state.latestAt = Date.now();
        state.errored = false;
      }
      return fetched.headOid;
    },

    status: (ref) => {
      const state = tracked.get(refKey(ref));
      if (!state) return { changed: false, headMoved: false, updatedAt: "" };
      const headMoved = state.latest.headOid !== state.baseline.headOid;
      const changed = headMoved || state.latest.updatedAt !== state.baseline.updatedAt;
      return { changed, headMoved, updatedAt: state.latest.updatedAt };
    },

    checks: (ref) => {
      const state = tracked.get(refKey(ref));
      return {
        checks: state?.latest.checks ?? EMPTY_CHECKS,
        reviewers: state?.latest.reviewers ?? [],
        // Absent (not defaulted) for an untracked ref — the client falls
        // back to its session's own `pr.state`/`pr.isDraft`/`pr.assignees` snapshot.
        ...(state?.latest.prState !== undefined && { prState: state.latest.prState }),
        ...(state?.latest.isDraft !== undefined && { isDraft: state.latest.isDraft }),
        ...(state?.latest.assignees !== undefined && { assignees: state.latest.assignees }),
      };
    },

    stop: () => {
      for (const state of tracked.values()) clearInterval(state.timer);
      tracked.clear();
    },
  };
};
