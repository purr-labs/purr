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

import { pollObservationFrom } from "../src/server.ts";
import { PR_STATUS_FIELDS } from "../src/github.ts";
import { reportGhFailure } from "../src/connectivity.ts";
import type { MergeBoxPayload, PrChecksPayload } from "@purr/api-types";
import { boxJson, json, openFixture, noMergeMutation } from "./helpers/mergeRouteFixture.ts";

/* -------------------------------------------------------------- the read half */

void test("GET .../merge derives the box from one GraphQL read", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const res = await fetch(`${pr}/merge`);
  assert.equal(res.status, 200);
  const box = await json<MergeBoxPayload>(res);
  assert.equal(box.gate, "clean");
  assert.equal(box.canMerge, true);
  assert.equal(box.headRefOid, headOid, "the box pins the head it was computed for");
  assert.deepEqual(box.methods, ["MERGE", "SQUASH", "REBASE"]);
  assert.equal(box.defaultMethod, "SQUASH");
  assert.equal(box.defaults.SQUASH.headline, "pr change (#1)");
  assert.equal(box.writeAccess, true);
  assert.equal(box.branchDeletion.offered, true);
  assert.equal(box.mergeDisabled, false);
  // Exactly one gh call, and it was a read.
  assert.equal(gh.calls().length, 1);
  noMergeMutation(gh);
  assert.equal(box.stack, null, "a non-stacked PR carries no stack");
});

void test("GET .../merge round-trips a stacked PR's gate through the route", async (t) => {
  // Position 3 of a 3-layer stack; layer 1 MERGED (out of the way), layer 2
  // BLOCKED — this PR's own status is CLEAN, so without the stack gate it
  // would read `clean`/`canMerge: true` (§5.4).
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      pr: {
        stackEntry: { position: 3 },
        stack: {
          number: 9,
          size: 3,
          baseRefName: "main",
          entries: {
            nodes: [
              {
                position: 1,
                pullRequest: {
                  number: 101,
                  state: "MERGED",
                  isDraft: false,
                  mergeStateStatus: null,
                },
              },
              {
                position: 2,
                pullRequest: {
                  number: 102,
                  state: "OPEN",
                  isDraft: false,
                  mergeStateStatus: "BLOCKED",
                },
              },
              {
                position: 3,
                pullRequest: {
                  number: 1,
                  state: "OPEN",
                  isDraft: false,
                  mergeStateStatus: "CLEAN",
                },
              },
            ],
          },
        },
      },
    }),
  );
  const res = await fetch(`${pr}/merge`);
  assert.equal(res.status, 200);
  const box = await json<MergeBoxPayload>(res);
  assert.equal(box.gate, "blocked");
  assert.equal(box.canMerge, false);
  assert.deepEqual(box.blocked, { kind: "stack_layer_blocked" });
  assert.deepEqual(box.stack, {
    number: 9,
    size: 3,
    position: 3,
    baseRefName: "main",
    merging: [102, 1],
    blockedBy: [{ number: 102, position: 2, reason: "blocked" }],
  });
  noMergeMutation(gh);
});

void test("GET .../merge asks for the base branch's merge queue by name", async (t) => {
  // `mergeQueue(branch:)` is per-branch and unreachable from the PR node, so the
  // session's own `baseRefName` has to ride in as a query variable.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  assert.equal((await fetch(`${pr}/merge`)).status, 200);
  const [read] = gh.recorded();
  assert.ok(read!.args.includes("base=main"), `base variable missing from ${read!.args.join(" ")}`);
  assert.ok(read!.args.includes("number=1"));
});

void test("GET .../merge reports a READ viewer as having no write access", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { repository: { viewerPermission: "READ" } }),
  );
  const box = await json<MergeBoxPayload>(await fetch(`${pr}/merge`));
  assert.equal(box.writeAccess, false);
  // The gate is still reported — the box shows the strip, just no button (§2).
  assert.equal(box.gate, "clean");
});

void test("GET .../merge 503s offline without touching gh", async (t) => {
  const { pr, gh } = await openFixture(t);
  const before = gh.calls().length;
  reportGhFailure(new Error("dial tcp: lookup api.github.com: no such host"));
  const res = await fetch(`${pr}/merge`);
  assert.equal(res.status, 503);
  assert.equal(gh.calls().length, before, "no gh call happened");
});

void test("GET .../merge reports the kill switch in the payload", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  process.env.PURR_NO_MERGE = "1";
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const box = await json<MergeBoxPayload>(await fetch(`${pr}/merge`));
  assert.equal(box.mergeDisabled, true, "the box renders read-only from this one flag");
});

void test("GET .../merge surfaces every refusing gate the route will enforce", async (t) => {
  // The read half of §4.5 case 4: each of these is a state the POST refuses with
  // 409, and the box has to be able to SAY so before the user clicks.
  for (const [over, gate] of [
    [{ pr: { mergeStateStatus: "BLOCKED" } }, "blocked"],
    [{ pr: { mergeStateStatus: "BEHIND" } }, "behind"],
    [{ pr: { mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" } }, "dirty"],
    [{ pr: { mergeStateStatus: "UNKNOWN", mergeable: "UNKNOWN" } }, "unknown"],
    [{ pr: { isDraft: true } }, "draft"],
    [{ pr: { state: "CLOSED" } }, "closed"],
  ] as const) {
    const { pr, headOid, gh } = await openFixture(t);
    gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid, over));
    const box = await json<MergeBoxPayload>(await fetch(`${pr}/merge`));
    assert.equal(box.gate, gate);
    assert.equal(box.canMerge, false);
    noMergeMutation(gh);
  }
});

/* ------------------------------------------- the poll's own merge fields */

void test("PR_STATUS_FIELDS asks the poll for mergeStateStatus and mergeable", () => {
  // A string assertion on the exported constant, not a grep of source text — so
  // the guard survives a reformat and fails on a real removal (§4.5 case 12).
  const fields = PR_STATUS_FIELDS.split(",");
  assert.ok(fields.includes("mergeStateStatus"), PR_STATUS_FIELDS);
  assert.ok(fields.includes("mergeable"), PR_STATUS_FIELDS);
});

void test("pollObservationFrom carries mergeability, and omits it when gh answered null", () => {
  // `PrChecksPayload`'s contract is "absent means the poller has nothing to say,
  // fall back to the session" — so a null from gh must not become a `null` field
  // the client would have to special-case a second time.
  const base = {
    headRefOid: "a".repeat(40),
    updatedAt: "2026-09-01T00:00:00Z",
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    state: "OPEN" as const,
    isDraft: false,
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
  };
  const present = pollObservationFrom({
    ...base,
    mergeStateStatus: "UNSTABLE",
    mergeable: "MERGEABLE",
  });
  assert.equal(present.mergeStateStatus, "UNSTABLE");
  assert.equal(present.mergeable, "MERGEABLE");
  const absent = pollObservationFrom({ ...base, mergeStateStatus: null, mergeable: null });
  assert.ok(!("mergeStateStatus" in absent), "a null must be absent, not null");
  assert.ok(!("mergeable" in absent));
});

void test("the poll's mergeability reaches a mutation's checks response", async (t) => {
  // The box's split button stays honest between its own reads off this (§4.1),
  // and this is the exact path a merge's own response takes: mutation →
  // `acknowledgeOwnUpdate`'s status refetch → `poller.checks`. Driven here
  // through the reviewer route, which shares that plumbing, so layer A proves
  // the wiring without a merge mutation existing yet.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("user(login:", JSON.stringify({ data: { user: { id: "U_alice" } } }));
  gh.respondWhen(
    "requestReviews",
    JSON.stringify({ data: { requestReviews: { pullRequest: { id: "PR_smoke1" } } } }),
  );
  // `acknowledgeOwnUpdate`'s refetch is `gh pr view --json …`, NOT GraphQL, so no
  // `respondWhen` rule can match it (rules match query text) — it has to come
  // off the FIFO queue, whose index counts every call including the two the
  // rules above answer. Hence two ignored slots, then the status payload.
  gh.respond(
    "{}",
    "{}",
    JSON.stringify({
      headRefOid: headOid,
      updatedAt: "2026-09-01T00:05:00Z",
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      state: "OPEN",
      isDraft: false,
      assignees: [],
      mergeStateStatus: "UNSTABLE",
      mergeable: "MERGEABLE",
    }),
  );
  const mutated = await fetch(`${pr}/review/reviewers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ login: "alice" }),
  });
  assert.equal(mutated.status, 200);
  const checks = await json<PrChecksPayload>(mutated);
  assert.equal(checks.mergeStateStatus, "UNSTABLE");
  assert.equal(checks.mergeable, "MERGEABLE");
  noMergeMutation(gh);
});
