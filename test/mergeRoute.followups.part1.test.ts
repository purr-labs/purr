// The merge routes (GET/POST .../merge, POST .../merge/delete-branch) — a real
// server against a recording fake `gh`, same scratch-origin shape as
// reviewersAssigneesRoute.test.ts.
//
// THE RULE THIS FILE ENFORCES: no test in it may ever merge a real PR. Every
// fixture installs `fakeGitHub(t, { defaultDeny: true })`, which exits 1 on
// ANY GraphQL body containing `mutation` unless a `respondWhen` rule was
// registered for it, and on any unanswered call at all. So a test that forgets a
// rule fails loudly rather than silently receiving `{}`, and a mutation can only
// ever reach the fake. Tests that must NOT merge assert the negative out loud
// (`noMergeMutation`) rather than inferring it from a 4xx.
//
// This file: deleteBranch, the retry route, and GitHub's refusals.
// The shared fixture is in test/helpers/mergeRouteFixture.ts.

import { test } from "node:test";
import assert from "node:assert/strict";

import { reportGitHubFailure } from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import type { MergeBoxPayload, MergeResultPayload } from "@purr/api-types";
import { CANCELS, type CancelContext } from "../src/mergeService.ts";
import { http, httpError } from "./helpers/asyncMergeHttp.ts";
import {
  boxJson,
  json,
  openFixture,
  noSubmission,
  mergeBody,
  postJson,
  mutationInput,
  mergedStatus,
  respondStatusRefetches,
  respondAsyncMerged,
  fixtureStore,
  MERGE_PUT,
  MERGE_UUID,
} from "./helpers/mergeRouteFixture.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";

/* --------------------------------------------------- deleteBranch (§1.7) */

void test("deleteBranch: true deletes the head ref, only AFTER the merge succeeded", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  respondAsyncMerged(gh, headOid);
  // The ref read right before any deletion: still at the merged head.
  gh.respondWhen("HeadRefOid", JSON.stringify({ data: { node: { target: { oid: headOid } } } }));
  gh.respondWhen("deleteRef", JSON.stringify({ data: { deleteRef: { clientMutationId: null } } }));
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { deleteBranch: true }));
  assert.equal(res.status, 200);
  assert.equal((await json<{ branchDeleted: boolean }>(res)).branchDeleted, true);
  // The ref id came from purr's OWN box read, never from the client (§3.6).
  assert.equal(mutationInput(gh, "deleteRef")?.refId, "REF_feature");
  // Ordering: the merge is recorded before the deletion, never the other way.
  const requests = gh.requests();
  const putIndex = requests.findIndex((r) => r.method === "PUT" && r.path.includes("merge-async"));
  const deleteIndex = requests.findIndex(
    (r) =>
      r.endpoint === "graphql" &&
      typeof r.body === "object" &&
      r.body !== null &&
      "query" in r.body &&
      String((r.body as { query?: unknown }).query).includes("deleteRef"),
  );
  assert.ok(putIndex >= 0 && deleteIndex > putIndex, "deletion preceded the merge");
});

void test("a head branch that moved after the merge is not deleted", async (t) => {
  // A push that lands while the merge request is in flight is kept: deleting the
  // branch now would destroy commits the user never saw (§1.7).
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  respondAsyncMerged(gh, headOid);
  // `deleteHeadRefAfterMerge` reads the ref; someone pushed since the merge.
  gh.respondWhen("HeadRefOid", JSON.stringify({ data: { node: { target: { oid: "moved" } } } }));
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { deleteBranch: true }));
  assert.equal(res.status, 200);
  const body = await json<{ branchDeleted: boolean; branchDeleteError?: string }>(res);
  assert.equal(body.branchDeleted, false);
  assert.match(body.branchDeleteError!, /moved after the merge/);
  assert.equal(mutationInput(gh, "deleteRef"), null, "the moved ref must not be deleted");
});

void test("a failed deleteRef still answers 200 — the merge already happened", async (t) => {
  // The merge succeeded; failing the response here would tell the user their merge
  // failed when it did not (§1.7).
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  respondAsyncMerged(gh, headOid);
  gh.respondWhen("HeadRefOid", JSON.stringify({ data: { node: { target: { oid: headOid } } } }));
  gh.respondWhen("deleteRef", "!error:GraphQL: Branch is protected and cannot be deleted");
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { deleteBranch: true }));
  assert.equal(res.status, 200, "reporting a failed merge the user DID land is the worse lie");
  const body = await json<MergeResultPayload>(res);
  assert.equal(body.branchDeleted, false);
  assert.match(body.branchDeleteError!, /protected/);
  assert.equal(body.checks.prState, "MERGED", "the merge itself is reported as having landed");
});

void test("deleteBranch: true is ignored for a fork head the box never offered", async (t) => {
  // A stale client can ask; the box's own `offered` is what decides.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { headRepository: { id: "R_fork" } } }),
  );
  respondAsyncMerged(gh, headOid);
  // The ref read right before any deletion: still at the merged head.
  gh.respondWhen("HeadRefOid", JSON.stringify({ data: { node: { target: { oid: headOid } } } }));
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { deleteBranch: true }));
  assert.equal(res.status, 200);
  assert.equal((await json<{ branchDeleted: boolean }>(res)).branchDeleted, false);
  assert.equal(mutationInput(gh, "deleteRef"), null, "no deleteRef for a fork head");
});

void test("POST .../merge/delete-branch deletes the head of a merged PR", async (t) => {
  // The post-merge box's retry button (§1.7): its own mutation, through its own route.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: { state: "MERGED" } }));
  gh.respondWhen("deleteRef", JSON.stringify({ data: { deleteRef: { clientMutationId: null } } }));
  const res = await postJson(`${pr}/merge/delete-branch`, {});
  assert.equal(res.status, 200);
  assert.equal((await json<{ branchDeleted: boolean }>(res)).branchDeleted, true);
  assert.equal(mutationInput(gh, "deleteRef")?.refId, "REF_feature");
});

void test("POST .../merge/delete-branch refuses an unmerged PR without deleting", async (t) => {
  // Refuses BEFORE any deleteRef: an unmerged PR's branch must not be destroyed.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: { state: "OPEN" } }));
  const res = await postJson(`${pr}/merge/delete-branch`, {});
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "not_mergeable");
  noSubmission(gh);
});

void test("POST .../merge/delete-branch is a satisfied 200 when the branch is already gone", async (t) => {
  // A colleague deleted it, or GitHub did automatically: the caller's goal is met.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { state: "MERGED", headRef: null } }),
  );
  const res = await postJson(`${pr}/merge/delete-branch`, {});
  assert.equal(res.status, 200);
  assert.equal((await json<{ branchDeleted: boolean }>(res)).branchDeleted, true);
  noSubmission(gh);
});

void test("POST .../merge/delete-branch 503s offline and 403s with the kill switch", async (t) => {
  const { pr, gh } = await openFixture(t);
  process.env.PURR_NO_MERGE = "1";
  assert.equal((await postJson(`${pr}/merge/delete-branch`, {})).status, 403);
  delete process.env.PURR_NO_MERGE;
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  assert.equal((await postJson(`${pr}/merge/delete-branch`, {})).status, 503);
  noSubmission(gh);
});

void test("CANCELS rows at module scope are pure objects reading only parameters", () => {
  const dummyRef = { owner: "octo", repo: "smoke", number: 1, baseRefName: "main" };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const dummySession = {
    repo: "octo/smoke",
    pr: { id: "PR_1", number: 1, baseRefName: "main" },
  } as unknown as import("../src/review.ts").Session;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const dummyBox = {
    prState: "OPEN",
    mergeStateStatus: "CLEAN",
    isDraft: false,
    writeAccess: false,
    cancelActions: [],
    branchDeletion: { offered: false, fork: false, defaultBranch: false },
  } as unknown as MergeBoxPayload;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const dummyRead = {
    headBranch: null,
  } as unknown as import("../src/providers/operations.ts").MergeGateRead;
  const gate: import("@purr/api-types").MergeErrorPayload["gate"] = {
    status: "CLEAN",
    isDraft: false,
    state: "OPEN",
  };
  const ctx: CancelContext = {
    session: dummySession,
    ref: dummyRef,
    box: dummyBox,
    read: dummyRead,
    gate,
  };

  const deleteBranchRefusal = CANCELS["delete-branch"].refuse(ctx);
  assert.equal(deleteBranchRefusal?.code, "not_mergeable");

  const disableAutoRefusal = CANCELS["disable-auto"].refuse(ctx);
  assert.equal(disableAutoRefusal?.code, "forbidden");
});

/* --------------------------------------- GitHub's other refusals, mapped */

for (const [message, code] of [
  ["Pull Request is not mergeable", "not_mergeable"],
  ["Base branch was modified. Review and try the merge again.", "base_moved"],
  ["Squash merges are not allowed on this repository", "method_not_allowed"],
  ["The branch must not contain merge commits", "rebase_conflict"],
  ["Resource not accessible by integration", "forbidden"],
  ["Something new GitHub says", "unknown"],
] as const) {
  void test(`a merge-async refusal "${message.slice(0, 35)}…" answers 409 ${code}`, async (t) => {
    const { pr, headOid, gh } = await openFixture(t);
    gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
    gh.respondWhen(
      MERGE_PUT,
      httpError("400 Bad Request", { status: "failed", details: { message } }),
    );
    respondStatusRefetches(gh, headOid);
    const res = await postJson(`${pr}/merge`, mergeBody(headOid));
    assert.equal(res.status, 409);
    const body = await json<{ code: string; error: string; operation?: { state: string } }>(res);
    assert.equal(body.code, code);
    // GitHub's own words survive to the user, whatever the code.
    assert.ok(body.error.includes(message), `${body.error} does not carry ${message}`);
    assert.equal(body.operation?.state, "failed");
  });
}

void test("a merge that fails after GitHub accepts it answers 409 with the operation's own result, no code inside", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen(
    MERGE_PUT,
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
  );
  for (let i = 0; i < 3; i++) {
    gh.respondWhen(
      `merge-async/${MERGE_UUID}`,
      httpError("400 Bad Request", {
        status: "failed",
        details: { message: "Pull Request is not mergeable" },
      }),
    );
  }
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  const body = await json<{
    code: string;
    error: string;
    operation?: { state: string; result?: Record<string, unknown> };
  }>(res);
  assert.equal(body.code, "not_mergeable");
  assert.equal(body.error, "Pull Request is not mergeable");
  assert.equal(body.operation?.state, "failed");
  assert.deepEqual(body.operation?.result, { message: "Pull Request is not mergeable" });
});

void test("a PUT that gets no answer is an unknown outcome, never re-sent", async (t) => {
  // GitHub may have accepted it before the answer was lost (async-merge spec §3.6).
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen(MERGE_PUT, "!error:dial tcp: lookup api.github.com: no such host");
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  assert.equal((await json<MergeResultPayload>(res)).operation.state, "outcome_unknown");
  const puts = (): number =>
    gh.requests().filter((r) => r.method === "PUT" && r.path.includes("merge-async")).length;
  assert.equal(puts(), 1);
  // A second attempt is refused until the unknown outcome is dismissed.
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const again = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(again.status, 409);
  const refused = await json<{ code: string; error: string }>(again);
  assert.equal(refused.code, "outcome_unknown");
  assert.equal(
    refused.error,
    "an earlier merge's outcome is unknown — check it on GitHub, then dismiss it",
  );
  assert.equal(puts(), 1, "an uncertain submission is never re-sent");
});

for (const [label, answer] of [
  ["a 502 from a gateway", httpError("502 Bad Gateway", { message: "upstream response lost" })],
  ["a 500", httpError("500 Internal Server Error", { message: "Server Error" })],
  ["a 504", httpError("504 Gateway Timeout", { message: "timeout" })],
  ["a 200 whose body says nothing", http("200 OK", { unexpected: true })],
] as const) {
  void test(`${label} on the PUT is an unknown outcome, never a failure that permits a retry`, async (t) => {
    // GitHub may have accepted the merge before the gateway lost its answer:
    // only a definitive refusal (4xx) is a failure (async-merge spec §3.6).
    const { pr, headOid, gh } = await openFixture(t);
    gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
    gh.respondWhen(MERGE_PUT, answer);
    respondStatusRefetches(gh, headOid);
    const res = await postJson(`${pr}/merge`, mergeBody(headOid));
    const body = await json<{ operation?: { state: string } }>(res);
    assert.equal(body.operation?.state, "outcome_unknown");
    gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
    const again = await postJson(`${pr}/merge`, mergeBody(headOid));
    assert.equal(again.status, 409);
    assert.equal((await json<{ code: string }>(again)).code, "outcome_unknown");
    assert.equal(
      gh.requests().filter((r) => r.method === "PUT" && r.path.includes("merge-async")).length,
      1,
      "never re-sent",
    );
  });
}

void test("GitHub's answer to the PUT is durable before any follow-up read", async (t) => {
  // A crash while a status refresh hangs must not lose an accepted merge's uuid:
  // another process recovers the op only from the record (async-merge §3.6).
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen(
    MERGE_PUT,
    http("202 Accepted", { status: "pending", details: { uuid: "accepted-uuid" } }),
  );
  for (let i = 0; i < 3; i++) {
    gh.respondWhen("merge-async/accepted-uuid", http("200 OK", { status: "merged", details: {} }));
  }
  const refresh = gh.respondWhenGated(
    "PurrPullRequestStatus",
    rawPrResponse(mergedStatus(headOid)),
  );
  const request = postJson(`${pr}/merge`, mergeBody(headOid));
  await refresh.reached();
  const [files] = await fixtureStore().list("octo/smoke#1");
  assert.equal(files?.submitted?.uuid, "accepted-uuid");
  refresh.release();
  respondStatusRefetches(gh, headOid);
  assert.equal((await request).status, 200);
});

// Its own deadline: with the bound removed the request hangs, and this fails
// in bounded time instead of waiting on the runner.
void test(
  "a follow-up status refresh that hangs does not hold the merge's answer",
  { timeout: 10_000 },
  async (t) => {
    const { pr, headOid, gh } = await openFixture(t, { ackTimeoutMs: 50 });
    gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
    gh.respondWhen(
      MERGE_PUT,
      http("202 Accepted", { status: "pending", details: { uuid: "hung-uuid" } }),
    );
    for (let i = 0; i < 3; i++) {
      gh.respondWhen("merge-async/hung-uuid", http("200 OK", { status: "merged", details: {} }));
    }
    const refresh = gh.respondWhenGated(
      "PurrPullRequestStatus",
      rawPrResponse(mergedStatus(headOid)),
    );
    const res = await postJson(`${pr}/merge`, mergeBody(headOid));
    assert.equal(res.status, 200);
    assert.equal((await json<MergeResultPayload>(res)).operation.state, "merged");
    refresh.release();
  },
);

/* -------------------------------------- finding 2: the retry route's own gate */

for (const [label, over] of [
  ["a fork head", { pr: { headRepository: { id: "R_fork" } } }],
  ["the repository's default branch", { pr: { headRef: { id: "REF_main", name: "main" } } }],
  ["a repo that deletes the head itself", { repository: { deleteBranchOnMerge: true } }],
] as const) {
  void test(`POST .../merge/delete-branch refuses ${label}, zero deleteRef`, async (t) => {
    // The retry button must not be able to do something the thing it retries could
    // not. It used to check only "merged, and a head ref exists", so it would
    // happily delete a FORK's head — or `main` — neither of which the box ever
    // offered a checkbox for.
    const { pr, headOid, gh } = await openFixture(t);
    gh.respondWhen(
      "viewerMergeHeadlineText",
      boxJson(headOid, {
        ...over,
        pr: { state: "MERGED", ...("pr" in over ? over.pr : {}) },
      }),
    );
    const res = await postJson(`${pr}/merge/delete-branch`, {});
    assert.equal(res.status, 409);
    assert.equal((await json<{ code: string }>(res)).code, "forbidden");
    noSubmission(gh);
  });
}

/* ------------------------- finding 4: deleteBranch:true on a REFUSED merge */

// Every refusal test above sends `deleteBranch: false`, which made
// `noSubmission`'s own deleteRef assertion vacuous — it could not have caught
// `deleteHeadRefAfterMerge` running on a path where the merge never landed. These
// two send `true`, so the assertion has something to prove.
void test("a gate refusal with deleteBranch:true deletes nothing", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED" } }),
  );
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { deleteBranch: true }));
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "action_not_offered");
  noSubmission(gh);
});

void test("a GitHub-refused merge with deleteBranch:true deletes nothing", async (t) => {
  // The mutation DID go out and was rejected. The branch must survive: deleting the
  // head of a PR that did not merge destroys the only copy of the work.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen(
    MERGE_PUT,
    httpError("400 Bad Request", {
      status: "failed",
      details: { message: "Pull Request is not mergeable" },
    }),
  );
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { deleteBranch: true }));
  assert.equal(res.status, 409);
  assert.equal(mutationInput(gh, "deleteRef"), null, "a refused merge deleted the head branch");
});

void test("a head_moved refusal with deleteBranch:true deletes nothing", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson("c".repeat(40)));
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { deleteBranch: true }));
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "head_moved");
  noSubmission(gh);
});
