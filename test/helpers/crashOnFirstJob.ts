import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parentPort } from "node:worker_threads";

// Per process: the worker thread shares the test's pid, while test runs in
// other worktrees (or in parallel) get their own marker instead of deleting
// or creating each other's.
export const CRASH_MARKER = join(tmpdir(), `purr-crashing-worker-flag-${process.pid}`);

// The first job any worker of this process receives crashes it (and leaves the
// marker); later jobs fall through to the real worker's handler. This listener
// must be registered before the real worker's, so it is in a module of its
// own, imported first.
parentPort?.on("message", () => {
  if (existsSync(CRASH_MARKER)) return;
  writeFileSync(CRASH_MARKER, "1");
  process.exit(1);
});
