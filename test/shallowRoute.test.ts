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
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import type { TestContext } from "node:test";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import {
  addSecondPr,
  fullBareClone,
  initShallowClone,
  makeScratchRemote,
  prJson,
} from "./helpers/scratchRemote.ts";
import { tmpDir } from "./helpers/tmp.ts";
import type { ScratchRemote } from "./helpers/scratchRemote.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { cloneCachePath } from "../src/sessions.ts";
import { createDeepener, spawnDeepenStep } from "../src/deepen.ts";
import type { Deepener, DeepenSpawn, StepHandle } from "../src/deepen.ts";
import { createStorageJanitor, savePolicy } from "../src/storage.ts";
import { fetchPullRequest, isShallowRepository } from "../src/git.ts";
import type {
  BlamePayload,
  ClonePayload,
  HistoryPolicy,
  HistoryPayload,
  SessionPayload,
} from "@purr/api-types";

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
      : createDeepener({ commitsTotal: () => Promise.resolve(31), spawn: spy });
  const storage = createStorageJanitor();
  if (deepen) {
    storage.attachDeepen(() => deepen.activeDirs());
    storage.attachCloneState((dir, repo) => deepen.state(dir, repo));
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
    dir: cloneCachePath({ owner: fixture.owner, repo: fixture.repo }),
    clonePath: `${base}/api/storage/clone/${fixture.owner}/${fixture.repo}`,
    prPath: `${base}/api/pr/${fixture.owner}/${fixture.repo}/${fixture.number}`,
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
  h.gh.respondWhen("pr view", prJson(h.fixture, overrides));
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

  // The fast phase, not a clone: gh was asked for the PR and nothing else.
  const cloneCalls = h.gh.calls().filter((args) => args[0] === "repo" && args[1] === "clone");
  assert.deepEqual(cloneCalls, [], "the fast path must never run `gh repo clone`");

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

  assert.deepEqual(
    {
      ...refreshed,
      clone: null,
      pr: null,
      commits: refreshedCommits,
      sinceRevs: null,
      stamp: null,
      identities: null,
    },
    {
      ...session,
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

void test("eager: a policy change makes the NEXT new repo take the old `gh repo clone` path", async (t) => {
  const h = await harness(t, { policy: "after-open" });
  await fetch(`${h.base}/api/storage/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idleDays: 30, maxBytes: 0, history: "eager" }),
  });

  // A repo with no cache clone yet. `gh repo clone` is named through a rule,
  // so the default-deny fake answers it — and records it.
  h.gh.respondWhen("repo clone", "");
  h.gh.respondWhen("pr view", prJson(h.fixture, { number: 2 }));
  h.gh.respondWhen("compare/", JSON.stringify({ merge_base_commit: { sha: h.fixture.mergeBase } }));
  const response = await fetch(`${h.base}/api/pr/octo/eagerrepo/2/session`);
  const cloneCalls = h.gh.calls().filter((args) => args[0] === "repo" && args[1] === "clone");
  assert.equal(
    cloneCalls.length,
    1,
    `expected exactly one gh repo clone, got ${cloneCalls.length}`,
  );
  assert.ok(
    cloneCalls[0]?.includes("--bare"),
    `not a bare clone: ${cloneCalls[0]?.join(" ") ?? ""}`,
  );
  // The fake `gh` clones nothing, so the session build itself cannot succeed —
  // the point of this test is which clone command purr chose.
  assert.notEqual(response.status, 200);
});

/* ----------------------------------------------------------------- test 22 */

void test("without a Deepener the fleet is unchanged: gh repo clone, no --depth, clone routes 503", async (t) => {
  const h = await harness(t, { withDeepen: false, policy: "after-open" });

  // Even with `history: after-open` saved, no `Deepener` means no shallow path.
  h.gh.respondWhen("repo clone", "");
  h.gh.respondWhen("pr view", prJson(h.fixture));
  await fetch(`${h.prPath}/session`);
  const cloneCalls = h.gh.calls().filter((args) => args[0] === "repo" && args[1] === "clone");
  assert.equal(cloneCalls.length, 1, "the pre-feature clone path, verbatim");

  const read = await fetch(h.clonePath);
  assert.equal(read.status, 503);
  assert.equal((await json<{ code: string }>(read)).code, "deepen_disabled");
});

/* --------------------------------- a complete clone never sees a --depth */

void test("a session on a COMPLETE clone never receives a --depth fetch, whatever the policy says", async (t) => {
  const h = await harness(t, { policy: "after-open" });
  // A real complete clone at the cache path: `resolveRepoDir` finds it healthy
  // and reuses it, so `fetchPullRequest` must take its full-clone branch —
  // `--depth` into a complete clone would make it SHALLOW.
  mkdirSync(join(h.dir, ".."), { recursive: true });
  rmSync(h.dir, { recursive: true, force: true });
  fullBareClone(h.fixture, h.dir);
  assert.equal(await isShallowRepository(h.dir), false);

  const session = await openSession(h);
  assert.deepEqual(session.clone, { managed: true, history: "full" });
  assert.equal(session.base, h.fixture.trueMergeBase, "computed locally, as it always was");
  // And computed locally means NO network round trip for it: a complete clone
  // has the whole graph, so asking GitHub would be a wasted call on every open.
  assert.deepEqual(
    h.gh.calls().filter((args) => args.some((arg) => arg.includes("/compare/"))),
    [],
  );
  assert.equal(await isShallowRepository(h.dir), false, "still complete after the fetch");
  assert.deepEqual(h.deepenSteps, [], "nothing to deepen");
  await tick();
  assert.equal((await json<ClonePayload>(await fetch(h.clonePath))).state, "full");
});

/* ------------------------ a clone purr did not create is never touched */

void test("a shallow clone purr did NOT create is annotated but never deepened", async (t) => {
  const h = await harness(t, { policy: "after-open" });
  // The user's own clone, OUTSIDE the cache: shallow (they cloned it with
  // `--depth`), and pointed at by the state file's `repoPath`, which
  // `resolveRepoDir` prefers over the cache.
  const ownDir = join(h.fixture.workDir, "..", "user-own.git");
  initShallowClone(h.fixture, ownDir);
  await fetchPullRequest(
    {
      number: h.fixture.number,
      baseRefName: "main",
      commits: h.fixture.prCommits.map((oid) => ({ oid })),
    },
    { dir: ownDir, managed: true, mergeBase: h.fixture.mergeBase },
  );
  assert.equal(await isShallowRepository(ownDir), true);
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
  assert.deepEqual(
    session.clone,
    { managed: false, history: "shallow" },
    "shallow, and NOT purr's to deepen",
  );
  await tick();
  assert.deepEqual(
    h.deepenSteps,
    [],
    "purr never runs a fetch job in a directory it did not create",
  );
  assert.ok(!existsSync(h.dir), "and it did not build a cache clone alongside it");

  // Blame is still served, still annotated — the panel works, it just says how
  // far it can be trusted.
  const blame = await json<BlamePayload>(await fetch(`${h.prPath}/blame?path=h.txt&from=1&to=1`));
  assert.equal(blame.history, "shallow");
  assert.equal(blame.lines[0]?.shallow, true);
  await tick();
  assert.deepEqual(h.deepenSteps, [], "not even on demand");
});

/* ------------------------- merge-base fallback order, through the server */

void test("merge-base order: the compare endpoint wins; <firstCommit>^ only when it answers nothing", async (t) => {
  // A fixture where the base branch's TIP and the merge base genuinely
  // differ — the shape that made this a critical bug, and without which the
  // assertions below would be vacuous.
  // `mergesBase` AND `advanceBaseAfter` together make all three candidates
  // distinct: the fork point (what `<firstCommit>^` gives), the merged-in base
  // tip (the real merge base), and `main`'s current tip (what purr used to
  // trust). Without that separation these assertions would be vacuous.
  const withBase = await harness(t, {
    policy: "never",
    mergesBase: true,
    advanceBaseAfter: 4,
  });
  assert.notEqual(withBase.fixture.mainTip, withBase.fixture.mergeBase);
  const session = await openSession(withBase);
  assert.equal(session.base, withBase.fixture.mergeBase);
  assert.notEqual(
    session.base,
    withBase.fixture.forkOid,
    "the fork point is what `<firstCommit>^` would have given",
  );
  // And the base branch's TIP — the field purr used to trust — was reported on
  // the same `pr view` call and deliberately ignored.
  assert.notEqual(session.base, withBase.fixture.mainTip);
  const compareCalls = withBase.gh
    .calls()
    .filter((args) => args.some((arg) => arg.includes("/compare/")));
  assert.equal(compareCalls.length, 1, "one compare call per build, no more");
  assert.ok(
    compareCalls[0]?.some((arg) => arg.includes("per_page=1&page=2")),
    `the cheap page: ${compareCalls[0]?.join(" ") ?? ""}`,
  );

  // A `gh` that cannot answer the compare call at all (offline, an old gh, a
  // repo it cannot see): the documented fallback, which is the FORK point —
  // approximate for a base-merging PR, and exactly why the compare endpoint is
  // preferred whenever it answers.
  const withoutBase = await harness(t, {
    policy: "never",
    mergesBase: true,
    advanceBaseAfter: 4,
  });
  withoutBase.gh.respondWhen("pr view", prJson(withoutBase.fixture));
  withoutBase.gh.respondWhen("compare/", "!error:gh: could not resolve to a Repository");
  const fallbackResponse = await fetch(`${withoutBase.prPath}/session`);
  const fallback = await json<SessionPayload>(fallbackResponse);
  assert.equal(fallback.base, withoutBase.fixture.forkOid);
  assert.notEqual(fallback.base, withoutBase.fixture.mergeBase);
});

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
    { dir: ownDir, managed: true, mergeBase: h.fixture.mergeBase },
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
    "pr view",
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
  const pending = fetch(`${h.base}/api/pr/${h.fixture.owner}/${h.fixture.repo}/2/session`);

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

  serveBuild(h);
  const startedAt = Date.now();
  const response = await fetch(`${h.prPath}/refresh`, { method: "POST" });
  const elapsed = Date.now() - startedAt;
  const body = await json<{ code: string; error: string }>(response);
  assert.equal(response.status, 503, JSON.stringify(body));
  assert.equal(body.code, "clone_busy");
  // Verb-neutral: the client (which knows whether this was an open or a refresh)
  // supplies that word, so this must not hard-code one.
  assert.match(body.error, /history download is finishing/);
  assert.doesNotMatch(body.error, /\brefresh\b/);
  assert.ok(elapsed < 20_000, `it must give up promptly, took ${elapsed}ms`);
});
