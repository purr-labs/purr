#!/usr/bin/env -S bun --use-system-ca
// PURR_PRINT_EXEC_ARGV=1 probe: prints process.execArgv and exits immediately.
// Note: ES module static imports evaluate before top-level code in this file,
// which is safe because none of the CLI's imported modules performs side effects on load.
if (process.env.PURR_PRINT_EXEC_ARGV === "1") {
  console.log(JSON.stringify(process.execArgv));
  process.exit(0);
}

import { parseArgs } from "node:util";

import * as review from "../src/review.ts";
import { createGitHubContext } from "../src/github.ts";
import { createDisposerScope } from "../src/cache.ts";
import { selectHost } from "../src/account/hostSelection.ts";
import { urlInput } from "@purr/github-refs";
import type { Account } from "../src/account/account.ts";
import { defaultGitRunner, describeGitFailure, GitError, insideRepo } from "../src/git.ts";
import { defaultSshHostOf, resolveBaseRepo } from "../src/repoResolve.ts";
import { cacheDir, type PrRef } from "../src/sessions.ts";
import { resolveLaunchTarget } from "../src/launchTarget.ts";
import { locatorProvider } from "../src/providers/localLocator.ts";
import { createShutdown, launchWeb } from "../src/launch.ts";
import type { Server } from "node:http";
import { createPrOwners, type PrOwners } from "../src/prOwners.ts";
import { listSessions, stateDir } from "../src/state.ts";
import type { Session } from "../src/review.ts";
import { currentWhitespaceMode, loadWhitespaceMode } from "../src/whitespaceMode.ts";
import { terminalSafe } from "../src/terminalText.ts";
import { VERSION } from "../src/version.ts";
import { providerCapabilities } from "../src/providers/capabilities.ts";
import {
  DISCLOSURE_VERSION,
  TERMINAL_NOTICE,
  accountIdentities,
  formatTelemetryStatus,
  heartbeat,
  readUsage,
  recordDisclosure,
  setOptOut,
} from "../src/usage.ts";
import { formatStatusLine, formatListLine } from "../src/cliLines.ts";
import {
  HISTORY_POLICIES,
  createStorageJanitor,
  formatBytes,
  formatGcReport,
  isHistoryPolicy,
  parseSize,
  scanCache,
} from "../src/storage.ts";

const USAGE = `purr — commit-by-commit PR review with blob-keyed reviewed state

usage:
  purr [pr]            open the review UI in a browser (default);
                       with no pr, opens the UI even outside a repo
  purr status [pr]     print what is reviewed at head
  purr sync [pr]       push viewed state to GitHub's Viewed checkboxes
  purr list            open PRs in this repo, and saved review sessions
  purr gc               reclaim idle auto-clones from the cache — see below
  purr telemetry       show what usage data purr sends, if any
  purr telemetry off   stop sending it (also: PURR_TELEMETRY=0, DO_NOT_TRACK=1)
  purr telemetry on    start sending it again

options:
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
  -v, --version     print the purr version and exit
  -h, --help

gc options (report-only unless applied):
  --dry-run         report the plan without removing anything
  --idle-days <n>   override the idle threshold in days (default: 30, saved policy)
  --max-size <s>    override the size cap, e.g. 2G, 512M, 1024 (bytes; default: saved policy)
  --all             evict every clone this command can see, ignoring idle time,
                    the size cap, and the 24h grace floor entirely. purr gc has
                    no SessionManager of its own even without --all, so a clone
                    open in a currently-running purr server is never specially
                    protected either way — see "Storage lifecycle" in
                    docs/guide.md for that accepted gap

"pr" is a number, URL, or owner/repo#N. Omit it while on a PR branch.`;

const PARSE_OPTIONS = {
  port: { type: "string" },
  // parseArgs has no --no-<flag> negation, so each opt-out is its own option.
  "no-open": { type: "boolean", default: false },
  "no-merge": { type: "boolean", default: false },
  history: { type: "string" },
  "dry-run": { type: "boolean", default: false },
  "idle-days": { type: "string" },
  "max-size": { type: "string" },
  all: { type: "boolean", default: false },
  version: { type: "boolean", short: "v" },
  help: { type: "boolean", short: "h" },
} as const;

/**
 * `parseArgs` throws synchronously (a `TypeError`, e.g. `--idle-days -1` —
 * `-1` looks like a flag, not that option's value, so it's "ambiguous")
 * for malformed CLI input. This call sits at module top level, entirely
 * outside the `try { await main() } catch` at the bottom of this file, so
 * an un-caught throw here used to print the runtime's own multi-line stack trace
 * instead of the same one-line `purr: <message>` every other bad-input
 * path in this file reports. Caught and reformatted here so it doesn't.
 */
let parsedArgs: ReturnType<
  typeof parseArgs<{ allowPositionals: true; options: typeof PARSE_OPTIONS }>
>;
try {
  parsedArgs = parseArgs({ allowPositionals: true, options: PARSE_OPTIONS });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`purr: ${terminalSafe(message)}`);
  process.exit(1);
}
const { values: options, positionals } = parsedArgs;

const COMMANDS = new Set(["status", "sync", "list", "gc", "web", "telemetry"]);
const [first, second] = positionals;
const isCommand = first !== undefined && COMMANDS.has(first);
const command = isCommand ? first : "web";
const target = isCommand ? second : first;

/** Runs a CLI command on its own owner registry, released (owner files removed) when it ends. */
const withOwners = async <T>(host: string, run: (owners: PrOwners) => Promise<T>): Promise<T> => {
  const owners = createPrOwners({ host });
  try {
    return await run(owners);
  } finally {
    await owners.closeAll();
  }
};

const printStatus = async (session: Session): Promise<void> => {
  const mode = currentWhitespaceMode();
  const files = await review.headView(session, mode);
  for (const file of files) {
    console.log(formatStatusLine(file));
  }
  const { reviewed, total } = await review.summary(session, mode);
  console.log(`\n${reviewed}/${total} files reviewed at head.`);
};

/** The account main() signed in with; the heartbeat after it reports its username. */
const cli: { account: Account | null } = { account: null };

const main = async () => {
  if (options.version) {
    console.log(`purr ${VERSION}`);
    return;
  }

  // First on purpose: someone who wants to turn telemetry off should never
  // have to find a git clone, a valid GH_HOST or a GitHub sign-in first.
  if (command === "telemetry") {
    if (target === "off" || target === "on") {
      await setOptOut(target === "off");
      // Turning it back ON must not inherit an acknowledgement nobody saw:
      // an install-time --no-telemetry leaves noticeVersion at 0.
      if (target === "on") {
        const state = readUsage();
        const seen = state && state !== "unreadable" ? (state.noticeVersion ?? 0) : 0;
        if (seen < DISCLOSURE_VERSION) {
          console.error(TERMINAL_NOTICE);
          // isTTY: true unconditionally. The TTY rule exists so that a
          // notice nobody could see does not count as disclosure; typing
          // `purr telemetry on` IS the affirmative act, whether or not
          // stderr happens to be a terminal.
          await recordDisclosure("cli", process.env, true);
        }
      }
    } else if (target !== undefined) {
      throw new Error(`unknown telemetry option: ${target}`);
    }
    console.log(formatTelemetryStatus());
    return;
  }

  // The positional is classified once, with the one URL rule (`urlInput`): a usable web URL
  // names the host; any other link (malformed, credentials, a non-web scheme) is an error
  // here, never a branch name or a silent github.com default. Ordinary text is a ref or branch.
  const targetLink = target === undefined ? null : urlInput(target);
  if (targetLink?.kind === "unusable") {
    // Never echoed: a refused URL can carry credentials.
    console.error("purr: the PR URL given is not usable: pass an http(s) link without credentials");
    process.exit(1);
  }
  const hostSelection = selectHost({
    env: process.env,
    prUrl: targetLink?.kind === "web" ? target : undefined,
  });
  if ("error" in hostSelection) {
    console.error(`purr: ${terminalSafe(hostSelection.error)}`);
    process.exit(1);
  }

  if (options.help) return console.log(USAGE);

  const needsBaseRepo = command === "web" || command === "status" || command === "sync";
  if (needsBaseRepo && target === undefined && (await insideRepo())) {
    const foreignHosts: string[] = [];
    await resolveBaseRepo(
      {
        git: defaultGitRunner,
        env: process.env,
        host: hostSelection.host,
        sshHostOf: defaultSshHostOf,
        onForeignHost: (h) => {
          foreignHosts.push(h);
        },
      },
      process.cwd(),
    );
    const foreignHost = foreignHosts[0];
    if (foreignHost) {
      console.error("purr: Set GH_HOST=" + foreignHost + " to use purr with GitHub Enterprise");
      process.exit(1);
    }
  }

  const cliDisposerScope = createDisposerScope();
  const context = createGitHubContext({ host: hostSelection.host, scope: cliDisposerScope });
  await context.account.ready;
  cli.account = context.account;

  try {
    const isWebOrGc = command === "web" || command === "gc";
    if (!isWebOrGc && context.account.state().kind === "signed-out") {
      console.error("Not signed in to GitHub. Open purr to sign in, or run `gh auth login`.");
      process.exit(1);
    }

    if (command === "status" || command === "sync") {
      loadWhitespaceMode();
    }

    if (command === "list") {
      const capabilities = providerCapabilities(context.account.host().host);
      for (const pr of await context.github.listPullRequests(capabilities)) {
        console.log(formatListLine(pr));
      }
      const sessions = listSessions(context.account.host().host);
      console.log(`\nsaved sessions (${stateDir()}):`);
      for (const entry of sessions) console.log(`  ${terminalSafe(entry.repo)}#${entry.pr}`);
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
      const maxBytes =
        options["max-size"] !== undefined ? parseSize(options["max-size"]) : undefined;
      if (options["max-size"] !== undefined && maxBytes === null) {
        throw new Error(`--max-size is not a recognizable size: ${options["max-size"]}`);
      }
      const scope = createDisposerScope();
      const storage = createStorageJanitor({ scope });
      const result = await storage.gc({
        dryRun: options["dry-run"],
        all: options.all,
        ...(options["idle-days"] !== undefined ? { idleDays: Number(options["idle-days"]) } : {}),
        ...(maxBytes !== undefined && maxBytes !== null ? { maxBytes } : {}),
      });
      storage.dispose();
      scope.dispose();
      console.log(formatGcReport(result));
      return;
    }

    // The web UI can launch from anywhere; the terminal commands still need a clone.
    if (command !== "web" && !(await insideRepo())) {
      throw new Error("run purr from inside a git clone of the repo");
    }

    // The terminal commands act as the one signed-in identity: no "you" set.
    // Each PR is opened with its provider's real column (`providerCapabilities`).
    const reviewDeps = { ...context, youLogins: () => undefined };
    switch (command) {
      case "status":
        return await withOwners(context.account.host().host, (owners) =>
          review.openSession(target, owners, reviewDeps, providerCapabilities).then(printStatus),
        );
      case "sync": {
        const result = await withOwners(context.account.host().host, (owners) =>
          review.syncCommand(target, owners, reviewDeps, providerCapabilities),
        );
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
        let initial: PrRef | null = null;
        let launchTarget: string | null = null;
        const acctState = context.account.state();
        if (target !== undefined && locatorProvider(target.trim()) !== null) {
          // A locator is the server's dispatcher's to resolve, with no account: a local change
          // opens through its provider, never through a GitHub lookup here.
          launchTarget = target;
        } else if (acctState.kind === "signed-in") {
          // Signed in at startup: resolve immediately via resolveLaunchTarget.
          // If target was passed and resolution fails, it throws, aborting startup with non-zero exit!
          initial = await resolveLaunchTarget(context.github, target, {
            origin: context.account.host().web,
            capabilities: providerCapabilities(context.account.host().host),
          });
        } else {
          // Not signed in at startup (signed-out OR unverified):
          // Keep raw target as pending launch intent; do NOT attempt resolution yet.
          launchTarget = target !== undefined ? target : (await insideRepo()) ? "" : null;
        }

        const { server, stopBackground } = await launchWeb({
          initial,
          launchTarget,
          port: options.port ? Number(options.port) : 0,
          open: !options["no-open"],
          github: context.github,
          connectivity: context.connectivity,
          account: context.account,
          identities: context.identities,
        });
        installShutdownHandlers(server, () => {
          stopBackground();
          cliDisposerScope.dispose();
        });
        return server;
      }
    }
  } finally {
    if (command !== "web") {
      cliDisposerScope.dispose();
    }
  }
};

/** Stops the background jobs, then closes the server, on the signals a terminal sends. */
const installShutdownHandlers = (server: Server, stopJobs: () => void): void => {
  const shutdown = createShutdown(server, stopJobs);
  // `once` per signal, so a second Ctrl-C exits immediately through the runtime's default handling.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, shutdown);
};

/** A failed child's error carries `stderr` as a string or Buffer; other shapes aren't stringified. */
const stringifyStderr = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (value instanceof Buffer) return value.toString();
  return undefined;
};

try {
  await main();
  // After main(), never before: an in-flight request keeps the loop alive,
  // and `purr status` must not appear to hang behind a dead endpoint. The
  // whole thing is bounded at 2s inside src/usage.ts and cannot throw,
  // print, or change the exit code. Commands that never sign in (`purr
  // telemetry`) send nothing: a report without a username is not one.
  const account = cli.account;
  if (account) await heartbeat({ identities: () => accountIdentities(account) });
} catch (error) {
  if (error instanceof GitError) {
    const detail = describeGitFailure(error.stderr);
    const message =
      detail !== "command failed"
        ? detail
        : error.status !== null
          ? `git exited ${error.status}`
          : "command failed";
    console.error(`purr: ${terminalSafe(message)}`);
  } else {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`purr: ${terminalSafe(message)}`);
    if (typeof error === "object" && error !== null && "stderr" in error) {
      const stderr = stringifyStderr(error.stderr);
      if (stderr) console.error(terminalSafe(stderr));
    }
  }
  process.exit(1);
}
