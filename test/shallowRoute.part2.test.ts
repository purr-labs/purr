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
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import type { TestContext } from "node:test";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import {
  fullBareClone,
  initShallowClone,
  makeScratchRemote,
  mergePr,
  prJson,
  scratchGit,
  scratchGitResult,
} from "./helpers/scratchRemote.ts";
import { tmpDir } from "./helpers/tmp.ts";
import type { ScratchRemote } from "./helpers/scratchRemote.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { cloneDirFor } from "../src/cloneLayout.ts";
import { createDeepener, spawnDeepenStep } from "../src/deepen.ts";
import type { Deepener, DeepenSpawn } from "../src/deepen.ts";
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

void test("eager: a policy change makes the NEXT new repo take the eager clone path", async (t) => {
  const h = await harness(t, { policy: "after-open" });
  await fetch(`${h.base}/api/storage/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idleDays: 30, maxBytes: 0, history: "eager" }),
  });

  h.gh.respondWhen("PurrPullRequest", prJson(h.fixture, { number: 2, headRefOid: "f".repeat(40) }));
  h.gh.respondWhen("compare/", JSON.stringify({ merge_base_commit: { sha: h.fixture.mergeBase } }));
  const response = await fetch(`${h.base}${prRoute("octo", "eagerrepo", 2)}/session`);
  assert.notEqual(response.status, 200);
  const clone = cloneDirFor({ host: "github.com", owner: "octo", repo: "eagerrepo" });
  assert.equal(
    scratchGitResult(clone, "cat-file", "-e", h.fixture.rootOid).status,
    0,
    "eager clone includes the root even when the PR ref is missing",
  );
});

/* ----------------------------------------------------------------- test 22 */

void test("without a Deepener the fleet is unchanged: eager clone, no --depth, clone routes 503", async (t) => {
  const h = await harness(t, { withDeepen: false, policy: "after-open" });

  h.gh.respondWhen("PurrPullRequest", prJson(h.fixture));
  const response = await fetch(`${h.prPath}/session`);
  assert.equal(response.status, 200);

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
    h.gh.requests().filter((r) => r.path.includes("/compare/")),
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
    { dir: ownDir, managed: true, mergeBase: h.fixture.mergeBase, account: h.gh.account },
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
  const compareCalls = withBase.gh.requests().filter((r) => r.path.includes("/compare/"));
  assert.equal(compareCalls.length, 1, "one compare call per build, no more");
  assert.deepEqual(compareCalls[0]?.query, { per_page: "1", page: "2" });
  assert.ok(
    compareCalls[0]?.path.includes("/compare/"),
    `the compare path: ${compareCalls[0]?.path ?? ""}`,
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
  withoutBase.gh.respondWhen("PurrPullRequest", prJson(withoutBase.fixture));
  withoutBase.gh.respondWhen("compare/", { status: 404, body: { message: "Not Found" } });
  const fallbackResponse = await fetch(`${withoutBase.prPath}/session`);
  const fallback = await json<SessionPayload>(fallbackResponse);
  assert.equal(fallback.base, withoutBase.fixture.forkOid);
  assert.notEqual(fallback.base, withoutBase.fixture.mergeBase);
});

/* --------------------- a PR whose base branch already holds its commits */

for (const clone of ["shallow", "full"] as const) {
  void test(`a merged PR still shows what it changed, and downloads no more for it (${clone} clone)`, async (t) => {
    const h = await harness(t, { policy: "never", mergesBase: true, advanceBaseAfter: 2 });
    const { fixture } = h;
    if (clone === "full") {
      mkdirSync(join(h.dir, ".."), { recursive: true });
      fullBareClone(fixture, h.dir);
    }
    const merged = mergePr(fixture);
    h.gh.respondWhen(
      "PurrPullRequest",
      prJson(fixture, { state: "MERGED", baseTip: merged, baseRefOid: fixture.mainTip }),
    );
    // What GitHub answers: the merge base of the two ends it was asked about, as they are now.
    h.gh.respondAlways("compare/", (request) => {
      const [base, head] = request.path.split("/compare/")[1]!.split("...");
      const sha = scratchGit(fixture.originDir, "merge-base", base!, head!);
      return { status: 200, body: { merge_base_commit: { sha }, files: [] } };
    });

    const session = await json<SessionPayload>(await fetch(`${h.prPath}/session`));
    assert.equal(session.base, fixture.trueMergeBase);
    assert.deepEqual(
      session.headFiles?.map((file) => file.path).toSorted(),
      scratchGit(fixture.workDir, "diff", "--name-only", fixture.trueMergeBase, fixture.headOid)
        .split("\n")
        .toSorted(),
    );
    assert.deepEqual(
      session.commits.map((commit) => commit.oid),
      fixture.prCommits,
    );
    if (clone === "shallow") {
      assert.notEqual(scratchGitResult(h.dir, "cat-file", "-e", fixture.rootOid).status, 0);
    }
  });
}

for (const branch of ["deleted", "rewritten"] as const) {
  void test(`a merged PR shows what it changed when its base branch was ${branch} since (full clone)`, async (t) => {
    const h = await harness(t, { policy: "never", mergesBase: true, advanceBaseAfter: 2 });
    const { fixture } = h;
    initShallowClone(fixture, h.dir);
    if (branch === "deleted") {
      scratchGit(h.dir, "fetch", "-q", "origin", "main:refs/heads/main");
      scratchGit(fixture.originDir, "update-ref", "-d", "refs/heads/main");
    } else {
      // The recorded tip is on no branch and not in the clone, and the branch is at the PR's head.
      scratchGit(h.dir, "fetch", "-q", "origin", `${fixture.forkOid}:refs/heads/main`);
      scratchGit(fixture.originDir, "update-ref", "refs/heads/main", fixture.headOid);
    }
    h.gh.respondWhen(
      "PurrPullRequest",
      prJson(fixture, { state: "MERGED", baseRefOid: fixture.mainTip }),
    );
    const response = await fetch(`${h.prPath}/session`);
    const session = await json<SessionPayload>(response);
    assert.equal(response.status, 200, JSON.stringify(session));
    assert.equal(session.base, fixture.trueMergeBase);
    assert.deepEqual(
      session.commits.map((commit) => commit.oid),
      fixture.prCommits,
    );
  });
}

void test("a PR whose base branch is gone, with no tip named, is read from its first commit's parent (full clone)", async (t) => {
  const h = await harness(t, { policy: "never", mergesBase: false });
  const { fixture } = h;
  initShallowClone(fixture, h.dir);
  scratchGit(h.dir, "fetch", "-q", "origin", "main:refs/heads/main");
  scratchGit(fixture.originDir, "update-ref", "-d", "refs/heads/main");
  h.gh.respondWhen("PurrPullRequest", prJson(fixture, { state: "CLOSED", baseTip: "" }));
  const response = await fetch(`${h.prPath}/session`);
  const session = await json<SessionPayload>(response);
  assert.equal(response.status, 200, JSON.stringify(session));
  assert.equal(session.base, fixture.forkOid);
});

for (const clone of ["shallow", "full"] as const) {
  void test(`a merged PR whose recorded base is lost is read from its first commit's parent, never as empty (${clone} clone)`, async (t) => {
    const h = await harness(t, { policy: "never", mergesBase: false, advanceBaseAfter: 2 });
    const { fixture } = h;
    scratchGit(fixture.originDir, "update-ref", "refs/heads/main", fixture.headOid);
    scratchGit(fixture.originDir, "reflog", "expire", "--expire=now", "--all");
    scratchGit(fixture.originDir, "gc", "-q", "--prune=now");
    assert.notEqual(
      scratchGitResult(fixture.originDir, "cat-file", "-e", fixture.mainTip).status,
      0,
    );
    if (clone === "full") {
      initShallowClone(fixture, h.dir);
      scratchGit(h.dir, "fetch", "-q", "origin", `${fixture.forkOid}:refs/heads/main`);
    }
    h.gh.respondWhen(
      "PurrPullRequest",
      prJson(fixture, { state: "MERGED", baseRefOid: fixture.mainTip }),
    );
    // GitHub cannot find the recorded base either.
    h.gh.respondAlways("compare/", (request) => {
      assert.ok(request.path.includes(`/compare/${fixture.mainTip}...`), request.path);
      return { status: 404, body: { message: "Not Found" } };
    });
    const response = await fetch(`${h.prPath}/session`);
    const session = await json<SessionPayload>(response);
    assert.equal(response.status, 200, JSON.stringify(session));
    assert.equal(session.base, fixture.forkOid);
    assert.ok((session.headFiles?.length ?? 0) > 0);
  });
}
