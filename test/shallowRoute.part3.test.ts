// The fast path end to end (design §6, tests 19–22): a real server, a real
// cache clone built by `resolveRepoDir`'s clone branch, and a real depth-
// limited fetch — against a filesystem remote, so nothing here touches the
// network and no `gh` is involved in any fetch.
//
// `PURR_CACHE_DIR` points at a temp dir and the state file carries NO
// `repoPath`, so `resolveRepoDir` falls all the way through to the cache
// branch: these are the first tests in the fleet to exercise it against a real
// remote.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import type { TestContext } from "node:test";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import {
  addSecondPr,
  initShallowClone,
  makeScratchRemote,
  prJson,
  pushPrCommits,
} from "./helpers/scratchRemote.ts";
import { tmpDir } from "./helpers/tmp.ts";
import type { ScratchRemote } from "./helpers/scratchRemote.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { cloneDirFor } from "../src/cloneLayout.ts";
import { createDeepener, spawnDeepenStep } from "../src/deepen.ts";
import type { Deepener, DeepenSpawn, StepHandle } from "../src/deepen.ts";
import { createStorageJanitor, savePolicy } from "../src/storage.ts";
import { fetchPullRequest, isShallowRepository } from "../src/git.ts";
import { createDisposerScope } from "../src/cache.ts";
import type { BlamePayload, ClonePayload, HistoryPolicy, SessionPayload } from "@purr/api-types";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";

/** A PR's route prefix on github.com, named by its locator as the client names it. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

/** Spins on the CLOCK until `predicate` holds, or fails the test. */
const waitUntil = async (
  predicate: () => boolean,
  what: string,
  timeoutMs = 20_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for: ${what}`);
};

interface Harness {
  base: string;
  fixture: ScratchRemote;
  gh: FakeGitHub;
  dir: string;
  clonePath: string;
  prPath: string;
  deepenSteps: string[][];
  /** Absent only when the harness was built with `withDeepen: false`. */
  deepen?: Deepener;
}

/**
 * A server with the shallow path armed: temp state/cache dirs, a default-deny
 * fake `gh` answering only `pr view`, and `cloneRemoteUrl` pointed at the
 * fixture's filesystem remote so `initCacheClone` produces a clone that can
 * actually fetch.
 */
const harness = async (
  t: TestContext,
  options: {
    policy?: HistoryPolicy;
    withDeepen?: boolean;
    prCommits?: number;
    baseCommits?: number;
    /** Commits pushed to the base branch AFTER the PR — see the fixture's own doc. */
    advanceBaseAfter?: number;
    mergesBase?: boolean;
    /**
     * Replaces the deepen job's `git fetch` entirely, so a test can hold a step
     * (or the finishing fetch) open for as long as it needs to. `spawnDeepenStep`
     * — the real thing, wrapped in the step spy — otherwise.
     */
    spawn?: DeepenSpawn;
  } = {},
): Promise<Harness> => {
  const root = tmpDir(t, "purr-shallow-route-");
  const stateDir = join(root, "state");
  const cacheDir = join(root, "cache");
  mkdirSync(stateDir, { recursive: true });
  // The cache ROOT exists on any machine that has ever opened one repo — so
  // `isManagedCloneDir`'s containment test really runs here rather than
  // short-circuiting on a missing directory.
  mkdirSync(join(cacheDir, "repos"), { recursive: true });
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

  const fixture = makeScratchRemote(join(root, "remote"), {
    baseCommits: options.baseCommits ?? 30,
    prCommits: options.prCommits ?? 3,
    ...(options.mergesBase === undefined ? {} : { mergesBase: options.mergesBase }),
    ...(options.advanceBaseAfter === undefined
      ? {}
      : { advanceBaseAfter: options.advanceBaseAfter }),
  });
  savePolicy({ idleDays: 30, maxBytes: 0, history: options.policy ?? "after-open" });

  const gh = fakeGitHub(t, { defaultDeny: true });
  const deepenSteps: string[][] = [];
  const spy: DeepenSpawn = (args, onStderr) => {
    deepenSteps.push(args);
    return (options.spawn ?? spawnDeepenStep)(args, onStderr);
  };
  const deepen =
    options.withDeepen === false
      ? undefined
      : createDeepener({
          github: gh.github,
          commitsTotal: () => Promise.resolve(31),
          spawn: spy,
          scope: createDisposerScope(),
        });
  const storage = createStorageJanitor({ scope: createDisposerScope() });
  if (deepen) {
    storage.addUser({
      host: "github.com",
      protectedDirs: () => deepen.activeDirs(),
      cloneState: (dir, { owner, repo }) => deepen.state(dir, `${owner}/${repo}`),
    });
  }
  const server: Server = await startServer({
    initial: null,
    port: 0,
    storage,
    ...(deepen ? { deepen } : {}),
    cloneRemoteUrl: () => fixture.originDir,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return {
    base,
    fixture,
    gh,
    ...(deepen ? { deepen } : {}),
    dir: cloneDirFor({ host: "github.com", owner: fixture.owner, repo: fixture.repo }),
    clonePath: `${base}/api/hosts/github.com/repos/${fixture.owner}/${fixture.repo}/clone`,
    prPath: `${base}${prRoute(fixture.owner, fixture.repo, fixture.number)}`,
    deepenSteps,
  };
};

/**
 * The two gh calls a session build makes on the shallow path: `pr view`, and
 * the REST compare endpoint that answers with the MERGE BASE. Registered
 * together because a build needs both, and `respondWhen` rules are consumed
 * once each.
 *
 * `merge_base_commit.sha` is deliberately NOT the base branch's tip that
 * `prJson` reports as `baseRefOid` — that separation is the point: purr must
 * diff from this and never from that.
 */
const serveBuild = (h: Harness, overrides: Parameters<typeof prJson>[1] = {}): void => {
  h.gh.respondWhen("PurrPullRequest", prJson(h.fixture, overrides));
  h.gh.respondWhen(
    "compare/",
    JSON.stringify({ merge_base_commit: { sha: h.fixture.mergeBase }, files: [] }),
  );
};

const openSession = async (
  h: Harness,
  overrides: Parameters<typeof prJson>[1] = {},
): Promise<SessionPayload> => {
  serveBuild(h, overrides);
  const response = await fetch(`${h.prPath}/session`);
  // Read the body ONCE: on failure it is the server's own error message, which
  // is the only useful thing to put in the assertion.
  const body: unknown = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary
  return body as SessionPayload;
};

/** `POST refresh`, with the `gh pr view` answer that rebuild needs. */
const refresh = async (h: Harness): Promise<SessionPayload> => {
  serveBuild(h);
  const response = await fetch(`${h.prPath}/refresh`, { method: "POST" });
  const body: unknown = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary
  return body as SessionPayload;
};

/* --------------------------- the deepen job never runs under `never` */

void test("under `never` the deepen job stays untouched across an open, a refresh and a blame", async (t) => {
  const h = await harness(t, { policy: "never" });
  await openSession(h);
  await refresh(h);
  await fetch(`${h.prPath}/blame?path=h.txt&from=1&to=2`);
  await fetch(`${h.prPath}/history?path=h.txt`);
  await fetch(`${h.prPath}/diff`);
  await tick();
  await tick();
  assert.deepEqual(h.deepenSteps, [], "not one git fetch beyond the PR's own commits");
  assert.equal((await json<ClonePayload>(await fetch(h.clonePath))).state, "shallow");
  // The state file still records the cache clone, so the janitor can see it
  // (and so a later open reuses it) — laziness is about DOWNLOADS, not about
  // forgetting where the clone is.
  const statePath = join(
    process.env.PURR_STATE_DIR ?? "",
    `${h.fixture.owner}__${h.fixture.repo}__${h.fixture.number}.json`,
  );
  assert.ok(existsSync(statePath));
  assert.match(readFileSync(statePath, "utf8"), /"repoPath"/);
});

/* ------- M7: `on-demand` must still respect who owns the clone ------- */

void test("under on-demand, a blame on a clone purr did NOT create starts no download", async (t) => {
  const h = await harness(t, { policy: "on-demand" });
  // The user's own shallow clone, pointed at by the state file — the exact
  // shape whose blame is annotated and whose history purr must never fetch.
  const ownDir = join(h.fixture.workDir, "..", "user-own.git");
  initShallowClone(h.fixture, ownDir);
  await fetchPullRequest(
    {
      number: h.fixture.number,
      baseRefName: "main",
      commits: h.fixture.prCommits.map((oid) => ({ oid })),
    },
    { dir: ownDir, managed: true, mergeBase: h.fixture.mergeBase, account: h.gh.account },
  );
  writeStateFile(
    process.env.PURR_STATE_DIR ?? "",
    `${h.fixture.owner}/${h.fixture.repo}`,
    h.fixture.number,
    {
      collapsed: [],
      notes: [],
      repoPath: ownDir,
    },
  );

  const session = await openSession(h);
  assert.deepEqual(session.clone, { managed: false, history: "shallow" });

  // The on-demand trigger fires on exactly these two routes — and must decline
  // here, because the clone is not purr's.
  const blame = await json<BlamePayload>(await fetch(`${h.prPath}/blame?path=h.txt&from=1&to=1`));
  assert.equal(blame.history, "shallow", "the answer is still served, annotated");
  assert.equal(blame.lines[0]?.shallow, true);
  await fetch(`${h.prPath}/history?path=h.txt`);
  await tick();
  await tick();
  assert.deepEqual(h.deepenSteps, [], "purr must not fetch in a directory it does not own");
  assert.equal(await isShallowRepository(ownDir), true, "and their clone is untouched");
});

/* ------- C2: which wait is bounded, and which one is not ------- */

/**
 * A step handle whose fetch never finishes until the test says so — the shape
 * both C2 tests need, since what they are about is what happens to a FOREGROUND
 * fetch while the lane is held.
 */
const heldStep = (): { handle: StepHandle; release: () => void } => {
  let release: (() => void) | null = null;
  const done = new Promise<{ status: number | null; signal: string | null; stderr: string }>(
    (resolve) => {
      release = () => resolve({ status: 0, signal: null, stderr: "" });
    },
  );
  return { handle: { done, kill: () => release?.() }, release: () => release?.() };
};

/**
 * The bug this pins: `LANE_WAIT_MS` bounded EVERY foreground fetch, and the
 * adaptive controller grows steps to 10–60 s on purpose — so opening a second PR
 * of the same repo (or refreshing) during an ordinary step answered 503
 * `clone_busy`, against a design (§3.4.3) that promises a wait of "exactly that
 * one step, never the job".
 *
 * Deliberately slower than `LANE_WAIT_MS` (5 s) in wall-clock terms: a step that
 * finishes inside the old bound would pass either way.
 */
void test("a second PR opened during a long deepen step waits for the step and succeeds", async (t) => {
  const h = await harness(t, { policy: "never", spawn: () => held.handle });
  const held = heldStep();
  t.after(() => held.release());
  await openSession(h);
  const second = addSecondPr(h.fixture, 2, 2);

  // Start the download and wait until its step really holds the clone's lane.
  const started = await fetch(`${h.clonePath}/deepen`, { method: "POST" });
  assert.equal(started.status, 200, await started.text());
  await waitUntil(() => h.deepenSteps.length === 1, "the first step to take the lane");
  assert.equal(h.deepen?.finishing(h.dir), false, "this is a STEP, not the finishing fetch");

  // The second PR of the same repo, opened while that step holds the lane.
  h.gh.respondWhen(
    "PurrPullRequest",
    prJson(h.fixture, {
      number: 2,
      commits: second.prCommits.map((oid) => ({ oid })),
      headRefOid: second.headOid,
    }),
  );
  h.gh.respondWhen(
    "compare/",
    JSON.stringify({ merge_base_commit: { sha: second.baseRefOid }, files: [] }),
  );
  const openedAt = Date.now();
  const pending = fetch(`${h.base}${prRoute(h.fixture.owner, h.fixture.repo, 2)}/session`);

  // Past the old five-second bound, with the step still running: the request is
  // waiting, not refused.
  await new Promise((resolve) => setTimeout(resolve, 5_500));
  held.release();
  const response = await pending;
  const body = await json<SessionPayload & { code?: string }>(response);
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.ok(Date.now() - openedAt > 5_000, "it really did wait out the step");
  assert.equal(body.pr.number, 2);
});

/**
 * The one wait that IS bounded: the finishing `--unshallow` is a single fetch of
 * all the remaining history, with no next step to wait for, so a foreground
 * fetch queued behind it is told rather than left spinning for minutes.
 */
void test("a refresh during the finishing fetch answers clone_busy, with copy that names it", async (t) => {
  // Every `--deepen` succeeds while changing nothing, which is what makes the
  // job escalate to `--unshallow` immediately (design §3.4.2); the finishing
  // fetch then holds the lane until this test releases it.
  const h = await harness(t, {
    policy: "never",
    spawn: (args) =>
      args.includes("--unshallow")
        ? held.handle
        : { done: Promise.resolve({ status: 0, signal: null, stderr: "" }), kill: () => {} },
  });
  const held = heldStep();
  t.after(() => held.release());
  await openSession(h);

  const started = await fetch(`${h.clonePath}/deepen`, { method: "POST" });
  assert.equal(started.status, 200, await started.text());
  await waitUntil(
    () => h.deepen?.finishing(h.dir) === true,
    "the finishing fetch to take the lane",
  );

  // Nothing new on GitHub: the clone has it all, so the refresh waits for nothing.
  await refresh(h);

  // A push the clone does not have yet has to be fetched, and that has to wait.
  const pushed = pushPrCommits(h.fixture, 1);
  serveBuild(h, {
    commits: pushed.prCommits.map((oid) => ({ oid })),
    headRefOid: pushed.headOid,
  });
  const startedAt = Date.now();
  const response = await fetch(`${h.prPath}/refresh`, { method: "POST" });
  const elapsed = Date.now() - startedAt;
  const body = await json<{ code: string; error: string; repo?: string; host?: string }>(response);
  assert.equal(response.status, 503, JSON.stringify(body));
  assert.equal(body.code, "clone_busy");
  // The PR's repo, for a tab that knows the PR by its locator alone to watch the clone.
  assert.equal(body.repo, `${h.fixture.owner}/${h.fixture.repo}`);
  assert.equal(body.host, "github.com");
  // Verb-neutral: the client (which knows whether this was an open or a refresh)
  // supplies that word, so this must not hard-code one.
  assert.match(body.error, /history download is finishing/);
  assert.doesNotMatch(body.error, /\brefresh\b/);
  assert.ok(elapsed < 20_000, `it must give up promptly, took ${elapsed}ms`);
});
