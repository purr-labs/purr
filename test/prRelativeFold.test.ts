import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import * as git from "../src/git.ts";
import { computePrRelativeLeft, foldBases, defaultPrRelativeDeps } from "../src/prRelative.ts";
import { createDisposerScope } from "../src/cache.ts";

const G = "git -c user.email=t@t -c user.name=t";
const sh = (cwd: string, command: string, env: NodeJS.ProcessEnv = process.env): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8", env }).trim();
const put = (dir: string, file: string, text: string): string => {
  writeFileSync(join(dir, file), `${text}\n`);
  sh(dir, `${G} add ${file} && ${G} commit -qm ${file}`);
  return sh(dir, "git rev-parse HEAD");
};

/**
 * GitHub PR #13's shape (spec §9): the base merges the PR's first commit,
 * then the PR merges an earlier base commit, so head and base have two
 * merge bases.
 */
const crissCross = (t: import("node:test").TestContext) => {
  const dir = tmpDir(t, "purr-fold-");
  sh(dir, "git init -q -b main");
  const root = put(dir, "root.txt", "root");
  const up = put(dir, "up13a.txt", "up");
  sh(dir, `git checkout -qb pr ${root}`);
  const first = put(dir, "cc.txt", "cc");
  sh(dir, "git checkout -q main");
  sh(dir, `${G} merge -q --no-edit ${first}`);
  const base = sh(dir, "git rev-parse HEAD");
  sh(dir, "git checkout -q pr");
  sh(dir, `${G} merge -q --no-edit ${up}`);
  const merge = sh(dir, "git rev-parse HEAD");
  return { dir, root, up, first, base, merge };
};

void test("two merge bases fold into a virtual base and the merge from base is empty", async (t) => {
  const f = crissCross(t);
  assert.equal((await git.mergeBasesAll(f.merge, f.base, f.dir)).length, 2);
  const ownCommits = new Set([f.first, f.merge]);
  const merge = await computePrRelativeLeft(
    f.dir,
    f.base,
    f.first,
    f.merge,
    defaultPrRelativeDeps,
    ownCommits,
  );
  assert.equal(merge.baseline, "replayed");
  assert.equal(merge.virtualBase, undefined);
  assert.deepEqual(await git.filesInRange(merge.left, f.merge, f.dir), []);
  const range = await computePrRelativeLeft(
    f.dir,
    f.base,
    f.root,
    f.merge,
    defaultPrRelativeDeps,
    ownCommits,
  );
  assert.equal(range.baseline, "replayed");
  assert.equal(range.virtualBase, undefined);
  assert.deepEqual(
    (await git.filesInRange(range.left, f.merge, f.dir)).map((file) => file.path),
    ["cc.txt"],
  );
});

void test("a single remaining base after the filter is used directly", async (t) => {
  const f = crissCross(t);
  const ownCommits = new Set([f.first, f.merge]);
  const bin = tmpDir(t, "purr-fake-git-commit-tree-");
  const logFile = join(bin, "log.txt");
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nfor a in "$@"; do if [ "$a" = commit-tree ]; then echo "commit-tree" >> "${logFile}"; fi; done\nexec ${realGit} "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  t.after(() => {
    process.env.PATH = previous;
  });
  let mergeTrees = 0;
  const deps = {
    mergeTree: async (...args: Parameters<typeof defaultPrRelativeDeps.mergeTree>) => {
      mergeTrees += 1;
      return defaultPrRelativeDeps.mergeTree(...args);
    },
  };
  const result = await computePrRelativeLeft(f.dir, f.base, f.root, f.merge, deps, ownCommits);
  const commitTreeCalls = existsSync(logFile)
    ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).length
    : 0;
  assert.equal(commitTreeCalls, 0);
  assert.equal(mergeTrees, 1);
  assert.equal(result.baseline, "replayed");
  assert.equal(result.virtualBase, undefined);
  assert.equal(result.basePoint, f.up);
});

/**
 * Two merge bases that are NOT PR commits: both were merged into base and pr before the PR commit.
 */
const externalCrissCross = (t: import("node:test").TestContext) => {
  const dir = tmpDir(t, "purr-ext-fold-");
  sh(dir, "git init -q -b main");
  const root = put(dir, "root.txt", "root");
  sh(dir, `git checkout -qb b1 ${root}`);
  const b1 = put(dir, "b1.txt", "1");
  sh(dir, `git checkout -qb b2 ${root}`);
  const b2 = put(dir, "b2.txt", "2");

  sh(dir, `git checkout -qb base-branch ${b1} && ${G} merge -q --no-edit ${b2}`);
  const base = sh(dir, "git rev-parse HEAD");

  sh(dir, `git checkout -qb pr-branch ${b2} && ${G} merge -q --no-edit ${b1}`);
  const pr1 = put(dir, "pr.txt", "pr");
  return { dir, root, b1, b2, base, pr1 };
};

void test("two external merge bases fold into virtual base V and replay", async (t) => {
  const f = externalCrissCross(t);
  assert.equal((await git.mergeBasesAll(f.pr1, f.base, f.dir)).length, 2);
  const ownCommits = new Set([f.pr1]);
  const result = await computePrRelativeLeft(
    f.dir,
    f.base,
    f.root,
    f.pr1,
    defaultPrRelativeDeps,
    ownCommits,
  );
  assert.equal(result.baseline, "replayed");
  assert.equal(result.virtualBase, true);
  assert.ok(result.basePoint !== null);
  assert.deepEqual(
    (await git.filesInRange(result.left, f.pr1, f.dir)).map((file) => file.path),
    ["pr.txt"],
  );
});

void test("X containing every base is exact with no single base point", async (t) => {
  const f = crissCross(t);
  const result = await computePrRelativeLeft(f.dir, f.base, f.merge, f.merge);
  assert.equal(result.baseline, "exact");
  assert.equal(result.basePoint, null);
});

// If this fixture yields fewer than three bases on the local git, extend it until it
// does (each extra base-merges-PR-then-PR-merges-base round adds one); never skip.
void test("three bases fold pairwise", async (t) => {
  const f = crissCross(t);
  sh(f.dir, `git checkout -qb b3 ${f.root}`);
  const b3 = put(f.dir, "b3.txt", "3");
  sh(f.dir, `git checkout -q main && ${G} merge -q --no-edit ${b3}`);
  const base = sh(f.dir, "git rev-parse HEAD");
  sh(f.dir, `git checkout -q pr && ${G} merge -q --no-edit ${b3}`);
  const head = sh(f.dir, "git rev-parse HEAD");
  const bases = await git.mergeBasesAll(head, base, f.dir);
  assert.ok(bases.length >= 3, `fixture must produce three bases, got ${bases.length}`);
  const folded = await foldBases(bases, f.dir, defaultPrRelativeDeps);
  assert.equal(folded.kind, "commit");
});

void test("a conflicting fold stays approximate/history", async (t) => {
  const f = externalCrissCross(t);
  const deps = {
    mergeTree: async (
      ours: string,
      theirs: string,
      dir?: string,
      options?: { favorOurs?: boolean },
    ) =>
      options?.favorOurs === true
        ? git.mergeTreeWriteTree(ours, theirs, dir, options)
        : ({ kind: "conflict" } as const),
  };
  const ownCommits = new Set([f.pr1]);
  const result = await computePrRelativeLeft(f.dir, f.base, f.root, f.pr1, deps, ownCommits);
  assert.equal(result.baseline, "approximate");
  assert.equal(result.reason, "history");
});

void test("foldBases is deterministic without a user identity", async (t) => {
  const f = crissCross(t);
  const home = tmpDir(t, "purr-fold-home-");
  const previous = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = home;
  t.after(() => {
    process.env.HOME = previous.HOME;
    process.env.XDG_CONFIG_HOME = previous.XDG_CONFIG_HOME;
  });
  const bases = await git.mergeBasesAll(f.merge, f.base, f.dir);
  const a = await foldBases(bases, f.dir, defaultPrRelativeDeps);
  const now = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === now) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const b = await foldBases(bases, f.dir, defaultPrRelativeDeps);
  assert.equal(a.kind, "commit");
  assert.deepEqual(a, b);
});

void test("leftCommits never names the virtual base", async (t) => {
  const { ensurePrRelative } = await import("../src/prRelative.ts");
  const f = externalCrissCross(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const session = {
    dir: f.dir,
    base: f.base,
    pr: { commits: [{ oid: f.pr1 }] },
    owner: { scope, account: fakeAccount() },
    scope,
  };
  const resolution = await ensurePrRelative(session, f.root, f.pr1);
  assert.equal(resolution.virtualBase, true);
  for (const commit of resolution.leftCommits.values())
    assert.notEqual(commit, resolution.basePoint);
});

void test("a git without merge-tree --write-tree is reason git-version", async (t) => {
  const f = crissCross(t);
  const bin = tmpDir(t, "purr-fake-git-");
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nfor a in "$@"; do if [ "$a" = merge-tree ]; then echo "error: unknown option \\\`write-tree'" >&2; exit 129; fi; done\nexec ${real} "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  git.resetMergeTreeCapabilityForTests();
  t.after(() => {
    process.env.PATH = previous;
    git.resetMergeTreeCapabilityForTests();
  });
  const direct = await git.mergeTreeWriteTree(f.root, f.up, f.dir, { favorOurs: true });
  assert.deepEqual(direct, { kind: "no-write-tree" });
  const result = await computePrRelativeLeft(f.dir, f.base, f.root, f.up);
  assert.equal(result.baseline, "approximate");
  assert.equal(result.reason, "git-version");
});
