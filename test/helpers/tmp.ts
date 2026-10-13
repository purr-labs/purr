// Single place for the test suite's scratch-directory policy: every
// `mkdtemp`'d directory is removed via `t.after`, so it disappears whether
// the test passes, fails, or throws — never as code that runs only after a
// passing assertion, which a failure would skip. Before this helper existed,
// nothing removed these directories at all: `os.tmpdir()` accumulated
// hundreds of thousands of `purr-*` directories (tens of GB) across repeated
// test runs, with `purr-fake-gh-*` (one per `installFakeGh` call) the worst
// offender.
import type { TestContext } from "node:test";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A test that exercises an "unreapable directory" code path (e.g.
 * `storage.test.ts`'s `chmod 555` fixtures) may leave a permission-restricted
 * subdirectory behind, and its own `t.after` that restores permissions runs
 * in REGISTRATION order relative to this one — so if that test called
 * `tmpDir` (directly or via a shared setup helper) before it did its own
 * `chmodSync`, this cleanup would otherwise run first and hit EACCES.
 * Recursively restoring write+exec bits before retrying makes cleanup work
 * regardless of that ordering, without requiring every such test to remember
 * to restore permissions itself.
 */
const makeTreeRemovable = (path: string): void => {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return; // already gone
  }
  if (!stat.isDirectory()) return;
  try {
    chmodSync(path, 0o700);
  } catch {
    // Best effort; the rmSync retry will surface any real failure.
  }
  let entries: string[];
  try {
    entries = readdirSync(path);
  } catch {
    return;
  }
  for (const entry of entries) makeTreeRemovable(join(path, entry));
};

/**
 * A fixture that starts a real background process against files inside its
 * `tmpDir` (e.g. `deepen.test.ts`'s real `git fetch --deepen` child, stopped
 * via a job's `stopAll()`) typically creates the dir FIRST and only learns
 * about the job — and so can only register the job's own stop hook — later
 * in the same test. Since `t.after` hooks run in REGISTRATION order, that
 * stop hook fires AFTER this cleanup, not before: rmSync can race a child
 * still flushing a write. `maxRetries`/`retryDelay` are rmSync's own answer
 * to exactly that class of transient failure (EBUSY/ENOTEMPTY/EPERM from a
 * writer that hasn't let go yet) — retried with a linear backoff instead of
 * failing the hook outright.
 */
const REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const;

/**
 * Creates a fresh `mkdtemp` scratch directory under the OS tmpdir and
 * registers its removal in `t.after`. `prefix` should end in `-`, per
 * `mkdtemp`'s own convention (e.g. `"purr-core-"`).
 */
export const tmpDir = (t: TestContext, prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, REMOVE_OPTIONS);
    } catch {
      makeTreeRemovable(dir);
      rmSync(dir, REMOVE_OPTIONS);
    }
  });
  return dir;
};

/**
 * A scratch directory for a whole test file (no one test owns it): removed
 * when the test process exits.
 */
export const processTmpDir = (prefix: string, onExit?: (dir: string) => void): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  process.on("exit", () => {
    try {
      onExit?.(dir);
    } finally {
      try {
        rmSync(dir, REMOVE_OPTIONS);
      } catch {
        makeTreeRemovable(dir);
        rmSync(dir, REMOVE_OPTIONS);
      }
    }
  });
  return dir;
};
