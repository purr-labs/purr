import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { stateDir } from "../src/state.ts";
import { createSharedDispatch, getOrCreateAppDispatch } from "../src/appDispatch.ts";
import { splitReviewPayload } from "../src/prLayers.ts";
import { startServer } from "../src/server.ts";
import {
  recordPendingDiscard,
  isRecentPendingDiscard,
  reconcilePendingComments,
} from "../src/engine.ts";
import { addEntry, replayAllOutboxes, resetReplayForTests } from "../src/outbox.ts";
import type { ConnectivityPayload, OutboxSyncResult, ReviewPayload } from "@purr/api-types";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { viewedTarget } from "./helpers/viewedTarget.ts";
import { githubKey } from "./helpers/changeKeys.ts";

void test("isolation: repository-id cache and eviction are scoped to each client", async (t) => {
  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  // Both clients lookup "org/repo"
  fakeA.respondWhen("repos/org/repo", JSON.stringify({ id: 101 }));
  fakeA.respondWhen(
    "assets",
    JSON.stringify({ url: "https://github.com/user-attachments/assets/uuid-a" }),
  );

  fakeB.respondWhen("repos/org/repo", JSON.stringify({ id: 202 }));
  fakeB.respondWhen(
    "assets",
    JSON.stringify({ url: "https://github.com/user-attachments/assets/uuid-b" }),
  );

  const urlA = await fakeA.github.uploadUserAttachmentAsync({
    repo: "org/repo",
    name: "photo.png",
    contentType: "image/png",
    bytes: Buffer.from("image-a"),
  });
  const urlB = await fakeB.github.uploadUserAttachmentAsync({
    repo: "org/repo",
    name: "photo.png",
    contentType: "image/png",
    bytes: Buffer.from("image-b"),
  });

  assert.equal(urlA, "https://github.com/user-attachments/assets/uuid-a");
  assert.equal(urlB, "https://github.com/user-attachments/assets/uuid-b");

  // Client A upload recorded repository_id=101
  const [aRepoReq, aAssetReq] = fakeA.requests();
  assert.equal(aRepoReq?.endpoint, "rest");
  assert.equal(aRepoReq?.path, "/repos/org/repo");
  assert.equal(aAssetReq?.endpoint, "uploads");
  assert.equal(aAssetReq?.query?.repository_id, "101");

  // Client B upload recorded repository_id=202
  const [bRepoReq, bAssetReq] = fakeB.requests();
  assert.equal(bRepoReq?.endpoint, "rest");
  assert.equal(bRepoReq?.path, "/repos/org/repo");
  assert.equal(bAssetReq?.endpoint, "uploads");
  assert.equal(bAssetReq?.query?.repository_id, "202");
});

void test("isolation: in-flight search deduplication does not bleed across clients", async (t) => {
  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  const searchResponseA = JSON.stringify({
    data: {
      search: {
        issueCount: 1,
        nodes: [
          {
            __typename: "PullRequest",
            number: 1,
            title: "PR in A",
            repository: { nameWithOwner: "org/repo" },
          },
        ],
      },
    },
  });
  const searchResponseB = JSON.stringify({
    data: {
      search: {
        issueCount: 1,
        nodes: [
          {
            __typename: "PullRequest",
            number: 2,
            title: "PR in B",
            repository: { nameWithOwner: "org/repo" },
          },
        ],
      },
    },
  });

  const gateA = fakeA.respondWhenGated("search", searchResponseA);
  const gateB = fakeB.respondWhenGated("search", searchResponseB);

  const req = { scope: { kind: "repo", owner: "org", repo: "repo" } as const };

  const promiseA = fakeA.github.searchPrs(req, PROVIDER_COLUMNS.github);
  const promiseB = fakeB.github.searchPrs(req, PROVIDER_COLUMNS.github);

  await gateA.reached();
  await gateB.reached();

  gateA.release();
  gateB.release();

  const [resA, resB] = await Promise.all([promiseA, promiseB]);

  assert.equal(resA.rows[0]?.number, 1);
  assert.equal(resB.rows[0]?.number, 2);
});

void test("isolation: one budget shared by all surfaces within a context, separate across contexts", async (t) => {
  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  // Both clients have their own budget on client.budget
  assert.notEqual(fakeA.github.budget, fakeB.github.budget);

  // Surface within Context A: exhausting Context A's budget
  const futureResetAt = new Date(Date.now() + 60_000).toISOString();
  fakeA.github.budget.markExhausted("graphql", futureResetAt);

  // Discretionary surface within Context A is refused immediately
  const reservationA = fakeA.github.budget.reserveFor("graphql", 1);
  assert.equal(reservationA.ok, false);
  assert.equal(reservationA.reason, "rate-limited");
  assert.equal(await fakeA.github.getViewerLogin(), null);

  // Context B is completely unaffected
  fakeB.respond(
    JSON.stringify({
      data: {
        viewer: { login: "user-b" },
        rateLimit: { remaining: 4900, resetAt: futureResetAt },
      },
    }),
  );

  const reservationB = fakeB.github.budget.reserveFor("graphql", 1);
  assert.equal(reservationB.ok, true);
  const loginB = await fakeB.github.getViewerLogin();
  assert.equal(loginB, "user-b");
});

void test("isolation: connectivity tracker is isolated per context and tracked() restores online on success", async (t) => {
  const root = tmpDir(t, "purr-iso-repo-");
  execFileSync("git", ["-C", root, "init", "-q"]);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/org/repo.git"]);
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));

  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  assert.equal(fakeA.connectivity.isOnline(), true);
  assert.equal(fakeB.connectivity.isOnline(), true);

  // Track transitions
  const transitionsA: boolean[] = [];
  const transitionsB: boolean[] = [];
  fakeA.connectivity.onTransition((online) => transitionsA.push(online));
  fakeB.connectivity.onTransition((online) => transitionsB.push(online));

  // Context A experiences a network failure
  fakeA.respond({ reject: "network" });
  await assert.rejects(async () => {
    await fakeA.github.currentRepo();
  });

  assert.equal(fakeA.connectivity.isOnline(), false);
  assert.deepEqual(transitionsA, [false]);

  // Context B remains fully online and received no transition
  assert.equal(fakeB.connectivity.isOnline(), true);
  assert.deepEqual(transitionsB, []);

  // Now Context A performs a successful tracked() call
  fakeA.respond(JSON.stringify({ data: { repository: { nameWithOwner: "org/repo" } } }));
  const repoA = await fakeA.github.currentRepo();
  assert.equal(repoA, "org/repo");

  // tracked() must report success, restoring connectivity to online
  assert.equal(fakeA.connectivity.isOnline(), true);
  assert.deepEqual(transitionsA, [false, true]);
  assert.deepEqual(transitionsB, []);
});

void test("isolation: tearing down one context leaves the other context functioning", async (t) => {
  const rootB = tmpDir(t, "purr-iso-repob-");
  execFileSync("git", ["-C", rootB, "init", "-q"]);
  execFileSync("git", [
    "-C",
    rootB,
    "remote",
    "add",
    "origin",
    "https://github.com/org/working.git",
  ]);
  const cwdB = process.cwd();
  process.chdir(rootB);
  t.after(() => process.chdir(cwdB));

  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  // Setup gated call in Context A
  const gateA = fakeA.respondWhenGated("gated-target", "payload-a");
  const leaseA = await fakeA.account.lease();
  const callA = fakeA.http(leaseA, {
    method: "GET",
    endpoint: "rest",
    path: "gated-target",
    write: false,
  });
  await gateA.reached();

  // Teardown Context A
  fakeA.engine.dispose();
  const resA = await callA;
  assert.equal(resA.body, "payload-a");

  // Context B remains operational and answers calls
  fakeB.respond(JSON.stringify({ data: { repository: { nameWithOwner: "org/working" } } }));
  const repoB = await fakeB.github.currentRepo();
  assert.equal(repoB, "org/working");
});

void test("isolation: viewed dispatch queues and stop() are isolated between two contexts", async (t) => {
  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  const dispatchA = getOrCreateAppDispatch(fakeA.github, fakeA.connectivity, { owns: () => true });
  const dispatchB = getOrCreateAppDispatch(fakeB.github, fakeB.connectivity, { owns: () => true });

  assert.notEqual(dispatchA.viewedSync, dispatchB.viewedSync);

  // Queue changes on same PR key in both contexts
  void dispatchA.viewedSync.queueViewedChanges(
    "octo/repo#1",
    viewedTarget("PR_1"),
    [{ path: "a.ts", reviewed: true }],
    {
      admit: () => () => {},
      sessionHeadOid: "head1",
      fetchHeadOid: async () => "head1",
      debounceMs: 10_000,
    },
  );

  void dispatchB.viewedSync.queueViewedChanges(
    "octo/repo#1",
    viewedTarget("PR_1"),
    [{ path: "b.ts", reviewed: true }],
    {
      admit: () => () => {},
      sessionHeadOid: "head1",
      fetchHeadOid: async () => "head1",
      debounceMs: 10_000,
    },
  );

  const statusA1 = dispatchA.viewedSync.syncStatus("octo/repo#1");
  const statusB1 = dispatchB.viewedSync.syncStatus("octo/repo#1");

  assert.deepEqual(statusA1.pending, ["a.ts"]);
  assert.deepEqual(statusB1.pending, ["b.ts"]);

  // Stopping context A clears only context A
  dispatchA.viewedSync.stop();

  const statusA2 = dispatchA.viewedSync.syncStatus("octo/repo#1");
  const statusB2 = dispatchB.viewedSync.syncStatus("octo/repo#1");

  assert.deepEqual(statusA2.pending, []);
  assert.deepEqual(statusB2.pending, ["b.ts"]);

  // Clean up B
  dispatchB.viewedSync.stop();
});

void test("isolation: same-PR discards and merges are isolated between two contexts", async (t) => {
  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  const dispatchA = getOrCreateAppDispatch(fakeA.github, fakeA.connectivity, { owns: () => true });
  const dispatchB = getOrCreateAppDispatch(fakeB.github, fakeB.connectivity, { owns: () => true });

  // 1. Discards isolation
  recordPendingDiscard(githubKey("octo/repo#1"), Date.now(), dispatchA.pendingDiscards);

  assert.equal(
    isRecentPendingDiscard(githubKey("octo/repo#1"), Date.now(), dispatchA.pendingDiscards),
    true,
  );
  assert.equal(
    isRecentPendingDiscard(githubKey("octo/repo#1"), Date.now(), dispatchB.pendingDiscards),
    false,
  );

  const sampleThread = {
    id: "T1",
    path: "a.ts",
    subjectType: "LINE" as const,
    line: 3,
    startLine: null,
    originalLine: 3,
    originalStartLine: null,
    originalCommit: null,
    commit: null,
    diffHunk: "",
    side: "RIGHT" as const,
    startSide: null,
    isResolved: false,
    isOutdated: false,
    viewerCanResolve: true,
    viewerCanUnresolve: true,
    commentsTruncated: false,
    comments: [
      {
        id: "c1",
        databaseId: 1,
        body: "stale pending",
        createdAt: "t",
        pending: true,
        viewerCanUpdate: true,
        viewerCanDelete: true,
        url: null,
        reactions: [],
      },
    ],
  };

  const samplePayload: ReviewPayload = {
    pending: null,
    threads: [sampleThread],
    conversation: [],
    timeline: [],
  };

  // Context A strips pending comments because Context A discarded them
  const reconciledA = reconcilePendingComments(
    samplePayload,
    githubKey("octo/repo#1"),
    Date.now(),
    dispatchA.pendingDiscards,
  );
  assert.equal(reconciledA.threads.length, 0);

  // Context B preserves pending comments because Context B did NOT discard them
  const reconciledB = reconcilePendingComments(
    samplePayload,
    githubKey("octo/repo#1"),
    Date.now(),
    dispatchB.pendingDiscards,
  );
  assert.equal(reconciledB.threads.length, 1);

  // 2. Merges in flight isolation
  dispatchA.mergesInFlight.set("octo/repo#1", { writer: fakeA.account });
  assert.equal(dispatchA.mergesInFlight.has("octo/repo#1"), true);
  assert.equal(dispatchB.mergesInFlight.has("octo/repo#1"), false);
});

void test("isolation: one server shutdown leaves the other server running", async (t) => {
  // 1. Caller's ambient state: verify a pre-existing file in the caller's store
  // is never overwritten or deleted by this test.
  const ambientState = stateDir();
  mkdirSync(ambientState, { recursive: true });
  const ambientCanary = join(ambientState, "octo__isolation_sentinel__1.outbox.json");
  writeFileSync(ambientCanary, "ambient caller state");
  t.after(() => {
    rmSync(ambientCanary, { force: true });
  });

  // 2. Create a separate temporary OUTER store for the sentinel
  // (set via env before anything touches stateDir)
  const prevEnvState = process.env.PURR_STATE_DIR;
  const prevEnvCache = process.env.PURR_CACHE_DIR;
  const outerTempState = tmpDir(t, "purr-isolation-outer-state-");
  mkdirSync(outerTempState, { recursive: true });
  process.env.PURR_STATE_DIR = outerTempState;

  const preExistingOutbox = join(outerTempState, "octo__isolation_sentinel__1.outbox.json");
  writeFileSync(
    preExistingOutbox,
    JSON.stringify({
      repo: "octo/isolation_sentinel",
      number: 1,
      pullRequestId: "PR_sentinel1",
      entries: [
        {
          id: "sentinel_entry_1",
          createdAt: "2026-10-13T00:00:00Z",
          path: "sentinel.txt",
          subjectType: "LINE",
          line: 1,
          side: "RIGHT",
          body: "pre-existing queued comment",
        },
      ],
    }),
  );

  // 3. Select temporary roots for the isolated servers
  const tempRoot = tmpDir(t, "purr-isolation-server-");
  const tempState = join(tempRoot, "state");
  const tempCache = join(tempRoot, "cache");
  mkdirSync(tempState, { recursive: true });
  mkdirSync(tempCache, { recursive: true });

  process.env.PURR_STATE_DIR = tempState;
  process.env.PURR_CACHE_DIR = tempCache;

  t.after(() => {
    if (prevEnvState === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prevEnvState;
    if (prevEnvCache === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = prevEnvCache;
  });

  let serverA: Server | undefined;
  let serverB: Server | undefined;
  let closedA = false;
  let closedB = false;

  t.after(async () => {
    if (serverA && !closedA) {
      await new Promise<void>((resolve) => serverA!.close(() => resolve()));
    }
  });
  t.after(async () => {
    if (serverB && !closedB) {
      await new Promise<void>((resolve) => serverB!.close(() => resolve()));
    }
  });

  const rootC = tmpDir(t, "purr-iso-repoc-");
  execFileSync("git", ["-C", rootC, "init", "-q"]);
  execFileSync("git", [
    "-C",
    rootC,
    "remote",
    "add",
    "origin",
    "https://github.com/org/repo-a.git",
  ]);
  const cwdC = process.cwd();
  process.chdir(rootC);
  t.after(() => process.chdir(cwdC));

  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  serverA = await startServer({
    github: fakeA.github,
    connectivity: fakeA.connectivity,
    port: 0,
    open: false,
  });

  serverB = await startServer({
    github: fakeB.github,
    connectivity: fakeB.connectivity,
    port: 0,
    open: false,
  });

  const addressA = serverA.address();
  if (!addressA || typeof addressA === "string") {
    throw new Error("serverA.address() did not return an AddressInfo");
  }
  const addressB = serverB.address();
  if (!addressB || typeof addressB === "string") {
    throw new Error("serverB.address() did not return an AddressInfo");
  }
  const portA = addressA.port;
  const portB = addressB.port;

  // Each server queries its own injected GitHub client
  fakeA.respondAlways(
    "PurrCanonicalRepository",
    JSON.stringify({ data: { repository: { nameWithOwner: "org/repo-a" } } }),
  );
  fakeA.respondAlways("version", "gh version 2.50.0 (2026-01-01)");
  fakeB.respondAlways(
    "PurrCanonicalRepository",
    JSON.stringify({ data: { repository: { nameWithOwner: "org/repo-b" } } }),
  );
  fakeB.respondAlways("version", "gh version 2.50.0 (2026-01-01)");

  const bootResA = await fetch(`http://127.0.0.1:${portA}/api/boot`);
  const bootResB = await fetch(`http://127.0.0.1:${portB}/api/boot`);
  assert.equal(bootResA.status, 200);
  assert.equal(bootResB.status, 200);

  const textA = await bootResA.text();
  const textB = await bootResB.text();
  assert.ok(textA.includes('"currentRepo":"org/repo-a"'));
  assert.ok(textB.includes('"currentRepo":"org/repo-b"'));

  // Close Server A
  await new Promise<void>((resolve) =>
    serverA.close(() => {
      closedA = true;
      resolve();
    }),
  );

  // Server A is closed
  await assert.rejects(async () => {
    await fetch(`http://127.0.0.1:${portA}/api/boot`);
  });

  // Server B continues serving through its own client
  const bootResB2 = await fetch(`http://127.0.0.1:${portB}/api/boot`);
  assert.equal(bootResB2.status, 200);
  const textB2 = await bootResB2.text();
  assert.ok(textB2.includes('"currentRepo":"org/repo-b"'));

  // Close Server B and await shutdown
  await new Promise<void>((resolve) =>
    serverB.close(() => {
      closedB = true;
      resolve();
    }),
  );

  // Assert pre-existing state outside those roots is untouched
  assert.ok(existsSync(preExistingOutbox), "pre-existing outbox must still exist");
  const raw = readFileSync(preExistingOutbox, "utf8");
  assert.ok(
    raw.includes("pre-existing queued comment"),
    "pre-existing outbox entries must not be replayed or deleted",
  );

  // Assert caller's ambient state was untouched and never overwritten or deleted
  assert.ok(existsSync(ambientCanary), "caller ambient state must still exist");
  assert.equal(
    readFileSync(ambientCanary, "utf8"),
    "ambient caller state",
    "caller ambient state must not be overwritten",
  );
});

void test("isolation: server /api/connectivity uses app dispatch lastSync without global fallback bleed", async (t) => {
  const prevEnvState = process.env.PURR_STATE_DIR;
  const prevEnvCache = process.env.PURR_CACHE_DIR;
  const tempState = tmpDir(t, "purr-state-lastsync-");
  const tempCache = tmpDir(t, "purr-cache-lastsync-");
  process.env.PURR_STATE_DIR = tempState;
  process.env.PURR_CACHE_DIR = tempCache;

  t.after(() => {
    if (prevEnvState === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prevEnvState;
    if (prevEnvCache === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = prevEnvCache;
    resetReplayForTests();
  });

  // A replay no server ran: its result is nobody's last sync.
  let replayed = false;
  const globalStore = tmpDir(t, "purr-global-outbox-");
  const globalOwner = { host: "github.com", userId: "U_global", login: "global" };
  addEntry(
    "octo/global",
    1,
    "PR_global",
    { kind: "conversation", body: "global outbox entry" },
    globalOwner,
    globalStore,
  );
  await replayAllOutboxes(
    {
      addReviewComment: () => Promise.resolve(),
      addSingleComment: () => Promise.resolve(),
      replyToThread: () => Promise.resolve(),
      addConversationComment: () => Promise.resolve(),
    },
    {
      stateDir: globalStore,
      currentPrincipal: globalOwner,
      onSyncResult: () => {
        replayed = true;
      },
    },
  );
  assert.ok(replayed, "the replay completed");

  const fakeA = fakeGitHub(t);
  fakeA.respondAlways(
    "PurrCanonicalRepository",
    JSON.stringify({ data: { repository: { nameWithOwner: "org/repo-a" } } }),
  );
  fakeA.respondAlways("version", "gh version 2.50.0 (2026-01-01)");

  const serverA = await startServer({
    github: fakeA.github,
    connectivity: fakeA.connectivity,
    port: 0,
    open: false,
  });
  t.after(() => new Promise<void>((resolve) => serverA.close(() => resolve())));

  const addressA = serverA.address();
  if (!addressA || typeof addressA === "string") throw new Error("bad address");

  const resA = await fetch(`http://127.0.0.1:${addressA.port}/api/connectivity`);
  assert.equal(resA.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const connA = (await resA.json()) as ConnectivityPayload;

  // Server A has not replayed any outbox for its app, so its lastSync is null.
  assert.equal(connA.lastSync, null);
});

const hubot = { login: "hubot", userId: "U_hubot" };

void test("two clients' dispatches share the shared reviews and keep their own viewer reviews, pending discards and Viewed sync", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const ctx = gh.identities.contextFor({ userId: hubot.userId });
  await ctx.account.ready;
  const shared = createSharedDispatch({ account: gh.account, scope: gh.scope });
  const mine = getOrCreateAppDispatch(gh.github, gh.connectivity, { owns: () => true, shared });
  const theirs = getOrCreateAppDispatch(ctx.github, gh.connectivity, {
    owns: () => true,
    account: ctx.account,
    scope: ctx.scope,
    shared,
  });
  t.after(() => {
    theirs.stop();
    mine.stop();
    shared.stop();
  });

  assert.equal(
    getOrCreateAppDispatch(gh.github, gh.connectivity, { owns: () => true, shared }),
    mine,
  );
  for (const dispatch of [mine, theirs]) {
    assert.equal(dispatch.sharedReviews, shared.sharedReviews);
    assert.equal(dispatch.mergedHeadCache, shared.mergedHeadCache);
    assert.equal(dispatch.baseChangeDeps.mergedHeadCache, shared.mergedHeadCache);
    assert.equal(dispatch.mergesInFlight, shared.mergesInFlight);
  }
  const sync: OutboxSyncResult = { synced: 1, failed: 0, at: "2026-11-21T00:00:00Z" };
  mine.setLastSync(sync);
  assert.equal(theirs.getLastSync(), sync);
  assert.notEqual(mine.viewerReviews, theirs.viewerReviews);
  assert.notEqual(mine.pendingDiscards, theirs.pendingDiscards);
  assert.notEqual(mine.viewedSync, theirs.viewedSync);
  assert.notEqual(mine.baseChangeDeps, theirs.baseChangeDeps);

  const key = "octo/repo#1";
  const { shared: sharedPart, viewer } = splitReviewPayload({
    pending: null,
    threads: [],
    conversation: [],
    timeline: [],
  });
  shared.sharedReviews.put(key, { kind: "ok", value: sharedPart });
  mine.viewerReviews.put(key, { kind: "ok", value: viewer });
  theirs.viewerReviews.put(key, { kind: "ok", value: viewer });
  mine.pendingDiscards.set(githubKey(key), 1);
  theirs.pendingDiscards.set(githubKey(key), 2);

  // The default account changes user: only its own viewer state resets.
  const theirGeneration = ctx.account.generation();
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();
  assert.equal(ctx.account.generation(), theirGeneration);
  assert.equal(mine.viewerReviews.peek(key), undefined);
  assert.equal(mine.pendingDiscards.size, 0);
  assert.equal(theirs.viewerReviews.peek(key)?.value, viewer);
  assert.equal(theirs.pendingDiscards.get(githubKey(key)), 2);
  assert.equal(shared.sharedReviews.peek(key)?.value, sharedPart);
});

void test("a second dispatch request with another shared dispatch throws", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const shared = createSharedDispatch({ account: gh.account, scope: gh.scope });
  const dispatch = getOrCreateAppDispatch(gh.github, gh.connectivity, { owns: () => true, shared });
  t.after(() => dispatch.stop());
  assert.equal(getOrCreateAppDispatch(gh.github, gh.connectivity, { owns: () => true }), dispatch);
  assert.equal(
    getOrCreateAppDispatch(gh.github, gh.connectivity, { owns: () => true, shared }),
    dispatch,
  );
  const other = createSharedDispatch({ account: gh.account, scope: gh.scope });
  assert.throws(
    () => getOrCreateAppDispatch(gh.github, gh.connectivity, { owns: () => true, shared: other }),
    {
      message: "dispatch already built with another shared dispatch",
    },
  );
});
