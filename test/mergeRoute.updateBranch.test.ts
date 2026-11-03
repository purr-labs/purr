// The update-branch route: POST .../merge/update-branch
// Gate chain, mutual exclusion with merge, GraphQL mutation payload,
// and bounded wait for head move (design §3).

import { test } from "node:test";
import assert from "node:assert/strict";

import { reportGitHubFailure } from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { pollerOf } from "../src/server.ts";
import type { UpdateBranchResultPayload } from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import {
  boxJson,
  json,
  openFixture,
  postJson,
  mutationInput,
  mergeBody,
} from "./helpers/mergeRouteFixture.ts";

const openStatus = (headOid: string): string =>
  JSON.stringify({
    id: "PR_smoke1",
    number: 1,
    headRefOid: headOid,
    updatedAt: "2026-09-01T00:10:00Z",
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    state: "OPEN",
    isDraft: false,
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
  });

const updateBody = (
  expectedHeadOid: string,
  method: "MERGE" | "REBASE" = "MERGE",
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  expectedHeadOid,
  method,
  ...over,
});

/* ------------------------------------------- step 1: 400 malformed body */

const MALFORMED: [label: string, body: unknown, expected: RegExp][] = [
  ["non-object body", "not an object", /expected an object body/],
  ["missing expectedHeadOid", { method: "MERGE" }, /expectedHeadOid must be a string/],
  ["short expectedHeadOid", { expectedHeadOid: "abc", method: "MERGE" }, /40-character hex/],
  [
    "non-hex expectedHeadOid",
    { expectedHeadOid: "z".repeat(40), method: "MERGE" },
    /40-character hex/,
  ],
  [
    "uppercase expectedHeadOid",
    { expectedHeadOid: "A".repeat(40), method: "MERGE" },
    /40-character hex/,
  ],
  ["missing method", { expectedHeadOid: "a".repeat(40) }, /method must be MERGE or REBASE/],
  [
    "invalid method",
    { expectedHeadOid: "a".repeat(40), method: "SQUASH" },
    /method must be MERGE or REBASE/,
  ],
];

for (const [label, body, expected] of MALFORMED) {
  void test(`POST .../merge/update-branch 400s ${label} before checking connectivity`, async (t) => {
    const { pr, gh } = await openFixture(t);
    reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
    const before = gh.requests().length;
    const res = await postJson(`${pr}/merge/update-branch`, body);
    assert.equal(res.status, 400);
    assert.match((await json<{ error: string }>(res)).error, expected);
    assert.equal(gh.requests().length, before, "no gh call happened");
  });
}

/* ------------------------------------------- step 2: 403 kill switch */

void test("POST .../merge/update-branch 403s with PURR_NO_MERGE=1, before connectivity, without gh", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  process.env.PURR_NO_MERGE = "1";
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  const before = gh.requests().length;
  const res = await postJson(`${pr}/merge/update-branch`, updateBody(headOid));
  assert.equal(res.status, 403);
  const body = await json<{ error: string; code: string }>(res);
  assert.equal(body.code, "merge_disabled");
  assert.match(body.error, /disabled on this machine/);
  assert.equal(gh.requests().length, before, "no gh call happened");
});

/* ------------------------------------------- step 3: 503 offline */

void test("POST .../merge/update-branch 503s offline for a well-formed body, without gh", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  const before = gh.requests().length;
  const res = await postJson(`${pr}/merge/update-branch`, updateBody(headOid));
  assert.equal(res.status, 503);
  assert.equal((await json<{ offline: boolean }>(res)).offline, true);
  assert.equal(gh.requests().length, before, "no gh call happened");
});

/* ------------------------------------------- step 5: 409 action_not_offered */

void test("POST .../merge/update-branch 409s action_not_offered when updateBranchOffered is false", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  // viewerCanUpdateBranch false -> updateBranchOffered false
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { viewerCanUpdateBranch: false } }),
  );
  const res = await postJson(`${pr}/merge/update-branch`, updateBody(headOid));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "action_not_offered");
  assert.equal(body.error, "this branch can't be updated right now");
});

/* ------------------------------------------- step 6: 409 head_moved */

void test("POST .../merge/update-branch 409s head_moved when expectedHeadOid != fresh read's head", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  const staleHead = "1".repeat(40);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { viewerCanUpdateBranch: true } }),
  );
  const res = await postJson(`${pr}/merge/update-branch`, updateBody(staleHead));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "head_moved");
  assert.equal(body.error, "new commits landed on this pull request — review them, then update");
});

/* ------------------------------------------- step 4: 409 in_flight & mutual exclusion */

void test("POST .../merge/update-branch 409s in_flight when update is already running", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { viewerCanUpdateBranch: true } }),
  );
  const updateGated = gh.respondWhenGated(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: null } } }),
  );
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(openStatus("2".repeat(40))));

  const running = postJson(`${pr}/merge/update-branch`, updateBody(headOid));
  await updateGated.reached();

  const second = await postJson(`${pr}/merge/update-branch`, updateBody(headOid));
  assert.equal(second.status, 409);
  const secondBody = await json<{ code: string; error: string }>(second);
  assert.equal(secondBody.code, "in_flight");
  assert.equal(secondBody.error, "an update or merge of this pull request is already running");

  updateGated.release();
  const first = await running;
  assert.equal(first.status, 200);
});

void test("a merge started while an update holds the key is refused in_flight", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { viewerCanUpdateBranch: true } }),
  );
  const updateGated = gh.respondWhenGated(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: null } } }),
  );
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(openStatus("2".repeat(40))));

  const updateRunning = postJson(`${pr}/merge/update-branch`, updateBody(headOid));
  await updateGated.reached();

  // Try to start a merge while update holds the key
  const mergeAttempt = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(mergeAttempt.status, 409);
  const mergeBodyRes = await json<{ code: string; error: string }>(mergeAttempt);
  assert.equal(mergeBodyRes.code, "in_flight");
  assert.equal(mergeBodyRes.error, "a merge of this pull request is already running");

  updateGated.release();
  assert.equal((await updateRunning).status, 200);
});

/* ------------------------------------------- success & mutation payload */

void test("POST .../merge/update-branch success posts mutation and answers landed: true", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  const newHead = "2".repeat(40);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { viewerCanUpdateBranch: true, mergeStateStatus: "BEHIND" } }),
  );
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: null } } }),
  );
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(openStatus(newHead)));

  const res = await postJson(`${pr}/merge/update-branch`, updateBody(headOid, "REBASE"));
  assert.equal(res.status, 200);
  const body = await json<UpdateBranchResultPayload>(res);
  assert.deepEqual(body, { landed: true });

  const input = mutationInput(gh, "updatePullRequestBranch");
  assert.deepEqual(input, {
    pullRequestId: "PR_smoke1",
    expectedHeadOid: headOid,
    updateMethod: "REBASE",
  });
});

void test("POST .../merge/update-branch 409s already_up_to_date on 'There are no new commits on the base branch.'", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { viewerCanUpdateBranch: true } }),
  );
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({
      errors: [
        {
          type: "UNPROCESSABLE",
          message: "There are no new commits on the base branch.",
        },
      ],
    }),
  );

  const res = await postJson(`${pr}/merge/update-branch`, updateBody(headOid));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "already_up_to_date");
  assert.equal(body.error, "this branch is already up to date");
});

/* ------------------------------------------- ruling 3: acknowledgeHeadMove */

void test("acknowledgeHeadMove: head moves on 3rd read -> acknowledged with new head, 3 reads, headMoved true", async (t) => {
  const newHead = "3".repeat(40);
  let fakeTime = 1000;
  const { pr, headOid, gh, server } = await openFixture(t, {
    now: () => fakeTime,
    sleep: async (ms) => {
      fakeTime += ms;
    },
    ackTimeoutMs: 10000,
  });

  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { viewerCanUpdateBranch: true } }),
  );
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: null } } }),
  );

  // Status refetch sequence: read 1 & 2 have old head, read 3 has new head
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(openStatus(headOid)));
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(openStatus(headOid)));
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(openStatus(newHead)));

  const res = await postJson(`${pr}/merge/update-branch`, updateBody(headOid));
  assert.equal(res.status, 200);

  const statusRequests = gh
    .requests()
    .filter(
      (r) =>
        r.endpoint === "graphql" &&
        typeof r.body === "object" &&
        r.body !== null &&
        "query" in r.body &&
        String((r.body as { query?: unknown }).query).includes("PurrPullRequestStatus"),
    );
  assert.equal(statusRequests.length, 3, "must have polled exactly 3 times before head moved");

  const poller = pollerOf(server)!;
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  assert.equal(
    poller.status(ref).headMoved,
    true,
    "poller must report headMoved because baseline was not adopted",
  );
});

void test("acknowledgeHeadMove: never moves -> gives up at timeout and acknowledges last read", async (t) => {
  let fakeTime = 0;
  const { pr, headOid, gh } = await openFixture(t, {
    now: () => fakeTime,
    sleep: async (ms) => {
      fakeTime += ms;
    },
    ackTimeoutMs: 2000,
  });

  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { viewerCanUpdateBranch: true } }),
  );
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: null } } }),
  );

  gh.respondAlways("PurrPullRequestStatus", rawPrResponse(openStatus(headOid)));

  const res = await postJson(`${pr}/merge/update-branch`, updateBody(headOid));
  assert.equal(res.status, 200);
  const body = await json<UpdateBranchResultPayload>(res);
  assert.deepEqual(body, { landed: false });

  const statusRequests = gh
    .requests()
    .filter(
      (r) =>
        r.endpoint === "graphql" &&
        typeof r.body === "object" &&
        r.body !== null &&
        "query" in r.body &&
        String((r.body as { query?: unknown }).query).includes("PurrPullRequestStatus"),
    );
  // Reads at 0, 1000 and 2000 ms of fake time, then gives up: bounded, not hung.
  assert.equal(statusRequests.length, 3, "must try until the timeout, then stop");
});
