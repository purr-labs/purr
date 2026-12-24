import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { tmpDir } from "./helpers/tmp.ts";

const HOOK_SOURCE = join(import.meta.dirname, "..", ".githooks", "pre-push");
const ZERO_SHA = "0000000000000000000000000000000000000000";

const noBunPath = (): string =>
  (process.env.PATH ?? "")
    .split(":")
    .filter((dir) => {
      try {
        return !existsSync(join(dir, "bun"));
      } catch {
        return false;
      }
    })
    .join(":");

const initRepo = (dir: string): void => {
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "config", "user.name", "test"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", dir, "config", "commit.gpgsign", "false"]);
};

void test("pre-push hook fails closed on new branch touching web/ when no origin/main base exists", (t) => {
  const dir = tmpDir(t, "purr-pre-push-web-");
  initRepo(dir);

  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "web", "index.ts"), "export const x = 1;\n");
  execFileSync("git", ["-C", dir, "add", "web/index.ts"]);
  execFileSync("git", ["-C", dir, "commit", "-qm", "add web file"]);
  const headSha = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  const hookTarget = join(dir, "pre-push");
  copyFileSync(HOOK_SOURCE, hookTarget);

  const stdin = `refs/heads/new ${headSha} refs/heads/new ${ZERO_SHA}\n`;
  const result = spawnSync("sh", [hookTarget], {
    cwd: dir,
    input: stdin,
    encoding: "utf8",
    env: { ...process.env, PATH: noBunPath(), BUN_INSTALL: "/nonexistent" },
  });

  assert.equal(
    result.status,
    1,
    `expected hook to fail (status 1) when bun is missing; got status ${result.status}, stdout: ${result.stdout}, stderr: ${result.stderr}`,
  );
  assert.match(result.stderr, /bun not found/);
});

void test("pre-push hook exits 0 when PURR_SKIP_PERF=1 even when web/ is touched on a new branch", (t) => {
  const dir = tmpDir(t, "purr-pre-push-skip-");
  initRepo(dir);

  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "web", "index.ts"), "export const x = 1;\n");
  execFileSync("git", ["-C", dir, "add", "web/index.ts"]);
  execFileSync("git", ["-C", dir, "commit", "-qm", "add web file"]);
  const headSha = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  const hookTarget = join(dir, "pre-push");
  copyFileSync(HOOK_SOURCE, hookTarget);

  const stdin = `refs/heads/new ${headSha} refs/heads/new ${ZERO_SHA}\n`;
  const result = spawnSync("sh", [hookTarget], {
    cwd: dir,
    input: stdin,
    encoding: "utf8",
    env: { ...process.env, PATH: noBunPath(), BUN_INSTALL: "/nonexistent", PURR_SKIP_PERF: "1" },
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /performance gate skipped/);
});

void test("pre-push hook exits 0 with not needed when only docs/ is touched on a new branch", (t) => {
  const dir = tmpDir(t, "purr-pre-push-docs-");
  initRepo(dir);

  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs", "readme.md"), "# docs\n");
  execFileSync("git", ["-C", dir, "add", "docs/readme.md"]);
  execFileSync("git", ["-C", dir, "commit", "-qm", "add doc"]);
  const headSha = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  const hookTarget = join(dir, "pre-push");
  copyFileSync(HOOK_SOURCE, hookTarget);

  const stdin = `refs/heads/new ${headSha} refs/heads/new ${ZERO_SHA}\n`;
  const result = spawnSync("sh", [hookTarget], {
    cwd: dir,
    input: stdin,
    encoding: "utf8",
    env: { ...process.env, PATH: noBunPath(), BUN_INSTALL: "/nonexistent" },
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /no web, server or perf changes; performance gate not needed/);
});

/** A repo whose one commit touches web/, with the hook copied in; returns the hook's run for `remoteSha`. */
const runWithRemote = (t: TestContext, prefix: string, remoteSha: (dir: string) => string) => {
  const dir = tmpDir(t, prefix);
  initRepo(dir);
  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "web", "index.ts"), "export const x = 1;\n");
  execFileSync("git", ["-C", dir, "add", "web/index.ts"]);
  execFileSync("git", ["-C", dir, "commit", "-qm", "add web file"]);
  const headSha = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const hookTarget = join(dir, "pre-push");
  copyFileSync(HOOK_SOURCE, hookTarget);
  return spawnSync("sh", [hookTarget], {
    cwd: dir,
    input: `refs/heads/main ${headSha} refs/heads/main ${remoteSha(dir)}\n`,
    encoding: "utf8",
    env: { ...process.env, PATH: noBunPath(), BUN_INSTALL: "/nonexistent" },
  });
};

void test("pre-push hook fails closed when the remote's commit is not present locally", (t) => {
  const result = runWithRemote(t, "purr-pre-push-unknown-", () => "1".repeat(40));
  assert.equal(
    result.status,
    1,
    `expected the gate to run (and fail for want of bun); got status ${result.status}, stdout: ${result.stdout}, stderr: ${result.stderr}`,
  );
  assert.match(result.stderr, /bun not found/);
});

void test("pre-push hook fails closed when git cannot diff the pushed range", (t) => {
  // An object that exists but is not a commit: `git diff` errors on the range.
  const result = runWithRemote(t, "purr-pre-push-diff-error-", (dir) =>
    execFileSync("git", ["-C", dir, "hash-object", "-w", "--stdin"], {
      input: "not a commit\n",
      encoding: "utf8",
    }).trim(),
  );
  assert.equal(
    result.status,
    1,
    `expected the gate to run (and fail for want of bun); got status ${result.status}, stdout: ${result.stdout}, stderr: ${result.stderr}`,
  );
  assert.match(result.stderr, /bun not found/);
});

/** Commits `path` on the current branch of `dir`; returns the commit. */
const commitPath = (dir: string, path: string): string => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), `${path}\n`);
  execFileSync("git", ["-C", dir, "add", path]);
  execFileSync("git", ["-C", dir, "commit", "-qm", `add ${path}`]);
  return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
};

/**
 * The hook's run for the first push of a branch stacked on another: `lower` is the layer below's
 * file, `upper` the pushed branch's own. The remote has the lower layer, one commit ahead of where
 * the stack left it, unless `lowerOn` says it never had it, or has deleted it since.
 */
const runStacked = (
  t: TestContext,
  {
    lower,
    upper,
    lowerOn = "remote",
  }: { lower: string; upper: string; lowerOn?: "remote" | "nowhere" | "deleted" },
) => {
  const dir = tmpDir(t, "purr-pre-push-stack-");
  const remote = tmpDir(t, "purr-pre-push-remote-");
  initRepo(dir);
  const git = (...args: string[]): void => {
    execFileSync("git", ["-C", dir, ...args]);
  };
  execFileSync("git", ["init", "-q", "--bare", remote]);
  git("remote", "add", "origin", remote);
  commitPath(dir, "README.md");
  git("push", "-q", "origin", "HEAD:refs/heads/main");
  const lowerSha = commitPath(dir, lower);
  if (lowerOn !== "nowhere") {
    commitPath(dir, "web/later.ts");
    git("push", "-q", "origin", "HEAD:refs/heads/lower");
    git("reset", "-q", "--hard", lowerSha);
  }
  // Deleted by someone else: the tracking ref stays here.
  if (lowerOn === "deleted") {
    execFileSync("git", ["-C", remote, "update-ref", "-d", "refs/heads/lower"]);
  }
  const head = commitPath(dir, upper);
  const hookTarget = join(dir, "pre-push");
  copyFileSync(HOOK_SOURCE, hookTarget);
  return spawnSync("sh", [hookTarget, "origin", remote], {
    cwd: dir,
    input: `refs/heads/upper ${head} refs/heads/upper ${ZERO_SHA}\n`,
    encoding: "utf8",
    env: { ...process.env, PATH: noBunPath(), BUN_INSTALL: "/nonexistent" },
  });
};

void test("a new branch stacked on a pushed one answers for its own files only", (t) => {
  const own = runStacked(t, { lower: "web/a.ts", upper: "docs/b.md" });
  assert.equal(own.status, 0, own.stderr);
  assert.match(own.stdout, /performance gate not needed/);

  // git prints the last two names quoted.
  for (const upper of ["web/b.ts", "web/café.ts", "web/a\nb.ts"]) {
    const touching = runStacked(t, { lower: "docs/a.md", upper });
    assert.equal(touching.status, 1, `${upper}: ${touching.stdout}`);
    assert.match(touching.stderr, /bun not found/);
  }
});

void test("a new branch answers for a lower layer the remote doesn't have", (t) => {
  for (const lowerOn of ["nowhere", "deleted"] as const) {
    const result = runStacked(t, { lower: "web/a.ts", upper: "docs/b.md", lowerOn });
    assert.equal(result.status, 1, `${lowerOn}: ${result.stdout}`);
    assert.match(result.stderr, /bun not found/);
  }
});
