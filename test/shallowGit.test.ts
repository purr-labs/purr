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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

import {
  addSecondPr,
  fullBareClone,
  makeScratchRemote,
  pushPrCommits,
  scratchGit,
  scratchGitResult,
} from "./helpers/scratchRemote.ts";
import type { ScratchRemote } from "./helpers/scratchRemote.ts";
import {
  blameLines,
  cloneHistoryOf,
  defaultGitRunner,
  depthLimited,
  fetchPullRequest,
  fileHistory,
  initCacheClone,
  isShallowRepository,
  remoteRepoOf,
  shallowRoots,
} from "../src/git.ts";
import type { GitRunner, PullRequestRef } from "../src/git.ts";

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
  baseRefOid: fixture.mergeBase,
  ...overrides,
});

/** The cache clone the shallow path fetches into, pointed at the path remote. */
const initAgainst = (fixture: ScratchRemote, dir: string): string => {
  initCacheClone(`${fixture.owner}/${fixture.repo}`, dir, fixture.originDir);
  return dir;
};

const fetchArgv = (argv: string[][]): string[][] => argv.filter((args) => args.includes("fetch"));

/* ------------------------------------------------------------------ test 1 */

void test("initCacheClone writes exactly the url + the two credential helpers, and reads as depth-limited", async (t) => {
  const root = scratchRoot(t, "shallow-init");
  const fixture = makeScratchRemote(root, { baseCommits: 8 });
  const dir = initAgainst(fixture, join(root, "cache"));

  assert.equal(scratchGit(dir, "config", "core.bare"), "true");
  assert.equal(scratchGit(dir, "config", "remote.origin.url"), fixture.originDir);
  // The empty reset FIRST (it is what masks a user's global helpers), then
  // gh's own. Read off the config file, since `git config --get-all` output
  // starts with an empty line that any trim would swallow.
  const config = readFileSync(join(dir, "config"), "utf8");
  assert.match(config, /\n\thelper =\s*\n\thelper = !gh auth git-credential\n/);
  // No fetch refspec — the shape `gh repo clone --bare` writes, which the
  // storage design's "refs never move after clone" invariant leans on.
  assert.ok(!config.includes("fetch ="), `unexpected refspec in config:\n${config}`);

  // The path remote is laid out as `.../github.com/<owner>/<repo>.git`, so
  // `remoteRepoOf` resolves it exactly as it would a real GitHub url.
  assert.equal(remoteRepoOf(dir), `${fixture.owner}/${fixture.repo}`);

  // A fresh init is NOT shallow (it is empty) — which is precisely why
  // `depthLimited` cannot just be `isShallowRepository`.
  assert.equal(isShallowRepository(dir), false);
  assert.equal(depthLimited(dir), true);
});

/* ------------------------------------------------------------------ test 2 */

void test("fetchPullRequest (shallow): base is GitHub's merge base, never the fork point, and the diff matches a full clone's", async (t) => {
  const root = scratchRoot(t, "shallow-fetch");
  const fixture = makeScratchRemote(root, { baseCommits: 30, prCommits: 3, mergesBase: true });
  const dir = initAgainst(fixture, join(root, "cache"));

  const range = await fetchPullRequest(prRefOf(fixture), dir);

  assert.equal(range.history, "shallow");
  assert.equal(range.head, fixture.headOid);
  assert.equal(range.base, fixture.mergeBase);
  assert.equal(range.base, fixture.trueMergeBase);
  assert.notEqual(range.base, fixture.forkOid, "the fork point is NOT the merge base here");
  assert.equal(isShallowRepository(dir), true);

  // Every PR commit is present and none is a shallow root (a root would diff
  // against an empty tree and report the whole file as added).
  const roots = shallowRoots(dir);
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
  assert.equal(isShallowRepository(dir), false);
  assert.equal(depthLimited(dir), false);

  const { runner, argv } = spyRunner();
  const range = await fetchPullRequest(prRefOf(fixture), dir, runner);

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
  // The unchanged sequence: plain PR fetch, rev-parse, plain base fetch, merge-base.
  assert.deepEqual(fetchArgv(argv), [
    ["-C", dir, "fetch", "--quiet", "origin", `pull/${fixture.number}/head`],
    ["-C", dir, "fetch", "--quiet", "origin", "main"],
  ]);
  assert.equal(range.history, "full");
  assert.equal(range.head, fixture.headOid);
  assert.equal(range.base, fixture.trueMergeBase, "a full clone computes the merge base locally");
  assert.equal(isShallowRepository(dir), false);
});

/* ------------------------------------------------------------------ test 4 */

void test("presence check: a stale baseRefOid is fetched by sha; a truncated commit list escalates deepen then unshallow", async (t) => {
  const root = scratchRoot(t, "shallow-presence");

  // (a) `baseRefOid` outside the `--depth=<n+1>` window.
  const stale = makeScratchRemote(join(root, "a"), {
    baseCommits: 30,
    prCommits: 3,
    mergesBase: true,
    mergeBaseDistance: 9,
  });
  assert.notEqual(stale.mergeBase, stale.trueMergeBase);
  const staleDir = initAgainst(stale, join(root, "a-cache"));
  const staleSpy = spyRunner();
  const staleRange = await fetchPullRequest(prRefOf(stale), staleDir, staleSpy.runner);
  assert.equal(staleRange.base, stale.mergeBase);
  assert.equal(scratchGit(staleDir, "cat-file", "-t", stale.mergeBase), "commit");
  assert.deepEqual(fetchArgv(staleSpy.argv), [
    ["-C", staleDir, "fetch", "--quiet", "--depth=4", "origin", `pull/${stale.number}/head`],
    ["-C", staleDir, "fetch", "--quiet", "--depth=1", "origin", stale.mergeBase],
  ]);

  // (b) a `commits` list truncated to 1 of 8 (GitHub's own 250 cap, in
  // miniature): `--depth=2` reaches one step back and `--deepen=2` three,
  // neither far enough for the oldest PR commit — so both escalations run,
  // in order, and the final `--unshallow` of that one ref is what fixes it.
  const truncated = makeScratchRemote(join(root, "b"), {
    baseCommits: 30,
    prCommits: 8,
    mergesBase: true,
  });
  const truncatedDir = initAgainst(truncated, join(root, "b-cache"));
  const truncatedSpy = spyRunner();
  const oldest = truncated.prCommits[0]!;
  await fetchPullRequest(
    prRefOf(truncated, { commits: [{ oid: oldest }] }),
    truncatedDir,
    truncatedSpy.runner,
  );
  const escalations = fetchArgv(truncatedSpy.argv).map((args) =>
    args.find(
      (arg) => arg.startsWith("--depth") || arg.startsWith("--deepen") || arg === "--unshallow",
    ),
  );
  assert.deepEqual(escalations.slice(0, 3), ["--depth=2", "--deepen=2", "--unshallow"]);
  const truncatedRoots = shallowRoots(truncatedDir);
  for (const oid of truncated.prCommits) {
    assert.equal(scratchGit(truncatedDir, "cat-file", "-t", oid), "commit");
    assert.ok(!truncatedRoots.has(oid));
  }

  // (c) no `baseRefOid` at all: `<firstCommit>^`, and NO fetch by sha.
  const noBase = makeScratchRemote(join(root, "c"), {
    baseCommits: 20,
    prCommits: 3,
    mergesBase: true,
  });
  const noBaseDir = initAgainst(noBase, join(root, "c-cache"));
  const noBaseSpy = spyRunner();
  const noBaseRange = await fetchPullRequest(
    prRefOf(noBase, { baseRefOid: undefined }),
    noBaseDir,
    noBaseSpy.runner,
  );
  const firstParent = scratchGit(noBase.workDir, "rev-parse", `${noBase.prCommits[0]!}^`);
  assert.equal(noBaseRange.base, firstParent);
  assert.equal(noBaseRange.base, noBase.forkOid);
  assert.deepEqual(fetchArgv(noBaseSpy.argv), [
    ["-C", noBaseDir, "fetch", "--quiet", "--depth=4", "origin", `pull/${noBase.number}/head`],
  ]);
});

/* ------------------------------------------------------------------ test 5 */

void test("a second PR into the same shallow clone composes: more roots, both diffs exact", async (t) => {
  const root = scratchRoot(t, "shallow-second");
  const fixture = makeScratchRemote(root, { baseCommits: 25, prCommits: 3, mergesBase: true });
  const dir = initAgainst(fixture, join(root, "cache"));
  const first = await fetchPullRequest(prRefOf(fixture), dir);
  const rootsAfterFirst = shallowRoots(dir).size;

  const second = addSecondPr(fixture, 8, 2);
  const secondRange = await fetchPullRequest(
    {
      number: 8,
      baseRefName: "main",
      commits: second.prCommits.map((oid) => ({ oid })),
      baseRefOid: second.baseRefOid,
    },
    dir,
  );

  assert.ok(shallowRoots(dir).size >= rootsAfterFirst);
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
  const dir = initAgainst(fixture, join(root, "cache"));
  await fetchPullRequest(prRefOf(fixture), dir);
  const before = Number(scratchGit(dir, "rev-list", "--count", "FETCH_HEAD"));

  const pushed = pushPrCommits(fixture, 2);
  const spy = spyRunner();
  const range = await fetchPullRequest(
    prRefOf(fixture, {
      commits: pushed.prCommits.map((oid) => ({ oid })),
      baseRefOid: fixture.mergeBase,
    }),
    dir,
    spy.runner,
  );

  assert.equal(range.head, pushed.headOid);
  assert.deepEqual(fetchArgv(spy.argv), [
    ["-C", dir, "fetch", "--quiet", "--depth=6", "origin", `pull/${fixture.number}/head`],
  ]);
  assert.equal(Number(scratchGit(dir, "rev-list", "--count", "FETCH_HEAD")), before + 2);
  assert.equal(isShallowRepository(dir), true);
  // The §2 E walk-to-root did NOT happen: the fixture's root commit is still
  // absent from the clone.
  assert.notEqual(scratchGitResult(dir, "cat-file", "-t", fixture.rootOid).status, 0);
});

/* ------------------------------------------------------------------ test 7 */

void test("shallowRoots/blame/history annotations: roots marked, PR lines exact, a complete clone's root never flagged", async (t) => {
  const root = scratchRoot(t, "shallow-annotate");
  const fixture = makeScratchRemote(root, { baseCommits: 20, prCommits: 3, mergesBase: true });
  const shallowDir = initAgainst(fixture, join(root, "cache"));
  const range = await fetchPullRequest(prRefOf(fixture), shallowDir);
  const roots = shallowRoots(shallowDir);
  assert.ok(roots.size > 0);

  const fullDir = fullBareClone(fixture, join(root, "full.git"));
  assert.equal(shallowRoots(fullDir).size, 0, "a complete clone has no shallow roots");
  assert.equal(cloneHistoryOf(fullDir), "full");
  assert.equal(cloneHistoryOf(shallowDir), "shallow");

  // h.txt: lines 1..N are base history (attributed to a shallow root here),
  // the last lines are the PR's own.
  const total = readFileSync(join(fixture.workDir, "h.txt"), "utf8").split("\n").length - 1;
  const blamed = blameLines(range.head, "h.txt", 1, total, shallowDir);
  const flagged = blamed.filter((line) => line.shallow === true);
  const prOwn = blamed.filter((line) => fixture.prCommits.includes(line.oid));
  assert.ok(flagged.length > 0, "at least one line is attributed to a shallow root");
  assert.ok(prOwn.length > 0, "the PR wrote some of these lines");
  for (const line of flagged) assert.ok(roots.has(line.oid));
  for (const line of prOwn) assert.equal(line.shallow, undefined);

  // The §2 J pin: a COMPLETE clone's root-commit line is a blame boundary
  // too, and must never be flagged.
  const fullBlame = blameLines(fixture.mainTip, "f.txt", 1, 1, fullDir);
  assert.equal(fullBlame[0]?.shallow, undefined);
  assert.equal(
    fullBlame[0]?.oid,
    scratchGit(fixture.workDir, "rev-list", "--max-parents=0", "HEAD"),
  );

  // History: shallow iff its oldest returned oid is a root.
  const shallowHistory = fileHistory(range.head, "h.txt", shallowDir);
  assert.equal(shallowHistory.history, "shallow");
  assert.ok(roots.has(shallowHistory.commits[shallowHistory.commits.length - 1]!.oid));
  const fullHistory = fileHistory(fixture.headOid, "h.txt", fullDir);
  assert.equal(fullHistory.history, "full");
  assert.ok(fullHistory.commits.length > shallowHistory.commits.length);
});
