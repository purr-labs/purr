// The native-review GraphQL surface, tested against an args-recording fake
// `gh`: every helper's exact query/mutation text and variable flags are
// asserted, since those argv arrays ARE the contract with GitHub.

import { test } from "node:test";
import assert from "node:assert/strict";

import * as github from "../src/github.ts";
import { computeChecksRollup, normalizeCheck } from "../src/checks.ts";
import { installFakeGh, type FakeGh } from "./helpers/fakeGh.ts";

const onlyCall = (gh: FakeGh): string[] => {
  const calls = gh.calls();
  assert.equal(calls.length, 1, "expected exactly one gh call");
  return calls[0]!;
};

void test("getPendingReview queries the viewer's PENDING review by repo and number", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { reviews: { nodes: [{ id: "PRR_1", body: "wip" }] } },
        },
      },
    }),
  );
  const pending = await github.getPendingReview("octo/widgets", 7);
  assert.deepEqual(pending, { id: "PRR_1", body: "wip" });
  const call = onlyCall(gh);
  assert.deepEqual(call.slice(0, 3), ["api", "graphql", "-f"]);
  assert.match(call[3]!, /reviews\(states:\[PENDING\],first:1\)\{nodes\{id body\}\}/);
  assert.deepEqual(call.slice(4), ["-f", "owner=octo", "-f", "name=widgets", "-F", "number=7"]);
});

void test("getPendingReview is null when no pending review exists", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }));
  assert.equal(await github.getPendingReview("octo/widgets", 7), null);
});

void test("createPendingReview adds an event-less review on the PR node", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_new", body: "" } } },
    }),
  );
  const created = await github.createPendingReview("PR_node");
  assert.deepEqual(created, { id: "PRR_new", body: "" });
  const call = onlyCall(gh);
  assert.match(
    call[3]!,
    /addPullRequestReview\(input:\{pullRequestId:\$pullRequestId,body:\$body\}\)/,
  );
  assert.ok(!call[3]!.includes("event"), "a pending review is created with NO event");
  assert.deepEqual(call.slice(4), ["-f", "pullRequestId=PR_node"], "no body variable when absent");
});

void test("createPendingReview carries a non-empty body at creation (GitHub can't add one later)", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_new", body: "overall" } } },
    }),
  );
  await github.createPendingReview("PR_node", "overall");
  assert.deepEqual(onlyCall(gh).slice(4), ["-f", "pullRequestId=PR_node", "-f", "body=overall"]);
});

void test("deletePendingReview discards by review node id", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("{}");
  await github.deletePendingReview("PRR_1");
  const call = onlyCall(gh);
  assert.match(call[3]!, /deletePullRequestReview\(input:\{pullRequestReviewId:\$reviewId\}\)/);
  assert.deepEqual(call.slice(4), ["-f", "reviewId=PRR_1"]);
});

void test("submitPendingReview submits with event and body", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({
      data: {
        submitPullRequestReview: {
          pullRequestReview: { state: "APPROVED", url: "https://x/pr/1#r1" },
        },
      },
    }),
  );
  const result = await github.submitPendingReview("PRR_1", "APPROVE", "ship it");
  assert.deepEqual(result, { state: "APPROVED", url: "https://x/pr/1#r1" });
  const call = onlyCall(gh);
  assert.match(
    call[3]!,
    /submitPullRequestReview\(input:\{pullRequestReviewId:\$reviewId,event:\$event,body:\$body\}\)/,
  );
  assert.deepEqual(call.slice(4), [
    "-f",
    "reviewId=PRR_1",
    "-f",
    "event=APPROVE",
    "-f",
    "body=ship it",
  ]);
});

void test("submitPendingReview omits an absent body variable entirely", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({
      data: { submitPullRequestReview: { pullRequestReview: { state: "COMMENTED", url: "u" } } },
    }),
  );
  await github.submitPendingReview("PRR_1", "COMMENT");
  assert.deepEqual(onlyCall(gh).slice(4), ["-f", "reviewId=PRR_1", "-f", "event=COMMENT"]);
});

void test("updatePendingReviewBody edits the review body", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("{}");
  await github.updatePendingReviewBody("PRR_1", "overall thoughts");
  const call = onlyCall(gh);
  assert.match(
    call[3]!,
    /updatePullRequestReview\(input:\{pullRequestReviewId:\$reviewId,body:\$body\}\)/,
  );
  assert.deepEqual(call.slice(4), ["-f", "reviewId=PRR_1", "-f", "body=overall thoughts"]);
});

void test("addReviewThread posts a single-line thread without start variables", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "PRRT_1" } } } }),
  );
  const id = await github.addReviewThread("PRR_1", {
    path: "src/a.ts",
    subjectType: "LINE",
    line: 12,
    side: "RIGHT",
    body: "hmm",
  });
  assert.equal(id, "PRRT_1");
  const call = onlyCall(gh);
  assert.match(
    call[3]!,
    /addPullRequestReviewThread\(input:\{pullRequestReviewId:\$reviewId,path:\$path,line:\$line,side:\$side,startLine:\$startLine,startSide:\$startSide,body:\$body,subjectType:\$subjectType\}\)/,
  );
  assert.deepEqual(call.slice(4), [
    "-f",
    "reviewId=PRR_1",
    "-f",
    "path=src/a.ts",
    "-F",
    "line=12",
    "-f",
    "side=RIGHT",
    "-f",
    "body=hmm",
  ]);
});

void test("addReviewThread posts a multi-line thread with startLine and startSide", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "PRRT_2" } } } }),
  );
  await github.addReviewThread("PRR_1", {
    path: "src/a.ts",
    subjectType: "LINE",
    line: 14,
    side: "RIGHT",
    startLine: 10,
    startSide: "RIGHT",
    body: "range comment",
  });
  assert.deepEqual(onlyCall(gh).slice(4), [
    "-f",
    "reviewId=PRR_1",
    "-f",
    "path=src/a.ts",
    "-F",
    "line=14",
    "-f",
    "side=RIGHT",
    "-F",
    "startLine=10",
    "-f",
    "startSide=RIGHT",
    "-f",
    "body=range comment",
  ]);
});

void test("addReviewThread posts a FILE-level thread with no line/side variables", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "PRRT_3" } } } }),
  );
  const id = await github.addReviewThread("PRR_1", {
    path: "src/a.ts",
    subjectType: "FILE",
    body: "this whole file needs a rewrite",
  });
  assert.equal(id, "PRRT_3");
  const call = onlyCall(gh);
  assert.match(
    call[3]!,
    /addPullRequestReviewThread\(input:\{pullRequestReviewId:\$reviewId,path:\$path,line:\$line,side:\$side,startLine:\$startLine,startSide:\$startSide,body:\$body,subjectType:\$subjectType\}\)/,
  );
  // line/side/startLine/startSide are undefined and must be omitted entirely
  // — gh treats a present `null` differently from an absent variable, and
  // GitHub's own mutation rejects LINE fields alongside subjectType FILE.
  assert.deepEqual(call.slice(4), [
    "-f",
    "reviewId=PRR_1",
    "-f",
    "path=src/a.ts",
    "-f",
    "body=this whole file needs a rewrite",
    "-f",
    "subjectType=FILE",
  ]);
});

/** GitHub's three shapes for "that line is outside my diff" (all verified live
 * 2026-09-24), each of which must surface as the same named refusal. */
const assertLineOutsideDiff = (label: RegExp) => (error: unknown) => {
  assert.ok(error instanceof github.LineOutsideDiffError, String(error));
  assert.match(error.message, label);
  return true;
};

void test("addReviewThread: GitHub's null thread (HTTP 200, no errors) is a LineOutsideDiffError", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ data: { addPullRequestReviewThread: { thread: null } } }));
  await assert.rejects(
    github.addReviewThread("PRR_1", {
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
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ data: { addPullRequestReviewThread: { thread: null } } }));
  await assert.rejects(
    github.addReviewThread("PRR_1", { path: "gone.ts", subjectType: "FILE", body: "hmm" }),
    (error: unknown) => {
      assert.ok(error instanceof Error && !(error instanceof github.LineOutsideDiffError));
      assert.match(error.message, /gone\.ts/);
      return true;
    },
  );
});

void test("createPendingReviewWithThread creates the review AND its one thread atomically", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_new", body: "" } } },
    }),
  );
  const id = await github.createPendingReviewWithThread("PR_node", {
    path: "a.ts",
    subjectType: "LINE",
    line: 9,
    side: "RIGHT",
    startLine: 4,
    startSide: "RIGHT",
    body: "range",
  });
  assert.equal(id, "PRR_new");
  const request = JSON.parse(gh.recorded()[0]!.stdin!);
  assert.deepEqual(request.variables.input, {
    pullRequestId: "PR_node",
    threads: [
      { path: "a.ts", line: 9, side: "RIGHT", startLine: 4, startSide: "RIGHT", body: "range" },
    ],
  });
});

void test("createPendingReviewWithThread: GitHub's 'Line could not be resolved' is a LineOutsideDiffError", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("!error:gh: Line could not be resolved");
  await assert.rejects(
    github.createPendingReviewWithThread("PR_node", {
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
  const gh = installFakeGh(t);
  gh.respond(
    '!error:gh: Validation Failed (HTTP 422)\n{"message":"Validation Failed","errors":[{"resource":"PullRequestReviewComment","code":"custom","field":"pull_request_review_thread.line","message":"could not be resolved"}]}',
  );
  await assert.rejects(
    github.createSingleComment("octo/widgets", 42, "headsha1", {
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
  const gh = installFakeGh(t);
  gh.respond("!error:gh: Something else broke (HTTP 500)");
  await assert.rejects(
    github.createSingleComment("octo/widgets", 42, "headsha1", {
      path: "src/a.ts",
      subjectType: "LINE",
      line: 7,
      side: "RIGHT",
      body: "the path could not be resolved",
    }),
    (error: unknown) => !(error instanceof github.LineOutsideDiffError),
  );
});

void test("createSingleComment posts a single-line comment via REST, no reviewId involved", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ node_id: "PRRC_single1" }));
  const id = await github.createSingleComment("octo/widgets", 42, "headsha1", {
    path: "src/a.ts",
    subjectType: "LINE",
    line: 12,
    side: "RIGHT",
    body: "hmm",
  });
  assert.equal(id, "PRRC_single1");
  assert.deepEqual(onlyCall(gh), [
    "api",
    "repos/octo/widgets/pulls/42/comments",
    "-f",
    "body=hmm",
    "-f",
    "commit_id=headsha1",
    "-f",
    "path=src/a.ts",
    "-F",
    "line=12",
    "-f",
    "side=RIGHT",
  ]);
});

void test("createSingleComment posts a multi-line comment with start_line and start_side", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ node_id: "PRRC_single2" }));
  await github.createSingleComment("octo/widgets", 42, "headsha1", {
    path: "src/a.ts",
    subjectType: "LINE",
    line: 14,
    side: "RIGHT",
    startLine: 10,
    startSide: "RIGHT",
    body: "range comment",
  });
  assert.deepEqual(onlyCall(gh), [
    "api",
    "repos/octo/widgets/pulls/42/comments",
    "-f",
    "body=range comment",
    "-f",
    "commit_id=headsha1",
    "-f",
    "path=src/a.ts",
    "-F",
    "line=14",
    "-f",
    "side=RIGHT",
    "-F",
    "start_line=10",
    "-f",
    "start_side=RIGHT",
  ]);
});

void test("createSingleComment posts a FILE-level comment via REST with subject_type=file, no line/side", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ node_id: "PRRC_single3" }));
  const id = await github.createSingleComment("octo/widgets", 42, "headsha1", {
    path: "src/a.ts",
    subjectType: "FILE",
    body: "whole-file single comment",
  });
  assert.equal(id, "PRRC_single3");
  assert.deepEqual(onlyCall(gh), [
    "api",
    "repos/octo/widgets/pulls/42/comments",
    "-f",
    "body=whole-file single comment",
    "-f",
    "commit_id=headsha1",
    "-f",
    "path=src/a.ts",
    "-f",
    "subject_type=file",
  ]);
});

void test("updateReviewComment and deleteReviewComment target one comment node", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("{}", "{}");
  await github.updateReviewComment("PRRC_1", "fixed wording");
  await github.deleteReviewComment("PRRC_1");
  const [update, remove] = gh.calls();
  assert.match(
    update![3]!,
    /updatePullRequestReviewComment\(input:\{pullRequestReviewCommentId:\$commentId,body:\$body\}\)/,
  );
  assert.deepEqual(update!.slice(4), ["-f", "commentId=PRRC_1", "-f", "body=fixed wording"]);
  assert.match(remove![3]!, /deletePullRequestReviewComment\(input:\{id:\$commentId\}\)/);
  assert.deepEqual(remove!.slice(4), ["-f", "commentId=PRRC_1"]);
});

void test("replyToThread replies by thread node id (GitHub decides pending vs immediate)", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("{}");
  await github.replyToThread("PRRT_1", "good point");
  const call = onlyCall(gh);
  assert.match(
    call[3]!,
    /addPullRequestReviewThreadReply\(input:\{pullRequestReviewThreadId:\$threadId,body:\$body\}\)/,
  );
  assert.deepEqual(call.slice(4), ["-f", "threadId=PRRT_1", "-f", "body=good point"]);
});

void test("resolve and unresolve mutate by thread id", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("{}", "{}");
  await github.resolveReviewThread("PRRT_1");
  await github.unresolveReviewThread("PRRT_1");
  const [resolve, unresolve] = gh.calls();
  assert.match(resolve![3]!, /resolveReviewThread\(input:\{threadId:\$threadId\}\)/);
  assert.match(unresolve![3]!, /unresolveReviewThread\(input:\{threadId:\$threadId\}\)/);
  assert.deepEqual(resolve!.slice(4), ["-f", "threadId=PRRT_1"]);
  assert.deepEqual(unresolve!.slice(4), ["-f", "threadId=PRRT_1"]);
});

void test("requestReview resolves the login to a user id, then requests with union:true", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({ data: { user: { id: "U_alice" } } }),
    JSON.stringify({ data: { requestReviews: { pullRequest: { id: "PR_1" } } } }),
  );
  await github.requestReview("PR_1", "alice");
  const [lookup, mutate] = gh.recorded();
  // The lookup is a plain flagged query (`-f`), the mutation an `--input -`
  // JSON body (array-typed `userIds` doesn't fit the flat `-f`/`-F` flags).
  // Every QUERY document also carries the budget meter's `rateLimit` selection
  // (free — same request); the mutation does not, since `rateLimit` is a field
  // on `Query`. See `withRateLimit` in src/github.ts.
  assert.deepEqual(lookup!.args, [
    "api",
    "graphql",
    "-f",
    "query=query($login:String!){user(login:$login){id} rateLimit { cost remaining resetAt } }",
    "-f",
    "login=alice",
  ]);
  assert.deepEqual(mutate!.args, ["api", "graphql", "--input", "-"]);
  const request = JSON.parse(mutate!.stdin!);
  assert.match(request.query, /requestReviews\(input:\$input\)/);
  assert.deepEqual(request.variables.input, {
    pullRequestId: "PR_1",
    userIds: ["U_alice"],
    union: true,
  });
});

void test("requestReview rejects when the login resolves to no GitHub user", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ data: { user: null } }));
  await assert.rejects(github.requestReview("PR_1", "ghost"), /no such GitHub user: ghost/);
  assert.equal(gh.calls().length, 1, "the mutation never fires without a resolved id");
});

void test("requestReview's failure is honest about the common cause: a bot/app participant, not a real user", async (t) => {
  // `user(login:)` only resolves GitHub's `User` type — never a Bot, which
  // is exactly what a PR's own comment authors (dependabot, a review bot)
  // can be, and purr's `/mentionable` participants merge those logins in
  // with no type info to filter them out first (see `mentionParticipants`
  // in server.ts). The message names that specifically, rather than
  // reading as a plain "typo'd the login" error.
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ data: { user: null } }));
  await assert.rejects(
    github.requestReview("PR_1", "copilot-pull-request-reviewer"),
    /bots, apps, and organizations can't be requested as reviewers\/assignees/,
  );
});

void test("removeReviewRequest deletes exactly the named reviewer via REST, never GraphQL", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("{}");
  await github.removeReviewRequest("octo/widgets", 7, "alice");
  const call = onlyCall(gh);
  // REST DELETE, not `requestReviews(union:false)` — see the function's doc
  // for why: union:false would replace the WHOLE set from a read-then-write,
  // racy against a concurrent add/remove on the same PR, where REST's delete
  // removes only the named login, atomically, with no read step at all.
  assert.deepEqual(call, [
    "api",
    "--method",
    "DELETE",
    "repos/octo/widgets/pulls/7/requested_reviewers",
    "-f",
    "reviewers[]=alice",
  ]);
});

void test("addAssignee resolves the login to a user id, then adds via GraphQL", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({ data: { user: { id: "U_bob" } } }),
    JSON.stringify({ data: { addAssigneesToAssignable: { clientMutationId: null } } }),
  );
  await github.addAssignee("PR_1", "bob");
  const [lookup, mutate] = gh.recorded();
  assert.deepEqual(lookup!.args, [
    "api",
    "graphql",
    "-f",
    "query=query($login:String!){user(login:$login){id} rateLimit { cost remaining resetAt } }",
    "-f",
    "login=bob",
  ]);
  assert.deepEqual(mutate!.args, ["api", "graphql", "--input", "-"]);
  const request = JSON.parse(mutate!.stdin!);
  assert.match(request.query, /addAssigneesToAssignable\(input:\$input\)/);
  assert.deepEqual(request.variables.input, { assignableId: "PR_1", assigneeIds: ["U_bob"] });
});

void test("addAssignee rejects when the login resolves to no GitHub user, without mutating", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ data: { user: null } }));
  await assert.rejects(github.addAssignee("PR_1", "ghost"), /no such GitHub user: ghost/);
  assert.equal(gh.calls().length, 1);
});

void test("removeAssignee resolves the login to a user id, then removes via GraphQL", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({ data: { user: { id: "U_bob" } } }),
    JSON.stringify({ data: { removeAssigneesFromAssignable: { clientMutationId: null } } }),
  );
  await github.removeAssignee("PR_1", "bob");
  const [, mutate] = gh.recorded();
  assert.deepEqual(mutate!.args, ["api", "graphql", "--input", "-"]);
  const request = JSON.parse(mutate!.stdin!);
  assert.match(request.query, /removeAssigneesFromAssignable\(input:\$input\)/);
  assert.deepEqual(request.variables.input, { assignableId: "PR_1", assigneeIds: ["U_bob"] });
});

/* --------------------------------------------------------- commitChecksRollups */

void test("commitChecksRollups gives a check run the same identity as the head's rollup does", async (t) => {
  // The head's rollup (gh pr view) reports a run's workflow flat; this GraphQL
  // query nests it under the suite. If the two shapes reached normalizeCheck
  // differently, one run would get two check keys, and the head's fingerprint
  // would flap between them — publishing an update event every poll.
  const gh = installFakeGh(t);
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
  const map = await github.commitChecksRollups("octo/widgets", 7);
  const fromCommitQuery = normalizeCheck(map.get("h1")![0]!);
  const fromHeadRollup = normalizeCheck({
    __typename: "CheckRun",
    name: "lint",
    workflowName: "CI",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    completedAt: "2026-09-24T00:00:00Z",
  });
  assert.equal(fromCommitQuery.checkKey, fromHeadRollup.checkKey);
  assert.equal(fromCommitQuery.workflowName, "CI");
  assert.match(onlyCall(gh).join(" "), /checkSuite\{ ?workflowRun\{ ?workflow\{ ?name/);
});

void test("commitChecksRollups keys each commit's raw contexts by oid", async (t) => {
  const gh = installFakeGh(t);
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
  const map = await github.commitChecksRollups("octo/widgets", 7);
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
  const call = onlyCall(gh);
  assert.deepEqual(call.slice(0, 2), ["api", "graphql"]);
  const queryArg = call.find((a) => a.startsWith("query="));
  assert.match(queryArg!, /commits\(first:100\)/);
  assert.match(queryArg!, /contexts\(first:100\)/);
});

void test("commitChecksRollups' query asks for the duration-bearing fields, and a completed check's timestamps survive to computeChecksRollup", async (t) => {
  const gh = installFakeGh(t);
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
  const map = await github.commitChecksRollups("octo/widgets", 7);
  const call = onlyCall(gh);
  const queryArg = call.find((a) => a.startsWith("query="))!;
  // The regression this pins: the query used to select only
  // `name conclusion status detailsUrl` for CheckRun (and `context state
  // targetUrl` for StatusContext), never the timestamps `normalizeCheck`
  // needs to compute a duration — every commit check rendered "running…"
  // forever, even for a check that finished days ago.
  assert.match(queryArg, /CheckRun\{[^}]*startedAt[^}]*completedAt/);
  assert.match(queryArg, /StatusContext\{[^}]*createdAt/);
  const rollup = computeChecksRollup(map.get("c1")!);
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
  const gh = installFakeGh(t);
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
  const map = await github.commitChecksRollups("octo/widgets", 7);
  assert.equal(map.get("c1")?.length, 100);
});

void test("addReaction and removeReaction take a subject id and content", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("{}", "{}");
  await github.addReaction("PRRC_1", "ROCKET");
  await github.removeReaction("IC_1", "EYES");
  const [add, remove] = gh.calls();
  assert.match(add![3]!, /addReaction\(input:\{subjectId:\$subjectId,content:\$content\}\)/);
  assert.deepEqual(add!.slice(4), ["-f", "subjectId=PRRC_1", "-f", "content=ROCKET"]);
  assert.match(remove![3]!, /removeReaction\(input:\{subjectId:\$subjectId,content:\$content\}\)/);
  assert.deepEqual(remove!.slice(4), ["-f", "subjectId=IC_1", "-f", "content=EYES"]);
});

void test("addConversationComment posts to the PR node", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("{}");
  await github.addConversationComment("PR_node", "top-level note");
  const call = onlyCall(gh);
  assert.match(call[3]!, /addComment\(input:\{subjectId:\$subjectId,body:\$body\}\)/);
  assert.deepEqual(call.slice(4), ["-f", "subjectId=PR_node", "-f", "body=top-level note"]);
});

void test("addConversationComment passes a body containing an @mention through verbatim — no escaping to mangle", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("{}");
  const body = "@claude please take a look, cc @copilot";
  await github.addConversationComment("PR_node", body);
  const call = onlyCall(gh);
  // `-f body=…` is a separate argv entry, not text spliced into the query
  // string — gh (and the GraphQL variable it becomes) never sees `@claude`
  // as anything but ordinary body text, so nothing here could mangle it.
  assert.deepEqual(call.slice(4), ["-f", "subjectId=PR_node", `-f`, `body=${body}`]);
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

/** A one-thread `--slurp` page whose comments connection is handed in. */
const threadsPage = (comments: unknown): string =>
  JSON.stringify([
    {
      data: {
        repository: {
          pullRequest: { reviewThreads: { nodes: [{ ...THREAD_NODE, comments }] } },
        },
      },
    },
  ]);

/** A `node(id:)` follow-up page for the per-thread comment drain. */
const commentsPage = (nodes: unknown[], pageInfo: unknown): string =>
  JSON.stringify({ data: { node: { comments: { nodes, pageInfo } } } });

void test("listReviewThreads paginates and maps GitHub's wire shape to the payload", async (t) => {
  const gh = installFakeGh(t);
  // --slurp yields an array of pages; two pages prove the flattening.
  gh.respond(
    JSON.stringify([
      { data: { repository: { pullRequest: { reviewThreads: { nodes: [THREAD_NODE] } } } } },
      { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } },
    ]),
  );
  const threads = await github.listReviewThreads("octo/widgets", 7);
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
  const call = onlyCall(gh);
  assert.deepEqual(call.slice(0, 4), ["api", "graphql", "--paginate", "--slurp"]);
  assert.match(call[5]!, /reviewThreads\(first:50,after:\$endCursor\)/);
  assert.match(call[5]!, /pageInfo\{hasNextPage endCursor\}/);
  // The placement rule (web/src/lib/threadPlacement.ts) needs the original
  // range and, per comment, the commit it was written against plus GitHub's
  // own snippet of that diff.
  assert.match(call[5]!, /originalLine originalStartLine/);
  assert.match(call[5]!, /originalCommit\{oid\} commit\{oid\} diffHunk/);
  // The nested comments connection carries its own pageInfo (the overflow
  // signal for the per-thread drain) — AFTER the outer connection's, which
  // gh's --paginate must keep finding first.
  assert.match(call[5]!, /comments\(first:100\)\{nodes\{/);
  const outerPageInfo = call[5]!.indexOf("pageInfo{hasNextPage endCursor}");
  const commentsConnection = call[5]!.indexOf("comments(first:100)");
  assert.ok(outerPageInfo >= 0 && outerPageInfo < commentsConnection);
  assert.equal(call[5]!.split("pageInfo{hasNextPage endCursor}").length, 3, "two pageInfos");
  assert.deepEqual(call.slice(6), ["-f", "owner=octo", "-f", "name=widgets", "-F", "number=7"]);
});

void test("listReviewThreads drains a 100+-comment thread with node(id:) follow-ups, in order", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    threadsPage({
      nodes: [wireComment("c1"), wireComment("c2")],
      pageInfo: { hasNextPage: true, endCursor: "CUR_page1" },
    }),
    commentsPage([wireComment("c3")], { hasNextPage: true, endCursor: "CUR_page2" }),
    commentsPage([wireComment("c4"), wireComment("c5")], { hasNextPage: false, endCursor: null }),
  );
  const threads = await github.listReviewThreads("octo/widgets", 7);
  assert.equal(threads.length, 1);
  assert.deepEqual(
    threads[0]!.comments.map((comment) => comment.id),
    ["c1", "c2", "c3", "c4", "c5"],
    "pages reassemble in GitHub's order",
  );
  assert.equal(threads[0]!.commentsTruncated, false, "a full drain is not truncated");
  const calls = gh.calls();
  assert.equal(calls.length, 3, "one sweep + two drain pages");
  const [, drain1, drain2] = calls;
  // The drain query targets the thread node and shares the sweep's comment fields.
  assert.match(drain1![3]!, /node\(id:\$threadId\)/);
  assert.match(drain1![3]!, /\.\.\. on PullRequestReviewThread/);
  assert.match(drain1![3]!, /comments\(first:100,after:\$endCursor\)/);
  assert.match(
    drain1![3]!,
    /id databaseId body createdAt url state viewerCanUpdate viewerCanDelete/,
  );
  assert.deepEqual(drain1!.slice(4), ["-f", "threadId=PRRT_9", "-f", "endCursor=CUR_page1"]);
  assert.deepEqual(drain2!.slice(4), ["-f", "threadId=PRRT_9", "-f", "endCursor=CUR_page2"]);
});

void test("listReviewThreads stops draining at the safety cap and logs", async (t) => {
  const gh = installFakeGh(t);
  const logged = t.mock.method(console, "error", () => {});
  const hundred = Array.from({ length: 100 }, (_, index) => wireComment(`c${index}`));
  gh.respond(
    threadsPage({ nodes: hundred, pageInfo: { hasNextPage: true, endCursor: "CUR" } }),
    // 19 more full pages reach 2000 with hasNextPage still (wrongly) true.
    ...Array.from({ length: 19 }, () =>
      commentsPage(hundred, { hasNextPage: true, endCursor: "CUR" }),
    ),
  );
  const threads = await github.listReviewThreads("octo/widgets", 7);
  assert.equal(threads[0]!.comments.length, 2000, "capped exactly, not looping forever");
  assert.equal(threads[0]!.commentsTruncated, true, "the payload says the thread is incomplete");
  assert.equal(gh.calls().length, 20, "no request past the cap");
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /truncating to the cap/);
});

void test("an over-full final page never leaks comments past the cap", async (t) => {
  const gh = installFakeGh(t);
  t.mock.method(console, "error", () => {});
  // 1950 up front, then a 100-comment page lands at 2050 — sliced back to 2000.
  const bulk = Array.from({ length: 1950 }, (_, index) => wireComment(`c${index}`));
  const hundred = Array.from({ length: 100 }, (_, index) => wireComment(`d${index}`));
  gh.respond(
    threadsPage({ nodes: bulk, pageInfo: { hasNextPage: true, endCursor: "CUR" } }),
    commentsPage(hundred, { hasNextPage: true, endCursor: "CUR" }),
  );
  const threads = await github.listReviewThreads("octo/widgets", 7);
  assert.equal(threads[0]!.comments.length, 2000, "sliced to the cap, not 2050");
  assert.equal(threads[0]!.commentsTruncated, true);
});

void test("a failed drain page keeps the comments already fetched and logs", async (t) => {
  const gh = installFakeGh(t);
  const logged = t.mock.method(console, "error", () => {});
  gh.respond(
    threadsPage({
      nodes: [wireComment("c1")],
      pageInfo: { hasNextPage: true, endCursor: "CUR_page1" },
    }),
    "!error",
  );
  const threads = await github.listReviewThreads("octo/widgets", 7);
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
  const gh = installFakeGh(t);
  const logged = t.mock.method(console, "error", () => {});
  gh.respond(
    threadsPage({
      nodes: [wireComment("c1")],
      pageInfo: { hasNextPage: true, endCursor: "CUR_page1" },
    }),
    JSON.stringify({ data: { node: null } }),
  );
  const threads = await github.listReviewThreads("octo/widgets", 7);
  assert.deepEqual(
    threads[0]!.comments.map((comment) => comment.id),
    ["c1"],
  );
  assert.equal(threads[0]!.commentsTruncated, true);
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0]!.arguments[0]), /vanished mid-drain/);
});

void test("listConversationComments paginates the PR conversation with reactions", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify([
      {
        data: {
          repository: {
            pullRequest: {
              comments: {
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
      },
    ]),
  );
  const comments = await github.listConversationComments("octo/widgets", 7);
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
  const call = onlyCall(gh);
  assert.deepEqual(call.slice(0, 4), ["api", "graphql", "--paginate", "--slurp"]);
  assert.match(call[5]!, /comments\(first:100,after:\$endCursor\)/);
  assert.match(call[5]!, /viewerCanUpdate viewerCanDelete/, "edit permissions ride the query");
  assert.match(call[5]!, /id databaseId body createdAt url viewerCanUpdate/, "url rides the query");
});

void test("listConversationComments drops a comment url that isn't a github.com link", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify([
      {
        data: {
          repository: {
            pullRequest: {
              comments: {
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
      },
    ]),
  );
  const comments = await github.listConversationComments("octo/widgets", 7);
  assert.equal(comments[0]!.url, null);
});

void test("listReviewThreads drops a comment url that isn't a github.com link", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    threadsPage({
      nodes: [{ ...wireComment("c1"), url: "https://evil.example/discussion_r1" }],
    }),
  );
  const threads = await github.listReviewThreads("octo/widgets", 7);
  assert.equal(threads[0]!.comments[0]!.url, null);
});

void test("updateIssueComment edits a conversation comment by node id", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("{}");
  await github.updateIssueComment("IC_1", "edited");
  const call = onlyCall(gh);
  assert.match(call[3]!, /updateIssueComment\(input:\{id:\$commentId,body:\$body\}\)/);
  assert.deepEqual(call.slice(4), ["-f", "commentId=IC_1", "-f", "body=edited"]);
});

void test("deleteIssueComment deletes a conversation comment by node id", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("{}");
  await github.deleteIssueComment("IC_1");
  const call = onlyCall(gh);
  assert.match(call[3]!, /deleteIssueComment\(input:\{id:\$commentId\}\)/);
  assert.deepEqual(call.slice(4), ["-f", "commentId=IC_1"]);
});

void test("a gh failure rejects with the underlying error", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("!error");
  await assert.rejects(github.resolveReviewThread("PRRT_1"));
});

void test("createPendingReviewWithThreads sends ONE atomic mutation as a JSON stdin body", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_atomic", body: "b" } } },
    }),
  );
  const created = await github.createPendingReviewWithThreads("PR_node", "b", [
    { path: "a.ts", line: 3, side: "RIGHT", body: "one" },
    { path: "b.ts", line: 9, side: "RIGHT", startLine: 4, startSide: "RIGHT", body: "range" },
  ]);
  assert.deepEqual(created, { id: "PRR_atomic", body: "b" });
  const [call] = gh.recorded();
  assert.deepEqual(call!.args, ["api", "graphql", "--input", "-"]);
  const request = JSON.parse(call!.stdin!);
  assert.match(request.query, /addPullRequestReview\(input:\$input\)/);
  assert.deepEqual(request.variables.input, {
    pullRequestId: "PR_node",
    body: "b",
    threads: [
      { path: "a.ts", line: 3, side: "RIGHT", body: "one" },
      { path: "b.ts", line: 9, side: "RIGHT", startLine: 4, startSide: "RIGHT", body: "range" },
    ],
  });
});

void test("createPendingReviewWithThreads omits an empty body from the input", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_atomic", body: "" } } },
    }),
  );
  await github.createPendingReviewWithThreads("PR_node", "", [
    { path: "a.ts", line: 3, side: "RIGHT", body: "one" },
  ]);
  const request = JSON.parse(gh.recorded()[0]!.stdin!);
  assert.equal("body" in request.variables.input, false);
});

/* ------------------------------------------------------- listMentionableUsers */

void test("listMentionableUsers queries repository.mentionableUsers with the search string", async (t) => {
  const gh = installFakeGh(t);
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
  const users = await github.listMentionableUsers("octo/widgets", "om");
  assert.deepEqual(users, [
    { login: "octocat", name: undefined, avatarUrl: "https://x/o.png" },
    { login: "someone", name: "Some One", avatarUrl: "https://x/s.png" },
  ]);
  const call = onlyCall(gh);
  assert.deepEqual(call.slice(0, 3), ["api", "graphql", "-f"]);
  assert.match(
    call[3]!,
    /mentionableUsers\(first:100,query:\$q\)\{\s*nodes\{login name avatarUrl\}/,
  );
  assert.match(call[3]!, /repository\(owner:\$owner,name:\$name\)/);
  assert.ok(
    !call[3]!.includes("pullRequest("),
    "mentionableUsers is scoped to the repo, not the PR",
  );
  assert.deepEqual(call.slice(4), ["-f", "owner=octo", "-f", "name=widgets", "-f", "q=om"]);
});

void test("listMentionableUsers omits the query variable entirely for an empty search", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ data: { repository: { mentionableUsers: { nodes: [] } } } }));
  await github.listMentionableUsers("octo/widgets", "");
  const call = onlyCall(gh);
  assert.ok(!call.includes("q="), "an empty query is 'not provided', not an empty-string filter");
});

void test("listMentionableUsers tolerates a repository-less response", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ data: { repository: null } }));
  assert.deepEqual(await github.listMentionableUsers("octo/widgets", ""), []);
});

void test("createPendingReviewAtCommit starts a pending review at the commit with one (range) comment, as a JSON body", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ id: 5, node_id: "PRR_c1", state: "PENDING" }));
  await github.createPendingReviewAtCommit("octo/widgets", 42, "c1sha", {
    path: "f.txt",
    subjectType: "LINE",
    line: 6,
    side: "RIGHT",
    startLine: 5,
    startSide: "RIGHT",
    body: "range at c1",
  });
  const [call] = gh.recorded();
  assert.deepEqual(call!.args, ["api", "repos/octo/widgets/pulls/42/reviews", "--input", "-"]);
  // No `event`: GitHub leaves the review PENDING.
  assert.deepEqual(JSON.parse(call!.stdin!), {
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
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({
      data: {
        addPullRequestReviewComment: { comment: { id: "PRRC_1", diffHunk: "@@ -1 +1 @@\n+x" } },
      },
    }),
  );
  const result = await github.addReviewCommentAtCommit("PRR_1", {
    commitId: "c1sha",
    path: "f.txt",
    position: 4,
    body: "at c1",
  });
  assert.deepEqual(result, { id: "PRRC_1", diffHunk: "@@ -1 +1 @@\n+x" });
  const call = onlyCall(gh);
  assert.match(
    call[3]!,
    /addPullRequestReviewComment\(input:\{pullRequestReviewId:\$reviewId,commitOID:\$commitId,path:\$path,position:\$position,body:\$body\}\)/,
  );
  assert.deepEqual(call.slice(4), [
    "-f",
    "reviewId=PRR_1",
    "-f",
    "commitId=c1sha",
    "-f",
    "path=f.txt",
    "-F",
    "position=4",
    "-f",
    "body=at c1",
  ]);
});
