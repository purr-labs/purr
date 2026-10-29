// The merge-async wrappers (src/github.ts) against a recording fake `gh`: the
// request body each action sends, the HTTP status carried through from
// `gh api --include`, the 409 adoption fields, both error envelopes, and the
// timeout that bounds an observation GET.

import { test } from "node:test";
import assert from "node:assert/strict";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { http, httpError } from "./helpers/asyncMergeHttp.ts";
import type { PrTarget } from "../src/github.ts";
import { GitHubTimeoutError } from "../src/githubErrors.ts";

const SHA = "a".repeat(40);
const TARGET: PrTarget = { repo: "o/r", number: 1, pullRequestId: "PR_1" };

const setupGh = (t: import("node:test").TestContext) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondAlways(
    "node(id:",
    JSON.stringify({ data: { node: { number: 1, repository: { nameWithOwner: "o/r" } } } }),
  );
  return gh;
};

const bodyOf = (gh: FakeGitHub): Record<string, unknown> => {
  const req = gh.requests().find((r) => r.path.includes("merge-async"));
  assert.ok(req?.body, "a merge-async call with a body was recorded");
  // oxlint-disable-next-line no-unsafe-type-assertion -- the fake recorded what purr itself sent
  return req.body as Record<string, unknown>;
};

void test("direct merge sends method, text, sha and an explicit bypass_rules", async (t) => {
  const gh = setupGh(t);
  gh.respondWhen(
    "merge-async",
    http("202 Accepted", {
      status: "pending",
      details: { uuid: "u1", message: "Merge request enqueued." },
    }),
  );
  const res = await gh.github.mergeAsync(TARGET, {
    action: "direct_merge",
    method: "SQUASH",
    sha: SHA,
    bypass: false,
    commitTitle: "T",
    commitMessage: "B",
  });
  assert.deepEqual(bodyOf(gh), {
    merge_action: "direct_merge",
    merge_method: "squash",
    sha: SHA,
    bypass_rules: false,
    commit_title: "T",
    commit_message: "B",
  });
  const putReq = gh.requests().find((r) => r.path.includes("merge-async"));
  assert.ok(putReq, "HTTP request sent");
  assert.equal(putReq.method, "PUT");
  assert.equal(putReq.path, "/repos/o/r/pulls/1/merge-async");
  assert.deepEqual([res.httpStatus, res.status, res.uuid], [202, "pending", "u1"]);
});

void test("merge_queue sends no method or commit text", async (t) => {
  const gh = setupGh(t);
  gh.respondWhen(
    "merge-async",
    http("202 Accepted", { status: "pending", details: { uuid: "u2" } }),
  );
  await gh.github.mergeAsync(TARGET, { action: "merge_queue", sha: SHA });
  assert.deepEqual(bodyOf(gh), { merge_action: "merge_queue", sha: SHA, bypass_rules: false });
});

void test("an empty sha and a non-positive timeout are refused before gh runs", async (t) => {
  const gh = setupGh(t);
  await assert.rejects(gh.github.mergeAsync(TARGET, { action: "merge_queue", sha: "" }), /sha/);
  await assert.rejects(gh.github.mergeAsyncResult(TARGET, "u", { timeoutMs: 0 }), /timeoutMs/);
  assert.equal(gh.requests().length, 0);
});

void test("200 already merged keeps its status code and sha", async (t) => {
  const gh = setupGh(t);
  gh.respondWhen(
    "merge-async",
    http("200 OK", {
      status: "merged",
      details: { message: "Pull request is already merged.", sha: "c".repeat(40) },
    }),
  );
  const res = await gh.github.mergeAsync(TARGET, {
    action: "direct_merge",
    method: "MERGE",
    sha: SHA,
    bypass: false,
  });
  assert.deepEqual([res.httpStatus, res.status, res.sha], [200, "merged", "c".repeat(40)]);
});

void test("409 carries the existing operation's options", async (t) => {
  const gh = setupGh(t);
  gh.respondWhen(
    "merge-async",
    httpError("409 Conflict", {
      status: "pending",
      details: {
        uuid: "u9",
        merge_method: "merge",
        merge_action: "direct_merge",
        expected_head_sha: SHA,
        bypass_rules: true,
      },
    }),
  );
  const res = await gh.github.mergeAsync(TARGET, {
    action: "direct_merge",
    method: "SQUASH",
    sha: SHA,
    bypass: false,
  });
  assert.equal(res.httpStatus, 409);
  assert.equal(res.uuid, "u9");
  assert.deepEqual(res.adopted, {
    method: "MERGE",
    action: "direct_merge",
    bypass: true,
    expectedHeadSha: SHA,
  });
});

void test("400 failed, 422 message and REST errors[] envelopes all resolve", async (t) => {
  const gh = setupGh(t);
  gh.respondWhen(
    "merge-async",
    httpError("400 Bad Request", {
      status: "failed",
      details: { message: "Pull request is in draft." },
    }),
  );
  const a = await gh.github.mergeAsync(TARGET, {
    action: "direct_merge",
    method: "MERGE",
    sha: SHA,
    bypass: false,
  });
  assert.deepEqual(
    [a.httpStatus, a.status, a.message],
    [400, "failed", "Pull request is in draft."],
  );
  gh.respondWhen(
    "merge-async",
    httpError("422 Unprocessable Entity", {
      message: "Validation Failed",
      errors: [{ message: "Head branch was modified" }],
    }),
  );
  const b = await gh.github.mergeAsync(TARGET, {
    action: "direct_merge",
    method: "MERGE",
    sha: SHA,
    bypass: false,
  });
  assert.deepEqual(
    [b.httpStatus, b.status, b.errorMessage, b.errors],
    [422, null, "Validation Failed", ["Head branch was modified"]],
  );
});

void test("a GET that never answers times out as GitHubTimeoutError", async (t) => {
  const gh = setupGh(t);
  gh.respondWhenGated("merge-async/u1", http("200 OK", { status: "merged", details: {} }));
  await assert.rejects(
    gh.github.mergeAsyncResult(TARGET, "u1", { timeoutMs: 300 }),
    GitHubTimeoutError,
  );
  const req = gh.requests().find((r) => r.path.includes("merge-async/u1"));
  assert.ok(req, "a merge-async GET HTTP request was sent");
  assert.equal(req.signal?.aborted, true, "the in-flight request's signal fired");
});

void test("a network failure with no HTTP response rethrows the original error", async (t) => {
  const gh = setupGh(t);
  gh.respondWhen("merge-async", "!error:error connecting to api.github.com");
  await assert.rejects(
    gh.github.mergeAsync(TARGET, { action: "merge_queue", sha: SHA }),
    /connecting/,
  );
});

void test("a PUT that times out times out as GitHubTimeoutError", async (t) => {
  const gh = setupGh(t);
  // Gated forever: only the timeout can end the call.
  gh.respondWhenGated("merge-async", http("202 Accepted", { status: "pending", details: {} }));
  await assert.rejects(
    gh.github.mergeAsync(TARGET, { action: "merge_queue", sha: SHA }, { timeoutMs: 300 }),
    GitHubTimeoutError,
  );
  const req = gh.requests().find((r) => r.path.includes("merge-async"));
  assert.ok(req, "a merge-async PUT HTTP request was sent");
  assert.equal(req.signal?.aborted, true, "the in-flight request's signal fired");
});
