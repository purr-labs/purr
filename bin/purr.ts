#!/usr/bin/env node
import { parseArgs } from "node:util";

import * as review from "../src/review.ts";
import * as github from "../src/github.ts";
import { insideRepo } from "../src/git.ts";
import { cacheDir, parsePrRef, type PrRef } from "../src/sessions.ts";
import { startServer } from "../src/server.ts";
import type { Server } from "node:http";
import { runTui } from "../src/tui.ts";
import { availableViewers } from "../src/viewers.ts";
import { listSessions, stateDir } from "../src/state.ts";
import type { Session } from "../src/review.ts";
import {
  HISTORY_POLICIES,
  createStorageJanitor,
  effectiveHistoryPolicy,
  formatBytes,
  formatGcReport,
  isHistoryPolicy,
  parseSize,
  scanCache,
} from "../src/storage.ts";
import { createDeepener } from "../src/deepen.ts";

const USAGE = `purr — commit-by-commit PR review with blob-keyed reviewed state

usage:
  purr [pr]            open the review UI in a browser (default);
                       with no pr, opens the UI even outside a repo
  purr tui [pr]        full-screen terminal UI
  purr status [pr]     print what is reviewed at head
  purr sync [pr]       push viewed state to GitHub's Viewed checkboxes
  purr list            open PRs in this repo, and saved review sessions
  purr gc               reclaim idle auto-clones from the cache — see below

options:
  --viewer <name>   TUI diff viewer: ${availableViewers().join(", ")}
  --port <n>        port for the web UI (default: random)
  --no-open         do not launch a browser
  --no-merge        refuse to merge from purr (same as PURR_NO_MERGE=1): the
                    merge box renders read-only and POST .../merge answers 403
  --history <mode>  how much repo history to download, for this run only (same
                    as PURR_HISTORY): eager (full clone up front, the old
                    behaviour), after-open (default: open off the PR's own
                    commits, download the rest in the background), on-demand
                    (download the first time blame or file history needs it),
                    never (only when asked). The saved default lives in
                    Settings -> Storage.
  -h, --help

gc options (report-only unless applied):
  --dry-run         report the plan without removing anything
  --idle-days <n>   override the idle threshold in days (default: 30, saved policy)
  --max-size <s>    override the size cap, e.g. 2G, 512M, 1024 (bytes; default: saved policy)
  --all             evict every clone this command can see, ignoring idle time,
                    the size cap, and the 24h grace floor entirely. purr gc has
                    no SessionManager of its own even without --all, so a clone
                    open in a currently-running purr server is never specially
                    protected either way — see the README's "Storage lifecycle"
                    section for that accepted gap

"pr" is a number, URL, or owner/repo#N. Omit it while on a PR branch.`;

const PARSE_OPTIONS = {
  viewer: { type: "string" },
  port: { type: "string" },
  // parseArgs has no --no-<flag> negation, so each opt-out is its own option.
  "no-open": { type: "boolean", default: false },
  "no-merge": { type: "boolean", default: false },
  history: { type: "string" },
  "dry-run": { type: "boolean", default: false },
  "idle-days": { type: "string" },
  "max-size": { type: "string" },
  all: { type: "boolean", default: false },
  help: { type: "boolean", short: "h" },
} as const;

/**
 * `parseArgs` throws synchronously (a `TypeError`, e.g. `--idle-days -1` —
 * `-1` looks like a flag, not that option's value, so it's "ambiguous")
 * for malformed CLI input. This call sits at module top level, entirely
 * outside the `try { await main() } catch` at the bottom of this file, so
 * an un-caught throw here used to print node's own multi-line stack trace
 * instead of the same one-line `purr: <message>` every other bad-input
 * path in this file reports. Caught and reformatted here so it doesn't.
 */
let parsedArgs: ReturnType<
  typeof parseArgs<{ allowPositionals: true; options: typeof PARSE_OPTIONS }>
>;
try {
  parsedArgs = parseArgs({ allowPositionals: true, options: PARSE_OPTIONS });
} catch (error) {
  console.error(`purr: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
const { values: options, positionals } = parsedArgs;

const COMMANDS = new Set(["tui", "status", "sync", "list", "gc", "web"]);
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
    const inventory = scanCache();
    console.log(
      `\ncache (${cacheDir()}): ${inventory.repos.length} repo(s), ${formatBytes(inventory.totalBytes)}`,
    );
    return;
  }

  // `purr gc` is a standalone run, independent of `PURR_GC` (that env var
  // only gates the AT-START deferred sweep below) and of any running server
  // — it never has a SessionManager, so it protects nothing beyond the 24h
  // grace floor (`--all` bypasses even that; §6's accepted gap: "cannot see
  // a running server's open sessions"). Never spawns `gh`; fs-only.
  if (command === "gc") {
    if (options["idle-days"] !== undefined && !/^\d+$/.test(options["idle-days"])) {
      throw new Error(`--idle-days must be a non-negative integer, got: ${options["idle-days"]}`);
    }
    const maxBytes = options["max-size"] !== undefined ? parseSize(options["max-size"]) : undefined;
    if (options["max-size"] !== undefined && maxBytes === null) {
      throw new Error(`--max-size is not a recognizable size: ${options["max-size"]}`);
    }
    const storage = createStorageJanitor();
    const result = await storage.gc({
      dryRun: options["dry-run"],
      all: options.all,
      ...(options["idle-days"] !== undefined ? { idleDays: Number(options["idle-days"]) } : {}),
      ...(maxBytes !== undefined && maxBytes !== null ? { maxBytes } : {}),
    });
    console.log(formatGcReport(result));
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
      return printStatus(await review.openSession(target));
    case "sync": {
      const result = review.syncViewed(await review.openSession(target));
      return console.log(`Pushed ${result.pushed} change(s) across ${result.total} files.`);
    }
    default: {
      // The flag sets the env var the server already reads per request (§3.9's
      // "`PURR_NO_MERGE=1` (or `--no-merge`)"), rather than becoming a second,
      // parallel way to express the same thing: one predicate
      // (`server.mergeDisabled`) decides, so the flag and the variable can never
      // disagree, and a request-time read keeps working for a user who exports the
      // variable in a wrapper script instead.
      if (options["no-merge"]) process.env.PURR_NO_MERGE = "1";
      // Same shape as --no-merge: the flag sets the env var one predicate
      // (`storage.effectiveHistoryPolicy`) already reads, rather than becoming
      // a second, parallel way to say the same thing.
      if (options.history !== undefined) {
        if (!isHistoryPolicy(options.history)) {
          throw new Error(
            `--history must be one of ${HISTORY_POLICIES.join(", ")}, got: ${options.history}`,
          );
        }
        process.env.PURR_HISTORY = options.history;
      }
      const storage = createStorageJanitor();
      // Each needs the other: the job fires the janitor's cap-only sweep when
      // it completes (that is when the bytes land), and the janitor needs the
      // job's in-flight dirs in its protected set and its per-repo state for
      // the inventory rows. So the janitor is built first and told about the
      // deepener immediately after.
      const deepen = createDeepener({
        onCloneComplete: (dir) => storage.onCloneComplete(dir),
        // Settings → Storage must never show a row that is a minute behind the
        // download it is describing: the inventory's own 60s cache is fine, the
        // history state is not (see `StorageJanitor.payload`).
        onTransition: () => storage.invalidatePayload(),
        // `eager` means "clone the whole repo up front", which IS consent for
        // the finishing fetch — so the size gate does not apply to it. Read per
        // call, like every other policy read, so `Settings → Full history` takes
        // effect on the next job with nothing to invalidate.
        eager: () => effectiveHistoryPolicy() === "eager",
      });
      storage.attachDeepen(() => deepen.activeDirs());
      storage.attachCloneState((dir, repo) => deepen.state(dir, repo));
      const server = await startServer({
        initial: target !== undefined ? resolveTargetRef(target) : inferRef(),
        port: options.port ? Number(options.port) : 0,
        open: !options["no-open"],
        storage,
        deepen,
      });
      // Deferred, UNREF'd, and scheduled from HERE — never inside
      // `startServer` — so it never delays `listen` or the initial open,
      // never blocks process exit, and never becomes a second timer for
      // tests to leak (design §3). `PURR_GC=0` is belt-and-braces for CI
      // and for anything that starts many servers in one process.
      if (process.env.PURR_GC !== "0") {
        setTimeout(() => void storage.sweep(), 30_000).unref();
      }
      installShutdownHandlers(server, () => deepen.stopAll());
      return server;
    }
  }
};

/**
 * Stops the deepen job's git children, then closes the server, on the signals a
 * terminal actually sends.
 *
 * Without this, `Ctrl-C` or `kill <purr>` left the background `git fetch` — and
 * its `git-remote-https`/`curl` children — running, still writing a pack into a
 * cache directory the NEXT purr instance's at-start sweep may rename out from
 * under it. That is exactly the cross-process race the storage design exists to
 * avoid, and it was reachable by the most ordinary way to stop a program.
 *
 * `stopJobs` FIRST, synchronously, and again on the way out — not left to
 * `server.on("close")`. `server.close()` only stops accepting new connections
 * and fires `close` once the in-flight ones finish, so with ANY request still
 * open (a `GET …/session` parked on the clone's fetch lane is exactly that, and
 * a keep-alive socket does it too) `close` never fired inside the grace period
 * and the 2 s backstop called `process.exit` with `stopAll` never having run.
 * The children are `detached`, so the terminal's own SIGINT does not reach them
 * either: they were re-parented to pid 1 and kept writing.
 *
 * `closeAllConnections()` for the same reason from the other side: it destroys
 * those in-flight sockets so `close` fires promptly instead of at the timer.
 * Stopping the git children is the point; waiting for a browser is not. `once`
 * per signal, so a second Ctrl-C exits immediately through node's default
 * handling.
 */
const SHUTDOWN_GRACE_MS = 2_000;

const installShutdownHandlers = (server: Server, stopJobs: () => void): void => {
  let closing = false;
  const exitCleanly = (): never => {
    // Idempotent, and deliberately repeated: a job could have been started by a
    // request that was already in flight when the signal arrived.
    stopJobs();
    process.exit(0);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      if (closing) return;
      closing = true;
      stopJobs();
      const timer = setTimeout(exitCleanly, SHUTDOWN_GRACE_MS);
      timer.unref();
      server.close(exitCleanly);
      server.closeAllConnections();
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
