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

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { installFakeGh, type FakeGh } from "./helpers/fakeGh.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { pollObservationFrom, startServer } from "../src/server.ts";
import { PR_STATUS_FIELDS } from "../src/github.ts";
import { resetForTests as resetConnectivity, reportGhFailure } from "../src/connectivity.ts";
import type {
  MergeBoxPayload,
  MergeResultPayload,
  PrActivityPayload,
  PrChecksPayload,
} from "@purr/api-types";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const makeScratchRepos = (root: string): { cloneDir: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");
  writeFileSync(join(cloneDir, "file.txt"), "base\n");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");
  writeFileSync(join(cloneDir, "file.txt"), "changed\n");
  git(cloneDir, "commit", "-aqm", "pr change");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, headOid };
};

const prJson = (headOid: string): string =>
  JSON.stringify({
    id: "PR_smoke1",
    number: 1,
    title: "Smoke PR",
    body: "",
    url: "https://github.com/octo/smoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    commits: [
      {
        oid: headOid,
        messageHeadline: "pr change",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [{ path: "file.txt", additions: 1, deletions: 1 }],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:00:00Z",
  });

/** The `mergeBoxFor` GraphQL response, with per-test overrides on either level. */
const boxJson = (
  headOid: string,
  over: { repository?: Record<string, unknown>; pr?: Record<string, unknown> } = {},
): string =>
  JSON.stringify({
    data: {
      repository: {
        id: "R_smoke",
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
          id: "PR_smoke1",
          number: 1,
          state: "OPEN",
          isDraft: false,
          headRefOid: headOid,
          baseRefName: "main",
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          headRef: { id: "REF_feature", name: "feature" },
          headRepository: { id: "R_smoke" },
          baseRepository: { id: "R_smoke" },
          autoMergeRequest: null,
          mergeQueueEntry: null,
          viewerCanUpdateBranch: false,
          viewerCanMergeAsAdmin: false,
          reviewDecision: null,
          baseRef: null,
          mergeHeadline: "Merge pull request #1 from octo/feature",
          mergeBody: "the body",
          squashHeadline: "pr change (#1)",
          squashBody: "",
          stackEntry: null,
          stack: null,
          ...over.pr,
        },
      },
    },
  });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

interface Fixture {
  pr: string;
  headOid: string;
  gh: FakeGh;
  server: Server;
}

/**
 * Opens the scratch PR's session, then swaps in a DEFAULT-DENY fake `gh` for the
 * test itself: the session build needs three generic answers, but everything the
 * merge routes then do must be explicitly registered or fail loudly.
 *
 * `sleep`/`now`, when given, replace the stacked-PR async merge poll loop's
 * real 1s-interval clock and wall-clock deadline (§5.4) with test stand-ins,
 * so a test exercising several poll iterations — or exhausting the whole 90s
 * budget — does not actually wait 90 real seconds.
 */
const openFixture = async (
  t: import("node:test").TestContext,
  { sleep, now }: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<Fixture> => {
  const root = tmpDir(t, "purr-merge-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  const previousNoMerge = process.env.PURR_NO_MERGE;
  process.env.PURR_STATE_DIR = stateDir;
  delete process.env.PURR_NO_MERGE;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    if (previousNoMerge === undefined) delete process.env.PURR_NO_MERGE;
    else process.env.PURR_NO_MERGE = previousNoMerge;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const boot = installFakeGh(t);
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    ...(sleep !== undefined && { sleep }),
    ...(now !== undefined && { now }),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}/api/pr/octo/smoke/1`;

  boot.respond(prJson(headOid), "{}", "{}");
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  // From here on: nothing unregistered reaches gh, and no mutation reaches it
  // at all unless the test says so.
  return { pr, headOid, gh: installFakeGh(t, { defaultDeny: true }), server };
};

/**
 * The negative every refusal test states out loud (§4.5): not one recorded call
 * carried a merge mutation. `defaultDeny` would have exited 1 on such a body
 * anyway, but a 4xx alone does not PROVE the mutation never went out — this does.
 */
const noMergeMutation = (gh: FakeGh): void => {
  for (const call of gh.recorded()) {
    assert.ok(
      !(call.stdin ?? "").includes("mergePullRequest"),
      "a merge mutation reached gh — it must not have",
    );
    assert.ok(
      !(call.stdin ?? "").includes("deleteRef"),
      "a deleteRef reached gh — it must not have",
    );
  }
};

/** A well-formed merge body — the baseline every gate test perturbs one field of. */
const mergeBody = (headOid: string, over: Record<string, unknown> = {}): unknown => ({
  method: "SQUASH",
  expectedHeadOid: headOid,
  commitHeadline: "pr change (#1)",
  commitBody: "",
  deleteBranch: false,
  ...over,
});

const postJson = (url: string, body: unknown): Promise<Response> =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** The `input` variable of whichever recorded call carried `mutationName`. */
const mutationInput = (gh: FakeGh, mutationName: string): Record<string, unknown> | null => {
  const call = gh.recorded().find((recorded) => (recorded.stdin ?? "").includes(mutationName));
  if (!call?.stdin) return null;
  // oxlint-disable-next-line no-unsafe-type-assertion -- the fake recorded what purr itself sent
  const parsed = JSON.parse(call.stdin) as { variables?: { input?: Record<string, unknown> } };
  return parsed.variables?.input ?? null;
};

/** The status refetch `acknowledgeOwnUpdate` makes after a merge lands. */
const mergedStatus = (headOid: string): string =>
  JSON.stringify({
    headRefOid: headOid,
    updatedAt: "2026-09-01T00:10:00Z",
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    state: "MERGED",
    isDraft: false,
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: "2026-09-01T00:10:00Z",
    mergedBy: { login: "smoke" },
    mergeCommit: { oid: "f".repeat(40) },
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
