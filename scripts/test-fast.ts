#!/usr/bin/env node
// `pnpm run test:fast`: the server suite on Bun, in parallel, then the web
// suite. For validating changes while working; `pnpm test` on Node is the
// gate.
//
// Two files are left out because their instrumentation does not work on
// Bun: they count git spawns by patching node:child_process, which Bun's
// built-ins do not reflect, so every assertion in them would pass for the
// wrong reason. A few other tests skip themselves under Bun with the reason
// (test/helpers/runtime.ts).
//
// Bun's --timeout is per test; a worker stuck outside a test would hang the
// run, so the whole server run gets a deadline and its process group is
// killed when it passes.

import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";

const DEADLINE_MS = 10 * 60_000;
const NODE_ONLY_FILES = ["test/spawnBudget.test.ts", "test/commitShapesConcurrency.test.ts"];

/** Kills the running child: its whole process group when it has one of its own. */
let stopCurrent = (): void => {};

// The deadline lives in this process, so a Ctrl+C or SIGTERM that ends it
// must end the child's group too, or a hung run would outlive both.
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.on(signal, () => {
    stopCurrent();
    process.exit(code);
  });
}

const run = (cmd: string, args: string[], deadlineMs?: number): Promise<number> =>
  new Promise((resolve) => {
    const detached = deadlineMs !== undefined;
    const child = spawn(cmd, args, { stdio: "inherit", detached });
    stopCurrent = () => {
      try {
        process.kill(detached ? -child.pid! : child.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    const timer =
      deadlineMs === undefined
        ? undefined
        : setTimeout(() => {
            process.stderr.write(`test:fast: ${cmd} passed its ${deadlineMs / 1000} s deadline\n`);
            stopCurrent();
            resolve(124);
          }, deadlineMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });

const server = await run(
  "bun",
  [
    "test",
    "--parallel",
    "--timeout=60000",
    "--preload",
    "./test/helpers/noRealGh.ts",
    // The gate's own selection (`test/*.test.ts`, top level only: helpers
    // hold fixtures named *.test.ts that run only as another test's child).
    ...readdirSync("test")
      .filter((name) => name.endsWith(".test.ts"))
      .map((name) => `test/${name}`)
      .filter((file) => !NODE_ONLY_FILES.includes(file))
      .map((file) => `./${file}`),
  ],
  DEADLINE_MS,
);
if (server !== 0) process.exit(server);
process.exit(await run("pnpm", ["run", "test:web"]));
