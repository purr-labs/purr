/* oxlint-disable typescript/no-unsafe-type-assertion */
import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { withLedger, testOwners } from "./helpers/ledger.ts";
import { createDisposerScope } from "../src/cache.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  defaultGitRunner,
  setGitLauncherForTests,
  shallowFilePath,
  type GitRunner,
} from "../src/git.ts";
import { purrGitConfig } from "../src/gitAuth.ts";
import { cacheCloneAt, createSessionManager, type ResolveDeps } from "../src/sessions.ts";
import { parentMapOf } from "../src/parentMap.ts";
import { advanceHistoryGeneration } from "../src/historyGeneration.ts";
import { prCommitRefsOf } from "../src/routeReads.ts";
import type { GitHubSession } from "../src/review.ts";

const recordLaunches = (t: TestContext): string[] => {
  const launches: string[] = [];
  const restore = setGitLauncherForTests((base) => ({
    spawn: (args, options) => {
      launches.push(args.join(" "));
      return base.spawn(args, options);
    },
    execFile: (args, options) => {
      launches.push(args.join(" "));
      return base.execFile(args, options);
    },
  }));
  t.after(restore);
  return launches;
};

const initRepo = (t: TestContext, prefix: string): string => {
  const dir = tmpDir(t, prefix);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "config", "user.name", "tester"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "tester@example.com"]);
  return dir;
};

const commitFile = (
  dir: string,
  path: string,
  content: string,
  msg: string,
): { oid: string; blob: string } => {
  const full = join(dir, path);
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(full, content);
  execFileSync("git", ["-C", dir, "add", path]);
  execFileSync("git", ["-C", dir, "commit", "-qm", msg]);
  const [oid, blob] = execFileSync("git", ["-C", dir, "rev-parse", "HEAD", `HEAD:${path}`], {
    encoding: "utf8",
  })
    .trim()
    .split(/\s+/);
  return { oid: oid!, blob: blob! };
};

// ---------------------------------------------------------------------------
// 1. purrGitConfig
// ---------------------------------------------------------------------------
void test("purrGitConfig: caches config path; underlying git config query runs once", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let runCount = 0;
  const mockRunner: GitRunner = {
    ...defaultGitRunner,
    tryRun: async (args: string[]) => {
      if (args.includes("config")) runCount++;
      return defaultGitRunner.tryRun(args);
    },
  };

  const path1 = await purrGitConfig({ git: mockRunner, scope });
  assert.ok(path1.endsWith("purr-global.gitconfig"));
  assert.equal(runCount, 1, "first call runs git config --show-scope");

  const path2 = await purrGitConfig({ git: mockRunner, scope });
  assert.equal(path1, path2, "subsequent call returns identical cached path");
  assert.equal(runCount, 1, "subsequent call makes zero git runs");
});

// ---------------------------------------------------------------------------
// 2. shallowFilePath
// ---------------------------------------------------------------------------
void test("shallowFilePath: caches shallow file path per directory; git rev-parse runs once", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const dir = initRepo(t, "purr-shallow-path-");
  const launches = recordLaunches(t);

  const path1 = await shallowFilePath(dir, { scope });
  assert.ok(path1?.endsWith("shallow"));
  const count1 = launches.filter((l) => l.includes("--git-path shallow")).length;
  assert.equal(count1, 1, "first call asks git for shallow path");

  const path2 = await shallowFilePath(dir, { scope });
  assert.equal(path1, path2);
  const count2 = launches.filter((l) => l.includes("--git-path shallow")).length;
  assert.equal(count2, count1, "second call served from cache with zero git calls");
});

// ---------------------------------------------------------------------------
// 3. cacheClones controller
// ---------------------------------------------------------------------------
void test("cacheClones: deduplicates concurrent clone calls; account generation change does not join", async (t) => {
  const dir = tmpDir(t, "purr-cache-clones-");
  const account = fakeAccount({ host: "github.com", token: "tok1" });
  await account.ready;

  let cloneCount = 0;
  let unblockClone!: () => void;
  const cloneBlocked = new Promise<void>((resolve) => {
    unblockClone = resolve;
  });

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const deps: ResolveDeps = {
    host: "github.com",
    cwd: () => dir,
    remoteRepoOf: async () => null,
    savedSessions: () => [],
    exists: () => false,
    clone: async () => {
      cloneCount++;
      await cloneBlocked;
    },
    remove: () => {},
    account,
    scope,
  };

  // Start first clone flight under G1
  const flight1 = cacheCloneAt(dir, { host: "github.com", owner: "owner", repo: "repo" }, deps);

  // Concurrent call under same generation joins in-flight promise
  const flight2 = cacheCloneAt(dir, { host: "github.com", owner: "owner", repo: "repo" }, deps);
  assert.equal(cloneCount, 1, "concurrent call joins existing flight");

  // Switch account to G2 while flight1 is running
  await account.switchUser("tok2", { id: "U_2", login: "bob" });
  account.advance(100_000);
  await account.lease(); // advances generation

  // Call under new generation must wait for flight1 and not join flight1
  let clone2Started = false;
  let clone2Count = 0;
  const deps2: ResolveDeps = {
    ...deps,
    account,
    clone: async () => {
      clone2Started = true;
      clone2Count++;
    },
  };
  const flight3 = cacheCloneAt(dir, { host: "github.com", owner: "owner", repo: "repo" }, deps2);
  assert.notEqual(flight1, flight3, "new generation gets a distinct flight");
  assert.equal(clone2Started, false, "flight3 waits for flight1 to settle before cloning");

  // Unblock flight1
  unblockClone();
  await flight1;
  await flight2;
  await flight3;
  assert.equal(cloneCount, 1);
  assert.equal(clone2Count, 1);
  assert.equal(clone2Started, true);
});

void test("cacheCloneAt: new generation waits for in-progress clone and does not adopt its failure", async (t) => {
  const dir = tmpDir(t, "purr-cache-clones-failure-");
  const account = fakeAccount({ host: "github.com", token: "tok1" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let unblockClone!: (err?: Error) => void;
  const cloneBlocked = new Promise<void>((resolve, reject) => {
    unblockClone = (err) => {
      if (err) reject(err);
      else resolve();
    };
  });

  let clone1Count = 0;
  const deps1: ResolveDeps = {
    host: "github.com",
    cwd: () => dir,
    remoteRepoOf: async () => null,
    savedSessions: () => [],
    exists: () => false,
    clone: async () => {
      clone1Count++;
      await cloneBlocked;
    },
    remove: () => {},
    account,
    scope,
  };

  const flight1 = cacheCloneAt(dir, { host: "github.com", owner: "owner", repo: "repo" }, deps1);

  // Switch account to advance generation
  await account.switchUser("tok2", { id: "U_2", login: "bob" });
  account.advance(100_000);
  await account.lease();

  let clone2Started = false;
  let clone2Finished = false;
  const deps2: ResolveDeps = {
    ...deps1,
    account,
    clone: async () => {
      clone2Started = true;
      clone2Finished = true;
    },
  };

  const flight2 = cacheCloneAt(dir, { host: "github.com", owner: "owner", repo: "repo" }, deps2);
  assert.equal(clone2Started, false, "flight2 must wait for flight1 to settle before starting");

  // Reject flight1 with an error
  unblockClone(new Error("G1 clone failed"));
  await assert.rejects(flight1, /G1 clone failed/);

  // flight2 should NOT adopt the failure; it should proceed with its own clone and succeed
  await flight2;
  assert.equal(clone1Count, 1);
  assert.equal(clone2Started, true);
  assert.equal(clone2Finished, true);
});

void test("cacheClones: clone directory serialization spans owner scopes", async () => {
  const a = createDisposerScope();
  const b = createDisposerScope();
  const account = fakeAccount();
  await account.ready;
  const { promise: gate, resolve } = Promise.withResolvers<void>();
  let calls = 0;
  const deps: ResolveDeps = {
    host: "github.com",
    cwd: () => "/tmp/purr-shared-slot",
    remoteRepoOf: async () => null,
    savedSessions: () => [],
    exists: () => false,
    clone: async () => {
      calls++;
      await gate;
    },
    remove: () => {},
    account,
    scope: a,
  };
  const first = cacheCloneAt(
    "/tmp/purr-shared-slot",
    { host: "github.com", owner: "o", repo: "r" },
    deps,
  );
  const second = cacheCloneAt(
    "/tmp/purr-shared-slot",
    { host: "github.com", owner: "o", repo: "r" },
    { ...deps, scope: b },
  );
  const count = calls;
  resolve();
  await Promise.all([first, second]);
  a.dispose();
  b.dispose();
  assert.equal(
    count,
    1,
    "same directory must not run two clones concurrently across distinct scopes",
  );
});

void test("cacheClones: disposing an owner scope does not drop in-flight flight for other callers", async () => {
  const a = createDisposerScope();
  const b = createDisposerScope();
  const account = fakeAccount();
  await account.ready;
  const { promise: gate, resolve } = Promise.withResolvers<void>();
  let calls = 0;
  const deps: ResolveDeps = {
    host: "github.com",
    cwd: () => "/tmp/purr-dispose-flight",
    remoteRepoOf: async () => null,
    savedSessions: () => [],
    exists: () => false,
    clone: async () => {
      calls++;
      await gate;
    },
    remove: () => {},
    account,
    scope: a,
  };
  const first = cacheCloneAt(
    "/tmp/purr-dispose-flight",
    { host: "github.com", owner: "o", repo: "r" },
    deps,
  );
  a.dispose();
  const second = cacheCloneAt(
    "/tmp/purr-dispose-flight",
    { host: "github.com", owner: "o", repo: "r" },
    { ...deps, scope: b },
  );
  assert.equal(calls, 1, "second caller joins flight while first clone is still held");
  resolve();
  await Promise.all([first, second]);
  b.dispose();
  assert.equal(calls, 1, "exactly one clone invocation runs across both callers");
});

// ---------------------------------------------------------------------------
// 4. memo commitViews cache
// ---------------------------------------------------------------------------
void test("commitViews memo: caches views per whitespace mode; invalidates on ledger revision change", async (t) => {
  const dir = initRepo(t, "purr-commitviews-memo-");
  const c1 = commitFile(dir, "a.txt", "line1\n", "c1");
  const c2 = commitFile(dir, "a.txt", "line1\nline2\n", "c2");

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const ledgerObj = withLedger({ collapsed: [], notes: [], marks: [], acks: [] });
  const session: GitHubSession = {
    repo: "owner/repo",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "p1",
      number: 1,
      commits: [{ oid: c1.oid }, { oid: c2.oid }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: c1.oid,
    head: c2.oid,
    ...ledgerObj,
    dir,
    owner: { scope, account: fakeAccount() },
    account: fakeAccount(),
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };

  const owners1 = testOwners();
  const mgr = createSessionManager(
    async (_ref, ledger) => ({ ...session, ledger, state: ledger.state }),
    undefined,
    owners1.forHost("github.com"),
    { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  );

  const entry = await mgr.open({ owner: "owner", repo: "repo-memo", number: 1 });

  const views1 = await entry.commitViews("shown");
  assert.ok(views1.length > 0);

  // Second call with same mode & revision is cached
  const views2 = await entry.commitViews("shown");
  assert.equal(views1, views2, "second commitViews returns identical cached array");

  // Publishing a change raises the ledger revision and causes recomputation
  await entry.session.ledger.publish({ install: () => {} });
  const views3 = await entry.commitViews("shown");
  assert.notEqual(views1, views3, "new revision recomputes commit views");
  assert.deepEqual(views1, views3, "commit views content matches");
});

const turn = () => new Promise<void>((r) => setImmediate(r));

void test("session commit-view cache does not retain dropped session in owner scope", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const dir = initRepo(t, "5c-gc-");
  const c1 = commitFile(dir, "a.txt", "a\n", "base");
  const c2 = commitFile(dir, "a.txt", "b\n", "head");
  const account = fakeAccount();
  await account.ready;
  let ref!: WeakRef<object>;
  await (async () => {
    const mgr = createSessionManager(
      async (_r, ledger) =>
        ({
          repo: "owner/repo-gc-test",
          pr: { id: "p", number: 1, commits: [{ oid: c2.oid }] },
          base: c1.oid,
          head: c2.oid,
          collapsed: [],
          notes: [],
          marks: [],
          acks: [],
          names: [],
          dir,
          owner: { scope, account },
          account,
          deps: { scope },
          source: { provider: "github" },
          ledger,
          state: ledger.state,
        }) as unknown as GitHubSession,
      undefined,
      testOwners().forHost("github.com"),
      { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
    );
    const pr = { owner: "owner", repo: "repo-gc-test", number: 1 };
    const entry = await mgr.open(pr);
    await entry.commitViews("shown");
    ref = new WeakRef(entry.session);
    mgr.drop(pr);
  })();
  await turn();
  // @ts-expect-error Bun test runner
  Bun.gc(true);
  await turn();
  // @ts-expect-error Bun test runner
  Bun.gc(true);
  assert.equal(
    ref.deref(),
    undefined,
    "dropped session retained by per-build cache disposer/key projector",
  );
});

// ---------------------------------------------------------------------------
// 5. parentMap maps cache
// ---------------------------------------------------------------------------
void test("parentMap maps: caches parent map; re-reads after advanceHistoryGeneration", async (t) => {
  const dir = initRepo(t, "purr-parentmap-cache-");
  const c1 = commitFile(dir, "f.txt", "v1\n", "c1");
  const c2 = commitFile(dir, "f.txt", "v2\n", "c2");

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const session = {
    dir,
    pr: { commits: [{ oid: c1.oid }, { oid: c2.oid }] },
    scope,
    owner: { scope, account: fakeAccount() },
  };

  const launches = recordLaunches(t);
  const map1 = await parentMapOf(session);
  assert.ok(map1.has(c2.oid));
  const launchCount1 = launches.length;
  assert.ok(launchCount1 > 0, "initial parentMapOf runs git commands");

  // Subsequent call is cached
  const map2 = await parentMapOf(session);
  assert.equal(map1, map2, "subsequent parentMapOf returns identical cached map");
  assert.equal(launches.length, launchCount1, "subsequent parentMapOf makes zero git launches");

  // Advancing history generation causes re-read
  advanceHistoryGeneration(session);
  const map3 = await parentMapOf(session);
  assert.notEqual(map1, map3, "advanceHistoryGeneration recomputes map");
  assert.ok(launches.length > launchCount1, "recomputes with git commands");
});

// ---------------------------------------------------------------------------
// 6. prCommitRefs
// ---------------------------------------------------------------------------
void test("prCommitRefs: caches PrCommitRef[] per parent map reference", async (t) => {
  const dir = initRepo(t, "purr-commitrefs-");
  const c1 = commitFile(dir, "f.txt", "v1\n", "c1");
  const c2 = commitFile(dir, "f.txt", "v2\n", "c2");

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const session: GitHubSession = {
    repo: "owner/repo",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "p1",
      number: 1,
      commits: [{ oid: c1.oid }, { oid: c2.oid }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: c1.oid,
    head: c2.oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: fakeAccount() },
    account: fakeAccount(),
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };

  const refs1 = await prCommitRefsOf(session);
  assert.equal(refs1.length, 2);

  // Subsequent call with same session (same parent map) returns exact same array reference
  const refs2 = await prCommitRefsOf(session);
  assert.equal(refs1, refs2, "subsequent prCommitRefsOf returns identical cached array");

  // When history generation changes, parentMapOf returns a fresh Map, producing a new refs array
  advanceHistoryGeneration(session);
  const refs3 = await prCommitRefsOf(session);
  assert.notEqual(refs1, refs3, "new parent map reference produces new prCommitRefs");
  assert.deepEqual(refs1, refs3);
});
