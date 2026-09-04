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
import type { PrStatusPayload } from "@purr/api-types";

/** The two fields a poll compares against the tracked baseline. */
export interface PrStatus {
  headOid: string;
  updatedAt: string;
}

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
   * Called once per PR-scoped request. Marks the PR hot (worth polling) and,
   * when `baseline` differs from what is currently tracked — a fresh session
   * open, or a post-refresh rebuild — resets the detected-changed state to
   * match it. Calling this with the SAME baseline repeatedly (the common
   * case: every request on an unchanged, un-refreshed PR) only bumps the
   * PR's last-access time and never disturbs whatever the poller has since
   * detected.
   */
  track: (ref: PrRef, baseline: PrStatus) => void;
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
  acknowledgeOwnUpdate: (ref: PrRef, updatedAt: string) => void;
  /** The refresh-indicator payload: drift last observed vs. the tracked baseline. */
  status: (ref: PrRef) => PrStatusPayload;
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

  return {
    track: (ref, baseline) => {
      const key = refKey(ref);
      const now = Date.now();
      const existing = tracked.get(key);
      const isFreshBaseline =
        !existing ||
        existing.baseline.headOid !== baseline.headOid ||
        existing.baseline.updatedAt !== baseline.updatedAt;
      if (!isFreshBaseline) {
        existing.lastAccess = now;
        return;
      }
      if (existing) clearInterval(existing.timer);
      const timer = setInterval(() => {
        void pollOnce(ref, key);
      }, intervalMs);
      tracked.set(key, { baseline, latest: baseline, lastAccess: now, timer, errored: false });
    },

    acknowledgeOwnUpdate: (ref, updatedAt) => {
      const state = tracked.get(refKey(ref));
      if (!state) return;
      state.baseline = { ...state.baseline, updatedAt };
      state.latest = { ...state.latest, updatedAt };
    },

    status: (ref) => {
      const state = tracked.get(refKey(ref));
      if (!state) return { changed: false, headMoved: false, updatedAt: "" };
      const headMoved = state.latest.headOid !== state.baseline.headOid;
      const changed = headMoved || state.latest.updatedAt !== state.baseline.updatedAt;
      return { changed, headMoved, updatedAt: state.latest.updatedAt };
    },

    stop: () => {
      for (const state of tracked.values()) clearInterval(state.timer);
      tracked.clear();
    },
  };
};
