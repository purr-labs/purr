// Pure mapping from GitHub's raw check-rollup/reviewer wire shapes
// (src/github.ts) to the normalized payloads the web client renders (the
// header's CI-checks chip and reviewer strip). Kept separate from github.ts
// so the mapping — the part with actual decisions to test (what counts as
// "failure", who counts as "stale") — is unit-testable without a fake `gh`.

import type {
  CheckStatusPayload,
  ChecksOverallState,
  ChecksRollupPayload,
  ReviewerState,
  ReviewerStatusPayload,
} from "@purr/api-types";

import type { GhLatestReview, GhReviewRequest, StatusCheckRollupItem } from "./github.ts";

/** Conclusions that make the whole rollup read as failing. Anything else
 * settled (SUCCESS, NEUTRAL, SKIPPED, STALE) is not a failure on its own —
 * GitHub's own PR checks tab treats them the same way. */
const FAILURE_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

/** Legacy commit-status `state` values that mean "not settled yet". */
const PENDING_STATUS_STATES = new Set(["PENDING", "EXPECTED"]);

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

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
    return {
      name: item.context ?? "status",
      status: completed ? "COMPLETED" : "IN_PROGRESS",
      conclusion: completed ? (state === "SUCCESS" ? "SUCCESS" : "FAILURE") : null,
      url: asString(item.targetUrl) ?? null,
      startedAt: asString(item.createdAt) ?? null,
      completedAt: completed ? (asString(item.createdAt) ?? null) : null,
    };
  }
  const status = (asString(item.status) ?? "").toUpperCase();
  return {
    name: item.name ?? "check",
    status: status === "COMPLETED" || status === "IN_PROGRESS" ? status : "QUEUED",
    conclusion: item.conclusion ? asString(item.conclusion)!.toUpperCase() : null,
    url: asString(item.detailsUrl) ?? null,
    startedAt: asString(item.startedAt) ?? null,
    completedAt: asString(item.completedAt) ?? null,
  };
};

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
  const hasFailure = checks.some(
    (check) => check.conclusion !== null && FAILURE_CONCLUSIONS.has(check.conclusion),
  );
  const hasRunning = checks.some((check) => check.status !== "COMPLETED");
  const overall: ChecksOverallState = hasFailure ? "failure" : hasRunning ? "running" : "success";
  return { overall, checks };
};

const REVIEWER_STATES: readonly ReviewerState[] = [
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
  "PENDING",
];

const normalizeReviewState = (state: string): ReviewerState =>
  REVIEWER_STATES.find((candidate) => candidate === state) ?? "PENDING";

/**
 * Merges `reviewRequests` (asked, no review submitted since) and
 * `latestReviews` (each reviewer's most recent review) into one status per
 * login, in the order GitHub itself returns each list (requests after
 * reviews, matching how a re-ask reads as the more current signal):
 *
 * - A login currently in `reviewRequests` is `REQUESTED`, even if they
 *   reviewed before — a fresh ask supersedes an old review; the point of
 *   asking again is that the old one shouldn't be read as still current.
 * - Otherwise, their latest review's state applies, `stale: true` when it
 *   was submitted at a commit that is no longer the PR's head.
 * - Team requests (no `login`) are skipped — the strip is per-user.
 */
export const computeReviewers = (
  reviewRequests: GhReviewRequest[],
  latestReviews: GhLatestReview[],
  headOid: string,
): ReviewerStatusPayload[] => {
  const requested = new Set(
    reviewRequests.flatMap((request) => (request.login ? [request.login] : [])),
  );
  const byLogin = new Map<string, ReviewerStatusPayload>();
  for (const review of latestReviews) {
    const login = review.author?.login;
    if (!login || byLogin.has(login) || requested.has(login)) continue;
    const reviewedCommitOid = review.commit?.oid || null;
    byLogin.set(login, {
      login,
      state: normalizeReviewState(review.state),
      reviewedCommitOid,
      stale: reviewedCommitOid !== null && reviewedCommitOid !== headOid,
    });
  }
  for (const login of requested) {
    byLogin.set(login, { login, state: "REQUESTED", reviewedCommitOid: null, stale: false });
  }
  return [...byLogin.values()];
};
