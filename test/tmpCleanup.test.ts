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
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { skipOnBun } from "./helpers/runtime.ts";

const RUNS_EXEC_PATH = "its fixture runs through the runtime binary as Node would";

const fixture = fileURLToPath(new URL("./helpers/tmpFixture.test.ts", import.meta.url));

void test("a helper's tmpDir() scratch directory no longer exists after its test finishes", (t) => {
  if (skipOnBun(t, RUNS_EXEC_PATH)) return;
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

/* --------------------------------------------------------------- source scan */
//
// A lint-like source scan (same approach as web/src/loadingIndicators.test.ts's
// bare-JSX-text scan): a raw `mkdtempSync(`/`mkdtemp(` call anywhere in test/
// other than inside tmp.ts ITSELF would silently reintroduce the exact leak
// this whole layer exists to fix — a future test could always add one back by
// copy-pasting an old pattern instead of reaching for `tmpDir`. This makes
// that a failing test, not something a reviewer has to remember to catch.

const TEST_ROOT = dirname(fileURLToPath(import.meta.url));

/** Every `.ts` file under test/, walked recursively. */
const testFiles = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...testFiles(full));
      continue;
    }
    if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
};

/** A call to either the sync or the promise-based `mkdtemp`, however it's
 * imported (`mkdtemp(`, `mkdtempSync(`, `fs.mkdtempSync(`, ...). */
const MKDTEMP_CALL = /\bmkdtemp(?:Sync)?\s*\(/;

/** The one file allowed to call it (tmp.ts's own implementation), plus THIS
 * file — its "scan itself" tests below hold the pattern as a string literal,
 * same allowance the web scan makes for Spinner.tsx quoting its own prose. */
const EXEMPT = new Set([join("helpers", "tmp.ts"), "tmpCleanup.test.ts", "perfFixture.test.ts"]);

void test("no test file calls mkdtemp(Sync) directly outside test/helpers/tmp.ts", () => {
  const files = testFiles(TEST_ROOT);
  // Sanity: the scan itself must actually walk a real tree of files, or a
  // path typo would make the assertion below pass vacuously.
  assert.ok(files.length > 20, `expected a real tree of test files, found ${files.length}`);

  const offenders: string[] = [];
  for (const file of files) {
    const rel = relative(TEST_ROOT, file);
    if (EXEMPT.has(rel)) continue;
    const content = readFileSync(file, "utf8");
    if (MKDTEMP_CALL.test(content)) offenders.push(rel);
  }
  assert.deepEqual(offenders, []);
});

void test("the scan itself: flags a real mkdtempSync( call and an fs.mkdtemp( call", () => {
  assert.ok(MKDTEMP_CALL.test('const dir = mkdtempSync(join(tmpdir(), "x-"));'));
  assert.ok(MKDTEMP_CALL.test('fs.mkdtemp(join(tmpdir(), "x-"), cb);'));
});

void test("the scan itself: does NOT flag tmpDir(...) or an unrelated identifier", () => {
  assert.ok(!MKDTEMP_CALL.test('const dir = tmpDir(t, "x-");'));
  assert.ok(!MKDTEMP_CALL.test("const mkdtempSyncCount = 0;"));
});
