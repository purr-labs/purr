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
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import type { TestContext } from "node:test";

import { installFakeGh } from "./helpers/fakeGh.ts";
import {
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
import type { DeepenSpawn } from "../src/deepen.ts";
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

interface Harness {
  base: string;
  fixture: ScratchRemote;
  gh: ReturnType<typeof installFakeGh>;
  dir: string;
  clonePath: string;
  prPath: string;
  deepenSteps: string[][];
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
  });
  savePolicy({ idleDays: 30, maxBytes: 0, history: options.policy ?? "after-open" });

  const gh = installFakeGh(t, { defaultDeny: true });
  const deepenSteps: string[][] = [];
  const spy: DeepenSpawn = (args, onStderr) => {
    deepenSteps.push(args);
    return spawnDeepenStep(args, onStderr);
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
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return {
    base,
    fixture,
    gh,
    dir: cloneCachePath({ owner: fixture.owner, repo: fixture.repo }),
    clonePath: `${base}/api/storage/clone/${fixture.owner}/${fixture.repo}`,
    prPath: `${base}/api/pr/${fixture.owner}/${fixture.repo}/${fixture.number}`,
    deepenSteps,
  };
};

const openSession = async (
  h: Harness,
  overrides: Parameters<typeof prJson>[1] = {},
): Promise<SessionPayload> => {
  h.gh.respondWhen("pr view", prJson(h.fixture, overrides));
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
  h.gh.respondWhen("pr view", prJson(h.fixture));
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

void test("a first open builds a shallow cache clone, serves an exact session, and deepens it afterwards", async (t) => {
  const h = await harness(t, { policy: "after-open" });

  const session = await openSession(h);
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
  assert.equal(isShallowRepository(h.dir), false);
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
  assert.deepEqual(
    { ...refreshed, clone: null, pr: null },
    { ...session, clone: null, pr: null },
    "nothing the review shows changed when the history arrived",
  );
});

/* ----------------------------------------------------------------- test 20 */

void test("on-demand: no job after the open, blame annotates and starts one, and repaints exact once full", async (t) => {
  const h = await harness(t, { policy: "on-demand" });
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
  assert.ok(armed.state === "deepening" || armed.state === "full", armed.state);
  await waitForState(h, "full");

  // A rebuilt session (the panel's own queries are keyed on the PR, and the
  // server caches blame per session) reports exact data with no annotation.
  await refresh(h);
  const exactBlame = await json<BlamePayload>(await fetch(blameUrl));
  assert.equal(exactBlame.history, "full");
  assert.equal(exactBlame.lines[0]?.shallow, undefined);
  // And the annotation was earning its keep: the shallow answer named the
  // ROOT the depth fetch cut at, the complete one names the line's real
  // author — which is exactly what `shallow: true` was warning about.
  assert.notEqual(exactBlame.lines[0]?.oid, blame.lines[0]?.oid);
  const exactHistory = await json<HistoryPayload>(await fetch(historyUrl));
  assert.equal(exactHistory.history, "full");
  assert.ok(exactHistory.commits.length > history.commits.length);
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
  assert.equal(isShallowRepository(h.dir), false);

  const session = await openSession(h);
  assert.deepEqual(session.clone, { managed: true, history: "full" });
  assert.equal(session.base, h.fixture.trueMergeBase, "computed locally, as it always was");
  assert.equal(isShallowRepository(h.dir), false, "still complete after the fetch");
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
      baseRefOid: h.fixture.mergeBase,
    },
    ownDir,
  );
  assert.equal(isShallowRepository(ownDir), true);
  writeFileSync(
    join(
      process.env.PURR_STATE_DIR ?? "",
      `${h.fixture.owner}__${h.fixture.repo}__${h.fixture.number}.json`,
    ),
    JSON.stringify({ approved: {}, collapsed: [], labels: [], repoPath: ownDir }),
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

void test("merge-base order: baseRefOid wins; <firstCommit>^ only when it is absent", async (t) => {
  const withBase = await harness(t, { policy: "never" });
  const session = await openSession(withBase);
  assert.equal(session.base, withBase.fixture.mergeBase);
  assert.notEqual(
    session.base,
    withBase.fixture.forkOid,
    "the fork point is what `<firstCommit>^` would have given",
  );

  // The same fixture with a `gh` that emits no `baseRefOid` at all: the
  // fallback, which is the FORK point — approximate for this base-merging PR,
  // and exactly why `baseRefOid` is preferred whenever it exists.
  const withoutBase = await harness(t, { policy: "never" });
  const fallback = await openSession(withoutBase, { baseRefOid: null });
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
