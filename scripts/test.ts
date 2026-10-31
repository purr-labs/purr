#!/usr/bin/env bun
// `bun run test`, the gate: the server suite on Bun, in parallel, then the
// web suite. Every `test/*.test.ts` runs on Bun; nothing needs Node.
//
// Bun's --timeout and Vitest's testTimeout are per test; a worker stuck outside
// a test, or spinning without yielding to a timer, would hang a run, so each
// run, server and web, gets a deadline, and the group it leads is killed
// when it passes and when it ends, so stragglers a test left are reaped.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEADLINE_MS = 10 * 60_000;
export const PRELOAD = "./test/helpers/noRealGitHub.ts";
export const LIVE_PRELOAD = "./test/helpers/liveGitHub.ts";
const ENDPOINT_TEST_DIR = "usage-endpoint/test";
export const USAGE =
  "Usage: bun run test -- [--web | --perf [files...] | --live [files...] | <files...>]\n";

/** Kills every running child's process group. */
const running = new Set<() => void>();

let initialized = false;
const initProcess = (): void => {
  if (initialized) return;
  initialized = true;
  // One temp root per run, removed when this process ends: every child gets it
  // as TMPDIR. Bun's --parallel workers end without running `exit` handlers, so
  // a temp dir a test file removes only on exit would otherwise stay behind
  // (one per file per run); here it goes with the root.
  const runTmp = mkdtempSync(join(tmpdir(), "purr-test-run-"));
  process.env.TMPDIR = runTmp;
  process.on("exit", () => rmSync(runTmp, { recursive: true, force: true }));

  // Every child leads a process group of its own, so a Ctrl+C or SIGTERM that
  // ends this process, or a deadline, ends the child's descendants too.
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    process.on(signal, () => {
      for (const stop of running) stop();
      process.exit(code);
    });
  }
};

/**
 * Runs `cmd` to its end and returns its status, or 124 when it passed
 * `deadlineMs` and was killed.
 */
const run = (
  cmd: string,
  args: string[],
  { deadlineMs, env }: { deadlineMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<number> =>
  new Promise((resolveStatus) => {
    const child = spawn(cmd, args, {
      stdio: "inherit",
      detached: true,
      env,
    });
    const stop = (): void => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    running.add(stop);
    let timedOut = false;
    const timer =
      deadlineMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            process.stderr.write(`test: ${cmd} passed its ${deadlineMs / 1000} s deadline\n`);
            stop();
          }, deadlineMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      // A normal end can still leave processes a test started.
      stop();
      running.delete(stop);
      resolveStatus(timedOut ? 124 : (code ?? 1));
    });
  });

export const main = async (rawArgs: string[] = process.argv.slice(2)): Promise<number> => {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;

  const flags = args.filter((a) => a.startsWith("-"));
  const unknownFlag = flags.find((f) => f !== "--web" && f !== "--perf" && f !== "--live");
  if (unknownFlag !== undefined) {
    process.stderr.write(USAGE);
    return 2;
  }

  const modeCount = ["--web", "--perf", "--live"].filter((m) => args.includes(m)).length;
  if (modeCount > 1) {
    process.stderr.write(USAGE);
    return 2;
  }

  if (args.includes("--web")) {
    if (args.length > 1) {
      process.stderr.write(USAGE);
      return 2;
    }
    initProcess();
    return await run(process.execPath, ["run", "test:web"], { deadlineMs: DEADLINE_MS });
  }

  if (args.includes("--perf")) {
    const perfFiles = args.filter((a) => a !== "--perf");
    const testDir = "test";
    const files =
      perfFiles.length > 0
        ? perfFiles
        : (existsSync(testDir) ? readdirSync(testDir) : [])
            .filter((name) => name.endsWith(".perf.ts"))
            .map((name) => `./${testDir}/${name}`);
    if (files.length === 0) {
      process.stderr.write("test: no perf test files\n");
      return 1;
    }
    initProcess();
    return await run(process.execPath, [
      "test",
      "--timeout=300000",
      "--preload",
      PRELOAD,
      ...files,
    ]);
  }

  if (args.includes("--live")) {
    const liveFiles = args.filter((a) => a !== "--live");
    const liveDir = "test/live";
    const files =
      liveFiles.length > 0
        ? liveFiles
        : (existsSync(liveDir) ? readdirSync(liveDir) : [])
            .filter((name) => name.endsWith(".live.test.ts"))
            .map((name) => `./${liveDir}/${name}`);
    if (files.length === 0) {
      process.stderr.write("test: no live test files\n");
      return 1;
    }
    initProcess();
    return await run(process.execPath, ["test", "--preload", LIVE_PRELOAD, ...files], {
      deadlineMs: DEADLINE_MS,
    });
  }

  const serverArgs = ["--timeout=60000", "--preload", PRELOAD];

  if (args.length > 0) {
    if (args.some((f) => f.includes(".live.test.ts"))) {
      process.stderr.write(
        "test: live tests cannot be run with bun run test (use bun run test:live)\n",
      );
      return 1;
    }
    initProcess();
    return await run(process.execPath, ["test", "--parallel", ...serverArgs, ...args], {
      deadlineMs: DEADLINE_MS,
    });
  }

  initProcess();
  // Top level only: helpers hold fixtures named *.test.ts that run only as
  // another test's child.
  const files = [
    ...readdirSync("test")
      .filter((name) => name.endsWith(".test.ts") && !name.endsWith(".live.test.ts"))
      .map((name) => `./test/${name}`),
    // The usage endpoint is its own deployable with its own type project, so
    // its tests live beside it rather than in the root project's test/.
    ...readdirSync(ENDPOINT_TEST_DIR)
      .filter((name) => name.endsWith(".test.ts"))
      .map((name) => `./${ENDPOINT_TEST_DIR}/${name}`),
  ];

  const serverStatus = await run(
    process.execPath,
    ["test", "--parallel", ...serverArgs, ...files],
    {
      deadlineMs: DEADLINE_MS,
    },
  );

  const serverOk = serverStatus;
  return serverOk !== 0
    ? serverOk
    : await run(process.execPath, ["run", "test:web"], { deadlineMs: DEADLINE_MS });
};

const isMain = Boolean(
  process.argv[1] &&
  (() => {
    try {
      return (
        realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
      );
    } catch {
      return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
    }
  })(),
);

if (isMain) {
  process.exitCode = await main(process.argv.slice(2));
}
