import { test, type TestContext } from "node:test";
import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import assert from "node:assert/strict";
import { rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startPrServer, initRepo, commitFile } from "./helpers/prServer.ts";
import { startServer } from "../src/server.ts";
import * as sessionCache from "../src/sessionCache.ts";
import { LocalCopyGoneError, createSessionManager } from "../src/sessions.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import type { SessionPayload } from "@purr/api-types";
import { testOwners, testLedger, emptyReviewState } from "./helpers/ledger.ts";
import type { GitHubSession } from "../src/review.ts";
import { createDisposerScope } from "../src/cache.ts";
import type { PrRef } from "../src/sessions.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";

/** A PR's route prefix on github.com, named by its locator as the client names it. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

const fakeSession = (
  ref: PrRef,
  ledger = testLedger(emptyReviewState()),
  scope = createDisposerScope(),
): GitHubSession => {
  const account = fakeAccount();
  return {
    snapshotId: "snapshot-test",
    repo: `${ref.owner}/${ref.repo}`,
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      number: ref.number,
      commits: [],
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      files: [],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    head: "head",
    base: "base",
    state: ledger.state,
    ledger,
    dir: "/tmp/fake",
    owner: { scope, account },
    account,
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };
};

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const setupTestRepo = (t: TestContext) => {
  const repoDir = initRepo(t, "purr-local-copy-gone-");
  const base = commitFile(repoDir, "file.txt", "base content\n", "base commit");
  const c1 = commitFile(repoDir, "file.txt", "changed content\n", "pr commit 1");
  return {
    repoDir,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "pr commit 1" }],
  };
};

void test("isGone is checked before any cache hit", async () => {
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  const dummySession = fakeSession(ref);
  const manager = createSessionManager(
    async (_r, ledger) => {
      dummySession.ledger = ledger;
      dummySession.state = ledger.state;
      return dummySession;
    },
    {
      load: (_r, ledger) => {
        dummySession.ledger = ledger;
        dummySession.state = ledger.state;
        return { outcome: "restored", session: dummySession, viewerStale: false };
      },
    },
    testOwners().forHost("github.com"),
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      scope: createDisposerScope(),
    },
  );

  // 1. Open succeeds and caches in memory
  const entry = await manager.open(ref);
  assert.equal(entry.session, dummySession);

  // 2. Mark gone
  manager.markGone(ref);
  assert.equal(manager.isGone(ref), true);

  // 3. Next open throws LocalCopyGoneError before any cache hit
  await assert.rejects(() => manager.open(ref), LocalCopyGoneError);
});

void test("clone removed while a session is open: the next diff answers local-copy-gone and no rebuild runs", async (t) => {
  const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
  const prServer = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    sessionCache: true,
    cacheDirectory: tmpDir(t, "purr-cache-"),
  });

  // 1. Open the session — live session holding repoDir
  const sessionRes = await fetch(`${prServer.pr}/session`);
  assert.equal(sessionRes.status, 200);
  const sessionBody = await json<SessionPayload>(sessionRes);
  assert.equal(sessionBody.pr.number, 1);

  // 2. Remove the clone directory out from under the running session
  rmSync(repoDir, { recursive: true, force: true });

  // 3. Next diff must answer 503 local-copy-gone and no rebuild runs
  const callsBefore = prServer.gh.requests().length;
  const diffRes = await fetch(`${prServer.pr}/diff?path=file.txt`);
  assert.equal(diffRes.status, 503);
  const diffBody = await json<{ error: string; code: string }>(diffRes);
  assert.equal(diffBody.code, "local-copy-gone");
  assert.equal(diffBody.error, "purr's local copy of this PR is gone");
  assert.equal(
    prServer.gh.requests().length,
    callsBefore,
    "no rebuild must run when clone is removed",
  );

  // 4. Subsequent session route also answers local-copy-gone with no rebuild
  const nextSessionRes = await fetch(`${prServer.pr}/session`);
  assert.equal(nextSessionRes.status, 503);
  const nextSessionBody = await json<{ error: string; code: string }>(nextSessionRes);
  assert.equal(nextSessionBody.code, "local-copy-gone");
  assert.equal(
    prServer.gh.requests().length,
    callsBefore,
    "subsequent open checks isGone and does not rebuild",
  );
});

void test("restart with a saved session whose clone is gone: local-copy-gone, online and offline", async (t) => {
  const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
  const prServer = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    sessionCache: true,
    cacheDirectory: tmpDir(t, "purr-cache-"),
  });

  // Save session file
  const sessionRes = await fetch(`${prServer.pr}/session`);
  assert.equal(sessionRes.status, 200);

  // Remove clone directory to simulate clone vanished before restart
  rmSync(repoDir, { recursive: true, force: true });

  // Close server
  await prServer.close();

  // Restart server directly pointing at the existing state and cache dirs
  process.env.PURR_CACHE_DIR = prServer.cacheDirectory;
  process.env.PURR_STATE_DIR = prServer.stateDirectory;
  const restartedOnline = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: prServer.gh.github,
    connectivity: prServer.gh.connectivity,
    sessionCache: true,
  });
  t.after(() => restartedOnline.close());
  const addr = restartedOnline.address();
  assert.ok(addr && typeof addr !== "string");
  const prUrl = `http://127.0.0.1:${addr.port}${prRoute("octo", "smoke", 1)}`;

  // Online: local-copy-gone, no rebuild
  const onlineCallsBefore = prServer.gh.requests().length;
  const onlineRes = await fetch(`${prUrl}/session`);
  assert.equal(onlineRes.status, 503);
  const onlineBody = await json<{ error: string; code: string }>(onlineRes);
  assert.equal(onlineBody.code, "local-copy-gone");
  assert.equal(prServer.gh.requests().length, onlineCallsBefore, "no rebuild online");

  // Offline: local-copy-gone, no rebuild
  prServer.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  assert.equal(prServer.gh.connectivity.isOnline(), false);
  const offlineRes = await fetch(`${prUrl}/session`);
  assert.equal(offlineRes.status, 503);
  const offlineBody = await json<{ error: string; code: string }>(offlineRes);
  assert.equal(offlineBody.code, "local-copy-gone");
  assert.equal(prServer.gh.requests().length, onlineCallsBefore, "no rebuild offline");
});

void test("restart with a saved session whose head or base is missing, whose file is malformed, whose origin differs, or whose merge commits cannot be warmed: local-copy-gone", async (t) => {
  // 1. Missing head commit
  {
    const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
    const prServer = await startPrServer(t, {
      repoDir,
      baseOid,
      headOid,
      commits,
      sessionCache: true,
      cacheDirectory: tmpDir(t, "purr-cache-"),
    });
    const sRes = await fetch(`${prServer.pr}/session`);
    assert.equal(sRes.status, 200);
    await prServer.close();

    const cacheFile = sessionCache.sessionCacheFile(prServer.ref, "github.com");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const cachedData = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, unknown>;
    cachedData.head = "0123456789abcdef0123456789abcdef01234567";
    writeFileSync(cacheFile, JSON.stringify(cachedData, null, 2));

    process.env.PURR_CACHE_DIR = prServer.cacheDirectory;
    process.env.PURR_STATE_DIR = prServer.stateDirectory;
    const restarted = await startServer({
      initial: null,
      port: 0,
      open: false,
      github: prServer.gh.github,
      connectivity: prServer.gh.connectivity,
      sessionCache: true,
    });
    t.after(() => restarted.close());
    const addr = restarted.address();
    assert.ok(addr && typeof addr !== "string");
    const res = await fetch(`http://127.0.0.1:${addr.port}${prRoute("octo", "smoke", 1)}/session`);
    assert.equal(res.status, 503);
    const body = await json<{ code: string }>(res);
    assert.equal(body.code, "local-copy-gone");
    await new Promise<void>((resolve) => restarted.close(() => resolve()));
  }

  // 2. Missing base commit
  {
    const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
    const prServer = await startPrServer(t, {
      repoDir,
      baseOid,
      headOid,
      commits,
      sessionCache: true,
      cacheDirectory: tmpDir(t, "purr-cache-"),
    });
    const sRes = await fetch(`${prServer.pr}/session`);
    assert.equal(sRes.status, 200);
    await prServer.close();

    const cacheFile = sessionCache.sessionCacheFile(prServer.ref, "github.com");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const cachedData = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, unknown>;
    cachedData.base = "0123456789abcdef0123456789abcdef01234567";
    writeFileSync(cacheFile, JSON.stringify(cachedData, null, 2));

    process.env.PURR_CACHE_DIR = prServer.cacheDirectory;
    process.env.PURR_STATE_DIR = prServer.stateDirectory;
    const restarted = await startServer({
      initial: null,
      port: 0,
      open: false,
      github: prServer.gh.github,
      connectivity: prServer.gh.connectivity,
      sessionCache: true,
    });
    t.after(() => restarted.close());
    const addr = restarted.address();
    assert.ok(addr && typeof addr !== "string");
    const res = await fetch(`http://127.0.0.1:${addr.port}${prRoute("octo", "smoke", 1)}/session`);
    assert.equal(res.status, 503);
    const body = await json<{ code: string }>(res);
    assert.equal(body.code, "local-copy-gone");
    await new Promise<void>((resolve) => restarted.close(() => resolve()));
  }

  // 3. Malformed session file
  {
    const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
    const prServer = await startPrServer(t, {
      repoDir,
      baseOid,
      headOid,
      commits,
      sessionCache: true,
      cacheDirectory: tmpDir(t, "purr-cache-"),
    });
    const sRes = await fetch(`${prServer.pr}/session`);
    assert.equal(sRes.status, 200);
    await prServer.close();

    const cacheFile = sessionCache.sessionCacheFile(prServer.ref, "github.com");
    writeFileSync(cacheFile, "{ corrupted json !");

    process.env.PURR_CACHE_DIR = prServer.cacheDirectory;
    process.env.PURR_STATE_DIR = prServer.stateDirectory;
    const restarted = await startServer({
      initial: null,
      port: 0,
      open: false,
      github: prServer.gh.github,
      connectivity: prServer.gh.connectivity,
      sessionCache: true,
    });
    t.after(() => restarted.close());
    const addr = restarted.address();
    assert.ok(addr && typeof addr !== "string");
    const res = await fetch(`http://127.0.0.1:${addr.port}${prRoute("octo", "smoke", 1)}/session`);
    assert.equal(res.status, 503);
    const body = await json<{ code: string }>(res);
    assert.equal(body.code, "local-copy-gone");
    await new Promise<void>((resolve) => restarted.close(() => resolve()));
  }

  // 4. Origin differs
  {
    const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
    const prServer = await startPrServer(t, {
      repoDir,
      baseOid,
      headOid,
      commits,
      sessionCache: true,
      cacheDirectory: tmpDir(t, "purr-cache-"),
    });
    const sRes = await fetch(`${prServer.pr}/session`);
    assert.equal(sRes.status, 200);
    await prServer.close();

    const cacheFile = sessionCache.sessionCacheFile(prServer.ref, "github.com");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const cachedData = {
      version: sessionCache.CACHE_VERSION,
      cachedAt: new Date().toISOString(),
      snapshotId: "snap-1",
      repo: "other/repo",
      pr: { id: "pr_1", number: 1, commits: [{ oid: headOid, messageHeadline: "pr commit 1" }] },
      head: headOid,
      base: baseOid,
      dir: repoDir,
    };
    writeFileSync(cacheFile, JSON.stringify(cachedData, null, 2));

    process.env.PURR_CACHE_DIR = prServer.cacheDirectory;
    process.env.PURR_STATE_DIR = prServer.stateDirectory;
    const restarted = await startServer({
      initial: null,
      port: 0,
      open: false,
      github: prServer.gh.github,
      connectivity: prServer.gh.connectivity,
      sessionCache: true,
    });
    t.after(() => restarted.close());
    const addr = restarted.address();
    assert.ok(addr && typeof addr !== "string");
    const res = await fetch(`http://127.0.0.1:${addr.port}${prRoute("octo", "smoke", 1)}/session`);
    assert.equal(res.status, 503);
    const body = await json<{ code: string }>(res);
    assert.equal(body.code, "local-copy-gone");
    await new Promise<void>((resolve) => restarted.close(() => resolve()));
  }

  // 5. Merge commits cannot be warmed
  {
    const ref = { owner: "octo", repo: "smoke", number: 1 };
    const dummySession: GitHubSession = fakeSession(ref);
    let openCount = 0;
    const manager = createSessionManager(
      async (_r, ledger) => {
        openCount++;
        dummySession.ledger = ledger;
        dummySession.state = ledger.state;
        return dummySession;
      },
      {
        load: (_r, ledger) => {
          dummySession.ledger = ledger;
          dummySession.state = ledger.state;
          return { outcome: "restored", session: dummySession, viewerStale: false };
        },
      },
      testOwners().forHost("github.com"),
      {
        capabilities: PROVIDER_COLUMNS.github,
        youLogins: () => undefined,
        scope: createDisposerScope(),
        warmMergeCommits: () => {
          throw new Error("warming failed");
        },
      },
    );

    await assert.rejects(
      () => manager.open(ref),
      (err) => err instanceof LocalCopyGoneError && err.reason === "merge-commits",
    );
    assert.equal(manager.isGone(ref), true);
    assert.equal(openCount, 0, "no openFn ran");
  }

  // 6. Account change during restore warming propagates and is NOT classified as local-copy-gone
  {
    const { AccountChangedError } = await import("../src/account/account.ts");
    const scope = createDisposerScope();
    t.after(() => scope.dispose());
    const ref = { owner: "octo", repo: "smoke", number: 1 };
    const session = fakeSession(ref, undefined, scope);
    const err = new AccountChangedError();
    const manager = createSessionManager(
      async () => {
        throw new Error("must not fresh build");
      },
      {
        load: (_r, ledger) => {
          session.ledger = ledger;
          session.state = ledger.state;
          return { outcome: "restored", session, viewerStale: false };
        },
      },
      testOwners().forHost("github.com"),
      {
        capabilities: PROVIDER_COLUMNS.github,
        youLogins: () => undefined,
        scope,
        warmMergeCommits: async () => {
          throw err;
        },
      },
    );

    await assert.rejects(manager.open(ref), (e) => e === err);
    assert.equal(manager.isGone(ref), false, "account change must not mark PR gone");
  }
});

void test("a principal mismatch still behaves exactly as today in this commit", async (t) => {
  const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
  const { fakeGitHub } = await import("./helpers/fakeGitHub.ts");
  const accountUser1 = fakeAccount({ login: "user1", userId: "U_user1" });
  await accountUser1.ready;
  const gh1 = fakeGitHub(t);
  gh1.github.account = accountUser1;

  const prServer = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    account: accountUser1,
    gh: gh1,
    sessionCache: true,
    cacheDirectory: tmpDir(t, "purr-cache-"),
  });

  // Build and save session under user1
  const sRes = await fetch(`${prServer.pr}/session`);
  assert.equal(sRes.status, 200);
  await prServer.close();

  const viewerFile = join(
    prServer.cacheDirectory,
    "sessions",
    `octo__smoke__1.viewer.${Buffer.from("U_user1").toString("base64url")}.json`,
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const viewerBefore = JSON.parse(readFileSync(viewerFile, "utf8")) as Record<string, unknown>;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  assert.equal((viewerBefore.principal as Record<string, unknown> | undefined)?.userId, "U_user1");

  // Restart under user2 with a real GitHub client carrying user2's account
  const accountUser2 = fakeAccount({ login: "user2", userId: "U_user2" });
  await accountUser2.ready;
  const gh2 = fakeGitHub(t);
  gh2.github.account = accountUser2;

  process.env.PURR_CACHE_DIR = prServer.cacheDirectory;
  process.env.PURR_STATE_DIR = prServer.stateDirectory;
  let freshBuilds = 0;
  const restarted = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh2.github,
    connectivity: gh2.connectivity,
    account: accountUser2,
    sessionCache: true,
    openFn: async (ref, ledger) => {
      freshBuilds++;
      const s = fakeSession(ref, ledger);
      s.account = accountUser2;
      s.dir = repoDir;
      s.base = baseOid;
      s.head = headOid;
      s.pr.commits = [{ oid: headOid }];
      return s;
    },
  });
  t.after(() => restarted.close());
  const addr = restarted.address();
  assert.ok(addr && typeof addr !== "string");

  // Principal mismatch restores the saved session with viewerStale: true, without a fresh build!
  const res = await fetch(`http://127.0.0.1:${addr.port}${prRoute("octo", "smoke", 1)}/session`);
  assert.equal(res.status, 200, "principal mismatch restores without asking");
  assert.equal(
    freshBuilds,
    0,
    "no fresh build occurred for mismatched account; restored from cache",
  );
});

void test("mismatch with missing clone marks gone and preserves old file", async (t) => {
  const fs = await import("node:fs");
  const { fakeGitHub } = await import("./helpers/fakeGitHub.ts");
  const gh = fakeGitHub(t, { login: "bob" });
  await gh.account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const ref = { owner: "o", repo: "r", number: 1 };
  const root = tmpDir(t, "mismatch-file-");
  const deps: sessionCache.SessionCacheDeps = {
    cacheDir: () => root,
    existsSync: fs.existsSync,
    readFileSync: (p) => fs.readFileSync(p, "utf8"),
    writeFileSync: fs.writeFileSync,
    renameSync: fs.renameSync,
    unlinkSync: fs.unlinkSync,
    mkdirSync: fs.mkdirSync,
    readdirSync: fs.readdirSync,
    remoteRepoOf: async () => "o/r",
    hasCommit: async () => true,
    owner: { scope, account: gh.account },
  };
  const file = sessionCache.sessionCacheFile(ref, "github.com", deps);
  fs.mkdirSync(join(root, "sessions"), { recursive: true });
  const saved = {
    version: 2,
    cachedAt: "old",
    repo: "o/r",
    pr: { number: 1 },
    head: "oldhead",
    base: "oldbase",
    dir: "/nonexistent",
    principal: { host: "github.com", userId: "U_alice" },
    snapshotId: "old-snapshot",
    reviewPayload: { old: true },
  };
  fs.writeFileSync(file, JSON.stringify(saved));
  let builds = 0;
  let deletes = 0;
  const manager = createSessionManager(
    async () => {
      builds++;
      throw new Error("fresh failed");
    },
    {
      load: (r, l) => sessionCache.loadSession(r, l, gh.account, deps),
      delete: () => {
        deletes++;
      },
    },
    testOwners().forHost("github.com"),
    { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, github: gh.github, scope },
  );
  await assert.rejects(manager.open(ref), LocalCopyGoneError);
  assert.equal(builds, 0);
  assert.equal(deletes, 0);
  assert.equal(manager.isGone(ref), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), saved);
});

void test("POST refresh through the real HTTP route on a local-copy-gone PR rebuilds once at the current state, clears the mark, and answers the usual session payload", async (t) => {
  const cfg = setupTestRepo(t);
  const remote = join(cfg.repoDir, "../github.com/octo/smoke.git");
  const srv = await startPrServer(t, {
    ...cfg,
    cloneRemoteUrl: () => remote,
    sessionCache: true,
    cacheDirectory: tmpDir(t, "refresh-real-clone-"),
  });

  const sessionRes = await fetch(`${srv.pr}/session`);
  assert.equal(sessionRes.status, 200);

  const { sessionsOf } = await import("../src/server.ts");
  const old = sessionsOf(srv.server)!.peek(srv.ref)!;
  // Actually remove the clone directory without manually recreating it
  rmSync(old.dir, { recursive: true, force: true });

  const failed = await fetch(`${srv.pr}/diff?path=file.txt`);
  assert.equal(failed.status, 503);
  const failedBody = await json<{ code: string }>(failed);
  assert.equal(failedBody.code, "local-copy-gone");

  srv.answerOpen();
  const response = await fetch(`${srv.pr}/refresh`, { method: "POST" });
  const body = await json<SessionPayload>(response);
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(sessionsOf(srv.server)!.isGone(srv.ref), false);
  assert.notEqual(body.snapshotId, old.snapshotId);

  // The mark was cleared: subsequent GET session succeeds
  const nextRes = await fetch(`${srv.pr}/session`);
  assert.equal(nextRes.status, 200);
  const nextBody = await json<SessionPayload>(nextRes);
  assert.equal(nextBody.snapshotId, body.snapshotId);
});

void test("gone Refresh does not rebuild while known offline", async (t) => {
  const { fakeGitHub } = await import("./helpers/fakeGitHub.ts");
  const { sessionsOf } = await import("../src/server.ts");
  const gh = fakeGitHub(t);
  await gh.account.ready;
  let builds = 0;
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const server = await startServer({
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    openFn: async (_ref, ledger) => {
      builds++;
      const s = fakeSession(ref, ledger, scope);
      s.account = gh.account;
      return s;
    },
  });
  t.after(() => server.close());
  const mgr = sessionsOf(server)!;
  mgr.markGone(ref);
  gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const res = await fetch(`http://127.0.0.1:${addr.port}${prRoute("octo", "smoke", 1)}/refresh`, {
    method: "POST",
  });
  assert.equal(res.status, 503);
  assert.equal(builds, 0, "rebuild ran before requireOnline");
  assert.equal(mgr.isGone(ref), true);
});

void test("a PR with no saved session is built without asking", async (t) => {
  const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
  const prServer = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    sessionCache: true,
    cacheDirectory: tmpDir(t, "purr-cache-"),
  });

  // Requesting the PR with no saved session on disk builds fresh without asking
  const res = await fetch(`${prServer.pr}/session`);
  assert.equal(res.status, 200);
  const body = await json<SessionPayload>(res);
  assert.equal(body.pr.number, 1);
  assert.ok(body.snapshotId);
});

void test("startup with an explicit lost-copy PR must still serve the Refresh UI", async (t) => {
  const repo = setupTestRepo(t);
  const fixture = await startPrServer(t, {
    ...repo,
    sessionCache: true,
    cacheDirectory: tmpDir(t, "purr-start-lost-"),
  });
  assert.equal((await fetch(`${fixture.pr}/session`)).status, 200);
  await fixture.close();
  rmSync(repo.repoDir, { recursive: true, force: true });
  process.env.PURR_CACHE_DIR = fixture.cacheDirectory;
  process.env.PURR_STATE_DIR = fixture.stateDirectory;
  const server = await startServer({
    initial: fixture.ref,
    port: 0,
    open: false,
    github: fixture.gh.github,
    connectivity: fixture.gh.connectivity,
    sessionCache: true,
  });
  t.after(() => server.close());
  assert.ok(server.listening);
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const res = await fetch(`http://127.0.0.1:${addr.port}${prRoute("octo", "smoke", 1)}/session`);
  assert.equal(res.status, 503);
  const body: unknown = await res.json();
  assert.ok(body && typeof body === "object" && "code" in body);
  assert.equal(body.code, "local-copy-gone");
});
