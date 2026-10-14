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
// This file: deleteBranch, the retry route, GitHub's refusals, review findings
// and auto-merge. The shared fixture is in test/helpers/mergeRouteFixture.ts.

import { test } from "node:test";
import assert from "node:assert/strict";

import type { MergeBoxPayload } from "@purr/api-types";
import {
  prJson,
  boxJson,
  json,
  openFixture,
  noMergeMutation,
  mergeBody,
  postJson,
  mutationInput,
  mergedStatus,
} from "./helpers/mergeRouteFixture.ts";

for (const value of ["0", "false", "no", "off", "FALSE", " off "]) {
  void test(`PURR_NO_MERGE=${JSON.stringify(value)} leaves merging enabled`, async (t) => {
    // The other direction matters too: an explicit "off" must not disable it, or
    // the variable becomes impossible to turn back off in a shell that exports it.
    const { pr, headOid, gh } = await openFixture(t);
    process.env.PURR_NO_MERGE = value;
    gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
    const box = await json<MergeBoxPayload>(await fetch(`${pr}/merge`));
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
    noMergeMutation(gh);
  });
}

void test("an empty headline is fine for REBASE, which sends none at all", async (t) => {
  // `REBASE`'s commits keep their own messages, so there is no subject to be empty.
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
  const res = await postJson(
    `${pr}/merge`,
    mergeBody(headOid, { method: "REBASE", commitHeadline: "" }),
  );
  assert.equal(res.status, 200);
  const input = mutationInput(gh, "mergePullRequest");
  assert.ok(input && !("commitHeadline" in input));
});

void test("a 256-character headline and a 64KB body are accepted", async (t) => {
  // The caps are bounds, not a narrower contract than git's own.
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
  const box = await json<MergeBoxPayload>(await fetch(`${pr}/merge`));
  assert.equal(box.branchDeletion.defaultBranch, true);
  assert.equal(box.branchDeletion.offered, false, "purr offered to delete `main`");
});

void test("a merge with deleteBranch:true never deletes the default branch", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { headRef: { id: "REF_main", name: "main" } } }),
  );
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
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { deleteBranch: true }));
  assert.equal(res.status, 200);
  assert.equal((await json<{ branchDeleted: boolean }>(res)).branchDeleted, false);
  assert.equal(mutationInput(gh, "deleteRef"), null, "purr deleted `main`");
});

/* ------------- plausible: server-side per-PR single-flight on POST merge */

void test("a second concurrent merge of one PR is refused with in_flight", async (t) => {
  // The client's `runExclusive` lives inside one tab; two windows (or a tab plus a
  // script) reach this route with nothing between them. Both would pass the same
  // gate against the same head and both would issue the mutation.
  const { pr, headOid, gh } = await openFixture(t);
  // The first merge's gate read is held, so the second request reaches the
  // route while the first is certainly still running. Sent side by side
  // instead, a loaded run could finish the first before the second arrives:
  // nothing is in flight then, and the second is a fresh merge (it got a 500
  // from the default-deny fake gh, having no box read left to answer it).
  const boxRead = gh.respondWhenGated("viewerMergeHeadlineText", boxJson(headOid));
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
  const firstMerge = postJson(`${pr}/merge`, mergeBody(headOid));
  await boxRead.reached();
  const second = await postJson(`${pr}/merge`, mergeBody(headOid));
  boxRead.release();
  const first = await firstMerge;
  assert.equal(second.status, 409);
  assert.equal((await json<{ code: string }>(second)).code, "in_flight");
  assert.equal(first.status, 200);
  // Exactly ONE merge mutation reached gh.
  const merges = gh.recorded().filter((call) => (call.stdin ?? "").includes("mergePullRequest"));
  assert.equal(merges.length, 1);
});

/* ---------------------------------------------- auto-merge routes */

const autoMergeBody = (headOid: string, over: Record<string, unknown> = {}): unknown => ({
  method: "SQUASH",
  expectedHeadOid: headOid,
  commitHeadline: "pr change (#1)",
  commitBody: "",
  ...over,
});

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
  gh.respond("{}", "{}", prJson(headOid));
  const res = await postJson(`${pr}/merge/enable-auto`, autoMergeBody(headOid));
  assert.equal(res.status, 200);
  const body = await json<{ autoMerge: { enabledAt: string; mergeMethod: string; login: string } }>(
    res,
  );
  assert.equal(body.autoMerge.login, "smoke");
  assert.equal(body.autoMerge.mergeMethod, "SQUASH");
  const input = mutationInput(gh, "enablePullRequestAutoMerge");
  assert.equal(input?.expectedHeadOid, headOid);
  assert.equal(input?.mergeMethod, "SQUASH");
});

void test("POST merge/enable-auto rejects if expectedHeadOid differs (head_moved)", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED" } }),
  );
  const staleOid = "b".repeat(40);
  const res = await postJson(`${pr}/merge/enable-auto`, autoMergeBody(staleOid));
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "head_moved");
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
  assert.equal((await json<{ code: string }>(res)).code, "not_mergeable");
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
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "not_mergeable");
  assert.match(body.error, /stacked/i);
});

void test("POST merge/enable-auto rejects under PURR_NO_MERGE kill switch", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  process.env.PURR_NO_MERGE = "1";
  const res = await postJson(`${pr}/merge/enable-auto`, autoMergeBody(headOid));
  assert.equal(res.status, 403);
  assert.equal((await json<{ code: string }>(res)).code, "merge_disabled");
  noMergeMutation(gh);
});

void test("POST merge/disable-auto disables active auto-merge", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      pr: {
        autoMergeRequest: {
          enabledAt: "2026-09-01T00:00:00Z",
          mergeMethod: "SQUASH",
          enabledBy: { login: "smoke" },
        },
      },
    }),
  );
  gh.respondWhen(
    "disablePullRequestAutoMerge",
    JSON.stringify({
      data: {
        disablePullRequestAutoMerge: { clientMutationId: "1" },
      },
    }),
  );
  gh.respond("{}", "{}", prJson(headOid));
  const res = await postJson(`${pr}/merge/disable-auto`, {});
  assert.equal(res.status, 200);
  assert.deepEqual(await json<{ disabled: boolean }>(res), { disabled: true });
});

void test("POST merge/disable-auto is satisfied (200) when autoMerge is already null", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const res = await postJson(`${pr}/merge/disable-auto`, {});
  assert.equal(res.status, 200);
  assert.deepEqual(await json<{ disabled: boolean }>(res), { disabled: true });
});
