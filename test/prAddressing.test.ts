import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  type PrTarget,
  isEmptyReviewError,
  isOnePendingReviewError,
  isLineUnresolvedError,
  RepositoryMovedError,
} from "../src/github.ts";
import { GitHubApiError } from "../src/githubErrors.ts";
import { addEntry, replayAllOutboxes, type OutboxCommentInput } from "../src/outbox.ts";
import { openSessionFor } from "../src/review.ts";
import { createOpenFn } from "../src/sessions.ts";
import { withEnv } from "./helpers/env.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { reviewPayload } from "../src/server.ts";
import { serveGitHubChanges } from "./helpers/fakeGitHubChange.ts";
import { emptyReviewState, testLedger } from "./helpers/ledger.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { openFixture, mergeBody, boxJson } from "./helpers/mergeRouteFixture.ts";
import { initRepo, commitFile } from "./helpers/prServer.ts";
import { createMergeOpReconciler } from "../src/mergeOpReconciler.ts";
import { createMergeOpStore } from "../src/mergeOps.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

const gitExec = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });

void test("resolvePrLocation resolves PR GraphQL node id to its current repository and number uncached", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();

  gh.respondWhen("node(id:", {
    status: 200,
    body: {
      data: {
        node: {
          number: 7,
          repository: {
            nameWithOwner: "o/new",
          },
        },
      },
    },
  });

  const loc = await gh.github.resolvePrLocation(lease, "PR_node_7");
  assert.deepEqual(loc, { repo: "o/new", number: 7 });

  const req = gh.requests().find((r) => r.endpoint === "graphql");
  assert.ok(req, "GraphQL request was sent");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query?: string; variables?: { id?: string } };
  assert.equal(body.variables?.id, "PR_node_7");
  assert.match(body.query ?? "", /node\(id:\s*\$id\)/);
  assert.match(body.query ?? "", /nameWithOwner/);
});

void test("resolvePrLocation throws RepositoryMovedError when node does not resolve to a PullRequest", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();

  gh.respondWhen("node(id:", {
    status: 200,
    body: {
      data: {
        node: null,
      },
    },
  });

  await assert.rejects(
    () => gh.github.resolvePrLocation(lease, "PR_missing"),
    (err: unknown) => err instanceof RepositoryMovedError,
  );
});

void test("resolvePrLocation throws RepositoryMovedError when GraphQL returns NOT_FOUND error", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();

  gh.respondWhen("node(id:", {
    status: 200,
    body: {
      data: null,
      errors: [
        {
          type: "NOT_FOUND",
          message: "Could not resolve to a node with the global id of 'PR_gone'",
        },
      ],
    },
  });

  await assert.rejects(
    () => gh.github.resolvePrLocation(lease, "PR_gone"),
    (err: unknown) => err instanceof RepositoryMovedError,
  );
});

void test("resolvePrLocation rethrows 401 Unauthorized unchanged", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  gh.respondWhen("node(id:", {
    status: 401,
    body: { message: "Bad credentials" },
  });

  await assert.rejects(
    () => gh.github.resolvePrLocation(lease, "PR_any"),
    (err: unknown) => err instanceof GitHubApiError && err.status === 401,
  );
});

void test("resolvePrLocation rethrows 500 Internal Server Error unchanged", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  gh.respondWhen("node(id:", {
    status: 500,
    body: { message: "Internal server error" },
  });

  await assert.rejects(
    () => gh.github.resolvePrLocation(lease, "PR_any"),
    (err: unknown) => err instanceof GitHubApiError && err.status === 500,
  );
});

void test("spec §5.3: open session on o/old#7, warm caches; rename o/old -> o/new and o/old reused answering 200; write hits o/new and never o/old", async (t) => {
  const repoDir = initRepo(t, "purr-rename-session-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "feature");
  gitExec(repoDir, "push", "-qf", "origin", `${baseOid}:refs/heads/main`);
  gitExec(repoDir, "push", "-qf", "origin", `${headOid}:refs/pull/7/head`);

  const gh = fakeGitHub(t);
  const owners = createPrOwners();
  const ledger = await owners.forHost("github.com").acquire("o/old", 7);

  // Warm session caches on o/old#7
  gh.respondWhen(
    "PurrPullRequest",
    rawPrResponse({
      id: "PR_node_old_pr",
      number: 7,
      title: "PR on o/old",
      body: "",
      url: "https://github.com/o/old/pull/7",
      author: { login: "author1" },
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: headOid,
      isDraft: false,
      state: "OPEN",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      commits: [{ oid: headOid, messageHeadline: "feature" }],
      files: [{ path: "file.txt", additions: 1, deletions: 0 }],
    }),
  );

  const session = await openSessionFor({
    capabilities: PROVIDER_COLUMNS.github,
    repo: "o/old",
    number: 7,
    dir: repoDir,
    ledger,
    github: gh.github,
    connectivity: gh.connectivity,
  });

  assert.equal(session.pr.id, "PR_node_old_pr");

  // Node lookup resolves the PR node to o/new#7
  gh.respondAlways("node(id:", {
    status: 200,
    body: {
      data: {
        node: {
          number: 7,
          repository: {
            nameWithOwner: "o/new",
          },
        },
      },
    },
  });

  // o/old was reused by another repo that answers 200 for comments
  gh.respondWhen("repos/o/old/pulls/7/comments", {
    status: 200,
    body: {
      node_id: "WRONG_COMMENT_ON_REUSED_REPO",
    },
  });

  // o/new answers 201 for the real PR
  gh.respondWhen("repos/o/new/pulls/7/comments", {
    status: 201,
    body: {
      node_id: "CORRECT_COMMENT_ON_MOVED_REPO",
    },
  });

  // Write using session identity
  const target: PrTarget = {
    repo: session.repo,
    number: session.pr.number,
    pullRequestId: session.pr.id,
  };

  const commentId = await gh.github.createSingleComment(target, "headsha_orig", {
    path: "file.txt",
    subjectType: "FILE",
    body: "comment after rename",
  });

  assert.equal(commentId, "CORRECT_COMMENT_ON_MOVED_REPO");

  // Assert only repos/o/new/... was hit, and o/old was never hit
  const restReqs = gh.requests().filter((r) => r.endpoint === "rest");
  assert.equal(restReqs.length, 1);
  assert.match(restReqs[0]!.path, /repos\/o\/new\/pulls\/7\/comments/);
  assert.ok(!restReqs.some((r) => r.path.includes("o/old")), "o/old was never hit");

  // Subsequent read of o/old#7: returns reused PR id -> mismatch triggers re-resolution to o/new#7 -> succeeds
  gh.respondWhen("PurrPullRequest", {
    status: 200,
    body: {
      data: {
        repository: {
          pullRequest: {
            id: "PR_reused_other",
            number: 7,
            title: "Reused repo PR",
            body: "",
            url: "https://github.com/o/old/pull/7",
            author: { login: "other" },
            baseRefName: "main",
            headRefName: "feature",
            headRefOid: "headsha_other",
            isDraft: false,
            state: "OPEN",
            additions: 0,
            deletions: 0,
            changedFiles: 0,
            commits: { nodes: [] },
            files: { nodes: [] },
          },
        },
      },
    },
  });

  // On mismatch, it resolves o/new#7 which answers with the original PR id
  gh.respondWhen("PurrPullRequest", {
    status: 200,
    body: {
      data: {
        repository: {
          pullRequest: {
            id: "PR_node_old_pr",
            number: 7,
            title: "PR on o/new",
            body: "",
            url: "https://github.com/o/new/pull/7",
            author: { login: "author1" },
            baseRefName: "main",
            headRefName: "feature",
            headRefOid: "headsha_orig",
            isDraft: false,
            state: "OPEN",
            additions: 1,
            deletions: 0,
            changedFiles: 1,
            commits: { nodes: [] },
            files: { nodes: [] },
          },
        },
      },
    },
  });

  const read = await gh.github.pullRequestLocated("o/old", 7, {
    expectedPrId: session.pr.id,
    capabilities: PROVIDER_COLUMNS.github,
  });
  assert.equal(read.pr.id, "PR_node_old_pr");
});

void test("spec §5.3 read mismatch: fails with RepositoryMovedError when node no longer resolves", async (t) => {
  const gh = fakeGitHub(t);

  // o/old#7 returns a reused PR id
  gh.respondWhen("PurrPullRequest", {
    status: 200,
    body: {
      data: {
        repository: {
          pullRequest: {
            id: "PR_reused_other",
            number: 7,
            title: "Reused",
            body: "",
            url: "https://github.com/o/old/pull/7",
            author: { login: "other" },
            baseRefName: "main",
            headRefName: "b",
            headRefOid: "sha",
            isDraft: false,
            state: "OPEN",
            additions: 0,
            deletions: 0,
            changedFiles: 0,
            commits: { nodes: [] },
            files: { nodes: [] },
          },
        },
      },
    },
  });

  // Re-resolution fails: node is null
  gh.respondWhen("node(id:", {
    status: 200,
    body: { data: { node: null } },
  });

  await assert.rejects(
    () =>
      gh.github.pullRequestLocated("o/old", 7, {
        expectedPrId: "PR_node_expected",
        capabilities: PROVIDER_COLUMNS.github,
      }),
    (err: unknown) => err instanceof RepositoryMovedError,
  );
});

void test("outbox replay after restart with fresh client, empty caches, no open session, persisted pullRequestId targets o/new", async (t) => {
  const root = tmpDir(t, "purr-pr-addressing-outbox-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });

  // Fresh client / restart: empty caches, no session
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const st = gh.account.state();
  const owner = st.kind === "signed-in" ? st.principal : undefined;

  // Persist outbox entry under o/old#7 with persisted pullRequestId "PR_node_pr7"
  addEntry(
    "o/old",
    7,
    "PR_node_pr7",
    {
      kind: "comment",
      comment: {
        path: "file.txt",
        subjectType: "FILE",
        body: "queued comment during rename",
        mode: "single",
        commitId: "commit_abc123",
      },
    },
    owner,
    stateDir,
  );

  // resolvePrLocation resolves the persisted PR node to o/new#7
  gh.respondWhen("node(id:", {
    status: 200,
    body: {
      data: {
        node: {
          number: 7,
          repository: {
            nameWithOwner: "o/new",
          },
        },
      },
    },
  });

  // o/new answers 201
  gh.respondWhen("repos/o/new/pulls/7/comments", {
    status: 201,
    body: {
      node_id: "PRRC_replayed_comment",
    },
  });

  const replayDeps = {
    addReviewComment: async () => {},
    addSingleComment: async (target: PrTarget, commitId: string, input: OutboxCommentInput) =>
      gh.github.createSingleComment(target, commitId, input),
    replyToThread: async () => {},
    addConversationComment: async () => {},
  };

  let syncResult: { synced: number; failed: number } | undefined;
  await replayAllOutboxes(replayDeps, {
    stateDir,
    currentPrincipal: owner ?? null,
    onSyncResult: (res) => {
      syncResult = res;
    },
  });
  assert.equal(syncResult?.synced, 1);
  assert.equal(syncResult?.failed, 0);

  // Assert HTTP request targeted o/new
  const restReq = gh.requests().find((r) => r.endpoint === "rest");
  assert.ok(restReq, "rest write was dispatched");
  assert.match(restReq.path, /repos\/o\/new\/pulls\/7\/comments/);
  assert.ok(!restReq.path.includes("o/old"), "outbox replay targeted o/new, not o/old");
});

void test("REST 301 -> error RepositoryMovedError, not followed, single request", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();

  gh.respondWhen("repos/o/old/pulls/7/comments", {
    status: 301,
    headers: {
      location: "https://api.github.com/repos/o/new/pulls/7/comments",
    },
    body: JSON.stringify({
      message: "Moved Permanently",
      url: "https://api.github.com/repos/o/new/pulls/7/comments",
    }),
  });

  await assert.rejects(
    () =>
      gh.github.rest(lease, {
        method: "POST",
        endpoint: "rest",
        write: true,
        path: "/repos/o/old/pulls/7/comments",
        body: "{}",
      }),
    (err: unknown) => err instanceof RepositoryMovedError,
  );

  assert.equal(gh.requests().length, 1, "exactly one request was made");
  const req = gh.requests()[0]!;
  assert.equal(req.path, "/repos/o/old/pulls/7/comments");
  assert.ok(!req.path.includes("o/new"), "redirect Location target was never fetched");
});

void test("setViewed path '0123' stays a string over HTTP GraphQL", async (t) => {
  const gh = fakeGitHub(t);

  gh.respondWhen("markFileAsViewed", {
    status: 200,
    body: {
      data: {
        markFileAsViewed: {
          clientMutationId: null,
        },
      },
    },
  });

  await gh.github.setViewed("PR_node_123", "0123", true);

  const req = gh.requests().find((r) => r.endpoint === "graphql");
  assert.ok(req, "GraphQL request was sent");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as {
    query?: string;
    variables?: { input?: { pullRequestId?: string; path?: unknown } };
  };
  assert.equal(body.variables?.input?.pullRequestId, "PR_node_123");
  assert.equal(body.variables?.input?.path, "0123");
  assert.equal(typeof body.variables?.input?.path, "string", "path '0123' must remain a string");
});

void test("review-specific message checks read GitHubApiError message", () => {
  const headers = new Headers({ "content-type": "application/json" });

  const emptyErr = new GitHubApiError(
    "Validation Failed — You need to leave a comment indicating the requested changes",
    {
      status: 422,
      headers,
      body: { message: "Validation Failed" },
      errors: [{ message: "You need to leave a comment indicating the requested changes" }],
    },
  );
  assert.equal(isEmptyReviewError(emptyErr), true);

  const onePendingErr = new GitHubApiError(
    "Validation Failed — user_id can only have one pending review per pull request",
    {
      status: 422,
      headers,
      body: { message: "Validation Failed" },
      errors: [{ message: "user_id can only have one pending review per pull request" }],
    },
  );
  assert.equal(isOnePendingReviewError(onePendingErr), true);

  const unresolvedErr = new GitHubApiError("Validation Failed — Line could not be resolved", {
    status: 422,
    headers,
    body: { message: "Validation Failed" },
    errors: [{ message: "Line could not be resolved" }],
  });
  assert.equal(isLineUnresolvedError(unresolvedErr), true);
});

void test("merge claim addressing: pre-dispatch resolve failure settles claim as rejected, next merge not blocked", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });

  // Merge box read succeeds
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));

  // Node lookup fails with node null -> RepositoryMovedError
  gh.respondWhen("node(id:", {
    status: 200,
    body: { data: { node: null } },
  });

  const res = await fetch(`${pr}/merge`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify(mergeBody(headOid)),
  });

  assert.equal(res.status, 409);

  // Claim must be rejected, not indeterminate
  const stateDir = process.env.PURR_STATE_DIR ?? "";
  const opDirs = readdirSync(join(stateDir, "merge-ops", "octo__smoke__1"));
  assert.equal(opDirs.length, 1);
  const submittedRaw = readFileSync(
    join(stateDir, "merge-ops", "octo__smoke__1", opDirs[0]!, "submitted.json"),
    "utf8",
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const submitted = JSON.parse(submittedRaw) as { outcome: string; details?: { code?: string } };
  assert.equal(submitted.outcome, "rejected");
  assert.equal(submitted.details?.code, "repository-moved");

  // Next merge is not refused with outcome_unknown
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  gh.respondAlways("node(id:", {
    status: 200,
    body: { data: { node: { number: 1, repository: { nameWithOwner: "octo/smoke" } } } },
  });
  const nextRes = await fetch(`${pr}/merge`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify(mergeBody(headOid)),
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const nextJson = (await nextRes.json()) as { error?: string; code?: string };
  assert.notEqual(nextJson.code, "outcome_unknown");
});

void test("mergeOpReconciler: resolve failure records not_found observation, missing mergeSet entry records transport without calling GitHub", async (t) => {
  const root = tmpDir(t, "purr-reconciler-resolve-");
  const storeDir = join(root, "ops");
  mkdirSync(storeDir, { recursive: true });
  const store = createMergeOpStore(storeDir);

  const prKey = "octo/smoke#1";
  const opId = store.newOpId();

  // Write claim with empty mergeSet (no matching entry)
  await store.writeClaim(prKey, opId, {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    submitDeadline: new Date(Date.now() + 60000).toISOString(),
    clientToken: "c1",
    pin: "pin1",
    target: "main",
    stacked: false,
    mergeSet: [{ number: 999, nodeId: "PR_other", headOid: "sha_other" }], // non-empty, but no entry for number: 1
    requested: {
      action: "merge",
      method: "SQUASH",
      sha: "sha1",
      bypass: false,
      deleteBranch: false,
    },
  });
  await store.writeSubmitted(prKey, opId, {
    outcome: "accepted",
    uuid: "uuid-1",
    origin: "ours",
    detectedAt: new Date().toISOString(),
  });

  let getResultCalled = false;
  const reconciler = createMergeOpReconciler({
    store,
    watched: () => [{ owner: "octo", repo: "smoke", number: 1 }],
    getResult: async () => {
      getResultCalled = true;
      throw new Error("should not be called");
    },
    refreshLayers: async () => [],
    publish: () => {},
    account: fakeAccount(),
    scope: createDisposerScope(),
    pollTickMs: 1000,
  });

  // Missing entry -> transport error recorded without calling getResult
  await reconciler.observe(prKey, opId, 1000);
  assert.equal(
    getResultCalled,
    false,
    "getResult must not be called when mergeSet entry is missing",
  );

  const views = await store.list(prKey);
  const opFiles = views[0]!;
  assert.equal(opFiles.observations[0]?.kind, "error");
  if (opFiles.observations[0]?.kind === "error") {
    assert.equal(opFiles.observations[0].error, "transport");
  }

  // Now write claim with valid mergeSet entry
  const opId2 = store.newOpId();
  await store.writeClaim(prKey, opId2, {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    submitDeadline: new Date(Date.now() + 60000).toISOString(),
    clientToken: "c2",
    pin: "pin2",
    target: "main",
    stacked: false,
    mergeSet: [{ number: 1, nodeId: "PR_node_1", headOid: "sha1" }],
    requested: {
      action: "merge",
      method: "SQUASH",
      sha: "sha1",
      bypass: false,
      deleteBranch: false,
    },
  });
  await store.writeSubmitted(prKey, opId2, {
    outcome: "accepted",
    uuid: "uuid-2",
    origin: "ours",
    detectedAt: new Date().toISOString(),
  });

  const reconciler2 = createMergeOpReconciler({
    store,
    watched: () => [{ owner: "octo", repo: "smoke", number: 1 }],
    // A moved repository the id no longer finds: the adapter answers "not found, gone".
    getResult: async () => ({ kind: "not_found", gone: true }),
    refreshLayers: async () => [],
    publish: () => {},
    account: fakeAccount(),
    scope: createDisposerScope(),
    pollTickMs: 1000,
  });

  await reconciler2.observe(prKey, opId2, 1000);
  const views2 = await store.list(prKey);
  const opFiles2 = views2.find((v) => v.opId === opId2)!;
  assert.equal(opFiles2.observations[0]?.kind, "error");
  if (opFiles2.observations[0]?.kind === "error") {
    assert.equal(
      opFiles2.observations[0].error,
      "not_found",
      "a gone pull request records not_found, never transport",
    );
  }
});

void test("removeReviewRequest resolves moved repo and targets new location via REST", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("node(id:", {
    status: 200,
    body: {
      data: {
        node: {
          number: 7,
          repository: {
            nameWithOwner: "o/new",
          },
        },
      },
    },
  });
  gh.respondWhen("repos/o/new/pulls/7/requested_reviewers", {
    status: 200,
    body: {},
  });

  const target: PrTarget = {
    repo: "o/old",
    number: 7,
    pullRequestId: "PR_node_7",
  };

  await gh.github.removeReviewRequest(target, "alice");

  const restReqs = gh.requests().filter((r) => r.endpoint === "rest");
  assert.equal(restReqs.length, 1);
  assert.equal(restReqs[0]!.method, "DELETE");
  assert.equal(restReqs[0]!.path, "/repos/o/new/pulls/7/requested_reviewers");
  assert.deepEqual(restReqs[0]!.body, { reviewers: ["alice"] });
  assert.ok(!restReqs.some((r) => r.path.includes("o/old")), "o/old was never hit");
});

void test("a session rebuilt after its repository moved serves the new location: clone, fetch and reads", async (t) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-moved-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-moved-cache-"),
  });
  // One history, two origins: the old one's PR ref is stale, the new one has the moved head.
  // Each has a clone of its own that purr finds for its repository (its saved repoPath).
  const work = initRepo(t, "purr-moved-work-");
  const { oid: base } = commitFile(work, "file.txt", "line1\n", "initial");
  const { oid: first } = commitFile(work, "file.txt", "line1\nline2\n", "first");
  const { oid: moved } = commitFile(
    work,
    "file.txt",
    "line1\nline2\nline3\n",
    "pushed after the move",
  );
  const root = tmpDir(t, "purr-moved-origins-");
  for (const [name, head] of [
    ["old", first],
    ["new", moved],
  ] as const) {
    const origin = join(root, "github.com", "o", `${name}.git`);
    mkdirSync(origin, { recursive: true });
    gitExec(origin, "init", "-q", "--bare");
    gitExec(work, "push", "-qf", origin, `${base}:refs/heads/main`, `${head}:refs/pull/7/head`);
    const clone = join(root, `clone-${name}`);
    execFileSync("git", ["clone", "-q", origin, clone], { stdio: "ignore" });
    writeStateFile(storageRoot("state", "github.com"), `o/${name}`, 7, { repoPath: clone });
  }

  const gh = fakeGitHub(t);
  gh.github.listTimeline = async () => [];
  const capabilities = { ...PROVIDER_COLUMNS.github, batchedReview: false };
  const pr = {
    owner: "o",
    name: "old",
    number: 7,
    id: "PR_moved",
    title: "moved",
    body: "",
    author: "author1",
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: first,
    commits: [first],
    mergeBase: base,
    isDraft: false,
  };
  serveGitHubChanges(gh, "viewer", [pr]);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const openFn = createOpenFn({
    capabilities,
    github: gh.github,
    historyPolicy: () => "eager",
    scope,
  });
  const ref = { owner: "o", repo: "old", number: 7 };
  const ledger = testLedger(emptyReviewState());
  const opened = await openFn(ref, ledger);
  assert.equal(opened.head, first);

  // The repository moves, and the PR gets a push there.
  serveGitHubChanges(gh, "viewer", [
    {
      ...pr,
      name: "new",
      headRefOid: moved,
      commits: [first, moved],
      movedFrom: { owner: "o", name: "old" },
      seededThread: { path: "file.txt", line: 3, body: "on the new repo", pendingReply: "draft" },
    },
  ]);
  const rebuilt = await openFn(ref, ledger, opened);
  assert.equal(rebuilt.repo, "o/new");
  // The diff is the moved head's, fetched from the new location.
  assert.equal(rebuilt.pr.head, moved);
  assert.equal(rebuilt.head, moved);

  const payload = await reviewPayload(rebuilt, false, {
    github: gh.github,
    connectivity: gh.connectivity,
    signedIn: { has: () => true },
    capabilities,
  });
  assert.deepEqual(
    payload.threads.map((thread) => thread.comments.map((comment) => comment.body)),
    [["on the new repo"]],
  );
});
