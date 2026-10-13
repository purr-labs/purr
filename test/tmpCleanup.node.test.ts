// Proves that `tmpDir()` (test/helpers/tmp.ts) actually removes the directory
// it hands out — not just that it compiles. A helper that restores some OTHER
// piece of state (as `installFakeGh` already did for `PATH`) but forgets the
// `rmSync` would pass every ordinary test silently; that exact shape, times
// roughly 120k `purr-fake-gh-*` directories, is what filled `/tmp` with 271k
// directories and 39 GB and drove the disk to 100% during a long session.
//
// The only way to observe "the directory is gone once its owning test
// finished" is from OUTSIDE that test: by the time any assertion in the SAME
// test runs, `t.after` has not fired yet, so nothing in-process can check the
// post-cleanup state. Spawning the fixture as a separate `node --test` child
// process sidesteps that: once the child exits, every one of its `t.after`
// hooks — including the fixture's `tmpDir` cleanup — has already run.
// Node only (`*.node.test.ts`): the fixture runs under `node --test` through
// process.execPath.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

const fixture = fileURLToPath(new URL("./helpers/tmpFixture.test.ts", import.meta.url));

void test("a helper's tmpDir() scratch directory no longer exists after its test finishes", (t) => {
  const scratch = tmpDir(t, "purr-tmp-cleanup-check-");
  const outFile = join(scratch, "path.txt");

  // `NODE_TEST_CONTEXT` is how this very test's own `node --test` parent
  // marks its children for structured (non-TAP) IPC reporting. Left in the
  // env, the grandchild's own test runner tries to talk over that same
  // channel, finds nothing on the other end, and silently no-ops instead of
  // ever running the fixture's test — which would make this assertion pass
  // for the wrong reason (no file to read, so we would think the cleanup
  // never ran instead of confirming it did). Stripping it makes the
  // grandchild a genuinely independent run, with its own TAP-on-stdout.
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    PURR_TMP_FIXTURE_OUT: outFile,
  };
  delete childEnv.NODE_TEST_CONTEXT;

  try {
    execFileSync(process.execPath, ["--test", fixture], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error ? String(error.stderr) : "";
    throw new Error(`fixture run failed: ${stderr}`, { cause: error });
  }

  const createdDir = readFileSync(outFile, "utf8");
  assert.equal(existsSync(createdDir), false, `expected ${createdDir} to have been removed`);
});
