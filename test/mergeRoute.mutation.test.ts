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
// This file: step 6, the mutation, synchronous and stacked async. The shared
// fixture is in test/helpers/mergeRouteFixture.ts.

import { test } from "node:test";
import assert from "node:assert/strict";

import type { MergeReadPayload, MergeResultPayload, PrActivityPayload } from "@purr/api-types";
import { http } from "./helpers/asyncMergeHttp.ts";
import {
  boxJson,
  json,
  openFixture,
  noSubmission,
  noLegacyMerge,
  mergeBody,
  postJson,
  mutationInput,
  mergedStatus,
  respondAsyncMerged,
  respondStatusRefetches,
  asyncSubmitBody,
  asyncMergeJson,
  stackedPrOverride,
  unrelatedGitHubErrorBody,
  MERGE_PUT,
  MERGE_UUID,
} from "./helpers/mergeRouteFixture.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { builtLocator } from "./helpers/builtKeys.ts";

/* ------------------------------------------------------ step 6: the mutation */

for (const status of ["CLEAN", "UNSTABLE", "HAS_HOOKS"] as const) {
  for (const method of ["MERGE", "SQUASH", "REBASE"] as const) {
    void test(`POST .../merge merges a ${status} PR via ${method}`, async (t) => {
      const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
      gh.respondWhen(
        "viewerMergeHeadlineText",
        boxJson(headOid, { pr: { mergeStateStatus: status } }),
      );
      respondAsyncMerged(gh, headOid);
      const res = await postJson(
        `${pr}/merge`,
        mergeBody(headOid, { method, commitHeadline: "subject", commitBody: "body\nlines" }),
      );
      assert.equal(res.status, 200);
      const body = await json<MergeResultPayload>(res);

      const input = asyncSubmitBody(gh);
      assert.ok(input, "the merge-async submit was never recorded");
      assert.equal(input.merge_action, "direct_merge");
      assert.equal(input.merge_method, method.toLowerCase());
      assert.equal(input.sha, headOid, "the pin the user was shown, always");
      assert.equal(input.bypass_rules, false, "bypass is always explicit");
      if (method === "REBASE") {
        // REBASE's commits keep their own messages — sending text would imply an
        // effect that does not exist.
        assert.ok(!("commit_title" in input), "REBASE must not carry a title");
        assert.ok(!("commit_message" in input));
      } else {
        // WYSIWYG (§1.2): what was displayed is what is sent, even unedited.
        assert.equal(input.commit_title, "subject");
        assert.equal(input.commit_message, "body\nlines");
      }

      // The result path: the operation merged, and the poller's view says MERGED.
      assert.deepEqual([body.operation.state, body.operation.origin], ["merged", "ours"]);
      assert.equal(body.operation.result?.mergeCommitOid, "f".repeat(40));
      assert.equal(body.checks.prState, "MERGED");
      assert.equal(body.checks.lifecycle.merged?.by, "smoke");
      // The client adopts the merged state with the offer beside it: a merged PR offers none.
      assert.deepEqual(body.checks.stateActions, []);
      // No `deleteRef` — the checkbox was unchecked.
      assert.equal(mutationInput(gh, "deleteRef"), null);
      noLegacyMerge(gh);
    });
  }
}

/* ------------------------------------------- step 6b: stacked PR async merge
 *
 * §5.4: a PR that is part of a stack never reaches `mergePullRequest` —
 * GitHub refuses it there and requires the async `merge-async` REST endpoint
 * instead. Every test below injects an immediately-resolving `sleep` so the
 * poll loop's real 1s cadence never actually elapses.
 */

void test("POST .../merge merges a stacked PR through the async endpoint (pending → merged)", async (t) => {
  const sleeps: number[] = [];
  const { pr, headOid, gh } = await openFixture(t, {
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: stackedPrOverride }));
  gh.respondWhen(
    "--method PUT repos/octo/smoke/pulls/1/merge-async",
    asyncMergeJson("pending", { uuid: "uuid-1" }),
  );
  gh.respondWhen("merge-async/uuid-1", asyncMergeJson("pending", { uuid: "uuid-1" }));
  gh.respondWhen(
    "merge-async/uuid-1",
    asyncMergeJson("merged", { uuid: "uuid-1", sha: "f".repeat(40) }),
  );
  // acknowledgeOwnUpdate's own refetch is unmatched REST; four calls precede it
  // (box read, PUT submit, two GET polls), so the real payload sits at index 4.
  respondStatusRefetches(gh, headOid);

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.deepEqual([body.operation.state, body.operation.origin], ["merged", "ours"]);
  // Not offered for a stack — no deleteRef, no branch-deletion attempt at all.
  assert.equal(body.branchDeleted, false);
  assert.equal(mutationInput(gh, "deleteRef"), null);
  assert.equal(body.checks.prState, "MERGED");
  // Polled exactly twice, once per second, never blocking on a real clock.
  assert.deepEqual(sleeps, [1000, 1000]);

  const submitted = asyncSubmitBody(gh);
  assert.ok(submitted, "the async submit call was never recorded");
  assert.equal(submitted.merge_method, "squash");
  assert.equal(submitted.merge_action, "direct_merge");
  assert.equal(submitted.sha, headOid);
  // The edited (or default) text the user saw is sent for a stack merge too;
  // GitHub applies it to this layer's commit (async-merge spec §1.1, §3.5).
  assert.equal(submitted.commit_title, "pr change (#1)");
  assert.equal(submitted.commit_message, "");
  // Both the submit and a poll call GitHub's documented preview version
  const put = gh.requests().find((r) => r.method === "PUT" && r.path.includes("merge-async"));
  const get = gh
    .requests()
    .find((r) => r.method === "GET" && r.path.includes("merge-async/uuid-1"));
  for (const req of [put, get]) {
    assert.ok(req, "expected request missing from the recording");
    const version = req.headers?.["x-github-api-version"] ?? req.headers?.["X-GitHub-Api-Version"];
    assert.equal(version, "2026-03-10");
  }
});

void test("POST .../merge reports the stack trunk, not the layer's own base, as merged-into", async (t) => {
  // This layer's own base is `layer-1` (another layer of the stack, exactly
  // like GitHub sets it for a mid-stack PR) while the stack's trunk is
  // `main` — the discrepancy the bug fix (`withStackTrunkLifecycle` in
  // src/server.ts) exists to correct. `mergedStatus`'s own `baseRefName`
  // mirrors what a real `gh pr view` would answer post-merge: still the
  // layer's own (current) base, never the trunk.
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { ...stackedPrOverride, baseRefName: "layer-1" } }),
  );
  gh.respondWhen(
    "--method PUT repos/octo/smoke/pulls/1/merge-async",
    asyncMergeJson("pending", { uuid: "uuid-trunk" }),
  );
  gh.respondWhen(
    "merge-async/uuid-trunk",
    asyncMergeJson("merged", { uuid: "uuid-trunk", sha: "f".repeat(40) }),
  );
  for (let i = 0; i < 4; i++) {
    const statusPayload = JSON.stringify({
      ...JSON.parse(mergedStatus(headOid)),
      baseRefName: "layer-1",
    });
    gh.respondWhen("PurrPullRequestStatus", rawPrResponse(statusPayload));
  }

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.equal(body.checks.prState, "MERGED");
  assert.equal(
    body.checks.lifecycle.merged?.into,
    "main",
    "the merge result must report the stack's trunk, not the layer's own base",
  );
});

void test("POST .../merge treats an enqueued async merge as terminal success", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: stackedPrOverride }));
  gh.respondWhen(
    "--method PUT repos/octo/smoke/pulls/1/merge-async",
    asyncMergeJson("pending", { uuid: "uuid-2" }),
  );
  gh.respondWhen("merge-async/uuid-2", asyncMergeJson("enqueued", { uuid: "uuid-2" }));
  respondStatusRefetches(gh, headOid);

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.equal(body.operation.state, "enqueued");
});

void test("POST .../merge classifies a failed async merge as a merge refusal", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: stackedPrOverride }));
  gh.respondWhen(
    "--method PUT repos/octo/smoke/pulls/1/merge-async",
    asyncMergeJson("pending", { uuid: "uuid-3" }),
  );
  gh.respondWhen(
    "merge-async/uuid-3",
    asyncMergeJson("failed", { uuid: "uuid-3", message: "Pull Request is not mergeable" }),
  );

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "not_mergeable");
  assert.match(body.error, /Pull Request is not mergeable/);
  // A failure never reaches acknowledgeOwnUpdate/deleteRef.
  noLegacyMerge(gh);
});

void test("POST .../merge 400 on the async submit is a merge refusal", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: stackedPrOverride }));
  gh.respondWhen(
    "--method PUT repos/octo/smoke/pulls/1/merge-async",
    `!partial:${asyncMergeJson("failed", { message: "Base branch was modified. Review and try the merge again." })}`,
  );

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "base_moved");
  assert.match(body.error, /Base branch was modified/);
  noLegacyMerge(gh);
});

void test("POST .../merge submit failing with an unrelated GitHub error body is classified, never treated as pending", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: stackedPrOverride }));
  gh.respondWhen(
    "--method PUT repos/octo/smoke/pulls/1/merge-async",
    `!partial:${unrelatedGitHubErrorBody("Resource not accessible by integration")}`,
  );

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "forbidden");
  assert.match(body.error, /Resource not accessible by integration/);
  // The body was never recognized as a genuine async-merge envelope (no
  // `status`), so it was never read as `pending`: no poll followed.
  assert.ok(
    !gh.requests().some((req) => req.path.includes("merge-async/")),
    "a refused submit is never polled",
  );
  noLegacyMerge(gh);
});

void test("POST .../merge: a poll answered with a non-async body leaves the merge pending, observation unavailable", async (t) => {
  // A GET that does not answer with the async envelope tells purr nothing about
  // the merge GitHub accepted: it is never a failure (async-merge spec §3.6).
  let clock = Date.now();
  const { pr, headOid, gh } = await openFixture(t, {
    sleep: async () => {},
    now: () => (clock += 5000),
  });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: stackedPrOverride }));
  gh.respondWhen(MERGE_PUT, asyncMergeJson("pending", { uuid: "uuid-6" }));
  for (let i = 0; i < 40; i++) {
    gh.respondWhen(
      "merge-async/uuid-6",
      `!partial:${unrelatedGitHubErrorBody("Resource not accessible by integration")}`,
    );
  }
  respondStatusRefetches(gh, headOid);

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.equal(body.operation.state, "pending");
  assert.equal(body.operation.observation, "unavailable");
  noLegacyMerge(gh);
});

void test("POST .../merge answers async.status:pending with the uuid once the 90s WALL-CLOCK budget runs out", async (t) => {
  // The budget is wall-clock time, not "number of sleeps": a pure counter
  // (`budget -= 1000` per iteration) would always allow exactly 90
  // iterations, no matter how long each poll's own `gh api` call took. This
  // fake `sleep` adds 500ms of simulated poll latency on top of the 1000ms
  // interval on every call, landing AFTER `sleep` returns and BEFORE the
  // loop re-checks `now()` — so a deadline-based loop stops in 60
  // iterations (1500ms each), not 90. A test asserting 90 here would pass
  // against BOTH the old counter and the new deadline, proving nothing; 60
  // only comes out of the deadline actually reading `now()`.
  const sleeps: number[] = [];
  let clock = 0;
  const { pr, headOid, gh } = await openFixture(t, {
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms + 500;
    },
    now: () => clock,
  });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: stackedPrOverride }));
  gh.respondWhen(
    "--method PUT repos/octo/smoke/pulls/1/merge-async",
    asyncMergeJson("pending", { uuid: "uuid-4" }),
  );
  // Every poll answers `pending` — the loop must give up once the deadline
  // passes rather than looping forever.
  gh.respond(...Array(65).fill(asyncMergeJson("pending", { uuid: "uuid-4" })));

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.equal(body.operation.state, "pending");
  assert.ok(sleeps.length >= 1, "at least one poll happened before the deadline");
  assert.equal(
    sleeps.length,
    60,
    "the loop stops once the wall-clock deadline passes, accounting for each poll's own latency",
  );
});

void test("POST .../merge reuses the uuid from a 409 (an already-pending request)", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: stackedPrOverride }));
  // gh exits non-zero for the 409 too, exactly like the 400 case — the body
  // still carries the existing request's own uuid to reuse.
  gh.respondWhen(
    "--method PUT repos/octo/smoke/pulls/1/merge-async",
    `!partial:${asyncMergeJson("pending", { uuid: "uuid-existing" }, "409 Conflict")}`,
  );
  gh.respondWhen(
    "merge-async/uuid-existing",
    asyncMergeJson("merged", { uuid: "uuid-existing", sha: "f".repeat(40) }),
  );
  respondStatusRefetches(gh, headOid);

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.deepEqual([body.operation.state, body.operation.origin], ["merged", "adopted"]);
});

void test("POST .../merge does not offer enqueue on a queued target when stack picture is incomplete", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondAlways(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      repository: { mergeQueue: { id: "MQ_1" } },
      pr: {
        ...stackedPrOverride,
        stack: { ...stackedPrOverride.stack, size: 2 },
      },
    }),
  );
  const getRes = await fetch(`${pr}/merge`);
  const box = (await json<MergeReadPayload>(getRes)).box!;
  assert.deepEqual(box.startActions, [], "an incomplete stack offers no start actions");
  const res = await postJson(
    `${pr}/merge`,
    mergeBody(headOid, {
      action: "enqueue",
      method: undefined,
      commitHeadline: undefined,
      commitBody: undefined,
    }),
  );
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "action_not_offered");
  noSubmission(gh);
});

void test("POST .../merge offers and submits enqueue for a complete all-mergeable stack on a queued target", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  const completeStackOverride = {
    stackEntry: { position: 1 },
    stack: {
      number: 9,
      size: 1,
      baseRefName: "main",
      entries: {
        nodes: [
          {
            position: 1,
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
  gh.respondAlways(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      repository: { mergeQueue: { id: "MQ_1" } },
      pr: completeStackOverride,
    }),
  );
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

  const getRes = await fetch(`${pr}/merge`);
  const box = (await json<MergeReadPayload>(getRes)).box!;
  assert.equal(box.queueTarget, true);
  assert.equal(box.stack?.complete, true);
  const enqueueOffer = box.startActions.find((a) => a.action === "enqueue");
  assert.ok(enqueueOffer, "complete stack on queued target offers enqueue");

  const res = await postJson(
    `${pr}/merge`,
    mergeBody(headOid, {
      action: "enqueue",
      pin: enqueueOffer.pin,
      method: undefined,
      commitHeadline: undefined,
      commitBody: undefined,
      deleteBranch: false,
    }),
  );
  assert.equal(res.status, 200);
  const submit = asyncSubmitBody(gh);
  assert.equal(submit?.merge_action, "merge_queue");
  assert.equal(submit?.sha, headOid);
});

void test("an upper stack layer's gate reads the queue of the stack's trunk, not its own base", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      pr: {
        stackEntry: { position: 2 },
        stack: {
          number: 9,
          size: 2,
          baseRefName: "trunk",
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
      },
    }),
  );
  gh.respondWhen(
    "MergeBoxQueue",
    JSON.stringify({ data: { repository: { mergeQueue: { id: "MQ_trunk" } } } }),
  );
  const payload = await json<MergeReadPayload>(await fetch(`${pr}/merge`));
  assert.equal(payload.box?.queueTarget, true);
  assert.equal(payload.box?.stack?.complete, true);
  const queueReq = gh.requests().find((r) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const q = (r.body as { query?: string })?.query ?? "";
    return q.includes("MergeBoxQueue");
  });
  assert.ok(queueReq, "the trunk's queue was read");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const queueVars = (queueReq.body as { variables?: Record<string, unknown> })?.variables ?? {};
  assert.equal(queueVars.branch, "trunk");
});

/** One visible stack entry, as the merge box query returns it. */
const stackNode = (position: number, number: number, oid: string) => ({
  position,
  pullRequest: {
    id: `PR_${number}`,
    number,
    state: "OPEN",
    isDraft: false,
    mergeStateStatus: "CLEAN",
    headRefOid: oid,
  },
});

void test("stack entries beyond one page are paged in", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      pr: {
        stackEntry: { position: 2 },
        stack: {
          number: 9,
          size: 2,
          baseRefName: "main",
          entries: {
            pageInfo: { hasNextPage: true, endCursor: "c1" },
            nodes: [stackNode(1, 0, "0".repeat(40))],
          },
        },
      },
    }),
  );
  gh.respondWhen(
    "MergeBoxStackPage",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            stack: {
              entries: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [stackNode(2, 1, headOid)],
              },
            },
          },
        },
      },
    }),
  );
  const payload = await json<MergeReadPayload>(await fetch(`${pr}/merge`));
  assert.equal(payload.box?.stack?.complete, true);
  const pageReq = gh.requests().find((r) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const q = (r.body as { query?: string })?.query ?? "";
    return q.includes("MergeBoxStackPage");
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const pageVars = (pageReq?.body as { variables?: Record<string, unknown> })?.variables ?? {};
  assert.equal(pageVars.after, "c1");
});

void test("a non-stacked PR merges through merge-async — the legacy mutation never appears", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  respondAsyncMerged(gh, headOid);

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.deepEqual([body.operation.state, body.operation.origin], ["merged", "ours"]);
  assert.ok(asyncSubmitBody(gh), "the merge went through merge-async");
  noLegacyMerge(gh);
});

void test("the merge's own OPEN→MERGED observation lands without logging a state event", async (t) => {
  // §3.8: `acknowledgeOwnUpdate` writes the OPEN→MERGED observation straight into
  // the poller's `latest` — a reseed, never a diff — so the user is not toasted
  // (or tab-dotted) for their own merge. The BOTH halves matter and are both
  // asserted below: the snapshot did move to MERGED (so this is not passing
  // because nothing happened) and the event ring stayed empty.
  //
  // The harder case — an INDEPENDENT poll tick landing inside the mutation's own
  // window — needs a deliberately slow fake `gh` against a fast poll interval and
  // is already covered end-to-end for every mutation by ownMutationRace.test.ts;
  // merge goes through the identical `withOwnMutation` wrapper, so it is not
  // re-staged here.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  respondAsyncMerged(gh, headOid);
  // The ref read right before any deletion: still at the merged head.
  gh.respondWhen("HeadRefOid", JSON.stringify({ data: { node: { target: { oid: headOid } } } }));
  respondStatusRefetches(gh, headOid);
  assert.equal((await postJson(`${pr}/merge`, mergeBody(headOid))).status, 200);
  const base = pr.slice(0, pr.indexOf("/api/"));
  const activity = await json<Record<string, PrActivityPayload>>(
    await fetch(
      `${base}/api/activity?prs=${encodeURIComponent(builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 }))}`,
    ),
  );
  const entries = Object.values(activity);
  assert.equal(entries.length, 1);
  // Non-vacuity: the observation DID land, so an empty ring below means the diff
  // was suppressed, not that nothing was observed.
  assert.equal(entries[0]!.prState, "MERGED");
  assert.deepEqual(
    entries[0]!.events.filter((event) => event.type === "state"),
    [],
    "purr toasted the user for their own merge",
  );
});
