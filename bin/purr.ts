#!/usr/bin/env node
import { parseArgs } from "node:util";

import * as review from "../src/review.ts";
import * as github from "../src/github.ts";
import { insideRepo } from "../src/git.ts";
import { parsePrRef, type PrRef } from "../src/sessions.ts";
import { startServer } from "../src/server.ts";
import { runTui } from "../src/tui.ts";
import { availableViewers } from "../src/viewers.ts";
import { listSessions, stateDir } from "../src/state.ts";
import type { Session } from "../src/review.ts";

const USAGE = `purr — commit-by-commit PR review with blob-keyed reviewed state

usage:
  purr [pr]            open the review UI in a browser (default);
                       with no pr, opens the UI even outside a repo
  purr tui [pr]        full-screen terminal UI
  purr status [pr]     print what is reviewed at head
  purr sync [pr]       push viewed state to GitHub's Viewed checkboxes
  purr list            open PRs in this repo, and saved review sessions

options:
  --viewer <name>   TUI diff viewer: ${availableViewers().join(", ")}
  --port <n>        port for the web UI (default: random)
  --no-open         do not launch a browser
  -h, --help

"pr" is a number, URL, or owner/repo#N. Omit it while on a PR branch.`;

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    viewer: { type: "string" },
    port: { type: "string" },
    // parseArgs has no --no-<flag> negation, so the opt-out is its own option.
    "no-open": { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
  },
});

const COMMANDS = new Set(["tui", "status", "sync", "list", "web"]);
const [first, second] = positionals;
const isCommand = first !== undefined && COMMANDS.has(first);
const command = isCommand ? first : "web";
const target = isCommand ? second : first;

const printStatus = (session: Session): void => {
  const files = review.headView(session);
  for (const file of files) {
    const mark = file.reviewed ? "\x1b[32m✓\x1b[0m" : "\x1b[31m·\x1b[0m";
    console.log(`${mark} ${file.path}`);
  }
  const { reviewed, total } = review.summary(session);
  console.log(`\n${reviewed}/${total} files reviewed at head.`);
};

/** The repo the cwd's branch belongs to, split into a PR ref with `number`. */
const refInCwdRepo = (number: number): PrRef => {
  const repo = github.currentRepo();
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`unexpected repo name from gh: ${repo}`);
  // Canonical lowercase, like every parsed ref — this feeds /api/boot and the URL hash.
  return { owner: owner.toLowerCase(), repo: name.toLowerCase(), number };
};

/**
 * An explicit `purr <pr>` argument: number, URL, owner/repo#N, or branch.
 * URLs and owner/repo#N resolve anywhere. Everything else — bare numbers and
 * branch names — goes through gh exactly as it always did, so a fork clone
 * resolves against the upstream/base repo, not `origin`.
 */
const resolveTargetRef = (spec: string): PrRef => {
  const parsed = parsePrRef(spec);
  if (parsed) return parsed;
  if (!insideRepo()) {
    throw new Error(
      `cannot resolve "${spec}" — pass a PR URL or owner/repo#N, or run inside a clone`,
    );
  }
  return refInCwdRepo(github.pullRequest(spec).number);
};

/** The fast path: on a PR branch inside a clone, pre-open that PR. */
const inferRef = (): PrRef | null => {
  if (!insideRepo()) return null;
  try {
    return refInCwdRepo(github.pullRequest().number);
  } catch {
    return null; // no PR for this branch — launch sessionless
  }
};

const main = async () => {
  if (options.help) return console.log(USAGE);

  if (command === "list") {
    for (const pr of github.listPullRequests()) {
      console.log(
        `#${pr.number}\t${pr.changedFiles} files\t${pr.author?.login ?? ""}\t${pr.title}`,
      );
    }
    const sessions = listSessions();
    console.log(`\nsaved sessions (${stateDir()}):`);
    for (const entry of sessions) console.log(`  ${entry.repo}#${entry.pr}`);
    if (sessions.length === 0) console.log("  none yet");
    return;
  }

  // The web UI can launch from anywhere; the terminal commands still need a clone.
  if (command !== "web" && !insideRepo()) {
    throw new Error("run purr from inside a git clone of the repo");
  }

  switch (command) {
    case "tui":
      return runTui({ target, viewer: options.viewer });
    case "status":
      return printStatus(review.openSession(target));
    case "sync": {
      const result = review.syncViewed(review.openSession(target));
      return console.log(`Pushed ${result.pushed} change(s) across ${result.total} files.`);
    }
    default:
      return startServer({
        initial: target !== undefined ? resolveTargetRef(target) : inferRef(),
        port: options.port ? Number(options.port) : 0,
        open: !options["no-open"],
      });
  }
};

/** `execFileSync` failures carry `stderr` as a string or Buffer; other shapes aren't stringified. */
const stringifyStderr = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (value instanceof Buffer) return value.toString();
  return undefined;
};

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`purr: ${message}`);
  if (typeof error === "object" && error !== null && "stderr" in error) {
    const stderr = stringifyStderr(error.stderr);
    if (stderr) console.error(stderr);
  }
  process.exit(1);
}
