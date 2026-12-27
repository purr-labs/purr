// End-to-end coverage for the three storage routes (GET /api/storage,
// PUT /api/storage/policy, POST /api/storage/gc) against the REAL server
// (startServer), same scratch-origin shape as checksRoute.test.ts's smoke
// test — except the PR's clone lives AT its cache path
// (`cloneLayout.ts#cloneDirFor`), so opening the session protects it for
// real, the same way `bin/purr.ts`'s server does.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, utimesSync, existsSync } from "node:fs";
import { join } from "node:path";
import { request as httpRequest, type Server } from "node:http";
import type { TestContext } from "node:test";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { makeBareSlot } from "./helpers/bareSlot.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { cloneDirFor } from "../src/cloneLayout.ts";
import { createStorageJanitor, DEFAULT_POLICY } from "../src/storage.ts";
import type { GcResult, SessionPayload, StoragePayload, StoragePolicy } from "@purr/api-types";
import { createDisposerScope } from "../src/cache.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";

/** A PR's route prefix on github.com, named by its locator as the client names it. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const daysAgo = (n: number): Date => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

/** A throwaway PURR_STATE_DIR + PURR_CACHE_DIR, restored after the test. */
const useTempEnv = (t: TestContext): { root: string; stateDir: string; cacheDir: string } => {
  const root = tmpDir(t, "purr-storage-route-");
  const stateDir = join(root, "state");
  const cacheDir = join(root, "cache");
  mkdirSync(stateDir, { recursive: true });
  const previous = { state: process.env.PURR_STATE_DIR, cache: process.env.PURR_CACHE_DIR };
  process.env.PURR_STATE_DIR = stateDir;
  process.env.PURR_CACHE_DIR = cacheDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previous.state;
    process.env.PURR_CACHE_DIR = previous.cache;
    resetConnectivity();
  });
  return { root, stateDir, cacheDir };
};

/**
 * A real bare-ish scratch clone at EXACTLY `cloneDirFor({host, owner, repo})`
 * — resolveRepoDir's saved-session branch (`repoPath` set below) resolves
 * straight to it, no `gh repo clone` needed, so a session for it is real
 * AND lives where the janitor actually looks. Backdated at the end (dir
 * mtime, the fallback signal `scanCache` uses absent a `FETCH_HEAD` at the
 * top level here) so it's idle by every clock EXCEPT "has an open session".
 */
const makeSessionClone = (
  cacheDir: string,
  owner: string,
  repo: string,
): { cloneDir: string; headOid: string } => {
  // `remoteRepoOf` (src/git.ts) reads a path ending in host/owner/repo as that
  // host's repository, so, same convention as checksRoute.test.ts's
  // `makeScratchRepos`, the fixture's own local path ends that way: this is what
  // makes `sameRepo(remoteRepoOf(dir, "github.com"), "owner/repo")`
  // true for a purely-local origin, which `resolveRepoDir`'s saved-session
  // and healthy-cache-hit branches both require.
  const originDir = join(cacheDir, "..", "github.com", owner, `${repo}.git`);
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const scratchDir = join(cacheDir, "..", "scratch", owner, repo);
  mkdirSync(scratchDir, { recursive: true });
  execFileSync("git", ["clone", "-q", originDir, scratchDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(scratchDir, "config", "user.email", "s@s");
  git(scratchDir, "config", "user.name", "smoke");
  writeFileSync(join(scratchDir, "file.txt"), "base\n");
  git(scratchDir, "add", ".");
  git(scratchDir, "commit", "-qm", "base");
  const baseOid = git(scratchDir, "rev-parse", "HEAD");
  writeFileSync(join(scratchDir, "file.txt"), "changed\n");
  git(scratchDir, "commit", "-aqm", "pr change");
  const headOid = git(scratchDir, "rev-parse", "HEAD");
  git(scratchDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(scratchDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  const cloneDir = cloneDirFor({ host: "github.com", owner, repo });
  mkdirSync(join(cloneDir, ".."), { recursive: true });
  execFileSync("git", ["clone", "-q", "--bare", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  const old = daysAgo(400);
  utimesSync(cloneDir, old, old);
  return { cloneDir, headOid };
};

/** An idle candidate with no session, no `gh` involved: just a directory with an old FETCH_HEAD and bare repo shape. */
const makeIdleClone = (cacheDir: string, owner: string, repo: string): string => {
  const dir = makeBareSlot(cloneDirFor({ host: "github.com", owner, repo }));
  const fetchHead = join(dir, "FETCH_HEAD");
  writeFileSync(fetchHead, "deadbeef\t\tbranch 'main' of https://github.com/x/y\n");
  const old = daysAgo(90);
  utimesSync(fetchHead, old, old);
  return dir;
};

const prJson = (headOid: string): string =>
  rawPrResponse({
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
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
  });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const startTestServer = async (
  t: TestContext,
  opts: { withStorage: boolean; gh?: FakeGitHub },
): Promise<{ base: string; storage: ReturnType<typeof createStorageJanitor> | null }> => {
  const gh = opts.gh ?? fakeGitHub(t);
  const storage = opts.withStorage ? createStorageJanitor({ scope: createDisposerScope() }) : null;
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    ...(storage ? { storage } : {}),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { base: `http://127.0.0.1:${address.port}`, storage };
};

/** Opens the octo/smoke#1 session via the real route — the queued `gh pr view` plus the two best-effort last-review calls. */
const openSession = async (base: string, gh: FakeGitHub, headOid: string): Promise<void> => {
  gh.respond(prJson(headOid), "{}", "{}");
  const response = await fetch(`${base}${prRoute("octo", "smoke", 1)}/session`);
  assert.equal(response.status, 200);
  const body = await json<SessionPayload>(response);
  assert.equal(body.pr.number, 1);
};

void test("GET /api/storage reports inventory and evictable idle clones, before any session is open", async (t) => {
  const { stateDir, cacheDir } = useTempEnv(t);
  const idleDir = makeIdleClone(cacheDir, "idleowner", "idlerepo");
  const { cloneDir } = makeSessionClone(cacheDir, "octo", "smoke");
  const statePath = writeStateFile(stateDir, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });
  // Backdated like the clone itself: this state file's mtime is the
  // `lastInteractionAt` fallback `scanCache` reads (design §2.2) — left at
  // "just written" it would make the clone look freshly used regardless of
  // the clone's own age, which is the opposite of what this test needs to
  // show ("idle with nothing holding it" before a session is opened).
  const old = daysAgo(400);
  utimesSync(statePath, old, old);
  const { base } = await startTestServer(t, { withStorage: true });

  const payload = await json<StoragePayload>(await fetch(`${base}/api/storage`));
  assert.equal(payload.cacheDir, cacheDir);
  assert.equal(payload.stateDir, stateDir);
  assert.deepEqual(payload.policy, DEFAULT_POLICY);
  assert.equal(payload.lastRun, null);
  const idleRow = payload.repos.find((r) => r.repo === "idleowner/idlerepo");
  assert.ok(idleRow);
  assert.equal(idleRow.protected, false);
  assert.equal(idleRow.evictable, "idle");
  const smokeRow = payload.repos.find((r) => r.repo === "octo/smoke");
  assert.ok(smokeRow);
  assert.equal(smokeRow.protected, false, "no session open yet");
  assert.equal(smokeRow.evictable, "idle", "it's a 400-day-old clone with nothing holding it");
  assert.ok(existsSync(idleDir), "GET never applies anything — it only reports");
});

void test("GET /api/storage marks a clone protected once its session is live", async (t) => {
  const { cacheDir } = useTempEnv(t);
  const { headOid } = makeSessionClone(cacheDir, "octo", "smoke");
  const gh = fakeGitHub(t);
  const { base } = await startTestServer(t, { withStorage: true, gh });

  await openSession(base, gh, headOid);

  const payload = await json<StoragePayload>(await fetch(`${base}/api/storage`));
  const smokeRow = payload.repos.find((r) => r.repo === "octo/smoke");
  assert.ok(smokeRow);
  assert.equal(
    smokeRow.protected,
    true,
    "a live session holds it now, however idle its clock signals are",
  );
  assert.equal(smokeRow.evictable, "no");
});

void test("PUT /api/storage/policy round-trips and a subsequent GET reflects it", async (t) => {
  useTempEnv(t);
  const { base } = await startTestServer(t, { withStorage: true });

  const policy: StoragePolicy = { idleDays: 7, maxBytes: 1234, history: "on-demand" };
  const putResponse = await fetch(`${base}/api/storage/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(policy),
  });
  assert.equal(putResponse.status, 200);
  assert.deepEqual(await json<StoragePolicy>(putResponse), policy);

  const payload = await json<StoragePayload>(await fetch(`${base}/api/storage`));
  assert.deepEqual(payload.policy, policy);
});

void test("POST /api/storage/gc with dryRun removes nothing", async (t) => {
  const { cacheDir } = useTempEnv(t);
  const idleDir = makeIdleClone(cacheDir, "idleowner", "idlerepo");
  const { storage, base } = await startTestServer(t, { withStorage: true });
  assert.ok(storage);

  const response = await fetch(`${base}/api/storage/gc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ dryRun: true }),
  });
  assert.equal(response.status, 200);
  const result = await json<GcResult>(response);
  assert.deepEqual(
    result.evicted.map((e) => e.repo),
    ["idleowner/idlerepo"],
  );
  assert.equal(result.dryRun, true);
  assert.ok(existsSync(idleDir), "dry-run touches nothing on disk");
});

void test("POST /api/storage/gc removes the idle clone and never the one held by an open session", async (t) => {
  const { cacheDir } = useTempEnv(t);
  const idleDir = makeIdleClone(cacheDir, "idleowner", "idlerepo");
  const { cloneDir, headOid } = makeSessionClone(cacheDir, "octo", "smoke");
  const gh = fakeGitHub(t);
  const { base } = await startTestServer(t, { withStorage: true, gh });

  await openSession(base, gh, headOid);

  const response = await fetch(`${base}/api/storage/gc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ dryRun: false }),
  });
  assert.equal(response.status, 200);
  const result = await json<GcResult>(response);
  assert.deepEqual(
    result.evicted.map((e) => e.repo),
    ["idleowner/idlerepo"],
  );
  assert.deepEqual(result.failed, []);
  assert.ok(result.freedBytes > 0);

  assert.ok(!existsSync(idleDir), "the idle, unprotected clone is gone");
  assert.ok(
    existsSync(cloneDir),
    "the clone behind an OPEN session is never touched, however idle",
  );
});

void test("startServer without storage performs no fs access under the cache — the routes 503, the cache dir is never even created", async (t) => {
  const { cacheDir } = useTempEnv(t);
  const { base } = await startTestServer(t, { withStorage: false });

  // Ordinary, storage-unrelated routes still work fine.
  assert.equal((await fetch(`${base}/api/boot`)).status, 200);
  assert.equal((await fetch(`${base}/api/ui-state`)).status, 200);

  const storageResponse = await fetch(`${base}/api/storage`);
  assert.equal(storageResponse.status, 503);
  const gcResponse = await fetch(`${base}/api/storage/gc`, { method: "POST" });
  assert.equal(gcResponse.status, 503);
  const putResponse = await fetch(`${base}/api/storage/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idleDays: 1, maxBytes: 1 }),
  });
  assert.equal(putResponse.status, 503);

  assert.ok(
    !existsSync(cacheDir),
    "no route ever called scanCache/mkdirSync against the cache dir — it was never even created",
  );
});

/**
 * A raw `node:http` request that connects to the server's real loopback
 * address but sends WHATEVER `Host`/`Origin` headers the caller asks for —
 * `fetch()` cannot forge the `Host` header itself, so this is what a DNS-
 * rebinding attacker's own request actually looks like on the wire: a real
 * TCP connection to 127.0.0.1, carrying a `Host` header naming a domain THEY
 * control (which they've pointed at 127.0.0.1 in DNS) that the browser sent
 * because that's what the page's own origin was.
 */
const rawRequest = (
  port: number,
  options: { path: string; method: string; host: string; origin?: string; body?: unknown },
): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: options.path,
        method: options.method,
        headers: {
          Host: options.host,
          ...(options.origin ? { Origin: options.origin } : {}),
          ...(payload
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => {
          body += chunk.toString();
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });

void test("a DNS-rebinding-shaped request — real loopback TCP, a non-loopback Host the attacker's DNS pointed here — is rejected before it can evict anything", async (t) => {
  const { cacheDir } = useTempEnv(t);
  const idleDir = makeIdleClone(cacheDir, "idleowner", "idlerepo");
  const { base } = await startTestServer(t, { withStorage: true });
  const port = Number(new URL(base).port);

  // Host and Origin AGREE with each other — the old guard's whole check —
  // but agree on an attacker-controlled name, not anything actually local.
  const evilHost = `evil.test:${port}`;
  const response = await rawRequest(port, {
    path: "/api/storage/gc",
    method: "POST",
    host: evilHost,
    origin: `http://${evilHost}`,
    body: { dryRun: false },
  });
  assert.equal(response.status, 403);
  assert.ok(existsSync(idleDir), "the request must be rejected before it ever reaches the janitor");

  // A real loopback Host (what every legitimate request — the app's own
  // fetch, curl, the CLI — actually sends) still works.
  const legit = await rawRequest(port, {
    path: "/api/boot",
    method: "GET",
    host: `127.0.0.1:${port}`,
  });
  assert.equal(legit.status, 200);
});

void test("a non-loopback Host is rejected even with NO Origin header at all", async (t) => {
  useTempEnv(t);
  const { base } = await startTestServer(t, { withStorage: true });
  const port = Number(new URL(base).port);

  const response = await rawRequest(port, {
    path: "/api/boot",
    method: "GET",
    host: `evil.test:${port}`,
  });
  assert.equal(response.status, 403);
});

void test("POST /api/storage/gc requires an explicit dryRun boolean — a missing body is a 400, never a silent real apply", async (t) => {
  const { cacheDir } = useTempEnv(t);
  const idleDir = makeIdleClone(cacheDir, "idleowner", "idlerepo");
  const { base } = await startTestServer(t, { withStorage: true });

  const noBody = await fetch(`${base}/api/storage/gc`, { method: "POST" });
  assert.equal(noBody.status, 400);
  assert.ok(existsSync(idleDir), "a missing dryRun must never fall back to a real apply");

  const emptyObject = await fetch(`${base}/api/storage/gc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(emptyObject.status, 400);
  assert.ok(existsSync(idleDir));
});

void test("opening a PR whose cache slot is a non-bare directory answers 409 clone_unmanaged", async (t) => {
  const root = initRepo(t, "purr-unmanaged-");
  const base = commitFile(root, "file.txt", "base", "init");
  const head = commitFile(root, "file.txt", "changed", "change");
  const cache = tmpDir(t, "purr-cache-unmanaged-");
  const prevCache = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = cache;
  t.after(() => {
    process.env.PURR_CACHE_DIR = prevCache;
  });

  const slotDir = join(cache, "repos", "octo", "smoke");
  mkdirSync(join(slotDir, ".git"), { recursive: true });

  const { pr } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "change" }],
    state: { repoPath: undefined },
  });

  const res = await fetch(`${pr}/session`);
  assert.equal(res.status, 409);
  const body = await json<{ error: string; code: string }>(res);
  assert.equal(body.code, "clone_unmanaged");
});
