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
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import type { TestContext } from "node:test";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";

import { makeScratchRemote, prJson } from "./helpers/scratchRemote.ts";
import { tmpDir } from "./helpers/tmp.ts";
import type { ScratchRemote } from "./helpers/scratchRemote.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { cloneDirFor } from "../src/cloneLayout.ts";
import { createDeepener, spawnDeepenStep } from "../src/deepen.ts";
import type { Deepener, DeepenSpawn } from "../src/deepen.ts";
import { createStorageJanitor, savePolicy } from "../src/storage.ts";
import { isShallowRepository } from "../src/git.ts";
import { createDisposerScope } from "../src/cache.ts";
import type {
  BlamePayload,
  ClonePayload,
  HistoryPolicy,
  HistoryPayload,
  SessionPayload,
} from "@purr/api-types";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";

/** A PR's route prefix on github.com, named by its locator as the client names it. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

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
    open: false,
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
    clonePath: `${base}/api/storage/clone/${fixture.owner}/${fixture.repo}`,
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

const waitForState = async (h: Harness, want: string): Promise<ClonePayload> => {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const payload = await json<ClonePayload>(await fetch(h.clonePath));
    if (payload.state === want) return payload;
    await tick();
  }
  throw new Error(`clone never reached ${want}`);
};

/* ----------------------------------------------------------------- test 19 */

void test("a first open builds a shallow cache clone, serves the shallow session, and deepens it afterwards; a merge from the base is PR-relative once the history arrives", async (t) => {
  // The download's steps wait until the shallow session has been read: the
  // payload is built when first asked for, and a small fixture could
  // otherwise finish deepening before then.
  const held: { open: (() => void) | null } = { open: null };
  const gate = new Promise<void>((resolve) => {
    held.open = resolve;
  });
  t.after(() => held.open?.());
  const h = await harness(t, {
    policy: "after-open",
    spawn: (args, onStderr) => {
      const step = gate.then(() => spawnDeepenStep(args, onStderr));
      return {
        done: step.then((started) => started.done),
        kill: (signal) => {
          void step.then((started) => started.kill(signal));
        },
      };
    },
  });

  const session = await openSession(h);
  held.open?.();
  assert.deepEqual(session.clone, { managed: true, history: "shallow" });
  assert.equal(session.base, h.fixture.mergeBase, "GitHub's merge base, not the fork point");
  assert.notEqual(session.base, h.fixture.forkOid);
  assert.equal(session.head, h.fixture.headOid);
  assert.ok(existsSync(h.dir));

  // The job started after the build, and finishes.
  const running = await json<ClonePayload>(await fetch(h.clonePath));
  assert.ok(
    running.state === "deepening" || running.state === "full",
    `expected a job to be under way, got ${running.state}`,
  );
  const done = await waitForState(h, "full");
  assert.equal(done.progress, null);
  assert.equal(await isShallowRepository(h.dir), false);
  assert.ok(h.deepenSteps.length >= 1);
  for (const args of h.deepenSteps) {
    assert.ok(args.includes("+refs/heads/*:refs/heads/*"), args.join(" "));
    assert.ok(
      args.some((arg) => arg.startsWith("--deepen=")),
      `a deepen step must never use --depth: ${args.join(" ")}`,
    );
  }

  // Once complete, the SAME session payload reports a full clone, and its
  // diff-shaped fields are byte-identical to the shallow answer.
  const refreshed = await refresh(h);
  assert.deepEqual(refreshed.clone, { managed: true, history: "full" });
  assert.equal(refreshed.base, h.fixture.mergeBase);

  const mergeIndex = session.commits.findIndex((c) => c.parents && c.parents.length > 1);
  assert.ok(mergeIndex >= 0, "fixture should have a merge commit");

  const shallowMerge = session.commits[mergeIndex]!;
  if (!shallowMerge) throw new Error("No merge commit found");
  const replayedMerge = refreshed.commits[mergeIndex]!;
  if (!replayedMerge) throw new Error("No replayed merge found");

  assert.equal(shallowMerge.baseline, "approximate");
  assert.equal(shallowMerge.baselineReason, "shallow");
  assert.ok(shallowMerge.files.length > 0, "shallow merge shows plain diff");

  assert.equal(replayedMerge.baseline, "replayed");
  assert.equal(replayedMerge.baselineReason, undefined);
  assert.equal(replayedMerge.files.length, 0, "replayed merge shows no files");

  const sessionCommits = [...session.commits];
  sessionCommits.splice(mergeIndex, 1);
  const refreshedCommits = [...refreshed.commits];
  refreshedCommits.splice(mergeIndex, 1);

  // A refresh also answers with the poller's stamped checks; the session read does not.
  const { refreshedChecks, ...refreshedBody } = refreshed;
  assert.ok(refreshedChecks?.stamp, "the refresh answer carries the poller's stamped checks");

  assert.deepEqual(
    {
      ...refreshedBody,
      snapshotId: null,
      clone: null,
      pr: null,
      commits: refreshedCommits,
      sinceRevs: null,
      stamp: null,
      identities: null,
    },
    {
      ...session,
      snapshotId: null,
      clone: null,
      pr: null,
      commits: sessionCommits,
      sinceRevs: null,
      stamp: null,
      identities: null,
    },
    "non-merge commits are unchanged when history arrived",
  );
  assert.ok(refreshed.stamp.revision > session.stamp.revision, "refresh stamp is higher");
});

/* ----------------------------------------------------------------- test 20 */

void test("on-demand: no job after the open, blame annotates and starts one, and repaints exact once full", async (t) => {
  // The download's steps wait for the shallow answers below to be read: blame
  // and history are async, so an unheld step could complete in between.
  const held: { open: (() => void) | null } = { open: null };
  const gate = new Promise<void>((resolve) => {
    held.open = resolve;
  });
  t.after(() => held.open?.());
  const h = await harness(t, {
    policy: "on-demand",
    spawn: (args, onStderr) => {
      const step = gate.then(() => spawnDeepenStep(args, onStderr));
      return {
        done: step.then((started) => started.done),
        kill: (signal) => {
          void step.then((started) => started.kill(signal));
        },
      };
    },
  });
  const session = await openSession(h);
  assert.deepEqual(session.clone, { managed: true, history: "shallow" });

  await tick();
  assert.equal((await json<ClonePayload>(await fetch(h.clonePath))).state, "shallow");
  assert.deepEqual(h.deepenSteps, [], "nothing downloads until something needs it");

  // h.txt's first line is base history the depth fetch cut off, so blame
  // attributes it to a shallow root.
  const blameUrl = `${h.prPath}/blame?path=h.txt&from=1&to=1`;
  const blame = await json<BlamePayload>(await fetch(blameUrl));
  assert.equal(blame.history, "shallow");
  assert.equal(blame.lines[0]?.shallow, true);
  const historyUrl = `${h.prPath}/history?path=h.txt`;
  const history = await json<HistoryPayload>(await fetch(historyUrl));
  assert.equal(history.history, "shallow");

  // …and that request is what armed the download.
  const armed = await json<ClonePayload>(await fetch(h.clonePath));
  assert.equal(armed.state, "deepening");
  held.open?.();
  await waitForState(h, "full");

  // N1: the SAME request, on the SAME session, with no refresh in between —
  // which is exactly what the client sends when the chip sees `full` and
  // invalidates the blame/history queries. The per-session caches used to answer
  // it with the shallow result it was trying to replace (they were keyed by
  // `rev\x1fpath` alone, and nothing cleared them when the clone completed), so
  // a finished download left a wrong attribution on screen, presented as
  // current, until something rebuilt the session. This test asked for a refresh
  // first and therefore encoded the bug.
  const exactBlame = await json<BlamePayload>(await fetch(blameUrl));
  assert.equal(exactBlame.history, "full");
  assert.equal(exactBlame.lines[0]?.shallow, undefined);
  // And the annotation was earning its keep: the shallow answer named the
  // ROOT the depth fetch cut at, the complete one names the line's real
  // author — which is exactly what `shallow: true` was warning about.
  assert.notEqual(exactBlame.lines[0]?.oid, blame.lines[0]?.oid);
  const exactHistory = await json<HistoryPayload>(await fetch(historyUrl));
  assert.equal(exactHistory.history, "full");
  assert.ok(
    exactHistory.commits.length > history.commits.length,
    `the complete history must be longer: ${exactHistory.commits.length} vs ${history.commits.length}`,
  );

  // A refresh changes nothing, because there was nothing left to correct.
  await refresh(h);
  const afterRefresh = await json<BlamePayload>(await fetch(blameUrl));
  assert.equal(afterRefresh.lines[0]?.oid, exactBlame.lines[0]?.oid);
});

/* ----------------------------------------------------------------- test 21 */

void test("never: no job from an open OR a blame; POST deepen still starts one", async (t) => {
  const h = await harness(t, { policy: "never" });
  await openSession(h);
  await tick();
  assert.equal((await json<ClonePayload>(await fetch(h.clonePath))).state, "shallow");

  await fetch(`${h.prPath}/blame?path=h.txt&from=1&to=1`);
  await fetch(`${h.prPath}/history?path=h.txt`);
  await tick();
  assert.equal(
    (await json<ClonePayload>(await fetch(h.clonePath))).state,
    "shallow",
    "under `never`, nothing but an explicit request downloads history",
  );
  assert.deepEqual(h.deepenSteps, []);

  const started = await json<ClonePayload>(
    await fetch(`${h.clonePath}/deepen`, { method: "POST" }),
  );
  assert.equal(started.state, "deepening");
  await waitForState(h, "full");
});

void test("refresh reuses the merge base when head and live base tip are unchanged", async (t) => {
  const h = await harness(t, { policy: "never" });
  const first = await openSession(h);
  const next = await refresh(h);
  assert.equal(next.base, first.base);
  assert.equal(h.gh.requests().filter((r) => r.path.includes("/compare/")).length, 1);
});

void test("a fallback base is retried on the next unchanged refresh", async (t) => {
  const h = await harness(t, { policy: "never", mergesBase: true });
  h.gh.respondWhen("compare/", "!error");
  const first = await openSession(h);
  const next = await refresh(h);
  assert.notEqual(first.base, h.fixture.trueMergeBase);
  assert.equal(next.base, h.fixture.trueMergeBase);
  assert.equal(h.gh.requests().filter((r) => r.path.includes("/compare/")).length, 2);
});
