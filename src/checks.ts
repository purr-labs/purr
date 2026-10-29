// Pure mapping from GitHub's raw check-rollup wire shapes (src/github.ts) to
// the normalized payload the web client renders (the header's CI-checks
// chip). Kept separate from github.ts so the mapping — the part with actual
// decisions to test (what counts as "failure") — is unit-testable without a
// fake `gh`. The reviewer-status derivation used to live here too; it moved
// to `src/reviewState.ts` (`computeReviewers`), which absorbs it alongside
// purr's own review-verdict derivation.

import type { CheckStatusPayload, ChecksOverallState, ChecksRollupPayload } from "@purr/api-types";

import type { StatusCheckRollupItem } from "./github.ts";

/** Conclusions that make the whole rollup read as failing. Anything else
 * settled (SUCCESS, NEUTRAL, SKIPPED, STALE) is not a failure on its own —
 * GitHub's own PR checks tab treats them the same way. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: check failure conclusions
const FAILURE_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

/** Legacy commit-status `state` values that mean "not settled yet". */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: pending status states
const PENDING_STATUS_STATES = new Set(["PENDING", "EXPECTED"]);

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/**
 * The ONLY function that builds a check key: an opaque identity string.
 * For a legacy StatusContext (isStatusContext = true), uses a distinct prefix
 * so it can never collide with or equal a CheckRun key.
 */
export const checkKeyOf = (
  workflowName: string | null | undefined,
  name: string,
  isStatusContext = false,
): string => {
  if (isStatusContext) {
    return `status:\u0000${name}`;
  }
  return `check:${workflowName ?? ""}\u0000${name}`;
};

/**
 * Only http: and https: URLs survive for check details_url and status target_url.
 * Non-http/https URLs (javascript:, data:, relative /api/ paths) are dropped to null.
 */
export const sanitizeCheckUrl = (url: string | null | undefined): string | null => {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
};

/**
 * One `statusCheckRollup` entry, normalized: a Checks-API `CheckRun` already
 * matches the target shape almost exactly (just uppercasing for safety); a
 * legacy `StatusContext` (pre-Checks-API commit status) maps `context`/
 * `state`/`targetUrl`/`createdAt` onto the same fields so the client never
 * branches on which API produced a given check.
 */
export const normalizeCheck = (item: StatusCheckRollupItem): CheckStatusPayload => {
  // oxlint-disable-next-line no-underscore-dangle -- GitHub's own GraphQL discriminant field name, not ours to rename
  if (item.__typename === "StatusContext") {
    const state = (asString(item.state) ?? "").toUpperCase();
    const completed = !PENDING_STATUS_STATES.has(state);
    const name = item.context ?? "status";
    return {
      name,
      checkKey: checkKeyOf(null, name, true),
      workflowName: null,
      status: completed ? "COMPLETED" : "IN_PROGRESS",
      conclusion: completed ? (state === "SUCCESS" ? "SUCCESS" : "FAILURE") : null,
      url: sanitizeCheckUrl(asString(item.targetUrl)),
      startedAt: asString(item.createdAt) ?? null,
      completedAt: completed ? (asString(item.createdAt) ?? null) : null,
    };
  }
  const status = (asString(item.status) ?? "").toUpperCase();
  const name = item.name ?? "check";
  const workflowName = asString(item.workflowName) ?? null;
  return {
    name,
    checkKey: checkKeyOf(workflowName, name),
    workflowName,
    status: status === "COMPLETED" || status === "IN_PROGRESS" ? status : "QUEUED",
    conclusion: item.conclusion ? asString(item.conclusion)!.toUpperCase() : null,
    url: sanitizeCheckUrl(asString(item.detailsUrl)),
    startedAt: asString(item.startedAt) ?? null,
    completedAt: asString(item.completedAt) ?? null,
  };
};

/**
 * The two per-check predicates `computeChecksRollup` folds into its overall
 * state, exported so anything else server-side that needs COUNTS rather than an
 * overall verdict (the merge box's "N failing, M pending checks" sub-line —
 * `deriveMergeBox` in `src/mergeBox.ts`) shares this one definition of "failing"
 * instead of restating `FAILURE_CONCLUSIONS`.
 */
export const isFailingCheck = (check: CheckStatusPayload): boolean =>
  check.conclusion !== null && FAILURE_CONCLUSIONS.has(check.conclusion);

/** Not settled yet — a queued or in-progress check, whatever its (absent) conclusion. */
export const isPendingCheck = (check: CheckStatusPayload): boolean => check.status !== "COMPLETED";

/**
 * The header chip's overall state off a PR's full `statusCheckRollup`:
 * `none` with zero checks, `failure` if any check's conclusion is in
 * `FAILURE_CONCLUSIONS`, `running` if any check hasn't completed yet
 * (checked AFTER failure — a build that already failed reads as failed even
 * while a slower, unrelated check is still running), else `success`.
 */
export const computeChecksRollup = (items: StatusCheckRollupItem[]): ChecksRollupPayload => {
  const checks = items.map(normalizeCheck);
  if (checks.length === 0) return { overall: "none", checks };
  const hasFailure = checks.some(isFailingCheck);
  const hasRunning = checks.some(isPendingCheck);
  const overall: ChecksOverallState = hasFailure ? "failure" : hasRunning ? "running" : "success";
  return { overall, checks };
};
