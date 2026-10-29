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
// See §4.5 of `docs/superpowers/specs/2026-09-02-merge-design.md`.
//
// This file: steps 1–5 of POST. The shared fixture is in
// test/helpers/mergeRouteFixture.ts.

import { test } from "node:test";
import assert from "node:assert/strict";

import { reportGitHubFailure } from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import type { MergeReadPayload } from "@purr/api-types";
import { httpError } from "./helpers/asyncMergeHttp.ts";
import {
  boxJson,
  json,
  openFixture,
  noSubmission,
  mergeBody,
  postJson,
  MERGE_PUT,
  respondStatusRefetches,
  asyncSubmitBody,
} from "./helpers/mergeRouteFixture.ts";

/* ------------------------------------------- step 1: 400, before connectivity */

// Each malformed field, asserted with the tracker OFFLINE — so a 503 would also
// be a valid-looking answer, and the 400 proves validation ran FIRST rather than
// that offline-guarding is broken. Zero gh calls in every case.
const MALFORMED: [label: string, over: Record<string, unknown>, expected: RegExp][] = [
  ["an unknown method", { method: "FASTFORWARD" }, /MERGE, SQUASH or REBASE/],
  ["a missing method", { method: undefined }, /method is required/],
  ["an unknown action", { action: "explode" }, /action must be/],
  ["a missing pin", { pin: undefined }, /must be a string/],
  ["an empty pin", { pin: "" }, /pin must be/],
  ["a missing clientToken", { clientToken: undefined }, /must be a string/],
  // Explicit consent (async-merge spec §3.4): bypass exactly for bypass_merge.
  ["bypass_merge without bypass: true", { action: "bypass_merge" }, /bypass: true/],
  ["bypass: true on a plain merge", { bypass: true }, /bypass: true/],
  ["a missing expectedHeadOid", { expectedHeadOid: undefined }, /must be a string/],
  ["a short expectedHeadOid", { expectedHeadOid: "abc123" }, /40-character hex/],
  ["a non-hex expectedHeadOid", { expectedHeadOid: "z".repeat(40) }, /40-character hex/],
  ["an uppercase expectedHeadOid", { expectedHeadOid: "A".repeat(40) }, /40-character hex/],
  ["a multi-line commitHeadline", { commitHeadline: "one\ntwo" }, /single line/],
  ["a non-boolean deleteBranch", { deleteBranch: "yes" }, /must be a boolean/],
  ["a missing deleteBranch", { deleteBranch: undefined }, /must be a boolean/],
];

for (const [label, over, expected] of MALFORMED) {
  void test(`POST .../merge 400s ${label} BEFORE checking connectivity`, async (t) => {
    const { pr, headOid, gh } = await openFixture(t);
    reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
    const before = gh.requests().length;
    const res = await postJson(`${pr}/merge`, mergeBody(headOid, over));
    assert.equal(res.status, 400);
    assert.match((await json<{ error: string }>(res)).error, expected);
    assert.equal(gh.requests().length, before, "no gh call happened");
    noSubmission(gh);
  });
}

void test("POST .../merge 400s a non-object body", async (t) => {
  const { pr, gh } = await openFixture(t);
  const res = await postJson(`${pr}/merge`, "just a string");
  assert.equal(res.status, 400);
  noSubmission(gh);
});

/* ----------------------------------------------- steps 2 and 3: 403, then 503 */

void test("POST .../merge 403s with PURR_NO_MERGE=1, before connectivity, without gh", async (t) => {
  // The kill switch answers the same whether or not GitHub is reachable — a
  // machine that doesn't merge doesn't merge.
  const { pr, headOid, gh } = await openFixture(t);
  process.env.PURR_NO_MERGE = "1";
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  const before = gh.requests().length;
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 403);
  const body = await json<{ error: string; code: string }>(res);
  assert.equal(body.code, "merge_disabled");
  assert.match(body.error, /disabled on this machine/);
  assert.equal(gh.requests().length, before, "no gh call happened");
  noSubmission(gh);
});

void test("POST .../merge 503s offline for a well-formed body, without gh", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  const before = gh.requests().length;
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 503);
  assert.equal((await json<{ offline: boolean }>(res)).offline, true);
  assert.equal(gh.requests().length, before, "no gh call happened");
  noSubmission(gh);
});

void test("a merge is never outboxed while offline", async (t) => {
  // The outbox is for comments. An irreversible, publicly visible action replayed
  // at reconnect — against a head the user has not seen since — is exactly what
  // §1.6 rejected auto-merge for. The 503 must be terminal.
  const { pr, headOid } = await openFixture(t);
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  assert.equal((await postJson(`${pr}/merge`, mergeBody(headOid))).status, 503);
  const outbox = await json<{ outboxCount: number }>(
    await fetch(`${pr.slice(0, pr.indexOf("/api/"))}/api/connectivity`),
  );
  assert.equal(outbox.outboxCount, 0, "the merge must not be queued for replay");
});

/* ------------------------------- step 4: the gate, against purr's own fresh read */

// §3.7's whole point: GitHub's API bypasses branch protection SILENTLY for
// admins, so refusing in the button alone is not refusing. Each row here answers
// the box read and then asserts the mutation never went out.
// Structural refusals (closed, merged, draft, conflicts) are `not_mergeable`;
// a gate the server simply does not offer a plain merge for is
// `action_not_offered` (async-merge spec §3.2).
const REFUSING_GATES: [label: string, over: Parameters<typeof boxJson>[1], code: string][] = [
  ["BLOCKED", { pr: { mergeStateStatus: "BLOCKED" } }, "action_not_offered"],
  ["BEHIND", { pr: { mergeStateStatus: "BEHIND" } }, "action_not_offered"],
  ["DIRTY", { pr: { mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" } }, "not_mergeable"],
  ["UNKNOWN", { pr: { mergeStateStatus: "UNKNOWN", mergeable: "UNKNOWN" } }, "action_not_offered"],
  ["a draft", { pr: { isDraft: true } }, "not_mergeable"],
  ["an already-closed PR", { pr: { state: "CLOSED" } }, "not_mergeable"],
  ["an already-merged PR", { pr: { state: "MERGED" } }, "not_mergeable"],
];

for (const [label, over, code] of REFUSING_GATES) {
  void test(`POST .../merge 409s ${code} for ${label}, nothing submitted`, async (t) => {
    const { pr, headOid, gh } = await openFixture(t);
    gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, over));
    const res = await postJson(`${pr}/merge`, mergeBody(headOid));
    assert.equal(res.status, 409);
    const body = await json<{ code: string; gate: { isDraft: boolean; state: string } }>(res);
    assert.equal(body.code, code);
    // The gate reports what it SAW, so the client can render the new strip
    // without a second round-trip.
    assert.ok(body.gate, "the refusal carries the gate's own observation");
    noSubmission(gh);
  });
}

void test("POST .../merge refuses a plain merge of a BLOCKED PR even for an admin: bypass is its own action", async (t) => {
  // GitHub's API would have bypassed silently. purr offers bypass only as the
  // explicit `bypass_merge` action (async-merge spec §3.4).
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED", viewerCanMergeAsAdmin: true } }),
  );
  const box = (await json<MergeReadPayload>(await fetch(`${pr}/merge`))).box;
  // Overlapping offers combine (§3.2): the fixture also allows auto-merge.
  assert.deepEqual(box?.startActions.map((offer) => offer.action).toSorted(), [
    "bypass_merge",
    "enable_auto_merge",
  ]);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED", viewerCanMergeAsAdmin: true } }),
  );
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "action_not_offered");
  noSubmission(gh);
});

void test("POST .../merge 409s method_not_allowed when the repo no longer allows the method", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { repository: { squashMergeAllowed: false } }),
  );
  const res = await postJson(`${pr}/merge`, mergeBody(headOid, { method: "SQUASH" }));
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "method_not_allowed");
  noSubmission(gh);
});

void test("POST .../merge refuses a plain merge when the target merges through a queue", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { repository: { mergeQueue: { id: "MQ_1" } } }),
  );
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "action_not_offered");
  noSubmission(gh);
});

/* ------------------------------------------------- step 5: the head pin, twice */

void test("POST .../merge 409s head_moved when the fresh read disagrees with the pin", async (t) => {
  // purr's own pre-check, against a read FRESHER than the poller's — one wasted
  // GitHub call avoided, and a message purr controls.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson("b".repeat(40)));
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "head_moved");
  assert.match(body.error, /new commits/i);
  noSubmission(gh);
});

void test("GitHub's own atomic head rejection maps to the same head_moved code", async (t) => {
  // The guarantee the pre-check cannot give: GitHub enforces `expectedHeadOid` at
  // merge time. The mutation DID go out here — and had to — so this is the one
  // refusal test that does not assert `noSubmission`.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen(
    MERGE_PUT,
    httpError("400 Bad Request", {
      status: "failed",
      details: { message: "Pull request head branch was modified." },
    }),
  );
  respondStatusRefetches(gh, headOid);
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "head_moved");
  assert.match(body.error, /head branch was modified/i);
  // And it carried the pin, so GitHub could reject it in the first place.
  assert.equal(asyncSubmitBody(gh)?.sha, headOid);
});
