#!/usr/bin/env bun
// The `perf` commit status, which main's ruleset requires: whether a pull
// request may merge as far as performance goes. The "Perf" workflow
// (.github/workflows/perf.yml) measures; this decides and is the only writer.
//
//   bun scripts/perfGate.ts plan      in perf.yml: is this pull request measured now?
//   bun scripts/perfGate.ts update    in perf-gate.yml: set the statuses an event calls for
//   bun scripts/perfGate.ts pull <n>  in release-please.yml: the same for a pull request
//                                     opened with the workflow token, which starts no workflows
//
// The rule is fail closed. Only a finished measurement of a commit, or a diff
// that cannot move one, turns `perf` green; a missing label, a skipped run or
// a pull request that is not the top of its stack leaves it pending, which
// blocks the merge. (GitHub counts a skipped job as passed, which is why this
// is a status written here and not a job of the workflow that measures.)
//
// A stack is measured once, at its top, against main: the top holds every
// layer, so its pass also covers each pull request below whose head commit is
// part of what was measured.

import { appendFile, readFile } from "node:fs/promises";

import { getAll, getJson, isRecord, SHA_RE, type Gh } from "./releaseGitHub.ts";
import { runCommand } from "./runCommand.ts";

export const STATUS = "perf";
export const LABEL = "perf";
export const WORKFLOW_PATH = ".github/workflows/perf.yml";
/** The job of perf.yml whose result is the measurement's. */
export const VERDICT_JOB = "perf verdict";

/** What can move a measurement; a trailing slash is a directory. */
const MEASURED = ["web/", "packages/", "src/", "perf/", ".smoke/", "grammars/", "bun.lock"];
/** The compare API lists at most this many files; at the limit some may be missing. */
const COMPARE_FILES_MAX = 300;

export interface Pull {
  number: number;
  /** Its head commit. */
  sha: string;
  labels: string[];
  /** The branch it lands on in the end: its stack's base, or its own. */
  base: string;
  stack: { number: number; position: number } | null;
}

export interface Status {
  state: "success" | "failure" | "pending";
  description: string;
}

export const parsePull = (v: unknown): Pull => {
  const head = isRecord(v) ? v.head : undefined;
  const base = isRecord(v) ? v.base : undefined;
  if (
    !isRecord(v) ||
    !isRecord(head) ||
    !isRecord(base) ||
    typeof v.number !== "number" ||
    typeof head.sha !== "string" ||
    !SHA_RE.test(head.sha) ||
    typeof base.ref !== "string"
  ) {
    throw new Error("GitHub response is not a pull request");
  }
  const { stack } = v;
  const stackBase = isRecord(stack) && isRecord(stack.base) ? stack.base.ref : undefined;
  return {
    number: v.number,
    sha: head.sha,
    labels: (Array.isArray(v.labels) ? v.labels : [])
      .filter(isRecord)
      .map((label) => String(label.name)),
    base: typeof stackBase === "string" ? stackBase : base.ref,
    stack:
      isRecord(stack) && typeof stack.number === "number" && typeof stack.position === "number"
        ? { number: stack.number, position: stack.position }
        : null,
  };
};

/** The open pull requests of `pull`'s stack, bottom first; just `pull` outside one. */
export const stackOf = (pull: Pull, open: readonly Pull[]): Pull[] => {
  const { stack } = pull;
  if (stack === null) return [pull];
  return open
    .filter((p) => p.stack?.number === stack.number)
    .toSorted((a, b) => a.stack!.position - b.stack!.position);
};

/** Why `pull` is not measured now, or null when it is. */
export const whyNotMeasured = (pull: Pull, open: readonly Pull[]): string | null => {
  if (!pull.labels.includes(LABEL)) return `it has no \`${LABEL}\` label`;
  const top = stackOf(pull, open).at(-1);
  if (top !== undefined && top.number !== pull.number) {
    return `#${top.number} is on top of it: label that one, which measures the whole stack`;
  }
  return null;
};

/** Whether a changed file can move a measurement. */
export const isMeasured = (path: string): boolean =>
  MEASURED.some((m) => (m.endsWith("/") ? path.startsWith(m) : path === m));

/** What `pull` shows while its head commit has no measurement. */
export const unmeasuredStatus = (
  pull: Pull,
  open: readonly Pull[],
  touchesMeasured: boolean,
): Status => {
  if (!touchesMeasured) {
    return { state: "success", description: "Changes nothing a perf scenario measures" };
  }
  const top = stackOf(pull, open).at(-1);
  if (top !== undefined && top.number !== pull.number) {
    return { state: "pending", description: `Waiting for the top of the stack, #${top.number}` };
  }
  return pull.labels.includes(LABEL)
    ? { state: "pending", description: "Waiting for the measurement" }
    : { state: "pending", description: `Add the ${LABEL} label to measure` };
};

const coveredBy = (number: number): string => `Covered by #${number}, `;

const openPulls = async (gh: Gh, repo: string): Promise<Pull[]> =>
  (await getAll(gh, `repos/${repo}/pulls?state=open&per_page=100`)).map(parsePull);

/** Whether the commits `pull` would add to its base change something measured. */
const touchesMeasured = async (gh: Gh, repo: string, pull: Pull): Promise<boolean> => {
  const compare = await getJson(
    gh,
    `repos/${repo}/compare/${encodeURIComponent(pull.base)}...${pull.sha}`,
  );
  const files = isRecord(compare) ? compare.files : undefined;
  if (!Array.isArray(files)) throw new Error(`no file list for #${pull.number}`);
  return (
    files.length >= COMPARE_FILES_MAX ||
    files
      .filter(isRecord)
      .some((f) =>
        [f.filename, f.previous_filename].some((p) => typeof p === "string" && isMeasured(p)),
      )
  );
};

const statusOf = async (gh: Gh, repo: string, sha: string): Promise<Status | null> => {
  const combined = await getJson(gh, `repos/${repo}/commits/${sha}/status?per_page=100`);
  const statuses = isRecord(combined) && Array.isArray(combined.statuses) ? combined.statuses : [];
  const found = statuses.filter(isRecord).find((s) => s.context === STATUS);
  if (found === undefined) return null;
  return {
    state:
      found.state === "success" ? "success" : found.state === "pending" ? "pending" : "failure",
    description: typeof found.description === "string" ? found.description : "",
  };
};

const setStatus = async (
  gh: Gh,
  repo: string,
  sha: string,
  status: Status,
  url?: string,
): Promise<void> => {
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
    ...(url === undefined ? [] : ["-f", `target_url=${url}`]),
  ]);
};

/** Gives `pulls` their unmeasured status, leaving a commit that already has a result alone. */
const refresh = async (
  gh: Gh,
  repo: string,
  pulls: readonly Pull[],
  open: readonly Pull[],
): Promise<void> => {
  for (const pull of pulls) {
    const now = await statusOf(gh, repo, pull.sha);
    if (now !== null && now.state !== "pending") continue;
    const next = unmeasuredStatus(pull, open, await touchesMeasured(gh, repo, pull));
    if (now?.state === next.state && now.description === next.description) continue;
    await setStatus(gh, repo, pull.sha, next);
  }
};

/** A pull request changed: it, and the others in its stack, may wait for something else now. */
export const onPullRequest = async (
  gh: Gh,
  repo: string,
  action: string,
  payload: unknown,
): Promise<void> => {
  const pull = parsePull(payload);
  const open = await openPulls(gh, repo);
  if (action !== "closed") {
    // The listing's copy: the payload's is as old as the event.
    const current = open.find((p) => p.number === pull.number);
    if (current !== undefined) await refresh(gh, repo, stackOf(current, open), open);
    return;
  }
  // Closed without merging, it takes away the code its pass was measured with
  // (maybe the fix for a slowdown below), so what it covered is unmeasured again.
  if (isRecord(payload) && payload.merged !== true) {
    for (const other of open) {
      const now = await statusOf(gh, repo, other.sha);
      if (now?.state !== "success" || !now.description.startsWith(coveredBy(pull.number))) continue;
      await setStatus(gh, repo, other.sha, unmeasuredStatus(other, open, true));
    }
  }
  await refresh(gh, repo, pull.stack === null ? [] : stackOf(pull, open), open);
};

/** A run of perf.yml ended: its verdict is its commit's, and a pass covers the layers below. */
export const onMeasured = async (gh: Gh, repo: string, runId: number): Promise<void> => {
  const run = await getJson(gh, `repos/${repo}/actions/runs/${runId}`);
  if (
    !isRecord(run) ||
    typeof run.head_sha !== "string" ||
    !SHA_RE.test(run.head_sha) ||
    typeof run.path !== "string" ||
    run.path.split("@")[0] !== WORKFLOW_PATH
  ) {
    throw new Error(`run ${runId} is not a run of ${WORKFLOW_PATH}`);
  }
  const listing = await getJson(gh, `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`);
  const jobs =
    isRecord(listing) && Array.isArray(listing.jobs) ? listing.jobs.filter(isRecord) : [];
  const verdict = jobs.find((job) => job.name === VERDICT_JOB)?.conclusion;
  // Skipped (nothing was measured) or cancelled (a newer push): no result.
  if (verdict !== "success" && verdict !== "failure") return;

  const sha = run.head_sha;
  const url = typeof run.html_url === "string" ? run.html_url : undefined;
  const passed = verdict === "success";
  await setStatus(
    gh,
    repo,
    sha,
    passed
      ? { state: "success", description: "Within the performance budgets" }
      : { state: "failure", description: "Slower than the performance budgets allow" },
    url,
  );
  if (!passed) return;

  const open = await openPulls(gh, repo);
  for (const measured of open.filter((p) => p.sha === sha && p.stack !== null)) {
    for (const lower of stackOf(measured, open)) {
      if (lower.number === measured.number) break;
      if (lower.sha === sha) continue;
      const compare = await getJson(gh, `repos/${repo}/compare/${lower.sha}...${sha}`);
      if (!isRecord(compare) || compare.status !== "ahead") continue;
      await setStatus(
        gh,
        repo,
        lower.sha,
        { state: "success", description: `${coveredBy(measured.number)}measured with it` },
        url,
      );
    }
  }
};

const main = async (): Promise<void> => {
  const repo = process.env.GITHUB_REPOSITORY;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (repo === undefined || eventPath === undefined) {
    throw new Error("perfGate runs only in GitHub Actions");
  }
  const gh = runCommand("gh");
  const event = JSON.parse(await readFile(eventPath, "utf8")) as unknown;
  if (!isRecord(event)) throw new Error("the event is not an object");
  const command = process.argv[2];

  if (command === "plan") {
    // Started by hand on a branch: measure it wherever it is in a stack.
    let why: string | null = null;
    if (event.pull_request !== undefined) {
      const { number } = parsePull(event.pull_request);
      const open = await openPulls(gh, repo);
      const pull = open.find((p) => p.number === number);
      why = pull === undefined ? "it is closed" : whyNotMeasured(pull, open);
    }
    console.log(why === null ? "Measuring." : `::notice::Not measured: ${why}`);
    await appendFile(process.env.GITHUB_OUTPUT!, `measure=${why === null}\n`);
    return;
  }
  if (command === "update") {
    if (isRecord(event.workflow_run)) {
      await onMeasured(gh, repo, Number(event.workflow_run.id));
    } else {
      await onPullRequest(gh, repo, String(event.action), event.pull_request);
    }
    return;
  }
  if (command === "pull" && /^[1-9]\d*$/.test(process.argv[3] ?? "")) {
    const pull = await getJson(gh, `repos/${repo}/pulls/${process.argv[3]}`);
    await onPullRequest(gh, repo, "synchronize", pull);
    return;
  }
  throw new Error("usage: perfGate.ts plan|update|pull <number>");
};

if (import.meta.main) await main();
