// Client-side classification for the header's CI-checks chip/popover. The
// server already computes the rollup's overall state (`computeChecksRollup`
// in `src/checks.ts`); this only re-derives the failing/running COUNTS for
// the chip's label text and the popover's per-check dot color — small enough
// that duplicating the classification here (rather than sharing runtime code
// across the server/web boundary, which `@purr/api-types` deliberately
// never carries) is the same tradeoff `lib/suffix.ts` already makes for
// churn's file-extension buckets.

import type { CheckStatusPayload, ChecksRollupPayload } from "@purr/api-types";

const FAILURE_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

export const isFailingCheck = (check: CheckStatusPayload): boolean =>
  check.conclusion !== null && FAILURE_CONCLUSIONS.has(check.conclusion);

export const isRunningCheck = (check: CheckStatusPayload): boolean => check.status !== "COMPLETED";

export interface ChecksCounts {
  failing: number;
  running: number;
  total: number;
}

export const checksCounts = (rollup: ChecksRollupPayload): ChecksCounts => ({
  failing: rollup.checks.filter(isFailingCheck).length,
  running: rollup.checks.filter(isRunningCheck).length,
  total: rollup.checks.length,
});

/** The popover's dot-color class for one check: running takes priority over
 * a conclusion (there isn't one yet), then failing, else success/neutral. */
export const checkDotClass = (check: CheckStatusPayload): string => {
  if (isRunningCheck(check)) return "checks-popover-dot-running";
  if (isFailingCheck(check)) return "checks-popover-dot-failing";
  return "checks-popover-dot-success";
};

/**
 * A check's elapsed run time for the popover list: "running…" while
 * incomplete, a compact `Ns`/`Nm Ns` once both timestamps are known, or ""
 * when there isn't enough information to say (a legacy commit status with
 * no distinct start time, or a malformed timestamp).
 */
export const checkDuration = (check: CheckStatusPayload): string => {
  if (!check.completedAt) return "running…";
  if (!check.startedAt) return "";
  const ms = new Date(check.completedAt).getTime() - new Date(check.startedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
};
