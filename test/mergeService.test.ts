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
  json,
  MERGE_UUID,
  respondAsyncMerged,
  respondStatusRefetches,
  STACK_ONE_BEHIND,
  stackBox,
  stackPin,
} from "./helpers/mergeRouteFixture.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { AccountChangedError } from "../src/account/account.ts";
import type { GitHub } from "../src/github.ts";
import { sessionsOf } from "../src/server.ts";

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

void test("a merge records the PR's page from its session, so its operation links there with no session", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen("merge-async", "!error:dial tcp: lookup api.github.com: no such host");
  respondStatusRefetches(gh, headOid);
  const session = await json<{ pr: { url: string } }>(await fetch(`${pr}/session`));
  assert.ok(session.pr.url.length > 0);

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  const ops = await fixtureStore().list("octo/smoke#1");
  assert.equal(ops[0]?.claim.prUrl, session.pr.url);
  const read = await json<{ operations: { url?: string }[] }>(
    await fetch(`${pr}/merge/operations`),
  );
  assert.equal(read.operations[0]?.url, session.pr.url);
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
  // 429 with the code the merge box's toast names, never a 500.
  assert.equal(res.status, 429);
  assert.match(await res.text(), /"code":"rate-limited"/);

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

/* ---------------------------------- merge writes go through the admitted client only */

type Fixture = Awaited<ReturnType<typeof openFixture>>;
type MergeWriteMethod =
  | "mergeAsync"
  | "enablePullRequestAutoMerge"
  | "updatePullRequestBranch"
  | "deleteRef"
  | "disablePullRequestAutoMerge"
  | "dequeuePullRequest";

const QUEUED_REPO = { repository: { mergeQueue: { id: "MQ_main" } } };
const AUTO_MERGE_ON = {
  autoMergeRequest: { enabledAt: "x", mergeMethod: "SQUASH", enabledBy: null },
};

const okMutation = (name: string): string =>
  JSON.stringify({ data: { [name]: { clientMutationId: null } } });

interface MergeWriteRow {
  name: string;
  /** The `mergeBoxFor` answer the write's gate reads. */
  box: (headOid: string) => string;
  /** A read after the box and before the mutation, when there is one: the one held. */
  lastRead?: { pattern: string; answer: string };
  /** Every other answer the write needs to reach (and finish) its mutation. */
  answers: (gh: Fixture["gh"], headOid: string) => void;
  /** Delete branch reports a failed deletion rather than rejecting (as after a merge). */
  reportsFailure?: true;
  /** The client method that sends the write. */
  mutation: MergeWriteMethod;
  run: (f: Fixture, gh: GitHub) => Promise<unknown>;
}

const sessionOf = (server: Fixture["server"]) => {
  const session = sessionsOf(server)?.peek(REF);
  assert.ok(session);
  return session;
};

const REF = { owner: "octo", repo: "smoke", number: 1 };

const MERGE_WRITES: MergeWriteRow[] = [
  {
    name: "merge",
    box: (headOid) => boxJson(headOid),
    answers: (gh, headOid) => respondAsyncMerged(gh, headOid),
    mutation: "mergeAsync",
    run: (f, gh) =>
      f.server.mergeService.startMerge(sessionOf(f.server), REF, mergeBody(f.headOid), { gh }),
  },
  {
    name: "auto-merge",
    box: (headOid) => boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED" } }),
    answers: (gh, headOid) => {
      gh.respondWhen(
        "enablePullRequestAutoMerge",
        JSON.stringify({
          data: {
            enablePullRequestAutoMerge: {
              pullRequest: {
                autoMergeRequest: { enabledAt: "x", mergeMethod: "SQUASH", enabledBy: null },
              },
            },
          },
        }),
      );
      respondStatusRefetches(gh, headOid);
    },
    mutation: "enablePullRequestAutoMerge",
    run: (f, gh) =>
      f.server.mergeService.startAutoMerge(sessionOf(f.server), REF, autoMergeBody(f.headOid), {
        gh,
      }),
  },
  {
    name: "update branch",
    box: (headOid) => boxJson(headOid, { pr: { viewerCanUpdateBranch: true } }),
    answers: (gh) => {
      gh.respondWhen("updatePullRequestBranch", okMutation("updatePullRequestBranch"));
      // The new head has landed: the wait ends at once.
      respondStatusRefetches(gh, "2".repeat(40));
    },
    mutation: "updatePullRequestBranch",
    run: (f, gh) =>
      f.server.mergeService.updateBranch(
        sessionOf(f.server),
        REF,
        { expectedHeadOid: f.headOid, method: "MERGE" },
        { gh },
      ),
  },
  {
    name: "rebase stack",
    box: (headOid) => stackBox(headOid),
    lastRead: {
      pattern: "StackLinearity",
      answer: STACK_ONE_BEHIND,
    },
    answers: (gh) => {
      // The first layer's update is refused: the cascade stops after one mutation.
      gh.respondWhen(
        "updatePullRequestBranch",
        JSON.stringify({ errors: [{ type: "UNPROCESSABLE", message: "merge conflict" }] }),
      );
    },
    mutation: "updatePullRequestBranch",
    run: (f, gh) =>
      f.server.mergeService.rebaseStack(
        sessionOf(f.server),
        REF,
        { pin: stackPin(f.headOid) },
        {
          gh,
        },
      ),
  },
  {
    name: "delete branch",
    box: (headOid) => boxJson(headOid, { pr: { state: "MERGED" } }),
    answers: (gh) => gh.respondWhen("deleteRef", okMutation("deleteRef")),
    mutation: "deleteRef",
    reportsFailure: true,
    run: (f, gh) => f.server.mergeService.cancel(sessionOf(f.server), REF, "delete-branch", { gh }),
  },
  {
    name: "disable auto-merge",
    box: (headOid) => boxJson(headOid, { pr: AUTO_MERGE_ON }),
    answers: (gh, headOid) => {
      gh.respondWhen(
        "disablePullRequestAutoMerge",
        JSON.stringify({ data: { disablePullRequestAutoMerge: {} } }),
      );
      respondStatusRefetches(gh, headOid);
    },
    mutation: "disablePullRequestAutoMerge",
    run: (f, gh) => f.server.mergeService.cancel(sessionOf(f.server), REF, "disable-auto", { gh }),
  },
  {
    name: "dequeue",
    box: (headOid) =>
      boxJson(headOid, {
        ...QUEUED_REPO,
        pr: { mergeQueueEntry: { id: "MQE_1", position: 1, state: "QUEUED" } },
      }),
    answers: (gh, headOid) => {
      gh.respondWhen(
        "dequeuePullRequest",
        JSON.stringify({ data: { dequeuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } } }),
      );
      respondStatusRefetches(gh, headOid);
    },
    mutation: "dequeuePullRequest",
    run: (f, gh) => f.server.mergeService.cancel(sessionOf(f.server), REF, "dequeue", { gh }),
  },
];

const isMutationRequest = (request: FakeRecordedRequest): boolean => {
  if (request.endpoint !== "graphql") return request.method !== "GET";
  const body = request.body;
  const query =
    typeof body === "object" && body !== null && "query" in body ? String(body.query) : "";
  return /^\s*mutation\b/.test(query);
};

/** The client a write is admitted with: its account's root client, held to one lease. */
const admit = async (f: Fixture): Promise<GitHub> =>
  f.gh.github.withLease(await f.gh.account.lease());

void test("every merge write reads its box and sends its mutation through the client it was admitted with", async (t) => {
  for (const row of MERGE_WRITES) {
    const f = await openFixture(t);
    f.gh.respondWhen("viewerMergeHeadlineText", row.box(f.headOid));
    if (row.lastRead) f.gh.respondWhen(row.lastRead.pattern, row.lastRead.answer);
    row.answers(f.gh, f.headOid);
    const admitted = await admit(f);
    const used: string[] = [];
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a spy over the admitted client
    const spy = Object.create(admitted) as GitHub;
    spy.mergeBoxFor = (...args) => {
      used.push("mergeBoxFor");
      return admitted.mergeBoxFor(...args);
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every spied method takes and returns what the admitted one does
    const send = admitted[row.mutation] as (...args: unknown[]) => Promise<unknown>;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
    (spy as unknown as Record<string, unknown>)[row.mutation] = (...args: unknown[]) => {
      used.push(row.mutation);
      return send(...args);
    };
    await row.run(f, spy).catch(() => {});
    assert.deepEqual(
      used.filter((m, i) => used.indexOf(m) === i),
      ["mergeBoxFor", row.mutation],
      `${row.name}: the box read and the mutation go through the admitted client`,
    );
  }
});

void test("a merge write never crosses a generation", async (t) => {
  for (const row of MERGE_WRITES) {
    const f = await openFixture(t);
    // The last read before the mutation is held: the box, or the stack's linearity after it.
    const held = row.lastRead ?? { pattern: "viewerMergeHeadlineText", answer: row.box(f.headOid) };
    if (row.lastRead) f.gh.respondWhen("viewerMergeHeadlineText", row.box(f.headOid));
    const gate = f.gh.respondWhenGated(held.pattern, held.answer);
    row.answers(f.gh, f.headOid);
    const admitted = await admit(f);
    const write = row.run(f, admitted);
    await gate.reached();
    // The admitting account moves after admission, while the box read is held.
    await f.gh.account.switchUser(`token_${row.name}`, { id: "U_switched", login: "switched" });
    f.gh.account.advance(60_000);
    await f.gh.account.lease();
    const moved = f.gh.account.generation();
    gate.release();
    if (row.reportsFailure) {
      const result: unknown = await write;
      assert.ok(
        typeof result === "object" && result !== null && "branchDeleted" in result,
        row.name,
      );
      assert.equal(result.branchDeleted, false, `${row.name}: the deletion is reported failed`);
    } else {
      await assert.rejects(write, AccountChangedError, `${row.name} rejects`);
    }
    assert.deepEqual(
      f.gh
        .requests()
        .filter((r) => r.generation === moved)
        .filter(isMutationRequest),
      [],
      `${row.name}: no mutation was sent under the new generation`,
    );
  }
});

void test("a merge's result is read where its pull request now lives, found by its id", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  // The merge is sent from where the PR was; by the time its result is read, the repository
  // has moved, and the PR's id finds it there.
  gh.respondWhen(
    "nameWithOwner",
    JSON.stringify({ data: { node: { number: 1, repository: { nameWithOwner: "octo/smoke" } } } }),
  );
  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { node: { number: 7, repository: { nameWithOwner: "octo/moved" } } } }),
  );
  gh.respondWhen(
    "--method PUT repos/octo/smoke/pulls/1/merge-async",
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
  );
  gh.respondAlways(
    `repos/octo/moved/pulls/7/merge-async/${MERGE_UUID}`,
    http("200 OK", { status: "merged", details: { sha: "f".repeat(40) } }),
  );
  respondStatusRefetches(gh, headOid);

  await postJson(`${pr}/merge`, mergeBody(headOid));
  const reads = gh
    .requests()
    .filter((request) => request.method === "GET" && request.path.includes("/merge-async/"))
    .map((request) => request.path.replace(/^\//, ""));
  assert.ok(reads.length > 0, "the merge's result was read");
  assert.deepEqual([...new Set(reads)], [`repos/octo/moved/pulls/7/merge-async/${MERGE_UUID}`]);
});

void test("a merge refused before it is sent records GitHub's own status and the named code", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen("nameWithOwner", {
    status: 403,
    body: { message: "Resource not accessible by integration" },
  });
  respondStatusRefetches(gh, headOid);

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 403);
  const [op] = await fixtureStore().list("octo/smoke#1");
  assert.equal(op?.submitted?.outcome, "rejected");
  assert.equal(op?.submitted?.httpStatus, 403);
  assert.equal(op?.submitted?.details?.code, "forbidden");
});
