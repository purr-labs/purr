import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
// The merge routes (GET/POST .../merge, POST .../merge/delete-branch) — a real
// server against a recording fake `gh`, same scratch-origin shape as
// reviewersAssigneesRoute.test.ts.
//
// THE RULE THIS FILE ENFORCES: no test in it may ever merge a real PR. Every
// fixture installs `fakeGitHub(t, { defaultDeny: true })`, which exits 1 on
// ANY GraphQL body containing `mutation` unless a `respondWhen` rule was
// registered for it, and on any unanswered call at all. So a test that forgets a
// rule fails loudly rather than silently receiving `{}`, and a mutation can only
// ever reach the fake. Tests that must NOT merge assert the negative out loud
// (`noMergeMutation`) rather than inferring it from a 4xx.
//
// This file: the read half and the poll's merge fields. The shared
// fixture is in test/helpers/mergeRouteFixture.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { pollerOf } from "../src/server.ts";
import { pollObservationFrom } from "../src/providers/github/status.ts";
import { PR_STATUS_FIELDS } from "../src/github.ts";
import { reportGitHubFailure } from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import type { MergeReadPayload, PrChecksPayload } from "@purr/api-types";
import {
  boxJson,
  json,
  openFixture,
  noSubmission,
  mergedStatus,
} from "./helpers/mergeRouteFixture.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";

const closedStatus = (headOid: string): string =>
  JSON.stringify({
    headRefOid: headOid,
    updatedAt: "2026-09-01T00:10:00Z",
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    state: "CLOSED",
    isDraft: false,
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: "2026-09-01T00:10:00Z",
    mergeStateStatus: null,
    mergeable: null,
  });

/* -------------------------------------------------------------- the read half */

void test("GET .../merge derives the box from one GraphQL read", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const res = await fetch(`${pr}/merge`);
  assert.equal(res.status, 200);
  const box = (await json<MergeReadPayload>(res)).box!;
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
  assert.equal(gh.requests().length, 1);
  noSubmission(gh);
  assert.equal(box.stack, null, "a non-stacked PR carries no stack");
});

void test("mergeService routes all merge-gate reads through a single readGate seam", () => {
  const source = readFileSync(new URL("../src/mergeService.ts", import.meta.url).pathname, "utf-8");
  const matches = [...source.matchAll(/\.mergeGate\(/g)];
  assert.equal(
    matches.length,
    1,
    `mergeGate must only be called once in mergeService.ts (inside readGate), found ${matches.length}`,
  );
  assert.doesNotMatch(source, /\.mergeBoxFor\(/);
  assert.match(
    source,
    /const readGate = async \(\s*ref: PrRef,\s*change: ChangeOperations,\s*base: string,[^]*?change\.mergeGate\(base\)/,
  );
});

// Comment: the client shows the old "Squash and merge" for one box refetch after its own merge;
// Confirm is disabled by `refetching` and the server refuses — cosmetic.
void test("GET .../merge applies server-side lifecycle override when poller status refetch answers MERGED", async (t) => {
  const { pr, headOid, gh, server } = await openFixture(t);
  const poller = pollerOf(server);
  assert.ok(poller);
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(mergedStatus(headOid)));
  await poller.pollNow({ owner: "octo", repo: "smoke", number: 1 });

  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const res = await fetch(`${pr}/merge`);
  assert.equal(res.status, 200);
  const box = (await json<MergeReadPayload>(res)).box!;
  assert.equal(box.prState, "MERGED");
  assert.equal(box.gate, "merged");
  assert.equal(box.canMerge, false);
  assert.deepEqual(box.startActions, []);
});

void test("GET .../merge clears cancelActions when a queued PR is reported MERGED by the poller", async (t) => {
  const { pr, headOid, gh, server } = await openFixture(t);
  const poller = pollerOf(server);
  assert.ok(poller);
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(mergedStatus(headOid)));
  await poller.pollNow({ owner: "octo", repo: "smoke", number: 1 });

  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, {
      repository: { mergeQueue: { id: "MQ_1" } },
      pr: { mergeQueueEntry: { id: "MQE_1", position: 1, state: "QUEUED" } },
    }),
  );
  const res = await fetch(`${pr}/merge`);
  assert.equal(res.status, 200);
  const box = (await json<MergeReadPayload>(res)).box!;
  assert.equal(box.prState, "MERGED");
  assert.deepEqual(box.startActions, []);
  assert.deepEqual(
    box.cancelActions,
    [],
    "a queued PR reported MERGED by the poller has no cancel actions",
  );
});

void test("GET .../merge applies server-side lifecycle override when poller status refetch answers CLOSED", async (t) => {
  const { pr, headOid, gh, server } = await openFixture(t);
  const poller = pollerOf(server);
  assert.ok(poller);
  gh.respondWhen("PurrPullRequestStatus", rawPrResponse(closedStatus(headOid)));
  await poller.pollNow({ owner: "octo", repo: "smoke", number: 1 });

  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const res = await fetch(`${pr}/merge`);
  assert.equal(res.status, 200);
  const box = (await json<MergeReadPayload>(res)).box!;
  assert.equal(box.prState, "CLOSED");
  assert.equal(box.gate, "closed");
  assert.equal(box.canMerge, false);
  assert.deepEqual(box.startActions, []);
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
                  id: "PR_101",
                  headRefOid: "101".padEnd(40, "0"),
                  number: 101,
                  state: "MERGED",
                  isDraft: false,
                  mergeStateStatus: null,
                },
              },
              {
                position: 2,
                pullRequest: {
                  id: "PR_102",
                  headRefOid: "102".padEnd(40, "0"),
                  number: 102,
                  state: "OPEN",
                  isDraft: false,
                  mergeStateStatus: "BLOCKED",
                },
              },
              {
                position: 3,
                pullRequest: {
                  id: "PR_smoke1",
                  headRefOid: headOid,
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
  const box = (await json<MergeReadPayload>(res)).box!;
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
    complete: true,
    mergeSet: [
      { number: 102, nodeId: "PR_102", headOid: "102".padEnd(40, "0") },
      { number: 1, nodeId: "PR_smoke1", headOid },
    ],
  });
  noSubmission(gh);
});

void test("GET .../merge asks for the base branch's merge queue by name", async (t) => {
  // `mergeQueue(branch:)` is per-branch and unreachable from the PR node, so the
  // session's own `baseRefName` has to ride in as a query variable.
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  assert.equal((await fetch(`${pr}/merge`)).status, 200);
  const [read] = gh.requests();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const vars = (read?.body as { variables?: Record<string, unknown> })?.variables ?? {};
  assert.equal(vars.base, "main", "base variable missing");
  assert.equal(vars.number, 1);
});

void test("GET .../merge reports a READ viewer as having no write access", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  gh.respondWhen(
    "viewerMergeHeadlineText",
    boxJson(headOid, { repository: { viewerPermission: "READ" } }),
  );
  const box = (await json<MergeReadPayload>(await fetch(`${pr}/merge`))).box!;
  assert.equal(box.writeAccess, false);
  // The gate is still reported — the box shows the strip, just no button (§2).
  assert.equal(box.gate, "clean");
});

void test("GET .../merge offline answers the persisted operations without touching gh", async (t) => {
  // Offline, a merge read still shows what purr recorded (async-merge spec §3.6);
  // it just has no fresh box to offer.
  const { pr, gh } = await openFixture(t);
  const before = gh.requests().length;
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  const res = await fetch(`${pr}/merge`);
  assert.equal(res.status, 200);
  const read = await json<MergeReadPayload>(res);
  assert.equal(read.box, null);
  assert.equal(read.boxError?.code, "offline");
  assert.equal(gh.requests().length, before, "no gh call happened");
});

void test("GET .../merge reports the kill switch in the payload", async (t) => {
  const { pr, headOid, gh } = await openFixture(t);
  process.env.PURR_NO_MERGE = "1";
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const box = (await json<MergeReadPayload>(await fetch(`${pr}/merge`))).box!;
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
    const box = (await json<MergeReadPayload>(await fetch(`${pr}/merge`))).box!;
    assert.equal(box.gate, gate);
    assert.equal(box.canMerge, false);
    noSubmission(gh);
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
  const present = pollObservationFrom(
    {
      ...base,
      mergeStateStatus: "UNSTABLE",
      mergeable: "MERGEABLE",
    },
    PROVIDER_COLUMNS.github,
  );
  assert.equal(present.mergeStateStatus, "UNSTABLE");
  assert.equal(present.mergeable, "MERGEABLE");
  const absent = pollObservationFrom(
    { ...base, mergeStateStatus: null, mergeable: null },
    PROVIDER_COLUMNS.github,
  );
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
  gh.respondWhen(
    "PurrPullRequestStatus",
    rawPrResponse({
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
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ login: "alice" }),
  });
  assert.equal(mutated.status, 200);
  const checks = await json<PrChecksPayload>(mutated);
  assert.equal(checks.mergeStateStatus, "UNSTABLE");
  assert.equal(checks.mergeable, "MERGEABLE");
  noSubmission(gh);
});
