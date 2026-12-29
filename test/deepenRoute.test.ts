// The clone routes and the storage integration (design §6, tests 23–25):
// 404 for a repo with no cache dir, 503 without a `Deepener`, a running job
// joining the janitor's protected set, and `storage.json`'s new `history` key
// round-tripping through `PUT /api/storage/policy` / `PURR_HISTORY`.
//
// The fake `gh` is DEFAULT-DENY throughout: none of these routes may spawn gh
// at all (a 1 s poll that could is a poll that can clone a repo).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import type { TestContext } from "node:test";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { initShallowClone, makeScratchRemote } from "./helpers/scratchRemote.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { cloneDirFor, clonePlaces, isManagedCloneDir } from "../src/cloneLayout.ts";
import { makeBareSlot } from "./helpers/bareSlot.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { protectedCacheDirs, type SessionManager } from "../src/sessions.ts";
import { launchWeb } from "../src/launch.ts";
import type { EngineOptions } from "../src/engine.ts";
import { slotOf } from "../src/hostSource.ts";
import { createDeepener } from "../src/deepen.ts";
import type { Deepener, DeepenerOptions } from "../src/deepen.ts";
import {
  DEFAULT_POLICY,
  assertEvictable,
  createStorageJanitor,
  effectiveHistoryPolicy,
  loadPolicy,
  planEviction,
  savePolicy,
  scanCache,
  type StorageJanitorOptions,
} from "../src/storage.ts";
import { createDisposerScope, type DisposerScope } from "../src/cache.ts";

const createDeepenerScoped = (
  options: Omit<DeepenerOptions, "scope"> & { scope?: DisposerScope },
): Deepener => createDeepener({ scope: options.scope ?? createDisposerScope(), ...options });
const createStorageJanitorScoped = (
  options: Partial<StorageJanitorOptions> = {},
): ReturnType<typeof createStorageJanitor> =>
  createStorageJanitor({ scope: options.scope ?? createDisposerScope(), ...options });
import { fetchPullRequest, setGitLauncherForTests } from "../src/git.ts";
import type { ClonePayload, StoragePayload, StoragePolicy } from "@purr/api-types";

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const daysAgo = (days: number): Date => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

const useTempEnv = (t: TestContext): { root: string; stateDir: string; cacheDir: string } => {
  const root = tmpDir(t, "purr-deepen-route-");
  const stateDir = join(root, "state");
  const cacheDir = join(root, "cache");
  mkdirSync(stateDir, { recursive: true });
  const previous = {
    state: process.env.PURR_STATE_DIR,
    cache: process.env.PURR_CACHE_DIR,
    history: process.env.PURR_HISTORY,
  };
  process.env.PURR_STATE_DIR = stateDir;
  process.env.PURR_CACHE_DIR = cacheDir;
  delete process.env.PURR_HISTORY;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previous.state;
    process.env.PURR_CACHE_DIR = previous.cache;
    if (previous.history === undefined) delete process.env.PURR_HISTORY;
    else process.env.PURR_HISTORY = previous.history;
    resetConnectivity();
  });
  return { root, stateDir, cacheDir };
};

const startTestServer = async (
  t: TestContext,
  options: {
    deepen?: Deepener;
    storage?: ReturnType<typeof createStorageJanitor>;
    gh?: FakeGitHub;
  } = {},
): Promise<string> => {
  const { gh: optGh, ...serverOptions } = options;
  const gh = optGh ?? fakeGitHub(t, { defaultDeny: true });
  const server: Server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    ...serverOptions,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
};

/* ----------------------------------------------------------------- test 23 */

void test("GET /api/storage/clone: 404 clone_missing for an unknown repo, and no gh call at all", async (t) => {
  useTempEnv(t);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const deepen = createDeepenerScoped({
    commitsTotal: () => Promise.resolve(null),
    github: gh.github,
  });
  const base = await startTestServer(t, { deepen, gh });

  const missing = await fetch(`${base}/api/hosts/github.com/repos/octo/never-opened/clone`);
  assert.equal(missing.status, 404);
  assert.equal((await json<{ code: string }>(missing)).code, "clone_missing");

  // POST is the same verdict — Download now on a repo with no clone is not a
  // reason to clone one.
  const posted = await fetch(`${base}/api/hosts/github.com/repos/octo/never-opened/clone/deepen`, {
    method: "POST",
  });
  assert.equal(posted.status, 404);

  // A leading `-` segment matches the path regex but is refused before it can
  // reach a path join (or, in any other route, git/gh argv, where it would
  // parse as a flag) — 400, not a 404 that would look like a missing clone.
  const flagShaped = await fetch(`${base}/api/hosts/github.com/repos/octo/-rf/clone`);
  assert.equal(flagShaped.status, 400);
  // `..` never even reaches the route: `new URL` normalises the path away.
  const traversal = await fetch(`${base}/api/hosts/github.com/repos/octo/../clone`);
  assert.equal(traversal.status, 404);

  assert.deepEqual(gh.requests(), [], "a clone poll must never spawn gh");
});

void test("without a Deepener the clone routes 503 deepen_disabled", async (t) => {
  useTempEnv(t);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const base = await startTestServer(t, { gh });

  const read = await fetch(`${base}/api/hosts/github.com/repos/octo/anything/clone`);
  assert.equal(read.status, 503);
  assert.equal((await json<{ code: string }>(read)).code, "deepen_disabled");
  const write = await fetch(`${base}/api/hosts/github.com/repos/octo/anything/clone/deepen`, {
    method: "POST",
  });
  assert.equal(write.status, 503);
  assert.equal((await json<{ code: string }>(write)).code, "deepen_disabled");
  assert.deepEqual(gh.requests(), []);
});

void test("GET /api/storage/clone reports a real shallow clone, and POST starts a job that finishes", async (t) => {
  const { root } = useTempEnv(t);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const fixture = makeScratchRemote(join(root, "remote"), { baseCommits: 20, prCommits: 3 });
  const dir = cloneDirFor({ host: "github.com", owner: fixture.owner, repo: fixture.repo });
  mkdirSync(join(dir, ".."), { recursive: true });
  initShallowClone(fixture, dir);
  await fetchPullRequest(
    {
      number: fixture.number,
      baseRefName: "main",
      commits: fixture.prCommits.map((oid) => ({ oid })),
    },
    { dir, managed: true, mergeBase: fixture.mergeBase, account: gh.account },
  );

  const deepen = createDeepenerScoped({
    commitsTotal: () => Promise.resolve(21),
    github: gh.github,
  });
  const base = await startTestServer(t, { deepen, gh });
  const path = `${base}/api/hosts/github.com/repos/${fixture.owner}/${fixture.repo}/clone`;

  const before = await json<ClonePayload>(await fetch(path));
  assert.equal(before.state, "shallow");
  assert.equal(before.progress, null);
  assert.ok(before.bytes > 0);

  const started = await json<ClonePayload>(await fetch(`${path}/deepen`, { method: "POST" }));
  assert.equal(started.state, "deepening");
  assert.ok(started.progress);

  // Poll exactly the way the UI does, until it is complete.
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const now = await json<ClonePayload>(await fetch(path));
    if (now.state === "full") break;
    assert.equal(now.state, "deepening", `unexpected state: ${JSON.stringify(now)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const done = await json<ClonePayload>(await fetch(path));
  assert.equal(done.state, "full");
  assert.equal(done.progress, null);
  // A second POST on a complete clone is a no-op, not a new job.
  const again = await json<ClonePayload>(await fetch(`${path}/deepen`, { method: "POST" }));
  assert.equal(again.state, "full");
  assert.deepEqual(gh.requests(), [], "the whole exchange needed no gh call");
});

/**
 * C3: the Settings row is a view of a state machine, and it was served out of a
 * 60 s cache that only `setPolicy` and a real gc invalidated. So a `Download now`
 * left the row saying `shallow` — with its Download button, and no 2 s poll armed
 * to correct it, since that poll only arms for a `deepening` row — for up to a
 * minute; a completion left it saying `downloading · N%` for another.
 *
 * The inventory (a tree walk) stays cached. Every row's history state is read
 * from the `Deepener` on the way out.
 */
void test("GET /api/storage reflects a download the instant it starts, whatever the inventory cache says", async (t) => {
  const { root } = useTempEnv(t);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const fixture = makeScratchRemote(join(root, "remote"), { baseCommits: 8, prCommits: 2 });
  const dir = cloneDirFor({ host: "github.com", owner: fixture.owner, repo: fixture.repo });
  mkdirSync(join(dir, ".."), { recursive: true });
  initShallowClone(fixture, dir);
  await fetchPullRequest(
    {
      number: fixture.number,
      baseRefName: "main",
      commits: fixture.prCommits.map((oid) => ({ oid })),
    },
    { dir, managed: true, mergeBase: fixture.mergeBase, account: gh.account },
  );

  // A step that never settles, so the job stays `deepening` for the whole test.
  const deepen = createDeepenerScoped({
    github: gh.github,
    commitsTotal: () => Promise.resolve(9),
    spawn: () => ({ done: new Promise(() => {}), kill: () => {} }),
  });
  t.after(() => deepen.stopAll());
  const storage = createStorageJanitorScoped();
  storage.addUser({
    host: "github.com",
    protectedDirs: () => deepen.activeDirs(),
    cloneState: (cloneDir, { owner, repo }) => deepen.state(cloneDir, `${owner}/${repo}`),
  });
  const base = await startTestServer(t, { deepen, storage, gh });
  const repo = `${fixture.owner}/${fixture.repo}`;
  const rowOf = async (): Promise<{ history: string } | undefined> =>
    (await json<StoragePayload>(await fetch(`${base}/api/storage`))).repos.find(
      (entry) => entry.repo === repo,
    );

  // The read that FILLS the cache, a full TTL before anything happens.
  assert.equal((await rowOf())?.history, "shallow");

  const started = await fetch(`${base}/api/hosts/github.com/repos/${repo}/clone/deepen`, {
    method: "POST",
  });
  assert.equal(started.status, 200, await started.text());
  // Immediately after — well inside the inventory's 60 s TTL.
  assert.equal((await rowOf())?.history, "deepening", "the row must not lag the job");

  // And the same on the way back: a Stop is visible at once too.
  const stopped = await fetch(`${base}/api/hosts/github.com/repos/${repo}/clone/cancel`, {
    method: "POST",
  });
  assert.equal(stopped.status, 200, await stopped.text());
  assert.equal((await rowOf())?.history, "shallow");
});

void test("launchWeb's downloads describe their own server's clones; any other is looked at", async (t) => {
  useTempEnv(t);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const makeClone = (host: string, repo: string): string => {
    const dir = clonePlaces({ host, owner: "octo", repo }).usual;
    mkdirSync(join(dir, ".."), { recursive: true });
    builderGit("init", "-q", "--bare", dir);
    // A local remote that is not there: a download fails without a network.
    builderGit("-C", dir, "remote", "add", "origin", join(dir, "gone"));
    return dir;
  };
  const makeShallow = (dir: string): void =>
    writeFileSync(join(dir, "shallow"), `${"1".repeat(40)}\n`);
  makeShallow(makeClone("github.com", "smoke"));
  const other = makeClone("ghe.example", "smoke");
  makeShallow(other);
  makeClone("ghe.example", "whole");
  const launched = await launchWeb({
    servers: [slotOf({ github: gh.github, connectivity: gh.connectivity })],
    asked: null,
    port: 0,
  });
  await launched.opened;
  t.after(() => {
    launched.stopBackground();
    launched.server.close();
  });
  const address = launched.server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const histories = async (): Promise<Map<string, string>> => {
    const { repos } = await json<StoragePayload>(await fetch(`${base}/api/storage`));
    return new Map(repos.map((row) => [row.repo, row.history]));
  };
  assert.deepEqual(
    await histories(),
    new Map([
      ["octo/smoke", "shallow"],
      ["ghe.example/octo/smoke", "shallow"],
      ["ghe.example/octo/whole", "full"],
    ]),
  );

  // Only the downloads know that one runs, or has failed since.
  const started = await fetch(`${base}/api/hosts/github.com/repos/octo/smoke/clone/deepen`, {
    method: "POST",
  });
  assert.equal(started.status, 200, await started.text());
  // They remember what they read of a clone for a moment, and a look at it does not.
  rmSync(join(other, "shallow"));
  const now = await histories();
  assert.match(now.get("octo/smoke") ?? "", /^(deepening|failed)$/);
  assert.equal(now.get("ghe.example/octo/smoke"), "full");
});

/** A server of a shallow clone whose every fetch is a process that would go on for a minute. */
const launchedOverSlowFetch = async (
  t: TestContext,
  launch: { openFn?: EngineOptions["openFn"]; target?: string } = {},
) => {
  useTempEnv(t);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const dir = clonePlaces({ host: "github.com", owner: "octo", repo: "smoke" }).usual;
  mkdirSync(join(dir, ".."), { recursive: true });
  builderGit("init", "-q", "--bare", dir);
  builderGit("-C", dir, "remote", "add", "origin", join(dir, "gone"));
  writeFileSync(join(dir, "shallow"), `${"1".repeat(40)}\n`);
  // In a group of its own, as git's is.
  const fetching = Promise.withResolvers<ChildProcess>();
  t.after(
    setGitLauncherForTests((base) => ({
      ...base,
      spawn: (args, options) => {
        if (!args.includes("fetch")) return base.spawn(args, options);
        const child = spawn("sleep", ["60"], options);
        fetching.resolve(child);
        return child;
      },
    })),
  );
  const { openFn, target } = launch;
  const { github, connectivity } = gh;
  const web = await launchWeb({
    servers: [slotOf({ github, connectivity, ...(openFn ? { openFn } : {}) })],
    asked: target === undefined ? null : { target },
    port: 0,
  });
  t.after(() => {
    web.stopBackground();
    web.server.close();
  });
  const route = `${web.address}/api/hosts/github.com/repos/octo/smoke/clone/deepen`;
  assert.equal((await fetch(route, { method: "POST" })).status, 200);
  const child = await fetching.promise;
  t.after(() => child.kill("SIGKILL"));
  return { ...web, ended: once(child, "exit") };
};

void test("launchWeb's stopBackground ends a download that runs, at once", async (t) => {
  const { stopBackground, ended } = await launchedOverSlowFetch(t);
  stopBackground();
  assert.deepEqual(await ended, [null, "SIGTERM"]);
});

void test("a launch that fails ends a download that runs", async (t) => {
  const answer = Promise.withResolvers<never>();
  const openFn = (): Promise<never> => answer.promise;
  const { opened, ended } = await launchedOverSlowFetch(t, { openFn, target: "octo/smoke#1" });
  answer.reject(new Error("no such pull request"));
  await assert.rejects(opened, /no such pull request/);
  assert.deepEqual(await ended, [null, "SIGTERM"]);
});

/* ----------------------------------------------------------------- test 24 */

void test("a dir with a job in flight is protected from eviction, however idle it looks", async (t) => {
  const { root, cacheDir } = useTempEnv(t);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const fixture = makeScratchRemote(join(root, "remote"), { baseCommits: 8, prCommits: 2 });
  const dir = cloneDirFor({ host: "github.com", owner: fixture.owner, repo: fixture.repo });
  mkdirSync(join(dir, ".."), { recursive: true });
  initShallowClone(fixture, dir);
  // Really shallow, not merely empty: `ensure` starts no job on a clone that
  // is not depth-limited, so the depth fetch has to have happened first.
  await fetchPullRequest(
    {
      number: fixture.number,
      baseRefName: "main",
      commits: fixture.prCommits.map((oid) => ({ oid })),
    },
    { dir, managed: true, mergeBase: fixture.mergeBase, account: gh.account },
  );
  // Idle by every clock: a FETCH_HEAD aged well past any TTL and grace floor.
  const fetchHead = join(dir, "FETCH_HEAD");
  const old = daysAgo(400);
  utimesSync(fetchHead, old, old);
  utimesSync(dir, old, old);

  // A job in flight, held open by a step that never settles.
  const deepen = createDeepenerScoped({
    github: gh.github,
    commitsTotal: () => Promise.resolve(9),
    spawn: () => ({ done: new Promise(() => {}), kill: () => {} }),
  });
  t.after(() => deepen.stopAll());
  await deepen.ensure(dir, `${fixture.owner}/${fixture.repo}`);
  const active = deepen.activeDirs();
  assert.deepEqual(active, new Set([dir]));

  const inventory = scanCache();
  assert.ok(
    inventory.repos.some((entry) => entry.dir === dir),
    `${dir} not in ${cacheDir}`,
  );
  const plan = planEviction(inventory, { idleDays: 1, maxBytes: 1 }, active);
  assert.deepEqual(plan.evict, [], "nothing is evictable while its download runs");
  assert.equal(plan.keep.find((item) => item.dir === dir)?.reason, "protected");
  assert.throws(() => assertEvictable(dir, active), /live or opening session/);

  // And without the job in the protected set it WOULD have gone — the
  // assertion above is about the job, not about the fixture being unevictable.
  const unprotected = planEviction(inventory, { idleDays: 1, maxBytes: 1 }, new Set());
  assert.deepEqual(
    unprotected.evict.map((item) => item.dir),
    [dir],
  );

  // The same thing through the JANITOR, which is what actually composes the
  // protected set: no session holds this clone, so the deepen dirs are the
  // only thing standing between it and a real sweep.
  savePolicy({ idleDays: 1, maxBytes: 1, history: "after-open" });
  const noSessions: SessionManager = {
    open: () => Promise.reject(new Error("not used")),
    rebuild: () => Promise.reject(new Error("not used")),
    invalidate: () => {},
    drop: () => {},
    invalidateViews: () => {},
    openRefs: () => [],
    peek: () => undefined,
    peekEntry: () => undefined,
    markGone: () => {},
    isGone: () => false,
    retryCommitsDrain: () => Promise.resolve(),
    retryCommitChecksDrain: () => Promise.resolve(),
    onDrop: () => () => {},
  };

  const withoutDeepen = createStorageJanitorScoped();
  withoutDeepen.addUser({
    host: "github.com",
    protectedDirs: () => protectedCacheDirs(noSessions, "github.com"),
  });
  assert.deepEqual(
    (await withoutDeepen.gc({ dryRun: true })).evicted.map((item) => item.repo),
    [`${fixture.owner}/${fixture.repo}`],
    "with nothing attached, the janitor would sweep it",
  );

  const withDeepen = createStorageJanitorScoped();
  withDeepen.addUser({
    host: "github.com",
    protectedDirs: () => protectedCacheDirs(noSessions, "github.com"),
  });
  withDeepen.addUser({ host: "github.com", protectedDirs: () => deepen.activeDirs() });
  const planned = await withDeepen.gc({ dryRun: true });
  assert.deepEqual(planned.evicted, [], "the running job protects it through the janitor too");
  assert.equal(
    planned.kept.find((item) => item.repo === `${fixture.owner}/${fixture.repo}`)?.reason,
    "protected",
  );
});

/* ----------------------------------------------------------------- test 25 */

void test("storage.json: history round-trips, a pre-feature file reads as after-open, PURR_HISTORY wins", async (t) => {
  const { stateDir } = useTempEnv(t);
  const gh = fakeGitHub(t, { defaultDeny: true });

  // A file written before this feature existed — no `history` key at all.
  writeFileSync(
    join(stateDir, "storage.json"),
    JSON.stringify({
      version: 1,
      policy: { idleDays: 7, maxBytes: 1024 },
      lastRun: null,
      lastSweepAt: null,
    }),
  );
  assert.equal(loadPolicy().history, "after-open");
  assert.equal(loadPolicy().idleDays, 7, "the keys it DOES have are untouched");
  assert.equal(effectiveHistoryPolicy(), "after-open");

  // The env override wins over the file, and an unrecognised value is ignored.
  savePolicy({ idleDays: 7, maxBytes: 1024, history: "on-demand" });
  assert.equal(effectiveHistoryPolicy(), "on-demand");
  process.env.PURR_HISTORY = "never";
  assert.equal(effectiveHistoryPolicy(), "never");
  process.env.PURR_HISTORY = "sometimes";
  assert.equal(effectiveHistoryPolicy(), "on-demand", "a typo falls back to the saved value");
  delete process.env.PURR_HISTORY;

  // Through the route: `history` persists, and a body that omits it leaves the
  // saved value alone rather than resetting it.
  const storage = createStorageJanitorScoped();
  const base = await startTestServer(t, { storage, gh });
  const put = async (body: unknown): Promise<StoragePolicy> =>
    json<StoragePolicy>(
      await fetch(`${base}/api/storage/policy`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  assert.deepEqual(await put({ idleDays: 30, maxBytes: 2048, history: "eager" }), {
    idleDays: 30,
    maxBytes: 2048,
    history: "eager",
  });
  assert.equal(loadPolicy().history, "eager");
  assert.deepEqual(await put({ idleDays: 90, maxBytes: 4096 }), {
    idleDays: 90,
    maxBytes: 4096,
    history: "eager",
  });

  // A value outside the four literals is a 400, never a silent write.
  const bad = await fetch(`${base}/api/storage/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idleDays: 30, maxBytes: 2048, history: "whenever" }),
  });
  assert.equal(bad.status, 400);
  assert.equal(loadPolicy().history, "eager");
  assert.equal(DEFAULT_POLICY.history, "after-open");
});

/* ------------- C5: a cache SLOT that is not purr's clone is never touched */

void test("a symlinked cache slot is refused by both clone verbs — purr never fetches inside the user's own repo", async (t) => {
  const { root } = useTempEnv(t);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const fixture = makeScratchRemote(join(root, "remote"), { baseCommits: 10, prCommits: 2 });
  // The user's own clone, and a cache slot symlinked at it — a supported layout
  // the janitor explicitly refuses to delete for exactly this reason. The clone
  // routes gated on `existsSync` alone, so `POST …/deepen` would have run a
  // fetch job inside a working repository purr does not own.
  const own = join(root, "their-clone");
  initShallowClone(fixture, own);
  const slot = cloneDirFor({ host: "github.com", owner: fixture.owner, repo: fixture.repo });
  mkdirSync(join(slot, ".."), { recursive: true });
  symlinkSync(own, slot);

  const deepen = createDeepenerScoped({
    commitsTotal: () => Promise.resolve(11),
    github: gh.github,
  });
  const base = await startTestServer(t, { deepen, gh });
  const path = `${base}/api/hosts/github.com/repos/${fixture.owner}/${fixture.repo}/clone`;

  for (const [label, response] of [
    ["read", await fetch(path)],
    ["deepen", await fetch(`${path}/deepen`, { method: "POST" })],
    ["cancel", await fetch(`${path}/cancel`, { method: "POST" })],
  ] as const) {
    assert.equal(response.status, 409, label);
    assert.equal((await json<{ code: string }>(response)).code, "clone_unmanaged", label);
  }
  assert.deepEqual(deepen.activeDirs(), new Set(), "nothing may have started");
  assert.deepEqual(gh.requests(), []);
});

void test("a cache slot that is a git WORKTREE of the user's repo is refused too", async (t) => {
  // The symlink above is one way for a cache slot to point at somebody's own
  // repository; `git worktree add` is the other, and it does not look like a
  // link at all. `realpath` lands INSIDE the cache, so the containment test
  // alone said "purr's own" — while every git command run there reads and writes
  // the user's object store through a `.git` FILE (`gitdir: …/worktrees/x`). A
  // deepen would have fetched the whole history into their repo, and `purr gc`
  // would have deleted their worktree.
  const { root } = useTempEnv(t);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const owner = "octo";
  const repo = "worktreed";
  // A real (non-bare) repo of the user's, with one commit so a worktree can be
  // added from it.
  const theirs = join(root, "their-repo");
  mkdirSync(theirs, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", theirs]);
  const gitIn = (...args: string[]): void => {
    execFileSync("git", ["-C", theirs, ...args], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "scratch",
        GIT_AUTHOR_EMAIL: "s@s",
        GIT_COMMITTER_NAME: "scratch",
        GIT_COMMITTER_EMAIL: "s@s",
      },
    });
  };
  writeFileSync(join(theirs, "f.txt"), "one\n");
  gitIn("add", "-A");
  gitIn("commit", "-qm", "one");
  const slot = cloneDirFor({ host: "github.com", owner, repo });
  mkdirSync(join(slot, ".."), { recursive: true });
  gitIn("worktree", "add", "-q", slot, "-b", "purr-slot");
  assert.equal(
    lstatSync(join(slot, ".git")).isDirectory(),
    false,
    "a worktree's `.git` is a FILE — the thing the check looks at",
  );
  assert.equal(isManagedCloneDir(slot), false, "purr must not claim to own a worktree");

  const deepen = createDeepenerScoped({
    commitsTotal: () => Promise.resolve(2),
    github: gh.github,
  });
  const base = await startTestServer(t, { deepen, gh });
  const path = `${base}/api/hosts/github.com/repos/${owner}/${repo}/clone`;
  for (const [label, response] of [
    ["read", await fetch(path)],
    ["deepen", await fetch(`${path}/deepen`, { method: "POST" })],
  ] as const) {
    assert.equal(response.status, 409, label);
    assert.equal((await json<{ code: string }>(response)).code, "clone_unmanaged", label);
  }
  assert.deepEqual(deepen.activeDirs(), new Set(), "nothing may have started");
  assert.deepEqual(gh.requests(), []);
  // Their worktree is intact, and still theirs.
  assert.equal(existsSync(join(slot, "f.txt")), true);
});

void test("a repository's routes look for its clone where an open makes it, not around another server's", async (t) => {
  useTempEnv(t);
  // An older purr's clone of `tools/cli` on a server named `corp`: github.com's `corp/tools`
  // would be the directory around it.
  makeBareSlot(clonePlaces({ host: "corp", owner: "tools", repo: "cli" }).usual);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const deepen = createDeepenerScoped({
    commitsTotal: () => Promise.resolve(null),
    github: gh.github,
  });
  const base = await startTestServer(t, { deepen, gh });
  const clone = `${base}/api/hosts/github.com/repos/corp/tools/clone`;
  const missing = await fetch(clone);
  assert.equal(missing.status, 404);
  assert.equal((await json<{ code: string }>(missing)).code, "clone_missing");
  const read = `${base}/api/hosts/github.com/repos/corp/tools/definition`;
  const none = await fetch(read);
  assert.equal(none.status, 404);
  assert.match(await none.text(), /no clone found for corp\/tools/);

  const { separate } = clonePlaces({ host: "github.com", owner: "corp", repo: "tools" });
  mkdirSync(join(separate, ".."), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", separate]);
  assert.equal((await fetch(clone)).status, 200);
  assert.doesNotMatch(await (await fetch(read)).text(), /no clone found/);
});

void test("POST …/cancel stops a running download and leaves it resumable", async (t) => {
  const { root } = useTempEnv(t);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const fixture = makeScratchRemote(join(root, "remote"), { baseCommits: 20, prCommits: 3 });
  const dir = cloneDirFor({ host: "github.com", owner: fixture.owner, repo: fixture.repo });
  mkdirSync(join(dir, ".."), { recursive: true });
  initShallowClone(fixture, dir);
  await fetchPullRequest(
    {
      number: fixture.number,
      baseRefName: "main",
      commits: fixture.prCommits.map((oid) => ({ oid })),
    },
    { dir, managed: true, mergeBase: fixture.mergeBase, account: gh.account },
  );

  // A step that never settles on its own, so the cancel is what ends it.
  const deepen = createDeepenerScoped({
    github: gh.github,
    commitsTotal: () => Promise.resolve(21),
    spawn: () => {
      let settle: ((result: { status: null; signal: string; stderr: string }) => void) | null =
        null;
      return {
        done: new Promise((resolve) => {
          settle = resolve;
        }),
        kill: (signal) => settle?.({ status: null, signal, stderr: "" }),
      };
    },
  });
  t.after(() => deepen.stopAll());
  const base = await startTestServer(t, { deepen, gh });
  const path = `${base}/api/hosts/github.com/repos/${fixture.owner}/${fixture.repo}/clone`;

  const started = await json<ClonePayload>(await fetch(`${path}/deepen`, { method: "POST" }));
  assert.equal(started.state, "deepening");
  const cancelled = await json<ClonePayload>(await fetch(`${path}/cancel`, { method: "POST" }));
  assert.equal(cancelled.state, "shallow", "cancelled, not failed — finished steps stay committed");
  assert.equal(cancelled.progress, null);
  assert.deepEqual(deepen.activeDirs(), new Set());
  // Resumable: the same request starts it again.
  const again = await json<ClonePayload>(await fetch(`${path}/deepen`, { method: "POST" }));
  assert.equal(again.state, "deepening");
});
