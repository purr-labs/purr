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
// This file: the read half, the poll's merge fields, and steps 1–5 of POST. The
// shared fixture is in test/helpers/mergeRouteFixture.ts.

import { test } from "node:test";
import assert from "node:assert/strict";

import { reportGhFailure } from "../src/connectivity.ts";

import {
  boxJson,
  json,
  openFixture,
  noMergeMutation,
  mergeBody,
  postJson,
  mutationInput,
} from "./helpers/mergeRouteFixture.ts";

/* ------------------------------------------- step 1: 400, before connectivity */

// Each malformed field, asserted with the tracker OFFLINE — so a 503 would also
// be a valid-looking answer, and the 400 proves validation ran FIRST rather than
// that offline-guarding is broken. Zero gh calls in every case.
const MALFORMED: [label: string, over: Record<string, unknown>, expected: RegExp][] = [
  ["an unknown method", { method: "FASTFORWARD" }, /MERGE, SQUASH or REBASE/],
  ["a missing method", { method: undefined }, /MERGE, SQUASH or REBASE/],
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
    reportGhFailure(new Error("dial tcp: lookup api.github.com: no such host"));
    const before = gh.calls().length;
    const res = await postJson(`${pr}/merge`, mergeBody(headOid, over));
    assert.equal(res.status, 400);
    assert.match((await json<{ error: string }>(res)).error, expected);
    assert.equal(gh.calls().length, before, "no gh call happened");
    noMergeMutation(gh);
  });
}

void test("POST .../merge 400s a non-object body", async (t) => {
  const { pr, gh } = await openFixture(t);
  const res = await postJson(`${pr}/merge`, "just a string");
  assert.equal(res.status, 400);
  noMergeMutation(gh);
});

/* ----------------------------------------------- steps 2 and 3: 403, then 503 */

void test("POST .../merge 403s with PURR_NO_MERGE=1, before connectivity, without gh", async (t) => {
  // The kill switch answers the same whether or not GitHub is reachable — a
  // machine that doesn't merge doesn't merge.
  const { pr, headOid, gh } = await openFixture(t);
  process.env.PURR_NO_MERGE = "1";
  reportGhFailure(new Error("dial tcp: lookup api.github.com: no such host"));
  const before = gh.calls().length;
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 403);
  const body = await json<{ error: string; code: string }>(res);
  assert.equal(body.code, "merge_disabled");
  assert.match(body.error, /disabled on this machine/);
  assert.equal(gh.calls().length, before, "no gh call happened");
  noMergeMutation(gh);
});

void test("POST .../merge 503s offline for a well-formed body, without gh", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  reportGhFailure(new Error("dial tcp: lookup api.github.com: no such host"));
  const before = gh.calls().length;
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 503);
  assert.equal((await json<{ offline: boolean }>(res)).offline, true);
  assert.equal(gh.calls().length, before, "no gh call happened");
  noMergeMutation(gh);
});

void test("a merge is never outboxed while offline", async (t) => {
  // The outbox is for comments. An irreversible, publicly visible action replayed
  // at reconnect — against a head the user has not seen since — is exactly what
  // §1.6 rejected auto-merge for. The 503 must be terminal.
  const { pr, headOid } = await openFixture(t);
  reportGhFailure(new Error("dial tcp: lookup api.github.com: no such host"));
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
const REFUSING_GATES: [label: string, over: Parameters<typeof boxJson>[1]][] = [
  ["BLOCKED", { pr: { mergeStateStatus: "BLOCKED" } }],
  ["BEHIND", { pr: { mergeStateStatus: "BEHIND" } }],
  ["DIRTY", { pr: { mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" } }],
  ["UNKNOWN", { pr: { mergeStateStatus: "UNKNOWN", mergeable: "UNKNOWN" } }],
  ["a draft", { pr: { isDraft: true } }],
  ["an already-closed PR", { pr: { state: "CLOSED" } }],
  ["an already-merged PR", { pr: { state: "MERGED" } }],
];

for (const [label, over] of REFUSING_GATES) {
  void test(`POST .../merge 409s not_mergeable for ${label}, mutation never sent`, async (t) => {
    const { pr, headOid, gh } = await openFixture(t);
    gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, over));
    const res = await postJson(`${pr}/merge`, mergeBody(headOid));
    assert.equal(res.status, 409);
    const body = await json<{ code: string; gate: { isDraft: boolean; state: string } }>(res);
    assert.equal(body.code, "not_mergeable");
    // The gate reports what it SAW, so the client can render the new strip
    // without a second round-trip.
    assert.ok(body.gate, "the refusal carries the gate's own observation");
    noMergeMutation(gh);
  });
}

void test("POST .../merge 409s not_mergeable even for a viewerCanMergeAsAdmin viewer", async (t) => {
  // The admin bypass GitHub's API would have granted silently. No bypass in v1.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED", viewerCanMergeAsAdmin: true } }),
  );
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "not_mergeable");
  noMergeMutation(gh);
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
  noMergeMutation(gh);
});

void test("POST .../merge 409s merge_queue when the base merges through a queue", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { repository: { mergeQueue: { id: "MQ_1" } } }),
  );
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  assert.equal((await json<{ code: string }>(res)).code, "merge_queue");
  noMergeMutation(gh);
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
  noMergeMutation(gh);
});

void test("GitHub's own atomic head rejection maps to the same head_moved code", async (t) => {
  // The guarantee the pre-check cannot give: GitHub enforces `expectedHeadOid` at
  // merge time. The mutation DID go out here — and had to — so this is the one
  // refusal test that does not assert `noMergeMutation`.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondWhen(
    "mergePullRequest",
    "!error:GraphQL: Head branch was modified. Review and try the merge again.",
  );
  const res = await postJson(`${pr}/merge`, mergeBody(headOid));
  assert.equal(res.status, 409);
  const body = await json<{ code: string; error: string }>(res);
  assert.equal(body.code, "head_moved");
  assert.match(body.error, /Head branch was modified/);
  // And it carried the pin, so GitHub could reject it in the first place.
  assert.equal(mutationInput(gh, "mergePullRequest")?.expectedHeadOid, headOid);
});
