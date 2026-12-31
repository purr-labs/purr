// The shallow git primitives (design §6, tests 1–7): the empty bare clone,
// the depth-limited fetch and its presence check, and the blame/history
// annotations.
//
// Everything here runs against a PATH remote built by
// `test/helpers/scratchRemote.ts` — no network, no `gh`, and no credential
// helper is ever consulted (a path remote asks for none), so the default-deny
// fake `gh` is not even needed.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createFetchQueue, LaneBusyError } from "../src/fetchQueue.ts";
import { AccountChangedError } from "../src/account/account.ts";

import {
  addSecondPr,
  fullBareClone,
  makeScratchRemote,
  pushPrCommits,
  scratchGit,
  scratchGitResult,
  stackedPr,
} from "./helpers/scratchRemote.ts";
import type { ScratchRemote } from "./helpers/scratchRemote.ts";
import {
  standardBlame,
  type BlameLine,
  cloneHistoryOf,
  defaultGitRunner,
  depthLimited,
  fetchPullRequest,
  fileHistory,
  gitEnv,
  initCacheClone,
  isShallowRepository,
  remoteRepoOf,
  shallowRoots,
} from "../src/git.ts";
import type {
  FetchPullRequestOptions,
  GitRunner,
  PullRequestRange,
  PullRequestRef,
} from "../src/git.ts";

/** Standard blame's lines for `[from, to]` of `path` at `rev`. */
const blameLines = async (
  rev: string,
  path: string,
  from: number,
  to: number,
  dir: string,
): Promise<BlameLine[]> =>
  (await standardBlame(dir, rev, path, { from, to }, { ignoreRevs: true })).lines;

/** A temp root removed after the test — never a real state/cache dir. */
const scratchRoot = (t: TestContext, label: string): string => tmpDir(t, `purr-${label}-`);

/** `defaultGitRunner` with every argv recorded — the argv spy tests 3/4 need. */
const spyRunner = (): { runner: GitRunner; argv: string[][] } => {
  const argv: string[][] = [];
  return {
    argv,
    runner: {
      run: (args) => {
        argv.push(args);
        return defaultGitRunner.run(args);
      },
      tryRun: (args) => {
        argv.push(args);
        return defaultGitRunner.tryRun(args);
      },
      runWithInput: (args, input) => {
        argv.push(args);
        return defaultGitRunner.runWithInput(args, input);
      },
    },
  };
};

const prRefOf = (
  fixture: ScratchRemote,
  overrides: Partial<PullRequestRef> = {},
): PullRequestRef => ({
  number: fixture.number,
  baseRefName: "main",
  commits: fixture.prCommits.map((oid) => ({ oid })),
  ...overrides,
});

/**
 * The options a MANAGED cache clone's fetch takes: purr's own directory, and
 * GitHub's merge base as the compare endpoint would report it. `managed` is
 * load-bearing — without it `fetchPullRequest` takes the plain-fetch branch,
 * which is exactly what protects a user's own shallow clone.
 */
const managed = (
  fixture: ScratchRemote,
  dir: string,
  overrides: Partial<FetchPullRequestOptions> = {},
): FetchPullRequestOptions => ({
  dir,
  managed: true,
  mergeBase: fixture.mergeBase,
  account: fakeAccount({ host: "github.com" }),
  ...overrides,
});

/** The cache clone the shallow path fetches into, pointed at the path remote. */
const initAgainst = async (fixture: ScratchRemote, dir: string): Promise<string> => {
  await initCacheClone(`${fixture.owner}/${fixture.repo}`, dir, fixture.originDir);
  return dir;
};

const fetchArgv = (argv: string[][]): string[][] => argv.filter((args) => args.includes("fetch"));

/* ------------------------------------------------------------------ test 1 */

void test("initCacheClone writes exactly the url without credential helpers, and reads as depth-limited", async (t) => {
  const root = scratchRoot(t, "shallow-init");
  const fixture = makeScratchRemote(root, { baseCommits: 8 });
  const dir = await initAgainst(fixture, join(root, "cache"));

  assert.equal(scratchGit(dir, "config", "core.bare"), "true");
  assert.equal(scratchGit(dir, "config", "remote.origin.url"), fixture.originDir);
  const config = readFileSync(join(dir, "config"), "utf8");
  assert.ok(!config.includes("helper ="), `unexpected credential helper in config:\n${config}`);
  // No fetch refspec — the shape `gh repo clone --bare` writes, which the
  // storage design's "refs never move after clone" invariant leans on.
  assert.ok(!config.includes("fetch ="), `unexpected refspec in config:\n${config}`);

  // The path remote is laid out as `.../github.com/<owner>/<repo>.git`, so
  // `remoteRepoOf` resolves it exactly as it would a real GitHub url.
  assert.equal(await remoteRepoOf(dir, "github.com"), `${fixture.owner}/${fixture.repo}`);

  // A fresh init is NOT shallow (it is empty) — which is precisely why
  // `depthLimited` cannot just be `isShallowRepository`.
  assert.equal(await isShallowRepository(dir), false);
  assert.equal(await depthLimited(dir), true);
});

/* ------------------------------------------------------------------ test 2 */

void test("fetchPullRequest (shallow): base is GitHub's merge base, never the fork point, and the diff matches a full clone's", async (t) => {
  const root = scratchRoot(t, "shallow-fetch");
  const fixture = makeScratchRemote(root, { baseCommits: 30, prCommits: 3, mergesBase: true });
  const dir = await initAgainst(fixture, join(root, "cache"));

  const range = await fetchPullRequest(prRefOf(fixture), managed(fixture, dir));

  assert.equal(range.history, "shallow");
  assert.equal(range.head, fixture.headOid);
  assert.equal(range.base, fixture.mergeBase);
  assert.equal(range.base, fixture.trueMergeBase);
  assert.notEqual(range.base, fixture.forkOid, "the fork point is NOT the merge base here");
  assert.equal(await isShallowRepository(dir), true);

  // Every PR commit is present and none is a shallow root (a root would diff
  // against an empty tree and report the whole file as added).
  const roots = await shallowRoots(dir);
  assert.ok(roots.size > 0);
  for (const oid of fixture.prCommits) {
    assert.equal(scratchGit(dir, "cat-file", "-t", oid), "commit");
    assert.ok(!roots.has(oid), `${oid} must not be a shallow root`);
  }
  // The root commit of the whole history was NOT walked to.
  assert.ok(!roots.has(fixture.rootOid));

  // Same diff as the complete repo the fixture was built in.
  const shallowDiff = scratchGit(dir, "diff", "--shortstat", range.base, range.head);
  const fullDiff = scratchGit(fixture.workDir, "diff", "--shortstat", range.base, range.head);
  assert.equal(shallowDiff, fullDiff);
  // And the `<firstCommit>^` fallback would have been WRONG here.
  const forkDiff = scratchGit(fixture.workDir, "diff", "--shortstat", fixture.forkOid, range.head);
  assert.notEqual(forkDiff, fullDiff);
});

/* ------------------------------------------------------------------ test 3 */

void test("fetchPullRequest on a COMPLETE clone issues no --depth and leaves it complete", async (t) => {
  const root = scratchRoot(t, "full-fetch");
  const fixture = makeScratchRemote(root, { baseCommits: 12, prCommits: 3, mergesBase: true });
  const dir = fullBareClone(fixture, join(root, "full.git"));
  assert.equal(await isShallowRepository(dir), false);
  assert.equal(await depthLimited(dir), false);

  const { runner, argv } = spyRunner();
  const range = await fetchPullRequest(
    prRefOf(fixture, { baseTip: fixture.mainTip }),
    managed(fixture, dir, { runner }),
  );

  const depthFlags = argv
    .flat()
    .filter(
      (arg) => arg.startsWith("--depth") || arg.startsWith("--deepen") || arg === "--unshallow",
    );
  assert.deepEqual(
    depthFlags,
    [],
    `a complete clone must never see a depth flag: ${depthFlags.join(" ")}`,
  );
  // One plain fetch retrieves both refs.
  assert.deepEqual(fetchArgv(argv), [
    ["-C", dir, "fetch", "--quiet", "origin", `pull/${fixture.number}/head`, "refs/heads/main"],
  ]);
  assert.equal(range.history, "full");
  assert.equal(range.head, fixture.headOid);
  assert.equal(range.base, fixture.trueMergeBase, "a full clone computes the merge base locally");
  assert.equal(await isShallowRepository(dir), false);
});

/* ------------------------------------------------------------------ test 4 */

void test("presence check: a merge base outside the window is fetched by sha; a truncated commit list widens in BOUNDED rounds", async (t) => {
  const root = scratchRoot(t, "shallow-presence");

  // (a) the merge base sits outside the `--depth=<n+1>` window.
  const stale = makeScratchRemote(join(root, "a"), {
    baseCommits: 30,
    prCommits: 3,
    mergesBase: true,
    mergeBaseDistance: 9,
  });
  assert.notEqual(stale.mergeBase, stale.trueMergeBase);
  const staleDir = await initAgainst(stale, join(root, "a-cache"));
  const staleSpy = spyRunner();
  const staleRange = await fetchPullRequest(
    prRefOf(stale),
    managed(stale, staleDir, { runner: staleSpy.runner }),
  );
  assert.equal(staleRange.base, stale.mergeBase);
  assert.equal(scratchGit(staleDir, "cat-file", "-t", stale.mergeBase), "commit");
  assert.deepEqual(fetchArgv(staleSpy.argv), [
    ["-C", staleDir, "fetch", "--quiet", "--depth=4", "origin", `pull/${stale.number}/head`],
    ["-C", staleDir, "fetch", "--quiet", "--depth=1", "origin", stale.mergeBase],
  ]);

  // (b) a `commits` list truncated to 1 of 8 — GitHub's own 250 cap, in
  // miniature. `--depth=2` reaches one step back, which is not far enough for
  // the oldest PR commit, so the presence check widens. It must widen in
  // BOUNDED `--deepen=250` rounds and never reach for `--unshallow`: this runs
  // in the foreground while the user waits, and under `history: never` an
  // unshallow is precisely the download that policy exists to refuse.
  const truncated = makeScratchRemote(join(root, "b"), {
    baseCommits: 30,
    prCommits: 8,
    mergesBase: true,
  });
  const truncatedDir = await initAgainst(truncated, join(root, "b-cache"));
  const truncatedSpy = spyRunner();
  const oldest = truncated.prCommits[0]!;
  await fetchPullRequest(
    prRefOf(truncated, { commits: [{ oid: oldest }] }),
    managed(truncated, truncatedDir, { runner: truncatedSpy.runner }),
  );
  const escalations = fetchArgv(truncatedSpy.argv).map((args) =>
    args.find(
      (arg) => arg.startsWith("--depth") || arg.startsWith("--deepen") || arg === "--unshallow",
    ),
  );
  assert.deepEqual(escalations.slice(0, 2), ["--depth=2", "--deepen=250"]);
  assert.ok(
    !escalations.includes("--unshallow"),
    `a foreground presence check must never unshallow: ${escalations.join(" ")}`,
  );
  const truncatedRoots = await shallowRoots(truncatedDir);
  for (const oid of truncated.prCommits) {
    assert.equal(scratchGit(truncatedDir, "cat-file", "-t", oid), "commit");
    assert.ok(!truncatedRoots.has(oid));
  }

  // (c) no merge base from GitHub at all: `<firstCommit>^`, and NO fetch by sha.
  const noBase = makeScratchRemote(join(root, "c"), {
    baseCommits: 20,
    prCommits: 3,
    mergesBase: true,
  });
  const noBaseDir = await initAgainst(noBase, join(root, "c-cache"));
  const noBaseSpy = spyRunner();
  const noBaseRange = await fetchPullRequest(
    prRefOf(noBase),
    managed(noBase, noBaseDir, { runner: noBaseSpy.runner, mergeBase: null }),
  );
  const firstParent = scratchGit(noBase.workDir, "rev-parse", `${noBase.prCommits[0]!}^`);
  assert.equal(noBaseRange.base, firstParent);
  assert.equal(noBaseRange.base, noBase.forkOid);
  // The fork-point base reaches the merged-in base commits too, so GitHub's
  // own list stands rather than counting the base branch as the PR's work.
  assert.deepEqual(
    noBaseRange.commits.map((c) => c.oid),
    noBase.prCommits,
  );
  assert.deepEqual(fetchArgv(noBaseSpy.argv), [
    ["-C", noBaseDir, "fetch", "--quiet", "--depth=4", "origin", `pull/${noBase.number}/head`],
  ]);
});

/* ------------------------------------------------------------------ test 5 */

void test("a second PR into the same shallow clone composes: more roots, both diffs exact", async (t) => {
  const root = scratchRoot(t, "shallow-second");
  const fixture = makeScratchRemote(root, { baseCommits: 25, prCommits: 3, mergesBase: true });
  const dir = await initAgainst(fixture, join(root, "cache"));
  const first = await fetchPullRequest(prRefOf(fixture), managed(fixture, dir));
  const rootsAfterFirst = (await shallowRoots(dir)).size;

  const second = addSecondPr(fixture, 8, 2);
  const secondRange = await fetchPullRequest(
    { number: 8, baseRefName: "main", commits: second.prCommits.map((oid) => ({ oid })) },
    {
      dir,
      managed: true,
      mergeBase: second.baseRefOid,
      account: fakeAccount({ host: "github.com" }),
    },
  );

  assert.ok((await shallowRoots(dir)).size >= rootsAfterFirst);
  assert.equal(secondRange.head, second.headOid);
  assert.equal(secondRange.base, fixture.forkOid);
  for (const [range, label] of [
    [first, "first"],
    [secondRange, "second"],
  ] as const) {
    assert.equal(
      scratchGit(dir, "diff", "--shortstat", range.base, range.head),
      scratchGit(fixture.workDir, "diff", "--shortstat", range.base, range.head),
      `${label} PR's diff must match the complete repo's`,
    );
  }
});

/* ------------------------------------------------------------------ test 6 */

void test("a refresh-shaped re-fetch stays depth-limited and never walks to the root commit", async (t) => {
  const root = scratchRoot(t, "shallow-refresh");
  const fixture = makeScratchRemote(root, { baseCommits: 30, prCommits: 3, mergesBase: true });
  const dir = await initAgainst(fixture, join(root, "cache"));
  await fetchPullRequest(prRefOf(fixture), managed(fixture, dir));
  const before = Number(scratchGit(dir, "rev-list", "--count", "FETCH_HEAD"));

  const pushed = pushPrCommits(fixture, 2);
  const spy = spyRunner();
  const range = await fetchPullRequest(
    prRefOf(fixture, { commits: pushed.prCommits.map((oid) => ({ oid })) }),
    managed(fixture, dir, { runner: spy.runner }),
  );

  assert.equal(range.head, pushed.headOid);
  assert.deepEqual(fetchArgv(spy.argv), [
    ["-C", dir, "fetch", "--quiet", "--depth=6", "origin", `pull/${fixture.number}/head`],
  ]);
  assert.equal(Number(scratchGit(dir, "rev-list", "--count", "FETCH_HEAD")), before + 2);
  assert.equal(await isShallowRepository(dir), true);
  // The §2 E walk-to-root did NOT happen: the fixture's root commit is still
  // absent from the clone.
  assert.notEqual(scratchGitResult(dir, "cat-file", "-t", fixture.rootOid).status, 0);
});

/* ------------------------------------------------------------------ test 7 */

void test("shallowRoots/blame/history annotations: roots marked, PR lines exact, a complete clone's root never flagged", async (t) => {
  const root = scratchRoot(t, "shallow-annotate");
  const fixture = makeScratchRemote(root, { baseCommits: 20, prCommits: 3, mergesBase: true });
  const shallowDir = await initAgainst(fixture, join(root, "cache"));
  const range = await fetchPullRequest(prRefOf(fixture), managed(fixture, shallowDir));
  const roots = await shallowRoots(shallowDir);
  assert.ok(roots.size > 0);

  const fullDir = fullBareClone(fixture, join(root, "full.git"));
  assert.equal((await shallowRoots(fullDir)).size, 0, "a complete clone has no shallow roots");
  assert.equal(await cloneHistoryOf(fullDir), "full");
  assert.equal(await cloneHistoryOf(shallowDir), "shallow");

  // h.txt: lines 1..N are base history (attributed to a shallow root here),
  // the last lines are the PR's own.
  const total = readFileSync(join(fixture.workDir, "h.txt"), "utf8").split("\n").length - 1;
  const blamed = await blameLines(range.head, "h.txt", 1, total, shallowDir);
  const flagged = blamed.filter((line) => line.shallow === true);
  const prOwn = blamed.filter((line) => fixture.prCommits.includes(line.oid));
  assert.ok(flagged.length > 0, "at least one line is attributed to a shallow root");
  assert.ok(prOwn.length > 0, "the PR wrote some of these lines");
  for (const line of flagged) assert.ok(roots.has(line.oid));
  for (const line of prOwn) assert.equal(line.shallow, undefined);

  // The §2 J pin: a COMPLETE clone's root-commit line is a blame boundary
  // too, and must never be flagged.
  const fullBlame = await blameLines(fixture.mainTip, "f.txt", 1, 1, fullDir);
  assert.equal(fullBlame[0]?.shallow, undefined);
  assert.equal(
    fullBlame[0]?.oid,
    scratchGit(fixture.workDir, "rev-list", "--max-parents=0", "HEAD"),
  );

  // History: shallow iff its oldest returned oid is a root.
  const shallowHistory = await fileHistory(range.head, "h.txt", shallowDir);
  assert.equal(shallowHistory.history, "shallow");
  assert.ok(roots.has(shallowHistory.commits[shallowHistory.commits.length - 1]!.oid));
  const fullHistory = await fileHistory(fixture.headOid, "h.txt", fullDir);
  assert.equal(fullHistory.history, "full");
  assert.ok(fullHistory.commits.length > shallowHistory.commits.length);
});

/* ----------------------------------------- C1: the base branch's tip is NOT it */

void test("the base branch's TIP is never used as the base — only GitHub's merge base, and only if head reaches it", async (t) => {
  const root = scratchRoot(t, "shallow-basetip");
  // The shape every PR whose base moved on has, and the shape the design's own
  // check missed: `main` advances AFTER the PR's last commit and the PR does
  // not merge it, so `main`'s tip has commits head does not have. Reproduced
  // live on `cli/cli#14320`, where using the tip gave a 166-file diff for a
  // 158-file PR.
  const fixture = makeScratchRemote(root, {
    baseCommits: 20,
    prCommits: 3,
    mergesBase: false,
    advanceBaseAfter: 4,
  });
  assert.notEqual(fixture.mainTip, fixture.trueMergeBase, "the fixture must separate the two");
  const dir = await initAgainst(fixture, join(root, "cache"));

  // GitHub's merge base: the diff matches the complete repo's, exactly.
  const range = await fetchPullRequest(prRefOf(fixture), managed(fixture, dir));
  assert.equal(range.base, fixture.trueMergeBase);
  assert.equal(
    scratchGit(dir, "diff", "--shortstat", range.base, range.head),
    scratchGit(fixture.workDir, "diff", "--shortstat", fixture.trueMergeBase, fixture.headOid),
  );

  // The base TIP, handed in as if it were the merge base: purr must notice it
  // is not an ancestor and fall back rather than report the base branch's own
  // commits as this PR's. Fetched at a depth that CONNECTS it, so the check is
  // decidable — which is the case that matters, since a disconnected base is
  // one purr cannot judge and defers to GitHub on.
  const tipDir = await initAgainst(fixture, join(root, "tip-cache"));
  scratchGit(tipDir, "fetch", "--quiet", "--depth=20", "origin", "main");
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  let tipRange;
  try {
    tipRange = await fetchPullRequest(
      prRefOf(fixture),
      managed(fixture, tipDir, { mergeBase: fixture.mainTip }),
    );
  } finally {
    console.error = originalError;
  }
  assert.notEqual(tipRange.base, fixture.mainTip, "the base branch's tip must be refused");
  assert.equal(
    tipRange.base,
    scratchGit(fixture.workDir, "rev-parse", `${fixture.prCommits[0]!}^`),
    "and the documented fallback used instead",
  );
  assert.ok(
    errors.some((line) => /is not an ancestor of/.test(line)),
    `the refusal must be logged, got: ${errors.join(" | ")}`,
  );
  // The phantom-file count the wrong base produces, for the record.
  const phantom = scratchGit(tipDir, "diff", "--name-only", fixture.mainTip, tipRange.head)
    .split("\n")
    .filter(Boolean).length;
  const real = scratchGit(
    fixture.workDir,
    "diff",
    "--name-only",
    fixture.trueMergeBase,
    fixture.headOid,
  )
    .split("\n")
    .filter(Boolean).length;
  assert.ok(phantom > real, `the tip must actually over-report (${phantom} vs ${real})`);
});

/* ------------------------------ C2: a user's own shallow clone is untouched */

void test("a clone purr did not create is never depth-limited by purr, however shallow it is", async (t) => {
  const root = scratchRoot(t, "shallow-unmanaged");
  const fixture = makeScratchRemote(root, { baseCommits: 30, prCommits: 3, mergesBase: false });

  // The user's own clone, cut to 10 commits. `file://` because a plain path
  // clone ignores `--depth` outright.
  const own = join(root, "own");
  scratchGit(root, "clone", "-q", "--depth=10", "-b", "main", `file://${fixture.originDir}`, own);
  scratchGit(own, "config", "remote.origin.url", fixture.originDir);
  assert.equal(await isShallowRepository(own), true);
  const commitsBefore = Number(scratchGit(own, "rev-list", "--count", "HEAD"));
  const tipBefore = scratchGit(own, "rev-parse", "HEAD");
  assert.equal(commitsBefore, 10);

  const spy = spyRunner();
  const range = await fetchPullRequest(prRefOf(fixture), {
    dir: own,
    // The whole point: NOT managed.
    managed: false,
    runner: spy.runner,
    mergeBase: fixture.mergeBase,
    account: fakeAccount({ host: "github.com" }),
  });

  // Not one depth flag reached their repository. `--depth=k` into an ALREADY
  // shallow repo shortens it to k: without this gate their 10 commits became 1
  // and their own branch tip was recorded as a shallow root.
  const depthFlags = spy.argv
    .flat()
    .filter(
      (arg) => arg.startsWith("--depth") || arg.startsWith("--deepen") || arg === "--unshallow",
    );
  assert.deepEqual(
    depthFlags,
    [],
    `purr must not depth-limit a user's clone: ${depthFlags.join(" ")}`,
  );
  assert.equal(
    Number(scratchGit(own, "rev-list", "--count", "HEAD")),
    commitsBefore,
    "their history must be exactly as deep as they left it",
  );
  assert.ok(
    !(await shallowRoots(own)).has(tipBefore),
    "their branch tip must not become a boundary",
  );
  assert.equal(range.head, fixture.headOid);
  // Their clone stays shallow, so blame there is still annotated — served, not
  // refused, and never deepened.
  assert.equal(range.history, "shallow");

  const refreshSpy = spyRunner();
  const touched: string[] = [];
  const refreshed = await fetchPullRequest(
    prRefOf(fixture, { headRefOid: fixture.headOid, baseTip: fixture.mainTip }),
    {
      dir: own,
      managed: false,
      runner: refreshSpy.runner,
      touchFetchHead: async (path) => {
        touched.push(path);
      },
      account: fakeAccount({ host: "github.com" }),
    },
  );
  assert.equal(refreshed.head, range.head);
  assert.equal(refreshed.base, range.base);
  assert.deepEqual(fetchArgv(refreshSpy.argv), []);
  assert.deepEqual(touched, []);

  // The empty-repo case of the same rule: `git init` + a remote url in a
  // directory purr does not own is still not purr's to depth-limit.
  const bare = join(root, "theirs.git");
  scratchGit(root, "init", "-q", "--bare", bare);
  scratchGit(bare, "config", "remote.origin.url", fixture.originDir);
  const bareSpy = spyRunner();
  await fetchPullRequest(prRefOf(fixture), {
    dir: bare,
    managed: false,
    runner: bareSpy.runner,
    mergeBase: fixture.mergeBase,
    account: fakeAccount({ host: "github.com" }),
  });
  assert.deepEqual(
    bareSpy.argv.flat().filter((arg) => arg.startsWith("--depth")),
    [],
  );
  assert.equal(await isShallowRepository(bare), false, "a plain fetch leaves it complete");
});

/* --------------------------- C3: a stacked PR must not corrupt the first one */

void test("opening a stacked PR leaves the first PR's commits intact", async (t) => {
  const root = scratchRoot(t, "shallow-stacked");
  const fixture = makeScratchRemote(root, { baseCommits: 25, prCommits: 4, mergesBase: false });
  // PR 9 branches off PR 1's HEAD — the stacked-PR shape. Its depth window ends
  // ON PR 1's head, which git records as a shallow boundary even though its
  // parents are right there: `A_HEAD^` stopped resolving and `show A_HEAD`
  // diffed against the empty tree, so PR 1's last commit "added" every file in
  // the repo until PR 1 was refreshed.
  const stacked = stackedPr(fixture, 9, 2);
  const dir = await initAgainst(fixture, join(root, "cache"));

  const first = await fetchPullRequest(prRefOf(fixture), managed(fixture, dir));
  const before = fixture.prCommits.map((oid) => ({
    oid,
    files: scratchGit(dir, "show", "--format=", "--name-only", oid),
    parent: scratchGit(dir, "rev-parse", `${oid}^`),
  }));

  await fetchPullRequest(
    { number: 9, baseRefName: "pr", commits: stacked.prCommits.map((oid) => ({ oid })) },
    {
      dir,
      managed: true,
      mergeBase: fixture.headOid,
      account: fakeAccount({ host: "github.com" }),
    },
  );

  // Every one of PR 1's per-commit views is byte-identical to before.
  for (const commit of before) {
    assert.ok(
      !(await shallowRoots(dir)).has(commit.oid),
      `${commit.oid} must not become a boundary`,
    );
    assert.equal(scratchGit(dir, "rev-parse", `${commit.oid}^`), commit.parent);
    assert.equal(
      scratchGit(dir, "show", "--format=", "--name-only", commit.oid),
      commit.files,
      "a stacked PR must not change what an earlier PR's commit touched",
    );
  }
  // And the clone is still a valid, connected, shallow clone.
  assert.equal(scratchGitResult(dir, "fsck", "--no-progress", "--connectivity-only").status, 0);
  assert.equal(await isShallowRepository(dir), true);
  assert.equal(first.base, fixture.trueMergeBase);
  // The stacked PR's own commits work too.
  for (const oid of stacked.prCommits) {
    assert.ok(!(await shallowRoots(dir)).has(oid));
    assert.equal(scratchGitResult(dir, "rev-parse", `${oid}^`).status, 0);
  }
});

/* ------------------------------------ C4: no git spawn may prompt a human */

void test("gitEnv closes every interactive prompt, and every git spawn in the module uses it", async (t) => {
  const root = scratchRoot(t, "shallow-prompt");
  const env = gitEnv();
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(
    env.GIT_ASKPASS,
    "",
    "empty, not absent: absent falls through to SSH_ASKPASS and the tty",
  );
  assert.equal(env.GCM_INTERACTIVE, "never");
  // Built per CALL, not snapshotted at import: the fleet puts its fake `gh` on
  // `PATH` after this module loads, and `!gh auth git-credential` resolves `gh`
  // from `PATH` at fetch time — a frozen env would pin the wrong one forever.
  const previous = process.env.PATH;
  process.env.PATH = `/nowhere-${Date.now()}:${previous ?? ""}`;
  t.after(() => {
    process.env.PATH = previous;
  });
  assert.equal(gitEnv().PATH, process.env.PATH);
  // …and every spawn must build it per call, rather than closing over one
  // built once.
  const source = readFileSync(new URL("../src/git.ts", import.meta.url), "utf8");
  const rawSource = /export const gitRaw = .*?\n\s+new Promise/s.exec(source)?.[0];
  assert.ok(rawSource, "gitRaw must exist");
  assert.match(rawSource, /env = gitEnv\(\)/, "gitRaw's default env must be built per call");

  // Source scan: every git launch in the module goes through the launcher
  // (`spawnGit` / `execGit`), and each must reach a `gitEnv()` env, since one
  // that builds its own inherits `process.env` and can block on a prompt.
  // Checked by looking at the text FOLLOWING each call up to the next one,
  // which is where its options object lives.
  const launchAt = [...source.matchAll(/\b(?:spawnGit|execGit)\(/g)].map((match) => match.index);
  assert.ok(launchAt.length >= 2, `expected the module's git launches, found ${launchAt.length}`);
  for (const [index, at] of launchAt.entries()) {
    const call = source.slice(at, launchAt[index + 1] ?? at + 600).slice(0, 200);
    assert.match(
      call,
      /\{\s*env[\s,}]|env: gitEnv\(\)/,
      `a git launch that does not use the shared env can block on a prompt:\n${call}`,
    );
  }
  // …and nothing launches git around the launcher: the only direct builtin
  // calls are the launcher's own two defaults.
  const direct = [
    ...source.matchAll(/\b(?:spawn|execFileAsync|execFile|execFileSync|spawnSync)\("git"/g),
  ];
  assert.equal(direct.length, 2, "git must be launched only through the launcher");
  // An env a caller passes in place of the default must still start from it, or, for the local
  // policy's launches, from its allowlisted environment (which closes the prompt too).
  for (const match of source.matchAll(/(?:const env = |env: )(\{[^}]*)/g)) {
    assert.match(
      match[1] ?? "",
      /\.\.\.(?:gitEnv|localGitEnv)\(\)/,
      `an env override drops gitEnv():\n${match[0]}`,
    );
  }
  const deepenSource = readFileSync(new URL("../src/deepen.ts", import.meta.url), "utf8");
  assert.match(deepenSource, /spawnGit\(args, \{[^}]*env: gitEnv\(\)/s);

  // And a fetch that cannot authenticate fails FAST rather than waiting for
  // input — classified `auth`, not left hanging.
  const dir = join(root, "no-auth.git");
  scratchGit(root, "init", "-q", "--bare", dir);
  // A helper that produces nothing, against a host that demands credentials.
  scratchGit(dir, "config", "remote.origin.url", "https://127.0.0.1:9/purr/nope.git");
  scratchGit(dir, "config", "--add", "credential.helper", "");
  const started = Date.now();
  const result = spawnSync("git", ["-C", dir, "fetch", "--quiet", "--depth=1", "origin", "main"], {
    encoding: "utf8",
    env: gitEnv(),
    timeout: 15_000,
  });
  assert.notEqual(result.status, 0);
  assert.ok(result.signal === null, "it must exit on its own, not be killed by the timeout");
  assert.ok(Date.now() - started < 15_000);
});

void test("a shallow refresh with its commits and base present skips the fetch", async (t) => {
  const root = scratchRoot(t, "shallow-refresh-present");
  const fixture = makeScratchRemote(root, { baseCommits: 30, prCommits: 3, mergesBase: true });
  const dir = await initAgainst(fixture, join(root, "cache"));
  const pr = prRefOf(fixture, { headRefOid: fixture.headOid });
  const first = await fetchPullRequest(pr, managed(fixture, dir));
  const spy = spyRunner();
  const touched: string[] = [];
  const second = await fetchPullRequest(
    pr,
    managed(fixture, dir, {
      runner: spy.runner,
      touchFetchHead: async (path) => {
        touched.push(path);
      },
    }),
  );
  assert.equal(second.head, first.head);
  assert.equal(second.base, first.base);
  assert.deepEqual(fetchArgv(spy.argv), []);
  assert.deepEqual(touched, [dir]);
});

void test("a refresh whose commits are local does not wait for a download holding the clone", async (t) => {
  const root = scratchRoot(t, "refresh-while-downloading");
  const fixture = makeScratchRemote(root, { baseCommits: 30, prCommits: 3, mergesBase: true });
  const dir = await initAgainst(fixture, join(root, "cache"));
  const pr = prRefOf(fixture, { headRefOid: fixture.headOid, baseTip: fixture.mainTip });
  const alone = await fetchPullRequest(pr, managed(fixture, dir));

  const queue = createFetchQueue();
  const download = Promise.withResolvers<void>();
  const step = queue.runExclusive(dir, { background: true }, () => download.promise);
  const spy = spyRunner();
  const touched: string[] = [];
  const options = managed(fixture, dir, {
    queue,
    runner: spy.runner,
    touchFetchHead: async (path) => {
      touched.push(path);
    },
  });
  // Answered while the step still runs: a wait for it would never end here.
  assert.deepEqual(await fetchPullRequest(pr, options), alone);
  assert.deepEqual(touched, [dir]);
  // Its turn comes all the same, and does nothing.
  const asked = spy.argv.length;
  download.resolve();
  await step;
  await queue.runExclusive(dir, {}, () => undefined);
  assert.equal(spy.argv.length, asked);
  assert.deepEqual(fetchArgv(spy.argv), []);
});

void test("a refresh of a complete clone waits its turn", async (t) => {
  const root = scratchRoot(t, "refresh-complete-clone");
  const fixture = makeScratchRemote(root, { baseCommits: 10, prCommits: 2, mergesBase: true });
  const dir = fullBareClone(fixture, join(root, "full.git"));
  const pr = prRefOf(fixture, { headRefOid: fixture.headOid, baseTip: fixture.mainTip });
  const alone = await fetchPullRequest(pr, managed(fixture, dir));

  const queue = createFetchQueue();
  const other = Promise.withResolvers<void>();
  const section = queue.runExclusive(dir, {}, () => other.promise);
  const spy = spyRunner();
  const refresh = fetchPullRequest(pr, managed(fixture, dir, { queue, runner: spy.runner }));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(spy.argv, []);
  other.resolve();
  await section;
  assert.deepEqual(await refresh, alone);
});

void test("a refresh whose read beside a download fails or hangs is answered by its turn", async (t) => {
  const root = scratchRoot(t, "refresh-read-fails");
  const fixture = makeScratchRemote(root, { baseCommits: 30, prCommits: 3, mergesBase: true });
  const dir = await initAgainst(fixture, join(root, "cache"));
  const pr = prRefOf(fixture, { headRefOid: fixture.headOid });
  const alone = await fetchPullRequest(pr, managed(fixture, dir));

  for (const first of ["fails", "hangs"] as const) {
    const queue = createFetchQueue();
    const download = Promise.withResolvers<void>();
    const step = queue.runExclusive(dir, { background: true }, () => download.promise);
    let calls = 0;
    const runner: GitRunner = {
      ...defaultGitRunner,
      runWithInput: (args, input, env) => {
        calls += 1;
        if (calls > 1) return defaultGitRunner.runWithInput(args, input, env);
        return first === "fails"
          ? Promise.reject(new Error("spawn EAGAIN"))
          : new Promise(() => {});
      },
    };
    const refresh = fetchPullRequest(pr, managed(fixture, dir, { queue, runner }));
    setTimeout(download.resolve, 200);
    await step;
    assert.deepEqual(await refresh, alone, first);
    assert.ok(calls > 1);
  }

  // The queue gives up on the wait while the read still hangs.
  const queue = createFetchQueue();
  const download = Promise.withResolvers<void>();
  const step = queue.runExclusive(dir, { background: true }, () => download.promise);
  const hangs: GitRunner = { ...defaultGitRunner, runWithInput: () => new Promise(() => {}) };
  await assert.rejects(
    fetchPullRequest(pr, managed(fixture, dir, { queue, runner: hangs, laneTimeoutMs: 50 })),
    LaneBusyError,
  );
  download.resolve();
  await step;
});

/** Writes `dir`'s cut anew, the way git and purr do: a new file in the old one's place. */
const writeCut = (dir: string, content: string): void => {
  const path = join(dir, "shallow");
  writeFileSync(`${path}.new`, content);
  renameSync(`${path}.new`, path);
};

void test("a refresh waits for a section that wrote the clone's cut, even to put it back", async (t) => {
  const root = scratchRoot(t, "refresh-cut-moves");
  const fixture = makeScratchRemote(root, { baseCommits: 30, prCommits: 3, mergesBase: true });
  const dir = await initAgainst(fixture, join(root, "cache"));
  const pr = prRefOf(fixture, { headRefOid: fixture.headOid });
  const alone = await fetchPullRequest(pr, managed(fixture, dir));
  const cut = readFileSync(join(dir, "shallow"), "utf8");
  // Cut at the merge base too, whose parents are here: what a fetch can leave until purr tidies up.
  const wrongCut = `${cut}${fixture.trueMergeBase}\n`;

  for (const when of ["before the refresh", "during its read"] as const) {
    const queue = createFetchQueue();
    const wrote = Promise.withResolvers<void>();
    const download = Promise.withResolvers<void>();
    const step = queue.runExclusive(dir, { background: true }, async () => {
      if (when === "before the refresh") writeCut(dir, wrongCut);
      wrote.resolve();
      await download.promise;
      writeCut(dir, cut);
    });
    await wrote.promise;
    let moved = false;
    const runner: GitRunner = {
      ...defaultGitRunner,
      tryRun: async (args) => {
        const out = await defaultGitRunner.tryRun(args);
        if (when === "during its read" && !moved && args.includes("rev-list")) {
          moved = true;
          writeCut(dir, wrongCut);
          writeCut(dir, cut);
        }
        return out;
      },
    };
    let answered = false;
    const refresh = fetchPullRequest(pr, managed(fixture, dir, { queue, runner })).then((range) => {
      answered = true;
      return range;
    });
    // Reading the clone takes a small part of this.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(answered, false, when);
    assert.equal(moved, when === "during its read");
    download.resolve();
    await step;
    assert.deepEqual(await refresh, alone, when);
  }
});

void test("a refresh missing a commit is next in line from the moment it asks", async (t) => {
  const root = scratchRoot(t, "refresh-next-in-line");
  const fixture = makeScratchRemote(root, { baseCommits: 30, prCommits: 3, mergesBase: true });
  const dir = await initAgainst(fixture, join(root, "cache"));
  await fetchPullRequest(prRefOf(fixture, { headRefOid: fixture.headOid }), managed(fixture, dir));
  const pushed = pushPrCommits(fixture, 1);
  const pr = prRefOf(fixture, {
    headRefOid: pushed.headOid,
    commits: pushed.prCommits.map((oid) => ({ oid })),
  });

  const queue = createFetchQueue();
  const first = Promise.withResolvers<void>();
  const order: string[] = [];
  const step = queue.runExclusive(dir, { background: true }, () => first.promise);
  const next = queue.runExclusive(dir, { background: true }, () => {
    order.push("next step");
  });
  const runner: GitRunner = {
    ...defaultGitRunner,
    run: (args) => {
      if (args.includes("fetch")) order.push("refresh");
      return defaultGitRunner.run(args);
    },
  };
  const refresh = fetchPullRequest(pr, managed(fixture, dir, { queue, runner }));
  // The step ends while the refresh still reads the clone.
  first.resolve();
  await Promise.all([step, next]);
  assert.equal((await refresh).head, pushed.headOid);
  assert.deepEqual(order, ["refresh", "next step"]);
});

void test("a refresh whose lease has lapsed is refused beside a download too", async (t) => {
  const root = scratchRoot(t, "refresh-lapsed-lease");
  const fixture = makeScratchRemote(root, { baseCommits: 10, prCommits: 2, mergesBase: true });
  const dir = await initAgainst(fixture, join(root, "cache"));
  const pr = prRefOf(fixture, { headRefOid: fixture.headOid });
  await fetchPullRequest(pr, managed(fixture, dir));
  const account = fakeAccount({ host: "github.com" });
  const lease = await account.lease();
  account.isCurrent = () => false;

  const queue = createFetchQueue();
  const download = Promise.withResolvers<void>();
  const step = queue.runExclusive(dir, { background: true }, () => download.promise);
  const refresh = fetchPullRequest(pr, managed(fixture, dir, { queue, account, lease }));
  const refused = assert.rejects(refresh, AccountChangedError);
  setTimeout(download.resolve, 1000);
  await step;
  await refused;
});

void test("a complete-clone prefetch supplies objects for a network-free refresh", async (t) => {
  const root = scratchRoot(t, "full-prefetch");
  const fixture = makeScratchRemote(root, { baseCommits: 12, prCommits: 3, mergesBase: true });
  const dir = fullBareClone(fixture, join(root, "full.git"));
  const pushed = pushPrCommits(fixture, 1);
  const pr = prRefOf(fixture, {
    headRefOid: pushed.headOid,
    baseTip: fixture.mainTip,
    commits: pushed.prCommits.map((oid) => ({ oid })),
  });
  const before = spyRunner();
  await fetchPullRequest(
    pr,
    managed(fixture, dir, { runner: before.runner, background: true, stillCurrent: () => true }),
  );
  assert.equal(fetchArgv(before.argv).length, 1);
  const after = spyRunner();
  const range = await fetchPullRequest(pr, managed(fixture, dir, { runner: after.runner }));
  assert.equal(range.head, pushed.headOid);
  assert.equal(range.base, fixture.trueMergeBase);
  assert.deepEqual(fetchArgv(after.argv), []);
});

void test("one PR's prefetch into a shared clone leaves another PR's refresh range unchanged", async (t) => {
  const root = scratchRoot(t, "prefetch-shared-clone");
  const fixture = makeScratchRemote(root, { baseCommits: 12, prCommits: 3, mergesBase: true });
  const dir = fullBareClone(fixture, join(root, "full.git"));
  const second = addSecondPr(fixture, 2);
  // PR #1 moves upstream; then PR #2's prefetch rewrites FETCH_HEAD in the same clone.
  const pushed = pushPrCommits(fixture, 1);
  await fetchPullRequest(
    prRefOf(fixture, {
      number: 2,
      headRefOid: second.headOid,
      baseTip: fixture.mainTip,
      commits: second.prCommits.map((oid) => ({ oid })),
    }),
    managed(fixture, dir, { background: true, forceFetch: true, stillCurrent: () => true }),
  );
  const range = await fetchPullRequest(
    prRefOf(fixture, {
      headRefOid: pushed.headOid,
      baseTip: fixture.mainTip,
      commits: pushed.prCommits.map((oid) => ({ oid })),
    }),
    managed(fixture, dir),
  );
  assert.equal(range.head.trim(), pushed.headOid);
  assert.equal(range.base.trim(), fixture.trueMergeBase);
});

void test("a queued background fetch is dropped before dispatch when its session changes", async (t) => {
  const root = scratchRoot(t, "stale-prefetch");
  const fixture = makeScratchRemote(root, { baseCommits: 12, prCommits: 3, mergesBase: true });
  const dir = fullBareClone(fixture, join(root, "full.git"));
  const pushed = pushPrCommits(fixture, 1);
  const spy = spyRunner();
  const queue = createFetchQueue();
  const gate = Promise.withResolvers<void>();
  const blocker = queue.runExclusive(dir, {}, () => gate.promise);
  let generation = 1;
  const pending = fetchPullRequest(
    prRefOf(fixture, { headRefOid: pushed.headOid, baseTip: fixture.mainTip }),
    managed(fixture, dir, {
      runner: spy.runner,
      queue,
      background: true,
      stillCurrent: () => generation === 1,
    }),
  );
  assert.equal(queue.waiting(dir), 1);
  generation = 2;
  gate.resolve();
  await blocker;
  assert.equal(await pending, undefined);
  assert.deepEqual(fetchArgv(spy.argv), []);
});

void test("a head-move prefetch fetches both refs even when the observed tip is already local", async (t) => {
  const root = scratchRoot(t, "prefetch-existing-tip");
  const fixture = makeScratchRemote(root, { baseCommits: 12, prCommits: 3, mergesBase: true });
  const dir = fullBareClone(fixture, join(root, "full.git"));
  const spy = spyRunner();
  await fetchPullRequest(
    prRefOf(fixture, { headRefOid: fixture.headOid, baseTip: fixture.mainTip }),
    managed(fixture, dir, { runner: spy.runner, background: true, forceFetch: true }),
  );
  assert.deepEqual(fetchArgv(spy.argv), [
    ["-C", dir, "fetch", "--quiet", "origin", `pull/${fixture.number}/head`, "refs/heads/main"],
  ]);
});

void test("a background fetch that becomes stale before dispatch returns quietly", async (t) => {
  const root = scratchRoot(t, "stale-prefetch-midflight");
  const fixture = makeScratchRemote(root, { baseCommits: 12, prCommits: 3, mergesBase: true });
  const dir = fullBareClone(fixture, join(root, "full.git"));
  const pushed = pushPrCommits(fixture, 1);
  const spy = spyRunner();
  let current = true;
  const runner: GitRunner = {
    ...spy.runner,
    tryRun: async (args) => {
      const result = await spy.runner.tryRun(args);
      if (args.includes("check-ref-format")) current = false;
      return result;
    },
  };
  const result = await fetchPullRequest(
    prRefOf(fixture, { headRefOid: pushed.headOid, baseTip: fixture.mainTip }),
    managed(fixture, dir, {
      runner,
      background: true,
      forceFetch: true,
      stillCurrent: () => current,
    }),
  );
  assert.equal(result, undefined);
  assert.deepEqual(fetchArgv(spy.argv), []);
});

void test("fetchPullRequest (shallow): totalCommits larger than the first page fetches deep enough and every commit is present", async (t) => {
  const root = scratchRoot(t, "shallow-total-count");
  const fixture = makeScratchRemote(root, { baseCommits: 20, prCommits: 8, mergesBase: true });
  const dir = await initAgainst(fixture, join(root, "cache"));
  const spy = spyRunner();

  // First page has only 2 of the 8 commits, while totalCommits is 8.
  const range = await fetchPullRequest(
    prRefOf(fixture, {
      commits: fixture.prCommits.slice(0, 2).map((oid) => ({ oid })),
      totalCommits: 8,
    }),
    managed(fixture, dir, { runner: spy.runner }),
  );

  assert.deepEqual(fetchArgv(spy.argv), [
    ["-C", dir, "fetch", "--quiet", "--depth=9", "origin", `pull/${fixture.number}/head`],
  ]);
  const roots = await shallowRoots(dir);
  for (const oid of fixture.prCommits) {
    assert.equal(scratchGit(dir, "cat-file", "-t", oid), "commit");
    assert.ok(!roots.has(oid), `${oid} must not be a shallow root`);
  }
  assert.deepEqual(
    range.commits.map((c) => c.oid),
    fixture.prCommits,
  );
});

void test("fetchPullRequest lists a PR containing a merge commit in git's default rev-list --reverse order", async (t) => {
  const root = scratchRoot(t, "merge-commit-order");
  const fixture = makeScratchRemote(root, { baseCommits: 5, prCommits: 2, mergesBase: false });
  const work = fixture.workDir;
  const commitAt = (branch: string, file: string, content: string, sec: number): string => {
    scratchGit(work, "checkout", "-q", branch);
    const date = `2026-01-02T00:00:0${sec}Z`;
    writeFileSync(join(work, file), content);
    execFileSync("git", ["-C", work, "add", "-A"], {
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    execFileSync("git", ["-C", work, "commit", "-qm", `${branch}-${sec}`], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "scratch",
        GIT_AUTHOR_EMAIL: "scratch@example.invalid",
        GIT_COMMITTER_NAME: "scratch",
        GIT_COMMITTER_EMAIL: "scratch@example.invalid",
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    });
    return scratchGit(work, "rev-parse", "HEAD");
  };

  // Build two interleaved branches off forkOid and merge them so default
  // rev-list --reverse order (chronological: c1, s1, c2, s2, merge, c3)
  // differs from --topo-order.
  scratchGit(work, "checkout", "-qB", "pr-order", fixture.forkOid);
  scratchGit(work, "branch", "-f", "side-order", fixture.forkOid);
  const c1 = commitAt("pr-order", "pr.txt", "c1\n", 1);
  const s1 = commitAt("side-order", "side.txt", "s1\n", 2);
  const c2 = commitAt("pr-order", "pr.txt", "c2\n", 3);
  const s2 = commitAt("side-order", "side.txt", "s2\n", 4);
  scratchGit(work, "checkout", "-q", "pr-order");
  const mergeDate = "2026-01-02T00:00:05Z";
  execFileSync("git", ["-C", work, "merge", "-q", "--no-ff", "-m", "merge side", s2], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "scratch",
      GIT_AUTHOR_EMAIL: "scratch@example.invalid",
      GIT_COMMITTER_NAME: "scratch",
      GIT_COMMITTER_EMAIL: "scratch@example.invalid",
      GIT_AUTHOR_DATE: mergeDate,
      GIT_COMMITTER_DATE: mergeDate,
    },
  });
  const mergeOid = scratchGit(work, "rev-parse", "HEAD");
  const c3 = commitAt("pr-order", "pr.txt", "c3\n", 6);
  scratchGit(work, "push", "-qf", "origin", `${c3}:refs/pull/${fixture.number}/head`);

  const dir = fullBareClone(fixture, join(root, "full.git"));
  const range = await fetchPullRequest(
    {
      number: fixture.number,
      baseRefName: "main",
      commits: [{ oid: c1 }],
      totalCommits: 6,
    },
    {
      dir,
      managed: false,
      account: fakeAccount({ host: "github.com" }),
    },
  );

  assert.deepEqual(
    range.commits.map((c) => c.oid),
    [c1, s1, c2, s2, mergeOid, c3],
  );
});

const fastImportCommit = (
  mark: number,
  ref: string,
  msg: string,
  sec: number,
  from: number[],
  file: string,
): string[] => {
  const who = `scratch <s@s> ${sec} +0000`;
  const content = `${msg}\n`;
  const lines = [
    `commit ${ref}`,
    `mark :${mark}`,
    `author ${who}`,
    `committer ${who}`,
    `data ${Buffer.byteLength(msg)}`,
    msg,
  ];
  if (from.length > 0) lines.push(`from :${from[0]}`);
  for (const m of from.slice(1)) lines.push(`merge :${m}`);
  lines.push(`M 100644 inline ${file}`, `data ${Buffer.byteLength(content)}`, content);
  return lines;
};

void test("fetchPullRequest (shallow): internal diamond with commit-date inversion keeps all 4 PR commits without deepening", async (t) => {
  const root = scratchRoot(t, "shallow-diamond-skew");
  const originDir = join(root, "github.com", "octo", "skew.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", originDir]);

  const T = 1700000000;
  const stream = [
    ...Array.from({ length: 2600 }, (_, i) =>
      fastImportCommit(
        i + 1,
        "refs/heads/main",
        i === 2599 ? "fork" : `base${i}`,
        T - 100000 + i,
        i === 0 ? [] : [i],
        "f.txt",
      ),
    ).flat(),
    // P (10:00); B (child of P, committer date 09:58); A (child of P, 10:05); M = merge(A, B) (10:06).
    ...fastImportCommit(2601, "refs/heads/pr", "P", T + 600, [2600], "p.txt"),
    ...fastImportCommit(2602, "refs/heads/pr", "B", T + 480, [2601], "b.txt"),
    ...fastImportCommit(2603, "refs/heads/pr", "A", T + 900, [2601], "a.txt"),
    ...fastImportCommit(2604, "refs/heads/pr", "M", T + 960, [2603, 2602], "m.txt"),
  ];
  execFileSync("git", ["-C", originDir, "fast-import", "--quiet"], {
    input: `${stream.join("\n")}\n`,
  });
  const fork = scratchGit(originDir, "rev-parse", "refs/heads/main");
  const head = scratchGit(originDir, "rev-parse", "refs/heads/pr");
  scratchGit(originDir, "update-ref", "refs/pull/1/head", head);
  const order = scratchGit(originDir, "rev-list", "--reverse", `${fork}..${head}`).split("\n");
  assert.equal(order.length, 4);
  // B is listed first because of its older committer date, so order[0]^ is P (a PR commit).
  assert.equal(scratchGit(originDir, "rev-parse", `${order[0]!}^`), order[1]);

  const dir = join(root, "cache");
  await initCacheClone("octo/skew", dir, originDir);
  const spy = spyRunner();
  const range = await fetchPullRequest(
    {
      number: 1,
      baseRefName: "main",
      headRefOid: head,
      commits: order.map((oid) => ({ oid })),
      totalCommits: order.length,
    },
    {
      dir,
      managed: true,
      mergeBase: fork,
      account: fakeAccount({ host: "github.com" }),
      runner: spy.runner,
    },
  );

  assert.deepEqual(fetchArgv(spy.argv), [
    ["-C", dir, "fetch", "--quiet", "--depth=5", "origin", "pull/1/head"],
  ]);
  assert.deepEqual(
    range.commits.map((c) => c.oid),
    order,
  );

  // Second open takes the skip path with 0 fetches and still returns all 4 commits.
  const secondSpy = spyRunner();
  const again = await fetchPullRequest(
    {
      number: 1,
      baseRefName: "main",
      headRefOid: head,
      commits: order.map((oid) => ({ oid })),
      totalCommits: order.length,
    },
    {
      dir,
      managed: true,
      mergeBase: fork,
      account: fakeAccount({ host: "github.com" }),
      runner: secondSpy.runner,
    },
  );
  assert.deepEqual(fetchArgv(secondSpy.argv), []);
  assert.deepEqual(
    again.commits.map((c) => c.oid),
    order,
  );
});

void test("fetchPullRequest (shallow): a young repo's history never joins a PR that merged a sibling branch and then a long base advance", async (t) => {
  const root = scratchRoot(t, "shallow-young-sibling");
  const originDir = join(root, "github.com", "octo", "young.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", originDir]);

  // 50 base commits up to the fork, then 300 more on main; the PR merges a
  // sibling branch of its own and then main's tip.
  const T = 1700000000;
  const FORK = 50;
  const N = FORK + 300;
  const stream = [
    ...Array.from({ length: N }, (_, i) =>
      fastImportCommit(
        i + 1,
        "refs/heads/main",
        `base${i + 1}`,
        T - 100000 + i,
        i === 0 ? [] : [i],
        "f.txt",
      ),
    ).flat(),
    ...fastImportCommit(N + 1, "refs/heads/pr", "c1", T + 1, [FORK], "p.txt"),
    ...fastImportCommit(N + 2, "refs/heads/side", "s1", T + 2, [N + 1], "s.txt"),
    ...fastImportCommit(N + 3, "refs/heads/side", "s2", T + 3, [N + 2], "s.txt"),
    ...fastImportCommit(N + 4, "refs/heads/pr", "c2", T + 4, [N + 1], "p.txt"),
    ...fastImportCommit(N + 5, "refs/heads/pr", "Ms", T + 5, [N + 4, N + 3], "m.txt"),
    ...fastImportCommit(N + 6, "refs/heads/pr", "Mb", T + 6, [N + 5, N], "mb.txt"),
    ...fastImportCommit(N + 7, "refs/heads/pr", "c3", T + 7, [N + 6], "p.txt"),
  ];
  execFileSync("git", ["-C", originDir, "fast-import", "--quiet"], {
    input: `${stream.join("\n")}\n`,
  });
  const mainTip = scratchGit(originDir, "rev-parse", "refs/heads/main");
  const head = scratchGit(originDir, "rev-parse", "refs/heads/pr");
  scratchGit(originDir, "update-ref", "refs/pull/1/head", head);
  const order = scratchGit(originDir, "rev-list", "--reverse", `${mainTip}..${head}`).split("\n");
  assert.equal(order.length, 7);

  const dir = join(root, "cache");
  await initCacheClone("octo/young", dir, originDir);
  for (const open of ["first", "second"]) {
    const range: PullRequestRange = await fetchPullRequest(
      {
        number: 1,
        baseRefName: "main",
        headRefOid: head,
        commits: order.map((oid) => ({ oid })),
        totalCommits: order.length,
      },
      {
        dir,
        managed: true,
        mergeBase: mainTip,
        account: fakeAccount({ host: "github.com" }),
      },
    );
    assert.deepEqual(
      range.commits.map((c) => c.oid),
      order,
      `${open} open lists only the PR's commits`,
    );
  }
});

void test("fetchPullRequest (shallow): degraded no-merge-base open on a PR that merged a long base advance does not spin through --deepen rounds", async (t) => {
  const root = scratchRoot(t, "shallow-nobase-long");
  const originDir = join(root, "github.com", "octo", "nobase.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", originDir]);

  const T = 1700000000;
  const N = 2600;
  const stream = [
    ...Array.from({ length: N }, (_, i) =>
      fastImportCommit(
        i + 1,
        "refs/heads/main",
        `base${i}`,
        T - 100000 + i,
        i === 0 ? [] : [i],
        "f.txt",
      ),
    ).flat(),
    ...fastImportCommit(N + 1, "refs/heads/pr", "c1", T + 1, [100], "p.txt"),
    ...fastImportCommit(N + 2, "refs/heads/pr", "c2", T + 2, [N + 1], "p.txt"),
    ...fastImportCommit(N + 3, "refs/heads/pr", "merge main", T + 3, [N + 2, N], "m.txt"),
  ];
  execFileSync("git", ["-C", originDir, "fast-import", "--quiet"], {
    input: `${stream.join("\n")}\n`,
  });
  const head = scratchGit(originDir, "rev-parse", "refs/heads/pr");
  const mainTip = scratchGit(originDir, "rev-parse", "refs/heads/main");
  scratchGit(originDir, "update-ref", "refs/pull/1/head", head);
  const order = scratchGit(originDir, "rev-list", "--reverse", `${mainTip}..${head}`).split("\n");
  assert.equal(order.length, 3);

  const dir = join(root, "cache");
  await initCacheClone("octo/nobase", dir, originDir);
  const spy = spyRunner();
  const range = await fetchPullRequest(
    {
      number: 1,
      baseRefName: "main",
      headRefOid: head,
      commits: order.map((oid) => ({ oid })),
      totalCommits: order.length,
    },
    {
      dir,
      managed: true,
      mergeBase: null,
      account: fakeAccount({ host: "github.com" }),
      runner: spy.runner,
    },
  );

  assert.deepEqual(fetchArgv(spy.argv), [
    ["-C", dir, "fetch", "--quiet", "--depth=4", "origin", "pull/1/head"],
  ]);
  assert.equal(range.baseIsMergeBase, false);
  assert.equal(range.history, "shallow");
  assert.deepEqual(
    range.commits.map((c) => c.oid),
    order,
  );
});

void test("fetchPullRequest (shallow): deepen loop stops as soon as a round makes no progress", async (t) => {
  const root = scratchRoot(t, "shallow-no-progress");
  const fixture = makeScratchRemote(root, { baseCommits: 10, prCommits: 2, mergesBase: false });
  const dir = await initAgainst(fixture, join(root, "cache"));
  const spy = spyRunner();
  // Simulate a deepen that makes no progress (e.g. remote cannot deepen further).
  const noProgressRunner: GitRunner = {
    ...spy.runner,
    tryRun: async (args) => {
      if (args.some((a) => a.startsWith("--deepen="))) {
        spy.argv.push(args);
        return "";
      }
      return spy.runner.tryRun(args);
    },
  };

  await fetchPullRequest(
    prRefOf(fixture, {
      commits: [{ oid: fixture.prCommits[0]! }, { oid: "f".repeat(40) }],
      totalCommits: 5,
    }),
    managed(fixture, dir, { runner: noProgressRunner }),
  );

  const deepenCalls = fetchArgv(spy.argv).filter((args) =>
    args.some((a) => a.startsWith("--deepen=")),
  );
  assert.equal(deepenCalls.length, 1, "must stop after the first no-progress deepen round");
});
