// `classifyMergeError` (src/providers/github/mergeErrors.ts) — one case per row of §4.3's table,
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
} from "../src/providers/github/mergeErrors.ts";
import { GitHubApiError, GitHubNetworkError, GitHubTimeoutError } from "../src/githubErrors.ts";
import type { MergeErrorCode } from "@purr/api-types";

const HOST = "github.com";

/** A failed merge mutation or REST call as GitHubApiError reports it. */
const apiFailure = (message: string, status = 422): GitHubApiError =>
  new GitHubApiError(message, {
    status,
    headers: new Headers(),
    body: { message },
    errors: [{ message }],
  });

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
  ["head sha didn't match the current head ref.", "head_moved"],
  ["merge conflict between base and head", "update_conflict"],
  ["PullRequest::RebaseConflictError", "update_conflict"],
  ["There are no new commits on the base branch.", "already_up_to_date"],
  ["Auto-merge is not supported for stacked pull requests.", "not_mergeable"],
];

for (const [message, code] of TABLE) {
  void test(`"${message.slice(0, 44)}…" classifies as ${code}`, () => {
    const classified = classifyMergeError(apiFailure(message), HOST);
    assert.equal(classified.code, code);
    // The code is ADDED; GitHub's own sentence survives to the user.
    assert.equal(classified.message, message);
  });
}

void test("an unrecognized message is `unknown` with GitHub's text verbatim", () => {
  const classified = classifyMergeError(
    apiFailure("Something GitHub started saying in 2027"),
    HOST,
  );
  assert.equal(classified.code, "unknown");
  assert.equal(classified.message, "Something GitHub started saying in 2027");
});

void test("a network-shaped failure is `offline`, whatever else the text says", () => {
  const classified = classifyMergeError(
    new GitHubNetworkError("network failure connecting to github"),
    HOST,
  );
  assert.equal(classified.code, "offline");
});

void test("a child failure with raw stderr formats as <cmd> exited <code> and suppresses paths", () => {
  const error = Object.assign(new Error("Command failed: helper"), {
    status: 1,
    cmd: "helper pulls/1/merge",
    stderr: "fatal: /secret/path/repo clone failed\nerror: something else",
  });
  const classified = classifyMergeError(error, HOST);
  assert.equal(classified.code, "unknown");
  assert.equal(classified.message, "helper exited 1");
  assert.ok(!JSON.stringify(classified).includes("/secret/path"));
});

void test("a bare Error with no stderr still classifies off its message", () => {
  assert.equal(
    classifyMergeError(new Error("Head branch was modified. Review and try the merge again."), HOST)
      .code,
    "head_moved",
  );
});

void test("a non-Error throw does not crash the classifier", () => {
  const classified = classifyMergeError("just a string", HOST);
  assert.equal(classified.code, "unknown");
  assert.equal(classified.message, "just a string");
});

void test("a Buffer stderr is read, not stringified as [object Object]", () => {
  const error = Object.assign(new Error("Command failed"), {
    stderr: Buffer.from("Head branch was modified. Review and try the merge again."),
  });
  assert.equal(classifyMergeError(error, HOST).code, "head_moved");
});

void test("matching is case-insensitive — GitHub capitalizes inconsistently", () => {
  assert.equal(
    classifyMergeError(apiFailure("HEAD BRANCH WAS MODIFIED."), HOST).code,
    "head_moved",
  );
});

void test("a refusal whose matching phrase sits past 300 chars still gets its code", () => {
  const error = apiFailure("a".repeat(350) + " Head branch was modified.");
  const classified = classifyMergeError(error, HOST);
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

void test("a single sign-on refusal names its org only when it links to the account's own host", () => {
  const refusal = (host: string): GitHubApiError =>
    new GitHubApiError("Resource protected by organization SAML enforcement", {
      status: 403,
      headers: new Headers({ "x-github-sso": `required; url=https://${host}/orgs/my-org/sso` }),
      body: { message: "Resource protected by organization SAML enforcement" },
    });
  const named = "Authorize purr for my-org's single sign-on.";
  for (const classify of [classifyMergeError, classifyGraphqlMergeError]) {
    assert.equal(classify(refusal(HOST), HOST).message, named);
    assert.equal(classify(refusal("ghe.example"), "ghe.example").message, named);
    assert.notEqual(classify(refusal(HOST), "ghe.example").message, named);
  }
});

void test("a GitHubTimeoutError reads its timeout message", () => {
  const error = new GitHubTimeoutError("GitHub request timed out after 30000ms");
  const classified = classifyMergeError(error, HOST);
  assert.equal(classified.code, "unknown");
  assert.equal(classified.message, "GitHub request timed out after 30000ms");
});

void test("classifyGraphqlMergeError reads errors[].type on GitHubApiError", () => {
  const error = new GitHubApiError("Viewer cannot dequeue", {
    status: 200,
    headers: new Headers(),
    body: { errors: [{ type: "FORBIDDEN", message: "Viewer cannot dequeue" }] },
    errors: [{ type: "FORBIDDEN", message: "Viewer cannot dequeue" }],
  });
  const classified = classifyGraphqlMergeError(error, HOST);
  assert.equal(classified.code, "forbidden");
  assert.equal(classified.message, "Viewer cannot dequeue");
});

void test("classifyGraphqlMergeError and classifyMergeError match message distinctions on parsed messages", () => {
  for (const [message, expectedCode] of TABLE) {
    const error = new GitHubApiError(message, {
      status: 200,
      headers: new Headers(),
      body: { errors: [{ message }] },
      errors: [{ message }],
    });
    const fromGraphql = classifyGraphqlMergeError(error, HOST);
    assert.equal(fromGraphql.code, expectedCode, `classifyGraphqlMergeError for "${message}"`);
    assert.equal(fromGraphql.message, message);

    const fromMerge = classifyMergeError(error, HOST);
    assert.equal(fromMerge.code, expectedCode, `classifyMergeError for "${message}"`);
    assert.equal(fromMerge.message, message);
  }
});

void test("a draft refusal is named only as GitHub's whole sentence, never inside another refusal", () => {
  for (const message of [
    "Pull request is in draft.",
    "Pull request is in draft state",
    "pull request is in draft",
  ]) {
    assert.equal(
      classifyAsyncMergeResponse({ httpStatus: 405, status: null, errorMessage: message }).code,
      "not_mergeable",
      message,
    );
  }
  // A repository rule named after the sentence is the rule's refusal: forbidden.
  const rule = 'Access denied by repository rule "Pull request is in draft state".';
  assert.equal(
    classifyAsyncMergeResponse({ httpStatus: 403, status: null, errorMessage: rule }).code,
    "forbidden",
  );
  // Nor is it a draft refusal from the other envelopes.
  assert.notEqual(classifyMergeError(apiFailure(rule, 403), HOST).code, "not_mergeable");
  assert.notEqual(classifyGraphqlMergeError(apiFailure(rule, 403), HOST).code, "not_mergeable");
});
