// Source scans that keep every test's scratch directory going through
// `tmpDir()` (test/helpers/tmp.ts). That `tmpDir()` really removes it is
// checked from outside a test run, in tmpCleanup.node.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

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
