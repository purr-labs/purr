// The rebase-stack route: POST .../merge/rebase-stack
// Gate chain, mutual exclusion with merge, GraphQL mutation payload,
// and bounded wait for head move (design §4).

import { test } from "node:test";
import assert from "node:assert/strict";

import { reportGitHubFailure } from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { stackRebasePin } from "../src/mergeBox.ts";
import type { RebaseStackResultPayload } from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { boxJson, fixtureStore, json, openFixture, postJson } from "./helpers/mergeRouteFixture.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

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

const rebaseBody = (pin: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  pin,
  ...over,
});

const makeLayers = (head1: string) => [
  {
    position: 1,
    pullRequest: {
      id: "PR_smoke1",
      number: 1,
      state: "OPEN",
      isDraft: false,
      mergeStateStatus: "CLEAN",
      headRefOid: head1,
      headRefName: "b1",
      baseRefName: "main",
      headRef: { id: "REF_1", name: "b1" },
      mergeQueueEntry: null,
    },
  },
  {
    position: 2,
    pullRequest: {
      id: "PR_smoke2",
      number: 2,
      state: "OPEN",
      isDraft: false,
      mergeStateStatus: "CLEAN",
      headRefOid: "2".repeat(40),
      headRefName: "b2",
      baseRefName: "b1",
      headRef: { id: "REF_2", name: "b2" },
      mergeQueueEntry: null,
    },
  },
  {
    position: 3,
    pullRequest: {
      id: "PR_smoke3",
      number: 3,
      state: "OPEN",
      isDraft: false,
      mergeStateStatus: "CLEAN",
      headRefOid: "3".repeat(40),
      headRefName: "b3",
      baseRefName: "b2",
      headRef: { id: "REF_3", name: "b3" },
      mergeQueueEntry: null,
    },
  },
];

const stackBoxJson = (head1: string, over: Record<string, unknown> = {}): string => {
  const nodes = makeLayers(head1);
  return boxJson(head1, {
    pr: {
      stackEntry: { position: 1 },
      stack: {
        number: 99,
        size: 3,
        baseRefName: "main",
        entries: { nodes },
      },
      ...over,
    },
  });
};

const stackLinearityJson = (behindByList: (number | null)[]): string => {
  const repository: Record<string, unknown> = {};
  for (let i = 0; i < behindByList.length; i++) {
    const behindBy = behindByList[i];
    repository[`l${i}`] = behindBy === null ? null : { compare: { behindBy } };
  }
  return JSON.stringify({ data: { repository } });
};

const pinForLayers = (head1: string): string =>
  stackRebasePin([
    { number: 1, headRefOid: head1, baseRefName: "main" },
    { number: 2, headRefOid: "2".repeat(40), baseRefName: "b1" },
    { number: 3, headRefOid: "3".repeat(40), baseRefName: "b2" },
  ]);

/* ------------------------------------------- step 1: 400 malformed body */

const MALFORMED: [label: string, body: unknown, expected: RegExp][] = [
  ["non-object body", "not an object", /expected an object body/],
  ["missing pin", {}, /pin must be a string/],
  ["empty pin", { pin: "" }, /pin must be 1–128 characters/],
  ["too long pin", { pin: "a".repeat(129) }, /pin must be 1–128 characters/],
];

for (const [label, body, expected] of MALFORMED) {
  void test(`POST .../merge/rebase-stack 400s ${label} before checking connectivity`, async (t) => {
    const { pr, gh } = await openFixture(t);
    reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
    const before = gh.requests().length;
    const res = await postJson(`${pr}/merge/rebase-stack`, body);
    assert.equal(res.status, 400);
    assert.match((await json<{ error: string }>(res)).error, expected);
    assert.equal(gh.requests().length, before, "no gh call happened");
  });
}

/* ------------------------------------------- step 2: 403 kill switch */

void test("POST .../merge/rebase-stack 403s with PURR_NO_MERGE=1, before connectivity, without gh", async (t) => {
  const { pr, gh } = await openFixture(t);
  process.env.PURR_NO_MERGE = "1";
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  const before = gh.requests().length;
  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody("pin-1"));
  assert.equal(res.status, 403);
  const body = await json<{ error: string; code: string }>(res);
  assert.equal(body.code, "merge_disabled");
  assert.match(body.error, /disabled on this machine/);
  assert.equal(gh.requests().length, before, "no gh call happened");
});

/* ------------------------------------------- step 3: 503 offline */

void test("POST .../merge/rebase-stack 503s offline for a well-formed body, without gh", async (t) => {
  const { pr, gh } = await openFixture(t);
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  const before = gh.requests().length;
  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody("pin-1"));
  assert.equal(res.status, 503);
  assert.equal((await json<{ offline: boolean }>(res)).offline, true);
  assert.equal(gh.requests().length, before, "no gh call happened");
});

/* ------------------------------------------- step 4: 409 in_flight & pending ops */

void test("POST .../merge/rebase-stack 409s in_flight when ANOTHER layer's key is held in mergesInFlight", async (t) => {
  const { pr, headOid, gh, server } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", stackBoxJson(headOid));
  gh.respondWhen("StackLinearity", stackLinearityJson([1, 0, 0]));

  server.mergesInFlight.set("octo/smoke#2", { writer: gh.account });

  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody(pinForLayers(headOid)));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "in_flight");
  assert.equal(body.error, "a rebase or merge of this pull request is already running");
});

void test("POST .../merge/rebase-stack 409s in_flight when admitStart refuses on ANOTHER layer's pending op", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", stackBoxJson(headOid));
  gh.respondWhen("StackLinearity", stackLinearityJson([1, 0, 0]));

  const store = fixtureStore();
  const opId = store.newOpId();
  const nowStr = new Date().toISOString();
  await store.writeClaim("octo/smoke#2", opId, {
    pid: 1,
    startedAt: nowStr,
    submitDeadline: new Date(Date.now() + 150_000).toISOString(),
    clientToken: "other",
    pin: "p",
    target: "main",
    stacked: false,
    mergeSet: [{ number: 2, nodeId: "PR_smoke2", headOid: "2".repeat(40) }],
    requested: {
      action: "merge",
      method: "SQUASH",
      sha: "2".repeat(40),
      bypass: false,
      deleteBranch: false,
    },
  });
  await store.writeSubmitted("octo/smoke#2", opId, {
    outcome: "accepted",
    httpStatus: 202,
    uuid: "uuid-2",
    origin: "ours",
    detectedAt: nowStr,
  });

  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody(pinForLayers(headOid)));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "in_flight");
  assert.equal(body.error, "a merge of this pull request is already running");
});

/* ------------------------------------------- step 5: 409 action_not_offered & confirm_changed */

void test("POST .../merge/rebase-stack 409s action_not_offered when stackRebase is null (nothing behind)", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", stackBoxJson(headOid));
  // All layers behindBy === 0 -> stack is already linear -> stackRebase is null
  gh.respondWhen("StackLinearity", stackLinearityJson([0, 0, 0]));

  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody("any-pin"));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "action_not_offered");
  assert.equal(body.error, "this stack can't be rebased right now");
});

void test("POST .../merge/rebase-stack 409s confirm_changed when pin does not match fresh read", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", stackBoxJson(headOid));
  gh.respondWhen("StackLinearity", stackLinearityJson([1, 0, 0]));

  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody("wrong-pin"));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "confirm_changed");
  assert.equal(body.error, "the stack changed — review it, then rebase");
});

/* ------------------------------------------- happy cascade on a 3-layer stack */

void test("happy cascade on a 3-layer stack: mutation inputs in order with expectedHeadOid and REBASE, wait per layer, answers {rebased:[...]}", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", stackBoxJson(headOid));
  gh.respondWhen("StackLinearity", stackLinearityJson([1, 0, 0]));

  // Mutation responses for all 3 layers
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: "1" } } }),
  );
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: "2" } } }),
  );
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: "3" } } }),
  );

  // Layer 1 wait: acknowledgeHeadMove poller status
  const newHead1 = "a".repeat(40);
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(openStatus(newHead1)));

  // Layer 2 & 3 waits: headRefOidFor
  const newHead2 = "b".repeat(40);
  const newHead3 = "c".repeat(40);
  gh.respondWhen("HeadRefOid", JSON.stringify({ data: { node: { target: { oid: newHead2 } } } }));
  gh.respondWhen("HeadRefOid", JSON.stringify({ data: { node: { target: { oid: newHead3 } } } }));

  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody(pinForLayers(headOid)));
  assert.equal(res.status, 200);
  const body = await json<RebaseStackResultPayload>(res);
  assert.deepEqual(body.rebased, [1, 2, 3]);

  // Verify mutation inputs
  const mutationCalls = gh
    .requests()
    .filter(
      (r) =>
        r.endpoint === "graphql" &&
        typeof r.body === "object" &&
        r.body !== null &&
        "query" in r.body &&
        String((r.body as { query?: unknown }).query).includes("updatePullRequestBranch"),
    );
  assert.equal(mutationCalls.length, 3);

  const inputs = mutationCalls.map((c) => {
    if (isRecord(c.body) && isRecord(c.body.variables) && isRecord(c.body.variables.input)) {
      return c.body.variables.input;
    }
    return null;
  });

  assert.deepEqual(inputs, [
    { pullRequestId: "PR_smoke1", expectedHeadOid: headOid, updateMethod: "REBASE" },
    { pullRequestId: "PR_smoke2", expectedHeadOid: "2".repeat(40), updateMethod: "REBASE" },
    { pullRequestId: "PR_smoke3", expectedHeadOid: "3".repeat(40), updateMethod: "REBASE" },
  ]);

  // Each upper layer's wait watches that layer's own branch.
  const watched = gh
    .requests()
    .filter(
      (r) =>
        r.endpoint === "graphql" && isRecord(r.body) && String(r.body.query).includes("HeadRefOid"),
    )
    .map((r) => (isRecord(r.body) && isRecord(r.body.variables) ? r.body.variables.id : null));
  assert.deepEqual(watched, ["REF_2", "REF_3"]);
});

/* ------------------------------------------- skip on "no new commits" */

void test("cascade skips a layer on 'There are no new commits on the base branch.'", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", stackBoxJson(headOid));
  gh.respondWhen("StackLinearity", stackLinearityJson([1, 0, 0]));

  // Layer 1 succeeds
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: "1" } } }),
  );
  const newHead1 = "a".repeat(40);
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(openStatus(newHead1)));

  // Layer 2 returns "no new commits"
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

  // Layer 3 succeeds
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: "3" } } }),
  );
  const newHead3 = "c".repeat(40);
  gh.respondWhen("HeadRefOid", JSON.stringify({ data: { node: { target: { oid: newHead3 } } } }));

  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody(pinForLayers(headOid)));
  assert.equal(res.status, 200);
  const body = await json<RebaseStackResultPayload>(res);
  // Layer 2 was skipped, so rebased has [1, 3]
  assert.deepEqual(body.rebased, [1, 3]);
});

/* ------------------------------------------- stop on conflict at layer 2 */

void test("stop on a conflict at layer 2 with rebased:[1], failedAt:2, and NO mutation for layer 3", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", stackBoxJson(headOid));
  gh.respondWhen("StackLinearity", stackLinearityJson([1, 0, 0]));

  // Layer 1 succeeds
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: "1" } } }),
  );
  const newHead1 = "a".repeat(40);
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(openStatus(newHead1)));

  // Layer 2 fails with conflict
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({
      errors: [
        {
          type: "UNPROCESSABLE",
          message: "merge conflict between base and head",
        },
      ],
    }),
  );

  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody(pinForLayers(headOid)));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string; rebased: number[]; failedAt: number }>(
    res,
  );
  assert.equal(body.code, "update_conflict");
  assert.deepEqual(body.rebased, [1]);
  assert.equal(body.failedAt, 2);

  // NO mutation was issued for layer 3
  const mutationCalls = gh
    .requests()
    .filter(
      (r) =>
        r.endpoint === "graphql" &&
        typeof r.body === "object" &&
        r.body !== null &&
        "query" in r.body &&
        String((r.body as { query?: unknown }).query).includes("updatePullRequestBranch"),
    );
  assert.equal(mutationCalls.length, 2, "must not mutate layer 3 after layer 2 fails");
});

/* ------------------------------------------- stop on wait timeout */

void test("stop on a wait timeout with outcome_unknown", async (t) => {
  let fakeTime = 0;
  const { pr, headOid, gh } = await openFixture(t, {
    now: () => fakeTime,
    sleep: async (ms) => {
      fakeTime += ms;
    },
    ackTimeoutMs: 2000,
  });

  gh.respondWhen("viewerMergeHeadlineText", stackBoxJson(headOid));
  gh.respondWhen("StackLinearity", stackLinearityJson([1, 0, 0]));

  // Layer 1 succeeds mutation
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: "1" } } }),
  );
  // Layer 1 wait never moves
  gh.respondAlways("PurrPullRequestStatus", rawPrResponse(openStatus(headOid)));

  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody(pinForLayers(headOid)));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string; rebased: number[]; failedAt: number }>(
    res,
  );
  assert.equal(body.code, "outcome_unknown");
  assert.equal(body.error, "GitHub hasn't finished rebasing #1 — check the stack on GitHub");
  assert.deepEqual(body.rebased, []);
  assert.equal(body.failedAt, 1);
});

/* ------------------------------------------- 60s cascade cap */

void test("the 60 s cap stops cascade with outcome_unknown at the layer it was waiting on", async (t) => {
  let fakeTime = 0;
  const { pr, headOid, gh } = await openFixture(t, {
    now: () => fakeTime,
    sleep: async (ms) => {
      fakeTime += ms;
    },
    ackTimeoutMs: 40_000, // each layer allows up to 40s, but cascade caps total at 60s
  });

  gh.respondWhen("viewerMergeHeadlineText", stackBoxJson(headOid));
  gh.respondWhen("StackLinearity", stackLinearityJson([1, 0, 0]));

  // Layer 1 succeeds mutation and head moves after 35 seconds
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: "1" } } }),
  );
  const newHead1 = "a".repeat(40);
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(openStatus(headOid))); // initial poll
  // Simulate polling until 35s
  for (let i = 0; i < 34; i++) {
    gh.respondWhen("PurrPullRequestStatus", rawPrResponse(openStatus(headOid)));
  }
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(openStatus(newHead1)));

  // Layer 2 succeeds mutation, but waiting on layer 2 hits the 60s cascade cap
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: "2" } } }),
  );
  gh.respondAlways(
    "HeadRefOid",
    JSON.stringify({ data: { node: { target: { oid: "2".repeat(40) } } } }),
  );

  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody(pinForLayers(headOid)));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string; rebased: number[]; failedAt: number }>(
    res,
  );
  assert.equal(body.code, "outcome_unknown");
  assert.equal(body.error, "GitHub hasn't finished rebasing #2 — check the stack on GitHub");
  assert.deepEqual(body.rebased, [1]);
  assert.equal(body.failedAt, 2);
  assert.ok(fakeTime >= 60_000, `total time must reach cascade cap, got ${fakeTime}`);
});
