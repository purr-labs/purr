// The rebase-stack route: POST .../merge/rebase-stack
// Gate chain, mutual exclusion with merge, and atomic publication.

import { test } from "node:test";
import assert from "node:assert/strict";

import { reportGitHubFailure } from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { fakeStackPush } from "./helpers/stackPush.ts";
import { MergeWriteRefusedError } from "../src/providers/operations.ts";
import type { RebaseStackResultPayload } from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import {
  fixtureStore,
  json,
  openFixture,
  postJson,
  stackBox as stackBoxJson,
  stackPin as pinForLayers,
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

const rebaseBody = (pin: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  pin,
  ...over,
});

const stackLinearityJson = (behindByList: (number | null)[]): string => {
  const repository: Record<string, unknown> = {};
  for (let i = 0; i < behindByList.length; i++) {
    const behindBy = behindByList[i];
    repository[`l${i}`] =
      behindBy === null ? null : { compare: { behindBy, aheadBy: i === 2 ? 701 : 1 } };
  }
  return JSON.stringify({ data: { repository } });
};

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
    host: "github.com",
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

void test("publishes the stack in one operation, rechecking the gate and acknowledging the active head", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondAlways("viewerMergeHeadlineText", stackBoxJson(headOid));
  gh.respondAlways("StackLinearity", stackLinearityJson([1, 0, 0]));
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(openStatus("a".repeat(40))));
  const pushes = fakeStackPush(gh.github, async ({ layers }) => {
    assert.deepEqual(
      layers.map((l) => l.historyDepth),
      [2, 2, 702],
    );
    assert.deepEqual(
      layers.map((l) => [l.number, l.headName, l.baseName, l.headOid]),
      [
        [1, "b1", "main", headOid],
        [2, "b2", "b1", "2".repeat(40)],
        [3, "b3", "b2", "3".repeat(40)],
      ],
    );
  });
  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody(pinForLayers(headOid)));
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await json<RebaseStackResultPayload>(res), { rebased: [1, 2, 3] });
  assert.equal(pushes.length, 1);
});

void test("a gate change during preparation stops publication", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", stackBoxJson(headOid));
  gh.respondWhen("viewerMergeHeadlineText", stackBoxJson("4".repeat(40)));
  gh.respondAlways("StackLinearity", stackLinearityJson([1, 0, 0]));
  const pushes = fakeStackPush(gh.github);
  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody(pinForLayers(headOid)));
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "confirm_changed");
  assert.deepEqual(pushes, []);
});

void test("a late conflict reports its layer and no partial updates", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", stackBoxJson(headOid));
  gh.respondWhen("StackLinearity", stackLinearityJson([1, 0, 0]));
  const pushes = fakeStackPush(gh.github, async () => {
    throw new MergeWriteRefusedError("update_conflict", "conflict", { failedAt: 3 });
  });
  const res = await postJson(`${pr}/merge/rebase-stack`, rebaseBody(pinForLayers(headOid)));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; failedAt: number; rebased: number[] }>(res);
  assert.equal(body.code, "update_conflict");
  assert.equal(body.failedAt, 3);
  assert.deepEqual(body.rebased, []);
  assert.deepEqual(pushes, []);
});
