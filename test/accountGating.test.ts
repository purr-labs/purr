import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { AccountChangedError, createAccount } from "../src/account/account.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { createPoller } from "../src/poller.ts";
import { createViewedSync } from "../src/viewedSync.ts";
import { createDeepener, type DeepenSpawn } from "../src/deepen.ts";
import { createGitHub } from "../src/github.ts";
import { createDisposerScope } from "../src/cache.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { createInMemorySecretStore, ghIdentity } from "./helpers/accountFakes.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { addEntry, loadOutbox, resetReplayForTests } from "../src/outbox.ts";
import { createConnectivity, resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { initEmptyClone } from "./helpers/scratchRemote.ts";
import { viewedTarget } from "./helpers/viewedTarget.ts";

const useTempStateDir = (t: TestContext): string => {
  const dir = tmpDir(t, "purr-account-gating-");
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    process.env.PURR_STATE_DIR = previous;
    resetReplayForTests();
    resetConnectivity();
  });
  return dir;
};

void test("signed-out → pollers issue no requests", async () => {
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => {
      throw new Error("should not be called");
    },
    fingerprints: { get: () => null, set: () => {} },
    now: () => Date.now(),
  });
  await account.ready;
  assert.equal(account.state().kind, "signed-out");

  let fetchStatusCalls = 0;
  let fetchQueueStatusCalls = 0;
  const ref = { owner: "octo", repo: "smoke", number: 1 };

  const poller = createPoller({
    account,
    fetchStatus: async () => {
      fetchStatusCalls++;
      return { headOid: "111", updatedAt: "2026-10-18T00:00:00Z" };
    },
    fetchQueueStatus: async () => {
      fetchQueueStatusCalls++;
      return new Map();
    },
  });

  poller.track(ref, { headOid: "111", updatedAt: "2026-10-18T00:00:00Z" });

  await poller.pollNow(ref);
  const headOid = await poller.currentHeadOid(ref);

  assert.equal(fetchStatusCalls, 0, "poller must issue no fetchStatus requests while signed-out");
  assert.equal(
    fetchQueueStatusCalls,
    0,
    "poller must issue no fetchQueueStatus requests while signed-out",
  );
  assert.equal(headOid, "111");

  poller.stop();
});

void test("unverified → reads run, writes wait", async (t) => {
  const deepenDir = tmpDir(t, "purr-deepen-dir-");
  initEmptyClone(deepenDir, "octo/smoke");
  let resolveViewer!: (v: { id: string; login: string }) => void;
  const viewerPromise = new Promise<{ id: string; login: string }>((r) => {
    resolveViewer = r;
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => "token_candidate",
    fetchViewer: async () => viewerPromise,
    fingerprints: { get: () => null, set: () => {} },
    now: () => Date.now(),
  });

  // Start initialization; will enter "unverified" because token is unknown and fetchViewer is pending
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(account.state().kind, "unverified");

  // 1. Reads run: poller is a read service, it runs while unverified
  let pollCalls = 0;
  const poller = createPoller({
    account,
    fetchStatus: async () => {
      pollCalls++;
      return { headOid: "222", updatedAt: "2026-10-18T01:00:00Z" };
    },
  });
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  poller.track(ref, { headOid: "111", updatedAt: "2026-10-18T00:00:00Z" });
  await poller.pollNow(ref);
  assert.equal(pollCalls, 1, "reads must run while unverified");
  poller.stop();

  // 2. Writes wait: viewedSync writes and deepen fetches wait on account.whenWritable()
  let pushed = false;
  const vs = createViewedSync({ owns: () => true, account });

  const pushPromise = vs.pushViewedChanges(
    "octo/smoke#1",
    viewedTarget("PR_1"),
    [{ path: "a.ts", reviewed: true }],
    async () => {
      pushed = true;
    },
  );

  let deepenSpawned = false;
  const fakeSpawn: DeepenSpawn = () => {
    deepenSpawned = true;
    return {
      done: Promise.resolve({ status: 0, signal: null, stderr: "" }),
      kill: () => {},
    };
  };
  const ghClient = createGitHub({
    http: async () => ({
      status: 200,
      headers: new Headers(),
      body: "{}",
      generation: 1,
      authFingerprint: null,
    }),
    account,
    connectivity: createConnectivity(),
    scope: createDisposerScope(),
  });
  const deepener = createDeepener({
    github: ghClient,
    scope: createDisposerScope(),
    spawn: fakeSpawn,
    isShallow: () => true,
    commitsLocal: () => 1,
    shallowRoots: () => new Set(["root1"]),
    scale: async () => ({ commits: 10, bytes: 1000 }),
  });

  void deepener.ensure(deepenDir, "octo/smoke");

  // Allow microtasks to run
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pushed, false, "viewedSync write must wait while account is unverified");
  assert.equal(deepenSpawned, false, "deepen fetch must wait while account is unverified");

  // Settle verification to signed-in
  resolveViewer({ id: "U_verified", login: "verified_user" });
  await account.ready;
  assert.equal(account.state().kind, "signed-in");

  await pushPromise;
  assert.equal(pushed, true, "viewedSync write must complete once account is writable");

  for (let i = 0; i < 50; i++) {
    if (deepenSpawned) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(deepenSpawned, true, "deepen fetch must spawn once account is writable");

  deepener.stopAll();
  vs.stop();
});

void test("a 401 never triggers replay", async (t) => {
  const store = useTempStateDir(t);
  const gh = fakeGitHub(t);
  const account = gh.account;
  const owner = { host: "github.com", userId: "U_octocat", login: "octocat" };

  addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "queued offline comment" },
    owner,
    store,
  );

  // Start in offline state so outbox is queued and not replayed at startup
  gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  assert.equal(gh.connectivity.isOnline(), false);

  // Engine responds with 401 to GraphQL requests
  gh.respondAlways(
    "user(login:",
    JSON.stringify({
      message: "Bad credentials",
    }),
  );
  const server = await startServer({
    port: 0,
    github: gh.github,
    account,
    connectivity: gh.connectivity,
  });

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  // A request occurs that gets a 401 from GitHub (proving reachability)
  gh.engine.respondAlways("user(login:", {
    status: 401,
    headers: {},
    body: JSON.stringify({ message: "Bad credentials" }),
  });
  await gh.github.getUserProfile("alice").catch(() => {});

  // 401 proved reachability so connectivity flipped online
  assert.equal(gh.connectivity.isOnline(), true);

  // Observable evidence: account is signed-out after the 401
  assert.equal(account.state().kind, "signed-out");

  // Observable evidence: engine recorded NO mutation request
  const mutationRequests = gh.engine
    .requests()
    .filter(
      (r) => r.method !== "GET" && typeof r.body === "string" && !r.body.includes("user(login:"),
    );
  assert.equal(
    mutationRequests.length,
    0,
    "no replay mutation request must have been issued to GitHub",
  );

  // Observable evidence: outbox entry still exists on disk with no syncError
  const disk = loadOutbox("octo/smoke", 1, store);
  assert.ok(disk, "outbox entry must still exist on disk");
  assert.equal(disk.entries.length, 1);
  assert.equal(disk.entries[0]?.syncError, undefined, "outbox entry must have no syncError");
});

void test("viewedSync.drive drops intent when switched to a different principal across unverified", async () => {
  let resolveViewerB!: (v: { id: string; login: string }) => void;
  const viewerBPromise = new Promise<{ id: string; login: string }>((r) => {
    resolveViewerB = r;
  });
  let viewerBCalls = 0;
  const secrets = createInMemorySecretStore();
  secrets.data.set("github.com:U_user_b", "token_b");
  const settings = createInMemorySettingsStore({
    mode: { source: "gh" },
    activeUserId: "U_user_a",
    identities: [
      ghIdentity("user_a"),
      { userId: "U_user_b", login: "user_b", source: "token", confirmed: true, addedAt: "1" },
    ],
  });

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => "token_a",
    fetchViewer: async (lease) => {
      const token = lease.authorize("https://api.github.com/graphql");
      if (token === "token_a") return { id: "U_user_a", login: "user_a" };
      viewerBCalls++;
      // Offline while user_a disconnects; GitHub answers later.
      if (viewerBCalls === 1) throw new GitHubNetworkError("network down");
      return viewerBPromise;
    },
    fingerprints: { get: () => null, set: () => {} },
    settings,
    secrets,
    now: () => 1_000_000,
  });

  await account.ready;
  assert.equal(account.state().kind, "signed-in");

  let pushed = false;
  const vs = createViewedSync({ owns: () => true, account });

  // Disconnecting user_a while offline: user_b becomes active, unverified
  await account.removeIdentity("U_user_a");
  assert.equal(account.state().kind, "unverified");
  const leasePromise = account.lease();

  // Queue intent while unverified (captures lastKnownPrincipal = user_a)
  void vs.pushViewedChanges(
    "octo/smoke#1",
    viewedTarget("PR_1"),
    [{ path: "a.ts", reviewed: true }],
    async () => {
      pushed = true;
    },
  );

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pushed, false, "drive must park on whenWritable while unverified");

  // Settle verification to User B
  resolveViewerB({ id: "U_user_b", login: "user_b" });
  await leasePromise;
  assert.equal(account.state().kind, "signed-in");
  assert.equal(account.lastKnownPrincipal()?.login, "user_b");

  // Allow microtasks/drive loop to run after await whenWritable
  await new Promise((r) => setTimeout(r, 20));

  // User A's intent must be dropped, NOT pushed under User B
  assert.equal(pushed, false, "User A's intent must not be pushed under User B");
  assert.equal(vs.syncStatus("octo/smoke#1").pending.length, 0);

  vs.stop();
});

void test("deepen waits while signed out (no anonymous fetch); resumes on sign-in", async (t) => {
  const deepenDir = tmpDir(t, "purr-deepen-signed-out-");
  initEmptyClone(deepenDir, "octo/smoke");
  let activeToken: string | null = null;
  const activeViewer = { id: "U_signed_in", login: "signed_in_user" };
  let currentTime = 1_000_000;

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => activeToken,
    fetchViewer: async () => activeViewer,
    fingerprints: { get: () => null, set: () => {} },
    now: () => currentTime,
  });

  await account.ready;
  assert.equal(account.state().kind, "signed-out");

  let deepenSpawned = false;
  const fakeSpawn: DeepenSpawn = () => {
    deepenSpawned = true;
    return {
      done: Promise.resolve({ status: 0, signal: null, stderr: "" }),
      kill: () => {},
    };
  };

  const ghClient = createGitHub({
    http: async () => ({
      status: 200,
      headers: new Headers(),
      body: "{}",
      generation: 1,
      authFingerprint: null,
    }),
    account,
    connectivity: createConnectivity(),
    scope: createDisposerScope(),
  });
  const deepener = createDeepener({
    github: ghClient,
    scope: createDisposerScope(),
    spawn: fakeSpawn,
    isShallow: () => true,
    commitsLocal: () => 1,
    shallowRoots: () => new Set(["root1"]),
    scale: async () => ({ commits: 10, bytes: 1000 }),
  });

  void deepener.ensure(deepenDir, "octo/smoke");

  // Wait while signed out
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(deepenSpawned, false, "deepen must not spawn any fetch while signed out");

  // Sign in
  activeToken = "token_signed_in";
  currentTime += 100_000;
  await account.lease();
  assert.equal(account.state().kind, "signed-in");

  // Deepen resumes and spawns
  for (let i = 0; i < 50; i++) {
    if (deepenSpawned) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(deepenSpawned, true, "deepen fetch must spawn once account is signed-in");

  deepener.stopAll();
});

void test("viewedSync.stop() drops queued waiters whose promises never settle — make stop() settle (reject with AccountChangedError) every pending waiter and batchDone", async () => {
  const vs = createViewedSync({ owns: () => true });

  // 1. Queue a debounced batch whose batchDone is pending
  let batchError: unknown = null;
  const batchPromise = vs.queueViewedChanges(
    "octo/smoke#1",
    viewedTarget("PR_1"),
    [{ path: "a.ts", reviewed: true }],
    {
      admit: () => () => {},
      sessionHeadOid: "111",
      fetchHeadOid: async () => "111",
      debounceMs: 5000,
    },
  );

  void batchPromise.catch((err: unknown) => {
    batchError = err;
  });

  // 2. Queue push waiters when concurrency (3) is exceeded
  let waiterError: unknown = null;
  let unblockSlowPush!: () => void;
  const slowPush = new Promise<void>((r) => {
    unblockSlowPush = r;
  });

  void vs.pushViewedChanges(
    "octo/smoke#1",
    viewedTarget("PR_1"),
    [{ path: "f1.ts", reviewed: true }],
    async () => slowPush,
  );
  void vs.pushViewedChanges(
    "octo/smoke#1",
    viewedTarget("PR_1"),
    [{ path: "f2.ts", reviewed: true }],
    async () => slowPush,
  );
  void vs.pushViewedChanges(
    "octo/smoke#1",
    viewedTarget("PR_1"),
    [{ path: "f3.ts", reviewed: true }],
    async () => slowPush,
  );
  const p4 = vs.pushViewedChanges(
    "octo/smoke#1",
    viewedTarget("PR_1"),
    [{ path: "f4.ts", reviewed: true }],
    async () => slowPush,
  );

  void p4.catch((err: unknown) => {
    waiterError = err;
  });

  await new Promise((r) => setTimeout(r, 10));

  // Now stop() while batch and push waiter are queued
  vs.stop();

  await new Promise((r) => setTimeout(r, 10));

  assert.ok(
    batchError instanceof AccountChangedError,
    "batchDone promise must reject with AccountChangedError on stop()",
  );
  assert.ok(
    waiterError instanceof AccountChangedError,
    "queued push waiter must reject with AccountChangedError on stop()",
  );

  unblockSlowPush?.();
});
