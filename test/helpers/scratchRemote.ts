// A scratch PATH remote with real, deep history — the fixture the shallow
// clone/deepen layers are tested against.
//
// Why a path remote and not `git daemon` or the network: git supports every
// flag these layers use (`--depth`, `--deepen`, `--unshallow`, a fetch of a
// bare sha) against a plain filesystem remote with no server configuration
// at all, so the
// whole feature can be exercised offline, with no `gh` involved in any
// fetch and nothing created on GitHub.
//
// The origin lives at `<root>/github.com/<owner>/<repo>.git` on purpose:
// `git.remoteRepoOf` reads a path whose last three segments are a host, an
// owner and a repository as that host's, so a clone whose `remote.origin.url`
// is this local path still resolves to `owner/repo` and `resolveRepoDir`
// accepts it — which is what lets a route test drive the real cache branch
// without touching the network. `test/blameRoute.test.ts` uses the same
// trick for its own fixture.

import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { builderGit } from "./fixtureGit.ts";
import { rawPrResponse } from "./rawPrFixture.ts";

export interface ScratchRemoteOptions {
  /** Commits on `main` before the PR branches off. */
  baseCommits?: number;
  /** Commits on the PR branch, the last of which is the merge when `mergesBase`. */
  prCommits?: number;
  /**
   * The PR's last commit merges an advanced `main` into the branch, so the
   * true merge base is that advanced tip — three commits PAST the fork
   * point — and a `<firstCommit>^` fallback would produce a wrong diff
   * (design §2 A). This is the interesting shape, hence the default.
   */
  mergesBase?: boolean;
  /** Renames `g.txt` to `h.txt` half way through the base history. */
  rename?: boolean;
  /** The PR number pushed as `refs/pull/<number>/head`. */
  number?: number;
  owner?: string;
  repo?: string;
  /**
   * Distance from `headOid`, in parent steps, at which the fixture REPORTS
   * `baseRefOid` — a deliberately STALE value, used to place it outside a
   * `--depth=<prCommits + 1>` window (any value greater than `prCommits`
   * does that, since that window reaches exactly `prCommits` steps back).
   * Omitted: `mergeBase` is the true merge base and is inside the window.
   */
  mergeBaseDistance?: number;
  /**
   * Commits pushed to `main` AFTER the PR's last commit, which the PR does not
   * merge. This is the shape that matters most: the base branch's TIP is then
   * neither the merge base nor even an ancestor of head, so a fixture with
   * `advanceBaseAfter > 0` distinguishes "GitHub's `baseRefOid`" (the tip, which
   * purr used to trust) from the real merge base. Every real PR whose base
   * branch moved on looks like this.
   */
  advanceBaseAfter?: number;
}

export interface ScratchRemote {
  /** The bare origin every clone in a test fetches from. */
  originDir: string;
  /** The non-bare clone the history was built in — a COMPLETE repo, so a test can compute the reference answer for any diff. */
  workDir: string;
  owner: string;
  repo: string;
  number: number;
  /**
   * `refs/heads/main`'s tip on the origin — and what `gh pr view --json
   * baseRefOid` reports. Equals `trueMergeBase` only when the base branch has
   * not moved since the PR branched (or the PR merged it).
   */
  mainTip: string;
  /** `refs/pull/<number>/head` — the PR's tip. */
  headOid: string;
  /** Where the PR branched off `main`. NOT the merge base when `mergesBase`. */
  forkOid: string;
  /** The TRUE merge base: the advanced `main` the PR merged in, or `forkOid`. */
  trueMergeBase: string;
  /**
   * What the fixture's compare endpoint would report as the merge base —
   * `trueMergeBase`, unless `mergeBaseDistance` deliberately staled it to place
   * it outside the depth window.
   */
  mergeBase: string;
  /** The PR's own commits, oldest first (the order `gh pr view --json commits` emits). */
  prCommits: string[];
  /** The root commit of the whole history — never present in a correctly depth-limited clone. */
  rootOid: string;
}

const FIXED_DATE = "2026-01-01T00:00:00Z";

const gitEnv = {
  GIT_AUTHOR_DATE: FIXED_DATE,
  GIT_COMMITTER_DATE: FIXED_DATE,
  GIT_AUTHOR_NAME: "scratch",
  GIT_AUTHOR_EMAIL: "scratch@example.invalid",
  GIT_COMMITTER_NAME: "scratch",
  GIT_COMMITTER_EMAIL: "scratch@example.invalid",
  // Never let a developer's own hooks/templates/signing config reach a fixture.
  GIT_CONFIG_NOSYSTEM: "1",
};

/** `git -C dir …`, throwing with git's own stderr on failure. */
export const scratchGit = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...gitEnv },
  }).trim();

/** `git -C dir …`, returning the whole result so a test can inspect a failure. */
export const scratchGitResult = (
  dir: string,
  ...args: string[]
): { status: number | null; stdout: string; stderr: string } => {
  const result = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...gitEnv },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

const commit = (dir: string, message: string): string => {
  scratchGit(dir, "add", "-A");
  scratchGit(dir, "commit", "-qm", message);
  return scratchGit(dir, "rev-parse", "HEAD");
};

const commitInBuilder = (dir: string, message: string): void => {
  builderGit("-C", dir, "add", "-A");
  builderGit("-C", dir, "commit", "-qm", message);
};

/**
 * Builds `<root>/github.com/<owner>/<repo>.git` (bare) plus the work clone
 * that produced it. Everything is deterministic: fixed author/committer
 * identity and timestamps, so oids are stable for a given set of options.
 */
export const makeScratchRemote = (
  root: string,
  options: ScratchRemoteOptions = {},
): ScratchRemote => {
  const {
    baseCommits = 40,
    prCommits = 3,
    mergesBase = true,
    rename = true,
    number = 1,
    owner = "octo",
    repo = "deepsmoke",
    mergeBaseDistance,
    advanceBaseAfter = 0,
  } = options;
  if (prCommits < (mergesBase ? 2 : 1)) {
    throw new Error(`prCommits must be at least ${mergesBase ? 2 : 1} for this shape`);
  }
  const originDir = join(root, "github.com", owner, `${repo}.git`);
  mkdirSync(originDir, { recursive: true });
  builderGit("init", "-q", "--bare", "-b", "main", originDir);
  const workDir = join(root, "work");
  builderGit("init", "-q", "-b", "main", workDir);
  builderGit("-C", workDir, "config", "user.email", "scratch@example.invalid");
  builderGit("-C", workDir, "config", "user.name", "scratch");
  builderGit("-C", workDir, "config", "commit.gpgsign", "false");
  builderGit("-C", workDir, "config", "remote.origin.url", originDir);

  // Base history over f.txt and g.txt (renamed to h.txt half way through, so
  // `log --follow` has a rename to track and blame has a `previous` field).
  writeFileSync(join(workDir, "g.txt"), "g start\n");
  const renameAt = rename ? Math.max(2, Math.floor(baseCommits / 2)) : -1;
  let rootOid = "";
  for (let index = 1; index <= baseCommits; index += 1) {
    appendFileSync(join(workDir, "f.txt"), `f line ${index}\n`);
    if (index === renameAt) {
      builderGit("-C", workDir, "mv", "g.txt", "h.txt");
      appendFileSync(join(workDir, "h.txt"), `renamed at ${index}\n`);
    } else if (rename && index > renameAt) {
      appendFileSync(join(workDir, "h.txt"), `h line ${index}\n`);
    } else {
      appendFileSync(join(workDir, "g.txt"), `g line ${index}\n`);
    }
    commitInBuilder(workDir, `base ${index}`);
    if (index === 1) {
      rootOid = builderGit("-C", workDir, "rev-parse", "HEAD");
    }
  }
  const forkOid = builderGit("-C", workDir, "rev-parse", "HEAD");
  const trackedFile = rename ? "h.txt" : "g.txt";

  // The PR branch. Its commits touch the tracked file (so blame over it has
  // both PR-authored and base-authored lines) plus its own p.txt.
  builderGit("-C", workDir, "checkout", "-qb", "pr");
  const ordinary = mergesBase ? prCommits - 1 : prCommits;
  const prOids: string[] = [];
  for (let index = 1; index <= ordinary; index += 1) {
    appendFileSync(join(workDir, trackedFile), `pr line ${index}\n`);
    writeFileSync(join(workDir, "p.txt"), `pr ${index}\n`);
    commitInBuilder(workDir, `pr ${index}`);
    prOids.push(builderGit("-C", workDir, "rev-parse", "HEAD"));
  }

  // Advance main so the merge below has something to bring in. main only
  // touches f.txt, the PR only the tracked file and p.txt — never a conflict.
  builderGit("-C", workDir, "checkout", "-q", "main");
  if (mergesBase) {
    for (let index = 1; index <= 3; index += 1) {
      appendFileSync(join(workDir, "f.txt"), `main ahead ${index}\n`);
      commitInBuilder(workDir, `main ahead ${index}`);
    }
  }
  const mainTip = builderGit("-C", workDir, "rev-parse", "HEAD");
  builderGit("-C", workDir, "checkout", "-q", "pr");
  if (mergesBase) {
    builderGit("-C", workDir, "merge", "-q", "--no-ff", "-m", "merge main into pr", mainTip);
    prOids.push(builderGit("-C", workDir, "rev-parse", "HEAD"));
  }
  const headOid = builderGit("-C", workDir, "rev-parse", "HEAD");
  const trueMergeBase = mergesBase ? mainTip : forkOid;
  // The base branch moves on AFTER the PR's last commit and the PR does not
  // merge it: `main`'s tip stops being an ancestor of head at all.
  let publishedMainTip = mainTip;
  if (advanceBaseAfter > 0) {
    builderGit("-C", workDir, "checkout", "-q", "main");
    for (let index = 1; index <= advanceBaseAfter; index += 1) {
      appendFileSync(join(workDir, "f.txt"), `main after the pr ${index}\n`);
      commitInBuilder(workDir, `main after the pr ${index}`);
    }
    publishedMainTip = builderGit("-C", workDir, "rev-parse", "HEAD");
    builderGit("-C", workDir, "checkout", "-q", "pr");
  }
  // A stale `baseRefOid`: the same number of steps further back along the
  // base chain that `mergeBaseDistance` asks for, measured from head.
  const trueDistance = mergesBase ? 1 : prCommits;
  const extraSteps =
    mergeBaseDistance === undefined ? 0 : Math.max(0, mergeBaseDistance - trueDistance);
  const mergeBase =
    extraSteps === 0
      ? trueMergeBase
      : builderGit("-C", workDir, "rev-parse", `${trueMergeBase}~${extraSteps}`);

  builderGit(
    "-C",
    workDir,
    "push",
    "-q",
    "origin",
    `${publishedMainTip}:refs/heads/main`,
    `${headOid}:refs/pull/${number}/head`,
  );
  // Leave the work clone on pr so a later `pushPrCommits` can pick the
  // branch it wants explicitly.
  builderGit("-C", workDir, "checkout", "-q", "pr");

  return {
    originDir,
    workDir,
    owner,
    repo,
    number,
    mainTip: publishedMainTip,
    headOid,
    forkOid,
    trueMergeBase,
    mergeBase,
    prCommits: prOids,
    rootOid,
  };
};

/**
 * Pushes `count` more commits onto `refs/pull/<number>/head` — the
 * refresh-after-a-push shape. Returns the new head and the new full commit
 * list (oldest first), for a `prJson` that reflects it.
 */
export const pushPrCommits = (
  fixture: ScratchRemote,
  count: number,
  branch = "pr",
): { headOid: string; prCommits: string[] } => {
  scratchGit(fixture.workDir, "checkout", "-q", branch);
  const added: string[] = [];
  for (let index = 1; index <= count; index += 1) {
    appendFileSync(join(fixture.workDir, "p.txt"), `pushed ${index}\n`);
    added.push(commit(fixture.workDir, `pushed ${index}`));
  }
  const headOid = scratchGit(fixture.workDir, "rev-parse", "HEAD");
  scratchGit(
    fixture.workDir,
    "push",
    "-q",
    "-f",
    "origin",
    `${headOid}:refs/pull/${fixture.number}/head`,
  );
  return { headOid, prCommits: [...fixture.prCommits, ...added] };
};

/** Merges the PR into the origin's `main` with a merge commit, and returns that commit. */
export const mergePr = (fixture: ScratchRemote): string => {
  scratchGit(fixture.workDir, "checkout", "-q", "main");
  scratchGit(fixture.workDir, "merge", "-q", "--no-ff", "-m", "merge the pr", fixture.headOid);
  const merged = scratchGit(fixture.workDir, "rev-parse", "HEAD");
  scratchGit(fixture.workDir, "push", "-q", "origin", `${merged}:refs/heads/main`);
  scratchGit(fixture.workDir, "checkout", "-q", "pr");
  return merged;
};

/** Adds a SECOND PR (its own branch off `main`) to the same origin. */
export const addSecondPr = (
  fixture: ScratchRemote,
  number: number,
  commits = 2,
): { headOid: string; prCommits: string[]; baseRefOid: string } => {
  scratchGit(fixture.workDir, "checkout", "-q", "-B", `pr${number}`, fixture.forkOid);
  const oids: string[] = [];
  for (let index = 1; index <= commits; index += 1) {
    appendFileSync(join(fixture.workDir, "second.txt"), `second ${index}\n`);
    oids.push(commit(fixture.workDir, `second pr ${index}`));
  }
  const headOid = scratchGit(fixture.workDir, "rev-parse", "HEAD");
  scratchGit(fixture.workDir, "push", "-q", "origin", `${headOid}:refs/pull/${number}/head`);
  scratchGit(fixture.workDir, "checkout", "-q", "pr");
  return { headOid, prCommits: oids, baseRefOid: fixture.forkOid };
};

/**
 * A PR stacked ON the fixture's PR: its base branch is the PR branch, so its
 * commits sit on top of `fixture.headOid`. This is the shape whose depth window
 * ends exactly on another PR's head — the case that used to record that head as
 * a shallow boundary and silently break the first PR's per-commit views.
 */
export const stackedPr = (
  fixture: ScratchRemote,
  number: number,
  commits = 2,
): { headOid: string; prCommits: string[] } => {
  scratchGit(fixture.workDir, "checkout", "-q", "-B", `stacked${number}`, fixture.headOid);
  const oids: string[] = [];
  for (let index = 1; index <= commits; index += 1) {
    appendFileSync(join(fixture.workDir, "stacked.txt"), `stacked ${index}\n`);
    oids.push(commit(fixture.workDir, `stacked pr ${index}`));
  }
  const headOid = scratchGit(fixture.workDir, "rev-parse", "HEAD");
  scratchGit(
    fixture.workDir,
    "push",
    "-q",
    "origin",
    `${headOid}:refs/pull/${number}/head`,
    `${fixture.headOid}:refs/heads/pr`,
  );
  scratchGit(fixture.workDir, "checkout", "-q", "pr");
  return { headOid, prCommits: oids };
};

/** A complete (non-shallow) bare clone of the fixture's origin — the full-clone control. */
export const fullBareClone = (fixture: ScratchRemote, dir: string): string => {
  execFileSync("git", ["clone", "-q", "--bare", fixture.originDir, dir], {
    stdio: ["ignore", "ignore", "ignore"],
    env: { ...process.env, ...gitEnv },
  });
  return dir;
};

/** A bare dir with `remote.origin.url` pointed at the fixture — what `git.initCacheClone` produces. */
export const initShallowClone = (fixture: ScratchRemote, dir: string): string => {
  execFileSync("git", ["init", "-q", "--bare", dir]);
  scratchGit(dir, "config", "remote.origin.url", fixture.originDir);
  return dir;
};

/** Makes `dir` a bare clone of github.com's `repo` with nothing fetched yet. */
export const initEmptyClone = (dir: string, repo: string): void => {
  execFileSync("git", ["init", "-q", "--bare", dir]);
  scratchGit(dir, "remote", "add", "origin", `https://github.com/${repo}.git`);
};

export interface PrJsonOverrides {
  commits?: { oid: string }[];
  headRefOid?: string;
  number?: number;
  title?: string;
  /**
   * The base branch's tip, which is what `gh pr view --json baseRefOid`
   * actually reports. Included so a test can prove purr does NOT use it as a
   * merge base; defaults to the fixture's published `main`.
   */
  baseRefOid?: string | null;
  /** The base branch's tip now; defaults to the fixture's published `main`. */
  baseTip?: string;
  state?: string;
}

/**
 * The `gh pr view --json <PR_FIELDS>` payload for the fixture's PR, with
 * `baseRefOid` set to the fixture's reported merge base and `commits` in the
 * oldest-first order gh emits. `baseRefOid: null` drops the key entirely —
 * the "a gh too old to emit it" case.
 */
export const flatPrJson = (fixture: ScratchRemote, overrides: PrJsonOverrides = {}): string => {
  const number = overrides.number ?? fixture.number;
  const commits = overrides.commits ?? fixture.prCommits.map((oid) => ({ oid }));
  const headRefOid = overrides.headRefOid ?? fixture.headOid;
  const baseRefOid = overrides.baseRefOid === undefined ? fixture.mainTip : overrides.baseRefOid;
  return JSON.stringify({
    id: `PR_scratch_${number}`,
    number,
    title: overrides.title ?? `Scratch PR ${number}`,
    body: "",
    url: `https://github.com/${fixture.owner}/${fixture.repo}/pull/${number}`,
    author: { login: "scratch" },
    baseRefName: "main",
    baseTip: overrides.baseTip ?? fixture.mainTip,
    ...(baseRefOid === null ? {} : { baseRefOid }),
    headRefName: "pr",
    headRefOid,
    isDraft: false,
    state: overrides.state ?? "OPEN",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    commits: commits.map((entry, index) => ({
      oid: entry.oid,
      messageHeadline: `pr ${index + 1}`,
      messageBody: "",
      authoredDate: FIXED_DATE,
      committedDate: FIXED_DATE,
      authors: [{ login: "scratch" }],
    })),
    files: [{ path: "p.txt", additions: 1, deletions: 0 }],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: FIXED_DATE,
  });
};

export const prJson = (fixture: ScratchRemote, overrides: PrJsonOverrides = {}): string =>
  rawPrResponse(flatPrJson(fixture, overrides));
