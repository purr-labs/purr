#!/usr/bin/env bun
// The Hotfix workflow's step (.github/workflows/hotfix.yml): releases fixes
// already merged into main as a patch of the latest published release,
// without releasing the rest of main (docs/releasing.md, "Hotfix").
//
//   PRS="123 125" bun scripts/hotfix.ts
//
// The release line is the latest published release vX.Y.Z: branch
// release/vX.Y, made from that tag's commit when it does not exist. Each pull
// request's squash commit is cherry-picked onto it (`-x`) in the order the
// pull requests merged into main; one already on the branch is skipped. A
// conflict stops the run: what was picked before it is pushed, nothing from
// that pull request or later ones, and the pull request gets a comment naming
// the conflict and the manual path. release-please then keeps the branch's
// patch release pull request up to date; merging it releases through the
// Release workflow like any release.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { Gh } from "./releaseGitHub.ts";

export type Git = (args: readonly string[]) => Promise<string>;

const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const MAX_PRS = 20;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const getJson = async (gh: Gh, path: string): Promise<unknown> =>
  JSON.parse(await gh(["api", path])) as unknown;

/** The pull request numbers in `input` ("12 15", "12,15"), or throws. */
export const parsePrNumbers = (input: string): number[] => {
  const tokens = input.split(/[\s,]+/).filter((t) => t !== "");
  const bad = tokens.filter((t) => !/^[1-9][0-9]{0,6}$/.test(t));
  if (bad.length > 0) {
    throw new Error(`not pull request numbers: ${JSON.stringify(bad)}`);
  }
  const numbers = [...new Set(tokens.map(Number))];
  if (numbers.length === 0) throw new Error("no pull request numbers given");
  if (numbers.length > MAX_PRS) {
    throw new Error(`at most ${MAX_PRS} pull requests at once, got ${numbers.length}`);
  }
  return numbers;
};

export interface HotfixPr {
  number: number;
  /** Its squash commit on main. */
  sha: string;
  mergedAt: string;
}

/**
 * The pull requests, each merged into main as one commit that is on main,
 * in the order they merged; throws naming the first that is not.
 */
export const loadPrs = async (
  gh: Gh,
  repo: string,
  numbers: readonly number[],
): Promise<HotfixPr[]> => {
  const prs: HotfixPr[] = [];
  for (const number of numbers) {
    const pr = await getJson(gh, `repos/${repo}/pulls/${number}`);
    if (!isRecord(pr) || typeof pr.merged_at !== "string") {
      throw new Error(`#${number} is not merged`);
    }
    const base = isRecord(pr.base) ? pr.base.ref : undefined;
    if (base !== "main") throw new Error(`#${number} was merged into ${String(base)}, not main`);
    const sha = pr.merge_commit_sha;
    if (typeof sha !== "string" || !SHA_RE.test(sha)) {
      throw new Error(`#${number} has no merge commit`);
    }
    const commit = await getJson(gh, `repos/${repo}/commits/${sha}`);
    const parents = isRecord(commit) && Array.isArray(commit.parents) ? commit.parents.length : -1;
    if (parents !== 1) {
      throw new Error(`#${number} was not squash-merged: its commit ${sha} has ${parents} parents`);
    }
    const compare = await getJson(gh, `repos/${repo}/compare/${sha}...main`);
    const status = isRecord(compare) ? compare.status : undefined;
    if (status !== "ahead" && status !== "identical") {
      throw new Error(`#${number}'s commit ${sha} is not on main (${String(status)})`);
    }
    prs.push({ number, sha, mergedAt: pr.merged_at });
  }
  return prs.toSorted((a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.number - b.number);
};

/** The latest published release and its release line, release/vX.Y. */
export const latestLine = async (
  gh: Gh,
  repo: string,
): Promise<{ tag: string; branch: string }> => {
  let latest: unknown;
  try {
    latest = await getJson(gh, `repos/${repo}/releases/latest`);
  } catch (err) {
    if (err instanceof Error && /\bHTTP 404\b|Not Found/.test(err.message)) {
      throw new Error("there is no published release to hotfix", { cause: err });
    }
    throw err;
  }
  const tag = isRecord(latest) ? latest.tag_name : undefined;
  const match = typeof tag === "string" ? TAG_RE.exec(tag) : null;
  if (typeof tag !== "string" || !match) {
    throw new Error(`the latest release is not tagged vX.Y.Z: ${String(tag)}`);
  }
  return { tag, branch: `release/v${match[1]}.${match[2]}` };
};

/** Whether HEAD already has `sha`'s change: its `-x` trailer, or the same patch. */
const onBranch = async (git: Git, tag: string, sha: string): Promise<boolean> => {
  const messages = await git(["log", "--format=%B", `refs/tags/${tag}..HEAD`]);
  if (messages.includes(`(cherry picked from commit ${sha})`)) return true;
  // "-" marks a commit whose patch HEAD already has.
  return (await git(["cherry", "HEAD", sha, `${sha}^`])).startsWith("-");
};

const conflictComment = (input: {
  pr: HotfixPr;
  branch: string;
  tag: string;
  files: string[];
  runUrl: string;
}): string =>
  [
    `The Hotfix workflow could not apply this pull request to \`${input.branch}\` (the patch release after ${input.tag}).`,
    "",
    `Cherry-picking ${input.pr.sha} conflicts in:`,
    "",
    ...input.files.map((f) => `- \`${f}\``),
    "",
    "Nothing from this pull request, or from pull requests merged after it, was pushed to the release branch.",
    "",
    `To ship it in the patch release, open a pull request against \`${input.branch}\` with the fix adapted to that branch. Once it is merged, it is part of the patch release pull request on \`${input.branch}\` (see "Hotfix" in docs/releasing.md).`,
    ...(input.runUrl ? ["", `Run: ${input.runUrl}`] : []),
  ].join("\n");

/**
 * Cherry-picks `numbers` onto the latest release line in a checkout whose
 * `origin` is `repo` (fetched with tags and branches), pushes the branch, and
 * starts the Release workflow on it so release-please updates its patch
 * release pull request. Throws on a conflict after pushing what came before.
 */
export const hotfix = async (input: {
  gh: Gh;
  git: Git;
  repo: string;
  numbers: readonly number[];
  runUrl?: string;
  log?: (line: string) => void;
}): Promise<{ branch: string; picked: number[]; skipped: number[] }> => {
  const { gh, git, repo } = input;
  const log = input.log ?? (() => undefined);
  const prs = await loadPrs(gh, repo, input.numbers);
  const { tag, branch } = await latestLine(gh, repo);

  const remote = `refs/remotes/origin/${branch}`;
  const exists = (await git(["for-each-ref", "--format=%(refname)", remote])).trim() === remote;
  if (exists) {
    try {
      await git(["merge-base", "--is-ancestor", `refs/tags/${tag}`, remote]);
    } catch (err) {
      throw new Error(
        `${branch} exists but does not contain the latest published release ${tag}; fix the branch by hand (docs/releasing.md)`,
        { cause: err },
      );
    }
  }
  await git(["checkout", "--quiet", "--detach", exists ? remote : `refs/tags/${tag}`]);
  log(exists ? `${branch} exists; adding to it` : `${branch} is new, from ${tag}`);

  const start = (await git(["rev-parse", "HEAD"])).trim();
  const picked: number[] = [];
  const skipped: number[] = [];
  let conflict: Error | undefined;
  for (const pr of prs) {
    if (await onBranch(git, tag, pr.sha)) {
      skipped.push(pr.number);
      log(`#${pr.number} is already on ${branch}`);
      continue;
    }
    try {
      await git(["cherry-pick", "-x", pr.sha]);
      picked.push(pr.number);
      log(`#${pr.number} picked`);
    } catch (err) {
      const files = (await git(["diff", "--name-only", "--diff-filter=U"]))
        .split("\n")
        .filter((f) => f !== "");
      await git(["cherry-pick", "--abort"]);
      await gh([
        "api",
        "--method",
        "POST",
        `repos/${repo}/issues/${pr.number}/comments`,
        "-f",
        `body=${conflictComment({ pr, branch, tag, files, runUrl: input.runUrl ?? "" })}`,
      ]);
      conflict = new Error(
        `#${pr.number} conflicts with ${branch} (${files.join(", ") || "no file named"}); nothing from it or later pull requests was pushed, and it has a comment with the manual path`,
        { cause: err },
      );
      break;
    }
  }

  const head = (await git(["rev-parse", "HEAD"])).trim();
  if (head !== start) {
    // A fast-forward, or a new branch: never a force push.
    await git(["push", "origin", `HEAD:refs/heads/${branch}`]);
    log(`pushed ${branch}`);
  }
  if (head !== start || exists) {
    // Pushes by the workflow token start no workflows, so start it here.
    await gh(["workflow", "run", "release-please.yml", "--repo", repo, "--ref", branch]);
    log(`started the Release workflow on ${branch}`);
  }
  if (conflict) throw conflict;
  return { branch, picked, skipped };
};

/** The repository, or throws unless this is the Hotfix workflow running on main. */
export const requireHotfixWorkflow = (env: NodeJS.ProcessEnv): string => {
  const repo = env.GITHUB_REPOSITORY ?? "";
  if (
    env.GITHUB_ACTIONS !== "true" ||
    repo === "" ||
    env.GITHUB_WORKFLOW_REF !== `${repo}/.github/workflows/hotfix.yml@refs/heads/main`
  ) {
    throw new Error("hotfixes are made only by the Hotfix workflow on main (docs/releasing.md)");
  }
  return repo;
};

const execFileAsync = promisify(execFile);

const run =
  (command: string): ((args: readonly string[]) => Promise<string>) =>
  async (args) => {
    try {
      return (await execFileAsync(command, [...args], { maxBuffer: 64 * 1024 * 1024 })).stdout;
    } catch (err: unknown) {
      const stderr =
        typeof err === "object" && err !== null && "stderr" in err ? String(err.stderr) : "";
      throw new Error(`${command} ${args.slice(0, 2).join(" ")} failed: ${stderr.trim()}`, {
        cause: err,
      });
    }
  };

if (import.meta.main) {
  const repo = requireHotfixWorkflow(process.env);
  const result = await hotfix({
    gh: run("gh"),
    git: run("git"),
    repo,
    numbers: parsePrNumbers(process.env.PRS ?? ""),
    runUrl: process.env.RUN_URL ?? "",
    log: (line) => console.log(`purr hotfix: ${line}`),
  });
  console.log(`purr hotfix: ${JSON.stringify(result)}`);
}
