#!/usr/bin/env node
// `pnpm test`, the gate: the server suite on Bun, in parallel, with the few
// tests that only work on Node (`test/*.node.test.ts`) on Node beside it,
// then the web suite. `pnpm run test:node` runs the whole server suite on
// Node, the CLI's runtime.
//
// Bun's --timeout is per test; a worker stuck outside a test would hang the
// run, so each server run gets a deadline, and the group it leads is killed
// when it passes.

import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DEADLINE_MS = 10 * 60_000;

/** Bun from PATH, else where its installer puts it; undefined when neither has it. */
const bunBinary = (): string | undefined => {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir && existsSync(join(dir, "bun"))) return "bun";
  }
  const installed = join(process.env.BUN_INSTALL ?? join(homedir(), ".bun"), "bin", "bun");
  return existsSync(installed) ? installed : undefined;
};

const bun = bunBinary();
if (bun === undefined) {
  process.stderr.write(
    "test: bun not found on PATH or in ~/.bun/bin; install it from https://bun.sh\n",
  );
  process.exit(127);
}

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
 * `deadlineMs` and was killed. A `buffered` run's output is held and printed
 * in full once the run has closed, so two runs at once do not interleave.
 */
const run = (
  cmd: string,
  args: string[],
  { deadlineMs, buffered = false }: { deadlineMs?: number; buffered?: boolean } = {},
): Promise<number> =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio: buffered ? ["ignore", "pipe", "pipe"] : "inherit",
      detached: true,
    });
    const output: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => output.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => output.push(chunk));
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
      running.delete(stop);
      const status = timedOut ? 124 : (code ?? 1);
      if (output.length === 0) resolve(status);
      else process.stdout.write(Buffer.concat(output), () => resolve(status));
    });
  });

// Top level only: helpers hold fixtures named *.test.ts that run only as
// another test's child.
const files = readdirSync("test")
  .filter((name) => name.endsWith(".test.ts"))
  .map((name) => `test/${name}`);
const nodeOnly = files.filter((file) => file.endsWith(".node.test.ts"));

const [bunStatus, nodeStatus] = await Promise.all([
  run(
    bun,
    [
      "test",
      "--parallel",
      "--timeout=60000",
      "--preload",
      "./test/helpers/noRealGh.ts",
      ...files.filter((file) => !nodeOnly.includes(file)).map((file) => `./${file}`),
    ],
    { deadlineMs: DEADLINE_MS },
  ),
  // With no files, `node --test` would find and run every test on its own.
  nodeOnly.length === 0
    ? 0
    : run(process.execPath, ["--test", "--import", "./test/helpers/noRealGh.ts", ...nodeOnly], {
        deadlineMs: DEADLINE_MS,
        buffered: true,
      }),
]);
// exitCode, not exit(): a buffered run's output may still be draining.
process.exitCode =
  bunStatus !== 0
    ? bunStatus
    : nodeStatus !== 0
      ? nodeStatus
      : await run("pnpm", ["run", "test:web"]);
