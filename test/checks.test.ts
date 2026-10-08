// Pure mapping tests for src/checks.ts: normalizing GitHub's raw check-run /
// legacy commit-status wire shapes into the payload the client renders, and
// the overall-state rollup. No `gh` involved — these are plain data
// transforms, tested directly. The reviewer-status merge used to be tested
// here too; it moved to test/reviewState.test.ts along with the function.

import { test } from "node:test";
import assert from "node:assert/strict";

import { checkKeyOf, computeChecksRollup, normalizeCheck } from "../src/checks.ts";
import type { StatusCheckRollupItem } from "../src/github.ts";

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
    checkKey: checkKeyOf(null, "build"),
    workflowName: null,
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
    checkKey: checkKeyOf(null, "ci/legacy", true),
    workflowName: null,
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

void test("checkKeyOf generates distinct keys for same-name jobs in different workflows", () => {
  const ciTest = checkKeyOf("ci", "test");
  const nightlyTest = checkKeyOf("nightly", "test");
  assert.notEqual(ciTest, nightlyTest);
  assert.equal(ciTest, checkKeyOf("ci", "test"));
});

void test("checkKeyOf distinguishes CheckRun from legacy StatusContext with same name", () => {
  const runKey = checkKeyOf(null, "build");
  const statusKey = checkKeyOf(null, "build", true);
  assert.notEqual(runKey, statusKey);
  assert.ok(statusKey.startsWith("status:"));
  assert.ok(runKey.startsWith("check:"));
});

void test("normalizeCheck drops javascript:, data:, and relative URLs while keeping http: and https:", () => {
  assert.equal(normalizeCheck(checkRun({ detailsUrl: "javascript:alert(1)" })).url, null);
  assert.equal(normalizeCheck(checkRun({ detailsUrl: "/api/x" })).url, null);
  assert.equal(normalizeCheck(checkRun({ detailsUrl: "data:text/html,evil" })).url, null);
  assert.equal(
    normalizeCheck(checkRun({ detailsUrl: "http://ci.internal/run/1" })).url,
    "http://ci.internal/run/1",
  );
  assert.equal(
    normalizeCheck(checkRun({ detailsUrl: "https://github.com/octo/widgets/actions/runs/1" })).url,
    "https://github.com/octo/widgets/actions/runs/1",
  );

  assert.equal(normalizeCheck(statusContext({ targetUrl: "javascript:alert(1)" })).url, null);
  assert.equal(normalizeCheck(statusContext({ targetUrl: "/api/x" })).url, null);
  assert.equal(normalizeCheck(statusContext({ targetUrl: "data:text/html,evil" })).url, null);
  assert.equal(
    normalizeCheck(statusContext({ targetUrl: "http://ci.internal/run/1" })).url,
    "http://ci.internal/run/1",
  );
  assert.equal(
    normalizeCheck(statusContext({ targetUrl: "https://ci.example/build/1" })).url,
    "https://ci.example/build/1",
  );
});
