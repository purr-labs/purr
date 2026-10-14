#!/usr/bin/env bun
// `bun run test`, the gate: the server suite on Bun, in parallel, then the
// fake-gh contract file again under the forced script fallback (serially,
// outside the pool), then the web suite. Every `test/*.test.ts` runs on Bun;
// nothing needs Node.
//
// Bun's --timeout and Vitest's testTimeout are per test; a worker stuck outside
// a test, or spinning without yielding to a timer, would hang a run, so each
// run, server and web, gets a deadline, and the group it leads is killed
// when it passes and when it ends, so stragglers a test left are reaped.

import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEADLINE_MS = 10 * 60_000;

// One temp root per run, removed when this process ends: every child gets it
// as TMPDIR. Bun's --parallel workers end without running `exit` handlers, so
// a temp dir a test file removes only on exit would otherwise stay behind
// (one per file per run); here it goes with the root.
const runTmp = mkdtempSync(join(tmpdir(), "purr-test-run-"));
process.env.TMPDIR = runTmp;
process.on("exit", () => rmSync(runTmp, { recursive: true, force: true }));

/** Kills every running child's process group. */
const running = new Set<() => void>();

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

/**
 * Runs `cmd` to its end and returns its status, or 124 when it passed
 * `deadlineMs` and was killed.
 */
const run = (
  cmd: string,
  args: string[],
  {
    deadlineMs,
    env,
    capture,
  }: { deadlineMs?: number; env?: NodeJS.ProcessEnv; capture?: Buffer[] } = {},
): Promise<number> =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio: capture ? ["inherit", "pipe", "pipe"] : "inherit",
      detached: true,
      env,
    });
    // Output is shown as it arrives and, when asked, kept for checking.
    for (const [stream, out] of [
      [child.stdout, process.stdout],
      [child.stderr, process.stderr],
    ] as const) {
      stream?.on("data", (chunk: Buffer) => {
        capture?.push(chunk);
        out.write(chunk);
      });
    }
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
      resolve(timedOut ? 124 : (code ?? 1));
    });
  });

// Top level only: helpers hold fixtures named *.test.ts that run only as
// another test's child.
const files = readdirSync("test")
  .filter((name) => name.endsWith(".test.ts"))
  .map((name) => `./test/${name}`);

const serverArgs = ["--timeout=60000", "--preload", "./test/helpers/noRealGh.ts"];
const FORCED_FILE = "test/fakeGhContract.test.ts";

const serverStatus = await run(process.execPath, ["test", "--parallel", ...serverArgs, ...files], {
  deadlineMs: DEADLINE_MS,
});

/**
 * The contract file under the forced script fallback, outside the parallel
 * pool: the script client was the one chosen, and nothing was skipped, lost
 * or left over. Returns a status.
 */
const forcedFallback = async (): Promise<number> => {
  const chunks: Buffer[] = [];
  // NO_COLOR keeps the summary lines free of escape codes.
  const status = await run(process.execPath, ["test", ...serverArgs, `./${FORCED_FILE}`], {
    deadlineMs: DEADLINE_MS,
    env: { ...process.env, NO_COLOR: "1", PURR_FAKE_GH_FORCE_FALLBACK: "1" },
    capture: chunks,
  });
  if (status !== 0) return status;
  // Bun prints its summary on stderr; both streams were kept.
  const output = Buffer.concat(chunks).toString("utf8");
  const tally = (name: string): number =>
    Number(new RegExp(`^\\s*(\\d+) ${name}$`, "m").exec(output)?.[1] ?? 0);
  const ran = Number(/^Ran (\d+) tests? across/m.exec(output)?.[1] ?? -1);
  const defined = readFileSync(FORCED_FILE, "utf8").match(/^void test\(/gm)?.length ?? 0;
  const problems: string[] = [];
  for (const name of ["skip", "todo", "fail"]) {
    if (tally(name) !== 0) problems.push(`the forced-fallback run has ${tally(name)} ${name}`);
  }
  if (tally("pass") !== ran) problems.push("the forced-fallback run did not pass every test");
  if (ran < defined) problems.push(`the forced-fallback run ran ${ran} of ${defined}+ tests`);
  for (const problem of problems) process.stderr.write(`test: ${problem}\n`);
  return problems.length === 0 ? 0 : 1;
};

const serverOk = serverStatus === 0 ? await forcedFallback() : serverStatus;
process.exitCode =
  serverOk !== 0
    ? serverOk
    : await run(process.execPath, ["run", "test:web"], { deadlineMs: DEADLINE_MS });
