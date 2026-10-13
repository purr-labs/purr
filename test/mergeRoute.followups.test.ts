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

import { reportGhFailure } from "../src/connectivity.ts";
import type { MergeBoxPayload, MergeResultPayload } from "@purr/api-types";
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

/* --------------------------------------------------- deleteBranch (§1.7) */

void test("deleteBranch: true deletes the head ref, only AFTER the merge succeeded", async (t) => {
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
  gh.respondWhen("deleteRef", JSON.stringify({ data: { deleteRef: { clientMutationId: null } } }));
  gh.respond("{}", "{}", "{}", mergedStatus(headOid));
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { deleteBranch: true }));
  assert.equal(res.status, 200);
  assert.equal((await json<{ branchDeleted: boolean }>(res)).branchDeleted, true);
  // The ref id came from purr's OWN box read, never from the client (§3.6).
  assert.equal(mutationInput(gh, "deleteRef")?.refId, "REF_feature");
  // Ordering: the merge is recorded before the deletion, never the other way.
  const bodies = gh.recorded().map((call) => call.stdin ?? "");
  const mergeAt = bodies.findIndex((body) => body.includes("mergePullRequest"));
  const deleteAt = bodies.findIndex((body) => body.includes("deleteRef"));
  assert.ok(mergeAt >= 0 && deleteAt > mergeAt, `merge at ${mergeAt}, delete at ${deleteAt}`);
});

void test("a failed deleteRef still answers 200 — the merge already happened", async (t) => {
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
  gh.respondWhen("deleteRef", "!error:GraphQL: Branch is protected and cannot be deleted");
  gh.respond("{}", "{}", "{}", mergedStatus(headOid));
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
  assert.equal(mutationInput(gh, "deleteRef"), null, "no deleteRef for a fork head");
});

/* ------------------------------------- POST merge/delete-branch (the retry) */

void test("POST .../merge/delete-branch deletes the head of a merged PR", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, { pr: { state: "MERGED" } }));
  gh.respondWhen("deleteRef", JSON.stringify({ data: { deleteRef: { clientMutationId: null } } }));
  gh.respond("{}", "{}", mergedStatus(headOid));
  const res = await postJson(`${pr}/merge/delete-branch`, {});
  assert.equal(res.status, 200);
  assert.equal((await json<{ branchDeleted: boolean }>(res)).branchDeleted, true);
  assert.equal(mutationInput(gh, "deleteRef")?.refId, "REF_feature");
});

void test("POST .../merge/delete-branch refuses an unmerged PR without deleting", async (t) => {
  // The button only exists post-merge; a stale client reaching it must not be
  // able to delete a live PR's branch out from under its author.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const res = await postJson(`${pr}/merge/delete-branch`, {});
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "not_mergeable");
  noMergeMutation(gh);
});

void test("POST .../merge/delete-branch is a satisfied 200 when the branch is already gone", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { state: "MERGED", headRef: null } }),
  );
  const res = await postJson(`${pr}/merge/delete-branch`, {});
  assert.equal(res.status, 200);
  assert.equal((await json<{ branchDeleted: boolean }>(res)).branchDeleted, true);
  noMergeMutation(gh);
});

void test("POST .../merge/delete-branch 503s offline and 403s with the kill switch", async (t) => {
  const { pr, gh } = await openFixture(t);
  process.env.PURR_NO_MERGE = "1";
  assert.equal((await postJson(`${pr}/merge/delete-branch`, {})).status, 403);
  delete process.env.PURR_NO_MERGE;
  reportGhFailure(new Error("dial tcp: lookup api.github.com: no such host"));
  assert.equal((await postJson(`${pr}/merge/delete-branch`, {})).status, 503);
  noMergeMutation(gh);
});

/* --------------------------------------- GitHub's other refusals, mapped */

for (const [stderr, code] of [
  ["GraphQL: Pull Request is not mergeable", "not_mergeable"],
  ["GraphQL: Base branch was modified. Review and try the merge again.", "base_moved"],
  ["GraphQL: Squash merges are not allowed on this repository", "method_not_allowed"],
  ["GraphQL: The branch must not contain merge commits", "rebase_conflict"],
  ["GraphQL: Resource not accessible by integration", "forbidden"],
  ["GraphQL: Something new GitHub says", "unknown"],
] as const) {
  void test(`a mutation failing with "${stderr.slice(9, 44)}…" answers 409 ${code}`, async (t) => {
    const { pr, headOid, gh } = await openFixture(t);
    gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
    gh.respondWhen("mergePullRequest", `!error:${stderr}`);
    const res = await postJson(`${pr}/merge`, mergeBody(headOid));
    assert.equal(res.status, 409);
    const body = await json<{ code: string; error: string }>(res);
    assert.equal(body.code, code);
    // GitHub's own words survive to the user, whatever the code.
    assert.ok(stderr.includes(body.error), `${body.error} not found in ${stderr}`);
  });
}

void test("a mutation that fails on the network is the offline 503, not a merge verdict", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen("mergePullRequest", "!error:dial tcp: lookup api.github.com: no such host");
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 503);
  assert.equal((await json<{ offline: boolean }>(res)).offline, true);
});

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
    noMergeMutation(gh);
  });
}

/* ------------------------- finding 4: deleteBranch:true on a REFUSED merge */

// Every refusal test above sends `deleteBranch: false`, which made
// `noMergeMutation`'s own deleteRef assertion vacuous — it could not have caught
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
  assert.equal((await json<{ code: string }>(res)).code, "not_mergeable");
  noMergeMutation(gh);
});

void test("a GitHub-refused merge with deleteBranch:true deletes nothing", async (t) => {
  // The mutation DID go out and was rejected. The branch must survive: deleting the
  // head of a PR that did not merge destroys the only copy of the work.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen("mergePullRequest", "!error:GraphQL: Pull Request is not mergeable");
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
  noMergeMutation(gh);
});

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
    noMergeMutation(gh);
  });
}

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
  const [first, second] = await Promise.all([
    postJson(`${pr}/merge`, mergeBody(headOid)),
    postJson(`${pr}/merge`, mergeBody(headOid)),
  ]);
  const codes = [first.status, second.status].toSorted((a, b) => a - b);
  assert.deepEqual(codes, [200, 409], `got ${codes.join(",")}`);
  const refused = first.status === 409 ? first : second;
  assert.equal((await json<{ code: string }>(refused)).code, "in_flight");
  // Exactly ONE merge mutation reached gh, whichever request won.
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
