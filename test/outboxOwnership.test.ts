import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

import {
  addEntry,
  loadOutbox,
  computeHeldOutbox,
  outboxCount,
  replayOutbox,
  resetReplayForTests,
  saveOutbox,
} from "../src/outbox.ts";
import { onlySignedIn } from "./helpers/accountFakes.ts";
import { stateDir } from "../src/hostStorage.ts";
import { startServer } from "../src/server.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { resetForTests as resetViewedSync } from "../src/viewedSync.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";

const isErrorCode = (val: unknown): val is { code: string } =>
  Boolean(
    val && typeof val === "object" && "code" in val && typeof Reflect.get(val, "code") === "string",
  );

const setupReviewResponses = (gh: FakeGitHub): void => {
  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: { repository: { pullRequest: { reviews: { nodes: [] } } } },
    }),
  );
  gh.respondAlways(
    "reviewThreads(",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } },
        },
      },
    }),
  );
  gh.respondAlways(
    "comments(first:",
    JSON.stringify({
      data: {
        repository: { pullRequest: { comments: { nodes: [], pageInfo: { hasNextPage: false } } } },
      },
    }),
  );
  gh.respondAlways(
    "timelineItems(",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false } } },
        },
      },
    }),
  );
  gh.respondAlways(
    "addComment(",
    JSON.stringify({
      data: { addComment: { commentEdge: { node: { id: "C1" } } } },
    }),
  );
};

const useTempStateDir = (t: TestContext): string => {
  const dir = tmpDir(t, "purr-outbox-ownership-");
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    process.env.PURR_STATE_DIR = previous;
    resetReplayForTests();
    resetConnectivity();
    resetViewedSync();
  });
  return dir;
};

const REPO = "octo/smoke";
const PR = 1;
const PR_ID = "PR_node1";

void test("new entries record owner incl. login", async (t) => {
  const store = useTempStateDir(t);
  const owner = { host: "github.com", userId: "U_alice", login: "alice" };

  const stored = addEntry(
    REPO,
    PR,
    PR_ID,
    { kind: "conversation", body: "hello offline" },
    owner,
    store,
  );

  assert.deepEqual(stored.owner, owner);

  const disk = loadOutbox(REPO, PR, store);
  assert.ok(disk);
  assert.equal(disk.entries.length, 1);
  assert.deepEqual(disk.entries[0]?.owner, owner);
});

void test("a queued comment an older purr copied to another server is not counted or sent here", async (t) => {
  const store = useTempStateDir(t);
  const owner = { host: "github.com", userId: "U_user1", login: "user1" };
  addEntry(REPO, PR, PR_ID, { kind: "conversation", body: "copied" }, owner, store);
  addEntry(REPO, PR, PR_ID, { kind: "conversation", body: "only here" }, owner, store);
  const queued = loadOutbox(REPO, PR, store)!;
  const entries = queued.entries.map((entry, i) =>
    i === 0 ? { ...entry, importedTo: "ghes.example.com" } : entry,
  );
  saveOutbox({ ...queued, entries }, store);
  assert.equal(outboxCount(store, onlySignedIn(owner)), 1);

  const sent: string[] = [];
  const deps = {
    addReviewComment: async () => {},
    addSingleComment: async () => {},
    replyToThread: async () => {},
    addConversationComment: async (_target: unknown, body: string) => {
      sent.push(body);
    },
  };
  const outcome = await replayOutbox(loadOutbox(REPO, PR, store)!, deps, owner, store);

  assert.deepEqual(outcome, { synced: 1, failed: 0, aborted: false });
  assert.deepEqual(sent, ["only here"]);
  assert.deepEqual(
    loadOutbox(REPO, PR, store)?.entries.map((entry) => entry.importedTo),
    ["ghes.example.com"],
  );
});

void test("a mixed outbox (own, foreign user 2, foreign user 3, legacy) replays only own and reports three held groups", async (t) => {
  const store = useTempStateDir(t);
  const ownOwner = { host: "github.com", userId: "U_user1", login: "user1" };
  const user2 = { host: "github.com", userId: "U_user2", login: "user2" };
  const user3 = { host: "github.com", userId: "U_user3", login: "user3" };

  addEntry(REPO, PR, PR_ID, { kind: "conversation", body: "own entry" }, ownOwner, store);
  const entryUser2 = addEntry(
    REPO,
    PR,
    PR_ID,
    { kind: "conversation", body: "user2 entry" },
    user2,
    store,
  );
  const entryUser3 = addEntry(
    REPO,
    PR,
    PR_ID,
    { kind: "conversation", body: "user3 entry" },
    user3,
    store,
  );
  const entryLegacy = addEntry(
    REPO,
    PR,
    PR_ID,
    { kind: "conversation", body: "legacy entry" },
    undefined,
    store,
  );

  const dispatched: string[] = [];
  const replayDeps = {
    addReviewComment: async () => {},
    addSingleComment: async () => {},
    replyToThread: async () => {},
    addConversationComment: async (_target: unknown, body: string) => {
      dispatched.push(body);
    },
  };

  const outcome = await replayOutbox(loadOutbox(REPO, PR, store)!, replayDeps, ownOwner, store);
  assert.deepEqual(outcome, { synced: 1, failed: 0, aborted: false });
  assert.deepEqual(dispatched, ["own entry"]);

  const remaining = loadOutbox(REPO, PR, store);
  assert.ok(remaining);
  assert.equal(remaining.entries.length, 3);
  assert.deepEqual(
    remaining.entries.map((e) => e.id),
    [entryUser2.id, entryUser3.id, entryLegacy.id],
  );

  const held = computeHeldOutbox(remaining, ownOwner, onlySignedIn(ownOwner));
  assert.equal(held.length, 3);
  assert.deepEqual(held[0], {
    owner: { login: "user2" },
    count: 1,
    entryIds: [entryUser2.id],
  });
  assert.deepEqual(held[1], {
    owner: { login: "user3" },
    count: 1,
    entryIds: [entryUser3.id],
  });
  assert.deepEqual(held[2], {
    owner: null,
    count: 1,
    entryIds: [entryLegacy.id],
  });
});

void test("adopting a foreign id → 409", async (t) => {
  const cloneDir = initRepo(t, "purr-adopt-409-");
  const { oid: baseOid } = commitFile(cloneDir, "file.txt", "base content\n", "base commit");
  const { oid: headOid } = commitFile(cloneDir, "file.txt", "base content\nmore\n", "head commit");

  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  const server = await startPrServer(t, {
    repoDir: cloneDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head commit" }],
    account,
  });
  setupReviewResponses(server.gh);

  const foreignOwner = { host: "github.com", userId: "U_user2", login: "user2" };
  const foreignEntry = addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "foreign comment" },
    foreignOwner,
    server.stateDirectory,
  );

  const res = await fetch(`${server.pr}/outbox/adopt`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": account.revision(),
    },
    body: JSON.stringify({ entryIds: [foreignEntry.id] }),
  });

  assert.equal(res.status, 409);
  const body: unknown = await res.json();
  assert.ok(isErrorCode(body));
  assert.equal(body.code, "outbox-conflict");

  // Nothing changed on disk
  const disk = loadOutbox("octo/smoke", 1, server.stateDirectory);
  assert.ok(disk);
  assert.equal(disk.entries.length, 1);
  assert.deepEqual(disk.entries[0]?.owner, foreignOwner);

  await server.close();
});

void test("adopting a mix of legacy and foreign ids → 409, legacy entries remain unowned", async (t) => {
  const cloneDir = initRepo(t, "purr-adopt-mixed-");
  const { oid: baseOid } = commitFile(cloneDir, "file.txt", "base content\n", "base commit");
  const { oid: headOid } = commitFile(cloneDir, "file.txt", "base content\nmore\n", "head commit");

  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  const server = await startPrServer(t, {
    repoDir: cloneDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head commit" }],
    account,
  });
  setupReviewResponses(server.gh);

  const legacyEntry = addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "legacy comment" },
    undefined,
    server.stateDirectory,
  );
  const foreignEntry = addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "foreign comment" },
    { host: "github.com", userId: "U_user2", login: "user2" },
    server.stateDirectory,
  );

  const res = await fetch(`${server.pr}/outbox/adopt`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": account.revision(),
    },
    body: JSON.stringify({ entryIds: [legacyEntry.id, foreignEntry.id] }),
  });

  assert.equal(res.status, 409);
  const body: unknown = await res.json();
  assert.ok(isErrorCode(body));
  assert.equal(body.code, "outbox-conflict");

  // Legacy entry remains unowned and foreign entry remains owned
  const disk = loadOutbox("octo/smoke", 1, server.stateDirectory);
  assert.ok(disk);
  assert.equal(disk.entries.length, 2);
  const legacyStored = disk.entries.find((e) => e.id === legacyEntry.id);
  assert.equal(legacyStored?.owner, undefined);

  await server.close();
});

void test("adopting legacy ids assigns owner and replays", async (t) => {
  const cloneDir = initRepo(t, "purr-adopt-legacy-");
  const { oid: baseOid } = commitFile(cloneDir, "file.txt", "base content\n", "base commit");
  const { oid: headOid } = commitFile(cloneDir, "file.txt", "base content\nmore\n", "head commit");

  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  const server = await startPrServer(t, {
    repoDir: cloneDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head commit" }],
    account,
  });
  setupReviewResponses(server.gh);

  const legacyEntry = addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "legacy comment to adopt" },
    undefined,
    server.stateDirectory,
  );

  assert.equal(legacyEntry.owner, undefined);

  const res = await fetch(`${server.pr}/outbox/adopt`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": account.revision(),
    },
    body: JSON.stringify({ entryIds: [legacyEntry.id] }),
  });

  assert.equal(res.status, 200);

  // Legacy entry was assigned owner and replayed (removed on successful replay)
  const disk = loadOutbox("octo/smoke", 1, server.stateDirectory);
  assert.equal(disk, null);

  await server.close();
});

void test("discard removes", async (t) => {
  const cloneDir = initRepo(t, "purr-discard-");
  const { oid: baseOid } = commitFile(cloneDir, "file.txt", "base content\n", "base commit");
  const { oid: headOid } = commitFile(cloneDir, "file.txt", "base content\nmore\n", "head commit");

  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  const server = await startPrServer(t, {
    repoDir: cloneDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head commit" }],
    account,
  });
  setupReviewResponses(server.gh);

  const entry = addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "to be discarded" },
    { host: "github.com", userId: "U_user2", login: "user2" },
    server.stateDirectory,
  );

  const res = await fetch(`${server.pr}/outbox/discard`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": account.revision(),
    },
    body: JSON.stringify({ entryIds: [entry.id] }),
  });

  assert.equal(res.status, 200);

  const disk = loadOutbox("octo/smoke", 1, server.stateDirectory);
  assert.equal(disk, null);

  await server.close();
});

void test("an entry from another host keeps its own pull request beside the first host's", async (t) => {
  const store = useTempStateDir(t);
  const hostAOwner = { host: "github.com", userId: "U_alice", login: "alice" };
  const hostBOwner = { host: "ghe.corp.internal", userId: "U_bob", login: "bob" };

  addEntry(
    REPO,
    PR,
    "PR_hostA_123",
    { kind: "conversation", body: "from host A" },
    hostAOwner,
    store,
  );
  addEntry(
    REPO,
    PR,
    "PR_hostB_999",
    { kind: "conversation", body: "from host B" },
    hostBOwner,
    store,
  );

  assert.deepEqual(
    loadOutbox(REPO, PR, store)?.entries.map((entry) => [
      entry.kind === "comment" ? entry.comment.body : entry.body,
      entry.changeId,
    ]),
    [
      ["from host A", "PR_hostA_123"],
      ["from host B", "PR_hostB_999"],
    ],
  );
});

void test("an owned entry is dispatched when the account transitions to signed-in as its owner, and a foreign entry is not", async (t) => {
  const cloneDir = initRepo(t, "purr-switch-replay-");
  const { oid: baseOid } = commitFile(cloneDir, "file.txt", "base content\n", "base commit");
  const { oid: headOid } = commitFile(cloneDir, "file.txt", "base content\nmore\n", "head commit");

  // Account initially signed in as user2
  const gh = fakeGitHub(t);
  const account = gh.account;
  await account.switchUser("token_user2", { id: "U_user2", login: "user2" });
  await account.lease();

  const server = await startPrServer(t, {
    repoDir: cloneDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head commit" }],
    account,
    gh,
  });
  setupReviewResponses(server.gh);

  // Queue two entries: one owned by user1, one owned by user2
  const user1Owner = { host: "github.com", userId: "U_user1", login: "user1" };
  const user2Owner = { host: "github.com", userId: "U_user2", login: "user2" };

  addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "user1 comment" },
    user1Owner,
    server.stateDirectory,
  );
  addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "user2 comment" },
    user2Owner,
    server.stateDirectory,
  );

  // Switch account to user1: user1's entry should replay, user2's should remain held
  await account.switchUser("token_user1", { id: "U_user1", login: "user1" });
  account.advance(120_000); // trigger TTL check on next lease/poll
  await account.lease();

  // Allow server onChange and replay to run
  for (let i = 0; i < 50; i++) {
    const currentOutbox = loadOutbox("octo/smoke", 1, server.stateDirectory);
    if (currentOutbox && currentOutbox.entries.length === 1) break;
    await new Promise((r) => setTimeout(r, 10));
  }

  const disk = loadOutbox("octo/smoke", 1, server.stateDirectory);
  assert.ok(disk);
  assert.equal(disk.entries.length, 1);
  assert.deepEqual(disk.entries[0]?.owner, user2Owner, "user2's entry must remain in outbox");

  await server.close();
});

void test("reconnect replay: offline draft owned by A is held when reconnect discovers B", async (t) => {
  const dir = tmpDir(t, "purr-reconnect-replay-");
  const prev = process.env.PURR_STATE_DIR;
  const prevCache = process.env.PURR_CACHE_DIR;
  process.env.PURR_STATE_DIR = join(dir, "state");
  process.env.PURR_CACHE_DIR = join(dir, "cache");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
    process.env.PURR_CACHE_DIR = prevCache;
    resetReplayForTests();
    resetConnectivity();
    resetViewedSync();
  });

  const gh = fakeGitHub(t);
  await gh.account.ready;
  gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());

  const stateA = gh.account.state();
  if (stateA.kind !== "signed-in") throw new Error("setup failed: account not signed in");
  const principalA = stateA.principal;

  // Add an offline draft owned by A
  addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "A private draft" },
    principalA,
    stateDir(),
  );

  gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C" } } } } }),
  );

  // Credential source changes to B and TTL expires while offline
  await gh.account.switchUser("fake-B", { id: "U_B", login: "B" });
  gh.account.advance(60_001);

  // Network recovers, triggering runReplay()
  gh.connectivity.reportGitHubSuccess();

  // Allow replay loop to run
  await new Promise((r) => setTimeout(r, 100));

  // No mutation dispatched under B, and A's entry remains on disk
  // REST requests (the reach refresh two identities start, PR 4c) carry no body.
  const addCommentRequests = gh
    .requests()
    .filter((x) => x.body !== undefined && JSON.stringify(x.body).includes("addComment"));
  assert.equal(
    addCommentRequests.length,
    0,
    "A-owned entry must not be dispatched under B credentials",
  );
  const outboxOnDisk = loadOutbox("octo/smoke", 1, stateDir());
  assert.ok(outboxOnDisk);
  assert.equal(outboxOnDisk.entries.length, 1, "A's entry must remain in outbox");
  assert.deepEqual(outboxOnDisk.entries[0]?.owner, principalA);
});
