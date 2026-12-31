#!/usr/bin/env bun
// The `perf` commit status, which main's ruleset is to require: whether a pull
// request may merge as far as performance goes. The "Perf" workflow
// (.github/workflows/perf.yml) measures; this decides, and is the only writer.
//
//   bun scripts/perfGate.ts plan     in perf.yml: is this pull request measured now?
//   bun scripts/perfGate.ts update   in perf-gate.yml: bring every open pull request's status up to date
//
// Nothing is remembered between runs. Each update works out every status from
// what GitHub holds at that moment: the verdicts of measurements (check runs on
// the commit), the stacks, and the diffs against main. So it does not matter
// which event started it, in what order events came, or whether one was lost:
// the next update, whatever starts it, corrects the rest.
//
// The rule is fail closed. Only a finished measurement, or a diff that cannot
// move one, turns `perf` green. A missing label, a skipped or cancelled run, or
// a pull request that is not the top of its stack leaves it pending, which
// blocks the merge. (GitHub counts a skipped job as passed, which is why this
// is a status written here and not a job of the workflow that measures.)
//
// A stack is measured once, at its top, against main: the top holds every
// layer, so its pass also covers each pull request below it whose head commit
// is part of what was measured, for as long as both are open in that stack.

import { appendFile, readFile } from "node:fs/promises";

import { getAll, getJson, isRecord, SHA_RE, type Gh } from "./releaseGitHub.ts";
import { runCommand } from "./runCommand.ts";

export const STATUS = "perf";
export const LABEL = "perf";
/** The job of perf.yml whose result is the measurement's. */
export const VERDICT_JOB = "perf verdict";

const MAIN = "main";
/** The compare API lists at most this many files; at the limit some may be missing. */
const COMPARE_FILES_MAX = 300;

/** Directories no measurement reads, but for MEASURED below. Anything not named is measured. */
const UNMEASURED_DIRS = [
  ".agents/",
  ".claude/",
  ".githooks/",
  ".github/",
  ".impeccable/",
  "design/",
  "desktop/",
  "docs/",
  "install/",
  "lint/",
  "site/",
  "test/",
  "usage-endpoint/",
];
const UNMEASURED_FILES = [
  ".mcp.json",
  ".oxfmtrc.json",
  ".oxlintrc.json",
  ".release-please-manifest.json",
  "opencode.json",
  "release-please-config.hotfix.json",
  "release-please-config.json",
];
/** What is measured, or measures, inside the directories above. */
const MEASURED = [
  /^test\/[^/]+\.perf\.ts$/,
  /^test\/helpers\/reviewWritePerfFixture\.ts$/,
  /^\.github\/workflows\/perf\.yml$/,
  /^\.github\/actions\//,
];

/** Whether a changed file can move a measurement. */
export const isMeasured = (path: string): boolean => {
  if (MEASURED.some((re) => re.test(path))) return true;
  if (path.endsWith(".md") || /\.test\.(ts|tsx|mjs)$/.test(path)) return false;
  return !UNMEASURED_FILES.includes(path) && !UNMEASURED_DIRS.some((dir) => path.startsWith(dir));
};

/** Whether a patch of package.json changes only its version, as a release does. */
const isVersionBump = (patch: unknown): boolean =>
  typeof patch === "string" &&
  patch
    .split("\n")
    .filter((line) => /^[+-]/.test(line))
    .every((line) => /^[+-]\s*"version": "[^"]*",?$/.test(line));

export interface Pull {
  number: number;
  /** Its head commit. */
  sha: string;
  labels: string[];
  stack: { number: number; position: number } | null;
}

export interface Status {
  state: "success" | "failure" | "pending";
  description: string;
}

export const parsePull = (v: unknown): Pull => {
  const head = isRecord(v) ? v.head : undefined;
  if (
    !isRecord(v) ||
    !isRecord(head) ||
    typeof v.number !== "number" ||
    typeof head.sha !== "string" ||
    !SHA_RE.test(head.sha)
  ) {
    throw new Error("GitHub response is not a pull request");
  }
  const { stack } = v;
  return {
    number: v.number,
    sha: head.sha,
    labels: (Array.isArray(v.labels) ? v.labels : [])
      .filter(isRecord)
      .map((label) => String(label.name)),
    stack:
      isRecord(stack) && typeof stack.number === "number" && typeof stack.position === "number"
        ? { number: stack.number, position: stack.position }
        : null,
  };
};

/** The open pull requests above `pull` in its stack, the top one first. */
const above = (pull: Pull, open: readonly Pull[]): Pull[] => {
  const { stack } = pull;
  if (stack === null) return [];
  return open
    .filter((p) => p.stack?.number === stack.number && p.stack.position > stack.position)
    .toSorted((a, b) => b.stack!.position - a.stack!.position);
};

/** Why commit `sha` of pull request `number` is not measured now, or null when it is. */
export const whyNotMeasured = (
  number: number,
  sha: string,
  open: readonly Pull[],
): string | null => {
  const pull = open.find((p) => p.number === number);
  if (pull === undefined) return "it is closed";
  if (pull.sha !== sha) return "it has a newer commit";
  if (!pull.labels.includes(LABEL)) return `it has no \`${LABEL}\` label`;
  const top = above(pull, open)[0];
  if (top === undefined) return null;
  return `#${top.number} is on top of it: label that one, which measures the whole stack`;
};

/** What a pull request's status follows from. */
export interface Evidence {
  /** The newest finished measurement of its own head commit. */
  own: "success" | "failure" | null;
  /** An open pull request above it that passed with this head commit in it. */
  coveredBy: number | null;
  /** The open top of its stack, when that is another pull request. */
  top: number | null;
  labelled: boolean;
  /** Whether what it would add to main can move a measurement. */
  measured: boolean;
}

export const statusFor = (evidence: Evidence): Status => {
  const { own, coveredBy, top, labelled, measured } = evidence;
  if (own === "success") {
    return { state: "success", description: "Within the performance budgets" };
  }
  // Before its own failure: a layer above may hold the fix, and merges with it.
  if (coveredBy !== null) {
    return { state: "success", description: `Measured as part of #${coveredBy}` };
  }
  if (own === "failure") {
    return { state: "failure", description: "Over the performance budgets" };
  }
  if (!measured) {
    return { state: "success", description: "Changes nothing a perf scenario measures" };
  }
  if (top !== null) {
    return { state: "pending", description: `Waiting for the top of the stack, #${top}` };
  }
  return {
    state: "pending",
    description: labelled ? "Waiting for the measurement" : `Add the ${LABEL} label to measure`,
  };
};

const openPulls = async (gh: Gh, repo: string): Promise<Pull[]> =>
  (await getAll(gh, `repos/${repo}/pulls?state=open&per_page=100`)).map(parsePull);

/** The newest verdict on a commit. Skipped and cancelled ones are none: nothing was decided. */
const verdictOn = async (gh: Gh, repo: string, sha: string): Promise<Evidence["own"]> => {
  const listing = await getJson(
    gh,
    `repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(VERDICT_JOB)}&filter=all&per_page=100`,
  );
  if (!isRecord(listing) || !Array.isArray(listing.check_runs)) {
    throw new Error(`no check runs listed for ${sha}`);
  }
  const newest = listing.check_runs
    .filter(isRecord)
    .filter((run) => isRecord(run.app) && run.app.slug === "github-actions")
    .filter((run) => run.conclusion === "success" || run.conclusion === "failure")
    .toSorted((a, b) => String(b.completed_at).localeCompare(String(a.completed_at)))[0];
  if (newest === undefined) return null;
  return newest.conclusion === "success" ? "success" : "failure";
};

/** Whether what `sha` would add to main can move a measurement. */
const changesMeasured = async (gh: Gh, repo: string, sha: string): Promise<boolean> => {
  const compare = await getJson(gh, `repos/${repo}/compare/${MAIN}...${sha}`);
  const files = isRecord(compare) ? compare.files : undefined;
  if (!Array.isArray(files)) throw new Error(`no file list for ${sha}`);
  if (files.length >= COMPARE_FILES_MAX) return true;
  return files.filter(isRecord).some((file) => {
    if (file.filename === "package.json") return !isVersionBump(file.patch);
    return [file.filename, file.previous_filename].some(
      (path) => typeof path === "string" && isMeasured(path),
    );
  });
};

const contains = async (gh: Gh, repo: string, sha: string, part: string): Promise<boolean> => {
  if (part === sha) return true;
  const compare = await getJson(gh, `repos/${repo}/compare/${part}...${sha}`);
  return isRecord(compare) && compare.status === "ahead";
};

const currentStatus = async (gh: Gh, repo: string, sha: string): Promise<Status | null> => {
  const combined = await getJson(gh, `repos/${repo}/commits/${sha}/status?per_page=100`);
  const statuses = isRecord(combined) && Array.isArray(combined.statuses) ? combined.statuses : [];
  const found = statuses.filter(isRecord).find((status) => status.context === STATUS);
  if (found === undefined) return null;
  return {
    state:
      found.state === "success" ? "success" : found.state === "pending" ? "pending" : "failure",
    description: typeof found.description === "string" ? found.description : "",
  };
};

/** Brings every open pull request's status up to date with what GitHub holds now. */
export const update = async (gh: Gh, repo: string): Promise<void> => {
  const open = await openPulls(gh, repo);
  const own = new Map<string, Evidence["own"]>();
  for (const { sha } of open) if (!own.has(sha)) own.set(sha, await verdictOn(gh, repo, sha));

  const wanted = new Map<string, Status>();
  for (const pull of open) {
    const layers = above(pull, open);
    const verdict = own.get(pull.sha) ?? null;
    let coveredBy: number | null = null;
    if (verdict !== "success") {
      for (const layer of layers) {
        if (own.get(layer.sha) !== "success") continue;
        if (!(await contains(gh, repo, layer.sha, pull.sha))) continue;
        coveredBy = layer.number;
        break;
      }
    }
    const status = statusFor({
      own: verdict,
      coveredBy,
      top: layers[0]?.number ?? null,
      labelled: pull.labels.includes(LABEL),
      // Asked only when it decides: a commit with a result needs no exemption.
      measured:
        verdict !== null || coveredBy !== null || (await changesMeasured(gh, repo, pull.sha)),
    });
    // A status is the commit's: of two pull requests with one head, the one that passed counts.
    if (wanted.get(pull.sha)?.state !== "success") wanted.set(pull.sha, status);
  }

  for (const [sha, status] of wanted) {
    const now = await currentStatus(gh, repo, sha);
    if (now?.state === status.state && now.description === status.description) continue;
    console.log(`${sha.slice(0, 9)} ${status.state}: ${status.description}`);
    await gh([
      "api",
      "-X",
      "POST",
      `repos/${repo}/statuses/${sha}`,
      "-f",
      `context=${STATUS}`,
      "-f",
      `state=${status.state}`,
      "-f",
      `description=${status.description}`,
    ]);
  }
};

const main = async (): Promise<void> => {
  const repo = process.env.GITHUB_REPOSITORY;
  if (repo === undefined) throw new Error("perfGate runs only in GitHub Actions");
  const gh = runCommand("gh");
  const command = process.argv[2];

  if (command === "plan") {
    const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH!, "utf8")) as unknown;
    // Started by hand on a branch: measured wherever it is in a stack.
    let why: string | null = null;
    if (isRecord(event) && event.pull_request !== undefined) {
      const { number, sha } = parsePull(event.pull_request);
      why = whyNotMeasured(number, sha, await openPulls(gh, repo));
    }
    console.log(why === null ? "Measuring." : `::notice::Not measured: ${why}`);
    await appendFile(process.env.GITHUB_OUTPUT!, `measure=${why === null}\n`);
    return;
  }
  if (command === "update") {
    await update(gh, repo);
    return;
  }
  throw new Error("usage: perfGate.ts plan|update");
};

if (import.meta.main) await main();
