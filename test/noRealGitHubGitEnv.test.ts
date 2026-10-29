// The test bootstrap (test/helpers/noRealGitHub.ts) keeps test git away
// from the environment a git hook exports. The pre-push hook runs test:perf; before this, GIT_DIR
// pointed a fixture's `git -C <scratch> commit` at the repository being
// pushed (it committed, reset and rebased there), and config variables could
// run the caller's hooks inside fixtures.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

/** Runs what a fixture does — build its own repo with `git -C` — through the bootstrap. */
const runFixture = (scratch: string, env: NodeJS.ProcessEnv): void => {
  const fixture = `
    import { execFileSync } from "node:child_process";
    execFileSync("git", ["init", "-q", "-b", "main", ${JSON.stringify(scratch)}]);
    execFileSync("git", ["-C", ${JSON.stringify(scratch)}, "-c", "user.name=f", "-c",
      "user.email=f@f", "commit", "-q", "--allow-empty", "-m", "fixture"]);
  `;
  execFileSync(
    process.execPath,
    ["--import", "./test/helpers/noRealGitHub.ts", "--input-type=module", "-e", fixture],
    { env: { ...process.env, ...env }, stdio: "pipe" },
  );
};

/** A hooks directory under `root` whose pre-commit hook leaves `marker` behind. */
const hooksLeavingMarker = (root: string, name: string, marker: string): string => {
  const hooks = join(root, name);
  mkdirSync(hooks);
  writeFileSync(join(hooks, "pre-commit"), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
  return hooks;
};

void test("a fixture's git never reaches the repository GIT_DIR points at", (t) => {
  const outer = tmpDir(t, "purr-outer-repo-");
  git(outer, "init", "-q", "-b", "main");
  git(
    outer,
    "-c",
    "user.name=o",
    "-c",
    "user.email=o@o",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "outer",
  );
  const outerHead = git(outer, "rev-parse", "HEAD");
  const scratch = join(tmpDir(t, "purr-scratch-"), "repo");

  runFixture(scratch, { GIT_DIR: join(outer, ".git"), GIT_WORK_TREE: outer });

  assert.equal(
    git(outer, "rev-parse", "HEAD"),
    outerHead,
    "the fixture committed into GIT_DIR's repo",
  );
  assert.equal(git(scratch, "log", "--format=%s", "-1"), "fixture");
});

void test("a hook's config variables never run the caller's hooks inside a fixture", (t) => {
  const root = tmpDir(t, "purr-leaked-config-");
  const viaParameters = join(root, "via-parameters");
  const viaCount = join(root, "via-count");
  const hooks = hooksLeavingMarker(root, "hooks", viaParameters);
  const countHooks = hooksLeavingMarker(root, "count-hooks", viaCount);

  // `git -c core.hooksPath=… push` hands a hook GIT_CONFIG_PARAMETERS.
  runFixture(join(root, "a"), { GIT_CONFIG_PARAMETERS: `'core.hookspath'='${hooks}'` });
  runFixture(join(root, "b"), {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: countHooks,
  });

  assert.equal(existsSync(viaParameters), false, "GIT_CONFIG_PARAMETERS reached the fixture");
  assert.equal(existsSync(viaCount), false, "GIT_CONFIG_COUNT entries reached the fixture");
});

void test("a receive hook's quarantine never stops a fixture's commits", (t) => {
  const scratch = join(tmpDir(t, "purr-quarantine-"), "repo");
  // Inherited, git refuses every ref update ("inside quarantine environment").
  runFixture(scratch, { GIT_QUARANTINE_PATH: tmpDir(t, "purr-quarantine-dir-") });
  assert.equal(git(scratch, "log", "--format=%s", "-1"), "fixture");
});
