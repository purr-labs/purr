import { test } from "node:test";
import assert from "node:assert/strict";
import { http, httpError } from "./helpers/asyncMergeHttp.ts";
import {
  boxJson,
  openFixture,
  mergeBody,
  autoMergeBody,
  postJson,
  fixtureStore,
  MERGE_UUID,
  respondStatusRefetches,
} from "./helpers/mergeRouteFixture.ts";

void test("every status from the merge PUT (202, 403, 404, 405, 409, 422, 500) reaches mergeService as a definite answer", async (t) => {
  const statuses = [
    {
      status: 202,
      answer: http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
      expectedOutcome: "accepted",
    },
    {
      status: 403,
      answer: httpError("403 Forbidden", { message: "Resource not accessible by integration" }),
      expectedOutcome: "rejected",
    },
    {
      status: 404,
      answer: httpError("404 Not Found", { message: "Not Found" }),
      expectedOutcome: "rejected",
    },
    {
      status: 405,
      answer: httpError("405 Method Not Allowed", {
        message: "Merge commits are not allowed on this repository",
      }),
      expectedOutcome: "rejected",
    },
    {
      status: 409,
      answer: httpError("409 Conflict", {
        message: "Head branch was modified. Review and try the merge again.",
      }),
      expectedOutcome: "rejected",
    },
    {
      status: 422,
      answer: httpError("422 Unprocessable Entity", {
        message: "Validation Failed",
        errors: [{ message: "Required status check is expected" }],
      }),
      expectedOutcome: "rejected",
    },
    {
      status: 500,
      answer: httpError("500 Internal Server Error", { message: "Internal Error" }),
      expectedOutcome: "indeterminate",
    },
  ];

  for (const { status, answer, expectedOutcome } of statuses) {
    const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
    gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
    gh.respondWhen("merge-async", answer);
    if (status === 202) {
      for (let i = 0; i < 3; i++) {
        gh.respondWhen(
          `merge-async/${MERGE_UUID}`,
          http("200 OK", { status: "merged", details: { sha: "f".repeat(40) } }),
        );
      }
    }
    respondStatusRefetches(gh, headOid);

    await postJson(`${pr}/merge`, mergeBody(headOid));
    const store = fixtureStore();
    const ops = await store.list("octo/smoke#1");
    assert.equal(ops.length, 1, `ops length for ${status}`);
    const submitted = ops[0]?.submitted;
    assert.ok(submitted, `submitted record exists for ${status}`);
    assert.equal(submitted.httpStatus, status, `httpStatus for ${status}`);
    assert.equal(submitted.outcome, expectedOutcome, `outcome for ${status}`);
  }
});

void test("transport failure (network/timeout) during the PUT is dispatched, outcome unknown with no httpStatus", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen("merge-async", "!error:dial tcp: lookup api.github.com: no such host");
  respondStatusRefetches(gh, headOid);

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  const store = fixtureStore();
  const ops = await store.list("octo/smoke#1");
  const submitted = ops[0]?.submitted;
  assert.ok(submitted);
  assert.equal(submitted.outcome, "indeterminate");
  assert.equal(submitted.httpStatus, undefined);
});

void test("AccountChangedError before the PUT settles the claim as refused with code account-changed", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  const gate = gh.respondWhenGated("viewerMergeHeadlineText", boxJson(headOid));

  const mergePromise = postJson(`${pr}/merge`, mergeBody(headOid));
  await gate.reached();

  await gh.account.switchUser("token_switched_merge", { id: "U_switched", login: "switched" });
  gh.account.advance(60_000);
  await gh.account.lease();

  gate.release();

  const response = await mergePromise;
  assert.equal(response.status, 409);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const jsonResp = (await response.json()) as { error?: string; code?: string };
  assert.equal(jsonResp.code, "account-changed");

  const store = fixtureStore();
  const ops = await store.list("octo/smoke#1");
  assert.equal(ops.length, 1);
  const submitted = ops[0]?.submitted;
  assert.ok(submitted);
  assert.equal(submitted.outcome, "rejected");
  assert.equal(submitted.httpStatus, 409);
  assert.equal(submitted.details?.code, "account-changed");
});

void test("a PUT dispatched at g answering after a switch still records its durable outcome", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));

  const gate = gh.respondWhenGated(
    "merge-async",
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
  );
  for (let i = 0; i < 3; i++) {
    gh.respondWhen(
      `merge-async/${MERGE_UUID}`,
      http("200 OK", { status: "merged", details: { sha: "f".repeat(40) } }),
    );
  }
  respondStatusRefetches(gh, headOid);

  const mergePromise = postJson(`${pr}/merge`, mergeBody(headOid));
  await gate.reached();

  await gh.account.switchUser("token_switched_post_put", {
    id: "U_switched_post",
    login: "switched_post",
  });
  gh.account.advance(60_000);
  await gh.account.lease();

  gate.release();

  await mergePromise;
  const store = fixtureStore();
  const ops = await store.list("octo/smoke#1");
  assert.equal(ops.length, 1);
  const submitted = ops[0]?.submitted;
  assert.ok(submitted);
  assert.equal(submitted.outcome, "accepted");
  assert.equal(submitted.httpStatus, 202);
  assert.equal(submitted.uuid, MERGE_UUID);
});

void test("PUT 301 repository moved settles the claim as rejected with code repository-moved", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen("merge-async", http("301 Moved Permanently", { message: "Moved Permanently" }));
  respondStatusRefetches(gh, headOid);

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const jsonResp = (await res.json()) as { error?: string; code?: string };
  assert.equal(jsonResp.code, "repository-moved");

  const store = fixtureStore();
  const ops = await store.list("octo/smoke#1");
  assert.equal(ops.length, 1);
  const submitted = ops[0]?.submitted;
  assert.ok(submitted);
  assert.equal(submitted.outcome, "rejected");
  assert.equal(submitted.details?.code, "repository-moved");
});

void test("rate-limited pre-dispatch settles the claim as rejected with code rate-limited", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen("nameWithOwner", {
    status: 403,
    headers: {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60),
    },
    body: { message: "API rate limit exceeded" },
  });
  respondStatusRefetches(gh, headOid);

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 500);

  const store = fixtureStore();
  const ops = await store.list("octo/smoke#1");
  assert.equal(ops.length, 1);
  const submitted = ops[0]?.submitted;
  assert.ok(submitted);
  assert.equal(submitted.outcome, "rejected");
  assert.equal(submitted.details?.code, "rate-limited");
});

void test("startAutoMerge: gate read and mutation both use the supplied client", async (t) => {
  const { pr: _pr, headOid, gh, server } = await openFixture(t);
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  const { sessionsOf } = await import("../src/server.ts");
  const sessions = sessionsOf(server)!;
  const session = sessions.peek(ref)!;

  let suppliedGateRead = false;
  let suppliedMutation = false;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const admittedGh = Object.create(gh.github) as typeof gh.github;
  admittedGh.mergeBoxFor = async (...args) => {
    suppliedGateRead = true;
    return gh.github.mergeBoxFor(...args);
  };
  admittedGh.enablePullRequestAutoMerge = async (...args) => {
    suppliedMutation = true;
    return gh.github.enablePullRequestAutoMerge(...args);
  };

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

  const input = autoMergeBody(headOid);
  respondStatusRefetches(gh, headOid);
  await server.mergeService.startAutoMerge(session, ref, input, { gh: admittedGh });

  assert.equal(suppliedGateRead, true, "startAutoMerge must use supplied client for gate read");
  assert.equal(suppliedMutation, true, "startAutoMerge must use supplied client for mutation");
});

void test("startAutoMerge: account change while waiting for gate read fails with 409 account-changed", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  const gate = gh.respondWhenGated(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED" } }),
  );

  const autoMergePromise = postJson(`${pr}/merge/enable-auto`, autoMergeBody(headOid));
  await gate.reached();

  await gh.account.switchUser("token_switched_auto_merge", { id: "U_switched", login: "switched" });
  gh.account.advance(60_000);
  await gh.account.lease();

  gate.release();

  const response = await autoMergePromise;
  assert.equal(response.status, 409);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const jsonResp = (await response.json()) as { error?: string; code?: string };
  assert.equal(jsonResp.code, "account-changed");
});
