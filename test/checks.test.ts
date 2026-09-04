// Pure mapping tests for src/checks.ts: normalizing GitHub's raw check-run /
// legacy commit-status wire shapes into the payload the client renders, the
// overall-state rollup, and the reviewRequests+latestReviews merge (incl.
// stale-commit detection). No `gh` involved — these are plain data
// transforms, tested directly.

import { test } from "node:test";
import assert from "node:assert/strict";

import { computeChecksRollup, computeReviewers, normalizeCheck } from "../src/checks.ts";
import type { GhLatestReview, GhReviewRequest, StatusCheckRollupItem } from "../src/github.ts";

const checkRun = (overrides: Partial<StatusCheckRollupItem> = {}): StatusCheckRollupItem => ({
  __typename: "CheckRun",
  name: "build",
  status: "COMPLETED",
  conclusion: "SUCCESS",
  detailsUrl: "https://github.com/octo/widgets/actions/runs/1",
  startedAt: "2026-08-31T00:00:00Z",
  completedAt: "2026-08-31T00:01:00Z",
  ...overrides,
});

void test("normalizeCheck maps a completed, successful CheckRun as-is", () => {
  assert.deepEqual(normalizeCheck(checkRun()), {
    name: "build",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    url: "https://github.com/octo/widgets/actions/runs/1",
    startedAt: "2026-08-31T00:00:00Z",
    completedAt: "2026-08-31T00:01:00Z",
  });
});

void test("normalizeCheck reads a still-running CheckRun with no conclusion yet", () => {
  const check = normalizeCheck(
    checkRun({ status: "IN_PROGRESS", conclusion: undefined, completedAt: undefined }),
  );
  assert.equal(check.status, "IN_PROGRESS");
  assert.equal(check.conclusion, null);
  assert.equal(check.completedAt, null);
});

void test("normalizeCheck falls back to QUEUED for an unrecognized status", () => {
  assert.equal(normalizeCheck(checkRun({ status: "QUEUED" })).status, "QUEUED");
  assert.equal(normalizeCheck(checkRun({ status: undefined })).status, "QUEUED");
});

void test("normalizeCheck uppercases a lowercase conclusion", () => {
  assert.equal(normalizeCheck(checkRun({ conclusion: "failure" })).conclusion, "FAILURE");
});

const statusContext = (overrides: Partial<StatusCheckRollupItem> = {}): StatusCheckRollupItem => ({
  __typename: "StatusContext",
  context: "ci/legacy",
  state: "SUCCESS",
  targetUrl: "https://ci.example/build/1",
  createdAt: "2026-08-31T00:00:00Z",
  ...overrides,
});

void test("normalizeCheck maps a settled legacy StatusContext to COMPLETED", () => {
  assert.deepEqual(normalizeCheck(statusContext()), {
    name: "ci/legacy",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    url: "https://ci.example/build/1",
    startedAt: "2026-08-31T00:00:00Z",
    completedAt: "2026-08-31T00:00:00Z",
  });
});

void test("normalizeCheck maps a failing legacy StatusContext", () => {
  assert.equal(normalizeCheck(statusContext({ state: "ERROR" })).conclusion, "FAILURE");
  assert.equal(normalizeCheck(statusContext({ state: "FAILURE" })).conclusion, "FAILURE");
});

void test("normalizeCheck maps a pending/expected legacy StatusContext to IN_PROGRESS with no conclusion", () => {
  for (const state of ["PENDING", "EXPECTED"]) {
    const check = normalizeCheck(statusContext({ state }));
    assert.equal(check.status, "IN_PROGRESS");
    assert.equal(check.conclusion, null);
    assert.equal(check.completedAt, null);
  }
});

void test("computeChecksRollup reports 'none' for an empty rollup", () => {
  assert.deepEqual(computeChecksRollup([]), { overall: "none", checks: [] });
});

void test("computeChecksRollup reports 'success' when every check has settled cleanly", () => {
  const rollup = computeChecksRollup([checkRun(), checkRun({ name: "lint" })]);
  assert.equal(rollup.overall, "success");
  assert.equal(rollup.checks.length, 2);
});

void test("computeChecksRollup treats SKIPPED/NEUTRAL conclusions as not-failing", () => {
  assert.equal(
    computeChecksRollup([checkRun({ conclusion: "SKIPPED" }), checkRun({ conclusion: "NEUTRAL" })])
      .overall,
    "success",
  );
});

void test("computeChecksRollup reports 'failure' when any check's conclusion is a failure kind", () => {
  for (const conclusion of [
    "FAILURE",
    "TIMED_OUT",
    "CANCELLED",
    "ACTION_REQUIRED",
    "STARTUP_FAILURE",
  ]) {
    assert.equal(
      computeChecksRollup([checkRun(), checkRun({ name: "flaky", conclusion })]).overall,
      "failure",
      conclusion,
    );
  }
});

void test("computeChecksRollup reports 'running' when nothing has failed but something is still going", () => {
  assert.equal(
    computeChecksRollup([
      checkRun(),
      checkRun({ name: "slow", status: "IN_PROGRESS", conclusion: undefined }),
    ]).overall,
    "running",
  );
});

void test("computeChecksRollup prefers 'failure' over 'running' when both apply", () => {
  assert.equal(
    computeChecksRollup([
      checkRun({ conclusion: "FAILURE" }),
      checkRun({ name: "slow", status: "IN_PROGRESS", conclusion: undefined }),
    ]).overall,
    "failure",
  );
});

const request = (login: string): GhReviewRequest => ({ __typename: "User", login });

const review = (overrides: Partial<GhLatestReview> = {}): GhLatestReview => ({
  id: "PRR_1",
  author: { login: "alice" },
  state: "APPROVED",
  submittedAt: "2026-08-31T00:00:00Z",
  commit: { oid: "head1" },
  ...overrides,
});

void test("computeReviewers marks a bare request (no review yet) as REQUESTED", () => {
  assert.deepEqual(computeReviewers([request("bob")], [], "head1"), [
    { login: "bob", state: "REQUESTED", reviewedCommitOid: null, stale: false },
  ]);
});

void test("computeReviewers reports an approval at the current head as not stale", () => {
  assert.deepEqual(computeReviewers([], [review()], "head1"), [
    { login: "alice", state: "APPROVED", reviewedCommitOid: "head1", stale: false },
  ]);
});

void test("computeReviewers marks a review submitted at an older commit as stale", () => {
  assert.deepEqual(computeReviewers([], [review({ commit: { oid: "head0" } })], "head1"), [
    { login: "alice", state: "APPROVED", reviewedCommitOid: "head0", stale: true },
  ]);
});

void test("computeReviewers reads CHANGES_REQUESTED/COMMENTED/DISMISSED states through", () => {
  for (const state of ["CHANGES_REQUESTED", "COMMENTED", "DISMISSED"]) {
    assert.equal(computeReviewers([], [review({ state })], "head1")[0]!.state, state);
  }
});

void test("computeReviewers falls back to PENDING for an unrecognized review state", () => {
  assert.equal(
    computeReviewers([], [review({ state: "SOMETHING_NEW" })], "head1")[0]!.state,
    "PENDING",
  );
});

void test("computeReviewers: a fresh request supersedes an old review — REQUESTED, not stale-approved", () => {
  const reviewers = computeReviewers(
    [request("alice")],
    [review({ commit: { oid: "head0" } })],
    "head1",
  );
  assert.deepEqual(reviewers, [
    { login: "alice", state: "REQUESTED", reviewedCommitOid: null, stale: false },
  ]);
});

void test("computeReviewers skips team requests (no login) — the strip is per-user", () => {
  const teamRequest: GhReviewRequest = { __typename: "Team", name: "core", slug: "core" };
  assert.deepEqual(computeReviewers([teamRequest], [], "head1"), []);
});

void test("computeReviewers skips a review with no author", () => {
  assert.deepEqual(computeReviewers([], [review({ author: null })], "head1"), []);
});

void test("computeReviewers only keeps the first (latest) review per login", () => {
  const reviewers = computeReviewers(
    [],
    [review({ state: "COMMENTED" }), review({ state: "APPROVED" })],
    "head1",
  );
  assert.equal(reviewers.length, 1);
  assert.equal(reviewers[0]!.state, "COMMENTED");
});

void test("computeReviewers merges requests and reviews from different logins together", () => {
  const reviewers = computeReviewers(
    [request("bob")],
    [review({ author: { login: "alice" } })],
    "head1",
  );
  assert.deepEqual(
    reviewers.toSorted((a, b) => a.login.localeCompare(b.login)),
    [
      { login: "alice", state: "APPROVED", reviewedCommitOid: "head1", stale: false },
      { login: "bob", state: "REQUESTED", reviewedCommitOid: null, stale: false },
    ],
  );
});
