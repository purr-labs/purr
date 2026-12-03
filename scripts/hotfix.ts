#!/usr/bin/env bun
// The Hotfix workflow's step (.github/workflows/hotfix.yml): releases fixes
// already merged into main as a patch of the latest published release,
// without releasing the rest of main (docs/releasing.md, "Hotfix").
//
//   PRS="123 125" bun scripts/hotfix.ts
//
// The release line is the latest published release vX.Y.Z: branch
// release/vX.Y, made from that tag's commit when it does not exist. Each pull
// request's squash commit is cherry-picked onto it (`-x`) in main's order. A
// pull request already on the line is skipped when its commit is in the
// line's history, or when a commit added on the line carries its
// `(cherry picked from commit <sha>)` line in the trailer block (read as git
// reads trailers) and changes a file it changes. Every skip names its reason
// in the run's output and summary. Otherwise it is picked; a pick that git
// finds empty (the change is already there) is reported and skipped.
// A conflict stops the run: the line is pushed with what was picked before it,
// nothing from that pull request or later ones, and then the pull request gets
// a comment naming the conflict and the manual path. release-please then
// keeps the branch's patch release pull request up to date; merging it
// releases through the Release workflow like any release.

import { execFile } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { promisify } from "node:util";

import { publishedVersions, type Gh } from "./releaseGitHub.ts";

export type Git = (args: readonly string[]) => Promise<string>;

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
}

/**
 * The pull requests, in the given order, each merged into main as one squash
 * commit that is on main; throws naming the first that is not.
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
    const parents = isRecord(commit) && Array.isArray(commit.parents) ? commit.parents : [];
    if (parents.length !== 1) {
      throw new Error(
        `#${number} was not squash-merged: its commit ${sha} has ${parents.length} parents`,
      );
    }
    // A rebase merge also leaves one-parent commits, one per commit of the
    // pull request, and merge_commit_sha is only the last: its parent then
    // belongs to the same pull request. A squash commit's parent never does.
    const parent: unknown = isRecord(parents[0]) ? parents[0].sha : undefined;
    if (typeof parent !== "string" || !SHA_RE.test(parent)) {
      throw new Error(`#${number}'s commit ${sha} has no parent SHA`);
    }
    const parentPrs = await getJson(gh, `repos/${repo}/commits/${parent}/pulls`);
    if (Array.isArray(parentPrs) && parentPrs.some((p) => isRecord(p) && p.number === number)) {
      throw new Error(
        `#${number} was rebase-merged as several commits, not squash-merged; pick it by hand (docs/releasing.md)`,
      );
    }
    const compare = await getJson(gh, `repos/${repo}/compare/${sha}...main`);
    const status = isRecord(compare) ? compare.status : undefined;
    if (status !== "ahead" && status !== "identical") {
      throw new Error(`#${number}'s commit ${sha} is not on main (${String(status)})`);
    }
    prs.push({ number, sha });
  }
  return prs;
};

/**
 * The latest published release (the shared rule of scripts/releaseGitHub.ts:
 * not a draft, not a prerelease) and its release line, release/vX.Y.
 */
export const latestLine = async (
  gh: Gh,
  repo: string,
): Promise<{ tag: string; branch: string }> => {
  const [latest] = await publishedVersions(gh, repo);
  if (latest === undefined) throw new Error("there is no published release to hotfix");
  const [major, minor] = latest.split(".");
  return { tag: `v${latest}`, branch: `release/v${major}.${minor}` };
};

/** `prs` in the order their commits are on main (oldest first). */
const mainOrder = async (git: Git, prs: readonly HotfixPr[]): Promise<HotfixPr[]> => {
  const history = (await git(["rev-list", "--first-parent", "refs/remotes/origin/main"]))
    .split("\n")
    .filter((l) => l !== "");
  const position = new Map(history.map((sha, i) => [sha, history.length - i]));
  for (const pr of prs) {
    if (!position.has(pr.sha)) {
      throw new Error(
        `#${pr.number}'s commit ${pr.sha} is not in this checkout's main; run the Hotfix workflow again`,
      );
    }
  }
  return prs.toSorted((a, b) => (position.get(a.sha) ?? 0) - (position.get(b.sha) ?? 0));
};

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const succeeds = async (git: Git, args: readonly string[]): Promise<boolean> => {
  try {
    await git(args);
    return true;
  } catch {
    return false;
  }
};

/** A cherry-pick marker line, as `git cherry-pick -x` writes it. */
const PICK_MARKER = /^\(cherry picked from commit [0-9a-f]{40}\)$/;
/** A trailer line, `Token: value`, with git's token characters. */
const TRAILER = /^[A-Za-z0-9-]+[ \t]*:/;
/** The lines git itself writes into a trailer block (trailer.c). */
const GIT_GENERATED = ["Signed-off-by: ", "(cherry picked from commit "];

/**
 * The cherry-pick markers in `message`'s trailer block, found the way git's
 * trailer.c finds it: the subject (first paragraph) is never part of it; the
 * candidate is the body's last paragraph; it is a trailer block when every
 * line is a trailer, or when at least a quarter of its lines are trailers
 * and one of them is git-generated (`Signed-off-by: `, or the
 * `(cherry picked from commit ` line). Lines indented after a trailer
 * continue it. CRLF line ends are read as LF.
 */
export const pickMarkers = (raw: string): string[] => {
  const paragraphs = raw
    .replaceAll("\r\n", "\n")
    .trim()
    .split(/\n[ \t]*\n/);
  if (paragraphs.length < 2) return [];
  const lines = (paragraphs.at(-1) ?? "").split("\n");
  let trailers = 0;
  let others = 0;
  let generated = false;
  let inTrailer = false;
  for (const line of lines) {
    if (inTrailer && /^[ \t]/.test(line)) continue;
    const gitLine = GIT_GENERATED.some((prefix) => line.startsWith(prefix));
    generated ||= gitLine;
    inTrailer = gitLine || TRAILER.test(line);
    if (inTrailer) trailers += 1;
    else others += 1;
  }
  const block = trailers > 0 && (others === 0 || (generated && trailers * 3 >= others));
  return block ? lines.filter((line) => PICK_MARKER.test(line)) : [];
};

/** Every path `commit` changes, both sides of a rename. */
const changedPaths = async (git: Git, commit: string): Promise<Set<string>> => {
  const out = await git([
    "diff-tree",
    "--no-commit-id",
    "--name-status",
    "-r",
    "-M",
    "--root",
    commit,
  ]);
  return new Set(
    out
      .split("\n")
      .filter((l) => l !== "")
      .flatMap((l) => l.split("\t").slice(1)),
  );
};

/**
 * Why the line (HEAD) already has `sha`, or null: `sha` is in the line's
 * history, or a commit added on the line (not on main) carries `sha`'s
 * cherry-pick marker in its trailer block (`pickMarkers`) and changes a file
 * `sha` changes. A marker on a commit that changes none of its files is
 * ignored, and logged.
 */
const onLine = async (
  git: Git,
  sha: string,
  log: (line: string) => void,
): Promise<string | null> => {
  if (await succeeds(git, ["merge-base", "--is-ancestor", sha, "HEAD"])) {
    return "already on the line (its commit is in the line's history)";
  }
  const marker = `(cherry picked from commit ${sha})`;
  // Only commits added on the line; main's history is the ancestor check's.
  // -z: records end in NUL, so a message can never run into the next.
  const records = await git(["log", "-z", "--format=%H%n%B", "refs/remotes/origin/main..HEAD"]);
  let theirs: Set<string> | undefined;
  for (const record of records.split("\0")) {
    const newline = record.indexOf("\n");
    const commit = record.slice(0, newline).trim();
    if (newline < 0 || !pickMarkers(record.slice(newline + 1)).includes(marker)) continue;
    theirs ??= await changedPaths(git, sha);
    const shared = [...(await changedPaths(git, commit))].find((path) => theirs?.has(path));
    if (shared === undefined) {
      log(`ignoring the cherry-pick line for ${sha} in ${commit}: it changes none of its files`);
      continue;
    }
    return `picked onto the line as ${commit} (its cherry-pick line, and it changes ${shared})`;
  }
  return null;
};

type Pick = "picked" | "empty" | { conflict: string[]; error: unknown };

/**
 * Cherry-picks `sha` onto HEAD with `-x`. "empty" when git finds nothing to
 * pick (the change is already there); on any other failure, the conflicting
 * files, with the pick aborted.
 */
const pick = async (git: Git, sha: string): Promise<Pick> => {
  try {
    await git(["cherry-pick", "-x", sha]);
    return "picked";
  } catch (error) {
    const conflict = (await git(["diff", "--name-only", "--diff-filter=U"]))
      .split("\n")
      .filter((f) => f !== "");
    const stopped = await succeeds(git, ["rev-parse", "--quiet", "--verify", "CHERRY_PICK_HEAD"]);
    const unchanged =
      stopped &&
      conflict.length === 0 &&
      (await succeeds(git, ["diff", "--quiet"])) &&
      (await succeeds(git, ["diff", "--cached", "--quiet"]));
    if (unchanged) {
      // git stopped because the pick is empty.
      await git(["cherry-pick", "--skip"]);
      return "empty";
    }
    if (stopped) await git(["cherry-pick", "--abort"]);
    return { conflict, error };
  }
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
 * `origin` is `repo` (fetched with tags and branches), pushes the branch
 * (creating it from the release's tag when missing), and starts the Release
 * workflow on it so release-please updates its patch release pull request.
 * On a conflict, the line is pushed with the picks before it, then the pull
 * request gets a comment, then this throws.
 */
export const hotfix = async (input: {
  gh: Gh;
  git: Git;
  repo: string;
  numbers: readonly number[];
  runUrl?: string;
  log?: (line: string) => void;
}): Promise<{
  branch: string;
  picked: number[];
  skipped: Array<{ number: number; reason: string }>;
  empty: number[];
}> => {
  const { gh, git, repo } = input;
  const log = input.log ?? (() => undefined);
  const prs = await mainOrder(git, await loadPrs(gh, repo, input.numbers));
  const { tag, branch } = await latestLine(gh, repo);

  const remote = `refs/remotes/origin/${branch}`;
  const exists = (await git(["for-each-ref", "--format=%(refname)", remote])).trim() === remote;
  if (
    exists &&
    !(await succeeds(git, ["merge-base", "--is-ancestor", `refs/tags/${tag}`, remote]))
  ) {
    throw new Error(
      `${branch} exists but does not contain the latest published release ${tag}; fix the branch by hand (docs/releasing.md)`,
    );
  }
  await git(["checkout", "--quiet", "--detach", exists ? remote : `refs/tags/${tag}`]);
  log(exists ? `${branch} exists; adding to it` : `${branch} is new, from ${tag}`);

  const start = (await git(["rev-parse", "HEAD"])).trim();
  const picked: number[] = [];
  const skipped: Array<{ number: number; reason: string }> = [];
  const empty: number[] = [];
  let conflict: { pr: HotfixPr; files: string[]; error: unknown } | undefined;
  for (const pr of prs) {
    const reason = await onLine(git, pr.sha, log);
    if (reason !== null) {
      skipped.push({ number: pr.number, reason });
      log(`#${pr.number} skipped: ${reason}`);
      continue;
    }
    const result = await pick(git, pr.sha);
    if (result === "picked") {
      picked.push(pr.number);
      log(`#${pr.number} picked`);
    } else if (result === "empty") {
      empty.push(pr.number);
      log(`#${pr.number}: already present on ${branch}, nothing to pick`);
    } else {
      conflict = { pr, files: result.conflict, error: result.error };
      break;
    }
  }

  // The line exists, with every pick that applied, before anything else.
  const head = (await git(["rev-parse", "HEAD"])).trim();
  if (head !== start || !exists) {
    // A fast-forward, or a new branch: never a force push.
    await git(["push", "origin", `HEAD:refs/heads/${branch}`]);
    log(`pushed ${branch}`);
  }
  // After the push, both the dispatch and the conflict comment are attempted,
  // whichever fails; the error then names everything that went wrong.
  const failures: string[] = [];
  const causes: unknown[] = [];
  try {
    // Pushes by the workflow token start no workflows, so start it here.
    await gh(["workflow", "run", "release-please.yml", "--repo", repo, "--ref", branch]);
    log(`started the Release workflow on ${branch}`);
  } catch (err) {
    failures.push(
      `starting the Release workflow on ${branch} failed (run it by hand): ${errorText(err)}`,
    );
    causes.push(err);
  }
  if (conflict) {
    const { pr, files } = conflict;
    causes.push(conflict.error);
    let commented = "it has a comment with the manual path";
    try {
      await gh([
        "api",
        "--method",
        "POST",
        `repos/${repo}/issues/${pr.number}/comments`,
        "-f",
        `body=${conflictComment({ pr, branch, tag, files, runUrl: input.runUrl ?? "" })}`,
      ]);
    } catch (err) {
      commented = `commenting on it failed: ${errorText(err)}`;
      causes.push(err);
    }
    failures.unshift(
      `#${pr.number} conflicts with ${branch} (${files.join(", ") || "no file named"}); nothing from it or later pull requests was pushed, and ${commented}`,
    );
  }
  if (failures.length > 0) {
    throw new AggregateError(causes, failures.join("; "));
  }
  return { branch, picked, skipped, empty };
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

/** "#12, #15", or "none". */
const prList = (prs: readonly number[]): string => prs.map((n) => `#${n}`).join(", ") || "none";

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
  // Everything the run did, skips with their reasons included, goes to the
  // output and to the step summary, also when the run fails.
  const lines: string[] = [];
  const log = (line: string): void => {
    lines.push(line);
    console.log(`purr hotfix: ${line}`);
  };
  try {
    const result = await hotfix({
      gh: run("gh"),
      git: run("git"),
      repo,
      numbers: parsePrNumbers(process.env.PRS ?? ""),
      runUrl: process.env.RUN_URL ?? "",
      log,
    });
    log(`picked: ${prList(result.picked)}`);
    log(`skipped: ${prList(result.skipped.map((s) => s.number))}`);
    log(`already present, nothing to pick: ${prList(result.empty)}`);
  } catch (err) {
    log(`failed: ${errorText(err)}`);
    process.exitCode = 1;
  } finally {
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) {
      await appendFile(summary, ["### Hotfix", "", ...lines.map((l) => `- ${l}`), ""].join("\n"));
    }
  }
}
