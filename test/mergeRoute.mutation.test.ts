// The merge routes (GET/POST .../merge, POST .../merge/delete-branch) — a real
// server against a recording fake `gh`, same scratch-origin shape as
// reviewersAssigneesRoute.test.ts.
//
// THE RULE THIS FILE ENFORCES: no test in it may ever merge a real PR. Every
// fixture installs `installFakeGh(t, { defaultDeny: true })`, which exits 1 on
// ANY GraphQL body containing `mutation` unless a `respondWhen` rule was
// registered for it, and on any unanswered call at all. So a test that forgets a
// rule fails loudly rather than silently receiving `{}`, and a mutation can only
// ever reach the fake. Tests that must NOT merge assert the negative out loud
// (`noMergeMutation`) rather than inferring it from a 4xx.
//
// See §4.5 of `docs/superpowers/specs/2026-09-02-merge-design.md`.
//
// This file: step 6, the mutation, synchronous and stacked async. The shared
// fixture is in test/helpers/mergeRouteFixture.ts.

import { test } from "node:test";
import assert from "node:assert/strict";

import { type FakeGh } from "./helpers/fakeGh.ts";
import type { MergeResultPayload, PrActivityPayload, PrChecksPayload } from "@purr/api-types";
import {
  boxJson,
  json,
  openFixture,
  noMergeMutation,
  mergeBody,
  postJson,
  mutationInput,
  mergedStatus,
} from "./helpers/mergeRouteFixture.ts";

/* ------------------------------------------------------ step 6: the mutation */

for (const status of ["CLEAN", "UNSTABLE", "HAS_HOOKS"] as const) {
  for (const method of ["MERGE", "SQUASH", "REBASE"] as const) {
    void test(`POST .../merge merges a ${status} PR via ${method}`, async (t) => {
      const { pr, headOid, gh } = await openFixture(t);
      gh.respondWhen(
        "viewerMergeHeadlineText",
        boxJson(headOid, { pr: { mergeStateStatus: status } }),
      );
      gh.respondWhen(
        "mergePullRequest",
        JSON.stringify({
          data: {
            mergePullRequest: {
              pullRequest: {
                id: "PR_smoke1",
                state: "MERGED",
                mergedAt: "2026-09-01T00:10:00Z",
                mergeCommit: { oid: "f".repeat(40) },
              },
            },
          },
        }),
      );
      // `acknowledgeOwnUpdate`'s `gh pr view` is not GraphQL, so it comes off the
      // FIFO queue by index: two calls precede it (the box read, the mutation).
      gh.respond("{}", "{}", mergedStatus(headOid));
      const res = await postJson(
        `${pr}/merge`,
        mergeBody(headOid, { method, commitHeadline: "subject", commitBody: "body\nlines" }),
      );
      assert.equal(res.status, 200);
      const body = await json<{ checks: PrChecksPayload; mergeCommitOid: string }>(res);

      const input = mutationInput(gh, "mergePullRequest");
      assert.ok(input, "the merge mutation was never recorded");
      assert.equal(input.mergeMethod, method);
      assert.equal(input.expectedHeadOid, headOid, "the pin the user was shown, always");
      assert.equal(input.pullRequestId, "PR_smoke1");
      if (method === "REBASE") {
        // REBASE's commits keep their own messages and the mutation ignores these
        // two fields — sending them would imply an effect that does not exist.
        assert.ok(!("commitHeadline" in input), "REBASE must not carry a headline");
        assert.ok(!("commitBody" in input));
      } else {
        // WYSIWYG (§1.2): what was displayed is what is sent, even unedited —
        // omitting them would let GitHub recompute a default that has since
        // changed.
        assert.equal(input.commitHeadline, "subject");
        assert.equal(input.commitBody, "body\nlines");
      }

      // The result path: the poller's own view now says MERGED, with lifecycle.
      assert.equal(body.checks.prState, "MERGED");
      assert.equal(body.checks.lifecycle.merged?.by, "smoke");
      assert.equal(body.mergeCommitOid, "f".repeat(40));
      // No `deleteRef` — the checkbox was unchecked.
      assert.equal(mutationInput(gh, "deleteRef"), null);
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

/** A minimal one-layer stack override for `boxJson`'s `pr` half — position 1,
 * nothing below it, so `merging: [1]` and the async request covers just this PR. */
const stackedPrOverride = {
  stackEntry: { position: 1 },
  stack: {
    number: 9,
    size: 1,
    baseRefName: "main",
    entries: {
      nodes: [
        {
          position: 1,
          pullRequest: { number: 1, state: "OPEN", isDraft: false, mergeStateStatus: "CLEAN" },
        },
      ],
    },
  },
};

const asyncMergeJson = (status: string, details: Record<string, unknown> = {}): string =>
  JSON.stringify({ status, details });

/** The submit call's JSON body — the one gh invocation whose argv carries both
 * `PUT` and the bare `merge-async` path (no uuid tail, unlike a poll GET). */
const asyncSubmitBody = (gh: FakeGh): Record<string, unknown> | null => {
  const call = gh
    .recorded()
    .find((c) => c.args.includes("PUT") && c.args.some((a) => a.endsWith("/merge-async")));
  if (!call?.stdin) return null;
  // oxlint-disable-next-line no-unsafe-type-assertion -- the fake recorded what purr itself sent
  return JSON.parse(call.stdin) as Record<string, unknown>;
};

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
  gh.respond("{}", "{}", "{}", "{}", mergedStatus(headOid));

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.deepEqual(body.async, { status: "merged", uuid: "uuid-1" });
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
  // GitHub writes the commit messages for a stack merge — purr sends neither.
  assert.ok(!("commit_title" in submitted));
  assert.ok(!("commit_message" in submitted));
  // The legacy mutation must never have fired for a stacked PR.
  for (const call of gh.recorded()) {
    assert.ok(!(call.stdin ?? "").includes("mergePullRequest"));
  }

  // Both the submit and a poll call GitHub's documented preview version —
  // `-H` and its value are two separate argv tokens, not one string.
  const put = gh.recorded().find((c) => c.args.includes("PUT"));
  const get = gh.recorded().find((c) => c.args.some((a) => a.includes("merge-async/uuid-1")));
  for (const call of [put, get]) {
    assert.ok(call, "expected call missing from the recording");
    const headerAt = call.args.indexOf("-H");
    assert.ok(headerAt >= 0, `no -H header on ${call.args.join(" ")}`);
    assert.equal(call.args[headerAt + 1], "X-GitHub-Api-Version: 2026-03-10");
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
  gh.respond(
    "{}",
    "{}",
    "{}",
    JSON.stringify({ ...JSON.parse(mergedStatus(headOid)), baseRefName: "layer-1" }),
  );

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
  gh.respond("{}", "{}", "{}", mergedStatus(headOid));

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.deepEqual(body.async, { status: "enqueued", uuid: "uuid-2" });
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
  noMergeMutation(gh);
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
  noMergeMutation(gh);
});

/**
 * A genuine GitHub REST error envelope — `{message, documentation_url,
 * errors}` — for the endpoint's own `{status, details}` shape it is NOT: it
 * carries no `status` at all. `gh` exits non-zero for plenty of failures
 * that have nothing to do with `merge-async`'s own envelope (a withdrawn
 * preview's 404, a read-only token's 403), and this is what that body looks
 * like. `errors[0].message` is only here so the fake `gh`'s own `!partial:`
 * stderr synthesis carries the same text a real `gh api` failure's stderr
 * would — the fixture's concession, not part of GitHub's real shape.
 */
const unrelatedGitHubErrorBody = (message: string): string =>
  JSON.stringify({
    message,
    documentation_url: "https://docs.github.com/rest",
    errors: [{ message }],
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
  // `status`), so it was rethrown instead of read as `pending` — no poll,
  // no acknowledgeOwnUpdate refetch: exactly the box read plus the one
  // failing submit call, nothing more.
  assert.equal(gh.recorded().length, 2);
  noMergeMutation(gh);
});

void test("POST .../merge poll failing with an unrelated GitHub error body is classified, never treated as pending", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: stackedPrOverride }));
  gh.respondWhen(
    "--method PUT repos/octo/smoke/pulls/1/merge-async",
    asyncMergeJson("pending", { uuid: "uuid-6" }),
  );
  gh.respondWhen(
    "merge-async/uuid-6",
    `!partial:${unrelatedGitHubErrorBody("Resource not accessible by integration")}`,
  );

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "forbidden");
  assert.match(body.error, /Resource not accessible by integration/);
  // Box read, PUT submit, one failing poll — never a second poll, never
  // acknowledgeOwnUpdate.
  assert.equal(gh.recorded().length, 3);
  noMergeMutation(gh);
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
  assert.deepEqual(body.async, { status: "pending", uuid: "uuid-4" });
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
    `!partial:${asyncMergeJson("pending", { uuid: "uuid-existing" })}`,
  );
  gh.respondWhen(
    "merge-async/uuid-existing",
    asyncMergeJson("merged", { uuid: "uuid-existing", sha: "f".repeat(40) }),
  );
  gh.respond("{}", "{}", "{}", mergedStatus(headOid));

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.deepEqual(body.async, { status: "merged", uuid: "uuid-existing" });
});

void test("POST .../merge sends merge_action:merge_queue when the stack's base has a queue", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      repository: { mergeQueue: { id: "MQ_1" } },
      pr: stackedPrOverride,
    }),
  );
  gh.respondWhen(
    "--method PUT repos/octo/smoke/pulls/1/merge-async",
    asyncMergeJson("pending", { uuid: "uuid-5" }),
  );
  gh.respondWhen(
    "merge-async/uuid-5",
    asyncMergeJson("merged", { uuid: "uuid-5", sha: "f".repeat(40) }),
  );
  gh.respond("{}", "{}", "{}", mergedStatus(headOid));

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  assert.equal(asyncSubmitBody(gh)?.merge_action, "merge_queue");
});

void test("a non-stacked PR still merges through the mutation — merge-async never appears", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen(
    "mergePullRequest",
    JSON.stringify({
      data: {
        mergePullRequest: {
          pullRequest: {
            id: "PR_smoke1",
            state: "MERGED",
            mergedAt: "2026-09-01T00:10:00Z",
            mergeCommit: { oid: "f".repeat(40) },
          },
        },
      },
    }),
  );
  gh.respond("{}", "{}", mergedStatus(headOid));

  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 200);
  const body = await json<MergeResultPayload>(res);
  assert.equal(body.async, undefined);
  for (const call of gh.recorded()) {
    assert.ok(
      !call.args.some((a) => a.includes("merge-async")),
      `merge-async reached gh for a non-stacked PR: ${call.args.join(" ")}`,
    );
  }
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
  gh.respondWhen(
    "mergePullRequest",
    JSON.stringify({
      data: {
        mergePullRequest: {
          pullRequest: { id: "PR_smoke1", state: "MERGED", mergedAt: "x", mergeCommit: null },
        },
      },
    }),
  );
  gh.respond("{}", "{}", mergedStatus(headOid));
  assert.equal((await postJson(`${pr}/merge`, mergeBody(headOid))).status, 200);
  const base = pr.slice(0, pr.indexOf("/api/"));
  const activity = await json<Record<string, PrActivityPayload>>(
    await fetch(`${base}/api/activity?prs=octo/smoke%231`),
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
