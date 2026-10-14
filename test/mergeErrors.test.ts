// `classifyMergeError` (src/mergeErrors.ts) — one case per row of §4.3's table,
// plus the two properties that matter more than the table itself: an unknown
// message still surfaces GitHub's text verbatim, and a network-shaped failure is
// `offline` whatever else it says.
//
// Pure: real `Error`s with real `stderr` shapes, no `gh` anywhere.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  classifyAsyncMergeResponse,
  classifyGraphqlMergeError,
  classifyMergeError,
} from "../src/mergeErrors.ts";
import { GhTimeoutError } from "../src/github.ts";
import type { MergeErrorCode } from "@purr/api-types";

/** A gh failure as `execFile` reports it: an Error with `stderr` attached. */
const ghFailure = (stderr: string): Error =>
  Object.assign(new Error("Command failed: gh api graphql --input -"), { stderr });

/**
 * §4.3's table, using GitHub's messages as observed/documented. The wording is
 * NOT an API contract — that is precisely why an unmatched message degrades to
 * `unknown` with the text intact rather than to a generic failure.
 */
const TABLE: [message: string, code: MergeErrorCode][] = [
  ["Head branch was modified. Review and try the merge again.", "head_moved"],
  ["Base branch was modified. Review and try the merge again.", "base_moved"],
  ["Pull Request is not mergeable", "not_mergeable"],
  ["At least 1 approving review is required by reviewers with write access.", "blocked"],
  ['Required status check "build" is expected.', "blocked"],
  ["Squash merges are not allowed on this repository", "method_not_allowed"],
  ["Merge commits are not allowed on this repository", "method_not_allowed"],
  ["Rebase merges are not allowed on this repository", "method_not_allowed"],
  ["The branch must not contain merge commits", "rebase_conflict"],
  ["Resource not accessible by integration", "forbidden"],
  ["Must have push access to repository", "forbidden"],
  [
    "This pull request is part of a stack and must be merged using the asynchronous merge REST API.",
    "stack_requires_async",
  ],
  ["Auto-merge is not supported for stacked pull requests.", "not_mergeable"],
];

for (const [message, code] of TABLE) {
  void test(`"${message.slice(0, 44)}…" classifies as ${code}`, () => {
    const classified = classifyMergeError(ghFailure(`GraphQL: ${message}`));
    assert.equal(classified.code, code);
    // The code is ADDED; GitHub's own sentence survives to the user.
    assert.equal(classified.message, message);
  });
}

void test("an unrecognized message is `unknown` with GitHub's text verbatim", () => {
  const classified = classifyMergeError(
    ghFailure("GraphQL: Something GitHub started saying in 2027"),
  );
  assert.equal(classified.code, "unknown");
  assert.equal(classified.message, "Something GitHub started saying in 2027");
});

void test("a network-shaped failure is `offline`, whatever else the text says", () => {
  // A dead network while a merge is in flight must not be reported as a verdict
  // about the PR's mergeability — `connectivity.classifyGhError` is the one place
  // purr decides what offline means, and it wins here.
  const classified = classifyMergeError(
    ghFailure("dial tcp: lookup api.github.com: no such host\nPull Request is not mergeable"),
  );
  assert.equal(classified.code, "offline");
});

void test("gh/GraphQL framing is stripped, GitHub's own words are not", () => {
  const classified = classifyMergeError(ghFailure("gh: GraphQL: Pull Request is not mergeable"));
  assert.equal(
    classified.message,
    "GraphQL: Pull Request is not mergeable".replace("GraphQL: ", ""),
  );
});

void test("a bare Error with no stderr still classifies off its message", () => {
  assert.equal(
    classifyMergeError(new Error("Head branch was modified. Review and try the merge again.")).code,
    "head_moved",
  );
});

void test("a non-Error throw does not crash the classifier", () => {
  const classified = classifyMergeError("just a string");
  assert.equal(classified.code, "unknown");
  assert.equal(classified.message, "just a string");
});

void test("a Buffer stderr is read, not stringified as [object Object]", () => {
  const error = Object.assign(new Error("Command failed"), {
    stderr: Buffer.from("GraphQL: Head branch was modified. Review and try the merge again."),
  });
  assert.equal(classifyMergeError(error).code, "head_moved");
});

void test("matching is case-insensitive — GitHub capitalizes inconsistently", () => {
  assert.equal(classifyMergeError(ghFailure("HEAD BRANCH WAS MODIFIED.")).code, "head_moved");
});

void test("a refusal whose matching phrase sits past 300 chars still gets its code", () => {
  const error = ghFailure("GraphQL: " + "a".repeat(350) + " Head branch was modified.");
  const classified = classifyMergeError(error);
  assert.equal(classified.code, "head_moved");
});

void test("classifyAsyncMergeResponse: known messages, errors[], status kept on unknown", () => {
  assert.equal(
    classifyAsyncMergeResponse({
      httpStatus: 400,
      status: "failed",
      message: "Pull request head branch was modified.",
    }).code,
    "head_moved",
  );
  assert.equal(
    classifyAsyncMergeResponse({
      httpStatus: 400,
      status: "failed",
      message: "Pull request is in draft.",
    }).code,
    "not_mergeable",
  );
  assert.equal(
    classifyAsyncMergeResponse({
      httpStatus: 422,
      status: null,
      errorMessage: "Validation Failed",
      errors: ["Head branch was modified"],
    }).code,
    "head_moved",
  );
  assert.equal(
    classifyAsyncMergeResponse({
      httpStatus: 403,
      status: null,
      errorMessage: "Resource not accessible",
    }).code,
    "forbidden",
  );
  assert.deepEqual(
    classifyAsyncMergeResponse({ httpStatus: 400, status: "failed", message: "Something new" }),
    {
      code: "unknown",
      message: "Something new (HTTP 400)",
      httpStatus: 400,
    },
  );
});

void test("classifyGraphqlMergeError reads errors[].type and message", () => {
  const error = Object.assign(new Error("gh: x"), {
    stdout: JSON.stringify({ errors: [{ type: "FORBIDDEN", message: "Viewer cannot dequeue" }] }),
  });
  assert.equal(classifyGraphqlMergeError(error).code, "forbidden");
});

void test("a gh child failure with raw stderr formats as <cmd> exited <code> and suppresses paths", () => {
  const error = Object.assign(new Error("Command failed: gh api"), {
    status: 1,
    cmd: "gh api pulls/1/merge-async",
    stderr: "fatal: /secret/path/repo clone failed\nerror: something else",
  });
  const classified = classifyMergeError(error);
  assert.equal(classified.code, "unknown");
  assert.equal(classified.message, "gh exited 1");
  assert.ok(!JSON.stringify(classified).includes("/secret/path"));
});

void test("a gh child failure with ENOENT reads gh not found", () => {
  const error = Object.assign(new Error("spawn gh ENOENT"), {
    code: "ENOENT",
    syscall: "spawn gh",
  });
  const classified = classifyMergeError(error);
  assert.equal(classified.code, "unknown");
  assert.equal(classified.message, "gh not found");
});

void test("a GhTimeoutError reads its timeout message", () => {
  const error = new GhTimeoutError("gh timed out after 30000ms");
  const classified = classifyMergeError(error);
  assert.equal(classified.code, "unknown");
  assert.equal(classified.message, "gh timed out after 30000ms");
});
