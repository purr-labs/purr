// End-to-end coverage for the storage routes (GET /api/storage, PUT /api/storage/policy, POST
// /api/storage/cleanup, POST /api/storage/gc and a row's downloads) against the REAL server
// (startServer), same scratch-origin shape as checksRoute.test.ts's smoke
// test — except the PR's clone lives AT its cache path
// (`cloneLayout.ts#cloneDirFor`), so opening the session protects it for
// real, the same way `bin/purr.ts`'s server does.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { request as httpRequest, type Server } from "node:http";
import type { TestContext } from "node:test";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { makeBareSlot } from "./helpers/bareSlot.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { allReady } from "./helpers/twoEngines.ts";
import { eventually } from "./helpers/multiAccountServer.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { startServer, startServerWith } from "../src/server.ts";
import { slotOf } from "../src/hostSource.ts";
import { createDeepener, type DeepenerOptions } from "../src/deepen.ts";
import { isShallowRepository } from "../src/git.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { cloneDirFor, clonePlaces, type CloneId } from "../src/cloneLayout.ts";
import { createStorageJanitor, DEFAULT_POLICY } from "../src/storage.ts";
import type {
  GcResult,
  SessionPayload,
  StoragePayload,
  StoragePolicy,
  StorageRepoStatus,
} from "@purr/api-types";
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

/* ------------------------------------------------ rows and cleanup by id */

const DOTCOM = "github.com";
const GHE = "ghe.example.com";
const smokeOn = (host: string): CloneId => ({ host, owner: "octo", repo: "smoke" });

/** A server of `hosts`, each with its own downloads, over one storage. */
const startServing = async (
  t: TestContext,
  hosts: readonly string[],
  deepenWith: Partial<DeepenerOptions> = {},
): Promise<string> => {
  const servers = hosts.map((host) => {
    const gh = fakeGitHub(t, { host, defaultDeny: true });
    const deepen = createDeepener({
      github: gh.github,
      scope: createDisposerScope(),
      commitsTotal: () => Promise.resolve(null),
      ...deepenWith,
    });
    t.after(() => deepen.stopAll());
    return slotOf({
      github: gh.github,
      connectivity: gh.connectivity,
      account: gh.account,
      identities: gh.identities,
      reachRefresh: false,
      deepen,
    });
  });
  const storage = createStorageJanitor({ scope: createDisposerScope() });
  const { server, opened } = await startServerWith({ port: 0, storage, servers });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await opened;
  await allReady(server);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
};

const post = (url: string, body: unknown = {}): Promise<Response> =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const rowsOf = async (base: string): Promise<StorageRepoStatus[]> =>
  (await json<StoragePayload>(await fetch(`${base}/api/storage`))).repos;

/** The one row named `repo`. */
const rowOf = async (base: string, repo: string): Promise<StorageRepoStatus> => {
  const [row, ...more] = (await rowsOf(base)).filter((each) => each.repo === repo);
  assert.ok(row, `no row ${repo}`);
  assert.deepEqual(more, []);
  return row;
};

const cleanUp = async (base: string, body: unknown): Promise<GcResult> => {
  const res = await post(`${base}/api/storage/cleanup`, body);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON
  return JSON.parse(text) as GcResult;
};

const namesOf = (items: { repo: string }[]): string[] => items.map(({ repo }) => repo).toSorted();

/** purr's clone at `dir`, last used 90 days ago. */
const makeIdleAt = (dir: string): string => {
  const fetchHead = join(makeBareSlot(dir), "FETCH_HEAD");
  writeFileSync(fetchHead, "deadbeef\n");
  utimesSync(fetchHead, daysAgo(90), daysAgo(90));
  return dir;
};

/** A clone of `id` that holds the last of three commits, from an origin on this disk. */
const makeShallowClone = (
  root: string,
  id: CloneId,
  place: "usual" | "separate" = "usual",
): string => {
  const origin = join(root, "origins", place, id.host, id.owner, `${id.repo}.git`);
  const work = join(root, "work", place, id.host);
  mkdirSync(work, { recursive: true });
  builderGit("init", "-q", "-b", "main", work);
  for (const text of ["one", "two", "three"]) {
    writeFileSync(join(work, "file.txt"), text);
    builderGit("-C", work, "add", ".");
    builderGit("-C", work, "commit", "-q", "-m", text);
  }
  builderGit("clone", "-q", "--bare", work, origin);
  const dir = clonePlaces(id)[place];
  mkdirSync(dirname(dir), { recursive: true });
  builderGit("clone", "-q", "--bare", "--depth", "1", `file://${origin}`, dir);
  assert.ok(isShallow(dir));
  return dir;
};
const isShallow = (dir: string): boolean => existsSync(join(dir, "shallow"));

void test("Download on an Enterprise clone downloads that clone", async (t) => {
  for (const hosts of [[GHE], [DOTCOM, GHE]]) {
    // oxlint-disable-next-line no-await-in-loop -- one server after the other
    await t.test(hosts.join(" and "), async (sub) => {
      const { root } = useTempEnv(sub);
      const onGhe = makeShallowClone(root, smokeOn(GHE));
      const onDotcom = makeShallowClone(root, smokeOn(DOTCOM));
      const base = await startServing(sub, hosts);

      const row = await rowOf(base, `${GHE}/octo/smoke`);
      assert.deepEqual([row.host, row.canDownload, row.history], [GHE, true, "shallow"]);
      const at = `${base}/api/hosts/${row.host}/storage/clones/${row.id}`;
      const stopped = await post(`${at}/cancel`);
      assert.equal(stopped.status, 200, await stopped.text());
      const started = await post(`${at}/deepen`);
      assert.equal(started.status, 200, await started.text());
      await eventually(() => !isShallow(onGhe), "the whole history");
      assert.ok(isShallow(onDotcom), "github.com's clone of that name is as it was");
      assert.equal((await rowOf(base, `${GHE}/octo/smoke`)).id, row.id, "it is the same clone");
    });
  }
});

void test("two folders of one repository are two rows, and removing one keeps the other", async (t) => {
  useTempEnv(t);
  const { usual, separate } = clonePlaces(smokeOn(DOTCOM));
  for (const dir of [usual, separate]) makeIdleAt(dir);
  writeFileSync(join(separate, "pack"), "x".repeat(100_000));
  const base = await startServing(t, [DOTCOM]);

  const rows = await rowsOf(base);
  assert.deepEqual(namesOf(rows), ["octo/smoke", "octo/smoke"]);
  const [small, large] = rows.toSorted((a, b) => a.bytes - b.bytes);
  assert.ok(small && large);
  assert.notEqual(small.id, large.id);
  const planned = await cleanUp(base, { dryRun: true });
  assert.deepEqual(
    planned.evicted.map(({ id }) => id).toSorted(),
    [small.id, large.id].toSorted(),
    "the answer names each by its id",
  );

  const result = await cleanUp(base, { dryRun: false, ids: [large.id] });
  assert.deepEqual(
    [result.evicted.map(({ id }) => id), result.kept.map(({ id }) => id), result.failed],
    [[large.id], [small.id], []],
  );
  assert.deepEqual([existsSync(usual), existsSync(separate)], [true, false]);
  assert.deepEqual(
    (await rowsOf(base)).map(({ id }) => id),
    [small.id],
  );
});

void test("of two folders of one repository, Download is of the row's own", async (t) => {
  for (const place of ["usual", "separate"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await t.test(place, async (sub) => {
      const { root } = useTempEnv(sub);
      const dirs = {
        usual: makeShallowClone(root, smokeOn(GHE), "usual"),
        separate: makeShallowClone(root, smokeOn(GHE), "separate"),
      };
      const other = place === "usual" ? "separate" : "usual";
      writeFileSync(join(dirs[place], "pack"), "x".repeat(1_000_000));
      const base = await startServing(sub, [GHE]);
      const row = (await rowsOf(base)).toSorted((a, b) => b.bytes - a.bytes)[0]!;
      const started = await post(`${base}/api/hosts/${GHE}/storage/clones/${row.id}/deepen`);
      assert.equal(started.status, 200, await started.text());
      await eventually(() => !isShallow(dirs[place]), "the whole history");
      assert.ok(isShallow(dirs[other]));
    });
  }
});

void test("a cleanup during a slowed start keeps the clone", async (t) => {
  for (const slowed of ["isShallow", "commitsLocal"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one read after the other
    await t.test(slowed, async (sub) => {
      const { root } = useTempEnv(sub);
      const dir = makeShallowClone(root, smokeOn(DOTCOM));
      utimesSync(dir, daysAgo(90), daysAgo(90));
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      // Before the server is closed, which waits for the held request.
      sub.after(() => released.resolve());
      let armed = false;
      /** Holds the first read after the click. */
      const hold = async (read: typeof slowed): Promise<void> => {
        if (!armed || read !== slowed) return;
        armed = false;
        entered.resolve();
        await released.promise;
      };
      const base = await startServing(sub, [DOTCOM], {
        isShallow: async (at) => {
          await hold("isShallow");
          return await isShallowRepository(at);
        },
        commitsLocal: async () => {
          await hold("commitsLocal");
          return 1;
        },
      });
      const { id, evictable } = await rowOf(base, "octo/smoke");
      assert.equal(evictable, "idle", "nothing but the start keeps it");

      armed = true;
      const answer = post(`${base}/api/hosts/${DOTCOM}/storage/clones/${id}/deepen`);
      await entered.promise;
      const result = await cleanUp(base, { dryRun: false, ids: [id] });
      assert.deepEqual(
        [result.evicted, result.kept.map(({ reason }) => reason)],
        [[], ["protected"]],
      );
      assert.ok(existsSync(dir));
      const row = await rowOf(base, "octo/smoke");
      assert.deepEqual([row.protected, row.history], [true, "shallow"], "in use, not downloading");

      released.resolve();
      assert.equal((await json<{ state: string }>(await answer)).state, "deepening");
      await eventually(() => !isShallow(dir), "the whole history");
    });
  }
});

void test("only clones that share a name say where in the cache they are", async (t) => {
  const { root } = useTempEnv(t);
  const { usual, separate } = clonePlaces(smokeOn(DOTCOM));
  const onGhe = clonePlaces(smokeOn(GHE)).usual;
  for (const dir of [usual, separate, onGhe]) makeIdleAt(dir);
  utimesSync(join(usual, "FETCH_HEAD"), new Date(), new Date());
  const base = await startServing(t, [DOTCOM]);

  const placesOf = (items: { repo: string; place?: string }[]): [string, string | undefined][] =>
    items
      .map(({ repo, place }): [string, string | undefined] => [repo, place])
      .toSorted((a, b) => String(a).localeCompare(String(b)));
  const inUsual: [string, string] = ["octo/smoke", join("repos", "octo", "smoke")];
  const inSeparate: [string, string] = [
    "octo/smoke",
    join("_clones", "github.com", "octo", "smoke"),
  ];
  const unique: [string, undefined] = [`${GHE}/octo/smoke`, undefined];
  const rows = await rowsOf(base);
  assert.deepEqual(placesOf(rows), [unique, inSeparate, inUsual]);
  const plan = await cleanUp(base, { dryRun: true });
  assert.deepEqual(placesOf(plan.evicted), [unique, inSeparate]);
  assert.deepEqual(placesOf(plan.kept), [inUsual]);
  for (const sent of [rows, plan]) {
    assert.ok(!JSON.stringify(sent).includes(root), "nothing of the path above the cache");
  }
  for (const item of [...rows, ...plan.evicted]) {
    assert.equal("place" in item, item.repo === "octo/smoke", "a unique name has no such field");
  }

  // Alone again, it is named as any other.
  await cleanUp(base, {
    dryRun: false,
    ids: plan.evicted.filter(({ repo }) => repo === "octo/smoke").map(({ id }) => id),
  });
  assert.deepEqual(placesOf(await rowsOf(base)), [unique, ["octo/smoke", undefined]]);
});

void test("a clone of a server purr isn't serving can be removed, and offers no download", async (t) => {
  const { root } = useTempEnv(t);
  const dir = makeShallowClone(root, smokeOn(GHE));
  utimesSync(dir, daysAgo(90), daysAgo(90));
  const base = await startServing(t, [DOTCOM]);

  const row = await rowOf(base, `${GHE}/octo/smoke`);
  assert.deepEqual([row.host, row.canDownload, row.history], [GHE, false, "shallow"]);
  for (const host of [GHE, DOTCOM]) {
    // oxlint-disable-next-line no-await-in-loop -- one path at a time
    const res = await post(`${base}/api/hosts/${host}/storage/clones/${row.id}/deepen`);
    assert.equal(res.status, 404, host);
  }
  assert.ok(isShallow(dir));
  const result = await cleanUp(base, { dryRun: false, ids: [row.id] });
  assert.deepEqual([namesOf(result.evicted), existsSync(dir)], [[`${GHE}/octo/smoke`], false]);
});

void test("a made-up or outdated id removes nothing", async (t) => {
  const { root } = useTempEnv(t);
  const { usual: dir } = clonePlaces(smokeOn(DOTCOM));
  const leftover = join(dirname(dir), ".evicting-old-00000000-0000-4000-8000-000000000000");
  makeBareSlot(leftover);
  /** Each puts another repository's clone where the listed one was, as long unused. */
  const replacements: Record<string, () => void> = {
    "made anew": () => {
      rmSync(dir, { recursive: true });
      makeIdleAt(dir);
    },
    "moved there": () => {
      const other = makeIdleAt(join(root, "other"));
      rmSync(dir, { recursive: true });
      renameSync(other, dir);
    },
    "made in the same directory": () => {
      for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true });
      makeIdleAt(dir);
    },
  };
  const base = await startServing(t, [DOTCOM]);
  const removesNothing = async (id: string, what: string): Promise<void> => {
    const result = await cleanUp(base, { dryRun: false, ids: [id] });
    assert.deepEqual([result.evicted, result.failed, result.freedBytes], [[], [], 0], what);
    assert.ok(existsSync(join(dir, "HEAD")), what);
    assert.ok(existsSync(leftover), `${what}: not even an earlier removal's leftover`);
  };
  for (const [what, replace] of Object.entries(replacements)) {
    rmSync(dir, { recursive: true, force: true });
    makeIdleAt(dir);
    writeFileSync(join(dir, "shallow"), `${"1".repeat(40)}\n`);
    // A row is up to a minute old, so the listing is of a purr that has just started.
    // oxlint-disable-next-line no-await-in-loop -- one replacement after the other
    const listed = await rowOf(await startServing(t, [DOTCOM]), "octo/smoke");
    replace();
    // oxlint-disable-next-line no-await-in-loop -- one replacement after the other
    await removesNothing(listed.id, what);
    writeFileSync(join(dir, "shallow"), `${"1".repeat(40)}\n`);
    // oxlint-disable-next-line no-await-in-loop -- one replacement after the other
    const res = await post(`${base}/api/hosts/${DOTCOM}/storage/clones/${listed.id}/deepen`);
    // oxlint-disable-next-line no-await-in-loop -- one replacement after the other
    assert.deepEqual(
      [res.status, (await json<{ code: string }>(res)).code],
      [404, "clone_missing"],
    );
  }
  for (const id of ["made-up", "", dir, "octo/smoke", "../../octo/smoke"]) {
    // oxlint-disable-next-line no-await-in-loop -- one id at a time
    await removesNothing(id, JSON.stringify(id));
  }
  // It costs the ids beside it nothing.
  const { id } = await rowOf(await startServing(t, [DOTCOM]), "octo/smoke");
  const result = await cleanUp(base, { dryRun: false, ids: ["made-up", id] });
  assert.deepEqual([namesOf(result.evicted), result.failed], [["octo/smoke"], []]);
  assert.deepEqual([existsSync(dir), existsSync(leftover)], [false, false]);
});

void test("of two folders that could go, only the confirmed one does, by the old path and by the new", async (t) => {
  const { cacheDir } = useTempEnv(t);
  const [a, b] = ["a", "b"].map((repo) => makeIdleClone(cacheDir, "octo", repo));
  assert.ok(a && b);
  const base = await startServing(t, [DOTCOM]);
  const old = async (body: unknown): Promise<GcResult> =>
    await json<GcResult>(await post(`${base}/api/storage/gc`, body));

  const byName = await old({ dryRun: false, repos: ["octo/a"] });
  assert.deepEqual([namesOf(byName.evicted), namesOf(byName.kept)], [["octo/a"], ["octo/b"]]);
  assert.deepEqual([existsSync(a), existsSync(b)], [false, true]);
  makeIdleClone(cacheDir, "octo", "a");
  const { id } = (await cleanUp(base, { dryRun: true })).evicted.find(
    ({ repo }) => repo === "octo/b",
  )!;
  await cleanUp(base, { dryRun: false, ids: [id] });
  assert.deepEqual([existsSync(a), existsSync(b)], [true, false]);

  // Two of one name: the old path can't tell which was meant, and removes neither.
  const { usual, separate } = clonePlaces(smokeOn(DOTCOM));
  for (const dir of [usual, separate]) makeIdleAt(dir);
  const unclear = await old({ dryRun: false, repos: ["octo/smoke", "octo/a"] });
  assert.deepEqual(namesOf(unclear.evicted), ["octo/a"]);
  assert.deepEqual(namesOf(unclear.kept), ["octo/smoke", "octo/smoke"]);
  assert.deepEqual([existsSync(usual), existsSync(separate)], [true, true]);
  // Nor where one of them stays anyway: which of the two was shown is not known.
  utimesSync(join(usual, "FETCH_HEAD"), new Date(), new Date());
  assert.deepEqual((await old({ dryRun: false, repos: ["octo/smoke"] })).evicted, []);
  assert.deepEqual([existsSync(usual), existsSync(separate)], [true, true]);
});

void test("a cleanup without a selection of ids is refused", async (t) => {
  const { cacheDir } = useTempEnv(t);
  const dir = makeIdleClone(cacheDir, "octo", "a");
  const base = await startServing(t, [DOTCOM]);
  for (const body of [
    null,
    [],
    {},
    { ids: ["x"] },
    { dryRun: false },
    { dryRun: false, ids: null },
    { dryRun: false, ids: "octo/a" },
    { dryRun: false, ids: [1] },
    { dryRun: false, repos: ["octo/a"] },
    { dryRun: false, all: true },
    { dryRun: "false", ids: [] },
    { dryRun: true, ids: null },
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one body at a time
    const res = await post(`${base}/api/storage/cleanup`, body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.ok(existsSync(dir));
});

void test("an empty selection removes nothing, and a dry run nothing it names", async (t) => {
  const { cacheDir } = useTempEnv(t);
  const [a, b] = ["a", "b"].map((repo) => makeIdleClone(cacheDir, "octo", repo));
  const leftover = join(dirname(a!), ".evicting-old-00000000-0000-4000-8000-000000000000");
  makeBareSlot(leftover);
  const base = await startServing(t, [DOTCOM]);
  const none = await cleanUp(base, { dryRun: false, ids: [] });
  assert.deepEqual([none.evicted, namesOf(none.kept)], [[], ["octo/a", "octo/b"]]);
  const { id } = await rowOf(base, "octo/a");
  const shown = await cleanUp(base, { dryRun: true, ids: [id] });
  assert.deepEqual([namesOf(shown.evicted), namesOf(shown.kept)], [["octo/a"], ["octo/b"]]);
  assert.deepEqual(
    [a, b, leftover].map((dir) => existsSync(dir!)),
    [true, true, true],
  );
});

void test("an id adds nothing to what the policy would remove", async (t) => {
  const { cacheDir } = useTempEnv(t);
  const fresh = makeIdleClone(cacheDir, "octo", "fresh");
  utimesSync(join(fresh, "FETCH_HEAD"), new Date(), new Date());
  const { cloneDir, headOid } = makeSessionClone(cacheDir, "octo", "smoke");
  // The reader's own repository where a clone would be.
  const own = clonePlaces({ host: DOTCOM, owner: "octo", repo: "own" }).usual;
  mkdirSync(join(own, ".git"), { recursive: true });
  utimesSync(own, daysAgo(90), daysAgo(90));
  const outer = makeIdleAt(clonePlaces({ host: DOTCOM, owner: "corp", repo: "tools" }).usual);
  const inner = makeIdleAt(clonePlaces({ host: "corp", owner: "tools", repo: "cli" }).usual);
  utimesSync(join(inner, "FETCH_HEAD"), new Date(), new Date());
  const gh = fakeGitHub(t);
  const { base } = await startTestServer(t, { withStorage: true, gh });
  await openSession(base, gh, headOid);

  const ids = (await rowsOf(base)).map(({ id }) => id);
  assert.equal(new Set(ids).size, 5);
  // More than the policy is asked for is not listened to.
  const result = await cleanUp(base, { dryRun: false, ids, all: true, idleDays: 1, maxBytes: 1 });
  assert.deepEqual(result.evicted, []);
  assert.deepEqual(namesOf(result.failed), ["octo/own"], "refused right before its rename");
  for (const dir of [fresh, cloneDir, own, outer, inner]) assert.ok(existsSync(dir), dir);
});

void test("an id is told by its own server alone", async (t) => {
  const { root } = useTempEnv(t);
  const dirs = [DOTCOM, GHE].map((host) => makeShallowClone(root, smokeOn(host)));
  const base = await startServing(t, [DOTCOM, GHE]);
  const { id } = await rowOf(base, "octo/smoke");
  for (const path of [
    `/api/hosts/${GHE}/storage/clones/${id}/deepen`,
    `/api/hosts/${GHE}/storage/clones/${id}/cancel`,
    `/api/hosts/${DOTCOM}/storage/clones/made-up/deepen`,
    `/api/hosts/${DOTCOM}/storage/clones/${encodeURIComponent(dirs[0]!)}/deepen`,
    // Without a server named, or an action, there is no such route.
    `/api/storage/clones/${id}/deepen`,
    `/api/hosts/${DOTCOM}/storage/clones/${id}`,
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one path at a time
    assert.equal((await post(base + path)).status, 404, path);
  }
  const read = await fetch(`${base}/api/hosts/${DOTCOM}/storage/clones/${id}/deepen`);
  assert.equal(read.status, 404, "a GET starts nothing");
  assert.deepEqual(
    (await rowsOf(base)).map(({ history }) => history),
    ["shallow", "shallow"],
  );
  assert.ok(dirs.every(isShallow));
});

void test("a PR's repository has its clone's history under its own server", async (t) => {
  const { root } = useTempEnv(t);
  const onGhe = makeShallowClone(root, smokeOn(GHE));
  const onDotcom = makeShallowClone(root, smokeOn(DOTCOM));
  const base = await startServing(t, [DOTCOM, GHE]);
  const at = (host: string, repo = "octo/smoke"): string =>
    `${base}/api/hosts/${host}/repos/${repo}/clone`;
  const stateOn = async (host: string): Promise<string> =>
    (await json<{ state: string }>(await fetch(at(host)))).state;

  assert.equal((await post(`${at(GHE)}/cancel`)).status, 200);
  assert.equal((await post(`${at(GHE)}/deepen`)).status, 200);
  await eventually(() => !isShallow(onGhe), "the whole history");
  for (let tries = 0; (await stateOn(GHE)) !== "full"; tries += 1) {
    assert.ok(tries < 100, "timed out waiting for its state");
    // oxlint-disable-next-line no-await-in-loop -- a poll
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(await stateOn(DOTCOM), "shallow");
  assert.ok(isShallow(onDotcom));

  const missing = await fetch(at(GHE, "octo/none"));
  assert.deepEqual(
    [missing.status, (await json<{ code: string }>(missing)).code],
    [404, "clone_missing"],
  );
  assert.equal((await fetch(at(GHE, "-a/b"))).status, 400);
  assert.equal((await fetch(`${at(GHE)}/deepen`)).status, 404, "a GET starts nothing");
  assert.equal((await post(at(GHE))).status, 404);
});
