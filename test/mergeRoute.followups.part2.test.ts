// The merge routes (GET/POST .../merge, POST .../merge/delete-branch) — a real
// server against a recording fake `gh`, same scratch-origin shape as
// reviewersAssigneesRoute.test.ts.
//
// THE RULE THIS FILE ENFORCES: no test in it may ever merge a real PR. Every
// fixture configures defaultDeny: true, which exits 1 on
// ANY GraphQL body containing `mutation` unless a `respondWhen` rule was
// registered for it, and on any unanswered call at all. So a test that forgets a
// rule fails loudly rather than silently receiving `{}`, and a mutation can only
// ever reach the fake. Tests that must NOT merge assert the negative out loud
// (`noMergeMutation`) rather than inferring it from a 4xx.
//
// This file: the kill switch, commit messages, and async operations.
// The shared fixture is in test/helpers/mergeRouteFixture.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { startServer, pollerOf } from "../src/server.ts";
import type {
  MergeBoxPayload,
  MergeOperationView,
  MergeReadPayload,
  MergeResultPayload,
} from "@purr/api-types";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { http, httpError } from "./helpers/asyncMergeHttp.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  boxJson,
  json,
  openFixture,
  noSubmission,
  mergeBody,
  autoMergeBody,
  postJson,
  mutationInput,
  respondStatusRefetches,
  respondAsyncMerged,
  asyncSubmitBody,
  stackedPrOverride,
  fixtureStore,
  mergedStatus,
  MERGE_PUT,
  MERGE_UUID,
  pinFor,
  lastBox,
} from "./helpers/mergeRouteFixture.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";

/* ----------------------------- finding 3: the kill switch's value parsing */

for (const value of ["1", "true", "TRUE", "yes", "on", " 1 ", "anything", " ", ""]) {
  void test(`PURR_NO_MERGE=${JSON.stringify(value)} disables merging`, async (t) => {
    // A switch that recognised only the literal "1" silently ALLOWED merging for
    // `PURR_NO_MERGE=true`, which is the most likely way anyone would write it.
    const { pr, headOid, gh } = await openFixture(t);
    process.env.PURR_NO_MERGE = value;
    const res = await postJson(`${pr}/merge`, mergeBody(headOid));
    assert.equal(res.status, 403);
    assert.equal((await json<{ code: string }>(res)).code, "merge_disabled");
    noSubmission(gh);
  });
}

for (const value of ["0", "false", "no", "off", "FALSE", " off "]) {
  void test(`PURR_NO_MERGE=${JSON.stringify(value)} leaves merging enabled`, async (t) => {
    // The other direction matters too: an explicit "off" must not disable it, or
    // the variable becomes impossible to turn back off in a shell that exports it.
    const { pr, headOid, gh } = await openFixture(t);
    process.env.PURR_NO_MERGE = value;
    gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
    const box = (await json<MergeReadPayload>(await fetch(`${pr}/merge`))).box!;
    assert.equal(box.mergeDisabled, false);
  });
}

/* --------------------- finding 6: commit message shape, server side */

for (const [label, over, expected] of [
  ["an empty headline", { commitHeadline: "" }, /must not be empty/],
  ["a whitespace-only headline", { commitHeadline: "   \t " }, /must not be empty/],
  ["a lone CR in the headline", { commitHeadline: "one\rtwo" }, /single line/],
  ["a U+2028 line separator", { commitHeadline: "one\u2028two" }, /single line/],
  ["an over-long headline", { commitHeadline: "x".repeat(257) }, /256 characters or fewer/],
  ["an over-long body", { commitBody: "x".repeat(64 * 1024 + 1) }, /characters or fewer/],
] as const) {
  void test(`POST .../merge 400s ${label}`, async (t) => {
    const { pr, headOid, gh } = await openFixture(t);
    const res = await postJson(`${pr}/merge`, mergeBody(headOid, over));
    assert.equal(res.status, 400);
    assert.match((await json<{ error: string }>(res)).error, expected);
    noSubmission(gh);
  });
}

void test("an empty headline is fine for REBASE, which sends none at all", async (t) => {
  // `REBASE`'s commits keep their own messages, so there is no subject to be empty.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  respondAsyncMerged(gh, headOid);
  // The ref read right before any deletion: still at the merged head.
  gh.respondWhen("HeadRefOid", JSON.stringify({ data: { node: { target: { oid: headOid } } } }));
  respondStatusRefetches(gh, headOid);
  const res = await postJson(
    `${pr}/merge`,
    mergeBody(headOid, { method: "REBASE", commitHeadline: "" }),
  );
  assert.equal(res.status, 200);
  const input = asyncSubmitBody(gh);
  assert.ok(input && !("commit_title" in input));
});

void test("a 256-character headline and a 64KB body are accepted", async (t) => {
  // The caps are bounds, not a narrower contract than git's own.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  respondAsyncMerged(gh, headOid);
  // The ref read right before any deletion: still at the merged head.
  gh.respondWhen("HeadRefOid", JSON.stringify({ data: { node: { target: { oid: headOid } } } }));
  respondStatusRefetches(gh, headOid);
  const res = await postJson(
    `${pr}/merge`,
    mergeBody(headOid, { commitHeadline: "x".repeat(256), commitBody: "y".repeat(64 * 1024) }),
  );
  assert.equal(res.status, 200);
});

/* ------------------- finding 7: the default branch is never deletable */

void test("GET .../merge never offers to delete the repository's default branch", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { headRef: { id: "REF_main", name: "main" } } }),
  );
  const box = (await json<MergeReadPayload>(await fetch(`${pr}/merge`))).box!;
  assert.equal(box.branchDeletion.defaultBranch, true);
  assert.equal(box.branchDeletion.offered, false, "purr offered to delete `main`");
});

void test("a merge with deleteBranch:true never deletes the default branch", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { headRef: { id: "REF_main", name: "main" } } }),
  );
  respondAsyncMerged(gh, headOid);
  // The ref read right before any deletion: still at the merged head.
  gh.respondWhen("HeadRefOid", JSON.stringify({ data: { node: { target: { oid: headOid } } } }));
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { deleteBranch: true }));
  assert.equal(res.status, 200);
  assert.equal((await json<{ branchDeleted: boolean }>(res)).branchDeleted, false);
  assert.equal(
    mutationInput(gh, "deleteRef"),
    null,
    "deleteRef must not be called for the default branch",
  );
});

/* ------------------------- finding 5: concurrent merge of one PR (in_flight) */

void test("a second concurrent merge of one PR is refused with in_flight", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const put = gh.respondWhenGated(
    MERGE_PUT,
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
  );
  for (let i = 0; i < 3; i++) {
    gh.respondWhen(`merge-async/${MERGE_UUID}`, http("200 OK", { status: "merged", details: {} }));
  }
  respondStatusRefetches(gh, headOid, 8);
  const first = postJson(`${pr}/merge`, mergeBody(headOid));
  await put.reached();
  const second = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(second.status, 409);
  const body = await json<{ code: string }>(second);
  assert.equal(body.code, "in_flight");
  put.release();
  assert.equal((await first).status, 200);
  const puts = gh.requests().filter((r) => r.method === "PUT" && r.path.includes("merge-async"));
  assert.equal(puts.length, 1, "exactly one PUT reached gh — second was refused before network");
});

/* ---------------------------------------------------- auto-merge mutations */

void test("POST merge/enable-auto succeeds and sends expectedHeadOid", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED" } }),
  );
  gh.respondWhen(
    "enablePullRequestAutoMerge",
    JSON.stringify({
      data: {
        enablePullRequestAutoMerge: {
          pullRequest: {
            autoMergeRequest: {
              enabledAt: "2026-09-01T00:00:00Z",
              mergeMethod: "SQUASH",
              enabledBy: { login: "smoke" },
            },
          },
        },
      },
    }),
  );
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge/enable-auto`, autoMergeBody(headOid));
  assert.equal(res.status, 200);
  const input = mutationInput(gh, "enablePullRequestAutoMerge");
  assert.equal(input?.expectedHeadOid, headOid);
  assert.equal(input?.mergeMethod, "SQUASH");
});

void test("POST merge 400s an enable_auto_merge body, recording no mutation", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  const res = await postJson(`${pr}/merge`, autoMergeBody(headOid));
  assert.equal(res.status, 400);
  assert.match(
    (await json<{ error: string }>(res)).error,
    /action must be merge, bypass_merge or enqueue/,
  );
  noSubmission(gh);
});

void test("POST merge/enable-auto 400s a merge body, recording no mutation", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  const res = await postJson(`${pr}/merge/enable-auto`, mergeBody(headOid));
  assert.equal(res.status, 400);
  assert.match(
    (await json<{ error: string }>(res)).error,
    /action must be enable_auto_merge or merge_when_ready/,
  );
  noSubmission(gh);
});

void test("POST merge/enable-auto rejects if expectedHeadOid differs (head_moved)", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED" } }),
  );
  const res = await postJson(
    `${pr}/merge/enable-auto`,
    autoMergeBody(headOid, { expectedHeadOid: "b".repeat(40) }),
  );
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "head_moved");
  noSubmission(gh);
});

void test("POST merge/enable-auto rejects if repository disallows auto-merge", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      repository: { autoMergeAllowed: false },
      pr: { mergeStateStatus: "BLOCKED" },
    }),
  );
  const res = await postJson(`${pr}/merge/enable-auto`, autoMergeBody(headOid));
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "action_not_offered");
  noSubmission(gh);
});

void test("POST merge/enable-auto rejects if PR is part of a stack", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      pr: {
        mergeStateStatus: "BLOCKED",
        stack: { number: 1, size: 2, baseRefName: "main", entries: { nodes: [] } },
        stackEntry: { position: 1 },
      },
    }),
  );
  const res = await postJson(`${pr}/merge/enable-auto`, autoMergeBody(headOid));
  assert.equal(res.status, 409);
  const body = await json<{ code: string }>(res);
  // GitHub refuses auto-merge for a stacked PR, so purr never offers it (§3.2).
  assert.equal(body.code, "action_not_offered");
  noSubmission(gh);
});

void test("POST merge/enable-auto rejects under PURR_NO_MERGE kill switch", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  process.env.PURR_NO_MERGE = "1";
  const res = await postJson(`${pr}/merge/enable-auto`, autoMergeBody(headOid));
  assert.equal(res.status, 403);
  assert.equal((await json<{ code: string }>(res)).code, "merge_disabled");
  delete process.env.PURR_NO_MERGE;
  noSubmission(gh);
});

void test("POST merge/disable-auto disables active auto-merge", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      pr: { autoMergeRequest: { enabledAt: "x", mergeMethod: "SQUASH", enabledBy: null } },
    }),
  );
  gh.respondWhen(
    "disablePullRequestAutoMerge",
    JSON.stringify({ data: { disablePullRequestAutoMerge: {} } }),
  );
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge/disable-auto`, {});
  assert.equal(res.status, 200);
  assert.equal((await json<{ disabled: boolean }>(res)).disabled, true);
  const input = mutationInput(gh, "disablePullRequestAutoMerge");
  assert.equal(input?.pullRequestId, "PR_smoke1");
});

void test("POST merge/disable-auto is satisfied (200) when autoMerge is already null", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: { autoMergeRequest: null } }));
  const res = await postJson(`${pr}/merge/disable-auto`, {});
  assert.equal(res.status, 200);
  assert.equal((await json<{ disabled: boolean }>(res)).disabled, true);
  assert.equal(mutationInput(gh, "disablePullRequestAutoMerge"), null);
});

/* ------------------------------------------ async merge operations (§3.2–§3.7) */

void test("POST .../merge 409s confirm_changed with the fresh box when the pin no longer matches", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { pin: "a-stale-pin" }));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; box?: MergeBoxPayload }>(res);
  assert.equal(body.code, "confirm_changed");
  assert.equal(body.box?.headRefOid, headOid, "the refusal carries the fresh box");
  noSubmission(gh);
});

void test("an incomplete stack offers nothing and a merge sends no PUT", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  const incomplete = {
    ...stackedPrOverride,
    stack: { ...stackedPrOverride.stack, size: 2 },
  };
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: incomplete }));
  const box = (await json<MergeReadPayload>(await fetch(`${pr}/merge`))).box;
  assert.deepEqual(box?.startActions, []);
  assert.equal(box?.stack?.complete, false);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: incomplete }));
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { pin: "anything" }));
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "action_not_offered");
  noSubmission(gh);
});

void test("the claim is on disk before the PUT reaches GitHub", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const gate = gh.respondWhenGated(
    MERGE_PUT,
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
  );
  for (let i = 0; i < 3; i++) {
    gh.respondWhen(
      `merge-async/${MERGE_UUID}`,
      http("200 OK", { status: "merged", details: { sha: "f".repeat(40) } }),
    );
  }
  respondStatusRefetches(gh, headOid);
  const pending = postJson(`${pr}/merge`, mergeBody(headOid));
  await gate.reached();
  const ops = await fixtureStore().list("octo/smoke#1");
  assert.equal(ops.length, 1, "the claim exists while the PUT is in flight");
  assert.equal(ops[0]?.submitted, null);
  gate.release();
  const res = await pending;
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.deepEqual([body.operation.state, body.operation.origin], ["merged", "ours"]);
  assert.equal(body.operation.clientToken, "tok-1");
});

void test("commit text reaches the PUT for an upper stack layer too", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  const upper = {
    stackEntry: { position: 2 },
    stack: {
      number: 9,
      size: 2,
      baseRefName: "main",
      entries: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            position: 1,
            pullRequest: {
              id: "PR_0",
              number: 0,
              state: "OPEN",
              isDraft: false,
              mergeStateStatus: "CLEAN",
              headRefOid: "0".repeat(40),
            },
          },
          {
            position: 2,
            pullRequest: {
              id: "PR_smoke1",
              number: 1,
              state: "OPEN",
              isDraft: false,
              mergeStateStatus: "CLEAN",
              headRefOid: headOid,
            },
          },
        ],
      },
    },
  };
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: upper }));
  respondAsyncMerged(gh, headOid);
  const res = await postJson(
    `${pr}/merge`,
    mergeBody(headOid, { commitHeadline: "edited", commitBody: "why" }),
  );
  assert.equal(res.status, 200);
  const input = asyncSubmitBody(gh);
  assert.deepEqual([input?.commit_title, input?.commit_message], ["edited", "why"]);
});

void test("a 409 adopts GitHub's running merge: its options, no branch deletion", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen(
    MERGE_PUT,
    httpError("409 Conflict", {
      status: "pending",
      details: {
        uuid: MERGE_UUID,
        merge_method: "merge",
        merge_action: "direct_merge",
        bypass_rules: false,
      },
    }),
  );
  for (let i = 0; i < 3; i++) {
    gh.respondWhen(
      `merge-async/${MERGE_UUID}`,
      http("200 OK", { status: "merged", details: { sha: "f".repeat(40) } }),
    );
  }
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { deleteBranch: true }));
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.equal(body.operation.origin, "adopted");
  assert.equal(body.operation.adopted?.method, "MERGE");
  assert.equal(body.branchDeleted, false);
  assert.equal(mutationInput(gh, "deleteRef"), null);
  const puts = gh.requests().filter((r) => r.method === "PUT" && r.path.includes("merge-async"));
  assert.equal(puts.length, 1, "exactly one PUT; no second PUT");
});

void test("a 200 already-merged answer is observed, never ours: no deletion", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen(
    MERGE_PUT,
    http("200 OK", {
      status: "merged",
      details: { message: "Pull request is already merged.", sha: "c".repeat(40) },
    }),
  );
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { deleteBranch: true }));
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.deepEqual([body.operation.state, body.operation.origin], ["merged", "observed"]);
  assert.equal(mutationInput(gh, "deleteRef"), null);
});

void test("a stack merge that stopped partway reports each layer", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: stackedPrOverride }));
  gh.respondWhen(
    MERGE_PUT,
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
  );
  for (let i = 0; i < 3; i++) {
    gh.respondWhen(
      `merge-async/${MERGE_UUID}`,
      http("200 OK", { status: "failed", details: { message: "Merge conflict in layer 2" } }),
    );
  }
  gh.respondWhen(
    "MergeLayers",
    JSON.stringify({ data: { nodes: [{ number: 1, state: "OPEN" }] } }),
  );
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  const body = await json<{ operation?: MergeOperationView }>(res);
  assert.equal(body.operation?.state, "failed");
  assert.deepEqual(body.operation?.layers, [{ number: 1, outcome: "open" }]);
});

void test("admission: another process's pending merge is in_flight; unreadable records fail closed", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  const store = fixtureStore();
  const opId = store.newOpId();
  const now = new Date().toISOString();
  await store.writeClaim("octo/smoke#1", opId, {
    host: "github.com",
    pid: 1,
    startedAt: now,
    submitDeadline: new Date(Date.now() + 150_000).toISOString(),
    clientToken: "other",
    pin: "p",
    target: "main",
    stacked: false,
    mergeSet: [{ number: 1, nodeId: "PR_smoke1", headOid }],
    requested: {
      action: "merge",
      method: "SQUASH",
      sha: headOid,
      bypass: false,
      deleteBranch: false,
    },
  });
  await store.writeSubmitted("octo/smoke#1", opId, {
    outcome: "accepted",
    httpStatus: 202,
    uuid: "other-uuid",
    origin: "ours",
    detectedAt: now,
  });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; operation?: MergeOperationView }>(res);
  assert.equal(body.code, "in_flight");
  assert.equal(body.operation?.opId, opId);
  noSubmission(gh);

  // A malformed acknowledgement on that same op must not make it disappear.
  writeFileSync(
    join(process.env.PURR_STATE_DIR ?? "", "merge-ops", "octo__smoke__1", opId, "ack.json"),
    JSON.stringify({ ackedAt: "not-a-date" }),
  );
  const closed = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(closed.status, 503);
  assert.equal((await json<{ code: string }>(closed)).code, "merge_records_unreadable");
  noSubmission(gh);
});

void test("the request answers by its own deadline even while the observation it joined hangs", async (t) => {
  // The reconciler starts a GET with its own 10s timeout; the request's poll loop
  // then joins it (single-flight). Only the request's own deadline race can end
  // the request on time (async-merge spec §3.6).
  let offset = 0;
  let enteredSleep!: () => void;
  const inSleep = new Promise<void>((resolve) => {
    enteredSleep = resolve;
  });
  let releaseSleep!: () => void;
  const sleepGate = new Promise<void>((resolve) => {
    releaseSleep = resolve;
  });
  const { pr, headOid, gh, server } = await openFixture(t, {
    now: () => Date.now() + offset,
    sleep: async () => {
      enteredSleep();
      await sleepGate;
    },
  });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const put = gh.respondWhenGated(
    MERGE_PUT,
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
  );
  const get = gh.respondWhenGated(
    `merge-async/${MERGE_UUID}`,
    http("200 OK", { status: "merged", details: { sha: "f".repeat(40) } }),
  );
  respondStatusRefetches(gh, headOid);
  const pending = postJson(`${pr}/merge`, mergeBody(headOid));
  // The claim's start time is fixed; jump to 300ms before its 90s budget ends.
  await put.reached();
  offset = 89_700;
  put.release();
  // The request now waits in its poll sleep. The reconciler's GET starts first…
  await inSleep;
  const [op] = await fixtureStore().list("octo/smoke#1");
  assert.ok(op);
  const reconcilerGet = server.mergeOps.observe("octo/smoke#1", op.opId, 10_000);
  await get.reached();
  // …and the request joins it.
  const started = Date.now();
  releaseSleep();
  const res = await pending;
  assert.ok(Date.now() - started < 5000, "the request waited on the joined GET");
  assert.equal(res.status, 200);
  assert.equal((await json<MergeResultPayload>(res)).operation.state, "pending");
  // Releasing the GET afterwards still records what it saw.
  get.release();
  await reconcilerGet;
  const ops = await server.mergeOps.viewsFor("octo/smoke#1");
  assert.equal(ops[0]?.state, "merged");
});

/* -------------------------- operations without a session, acks, auto-merge (§3.6) */

/**
 * A pending or unknown op written as another process would, for `octo/smoke#1`. Without `host`
 * it is as an older purr left it: nothing says which server the merge was on.
 */
const writeForeignOp = async (
  headOid: string,
  outcome: "accepted" | "indeterminate",
  host?: string,
): Promise<string> => {
  const store = fixtureStore();
  const opId = store.newOpId();
  const now = new Date().toISOString();
  await store.writeClaim("octo/smoke#1", opId, {
    ...(host !== undefined && { host }),
    pid: 1,
    startedAt: now,
    submitDeadline: new Date(Date.now() + 150_000).toISOString(),
    clientToken: "other",
    pin: "p",
    target: "main",
    stacked: false,
    mergeSet: [{ number: 1, nodeId: "PR_smoke1", headOid }],
    requested: {
      action: "merge",
      method: "SQUASH",
      sha: headOid,
      bypass: false,
      deleteBranch: false,
    },
  });
  await store.writeSubmitted("octo/smoke#1", opId, {
    outcome,
    ...(outcome === "accepted" && { httpStatus: 202, uuid: "other-uuid" }),
    origin: "ours",
    detectedAt: now,
  });
  return opId;
};

void test("GET merge returns persisted operations with box:null on a cold server whose GitHub reads all fail", async (t) => {
  // No session is ever opened, and no gh call succeeds: the persisted merge must
  // still reach the box (async-merge spec §3.6).
  const root = tmpDir(t, "purr-merge-cold-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });
  const headOid = "a".repeat(40);
  const opId = await writeForeignOp(headOid, "indeterminate");
  const gh = fakeGitHub(t, { defaultDeny: true });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const pr = `http://127.0.0.1:${address.port}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 }) })}`;

  const res = await fetch(`${pr}/merge`);
  assert.equal(res.status, 200);
  const read = await json<MergeReadPayload>(res);
  assert.equal(read.box, null);
  assert.ok(read.boxError, "why there is no box");
  assert.deepEqual(
    read.operations.map((op) => [op.opId, op.state, op.serverUnknown]),
    [[opId, "outcome_unknown", true]],
  );
  const ack = await postJson(
    `${pr}/merge/ack`,
    { opId, revision: read.operations[0]!.revision },
    { "x-purr-account": gh.account.revision() },
  );
  assert.equal(ack.status, 204);
  noSubmission(gh);
});

void test("GET merge with GitHub failing on a warm session still lists operations, with box null", async (t) => {
  const { pr, headOid } = await openFixture(t);
  const opId = await writeForeignOp(headOid, "indeterminate");
  const read = await json<MergeReadPayload>(await fetch(`${pr}/merge`));
  assert.equal(read.box, null);
  assert.deepEqual(
    read.operations.map((op) => op.opId),
    [opId],
  );
});

void test("GET merge/operations returns persisted operations with zero GitHub calls", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  const opId = await writeForeignOp(headOid, "indeterminate");
  const res = await fetch(`${pr}/merge/operations`);
  assert.equal(res.status, 200);
  const data = await json<{ operations: MergeOperationView[] }>(res);
  assert.deepEqual(
    data.operations.map((op) => op.opId),
    [opId],
  );
  noSubmission(gh);
  const requests = gh.requests();
  assert.equal(requests.length, 0, "operations-only route makes zero gh calls");
});

void test("bounded ack that loses the race is discarded and does not rewind poller or duplicate activity", async (t) => {
  const { pr, headOid, gh, server } = await openFixture(t, { ackTimeoutMs: 50 });
  const poller = pollerOf(server)!;
  const ref = { owner: "octo", repo: "smoke", number: 1 };

  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen(
    MERGE_PUT,
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
  );
  for (let i = 0; i < 3; i++) {
    gh.respondWhen(`merge-async/${MERGE_UUID}`, http("200 OK", { status: "merged", details: {} }));
  }

  // The status refetch after merge is gated:
  const oldMergedStatus = mergedStatus(headOid);
  const gate = gh.respondWhenGated("PurrPullRequestStatus", rawPrResponse(oldMergedStatus));

  // Submit merge. The bounded ack will time out after 50ms and the request will complete with 200.
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  await gate.reached();

  // While the late status refetch is still held, a poll runs with newer updatedAt and different check count:
  const newerMergedStatus = JSON.stringify({
    ...JSON.parse(oldMergedStatus),
    updatedAt: "2026-09-01T00:20:00Z",
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        id: "CR_1",
        name: "ci",
        status: "COMPLETED",
        conclusion: "SUCCESS",
      },
    ],
  });
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(newerMergedStatus));
  await poller.pollNow(ref);

  const beforeRelease = poller.checks(ref);
  assert.equal(beforeRelease.checks.checks.length, 1);
  const eventsBefore = poller.activity(ref).events;

  // Release the late status refetch:
  gate.release();
  // Allow any pending microtasks to settle:
  await new Promise((resolve) => setTimeout(resolve, 50));

  // The late status result (with 0 checks and older timestamp) must have been discarded:
  const afterRelease = poller.checks(ref);
  assert.equal(afterRelease.checks.checks.length, 1, "latest was not rewound by late ack");
  const eventsAfter = poller.activity(ref).events;
  assert.equal(
    eventsAfter.length,
    eventsBefore.length,
    "no duplicate activity event from late ack",
  );
});

void test("GET merge offers no start action while an operation blocks admission", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  await writeForeignOp(headOid, "accepted", "github.com");
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const read = await json<MergeReadPayload>(await fetch(`${pr}/merge`));
  assert.deepEqual(read.box?.startActions, []);
});

void test("an ack with the current revision acknowledges; a stale revision is a no-op", async (t) => {
  const { pr, headOid } = await openFixture(t);
  const opId = await writeForeignOp(headOid, "indeterminate", "github.com");
  const stale = await postJson(`${pr}/merge/ack`, { opId, revision: "stale" });
  assert.equal(stale.status, 204);
  let read = await json<MergeReadPayload>(await fetch(`${pr}/merge`));
  assert.equal(read.operations[0]?.acked, false);
  const current = read.operations[0]?.revision ?? "";
  assert.equal((await postJson(`${pr}/merge/ack`, { opId, revision: current })).status, 204);
  read = await json<MergeReadPayload>(await fetch(`${pr}/merge`));
  assert.equal(read.operations[0]?.acked, true);
});

void test("a merge refused for one of unknown server names no server to check it on", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  const opId = await writeForeignOp(headOid, "accepted");
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const refused = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(refused.status, 409);
  const body = await json<{ code: string; error: string; operation: MergeOperationView }>(refused);
  assert.deepEqual(
    [body.code, body.operation.opId, body.operation.serverUnknown],
    ["outcome_unknown", opId, true],
  );
  assert.equal(body.error, "an earlier merge's outcome is unknown — dismiss it first");
  noSubmission(gh);
});

for (const [label, host] of [
  ["an unknown outcome", "github.com"],
  ["an unknown outcome of unknown server", undefined],
] as const) {
  void test(`dismissing ${label} restores the start actions while its record is retained`, async (t) => {
    const { pr, headOid, gh } = await openFixture(t);
    const opId = await writeForeignOp(headOid, "indeterminate", host);
    gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
    let read = await json<MergeReadPayload>(await fetch(`${pr}/merge`));
    assert.deepEqual(read.box?.startActions, []);
    await postJson(`${pr}/merge/ack`, { opId, revision: read.operations[0]!.revision });
    gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
    read = await json<MergeReadPayload>(await fetch(`${pr}/merge`));
    assert.deepEqual(
      read.box?.startActions.map((offer) => offer.action),
      ["merge"],
    );
    assert.equal(read.operations[0]?.acked, true, "the dismissed record is still readable");
  });
}

void test("enable-auto: pin checked, refused while another merge runs, merge_when_ready not offered yet", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED" } }),
  );
  const stale = await postJson(`${pr}/merge/enable-auto`, autoMergeBody(headOid, { pin: "stale" }));
  assert.equal(stale.status, 409);
  assert.equal((await json<{ code: string }>(stale)).code, "confirm_changed");

  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED" } }),
  );
  const ready = await postJson(`${pr}/merge/enable-auto`, {
    action: "merge_when_ready",
    pin: "anything",
    expectedHeadOid: headOid,
  });
  assert.equal(ready.status, 409);
  assert.equal((await json<{ code: string }>(ready)).code, "action_not_offered");

  await writeForeignOp(headOid, "accepted", "github.com");
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED" } }),
  );
  const running = await postJson(`${pr}/merge/enable-auto`, autoMergeBody(headOid));
  assert.equal(running.status, 409);
  assert.equal((await json<{ code: string }>(running)).code, "in_flight");
  noSubmission(gh);
});

void test("disable-auto succeeds while a merge request is still in flight", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const put = gh.respondWhenGated(
    MERGE_PUT,
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
  );
  for (let i = 0; i < 3; i++) {
    gh.respondWhen(`merge-async/${MERGE_UUID}`, http("200 OK", { status: "merged", details: {} }));
  }
  respondStatusRefetches(gh, headOid, 8);
  const merging = postJson(`${pr}/merge`, mergeBody(headOid));
  await put.reached();
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      pr: { autoMergeRequest: { enabledAt: "x", mergeMethod: "SQUASH", enabledBy: null } },
    }),
  );
  gh.respondWhen(
    "disablePullRequestAutoMerge",
    JSON.stringify({ data: { disablePullRequestAutoMerge: {} } }),
  );
  const res = await postJson(`${pr}/merge/disable-auto`, {});
  assert.equal(res.status, 200);
  put.release();
  assert.equal((await merging).status, 200);
});

void test("disable-auto: already off is success; kill switch and read-only are 403", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  assert.equal((await postJson(`${pr}/merge/disable-auto`, {})).status, 200);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      repository: { viewerPermission: "READ" },
      pr: { autoMergeRequest: { enabledAt: "x", mergeMethod: "SQUASH", enabledBy: null } },
    }),
  );
  const readOnly = await postJson(`${pr}/merge/disable-auto`, {});
  assert.equal(readOnly.status, 403);
  process.env.PURR_NO_MERGE = "1";
  assert.equal((await postJson(`${pr}/merge/disable-auto`, {})).status, 403);
  delete process.env.PURR_NO_MERGE;
  noSubmission(gh);
});

void test("auto-merge mutations are classified by GitHub's error type", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED" } }),
  );
  gh.respondWhen(
    "enablePullRequestAutoMerge",
    `!partial:${JSON.stringify({ errors: [{ type: "FORBIDDEN", message: "Something unrecognised" }] })}`,
  );
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge/enable-auto`, autoMergeBody(headOid));
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "forbidden");
});

/* ------------------------------------- PR 2: enqueue, merge when ready, dequeue (§3.2) */

const QUEUED_REPO = { repository: { mergeQueue: { id: "MQ_main" } } };
const QUEUE_ENTRY = { mergeQueueEntry: { id: "MQE_1", position: 1, state: "QUEUED" } };

void test("enqueue submits merge_queue with the sha and no text, and never deletes the branch", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, QUEUED_REPO));
  gh.respondWhen(
    MERGE_PUT,
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
  );
  for (let i = 0; i < 3; i++) {
    gh.respondWhen(
      `merge-async/${MERGE_UUID}`,
      http("200 OK", { status: "enqueued", details: {} }),
    );
  }
  respondStatusRefetches(gh, headOid);
  const res = await postJson(
    `${pr}/merge`,
    mergeBody(headOid, {
      action: "enqueue",
      method: undefined,
      commitHeadline: undefined,
      commitBody: undefined,
      deleteBranch: true,
    }),
  );
  assert.equal(res.status, 200);
  const submit = asyncSubmitBody(gh);
  assert.equal(submit?.merge_action, "merge_queue");
  assert.equal(submit?.sha, headOid);
  for (const key of ["merge_method", "commit_title", "commit_message"]) {
    assert.equal(key in (submit ?? {}), false, `${key} must not be sent to the queue`);
  }
  assert.equal(mutationInput(gh, "deleteRef"), null, "an enqueue never deletes the head branch");
});

void test("merge when ready enables auto-merge with no method and no text", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { ...QUEUED_REPO, pr: { mergeStateStatus: "BLOCKED" } }),
  );
  gh.respondWhen(
    "enablePullRequestAutoMerge",
    JSON.stringify({
      data: {
        enablePullRequestAutoMerge: {
          pullRequest: {
            autoMergeRequest: { enabledAt: "x", mergeMethod: null, enabledBy: { login: "smoke" } },
          },
        },
      },
    }),
  );
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge/enable-auto`, {
    action: "merge_when_ready",
    pin: pinFor(lastBox, "merge_when_ready"),
    expectedHeadOid: headOid,
  });
  assert.equal(res.status, 200);
  const input = mutationInput(gh, "enablePullRequestAutoMerge");
  assert.equal(input?.expectedHeadOid, headOid);
  for (const key of ["mergeMethod", "commitHeadline", "commitBody"]) {
    assert.equal(key in (input ?? {}), false, `${key} must not be sent for merge when ready`);
  }
});

void test("dequeue removes a queued PR; an absent entry is already success", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { ...QUEUED_REPO, pr: QUEUE_ENTRY }));
  gh.respondWhen(
    "dequeuePullRequest",
    JSON.stringify({ data: { dequeuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } } }),
  );
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge/dequeue`, {});
  assert.equal(res.status, 200);
  assert.deepEqual(await json(res), { dequeued: true });
  assert.equal(mutationInput(gh, "dequeuePullRequest")?.id, "PR_smoke1");

  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, QUEUED_REPO));
  const absent = await postJson(`${pr}/merge/dequeue`, {});
  assert.equal(absent.status, 200);
  assert.equal(
    gh
      .requests()
      .filter(
        (r) =>
          r.endpoint === "graphql" &&
          typeof r.body === "object" &&
          r.body !== null &&
          "query" in r.body &&
          String((r.body as { query?: unknown }).query).includes("dequeuePullRequest"),
      ).length,
    1,
    "nothing to dequeue: no second mutation",
  );
});

void test("dequeue succeeds while a merge request is still in flight; read-only is 403", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, QUEUED_REPO));
  const put = gh.respondWhenGated(
    MERGE_PUT,
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
  );
  for (let i = 0; i < 3; i++) {
    gh.respondWhen(
      `merge-async/${MERGE_UUID}`,
      http("200 OK", { status: "enqueued", details: {} }),
    );
  }
  respondStatusRefetches(gh, headOid, 8);
  const enqueuing = postJson(
    `${pr}/merge`,
    mergeBody(headOid, {
      action: "enqueue",
      method: undefined,
      commitHeadline: undefined,
      commitBody: undefined,
    }),
  );
  await put.reached();
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { ...QUEUED_REPO, pr: QUEUE_ENTRY }));
  gh.respondWhen(
    "dequeuePullRequest",
    JSON.stringify({ data: { dequeuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } } }),
  );
  assert.equal((await postJson(`${pr}/merge/dequeue`, {})).status, 200);
  put.release();
  assert.equal((await enqueuing).status, 200);

  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      repository: { ...QUEUED_REPO.repository, viewerPermission: "READ" },
      pr: QUEUE_ENTRY,
    }),
  );
  assert.equal((await postJson(`${pr}/merge/dequeue`, {})).status, 403);
});

void test("POST .../merge/dequeue refusal shows GitHub's own sentence", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { ...QUEUED_REPO, pr: QUEUE_ENTRY }));
  gh.respondWhen("dequeuePullRequest", "!error:Pull Request is not mergeable");
  const res = await postJson(`${pr}/merge/dequeue`, {});
  assert.equal(res.status, 409);
  const body = await json<{ error: string; code: string }>(res);
  assert.equal(body.error, "Pull Request is not mergeable");
  assert.equal(body.code, "not_mergeable");
  assert.ok(!body.error.includes("GraphQL:"));
  assert.ok(!body.error.includes("gh:"));
});
