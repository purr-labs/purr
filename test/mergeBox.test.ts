// `deriveMergeBox` and its helpers (src/mergeBox.ts) — the pure half of the
// merge box, tested with fixture payloads and NO fake `gh` at all (there is no
// `gh` to fake: this module never spawns one). Covers §1.3's status table row by
// row, the allowed/default method narrowing, the fork/auto-delete rules for the
// branch checkbox, the queue banner and the derived draft row.
//
// The gate assertions here are the SAME predicate `POST .../merge` re-evaluates
// server-side before mutating (§3.7), so every `canMerge: false` row below is
// also a row the route refuses with 409 — see mergeRoute.gates.test.ts, which proves
// the refusal end-to-end with a default-deny `gh`.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  allowedMethodsFor,
  blockedReasonFor,
  canEnableAutoMerge,
  canMergeGate,
  defaultMethodFor,
  deriveMergeBox,
  deriveMergeStack,
  headRefIdOf,
  mergeGateFor,
  pullRequestIdOf,
  stackRebaseCandidate,
  stackRebaseOfferFor,
  stackRebasePin,
  updateBranchOfferedFor,
} from "../src/mergeBox.ts";
import { checkKeyOf } from "../src/checks.ts";
import type { MergeBoxStackLayerWire, MergeBoxWire } from "../src/github.ts";
import type {
  CheckStatusPayload,
  MergeBoxPayload,
  MergeStackInfo,
  MergeStateStatus,
  PrChecksPayload,
} from "@purr/api-types";

const check = (over: Partial<CheckStatusPayload>): CheckStatusPayload => {
  const name = over.name ?? "build";
  const workflowName = over.workflowName ?? null;
  return {
    name,
    checkKey: over.checkKey ?? checkKeyOf(workflowName, name),
    workflowName,
    status: "COMPLETED",
    conclusion: "SUCCESS",
    url: null,
    startedAt: null,
    completedAt: null,
    ...over,
  };
};

const checksPayload = (over: {
  overall?: PrChecksPayload["checks"]["overall"];
  checks?: CheckStatusPayload[];
  changesRequestedBy?: string[];
}): PrChecksPayload => ({
  checks: { overall: over.overall ?? "none", checks: over.checks ?? [] },
  review: {
    decision: "none",
    githubDecision: null,
    reviewRequired: false,
    approvedBy: [],
    changesRequestedBy: over.changesRequestedBy ?? [],
    commentedBy: [],
    dismissed: [],
    awaiting: [],
    latest: null,
    reviewers: [],
  },
  lifecycle: { merged: null, closedAt: null },
});

const wireFor = (over: {
  repository?: Partial<NonNullable<MergeBoxWire["repository"]>>;
  pr?: Partial<NonNullable<NonNullable<MergeBoxWire["repository"]>["pullRequest"]>>;
}): MergeBoxWire => ({
  repository: {
    id: "R_1",
    viewerPermission: "WRITE",
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    rebaseMergeAllowed: true,
    viewerDefaultMergeMethod: "SQUASH",
    deleteBranchOnMerge: false,
    autoMergeAllowed: true,
    defaultBranchRef: { name: "main" },
    mergeQueue: null,
    ...over.repository,
    pullRequest: {
      id: "PR_1",
      number: 7,
      state: "OPEN",
      isDraft: false,
      headRefOid: "a".repeat(40),
      baseRefName: "main",
      mergeStateStatus: "CLEAN",
      mergeable: "MERGEABLE",
      headRef: { id: "REF_head", name: "feature" },
      headRepository: { id: "R_1" },
      baseRepository: { id: "R_1" },
      autoMergeRequest: null,
      mergeQueueEntry: null,
      viewerCanUpdateBranch: false,
      viewerCanMergeAsAdmin: false,
      reviewDecision: null,
      baseRef: null,
      mergeHeadline: "Merge pull request #7 from octo/feature",
      mergeBody: "the PR body",
      squashHeadline: "Add the thing (#7)",
      squashBody: "Co-authored-by: someone <s@s>",
      stackEntry: null,
      stack: null,
      ...over.pr,
    },
  },
});

const derive = (over: Parameters<typeof wireFor>[0], checks = checksPayload({})) =>
  deriveMergeBox(wireFor(over), checks, { mergeDisabled: false });

/* ------------------------------------------------ §1.3, row by row */

// The seven real `MergeStateStatus` values, each mapped to its gate and to
// whether purr's split button (and the server's own gate) allows a merge.
// `UNSTABLE` and `HAS_HOOKS` being ENABLED is the load-bearing half: GitHub
// allows merging over failing NON-required checks, and a failing REQUIRED check
// makes the state `BLOCKED` instead, so refusing `UNSTABLE` would be stricter
// than GitHub in a way the user would experience as purr being broken.
const STATUS_ROWS: [MergeStateStatus, string, boolean][] = [
  ["CLEAN", "clean", true],
  ["HAS_HOOKS", "has_hooks", true],
  ["UNSTABLE", "unstable", true],
  ["BLOCKED", "blocked", false],
  ["BEHIND", "behind", false],
  ["DIRTY", "dirty", false],
  ["UNKNOWN", "unknown", false],
];

for (const [status, gate, canMerge] of STATUS_ROWS) {
  void test(`deriveMergeBox maps ${status} to the ${gate} gate (canMerge: ${canMerge})`, () => {
    const box = derive({ pr: { mergeStateStatus: status } });
    assert.equal(box.gate, gate);
    assert.equal(box.canMerge, canMerge);
    assert.equal(box.mergeStateStatus, status, "GitHub's own value survives for the strip");
  });
}

void test("a draft PR gets the derived draft gate, whatever its branch state says", () => {
  // A draft's `mergeStateStatus` is typically BLOCKED, but explaining "merging
  // is blocked" to someone whose PR is simply still a draft is the wrong
  // sentence — and GitHub has no DRAFT member of the enum to lean on (§1.3).
  for (const status of ["BLOCKED", "CLEAN"] as const) {
    const box = derive({ pr: { isDraft: true, mergeStateStatus: status } });
    assert.equal(box.gate, "draft");
    assert.equal(box.canMerge, false);
  }
});

void test("a merged or closed PR's lifecycle wins over its stale branch state", () => {
  // Verified live on cli/cli#1: a long-merged PR still reports
  // `mergeStateStatus: DIRTY`, `mergeable: CONFLICTING`. Reading the branch
  // state there would show "this branch has conflicts" on a merged PR.
  const merged = derive({ pr: { state: "MERGED", mergeStateStatus: "DIRTY" } });
  assert.equal(merged.gate, "merged");
  assert.equal(merged.canMerge, false);
  const closed = derive({ pr: { state: "CLOSED", mergeStateStatus: "CLEAN" } });
  assert.equal(closed.gate, "closed");
  assert.equal(closed.canMerge, false);
});

void test("an unrecognized mergeStateStatus lands on `unknown`, never on an enabled gate", () => {
  // An eighth enum member GitHub adds later must not be able to make purr merge
  // something it has no copy for — the safe direction for the one irreversible
  // action (§3.7).
  const box = derive({
    // oxlint-disable-next-line no-unsafe-type-assertion -- deliberately out of contract: this test's whole point is a value the TYPE forbids but GitHub could still send
    pr: { mergeStateStatus: "SOMETHING_NEW" as MergeStateStatus },
  });
  assert.equal(box.gate, "unknown");
  assert.equal(box.canMerge, false);
  assert.equal(box.mergeStateStatus, null);
});

void test("an unrecognized PR state reads as CLOSED, never as OPEN", () => {
  const box = derive({ pr: { state: "SOMETHING_NEW" } });
  assert.equal(box.prState, "CLOSED");
  assert.equal(box.canMerge, false);
});

void test("canMergeGate says all three conditions out loud", () => {
  assert.equal(canMergeGate({ gate: "clean", state: "OPEN", isDraft: false }), true);
  assert.equal(canMergeGate({ gate: "clean", state: "MERGED", isDraft: false }), false);
  assert.equal(canMergeGate({ gate: "clean", state: "OPEN", isDraft: true }), false);
  assert.equal(canMergeGate({ gate: "blocked", state: "OPEN", isDraft: false }), false);
});

void test("mergeGateFor is total over the seven statuses plus null", () => {
  for (const [status, gate] of STATUS_ROWS) {
    assert.equal(mergeGateFor({ state: "OPEN", isDraft: false, mergeStateStatus: status }), gate);
  }
  assert.equal(mergeGateFor({ state: "OPEN", isDraft: false, mergeStateStatus: null }), "unknown");
});

/* --------------------------------------------- BLOCKED sub-lines (§1.3) */

void test("blocked leads with the review requirement, with the protection rule's count", () => {
  const box = derive({
    pr: {
      mergeStateStatus: "BLOCKED",
      reviewDecision: "REVIEW_REQUIRED",
      baseRef: {
        branchProtectionRule: { requiredApprovingReviewCount: 2, requiresStatusChecks: true },
      },
    },
  });
  assert.deepEqual(box.blocked, { kind: "review_required", requiredApprovals: 2 });
});

void test("a ruleset-protected branch reports review_required with no count", () => {
  // `branchProtectionRule` does not cover rulesets, so the count is genuinely
  // unknown — null, so the copy can drop the "N approving reviews" clause
  // rather than inventing a number.
  const box = derive({
    pr: { mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED", baseRef: null },
  });
  assert.deepEqual(box.blocked, { kind: "review_required", requiredApprovals: null });
});

void test("blocked by changes requested counts the reviewers who asked", () => {
  const box = derive(
    { pr: { mergeStateStatus: "BLOCKED", reviewDecision: "CHANGES_REQUESTED" } },
    checksPayload({ changesRequestedBy: ["alice", "bob"] }),
  );
  assert.deepEqual(box.blocked, { kind: "changes_requested", count: 2 });
});

void test("blocked by checks reports failing before pending, with real counts", () => {
  const failing = derive(
    { pr: { mergeStateStatus: "BLOCKED" } },
    checksPayload({
      overall: "failure",
      checks: [
        check({ conclusion: "FAILURE" }),
        check({ name: "lint", conclusion: "TIMED_OUT" }),
        check({ name: "slow", status: "IN_PROGRESS", conclusion: null }),
      ],
    }),
  );
  assert.deepEqual(failing.blocked, { kind: "checks_failing", count: 2 });
  const pending = derive(
    { pr: { mergeStateStatus: "BLOCKED" } },
    checksPayload({
      overall: "running",
      checks: [check({ name: "slow", status: "QUEUED", conclusion: null })],
    }),
  );
  assert.deepEqual(pending.blocked, { kind: "checks_pending", count: 1 });
});

void test("a blocked PR purr cannot explain falls back to `other`, not to a guess", () => {
  // Unresolved conversations, code owners, deployments, signed commits: real
  // reasons purr has no field for. `other`'s copy sends the user to GitHub.
  const box = derive({ pr: { mergeStateStatus: "BLOCKED" } });
  assert.deepEqual(box.blocked, { kind: "other" });
});

void test("only the blocked gate carries a blocked reason", () => {
  for (const [status] of STATUS_ROWS) {
    const box = derive({ pr: { mergeStateStatus: status, reviewDecision: "REVIEW_REQUIRED" } });
    assert.equal(box.blocked === null, status !== "BLOCKED", `${status} carried the wrong reason`);
  }
});

void test("blockedReasonFor's order is review decision, then checks", () => {
  // A PR can be blocked by BOTH a missing approval and a failing check; GitHub
  // leads with the review, so purr does too.
  assert.deepEqual(
    blockedReasonFor({
      reviewDecision: "REVIEW_REQUIRED",
      checks: checksPayload({ overall: "failure", checks: [check({ conclusion: "FAILURE" })] }),
      requiredApprovals: 1,
    }),
    { kind: "review_required", requiredApprovals: 1 },
  );
});

/* ---------------------------------------------- check counts */

void test("checkCounts splits failing, pending and settled-successful", () => {
  const box = derive(
    { pr: { mergeStateStatus: "UNSTABLE" } },
    checksPayload({
      overall: "failure",
      checks: [
        check({ name: "ok", conclusion: "SUCCESS" }),
        check({ name: "neutral", conclusion: "SKIPPED" }),
        check({ name: "bad", conclusion: "FAILURE" }),
        check({ name: "queued", status: "QUEUED", conclusion: null }),
      ],
    }),
  );
  // SKIPPED is not a failure (GitHub's own checks tab agrees) and it HAS
  // completed, so it counts as settled-not-failing alongside SUCCESS.
  assert.deepEqual(box.checkCounts, { success: 2, failure: 1, pending: 1 });
});

/* ---------------------------------------------- methods (§1.1) */

void test("only repo-allowed methods are offered, in GitHub's menu order", () => {
  assert.deepEqual(
    allowedMethodsFor({
      mergeCommitAllowed: true,
      squashMergeAllowed: false,
      rebaseMergeAllowed: true,
    }),
    ["MERGE", "REBASE"],
  );
  assert.deepEqual(
    allowedMethodsFor({
      mergeCommitAllowed: false,
      squashMergeAllowed: true,
      rebaseMergeAllowed: false,
    }),
    ["SQUASH"],
  );
});

void test("a disallowed method is absent from the payload entirely, never disabled", () => {
  // GitHub hides it too — so the user cannot pick something the mutation would
  // reject with "Squash merges are not allowed on this repository".
  const box = derive({ repository: { squashMergeAllowed: false } });
  assert.deepEqual(box.methods, ["MERGE", "REBASE"]);
  assert.ok(!box.methods.includes("SQUASH"));
});

void test("the default method is GitHub's per-viewer memory when it is still allowed", () => {
  assert.equal(derive({}).defaultMethod, "SQUASH");
  assert.equal(defaultMethodFor(["MERGE", "SQUASH", "REBASE"], "REBASE"), "REBASE");
});

void test("a viewer default the repo no longer allows falls back to the first allowed method", () => {
  // Repo settings change under a viewer whose remembered method was squash;
  // sending SQUASH anyway would 409 with "not allowed on this repository".
  const box = derive({
    repository: { squashMergeAllowed: false, viewerDefaultMergeMethod: "SQUASH" },
  });
  assert.equal(box.defaultMethod, "MERGE");
  assert.equal(defaultMethodFor(["REBASE"], null), "REBASE");
});

void test("both per-method commit defaults come straight from GitHub, REBASE has none", () => {
  // purr never recomputes GitHub's title/message matrix (§1.2): it displays
  // what `viewerMergeHeadlineText(mergeType:)` returned and sends that back.
  const box = derive({});
  assert.deepEqual(box.defaults.SQUASH, {
    headline: "Add the thing (#7)",
    body: "Co-authored-by: someone <s@s>",
  });
  assert.deepEqual(box.defaults.MERGE, {
    headline: "Merge pull request #7 from octo/feature",
    body: "the PR body",
  });
  assert.ok(!("REBASE" in box.defaults), "REBASE has no editor, so no defaults to carry");
});

void test("a null default message reads as empty, never as the string 'null'", () => {
  const box = derive({ pr: { squashHeadline: null, squashBody: null } });
  assert.deepEqual(box.defaults.SQUASH, { headline: "", body: "" });
});

/* ---------------------------------------------- permission (§2, §3.7) */

void test("write access is exactly ADMIN, MAINTAIN or WRITE", () => {
  for (const permission of ["ADMIN", "MAINTAIN", "WRITE"]) {
    assert.equal(derive({ repository: { viewerPermission: permission } }).writeAccess, true);
  }
  for (const permission of ["READ", "TRIAGE", "NONE"]) {
    assert.equal(derive({ repository: { viewerPermission: permission } }).writeAccess, false);
  }
  assert.equal(derive({ repository: { viewerPermission: null } }).writeAccess, false);
});

void test("viewerCanMergeAsAdmin is reported but never widens the gate (no bypass in v1)", () => {
  const box = derive({ pr: { mergeStateStatus: "BLOCKED", viewerCanMergeAsAdmin: true } });
  assert.equal(box.viewerCanMergeAsAdmin, true);
  assert.equal(box.canMerge, false, "an admin gets the same refusal — §3.7");
});

/* ---------------------------------------------- branch deletion (§1.7) */

void test("the delete-branch checkbox is offered for a same-repo head the repo won't auto-delete", () => {
  const box = derive({});
  assert.deepEqual(box.branchDeletion, {
    automatic: false,
    offered: true,
    headRefDeleted: false,
    fork: false,
    defaultBranch: false,
  });
  assert.equal(box.headRefName, "feature");
});

void test("deleteBranchOnMerge replaces the checkbox with a note", () => {
  const box = derive({ repository: { deleteBranchOnMerge: true } });
  assert.equal(box.branchDeletion.automatic, true);
  assert.equal(box.branchDeletion.offered, false);
});

void test("a fork head hides deletion, as GitHub does", () => {
  const box = derive({ pr: { headRepository: { id: "R_fork" } } });
  assert.equal(box.branchDeletion.fork, true);
  assert.equal(box.branchDeletion.offered, false);
});

void test("an already-deleted head ref hides deletion and has no name", () => {
  // The live shape of cli/cli#1: merged long ago, `headRef: null`.
  const box = derive({ pr: { headRef: null } });
  assert.deepEqual(box.branchDeletion, {
    automatic: false,
    offered: false,
    headRefDeleted: true,
    fork: false,
    defaultBranch: false,
  });
  assert.equal(box.headRefName, null);
  assert.equal(headRefIdOf(wireFor({ pr: { headRef: null } })), null);
});

void test("a wire response that OMITS defaultBranchRef does not throw", () => {
  // `undefined`, not `null` — the shape a GraphQL response takes when a field is
  // simply absent (an older `gh`, a fixture written before the field existed). A
  // `!== null` guard waves that straight into a `.name` read; the browser harness
  // found this the moment its own fake had not been taught the new field.
  const wire = wireFor({});
  // oxlint-disable-next-line no-unsafe-type-assertion -- deliberately modelling an absent field the TYPE requires
  delete (wire.repository as unknown as Record<string, unknown>).defaultBranchRef;
  const box = deriveMergeBox(wire, checksPayload({}), { mergeDisabled: false });
  assert.equal(box.branchDeletion.defaultBranch, false);
  assert.equal(box.branchDeletion.offered, true);
});

void test("a head named the same as the default branch is never deletable", () => {
  const box = derive({ pr: { headRef: { id: "REF_main", name: "main" } } });
  assert.equal(box.branchDeletion.defaultBranch, true);
  assert.equal(box.branchDeletion.offered, false, "purr offered to delete `main`");
});

void test("headRefIdOf and pullRequestIdOf read the ids the client never sends", () => {
  // §3.6: the client never sends a node id — the server resolves both from its
  // own read, so a stale component cannot name a different PR or ref.
  assert.equal(headRefIdOf(wireFor({})), "REF_head");
  assert.equal(pullRequestIdOf(wireFor({})), "PR_1");
});

/* ---------------------------------------------- queue and auto-merge */

void test("a merge queue on the base branch is reported even when this PR is not queued", () => {
  // The queue is what refuses the direct merge API, whether or not THIS PR sits
  // in it — so the banner keys off the base's queue, and the entry only adds
  // position (§1.8).
  const box = derive({ repository: { mergeQueue: { id: "MQ_1" } } });
  assert.equal(box.queueTarget, true);
  assert.equal(box.inQueue, null);
});

void test("a queued PR carries its position", () => {
  const box = derive({
    repository: { mergeQueue: { id: "MQ_1" } },
    pr: { mergeQueueEntry: { id: "MQE_1", position: 3, state: "QUEUED" } },
  });
  assert.equal(box.queueTarget, true);
  assert.deepEqual(box.inQueue, { position: 3, state: "QUEUED" });
});

void test("no queue on the base means no banner, even with a stale entry", () => {
  const box = derive({ pr: { mergeQueueEntry: { id: "MQE_1", position: 1, state: "QUEUED" } } });
  assert.equal(box.queueTarget, false);
});

void test("auto-merge is reported when enabled", () => {
  const box = derive({
    pr: {
      autoMergeRequest: {
        enabledAt: "2026-09-01T00:00:00Z",
        mergeMethod: "SQUASH",
        enabledBy: { login: "alice" },
      },
    },
  });
  assert.deepEqual(box.autoMerge, {
    enabledAt: "2026-09-01T00:00:00Z",
    mergeMethod: "SQUASH",
    login: "alice",
  });
  // A manual merge is still allowed alongside it (§1.3).
  assert.equal(box.canMerge, true);
  assert.deepEqual(box.cancelActions, ["disable_auto_merge"]);
  assert.equal(derive({}).autoMerge, null);
});

// The capability facts stay server-side (async-merge spec §3.2): what the
// client sees is the offer, or its absence.
const autoOffered = (box: MergeBoxPayload): boolean =>
  box.startActions.some((offer) => offer.action === "enable_auto_merge");

void test("auto-merge is offered when PR is blocked and auto-merge is allowed", () => {
  const box = derive({
    pr: {
      mergeStateStatus: "BLOCKED",
    },
  });
  assert.equal(box.canMerge, false);
  assert.equal(box.autoMergeAllowed, true);
  assert.equal(autoOffered(box), true);
  assert.deepEqual(box.cancelActions, []);
});

void test("auto-merge is not offered when repo disallows auto-merge even if viewerCanEnableAutoMerge is true", () => {
  const box = derive({
    repository: { autoMergeAllowed: false },
    pr: { mergeStateStatus: "BLOCKED", viewerCanEnableAutoMerge: true },
  });
  assert.equal(box.autoMergeAllowed, false);
  assert.equal(autoOffered(box), false);
  assert.equal(
    canEnableAutoMerge(box, {
      viewerCanMergeAsAdmin: false,
      viewerCanEnableAutoMerge: true,
      viewerCanDisableAutoMerge: false,
      effectiveTarget: "main",
    }),
    false,
  );

  const queuedBox = derive({
    repository: { autoMergeAllowed: false, mergeQueue: { id: "MQ_1" } },
    pr: { mergeStateStatus: "BLOCKED", viewerCanEnableAutoMerge: true },
  });
  assert.equal(queuedBox.autoMergeAllowed, false);
  assert.equal(queuedBox.queueTarget, true);
  assert.equal(autoOffered(queuedBox), false);
  assert.equal(
    queuedBox.startActions.some((a) => a.action === "merge_when_ready"),
    false,
    "neither enable_auto_merge nor merge_when_ready offered on queued target",
  );
  assert.equal(
    queuedBox.startActions.some((a) => a.action === "enable_auto_merge"),
    false,
  );
});

void test("auto-merge is not offered when PR is in conflict", () => {
  const box = derive({
    pr: { mergeStateStatus: "DIRTY" },
  });
  assert.equal(autoOffered(box), false);
});

void test("nothing is offered or cancellable when kill switch is active", () => {
  const box = deriveMergeBox(wireFor({ pr: { mergeStateStatus: "BLOCKED" } }), checksPayload({}), {
    mergeDisabled: true,
  });
  assert.equal(autoOffered(box), false);
  assert.deepEqual(box.cancelActions, []);
});

void test("auto-merge is not offered for stacked PRs even if wire reported true", () => {
  const box = derive({
    pr: {
      mergeStateStatus: "BLOCKED",
      viewerCanEnableAutoMerge: true,
      stack: { number: 1, size: 2, baseRefName: "main", entries: { nodes: [] } },
      stackEntry: { position: 1 },
    },
  });
  assert.equal(autoOffered(box), false);
});

/* ---------------------------------------------- misc contract */

void test("the payload's headRefOid is the head everything else describes", () => {
  // §3.3: the ONLY oid the client may send back as `expectedHeadOid`.
  assert.equal(derive({}).headRefOid, "a".repeat(40));
});

void test("the kill switch rides the payload rather than being re-read client-side", () => {
  const disabled = deriveMergeBox(wireFor({}), checksPayload({}), { mergeDisabled: true });
  assert.equal(disabled.mergeDisabled, true);
  assert.equal(derive({}).mergeDisabled, false);
});

void test("a wire response with no pull request throws rather than deriving a half box", () => {
  assert.throws(
    () => deriveMergeBox({ repository: null }, checksPayload({}), { mergeDisabled: false }),
    /no pull request/,
  );
});

/* -------------------------------------------------------------- §5.4, the stack gate */

type MergeBoxStackWire = NonNullable<
  NonNullable<NonNullable<MergeBoxWire["repository"]>["pullRequest"]>["stack"]
>;

const layer = (
  position: number,
  pullRequest: Omit<NonNullable<MergeBoxStackLayerWire["pullRequest"]>, "id" | "headRefOid"> | null,
): MergeBoxStackLayerWire => ({
  position,
  pullRequest:
    pullRequest === null
      ? null
      : {
          id: `PR_${pullRequest.number}`,
          headRefOid: `${pullRequest.number}`.padEnd(40, "0"),
          ...pullRequest,
        },
});

/** A three-layer stack (#101 → #102 → #103) at `position`, with `layer(2)` — the
 * middle one — overridable per test. Layer 1 defaults MERGED (out of the way),
 * layer 3 is always this PR (#103, position 3). */
/** This PR's own identity for `deriveMergeStack`, matching `layer()`'s ids. */
const me = (number: number) => ({
  number,
  id: `PR_${number}`,
  headRefOid: `${number}`.padEnd(40, "0"),
});

const stackWire = (
  position: number,
  layer2: MergeBoxStackLayerWire["pullRequest"] = {
    number: 102,
    state: "OPEN",
    isDraft: false,
    mergeStateStatus: "CLEAN",
  },
): { stackEntry: { position: number } | null; stack: MergeBoxStackWire } => ({
  stackEntry: { position },
  stack: {
    number: 5,
    size: 3,
    baseRefName: "main",
    entries: {
      nodes: [
        layer(1, { number: 101, state: "MERGED", isDraft: false, mergeStateStatus: null }),
        layer(2, layer2),
        layer(3, { number: 103, state: "OPEN", isDraft: false, mergeStateStatus: "CLEAN" }),
      ],
    },
  },
});

void test("deriveMergeStack: a merged lower layer drops out of merging/blockedBy", () => {
  const stack = deriveMergeStack(me(103), stackWire(3));
  assert.deepEqual(stack, {
    number: 5,
    size: 3,
    position: 3,
    baseRefName: "main",
    merging: [102, 103],
    blockedBy: [],
    complete: true,
    mergeSet: [
      { number: 102, nodeId: "PR_102", headOid: "102".padEnd(40, "0") },
      { number: 103, nodeId: "PR_103", headOid: "103".padEnd(40, "0") },
    ],
  });
});

void test("deriveMergeStack: a BLOCKED lower layer blocks with its own gate as the reason", () => {
  const stack = deriveMergeStack(
    me(103),
    stackWire(3, { number: 102, state: "OPEN", isDraft: false, mergeStateStatus: "BLOCKED" }),
  );
  assert.deepEqual(stack?.merging, [102, 103]);
  assert.deepEqual(stack?.blockedBy, [{ number: 102, position: 2, reason: "blocked" }]);
});

void test("deriveMergeStack: a closed lower layer blocks with reason closed", () => {
  const stack = deriveMergeStack(
    me(103),
    stackWire(3, { number: 102, state: "CLOSED", isDraft: false, mergeStateStatus: "CLEAN" }),
  );
  assert.deepEqual(stack?.blockedBy, [{ number: 102, position: 2, reason: "closed" }]);
});

void test("deriveMergeStack: a draft lower layer blocks with reason draft", () => {
  const stack = deriveMergeStack(
    me(103),
    stackWire(3, { number: 102, state: "OPEN", isDraft: true, mergeStateStatus: "CLEAN" }),
  );
  assert.deepEqual(stack?.blockedBy, [{ number: 102, position: 2, reason: "draft" }]);
});

void test("deriveMergeStack: position 1 has nothing below it — merging is just this PR", () => {
  const stack = deriveMergeStack(me(101), {
    stackEntry: { position: 1 },
    stack: {
      number: 5,
      size: 3,
      baseRefName: "main",
      entries: {
        nodes: [
          layer(1, { number: 101, state: "OPEN", isDraft: false, mergeStateStatus: "CLEAN" }),
          layer(2, { number: 102, state: "OPEN", isDraft: false, mergeStateStatus: "CLEAN" }),
        ],
      },
    },
  });
  assert.deepEqual(stack, {
    number: 5,
    size: 3,
    position: 1,
    baseRefName: "main",
    merging: [101],
    blockedBy: [],
    // Two entries against a size of three: GitHub did not return the whole stack.
    complete: false,
    mergeSet: [{ number: 101, nodeId: "PR_101", headOid: "101".padEnd(40, "0") }],
  });
});

void test("deriveMergeStack: null/absent stack or stackEntry both mean not stacked", () => {
  assert.equal(deriveMergeStack(me(1), { stackEntry: null, stack: null }), null);
});

void test("deriveMergeStack: a layer with pullRequest: null (invisible to viewer) is skipped, not fatal", () => {
  const stack = deriveMergeStack(me(103), {
    stackEntry: { position: 3 },
    stack: {
      number: 5,
      size: 3,
      baseRefName: "main",
      entries: {
        nodes: [
          layer(1, null),
          layer(2, { number: 102, state: "OPEN", isDraft: false, mergeStateStatus: "CLEAN" }),
          layer(3, { number: 103, state: "OPEN", isDraft: false, mergeStateStatus: "CLEAN" }),
        ],
      },
    },
  });
  assert.deepEqual(stack?.merging, [102, 103]);
});

void test("deriveMergeBox: a blocked lower layer forces this PR's own gate to blocked/stack_layer_blocked", () => {
  const box = derive({
    pr: {
      number: 103,
      mergeStateStatus: "CLEAN",
      ...stackWire(3, { number: 102, state: "OPEN", isDraft: false, mergeStateStatus: "BLOCKED" }),
    },
  });
  assert.equal(box.gate, "blocked");
  assert.deepEqual(box.blocked, { kind: "stack_layer_blocked" });
  assert.equal(box.canMerge, false);
  assert.deepEqual(box.stack?.blockedBy, [{ number: 102, position: 2, reason: "blocked" }]);
});

void test("deriveMergeBox: a clean stack (nothing blockedBy) leaves the gate exactly as today", () => {
  const box = derive({ pr: { number: 103, mergeStateStatus: "CLEAN", ...stackWire(3) } });
  assert.equal(box.gate, "clean");
  assert.equal(box.canMerge, true);
  assert.equal(box.blocked, null);
  assert.deepEqual(box.stack?.merging, [102, 103]);
});

void test("deriveMergeBox: this PR's own lifecycle (merged/closed/draft) wins over a blocked stack layer", () => {
  const merged = derive({
    pr: {
      number: 103,
      state: "MERGED",
      ...stackWire(3, { number: 102, state: "OPEN", isDraft: false, mergeStateStatus: "BLOCKED" }),
    },
  });
  assert.equal(merged.gate, "merged");
  assert.notDeepEqual(merged.blocked, { kind: "stack_layer_blocked" });

  const draft = derive({
    pr: {
      number: 103,
      isDraft: true,
      ...stackWire(3, { number: 102, state: "OPEN", isDraft: false, mergeStateStatus: "BLOCKED" }),
    },
  });
  assert.equal(draft.gate, "draft");
  assert.notDeepEqual(draft.blocked, { kind: "stack_layer_blocked" });
});

void test("deriveMergeBox: a non-stacked PR gets stack: null and is otherwise identical to before", () => {
  // A snapshot of `derive({})`'s payload as it was BEFORE this task (the
  // `wireFor` baseline fixture at the top of this file): every field but the
  // new `stack` key must still read exactly this, proving the stack work is
  // additive, not a behaviour change for a non-stacked PR (§5.4's Global
  // Constraint: "Non-stacked PRs: no behaviour change").
  const box = derive({});
  // The async-merge fields are additive too, and have their own tests.
  const { stack, startActions: _s, cancelActions: _c, inQueue: _q, ...rest } = box;
  assert.equal(stack, null);
  assert.deepEqual(rest, {
    headRefOid: "a".repeat(40),
    prState: "OPEN",
    isDraft: false,
    draftAction: "convert-to-draft",
    mergeStateStatus: "CLEAN",
    mergeableState: "MERGEABLE",
    gate: "clean",
    canMerge: true,
    blocked: null,
    checkCounts: { success: 0, failure: 0, pending: 0 },
    methods: ["MERGE", "SQUASH", "REBASE"],
    defaultMethod: "SQUASH",
    defaults: {
      MERGE: { headline: "Merge pull request #7 from octo/feature", body: "the PR body" },
      SQUASH: { headline: "Add the thing (#7)", body: "Co-authored-by: someone <s@s>" },
    },
    writeAccess: true,
    viewerCanMergeAsAdmin: false,
    updateBranchOffered: false,
    stackRebase: null,
    baseRefName: "main",
    effectiveTarget: "main",
    headRefName: "feature",
    branchDeletion: {
      automatic: false,
      offered: true,
      headRefDeleted: false,
      fork: false,
      defaultBranch: false,
    },
    autoMerge: null,
    autoMergeAllowed: true,
    queueTarget: false,
    mergeDisabled: false,
  });
});

const self3 = { number: 3, id: "PR_3", headRefOid: "3".padEnd(40, "0") };
const plain = (number: number, state = "OPEN") => ({
  number,
  state,
  isDraft: false,
  mergeStateStatus: "CLEAN" as const,
});

void test("deriveMergeStack: all entries visible and equal to size is complete, with an ordered merge set", () => {
  const info = deriveMergeStack(self3, {
    stackEntry: { position: 3 },
    stack: {
      number: 9,
      size: 3,
      baseRefName: "main",
      entries: { nodes: [layer(2, plain(2)), layer(1, plain(1, "MERGED")), layer(3, plain(3))] },
    },
  });
  assert.equal(info?.complete, true);
  assert.deepEqual(info?.mergeSet, [
    { number: 2, nodeId: "PR_2", headOid: "2".padEnd(40, "0") },
    { number: 3, nodeId: "PR_3", headOid: self3.headRefOid },
  ]);
});

for (const [name, nodes] of [
  ["a null node", [layer(1, plain(1)), null, layer(3, plain(3))]],
  ["a null pullRequest", [layer(1, plain(1)), layer(2, null), layer(3, plain(3))]],
  ["fewer entries than size", [layer(1, plain(1)), layer(3, plain(3))]],
] as const) {
  void test(`deriveMergeStack: ${name} makes the stack picture incomplete`, () => {
    const info = deriveMergeStack(self3, {
      stackEntry: { position: 3 },
      stack: { number: 9, size: 3, baseRefName: "main", entries: { nodes: [...nodes] } },
    });
    assert.equal(info?.complete, false);
  });
}

/* --------------------------------------- offered actions and pins (async-merge §3.2–§3.3) */

const actionsOf = (box: MergeBoxPayload): string[] =>
  box.startActions.map((a) => a.action).toSorted();
type PrOver = NonNullable<Parameters<typeof wireFor>[0]["pr"]>;
const deriveWith = (
  pr: PrOver,
  repository: Parameters<typeof wireFor>[0]["repository"] = {},
  checks = checksPayload({}),
) => derive({ pr, ...(repository !== undefined && { repository }) }, checks);

/** A stack around this PR (#7) with `lowerUnmerged` open layers below it. */
const deriveStack = (o: {
  complete: boolean;
  lowerUnmerged: number;
  admin: boolean;
  status: "CLEAN" | "BLOCKED";
  queue?: boolean;
  lowerStatus?: "CLEAN" | "BLOCKED";
}) => {
  const lower = Array.from({ length: o.lowerUnmerged }, (_, i) =>
    layer(i + 1, {
      number: 100 + i,
      state: "OPEN",
      isDraft: false,
      mergeStateStatus: o.lowerStatus ?? "CLEAN",
    }),
  );
  const position = o.lowerUnmerged + 1;
  const nodes = [
    ...lower,
    layer(position, { number: 7, state: "OPEN", isDraft: false, mergeStateStatus: o.status }),
  ];
  return deriveWith(
    {
      mergeStateStatus: o.status,
      viewerCanMergeAsAdmin: o.admin,
      headRefOid: "7".padEnd(40, "0"),
      stackEntry: { position },
      stack: {
        number: 5,
        size: o.complete ? nodes.length : nodes.length + 1,
        baseRefName: "main",
        entries: { nodes },
      },
    },
    o.queue === true ? { mergeQueue: { id: "MQ" } } : {},
  );
};

const bypassPinOf = (box: MergeBoxPayload): string | undefined =>
  box.startActions.find((a) => a.action === "bypass_merge")?.pin;

void test("pins come from the production derivation and change on a blocker-only change", () => {
  const pending = deriveWith(
    { mergeStateStatus: "BLOCKED", viewerCanMergeAsAdmin: true },
    {},
    checksPayload({ overall: "running" }),
  );
  const requested = deriveWith(
    {
      mergeStateStatus: "BLOCKED",
      viewerCanMergeAsAdmin: true,
      reviewDecision: "CHANGES_REQUESTED",
    },
    {},
    checksPayload({ overall: "running" }),
  );
  assert.ok(bypassPinOf(pending));
  assert.notEqual(bypassPinOf(pending), bypassPinOf(requested));
});

void test("PR 1 offer table", () => {
  assert.deepEqual(actionsOf(deriveWith({ mergeStateStatus: "CLEAN" })), ["merge"]);
  assert.deepEqual(
    actionsOf(deriveWith({ mergeStateStatus: "BLOCKED", viewerCanEnableAutoMerge: true })),
    ["enable_auto_merge"],
  );
  assert.deepEqual(
    actionsOf(
      deriveWith({
        mergeStateStatus: "BLOCKED",
        viewerCanMergeAsAdmin: true,
        viewerCanEnableAutoMerge: true,
      }),
    ),
    ["bypass_merge", "enable_auto_merge"],
  );
  assert.deepEqual(
    actionsOf(
      deriveWith({
        mergeStateStatus: "BEHIND",
        viewerCanMergeAsAdmin: true,
        viewerCanEnableAutoMerge: false,
      }),
    ),
    ["bypass_merge"],
  );
  // Overlapping rows combine (§3.2): GitHub's auto-merge capability adds its own offer.
  assert.deepEqual(
    actionsOf(
      deriveWith({
        mergeStateStatus: "BEHIND",
        viewerCanMergeAsAdmin: true,
        viewerCanEnableAutoMerge: true,
      }),
    ),
    ["bypass_merge", "enable_auto_merge"],
  );
  // A queued target offers no direct merge; the queue's own offers are PR 2's table.
  assert.deepEqual(
    actionsOf(deriveWith({ mergeStateStatus: "CLEAN" }, { mergeQueue: { id: "MQ" } })),
    ["enqueue"],
  );
  assert.deepEqual(
    actionsOf(
      deriveWith(
        { mergeStateStatus: "CLEAN", viewerCanMergeAsAdmin: true },
        { mergeQueue: { id: "MQ" } },
      ),
    ),
    ["bypass_merge", "enqueue"],
  );
  assert.deepEqual(
    actionsOf(deriveWith({ mergeStateStatus: "DIRTY", viewerCanMergeAsAdmin: true })),
    [],
  );
  assert.deepEqual(
    actionsOf(
      deriveWith({ mergeStateStatus: "CLEAN", isDraft: true, viewerCanMergeAsAdmin: true }),
    ),
    [],
  );
});

void test("cancellations are computed before start eligibility", () => {
  const auto = {
    autoMergeRequest: { enabledAt: "x", mergeMethod: "SQUASH" as const, enabledBy: null },
    viewerCanDisableAutoMerge: true,
  };
  assert.deepEqual(deriveWith({ mergeStateStatus: "CLEAN", ...auto }).cancelActions, [
    "disable_auto_merge",
  ]);
  assert.deepEqual(
    deriveWith({ mergeStateStatus: "DIRTY", isDraft: true, ...auto }).cancelActions,
    ["disable_auto_merge"],
  );
  assert.deepEqual(
    deriveWith({ mergeStateStatus: "CLEAN", ...auto }, { viewerPermission: "READ" }).cancelActions,
    [],
  );
});

void test("bypass never on an incomplete stack nor with unmerged layers below; no stack starts when incomplete", () => {
  assert.deepEqual(
    actionsOf(deriveStack({ complete: false, lowerUnmerged: 0, admin: true, status: "BLOCKED" })),
    [],
  );
  assert.deepEqual(
    actionsOf(deriveStack({ complete: true, lowerUnmerged: 1, admin: true, status: "BLOCKED" })),
    [],
  );
  assert.deepEqual(
    actionsOf(deriveStack({ complete: true, lowerUnmerged: 0, admin: true, status: "BLOCKED" })),
    ["bypass_merge"],
  );
  assert.deepEqual(
    actionsOf(deriveStack({ complete: false, lowerUnmerged: 0, admin: false, status: "CLEAN" })),
    [],
  );
});

/* ------------------------------------------------- PR 2 offer table (async-merge §3.2) */

const QUEUED = { mergeQueue: { id: "MQ" } };
const ENTRY = {
  mergeQueueEntry: { id: "MQE_1", position: 2, state: "QUEUED" },
};

void test("PR 2: a regular PR on a queued target enqueues when mergeable, merges when ready when blocked or behind", () => {
  assert.deepEqual(actionsOf(deriveWith({ mergeStateStatus: "CLEAN" }, QUEUED)), ["enqueue"]);
  for (const status of ["BLOCKED", "BEHIND"] as const) {
    assert.deepEqual(
      actionsOf(deriveWith({ mergeStateStatus: status, viewerCanEnableAutoMerge: true }, QUEUED)),
      ["merge_when_ready"],
      status,
    );
  }
  // Not when auto-merge (merge when ready) is already armed, nor when the repo disallows it.
  assert.deepEqual(
    actionsOf(
      deriveWith(
        {
          mergeStateStatus: "BLOCKED",
          viewerCanEnableAutoMerge: true,
          autoMergeRequest: { enabledAt: "x", mergeMethod: null, enabledBy: null },
        },
        QUEUED,
      ),
    ),
    [],
  );
  assert.deepEqual(
    actionsOf(
      deriveWith(
        { mergeStateStatus: "BLOCKED", viewerCanEnableAutoMerge: true },
        { ...QUEUED, autoMergeAllowed: false },
      ),
    ),
    [],
  );
});

void test("PR 2: a PR already in the queue offers dequeue and no start; an unqueued one offers no dequeue", () => {
  const queued = deriveWith({ mergeStateStatus: "CLEAN", ...ENTRY }, QUEUED);
  assert.deepEqual(actionsOf(queued), []);
  assert.deepEqual(queued.cancelActions, ["dequeue"]);
  assert.deepEqual(deriveWith({ mergeStateStatus: "CLEAN" }, QUEUED).cancelActions, []);
});

void test("PR 2: a queued PR whose start eligibility is gone (draft, dirty) still offers dequeue", () => {
  assert.deepEqual(
    deriveWith({ mergeStateStatus: "CLEAN", isDraft: true, ...ENTRY }, QUEUED).cancelActions,
    ["dequeue"],
  );
  assert.deepEqual(deriveWith({ mergeStateStatus: "DIRTY", ...ENTRY }, QUEUED).cancelActions, [
    "dequeue",
  ]);
  assert.deepEqual(
    deriveWith({ mergeStateStatus: "CLEAN", ...ENTRY }, { ...QUEUED, viewerPermission: "READ" })
      .cancelActions,
    [],
  );
});

void test("PR 2: a stacked PR enqueues only with a complete picture and every layer mergeable; never merge when ready", () => {
  const stack = (o: Partial<Parameters<typeof deriveStack>[0]>) =>
    actionsOf(
      deriveStack({
        complete: true,
        lowerUnmerged: 1,
        admin: false,
        status: "CLEAN",
        queue: true,
        ...o,
      }),
    );
  assert.deepEqual(stack({}), ["enqueue"]);
  assert.deepEqual(stack({ complete: false }), []);
  assert.deepEqual(stack({ lowerStatus: "BLOCKED" }), []);
  assert.deepEqual(stack({ status: "BLOCKED" }), []);
});

/* ------------------------------------------------- updateBranchOffered (design §2) */

void test("updateBranchOffered offer rule matrix", () => {
  const base = {
    mergeDisabled: false,
    prState: "OPEN" as const,
    viewerCanUpdateBranch: true,
    mergeableState: "MERGEABLE" as const,
    mergeStateStatus: "BEHIND" as const,
    queued: false,
    stacked: false,
  };

  // 1. Offered on typical behind PR
  assert.equal(updateBranchOfferedFor(base), true);

  // 2. Offered on clean PR (when repo setting allows)
  assert.equal(updateBranchOfferedFor({ ...base, mergeStateStatus: "CLEAN" }), true);

  // 4. Not offered when viewerCanUpdateBranch is false
  assert.equal(updateBranchOfferedFor({ ...base, viewerCanUpdateBranch: false }), false);

  // 5. Not offered when CONFLICTING
  assert.equal(updateBranchOfferedFor({ ...base, mergeableState: "CONFLICTING" }), false);

  // 6. Not offered when DIRTY
  assert.equal(updateBranchOfferedFor({ ...base, mergeStateStatus: "DIRTY" }), false);

  // 7. Not offered when UNKNOWN
  assert.equal(updateBranchOfferedFor({ ...base, mergeStateStatus: "UNKNOWN" }), false);

  // 8. Not offered when not OPEN
  assert.equal(updateBranchOfferedFor({ ...base, prState: "CLOSED" }), false);
  assert.equal(updateBranchOfferedFor({ ...base, prState: "MERGED" }), false);

  // 9. Not offered when in queue
  assert.equal(updateBranchOfferedFor({ ...base, queued: true }), false);

  // 10. Not offered when stack
  assert.equal(updateBranchOfferedFor({ ...base, stacked: true }), false);

  // 11. Not offered when mergeDisabled
  assert.equal(updateBranchOfferedFor({ ...base, mergeDisabled: true }), false);
});

void test("deriveMergeBox computes updateBranchOffered for draft, clean, and blocked", () => {
  // Clean PR with viewerCanUpdateBranch true
  const clean = deriveWith({ mergeStateStatus: "CLEAN", viewerCanUpdateBranch: true });
  assert.equal(clean.updateBranchOffered, true);

  // Draft PR with viewerCanUpdateBranch true
  const draft = deriveWith({
    mergeStateStatus: "CLEAN",
    isDraft: true,
    viewerCanUpdateBranch: true,
  });
  assert.equal(draft.updateBranchOffered, true);

  // Conflicting PR
  const dirty = deriveWith({ mergeStateStatus: "DIRTY", viewerCanUpdateBranch: true });
  assert.equal(dirty.updateBranchOffered, false);

  // Queued PR
  const queued = deriveWith(
    { mergeStateStatus: "CLEAN", viewerCanUpdateBranch: true, ...ENTRY },
    QUEUED,
  );
  assert.equal(queued.updateBranchOffered, false);

  // mergeDisabled
  const disabled = deriveMergeBox(
    wireFor({ pr: { mergeStateStatus: "CLEAN", viewerCanUpdateBranch: true } }),
    checksPayload({}),
    { mergeDisabled: true },
  );
  assert.equal(disabled.updateBranchOffered, false);
});

/* ------------------------------------------------- stackRebase (design §3) */

type FullStackLayer = MergeBoxStackLayerWire & {
  pullRequest: NonNullable<MergeBoxStackLayerWire["pullRequest"]>;
};

const fullStackLayer = (
  position: number,
  pullRequest: Partial<NonNullable<MergeBoxStackLayerWire["pullRequest"]>> & { number: number },
): FullStackLayer => ({
  position,
  pullRequest: {
    id: `PR_${pullRequest.number}`,
    headRefOid: `${pullRequest.number}`.padEnd(40, "0"),
    state: "OPEN",
    isCrossRepository: false,
    isDraft: false,
    mergeStateStatus: "CLEAN",
    headRefName: `branch-${pullRequest.number}`,
    baseRefName: position === 1 ? "main" : `branch-${pullRequest.number - 1}`,
    headRef: { id: `REF_${pullRequest.number}` },
    mergeQueueEntry: null,
    ...pullRequest,
  },
});

void test("stackRebase offer matrix (design §3)", () => {
  const nodes = [
    fullStackLayer(1, { number: 1 }),
    fullStackLayer(2, { number: 2 }),
    fullStackLayer(3, { number: 3 }),
  ];
  const unmerged = [...nodes];
  const stackInfo: MergeStackInfo = {
    number: 9,
    size: 3,
    position: 3,
    baseRefName: "main",
    merging: [1, 2, 3],
    blockedBy: [],
    complete: true,
    mergeSet: [
      { number: 1, nodeId: "PR_1", headOid: "1".padEnd(40, "0") },
      { number: 2, nodeId: "PR_2", headOid: "2".padEnd(40, "0") },
      { number: 3, nodeId: "PR_3", headOid: "3".padEnd(40, "0") },
    ],
  };

  const baseInput = {
    mergeDisabled: false,
    writeAccess: true,
    prState: "OPEN" as const,
    stack: stackInfo,
    unmergedLayers: unmerged,
    stackBehind: [1, 0, 2],
  };

  // 1. Offered when at least one layer is behind and all conditions met
  const offered = stackRebaseOfferFor(baseInput);
  assert.ok(offered !== null);
  assert.deepEqual(offered.behind, [
    { number: 1, baseRefName: "main" },
    { number: 3, baseRefName: "branch-2" },
  ]);
  assert.equal(
    offered.pin,
    stackRebasePin([
      { number: 1, headRefOid: "1".padEnd(40, "0"), headRefName: "branch-1", baseRefName: "main" },
      {
        number: 2,
        headRefOid: "2".padEnd(40, "0"),
        headRefName: "branch-2",
        baseRefName: "branch-1",
      },
      {
        number: 3,
        headRefOid: "3".padEnd(40, "0"),
        headRefName: "branch-3",
        baseRefName: "branch-2",
      },
    ]),
  );

  // 2. Off when not stacked
  assert.equal(stackRebaseOfferFor({ ...baseInput, stack: null }), null);

  // 3. Off when incomplete
  assert.equal(
    stackRebaseOfferFor({ ...baseInput, stack: { ...stackInfo, complete: false } }),
    null,
  );

  // 4. Off when PR is not OPEN
  assert.equal(stackRebaseOfferFor({ ...baseInput, prState: "CLOSED" }), null);
  assert.equal(stackRebaseOfferFor({ ...baseInput, prState: "MERGED" }), null);

  // 5. Off when no write access
  assert.equal(stackRebaseOfferFor({ ...baseInput, writeAccess: false }), null);

  // 6. Off when mergeDisabled
  assert.equal(stackRebaseOfferFor({ ...baseInput, mergeDisabled: true }), null);

  const fork = fullStackLayer(2, { number: 2, isCrossRepository: true });
  assert.equal(
    stackRebaseOfferFor({ ...baseInput, unmergedLayers: [unmerged[0]!, fork, unmerged[2]!] }),
    null,
  );

  // 7. Off when a layer is closed
  const closedLayer = fullStackLayer(2, { number: 2, state: "CLOSED" });
  assert.equal(
    stackRebaseOfferFor({
      ...baseInput,
      unmergedLayers: [unmerged[0]!, closedLayer, unmerged[2]!],
    }),
    null,
  );

  // 8. Off when a layer is in merge queue
  const queuedLayer = fullStackLayer(2, {
    number: 2,
    mergeQueueEntry: { id: "mq-1" },
  });
  assert.equal(
    stackRebaseOfferFor({
      ...baseInput,
      unmergedLayers: [unmerged[0]!, queuedLayer, unmerged[2]!],
    }),
    null,
  );

  // 8b. Off when a layer has no head ref to wait on (the cascade needs its id)
  const noHeadRef = fullStackLayer(2, { number: 2, headRef: null });
  assert.equal(
    stackRebaseOfferFor({
      ...baseInput,
      unmergedLayers: [unmerged[0]!, noHeadRef, unmerged[2]!],
    }),
    null,
  );

  // 9. Off when nothing behind
  assert.equal(stackRebaseOfferFor({ ...baseInput, stackBehind: [0, 0, 0] }), null);

  // 10. Off when linearity is missing (null, element null, or wrong length)
  assert.equal(stackRebaseOfferFor({ ...baseInput, stackBehind: null }), null);
  assert.equal(stackRebaseOfferFor({ ...baseInput, stackBehind: [1, null, 0] }), null);
  assert.equal(stackRebaseOfferFor({ ...baseInput, stackBehind: [1, 0] }), null);
});

void test("stackRebasePin ignores behindBy and changes with a head or base", () => {
  const baseLayers = [
    { number: 1, headRefOid: "1".padEnd(40, "0"), headRefName: "branch-1", baseRefName: "main" },
    {
      number: 2,
      headRefOid: "2".padEnd(40, "0"),
      headRefName: "branch-2",
      baseRefName: "branch-1",
    },
  ];
  const pin1 = stackRebasePin(baseLayers);

  // Pin is identical regardless of behindBy counts (pin doesn't include behindBy)
  assert.equal(stackRebasePin(baseLayers), pin1);

  // Pin changes with headRefOid
  const movedHead = [{ ...baseLayers[0]!, headRefOid: "a".padEnd(40, "0") }, baseLayers[1]!];
  assert.notEqual(stackRebasePin(movedHead), pin1);

  // Pin changes with baseRefName
  const retargeted = [baseLayers[0]!, { ...baseLayers[1]!, baseRefName: "other-branch" }];
  assert.notEqual(stackRebasePin(retargeted), pin1);
  const renamedHead = [baseLayers[0]!, { ...baseLayers[1]!, headRefName: "new-destination" }];
  assert.notEqual(stackRebasePin(renamedHead), pin1);
});

void test("stackRebaseCandidate pre-checks candidate eligibility", () => {
  const nodes = [fullStackLayer(1, { number: 1 }), fullStackLayer(2, { number: 2 })];
  const wire = wireFor({
    pr: {
      number: 2,
      id: "PR_2",
      headRefOid: "2".padEnd(40, "0"),
      headRef: { id: "REF_2", name: "branch-2" },
      baseRefName: "branch-1",
      stackEntry: { position: 2 },
      stack: {
        number: 9,
        size: 2,
        baseRefName: "main",
        entries: { nodes },
      },
    },
  });

  assert.equal(stackRebaseCandidate(wire, { mergeDisabled: false }), true);
  assert.equal(stackRebaseCandidate(wire, { mergeDisabled: true }), false);
});

void test("deriveMergeBox sets stackRebase from wire.stackBehind", () => {
  const nodes = [fullStackLayer(1, { number: 1 }), fullStackLayer(2, { number: 2 })];
  const wire: MergeBoxWire = wireFor({
    pr: {
      number: 2,
      id: "PR_2",
      headRefOid: "2".padEnd(40, "0"),
      headRef: { id: "REF_2", name: "branch-2" },
      baseRefName: "branch-1",
      stackEntry: { position: 2 },
      stack: {
        number: 9,
        size: 2,
        baseRefName: "main",
        entries: { nodes },
      },
    },
  });

  // When stackBehind is supplied and behind > 0
  wire.stackBehind = [1, 0];
  const boxWithOffer = deriveMergeBox(wire, checksPayload({}), { mergeDisabled: false });
  assert.ok(boxWithOffer.stackRebase !== null);
  assert.deepEqual(boxWithOffer.stackRebase.behind, [{ number: 1, baseRefName: "main" }]);

  // When stackBehind is omitted or null
  delete wire.stackBehind;
  const boxWithout = deriveMergeBox(wire, checksPayload({}), { mergeDisabled: false });
  assert.equal(boxWithout.stackRebase, null);
});

// The draft transition the box offers: decided here from GitHub's per-viewer answer (an author
// without write access may still change the stage), never by the client.
void test("draftAction offers the transition GitHub lets this viewer make", () => {
  const offered = (pr: Record<string, unknown>, repository: Record<string, unknown> = {}) =>
    derive({ pr, repository }).draftAction;
  assert.equal(offered({ isDraft: true, viewerCanChangeDraft: true }), "mark-ready");
  assert.equal(offered({ isDraft: false, viewerCanChangeDraft: true }), "convert-to-draft");
  // An author without write access: GitHub says yes, so the box offers it.
  assert.equal(
    offered({ isDraft: true, viewerCanChangeDraft: true }, { viewerPermission: "READ" }),
    "mark-ready",
  );
  // GitHub says no (or the capability narrowed it to false).
  assert.equal(offered({ isDraft: true, viewerCanChangeDraft: false }), null);
  // Not open: nothing to change.
  assert.equal(offered({ state: "MERGED", viewerCanChangeDraft: true }), null);
  assert.equal(offered({ state: "CLOSED", isDraft: true, viewerCanChangeDraft: true }), null);
});
