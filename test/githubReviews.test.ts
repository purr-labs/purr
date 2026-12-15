// The native-review GraphQL and REST surface, tested against an HTTP-recording fake:
// every helper's exact query/mutation/REST path and variables are asserted.

import { test } from "node:test";
import assert from "node:assert/strict";

import { PendingReviewElsewhereError, type PrTarget } from "../src/github.ts";
import { LineOutsideDiffError } from "../src/providers/operations.ts";
import { computeChecksRollup, normalizeCheck } from "../src/checks.ts";
import { commitCheckOf } from "../src/providers/github/status.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

void test("getPendingReview queries the viewer's PENDING review by repo and number", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_7", reviews: { nodes: [{ id: "PRR_1", body: "wip" }] } },
        },
      },
    }),
  );
  const pending = await gh.github.getPendingReview("octo/widgets", 7, "PR_7");
  assert.deepEqual(pending, { id: "PRR_1", body: "wip" });
  const reqs = gh.requests();
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0]?.endpoint, "graphql");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = reqs[0]?.body as { query: string; variables: Record<string, unknown> };
  assert.match(body.query, /reviews\(states:\[PENDING\],first:1\)\{nodes\{id body\}\}\s+id/);
  assert.deepEqual(body.variables, { owner: "octo", name: "widgets", number: 7 });
});

void test("getPendingReview is null when no pending review exists", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }));
  assert.equal(await gh.github.getPendingReview("octo/widgets", 7, "PR_7"), null);
});

void test("getPendingReview never answers a pending review of another pull request at the address", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_replacement", reviews: { nodes: [{ id: "PRR_9", body: "" }] } },
        },
      },
    }),
  );
  await assert.rejects(
    gh.github.getPendingReview("octo/widgets", 7, "PR_original"),
    PendingReviewElsewhereError,
  );
});

void test("createPendingReview adds an event-less review on the PR node", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_new", body: "" } } },
    }),
  );
  const created = await gh.github.createPendingReview("PR_node");
  assert.deepEqual(created, { id: "PRR_new", body: "" });
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  assert.ok(req);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: Record<string, unknown> };
  assert.match(body.query, /addPullRequestReview\(/);
  assert.ok(!body.query.includes("event"), "a pending review is created with NO event");
  assert.deepEqual(body.variables, { pullRequestId: "PR_node" }, "no body variable when absent");
});

void test("createPendingReview carries a non-empty body at creation (GitHub can't add one later)", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_new", body: "overall" } } },
    }),
  );
  await gh.github.createPendingReview("PR_node", "overall");
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { variables: Record<string, unknown> };
  assert.deepEqual(body.variables, { pullRequestId: "PR_node", body: "overall" });
});

void test("deletePendingReview discards by review node id", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond("{}");
  await gh.github.deletePendingReview("PRR_1");
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    body.query,
    /deletePullRequestReview\(\s*input:\s*\{\s*pullRequestReviewId:\s*\$reviewId\s*\}\s*\)/,
  );
  assert.deepEqual(body.variables, { reviewId: "PRR_1" });
});

void test("submitPendingReview submits with event and body", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        submitPullRequestReview: {
          pullRequestReview: { state: "APPROVED", url: "https://x/pr/1#r1" },
        },
      },
    }),
  );
  const result = await gh.github.submitPendingReview("PRR_1", "APPROVE", "ship it");
  assert.deepEqual(result, { state: "APPROVED", url: "https://x/pr/1#r1" });
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    body.query,
    /submitPullRequestReview\(\s*input:\s*\{\s*pullRequestReviewId:\s*\$reviewId,\s*event:\s*\$event,\s*body:\s*\$body\s*\}\s*\)/,
  );
  assert.deepEqual(body.variables, {
    reviewId: "PRR_1",
    event: "APPROVE",
    body: "ship it",
  });
});

void test("submitPendingReview omits an absent body variable entirely", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: { submitPullRequestReview: { pullRequestReview: { state: "COMMENTED", url: "u" } } },
    }),
  );
  await gh.github.submitPendingReview("PRR_1", "COMMENT");
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { variables: Record<string, unknown> };
  assert.deepEqual(body.variables, { reviewId: "PRR_1", event: "COMMENT" });
});

void test("updatePendingReviewBody edits the review body", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond("{}");
  await gh.github.updatePendingReviewBody("PRR_1", "overall thoughts");
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    body.query,
    /updatePullRequestReview\(\s*input:\s*\{\s*pullRequestReviewId:\s*\$reviewId,\s*body:\s*\$body\s*\}\s*\)/,
  );
  assert.deepEqual(body.variables, { reviewId: "PRR_1", body: "overall thoughts" });
});

void test("addReviewThread posts a single-line thread without start variables", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "PRRT_1" } } } }),
  );
  const id = await gh.github.addReviewThread("PRR_1", {
    path: "src/a.ts",
    subjectType: "LINE",
    line: 12,
    side: "RIGHT",
    body: "hmm",
  });
  assert.equal(id, "PRRT_1");
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    body.query,
    /addPullRequestReviewThread\(\s*input:\s*\{[\s,]*pullRequestReviewId:\s*\$reviewId[\s,]*path:\s*\$path[\s,]*line:\s*\$line[\s,]*side:\s*\$side[\s,]*startLine:\s*\$startLine[\s,]*startSide:\s*\$startSide[\s,]*body:\s*\$body[\s,]*subjectType:\s*\$subjectType[\s,]*\}\s*\)/,
  );
  assert.deepEqual(body.variables, {
    reviewId: "PRR_1",
    path: "src/a.ts",
    line: 12,
    side: "RIGHT",
    body: "hmm",
  });
});

void test("addReviewThread posts a multi-line thread with startLine and startSide", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "PRRT_2" } } } }),
  );
  await gh.github.addReviewThread("PRR_1", {
    path: "src/a.ts",
    subjectType: "LINE",
    line: 14,
    side: "RIGHT",
    startLine: 10,
    startSide: "RIGHT",
    body: "range comment",
  });
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { variables: Record<string, unknown> };
  assert.deepEqual(body.variables, {
    reviewId: "PRR_1",
    path: "src/a.ts",
    line: 14,
    side: "RIGHT",
    startLine: 10,
    startSide: "RIGHT",
    body: "range comment",
  });
});

void test("addReviewThread posts a FILE-level thread with no line/side variables", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "PRRT_3" } } } }),
  );
  const id = await gh.github.addReviewThread("PRR_1", {
    path: "src/a.ts",
    subjectType: "FILE",
    body: "this whole file needs a rewrite",
  });
  assert.equal(id, "PRRT_3");
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    body.query,
    /addPullRequestReviewThread\(\s*input:\s*\{[\s,]*pullRequestReviewId:\s*\$reviewId[\s,]*path:\s*\$path[\s,]*line:\s*\$line[\s,]*side:\s*\$side[\s,]*startLine:\s*\$startLine[\s,]*startSide:\s*\$startSide[\s,]*body:\s*\$body[\s,]*subjectType:\s*\$subjectType[\s,]*\}\s*\)/,
  );
  assert.deepEqual(body.variables, {
    reviewId: "PRR_1",
    path: "src/a.ts",
    body: "this whole file needs a rewrite",
    subjectType: "FILE",
  });
});

/** GitHub's three shapes for "that line is outside my diff" (all verified live
 * 2026-09-24), each of which must surface as the same named refusal. */
const assertLineOutsideDiff = (label: RegExp) => (error: unknown) => {
  assert.ok(error instanceof LineOutsideDiffError, String(error));
  assert.match(error.message, label);
  return true;
};

void test("addReviewThread: GitHub's null thread (HTTP 200, no errors) is a LineOutsideDiffError", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(JSON.stringify({ data: { addPullRequestReviewThread: { thread: null } } }));
  await assert.rejects(
    gh.github.addReviewThread("PRR_1", {
      path: "src/a.ts",
      subjectType: "LINE",
      line: 305,
      side: "RIGHT",
      body: "hmm",
    }),
    assertLineOutsideDiff(/R305: it only/),
  );
});

void test("addReviewThread: a null FILE thread names the file", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(JSON.stringify({ data: { addPullRequestReviewThread: { thread: null } } }));
  await assert.rejects(
    gh.github.addReviewThread("PRR_1", { path: "gone.ts", subjectType: "FILE", body: "hmm" }),
    (error: unknown) => {
      assert.ok(error instanceof Error && !(error instanceof LineOutsideDiffError));
      assert.match(error.message, /gone\.ts/);
      return true;
    },
  );
});

void test("createPendingReviewWithThread creates the review AND its one thread atomically", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_new", body: "" } } },
    }),
  );
  const id = await gh.github.createPendingReviewWithThread("PR_node", {
    path: "a.ts",
    subjectType: "LINE",
    line: 9,
    side: "RIGHT",
    startLine: 4,
    startSide: "RIGHT",
    body: "range",
  });
  assert.equal(id, "PRR_new");
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { variables: { input: Record<string, unknown> } };
  assert.deepEqual(body.variables.input, {
    pullRequestId: "PR_node",
    threads: [
      { path: "a.ts", line: 9, side: "RIGHT", startLine: 4, startSide: "RIGHT", body: "range" },
    ],
  });
});

void test("createPendingReviewWithThread: GitHub's 'Line could not be resolved' is a LineOutsideDiffError", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond({
    status: 200,
    body: {
      data: null,
      errors: [{ message: "Line could not be resolved" }],
    },
  });
  await assert.rejects(
    gh.github.createPendingReviewWithThread("PR_node", {
      path: "src/models/spaceBase.ts",
      subjectType: "LINE",
      line: 305,
      side: "RIGHT",
      body: "x",
    }),
    assertLineOutsideDiff(/R305: it only/),
  );
});

void test("createSingleComment: REST's 422 'line … could not be resolved' is a LineOutsideDiffError", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("node(id:", {
    status: 200,
    body: { data: { node: { number: 42, repository: { nameWithOwner: "octo/widgets" } } } },
  });
  gh.respondWhen("comments", {
    status: 422,
    body: {
      message: "Validation Failed",
      errors: [
        {
          resource: "PullRequestReviewComment",
          code: "custom",
          field: "pull_request_review_thread.line",
          message: "could not be resolved",
        },
      ],
    },
  });
  const target: PrTarget = { repo: "octo/widgets", number: 42, pullRequestId: "PR_42" };
  await assert.rejects(
    gh.github.createSingleComment(target, "headsha1", {
      path: "src/a.ts",
      subjectType: "LINE",
      line: 7,
      side: "LEFT",
      body: "x",
    }),
    assertLineOutsideDiff(/L7: it only/),
  );
});

void test("a failure that merely QUOTES the refusal in the comment body is not misread as one", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("node(id:", {
    status: 200,
    body: { data: { node: { number: 42, repository: { nameWithOwner: "octo/widgets" } } } },
  });
  gh.respondWhen("comments", {
    status: 500,
    body: { message: "Something else broke" },
  });
  const target: PrTarget = { repo: "octo/widgets", number: 42, pullRequestId: "PR_42" };
  await assert.rejects(
    gh.github.createSingleComment(target, "headsha1", {
      path: "src/a.ts",
      subjectType: "LINE",
      line: 7,
      side: "RIGHT",
      body: "the path could not be resolved",
    }),
    (error: unknown) => !(error instanceof LineOutsideDiffError),
  );
});

void test("createSingleComment posts a single-line comment via REST, no reviewId involved", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("node(id:", {
    status: 200,
    body: { data: { node: { number: 42, repository: { nameWithOwner: "octo/widgets" } } } },
  });
  gh.respondWhen("comments", { status: 201, body: { node_id: "PRRC_single1" } });
  const target: PrTarget = { repo: "octo/widgets", number: 42, pullRequestId: "PR_42" };
  const id = await gh.github.createSingleComment(target, "headsha1", {
    path: "src/a.ts",
    subjectType: "LINE",
    line: 12,
    side: "RIGHT",
    body: "hmm",
  });
  assert.equal(id, "PRRC_single1");
  assert.equal(gh.requests().length, 2);
  const restReq = gh.requests().find((r) => r.endpoint === "rest")!;
  assert.equal(restReq.method, "POST");
  assert.equal(restReq.path, "/repos/octo/widgets/pulls/42/comments");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = restReq.body as Record<string, unknown>;
  assert.deepEqual(body, {
    body: "hmm",
    commit_id: "headsha1",
    path: "src/a.ts",
    line: 12,
    side: "RIGHT",
  });
});

void test("createSingleComment posts a multi-line comment with start_line and start_side", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("node(id:", {
    status: 200,
    body: { data: { node: { number: 42, repository: { nameWithOwner: "octo/widgets" } } } },
  });
  gh.respondWhen("comments", { status: 201, body: { node_id: "PRRC_single2" } });
  const target: PrTarget = { repo: "octo/widgets", number: 42, pullRequestId: "PR_42" };
  await gh.github.createSingleComment(target, "headsha1", {
    path: "src/a.ts",
    subjectType: "LINE",
    line: 14,
    side: "RIGHT",
    startLine: 10,
    startSide: "RIGHT",
    body: "range comment",
  });
  assert.equal(gh.requests().length, 2);
  const restReq = gh.requests().find((r) => r.endpoint === "rest")!;
  assert.equal(restReq.method, "POST");
  assert.equal(restReq.path, "/repos/octo/widgets/pulls/42/comments");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = restReq.body as Record<string, unknown>;
  assert.deepEqual(body, {
    body: "range comment",
    commit_id: "headsha1",
    path: "src/a.ts",
    line: 14,
    side: "RIGHT",
    start_line: 10,
    start_side: "RIGHT",
  });
});

void test("createSingleComment posts a FILE-level comment via REST with subject_type=file, no line/side", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("node(id:", {
    status: 200,
    body: { data: { node: { number: 42, repository: { nameWithOwner: "octo/widgets" } } } },
  });
  gh.respondWhen("comments", { status: 201, body: { node_id: "PRRC_single3" } });
  const target: PrTarget = { repo: "octo/widgets", number: 42, pullRequestId: "PR_42" };
  const id = await gh.github.createSingleComment(target, "headsha1", {
    path: "src/a.ts",
    subjectType: "FILE",
    body: "whole-file single comment",
  });
  assert.equal(id, "PRRC_single3");
  assert.equal(gh.requests().length, 2);
  const restReq = gh.requests().find((r) => r.endpoint === "rest")!;
  assert.equal(restReq.method, "POST");
  assert.equal(restReq.path, "/repos/octo/widgets/pulls/42/comments");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = restReq.body as Record<string, unknown>;
  assert.deepEqual(body, {
    body: "whole-file single comment",
    commit_id: "headsha1",
    path: "src/a.ts",
    subject_type: "file",
  });
});

void test("updateReviewComment and deleteReviewComment target one comment node", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond("{}", "{}");
  await gh.github.updateReviewComment("PRRC_1", "fixed wording");
  await gh.github.deleteReviewComment("PRRC_1");
  const reqs = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.equal(reqs.length, 2);
  const [update, remove] = reqs;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const updateBody = update!.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    updateBody.query,
    /updatePullRequestReviewComment\(\s*input:\s*\{[\s,]*pullRequestReviewCommentId:\s*\$commentId[\s,]*body:\s*\$body[\s,]*\}\s*\)/,
  );
  assert.deepEqual(updateBody.variables, { commentId: "PRRC_1", body: "fixed wording" });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const removeBody = remove!.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    removeBody.query,
    /deletePullRequestReviewComment\(\s*input:\s*\{[\s,]*id:\s*\$commentId[\s,]*\}\s*\)/,
  );
  assert.deepEqual(removeBody.variables, { commentId: "PRRC_1" });
});

void test("replyToThread replies by thread node id (GitHub decides pending vs immediate)", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond("{}");
  await gh.github.replyToThread("PRRT_1", "good point");
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    body.query,
    /addPullRequestReviewThreadReply\(\s*input:\s*\{[\s,]*pullRequestReviewThreadId:\s*\$threadId[\s,]*body:\s*\$body[\s,]*\}\s*\)/,
  );
  assert.deepEqual(body.variables, { threadId: "PRRT_1", body: "good point" });
});

void test("resolve and unresolve mutate by thread id", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond("{}", "{}");
  await gh.github.resolveReviewThread("PRRT_1");
  await gh.github.unresolveReviewThread("PRRT_1");
  const reqs = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.equal(reqs.length, 2);
  const [resolve, unresolve] = reqs;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const resolveBody = resolve!.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    resolveBody.query,
    /resolveReviewThread\(\s*input:\s*\{[\s,]*threadId:\s*\$threadId[\s,]*\}\s*\)/,
  );
  assert.deepEqual(resolveBody.variables, { threadId: "PRRT_1" });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const unresolveBody = unresolve!.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    unresolveBody.query,
    /unresolveReviewThread\(\s*input:\s*\{[\s,]*threadId:\s*\$threadId[\s,]*\}\s*\)/,
  );
  assert.deepEqual(unresolveBody.variables, { threadId: "PRRT_1" });
});

void test("requestReview resolves the login to a user id, then requests with union:true", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({ data: { user: { id: "U_alice" } } }),
    JSON.stringify({ data: { requestReviews: { pullRequest: { id: "PR_1" } } } }),
  );
  await gh.github.requestReview("PR_1", "alice");
  const reqs = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.equal(reqs.length, 2);
  const [lookup, mutate] = reqs;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const lookupBody = lookup!.body as { query: string; variables: Record<string, unknown> };
  assert.match(lookupBody.query, /user\(\s*login:\s*\$login\s*\)\s*\{\s*id\s*\}/);
  assert.deepEqual(lookupBody.variables, { login: "alice" });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const mutateBody = mutate!.body as {
    query: string;
    variables: { input: { pullRequestId: string; userIds: string[]; union: boolean } };
  };
  assert.match(mutateBody.query, /requestReviews\(\s*input:\s*\$input\s*\)/);
  assert.deepEqual(mutateBody.variables.input, {
    pullRequestId: "PR_1",
    userIds: ["U_alice"],
    union: true,
  });
});

void test("requestReview rejects when the login resolves to no GitHub user", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(JSON.stringify({ data: { user: null } }));
  await assert.rejects(gh.github.requestReview("PR_1", "ghost"), /no such GitHub user: ghost/);
  assert.equal(gh.requests().length, 1, "the mutation never fires without a resolved id");
});

void test("requestReview's failure is honest about the common cause: a bot/app participant, not a real user", async (t) => {
  // `user(login:)` only resolves GitHub's `User` type — never a Bot, which
  // is exactly what a PR's own comment authors (dependabot, a review bot)
  // can be, and purr's `/mentionable` participants merge those logins in
  // with no type info to filter them out first (see `mentionParticipants`
  // in server.ts). The message names that specifically, rather than
  // reading as a plain "typo'd the login" error.
  const gh = fakeGitHub(t);
  gh.respond(JSON.stringify({ data: { user: null } }));
  await assert.rejects(
    gh.github.requestReview("PR_1", "copilot-pull-request-reviewer"),
    /bots, apps, and organizations can't be requested as reviewers\/assignees/,
  );
});

void test("removeReviewRequest deletes exactly the named reviewer via REST, never GraphQL", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("node(id:", {
    status: 200,
    body: { data: { node: { number: 7, repository: { nameWithOwner: "octo/widgets" } } } },
  });
  gh.respond("{}");
  const target: PrTarget = { repo: "octo/widgets", number: 7, pullRequestId: "PR_7" };
  await gh.github.removeReviewRequest(target, "alice");
  assert.equal(gh.requests().length, 2, "resolves location then deletes reviewer");
  const restReq = gh.requests().find((r) => r.endpoint === "rest")!;
  assert.equal(restReq.method, "DELETE");
  assert.equal(restReq.path, "/repos/octo/widgets/pulls/7/requested_reviewers");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = restReq.body as Record<string, unknown>;
  assert.deepEqual(body, { reviewers: ["alice"] });
});

void test("addAssignee resolves the login to a user id, then adds via GraphQL", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({ data: { user: { id: "U_bob" } } }),
    JSON.stringify({ data: { addAssigneesToAssignable: { clientMutationId: null } } }),
  );
  await gh.github.addAssignee("PR_1", "bob");
  const reqs = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.equal(reqs.length, 2);
  const [lookup, mutate] = reqs;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const lookupBody = lookup!.body as { query: string; variables: Record<string, unknown> };
  assert.match(lookupBody.query, /user\(\s*login:\s*\$login\s*\)\s*\{\s*id\s*\}/);
  assert.deepEqual(lookupBody.variables, { login: "bob" });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const mutateBody = mutate!.body as {
    query: string;
    variables: { input: { assignableId: string; assigneeIds: string[] } };
  };
  assert.match(mutateBody.query, /addAssigneesToAssignable\(\s*input:\s*\$input\s*\)/);
  assert.deepEqual(mutateBody.variables.input, { assignableId: "PR_1", assigneeIds: ["U_bob"] });
});

void test("addAssignee rejects when the login resolves to no GitHub user, without mutating", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(JSON.stringify({ data: { user: null } }));
  await assert.rejects(gh.github.addAssignee("PR_1", "ghost"), /no such GitHub user: ghost/);
  assert.equal(gh.requests().length, 1);
});

void test("removeAssignee resolves the login to a user id, then removes via GraphQL", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({ data: { user: { id: "U_bob" } } }),
    JSON.stringify({ data: { removeAssigneesFromAssignable: { clientMutationId: null } } }),
  );
  await gh.github.removeAssignee("PR_1", "bob");
  const reqs = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.equal(reqs.length, 2);
  const [, mutate] = reqs;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const mutateBody = mutate!.body as {
    query: string;
    variables: { input: { assignableId: string; assigneeIds: string[] } };
  };
  assert.match(mutateBody.query, /removeAssigneesFromAssignable\(\s*input:\s*\$input\s*\)/);
  assert.deepEqual(mutateBody.variables.input, { assignableId: "PR_1", assigneeIds: ["U_bob"] });
});

/* --------------------------------------------------------- commitChecksRollups */

void test("commitChecksRollups gives a check run the same identity as the head's rollup does", async (t) => {
  // The head's rollup (gh pr view) reports a run's workflow flat; this GraphQL
  // query nests it under the suite. If the two shapes reached normalizeCheck
  // differently, one run would get two check keys, and the head's fingerprint
  // would flap between them — publishing an update event every poll.
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: "h1",
                    statusCheckRollup: {
                      contexts: {
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "lint",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                            completedAt: "2026-09-24T00:00:00Z",
                            checkSuite: { workflowRun: { workflow: { name: "CI" } } },
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    }),
  );
  const map = await gh.github.commitChecksRollups("octo/widgets", 7);
  const fromCommitQuery = normalizeCheck(commitCheckOf(map.get("h1")![0]!));
  const fromHeadRollup = normalizeCheck(
    commitCheckOf({
      __typename: "CheckRun",
      name: "lint",
      workflowName: "CI",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      completedAt: "2026-09-24T00:00:00Z",
    }),
  );
  assert.equal(fromCommitQuery.checkKey, fromHeadRollup.checkKey);
  assert.equal(fromCommitQuery.workflowName, "CI");
  const reqs = gh.requests();
  assert.equal(reqs.length, 1);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = (reqs[0]?.body as { query?: string })?.query ?? "";
  assert.match(query, /checkSuite\{ ?workflowRun\{ ?workflow\{ ?name/);
});

void test("commitChecksRollups keys each commit's raw contexts by oid", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: "c1",
                    statusCheckRollup: {
                      contexts: {
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "lint",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                            detailsUrl: "https://github.com/o/r/actions/runs/1",
                          },
                          {
                            __typename: "StatusContext",
                            context: "ci/legacy",
                            state: "FAILURE",
                            targetUrl: "https://ci.example/legacy",
                          },
                        ],
                      },
                    },
                  },
                },
                // A commit with no CI at all: GitHub reports `null`, not an
                // empty rollup — mapped straight through as a map value.
                { commit: { oid: "c2", statusCheckRollup: null } },
              ],
            },
          },
        },
      },
    }),
  );
  const map = await gh.github.commitChecksRollups("octo/widgets", 7);
  assert.equal(map.size, 2);
  assert.deepEqual(map.get("c1"), [
    {
      __typename: "CheckRun",
      name: "lint",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      detailsUrl: "https://github.com/o/r/actions/runs/1",
    },
    {
      __typename: "StatusContext",
      context: "ci/legacy",
      state: "FAILURE",
      targetUrl: "https://ci.example/legacy",
    },
  ]);
  assert.equal(map.get("c2"), null);
  const reqs = gh.requests();
  assert.equal(reqs.length, 1);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = (reqs[0]?.body as { query?: string })?.query ?? "";
  assert.match(query, /commits\(first:100,after:\$endCursor\)/);
  assert.match(query, /contexts\(first:100\)/);
});

/** A commit-checks page holding one commit; a null cursor is the last page. */
const commitChecksPage = (oid: string, endCursor: string | null) => ({
  data: {
    repository: {
      pullRequest: {
        commits: {
          pageInfo: { hasNextPage: endCursor !== null, endCursor },
          nodes: [{ commit: { oid, statusCheckRollup: null } }],
        },
      },
    },
  },
});

void test("commitChecksRollups pages every commit's checks past the first 100", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "commits(first:100,after:$endCursor)",
    JSON.stringify(commitChecksPage("c1", "CUR_1")),
  );
  gh.respondWhen(
    "commits(first:100,after:$endCursor)",
    JSON.stringify(commitChecksPage("c101", null)),
  );

  const checks = await gh.github.commitChecksRollups("o/r", 1);
  assert.deepEqual([...checks.keys()], ["c1", "c101"]);
});

void test("commitChecksRollups pages a commit's contexts past the first 100 by commit node id", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "commits(first:100,after:$endCursor)",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  commit: {
                    id: "C_NODE_1",
                    oid: "c1",
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: true, endCursor: "CTX_1" },
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "lint",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                            detailsUrl: null,
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    }),
  );
  gh.respondWhen(
    "contexts(first:100,after:$endCursor)",
    JSON.stringify({
      data: {
        node: {
          statusCheckRollup: {
            contexts: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  __typename: "CheckRun",
                  name: "matrix-101",
                  status: "COMPLETED",
                  conclusion: "FAILURE",
                  detailsUrl: null,
                },
              ],
            },
          },
        },
      },
    }),
  );

  const checks = await gh.github.commitChecksRollups("o/r", 1);
  assert.deepEqual(
    checks.get("c1")?.map((c) => c.name),
    ["lint", "matrix-101"],
  );
});

void test("commitChecksRollups' query asks for the duration-bearing fields, and a completed check's timestamps survive to computeChecksRollup", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: "c1",
                    statusCheckRollup: {
                      contexts: {
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "lint",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                            detailsUrl: "https://github.com/o/r/actions/runs/1",
                            startedAt: "2026-09-01T00:00:00Z",
                            completedAt: "2026-09-01T00:00:45Z",
                          },
                          {
                            __typename: "StatusContext",
                            context: "ci/legacy",
                            state: "SUCCESS",
                            targetUrl: null,
                            createdAt: "2026-09-01T00:00:10Z",
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    }),
  );
  const map = await gh.github.commitChecksRollups("octo/widgets", 7);
  const reqs = gh.requests();
  assert.equal(reqs.length, 1);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const queryArg = (reqs[0]?.body as { query?: string })?.query ?? "";
  // The regression this pins: the query used to select only
  // `name conclusion status detailsUrl` for CheckRun (and `context state
  // targetUrl` for StatusContext), never the timestamps `normalizeCheck`
  // needs to compute a duration — every commit check rendered "running…"
  // forever, even for a check that finished days ago.
  assert.match(queryArg, /CheckRun\{[^}]*startedAt[^}]*completedAt/);
  assert.match(queryArg, /StatusContext\{[^}]*createdAt/);
  const rollup = computeChecksRollup(map.get("c1")!.map(commitCheckOf));
  const lint = rollup.checks.find((c) => c.name === "lint")!;
  assert.equal(lint.startedAt, "2026-09-01T00:00:00Z");
  assert.equal(lint.completedAt, "2026-09-01T00:00:45Z");
  // A completed check's duration (client-side `checkDuration`, tested in
  // ChecksIndicator.test.tsx) is `completedAt - startedAt` in seconds — 45s
  // here. `checkDuration` reads `completedAt` first: null there (the bug
  // this test pins) always renders "running\u2026" regardless of startedAt.
  const durationMs = new Date(lint.completedAt).getTime() - new Date(lint.startedAt).getTime();
  assert.equal(durationMs, 45_000);
  const legacy = rollup.checks.find((c) => c.name === "ci/legacy")!;
  assert.equal(legacy.startedAt, "2026-09-01T00:00:10Z");
  assert.equal(legacy.completedAt, "2026-09-01T00:00:10Z");
});

void test("commitChecksRollups honestly reflects whatever the query returns — no extra local truncation", async (t) => {
  const gh = fakeGitHub(t);
  const contexts = Array.from({ length: 100 }, (_, i) => ({
    __typename: "CheckRun",
    name: `check-${i}`,
    status: "COMPLETED",
    conclusion: "SUCCESS",
    detailsUrl: null,
  }));
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              nodes: [
                { commit: { oid: "c1", statusCheckRollup: { contexts: { nodes: contexts } } } },
              ],
            },
          },
        },
      },
    }),
  );
  const map = await gh.github.commitChecksRollups("octo/widgets", 7);
  assert.equal(map.get("c1")?.length, 100);
});

void test("addReaction and removeReaction take a subject id and content", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond("{}", "{}");
  await gh.github.addReaction("PRRC_1", "ROCKET");
  await gh.github.removeReaction("IC_1", "EYES");
  const reqs = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.equal(reqs.length, 2);
  const [add, remove] = reqs;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const addBody = add!.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    addBody.query,
    /addReaction\(\s*input:\s*\{\s*subjectId:\s*\$subjectId,\s*content:\s*\$content\s*\}\s*\)/,
  );
  assert.deepEqual(addBody.variables, { subjectId: "PRRC_1", content: "ROCKET" });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const removeBody = remove!.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    removeBody.query,
    /removeReaction\(\s*input:\s*\{\s*subjectId:\s*\$subjectId,\s*content:\s*\$content\s*\}\s*\)/,
  );
  assert.deepEqual(removeBody.variables, { subjectId: "IC_1", content: "EYES" });
});

void test("addConversationComment posts to the PR node", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond("{}");
  await gh.github.addConversationComment("PR_node", "top-level note");
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    body.query,
    /addComment\(\s*input:\s*\{\s*subjectId:\s*\$subjectId,\s*body:\s*\$body\s*\}\s*\)/,
  );
  assert.deepEqual(body.variables, { subjectId: "PR_node", body: "top-level note" });
});

void test("addConversationComment passes a body containing an @mention through verbatim — no escaping to mangle", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond("{}");
  const body = "@claude please take a look, cc @copilot";
  await gh.github.addConversationComment("PR_node", body);
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const reqBody = req.body as { query: string; variables: Record<string, unknown> };
  assert.deepEqual(reqBody.variables, { subjectId: "PR_node", body });
});

const THREAD_NODE = {
  id: "PRRT_9",
  isResolved: false,
  isOutdated: false,
  path: "src/a.ts",
  subjectType: "LINE",
  line: 14,
  startLine: 10,
  originalLine: 14,
  originalStartLine: 10,
  diffSide: "RIGHT",
  startDiffSide: "RIGHT",
  viewerCanResolve: true,
  viewerCanUnresolve: false,
  comments: {
    nodes: [
      {
        id: "PRRC_9",
        databaseId: 99,
        body: "pending note",
        createdAt: "2026-08-31T00:00:00Z",
        url: "https://github.com/octo/widgets/pull/7#discussion_r99",
        state: "PENDING",
        viewerCanUpdate: true,
        viewerCanDelete: true,
        author: { login: "octocat", __typename: "User", url: "https://github.com/octocat" },
        originalCommit: { oid: "9869df6000000000000000000000000000000000" },
        commit: { oid: "a1b2c3d000000000000000000000000000000000" },
        diffHunk: "@@ -10,3 +10,5 @@ ctx\n one\n+two\n+three",
        reactionGroups: [
          { content: "ROCKET", viewerHasReacted: true, reactors: { totalCount: 2 } },
        ],
      },
    ],
    pageInfo: { hasNextPage: false, endCursor: "CUR_1" },
  },
};

/** A minimal wire comment for the multi-page drain tests. */
const wireComment = (id: string): Record<string, unknown> => ({
  id,
  databaseId: null,
  body: `body of ${id}`,
  createdAt: "2026-08-31T00:00:00Z",
  url: null,
  state: "SUBMITTED",
  viewerCanUpdate: false,
  viewerCanDelete: false,
  author: { login: "octocat" },
  reactionGroups: [],
});

/** A one-thread page whose comments connection is handed in. */
const threadsPage = (
  comments: unknown,
  pageInfo: unknown = { hasNextPage: false, endCursor: null },
): string =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: { reviewThreads: { pageInfo, nodes: [{ ...THREAD_NODE, comments }] } },
      },
    },
  });

/** A `node(id:)` follow-up page for the per-thread comment drain. */
const commentsPage = (nodes: unknown[], pageInfo: unknown): string =>
  JSON.stringify({ data: { node: { comments: { nodes, pageInfo } } } });

void test("listReviewThreads paginates and maps GitHub's wire shape to the payload", async (t) => {
  const gh = fakeGitHub(t);
  // Two pages prove the flattening.
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: true, endCursor: "p1" },
              nodes: [THREAD_NODE],
            },
          },
        },
      },
    }),
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
  );
  const threads = await gh.github.listReviewThreads("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(threads, [
    {
      id: "PRRT_9",
      path: "src/a.ts",
      subjectType: "LINE",
      line: 14,
      startLine: 10,
      originalLine: 14,
      originalStartLine: 10,
      // The thread's anchor provenance comes from its ROOT comment.
      originalCommit: "9869df6000000000000000000000000000000000",
      // …and the commit GitHub numbers its live `line` in, from the root too.
      commit: "a1b2c3d000000000000000000000000000000000",
      diffHunk: "@@ -10,3 +10,5 @@ ctx\n one\n+two\n+three",
      side: "RIGHT",
      startSide: "RIGHT",
      isResolved: false,
      isOutdated: false,
      viewerCanResolve: true,
      viewerCanUnresolve: false,
      commentsTruncated: false,
      comments: [
        {
          id: "PRRC_9",
          databaseId: 99,
          author: "octocat",
          authorIsBot: false,
          body: "pending note",
          createdAt: "2026-08-31T00:00:00Z",
          pending: true,
          viewerCanUpdate: true,
          viewerCanDelete: true,
          url: "https://github.com/octo/widgets/pull/7#discussion_r99",
          reactions: [{ content: "ROCKET", count: 2, viewerHasReacted: true }],
        },
      ],
    },
  ]);
  const requests = gh.requests();
  assert.equal(requests.length, 2, "2 outer pages requested");
  const call0 = requests[0]!;
  assert.equal(call0.endpoint, "graphql");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body0 = call0.body as { query: string; variables: Record<string, unknown> };
  assert.match(body0.query, /reviewThreads\(first:50,after:\$endCursor\)/);
  assert.match(body0.query, /pageInfo\{hasNextPage endCursor\}/);
  // The placement rule (web/src/lib/threadPlacement.ts) needs the original
  // range and, per comment, the commit it was written against plus GitHub's
  // own snippet of that diff.
  assert.match(body0.query, /originalLine originalStartLine/);
  assert.match(body0.query, /originalCommit\{oid\} commit\{oid\} diffHunk/);
  // The nested comments connection carries its own pageInfo (the overflow
  // signal for the per-thread drain) — AFTER the outer connection's, which
  // graphqlPages must keep finding first.
  assert.match(body0.query, /comments\(first:100\)\{nodes\{/);
  const outerPageInfo = body0.query.indexOf("pageInfo{hasNextPage endCursor}");
  const commentsConnection = body0.query.indexOf("comments(first:100)");
  assert.ok(outerPageInfo >= 0 && outerPageInfo < commentsConnection);
  assert.equal(body0.query.split("pageInfo{hasNextPage endCursor}").length, 3, "two pageInfos");
  assert.deepEqual(body0.variables, { owner: "octo", name: "widgets", number: 7 });
  const call1 = requests[1]!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body1 = call1.body as { query: string; variables: Record<string, unknown> };
  assert.deepEqual(body1.variables, { owner: "octo", name: "widgets", number: 7, endCursor: "p1" });
});

void test("listReviewThreads carries a Copilot comment's severity, and none for any other comment", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    threadsPage({
      nodes: [
        { ...wireComment("PRRC_high"), copilotCodeReviewSeverity: "HIGH" },
        { ...wireComment("PRRC_medium"), copilotCodeReviewSeverity: "MEDIUM" },
        { ...wireComment("PRRC_low"), copilotCodeReviewSeverity: "LOW" },
        { ...wireComment("PRRC_human"), copilotCodeReviewSeverity: null },
        // A level GitHub may add later is not guessed at: no severity.
        { ...wireComment("PRRC_future"), copilotCodeReviewSeverity: "CRITICAL" },
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    }),
  );
  const [thread] = await gh.github.listReviewThreads("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(
    thread!.comments.map((comment) => [comment.id, comment.severity]),
    [
      ["PRRC_high", "high"],
      ["PRRC_medium", "medium"],
      ["PRRC_low", "low"],
      ["PRRC_human", undefined],
      ["PRRC_future", undefined],
    ],
  );
  assert.ok(!("severity" in thread!.comments[3]!), "no own key when there is none");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = gh.requests()[0]!.body as { query: string };
  assert.match(body.query, /copilotCodeReviewSeverity/);
});

void test("listReviewThreads drains a 100+-comment thread with node(id:) follow-ups, in order", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    threadsPage({
      nodes: [wireComment("c1"), wireComment("c2")],
      pageInfo: { hasNextPage: true, endCursor: "CUR_page1" },
    }),
    commentsPage([wireComment("c3")], { hasNextPage: true, endCursor: "CUR_page2" }),
    commentsPage([wireComment("c4"), wireComment("c5")], { hasNextPage: false, endCursor: null }),
  );
  const threads = await gh.github.listReviewThreads("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.equal(threads.length, 1);
  assert.deepEqual(
    threads[0]!.comments.map((comment) => comment.id),
    ["c1", "c2", "c3", "c4", "c5"],
    "pages reassemble in GitHub's order",
  );
  assert.equal(threads[0]!.commentsTruncated, false, "a full drain is not truncated");
  const reqs = gh.requests();
  assert.equal(reqs.length, 3, "one sweep + two drain pages");
  const [, drain1, drain2] = reqs;
  // The drain query targets the thread node and shares the sweep's comment fields.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const d1 = drain1?.body as { query: string; variables: Record<string, unknown> };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const d2 = drain2?.body as { query: string; variables: Record<string, unknown> };
  assert.match(d1.query, /node\(id:\$threadId\)/);
  assert.match(d1.query, /\.\.\. on PullRequestReviewThread/);
  assert.match(d1.query, /comments\(first:100,after:\$endCursor\)/);
  assert.match(d1.query, /id databaseId body createdAt url state viewerCanUpdate viewerCanDelete/);
  assert.deepEqual(d1.variables, { threadId: "PRRT_9", endCursor: "CUR_page1" });
  assert.deepEqual(d2.variables, { threadId: "PRRT_9", endCursor: "CUR_page2" });
});

void test("listReviewThreads narrows a drained thread's later pages as its first: no reactions where the provider has none", async (t) => {
  const gh = fakeGitHub(t);
  const reacted = (id: string) => ({
    ...wireComment(id),
    reactionGroups: [{ content: "HEART", viewerHasReacted: true, reactors: { totalCount: 3 } }],
  });
  gh.respond(
    threadsPage({ nodes: [reacted("c1")], pageInfo: { hasNextPage: true, endCursor: "CUR" } }),
    commentsPage([reacted("c2")], { hasNextPage: false, endCursor: null }),
  );
  const threads = await gh.github.listReviewThreads("octo/widgets", 7, {
    ...PROVIDER_COLUMNS.github,
    reactions: false,
  });
  assert.deepEqual(
    threads[0]!.comments.map((comment) => [comment.id, comment.reactions]),
    [
      ["c1", []],
      ["c2", []],
    ],
  );
});

void test("listReviewThreads stops draining at the safety cap and logs", async (t) => {
  const gh = fakeGitHub(t);
  const logged = t.mock.method(console, "error", () => {});
  const hundred = Array.from({ length: 100 }, (_, index) => wireComment(`c${index}`));
  gh.respond(
    threadsPage({ nodes: hundred, pageInfo: { hasNextPage: true, endCursor: "CUR" } }),
    // 19 more full pages reach 2000 with hasNextPage still (wrongly) true.
    ...Array.from({ length: 19 }, () =>
      commentsPage(hundred, { hasNextPage: true, endCursor: "CUR" }),
    ),
  );
  const threads = await gh.github.listReviewThreads("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.equal(threads[0]!.comments.length, 2000, "capped exactly, not looping forever");
  assert.equal(threads[0]!.commentsTruncated, true, "the payload says the thread is incomplete");
  assert.equal(gh.requests().length, 20, "no request past the cap");
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /truncating to the cap/);
});

void test("an over-full final page never leaks comments past the cap", async (t) => {
  const gh = fakeGitHub(t);
  t.mock.method(console, "error", () => {});
  // 1950 up front, then a 100-comment page lands at 2050 — sliced back to 2000.
  const bulk = Array.from({ length: 1950 }, (_, index) => wireComment(`c${index}`));
  const hundred = Array.from({ length: 100 }, (_, index) => wireComment(`d${index}`));
  gh.respond(
    threadsPage({ nodes: bulk, pageInfo: { hasNextPage: true, endCursor: "CUR" } }),
    commentsPage(hundred, { hasNextPage: true, endCursor: "CUR" }),
  );
  const threads = await gh.github.listReviewThreads("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.equal(threads[0]!.comments.length, 2000, "sliced to the cap, not 2050");
  assert.equal(threads[0]!.commentsTruncated, true);
});

void test("a failed drain page keeps the comments already fetched and logs", async (t) => {
  const gh = fakeGitHub(t);
  const logged = t.mock.method(console, "error", () => {});
  gh.respond(
    threadsPage({
      nodes: [wireComment("c1")],
      pageInfo: { hasNextPage: true, endCursor: "CUR_page1" },
    }),
    "!error",
  );
  const threads = await gh.github.listReviewThreads("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(
    threads[0]!.comments.map((comment) => comment.id),
    ["c1"],
    "page 1 survives the page-2 failure",
  );
  assert.equal(threads[0]!.commentsTruncated, true, "the payload says the thread is incomplete");
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /fetching more comments/);
});

void test("a thread vanishing mid-drain keeps page 1, marks truncation, and logs", async (t) => {
  const gh = fakeGitHub(t);
  const logged = t.mock.method(console, "error", () => {});
  gh.respond(
    threadsPage({
      nodes: [wireComment("c1")],
      pageInfo: { hasNextPage: true, endCursor: "CUR_page1" },
    }),
    JSON.stringify({ data: { node: null } }),
  );
  const threads = await gh.github.listReviewThreads("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(
    threads[0]!.comments.map((comment) => comment.id),
    ["c1"],
  );
  assert.equal(threads[0]!.commentsTruncated, true);
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /vanished mid-drain/);
});

void test("listConversationComments paginates the PR conversation with reactions", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: "IC_1",
                  databaseId: 5,
                  body: "hello",
                  createdAt: "2026-08-31T00:00:00Z",
                  url: "https://github.com/octo/widgets/pull/7#issuecomment-5",
                  viewerCanUpdate: true,
                  viewerCanDelete: false,
                  author: {
                    login: "octocat",
                    __typename: "User",
                    url: "https://github.com/octocat",
                  },
                  reactionGroups: [
                    { content: "EYES", viewerHasReacted: false, reactors: { totalCount: 1 } },
                  ],
                },
              ],
            },
          },
        },
      },
    }),
  );
  const comments = await gh.github.listConversationComments(
    "octo/widgets",
    7,
    PROVIDER_COLUMNS.github,
  );
  assert.deepEqual(comments, [
    {
      id: "IC_1",
      databaseId: 5,
      author: "octocat",
      authorIsBot: false,
      body: "hello",
      createdAt: "2026-08-31T00:00:00Z",
      url: "https://github.com/octo/widgets/pull/7#issuecomment-5",
      viewerCanUpdate: true,
      viewerCanDelete: false,
      reactions: [{ content: "EYES", count: 1, viewerHasReacted: false }],
    },
  ]);
  const reqs = gh.requests();
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0]?.endpoint, "graphql");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = reqs[0]?.body as { query: string; variables: Record<string, unknown> };
  assert.match(body.query, /comments\(first:100,after:\$endCursor\)/);
  assert.match(body.query, /viewerCanUpdate viewerCanDelete/, "edit permissions ride the query");
  assert.match(
    body.query,
    /id databaseId body createdAt url viewerCanUpdate/,
    "url rides the query",
  );
  assert.deepEqual(body.variables, { owner: "octo", name: "widgets", number: 7 });
});

void test("listConversationComments drops a comment url that isn't a github.com link", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: "IC_2",
                  databaseId: 6,
                  body: "sus",
                  createdAt: "2026-08-31T00:00:00Z",
                  url: "https://evil.example/pr/7#issuecomment-6",
                  viewerCanUpdate: false,
                  viewerCanDelete: false,
                  author: { login: "octocat" },
                  reactionGroups: [],
                },
              ],
            },
          },
        },
      },
    }),
  );
  const comments = await gh.github.listConversationComments(
    "octo/widgets",
    7,
    PROVIDER_COLUMNS.github,
  );
  assert.equal(comments[0]!.url, null);
});

void test("listReviewThreads drops a comment url that isn't a github.com link", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    threadsPage({
      nodes: [{ ...wireComment("c1"), url: "https://evil.example/discussion_r1" }],
    }),
  );
  const threads = await gh.github.listReviewThreads("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.equal(threads[0]!.comments[0]!.url, null);
});

const conversationPage = (url: string): string =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          comments: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "IC_3",
                databaseId: 7,
                body: "hi",
                createdAt: "2026-08-31T00:00:00Z",
                url,
                viewerCanUpdate: false,
                viewerCanDelete: false,
                author: { login: "octocat" },
                reactionGroups: [],
              },
            ],
          },
        },
      },
    },
  });

void test("on an Enterprise host, comment permalinks on its web origin are kept and any other dropped", async (t) => {
  for (const [url, kept] of [
    ["https://ghe.example:8443/octo/widgets/pull/7#issuecomment-7", true],
    ["https://GHE.example:8443/octo/widgets/pull/7#issuecomment-7", true],
    ["https://github.com/octo/widgets/pull/7#issuecomment-7", false],
    ["https://ghe.example/octo/widgets/pull/7#issuecomment-7", false],
    ["http://ghe.example:8443/octo/widgets/pull/7#issuecomment-7", false],
  ] as const) {
    const gh = fakeGitHub(t, { host: "ghe.example:8443" });
    gh.respond(conversationPage(url));
    const comments = await gh.github.listConversationComments(
      "octo/widgets",
      7,
      PROVIDER_COLUMNS.github,
    );
    assert.equal(comments[0]!.url, kept ? url : null, url);

    const threads = fakeGitHub(t, { host: "ghe.example:8443" });
    threads.respond(threadsPage({ nodes: [{ ...wireComment("c1"), url }] }));
    const listed = await threads.github.listReviewThreads(
      "octo/widgets",
      7,
      PROVIDER_COLUMNS.github,
    );
    assert.equal(listed[0]!.comments[0]!.url, kept ? url : null, url);
  }
});

void test("updateIssueComment edits a conversation comment by node id", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond("{}");
  await gh.github.updateIssueComment("IC_1", "edited");
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    body.query,
    /updateIssueComment\(\s*input:\s*\{\s*id:\s*\$commentId,\s*body:\s*\$body\s*\}\s*\)/,
  );
  assert.deepEqual(body.variables, { commentId: "IC_1", body: "edited" });
});

void test("deleteIssueComment deletes a conversation comment by node id", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond("{}");
  await gh.github.deleteIssueComment("IC_1");
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: Record<string, unknown> };
  assert.match(body.query, /deleteIssueComment\(\s*input:\s*\{\s*id:\s*\$commentId\s*\}\s*\)/);
  assert.deepEqual(body.variables, { commentId: "IC_1" });
});

void test("updatePullRequestBody updates the PR description via GraphQL mutation", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond("{}");
  await gh.github.updatePullRequestBody("PR_1", "new body");
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as {
    query: string;
    variables: { input: { pullRequestId: string; body: string } };
  };
  assert.match(body.query, /updatePullRequest\(input:\s*\$input\)/);
  assert.deepEqual(body.variables.input, { pullRequestId: "PR_1", body: "new body" });
});

void test("getPullRequestBody reads the PR description via GraphQL node query", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: { node: { body: "current body from GitHub" } },
    }),
  );
  const body = await gh.github.getPullRequestBody("PR_1");
  assert.equal(body, "current body from GitHub");
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const reqBody = req.body as {
    query: string;
    variables: { id: string };
  };
  assert.match(reqBody.query, /node\(id:\s*\$id\)/);
  assert.match(reqBody.query, /body/);
  assert.deepEqual(reqBody.variables, { id: "PR_1" });
});

void test("getPullRequestBody rejects when GitHub returns no pull request node", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(JSON.stringify({ data: { node: null } }));
  await assert.rejects(gh.github.getPullRequestBody("PR_1"), /no readable body/);
});

void test("a gh failure rejects with the underlying error", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond("!error");
  await assert.rejects(gh.github.resolveReviewThread("PRRT_1"));
});

void test("createPendingReviewWithThreads sends ONE atomic mutation as a JSON body", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_atomic", body: "b" } } },
    }),
  );
  const created = await gh.github.createPendingReviewWithThreads("PR_node", "b", [
    { path: "a.ts", line: 3, side: "RIGHT", body: "one" },
    { path: "b.ts", line: 9, side: "RIGHT", startLine: 4, startSide: "RIGHT", body: "range" },
  ]);
  assert.deepEqual(created, { id: "PRR_atomic", body: "b" });
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: { input: Record<string, unknown> } };
  assert.match(body.query, /addPullRequestReview\(input:\s*\$input\)/);
  assert.deepEqual(body.variables.input, {
    pullRequestId: "PR_node",
    body: "b",
    threads: [
      { path: "a.ts", line: 3, side: "RIGHT", body: "one" },
      { path: "b.ts", line: 9, side: "RIGHT", startLine: 4, startSide: "RIGHT", body: "range" },
    ],
  });
});

void test("createPendingReviewWithThreads omits an empty body from the input", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_atomic", body: "" } } },
    }),
  );
  await gh.github.createPendingReviewWithThreads("PR_node", "", [
    { path: "a.ts", line: 3, side: "RIGHT", body: "one" },
  ]);
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { variables: { input: Record<string, unknown> } };
  assert.equal("body" in body.variables.input, false);
});

/* ------------------------------------------------------- listMentionableUsers */

void test("listMentionableUsers queries repository.mentionableUsers with the search string", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          mentionableUsers: {
            nodes: [
              { login: "octocat", name: null, avatarUrl: "https://x/o.png" },
              { login: "someone", name: "Some One", avatarUrl: "https://x/s.png" },
            ],
          },
        },
      },
    }),
  );
  const users = await gh.github.listMentionableUsers("octo/widgets", "om");
  assert.deepEqual(users, [
    { login: "octocat", name: undefined, avatarUrl: "https://x/o.png" },
    { login: "someone", name: "Some One", avatarUrl: "https://x/s.png" },
  ]);
  const reqs = gh.requests();
  assert.equal(reqs.length, 1);
  const req = reqs[0]!;
  assert.equal(req.endpoint, "graphql");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    body.query,
    /mentionableUsers\(first:100,query:\$q\)\{\s*nodes\{login name avatarUrl\}/,
  );
  assert.match(body.query, /repository\(owner:\$owner,name:\$name\)/);
  assert.ok(
    !body.query.includes("pullRequest("),
    "mentionableUsers is scoped to the repo, not the PR",
  );
  assert.deepEqual(body.variables, { owner: "octo", name: "widgets", q: "om" });
});

void test("listMentionableUsers omits the query variable entirely for an empty search", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(JSON.stringify({ data: { repository: { mentionableUsers: { nodes: [] } } } }));
  await gh.github.listMentionableUsers("octo/widgets", "");
  const reqs = gh.requests();
  assert.equal(reqs.length, 1);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = reqs[0]?.body as { variables?: Record<string, unknown> };
  assert.ok(
    body.variables?.q === undefined,
    "an empty query is 'not provided', not an empty-string filter",
  );
});

void test("listMentionableUsers tolerates a repository-less response", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(JSON.stringify({ data: { repository: null } }));
  assert.deepEqual(await gh.github.listMentionableUsers("octo/widgets", ""), []);
});

void test("createPendingReviewAtCommit starts a pending review at the commit with one (range) comment, as a JSON body", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("node(id:", {
    status: 200,
    body: { data: { node: { number: 42, repository: { nameWithOwner: "octo/widgets" } } } },
  });
  gh.respondWhen("reviews", {
    status: 201,
    body: { id: 5, node_id: "PRR_c1", state: "PENDING" },
  });
  const target: PrTarget = { repo: "octo/widgets", number: 42, pullRequestId: "PR_42" };
  await gh.github.createPendingReviewAtCommit(target, "c1sha", {
    path: "f.txt",
    subjectType: "LINE",
    line: 6,
    side: "RIGHT",
    startLine: 5,
    startSide: "RIGHT",
    body: "range at c1",
  });
  assert.equal(gh.requests().length, 2);
  const restReq = gh.requests().find((r) => r.endpoint === "rest")!;
  assert.equal(restReq.method, "POST");
  assert.equal(restReq.path, "/repos/octo/widgets/pulls/42/reviews");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = restReq.body as Record<string, unknown>;
  assert.deepEqual(body, {
    commit_id: "c1sha",
    comments: [
      {
        path: "f.txt",
        body: "range at c1",
        line: 6,
        side: "RIGHT",
        start_line: 5,
        start_side: "RIGHT",
      },
    ],
  });
});

void test("addReviewCommentAtCommit joins the pending review via the commit-aware (deprecated) mutation", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        addPullRequestReviewComment: { comment: { id: "PRRC_1", diffHunk: "@@ -1 +1 @@\n+x" } },
      },
    }),
  );
  const result = await gh.github.addReviewCommentAtCommit("PRR_1", {
    commitId: "c1sha",
    path: "f.txt",
    position: 4,
    body: "at c1",
  });
  assert.deepEqual(result, { id: "PRRC_1", diffHunk: "@@ -1 +1 @@\n+x" });
  assert.equal(gh.requests().length, 1);
  const req = gh.requests().find((r) => r.endpoint === "graphql")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: Record<string, unknown> };
  assert.match(
    body.query,
    /addPullRequestReviewComment\(\s*input:\s*\{[\s,]*pullRequestReviewId:\s*\$reviewId[\s,]*commitOID:\s*\$commitId[\s,]*path:\s*\$path[\s,]*position:\s*\$position[\s,]*body:\s*\$body[\s,]*\}\s*\)/,
  );
  assert.deepEqual(body.variables, {
    reviewId: "PRR_1",
    commitId: "c1sha",
    path: "f.txt",
    position: 4,
    body: "at c1",
  });
});

void test("listReviewThreads handles 2 outer pages and drains overflowing comments across pages", async (t) => {
  const gh = fakeGitHub(t);
  const thread1 = {
    ...THREAD_NODE,
    id: "PRRT_1",
    comments: {
      nodes: [wireComment("c1"), wireComment("c2")],
      pageInfo: { hasNextPage: true, endCursor: "t1_c2" },
    },
  };
  const thread2 = {
    ...THREAD_NODE,
    id: "PRRT_2",
    comments: {
      nodes: [wireComment("c4")],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  };

  // Outer page 1 & 2 via respond() FIFO, drain via respondWhen("node(id:$threadId)")
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: true, endCursor: "page1_cur" },
              nodes: [thread1],
            },
          },
        },
      },
    }),
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [thread2],
            },
          },
        },
      },
    }),
  );

  // Drain follow-up for thread 1
  gh.respondWhen("node(id:$threadId)", {
    status: 200,
    body: {
      data: {
        node: {
          comments: {
            nodes: [wireComment("c3")],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  });

  const threads = await gh.github.listReviewThreads("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.equal(threads.length, 2);
  assert.deepEqual(
    threads.map((th) => th.id),
    ["PRRT_1", "PRRT_2"],
    "returns every thread once",
  );
  assert.deepEqual(
    threads[0]!.comments.map((c) => c.id),
    ["c1", "c2", "c3"],
    "thread 1 has all comments via drain",
  );
  assert.equal(threads[0]!.commentsTruncated, false);
  assert.deepEqual(
    threads[1]!.comments.map((c) => c.id),
    ["c4"],
  );

  const requests = gh.requests();
  assert.equal(requests.length, 3, "2 outer pages + 1 comment drain request");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const req1 = requests[0]!.body as { query: string; variables: Record<string, unknown> };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const req2 = requests[1]!.body as { query: string; variables: Record<string, unknown> };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const req3 = requests[2]!.body as { query: string; variables: Record<string, unknown> };
  assert.match(req1.query, /reviewThreads\(first:50,after:\$endCursor\)/);
  assert.match(req2.query, /reviewThreads\(first:50,after:\$endCursor\)/);
  assert.match(req3.query, /node\(id:\$threadId\)/);
  assert.equal(req1.variables.endCursor, undefined);
  assert.equal(req2.variables.endCursor, "page1_cur");
  assert.equal(req3.variables.threadId, "PRRT_1");
  assert.equal(req3.variables.endCursor, "t1_c2");
});
