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
// the next update, whatever starts it, corrects the rest. What cannot be read
// about one pull request counts against that one, and holds up no other.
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
export const PERF_WORKFLOW = ".github/workflows/perf.yml";

const MAIN = "main";
/** The compare API lists at most this many files; at the limit some may be missing. */
const COMPARE_FILES_MAX = 300;
/** GitHub Actions, among the apps that write check runs. */
const ACTIONS_APP_ID = 15368;
/** A workflow run is one attempt and at most 50 re-runs. */
const ATTEMPTS_MAX = 51;
/** Pull requests asked about in one query. */
const QUERY_PULLS = 20;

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
  /^test\/helpers\//,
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
  /** What clicking it opens: the run that decided, or the pull request it waits for. */
  url: string | null;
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
  /** Whether all of this could be read from GitHub. */
  read: boolean;
  /** Whether its own diff, or what it would add to main, can move a measurement. */
  measured: boolean;
}

export const statusFor = (evidence: Evidence): Omit<Status, "url"> => {
  const { own, coveredBy, top, labelled, read, measured } = evidence;
  if (own === "success") {
    return { state: "success", description: "Within the performance budgets" };
  }
  // Before its own failure, even a newer one: a layer above may hold the fix, and merges with it.
  if (coveredBy !== null) {
    return { state: "success", description: `Measured as part of #${coveredBy}` };
  }
  if (own === "failure") {
    return { state: "failure", description: "Over the performance budgets" };
  }
  if (!read) {
    return { state: "pending", description: "Could not be read from GitHub; will be tried again" };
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

/** What one query tells about a pull request's head commit. */
interface Facts {
  own: Evidence["own"];
  /** The run `own` is from. */
  run: string | null;
  /** The status it has now. */
  status: Status | null;
  /** Paths its own diff changes, at most 100. */
  paths: string[];
  /** Whether it is still open, a moment after it was listed. */
  open: boolean;
  /** Whether it is, and with the head commit it was listed with. */
  current: boolean;
}

const nodesOf = (connection: unknown): Record<string, unknown>[] => {
  if (!isRecord(connection) || !Array.isArray(connection.nodes)) {
    throw new Error("GitHub response has no list where one was asked for");
  }
  return connection.nodes.filter(isRecord);
};

const query = async (gh: Gh, repo: string, fields: string): Promise<Record<string, unknown>> => {
  const [owner, name] = repo.split("/");
  const answer: unknown = JSON.parse(
    await gh([
      "api",
      "graphql",
      "-f",
      `query=query { repository(owner: "${owner}", name: "${name}") { ${fields} } }`,
    ]),
  );
  const data = isRecord(answer) ? answer.data : undefined;
  if (!isRecord(data) || !isRecord(data.repository)) throw new Error("no answer to a query");
  return data.repository;
};

/** A commit's check suites, one for each workflow run, with the verdicts that decided something. */
const suites = (before: string | null): string => `
  checkSuites(last: 30, filterBy: { appId: ${ACTIONS_APP_ID} }${before === null ? "" : `, before: ${JSON.stringify(before)}`}) {
    pageInfo { hasPreviousPage startCursor }
    nodes {
      workflowRun { url file { path } }
      checkRuns(first: ${ATTEMPTS_MAX}, filterBy: { checkType: ALL, checkName: "${VERDICT_JOB}", conclusions: [SUCCESS, FAILURE] }) {
        nodes { conclusion completedAt }
      }
    }
  }`;

/** The newest verdict on a commit. Skipped and cancelled ones are none: nothing was decided. */
const newestVerdict = async (
  gh: Gh,
  repo: string,
  sha: string,
  commit: Record<string, unknown>,
): Promise<Pick<Facts, "own" | "run">> => {
  const verdicts: Record<string, unknown>[] = [];
  let connection = commit.checkSuites;
  for (;;) {
    for (const suite of nodesOf(connection)) {
      const run = suite.workflowRun;
      const file = isRecord(run) ? run.file : undefined;
      if (!isRecord(run) || !isRecord(file) || file.path !== PERF_WORKFLOW) continue;
      verdicts.push(...nodesOf(suite.checkRuns).map((verdict) => ({ ...verdict, run: run.url })));
    }
    const page = isRecord(connection) ? connection.pageInfo : undefined;
    if (!isRecord(page) || page.hasPreviousPage !== true) break;
    const older = await query(
      gh,
      repo,
      `commit: object(oid: "${sha}") { ... on Commit { ${suites(String(page.startCursor))} } }`,
    );
    connection = isRecord(older.commit) ? older.commit.checkSuites : undefined;
  }
  const newest = verdicts.toSorted((a, b) =>
    String(b.completedAt).localeCompare(String(a.completedAt)),
  )[0];
  if (newest === undefined) return { own: null, run: null };
  return {
    own: newest.conclusion === "SUCCESS" ? "success" : "failure",
    run: typeof newest.run === "string" ? newest.run : null,
  };
};

const statusOf = (commit: Record<string, unknown>): Status | null => {
  const context = isRecord(commit.status) ? commit.status.context : undefined;
  if (!isRecord(context)) return null;
  return {
    state:
      context.state === "SUCCESS" ? "success" : context.state === "PENDING" ? "pending" : "failure",
    description: typeof context.description === "string" ? context.description : "",
    url: typeof context.targetUrl === "string" ? context.targetUrl : null,
  };
};

const readFacts = async (gh: Gh, repo: string, pulls: readonly Pull[]): Promise<Facts[]> => {
  const answer = await query(
    gh,
    repo,
    pulls
      .map(
        ({ number, sha }) => `
  pull${number}: pullRequest(number: ${number}) { state headRefOid files(first: 100) { nodes { path } } }
  commit${number}: object(oid: "${sha}") { ... on Commit { status { context(name: "${STATUS}") { state description targetUrl } } ${suites(null)} } }`,
      )
      .join(""),
  );
  return Promise.all(
    pulls.map(async ({ number, sha }) => {
      const pull = answer[`pull${number}`];
      const commit = answer[`commit${number}`];
      if (!isRecord(pull) || !isRecord(commit)) throw new Error(`nothing known about #${number}`);
      return {
        ...(await newestVerdict(gh, repo, sha, commit)),
        status: statusOf(commit),
        paths: nodesOf(pull.files).map((file) => String(file.path)),
        open: pull.state === "OPEN",
        current: pull.state === "OPEN" && pull.headRefOid === sha,
      };
    }),
  );
};

/** Facts by pull request number, without those that could not be read, which go to `failed`. */
const factsOf = async (
  gh: Gh,
  repo: string,
  open: readonly Pull[],
  failed: (what: string, error: unknown) => void,
): Promise<Map<number, Facts>> => {
  const facts = new Map<number, Facts>();
  for (let from = 0; from < open.length; from += QUERY_PULLS) {
    const pulls = open.slice(from, from + QUERY_PULLS);
    try {
      const read = await readFacts(gh, repo, pulls);
      for (const [i, pull] of pulls.entries()) facts.set(pull.number, read[i]!);
    } catch {
      // One of them may be what fails, so each is asked about by itself.
      for (const pull of pulls) {
        try {
          facts.set(pull.number, (await readFacts(gh, repo, [pull]))[0]!);
        } catch (error) {
          failed(`reading #${pull.number}`, error);
        }
      }
    }
  }
  return facts;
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

/** The status alone, for when the query fails: an unchanged one is not to be written again. */
const readStatus = async (gh: Gh, repo: string, sha: string): Promise<Status | null> => {
  const combined = await getJson(gh, `repos/${repo}/commits/${sha}/status?per_page=100`);
  const found = (isRecord(combined) && Array.isArray(combined.statuses) ? combined.statuses : [])
    .filter(isRecord)
    .find((status) => status.context === STATUS);
  return found === undefined
    ? null
    : statusOf({
        status: {
          context: {
            ...found,
            state: String(found.state).toUpperCase(),
            targetUrl: found.target_url,
          },
        },
      });
};

/** Where the evidence for a status is: the run that decided it, or the pull request waited for. */
const linkFor = (
  repo: string,
  { own, coveredBy, top }: Pick<Evidence, "own" | "coveredBy" | "top">,
  { state }: Pick<Status, "state">,
  facts: ReadonlyMap<number, Facts>,
  number: number,
): string | null => {
  const decider = coveredBy ?? (own === null ? null : number);
  if (decider !== null) return facts.get(decider)?.run ?? null;
  return top === null || state !== "pending" ? null : `https://github.com/${repo}/pull/${top}`;
};

const post = (gh: Gh, repo: string, sha: string, status: Status): Promise<string> =>
  gh([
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
    ...(status.url === null ? [] : ["-f", `target_url=${status.url}`]),
  ]);

/**
 * Brings every open pull request's status up to date with what GitHub holds
 * now. A call that fails counts against the pull request it was for; the others
 * are still updated, and the failures are thrown together at the end.
 */
export const update = async (gh: Gh, repo: string): Promise<void> => {
  const errors: Error[] = [];
  const failed = (what: string, error: unknown): void => {
    errors.push(new Error(`${what}: ${String(error)}`, { cause: error }));
  };
  const open = await openPulls(gh, repo);
  const facts = await factsOf(gh, repo, open, failed);

  const wanted = new Map<string, { status: Status; now: Status | null }>();
  for (const pull of open) {
    const known = facts.get(pull.number);
    // Pushed to or closed since it was listed: its event brings another update.
    if (known?.current === false) continue;
    const layers = above(pull, open).filter((layer) => facts.get(layer.number)?.open !== false);
    const own = known?.own ?? null;
    let coveredBy: number | null = null;
    if (own !== "success") {
      for (const layer of layers) {
        const passed = facts.get(layer.number);
        if (passed?.own !== "success" || !passed.current) continue;
        try {
          if (!(await contains(gh, repo, layer.sha, pull.sha))) continue;
        } catch (error) {
          failed(`comparing #${pull.number} with #${layer.number}`, error);
          continue;
        }
        coveredBy = layer.number;
        break;
      }
    }
    let read = known !== undefined;
    let measured = true;
    // Asked only when it decides. A layer that changes something measured is
    // measured without asking, even if it only undoes what is below it.
    if (
      own === null &&
      coveredBy === null &&
      known?.paths.every((path) => path === "package.json" || !isMeasured(path))
    ) {
      try {
        measured = await changesMeasured(gh, repo, pull.sha);
      } catch (error) {
        failed(`comparing #${pull.number} with ${MAIN}`, error);
        read = false;
      }
    }
    const top = layers[0]?.number ?? null;
    const decided = statusFor({
      own,
      coveredBy,
      top,
      labelled: pull.labels.includes(LABEL),
      read,
      measured,
    });
    const status = {
      ...decided,
      url: linkFor(repo, { own, coveredBy, top }, decided, facts, pull.number),
    };
    // A status is the commit's: of two pull requests with one head, the one that passed counts.
    if (wanted.get(pull.sha)?.status.state !== "success") {
      let now = known?.status ?? null;
      if (known === undefined) {
        try {
          now = await readStatus(gh, repo, pull.sha);
        } catch (error) {
          failed(`reading the status of #${pull.number}`, error);
        }
      }
      wanted.set(pull.sha, { status, now });
    }
  }

  // Passes to take back go first: until then the pull request could be merged.
  const takesBack = ({ status, now }: { status: Status; now: Status | null }): boolean =>
    now?.state === "success" && status.state !== "success";
  const writes = [...wanted]
    .filter(
      ([, { status, now }]) =>
        now?.state !== status.state ||
        now.description !== status.description ||
        now.url !== status.url,
    )
    .toSorted(([, a], [, b]) => Number(takesBack(b)) - Number(takesBack(a)));
  for (const [sha, { status }] of writes) {
    console.log(`${sha.slice(0, 9)} ${status.state}: ${status.description}`);
    try {
      await post(gh, repo, sha, status);
    } catch (error) {
      failed(`writing the status of ${sha}`, error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, errors.map((error) => error.message).join("\n"));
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
