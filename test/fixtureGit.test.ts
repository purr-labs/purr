// Verification tests for hermetic fixture builder environment, commitFile launch counts,
// and initRepo clone configuration.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { makeScratchRemote, scratchGit } from "./helpers/scratchRemote.ts";
import { commitFile, initRepo } from "./helpers/prServer.ts";
import { countGitAll } from "./helpers/gitSpy.ts";
import { commitTree } from "./helpers/reviewScenario.ts";

void test("ambient inputs never reach a cold build: attributes, hash, git dirs, and config count", (t) => {
  const plainDir = tmpDir(t, "purr-test-ambient-plain-");
  const plain = makeScratchRemote(plainDir, { baseCommits: 5, prCommits: 2 });

  const envKeys = [
    "XDG_CONFIG_HOME",
    "GIT_DEFAULT_HASH",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
  ] as const;

  const savedEnv: Record<string, string | undefined> = {};
  for (const k of envKeys) savedEnv[k] = process.env[k];

  t.after(() => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  // 1. Global attributes file with working-tree-encoding
  const fakeXdg = tmpDir(t, "purr-test-ambient-xdg-");
  const gitDir = join(fakeXdg, "git");
  execFileSync("mkdir", ["-p", gitDir]);
  const attrFile = join(gitDir, "attributes");
  writeFileSync(attrFile, "* text working-tree-encoding=UTF-16LE\n");

  process.env.XDG_CONFIG_HOME = fakeXdg;
  const buildAttr = makeScratchRemote(tmpDir(t, "purr-test-attr-"), {
    baseCommits: 5,
    prCommits: 2,
  });
  assert.equal(buildAttr.headOid, plain.headOid);
  assert.equal(buildAttr.rootOid, plain.rootOid);
  delete process.env.XDG_CONFIG_HOME;

  // 2. GIT_DEFAULT_HASH=sha256
  process.env.GIT_DEFAULT_HASH = "sha256";
  const buildSha = makeScratchRemote(tmpDir(t, "purr-test-sha256-"), {
    baseCommits: 5,
    prCommits: 2,
  });
  assert.equal(buildSha.headOid, plain.headOid);
  assert.equal(buildSha.headOid.length, 40);
  delete process.env.GIT_DEFAULT_HASH;

  // 3. Inherited GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE
  process.env.GIT_DIR = "/invalid/nonexistent/gitdir";
  process.env.GIT_WORK_TREE = "/invalid/nonexistent/worktree";
  process.env.GIT_INDEX_FILE = "/invalid/nonexistent/index";
  const buildDirs = makeScratchRemote(tmpDir(t, "purr-test-gitdirs-"), {
    baseCommits: 5,
    prCommits: 2,
  });
  assert.equal(buildDirs.headOid, plain.headOid);
  delete process.env.GIT_DIR;
  delete process.env.GIT_WORK_TREE;
  delete process.env.GIT_INDEX_FILE;

  // 4. Inherited GIT_CONFIG_COUNT enabling a hook
  const hookDir = tmpDir(t, "purr-test-ambient-hook-");
  const canary = join(hookDir, "ambient-canary.txt");
  writeFileSync(join(hookDir, "post-commit"), `#!/bin/sh\necho "ran" > "${canary}"\n`, {
    mode: 0o755,
  });
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "core.hooksPath";
  process.env.GIT_CONFIG_VALUE_0 = hookDir;

  const buildHook = makeScratchRemote(tmpDir(t, "purr-test-confighook-"), {
    baseCommits: 5,
    prCommits: 2,
  });
  assert.equal(buildHook.headOid, plain.headOid);
  assert(!existsSync(canary), "Ambient hook must not execute");
});

void test("hermeticity: global gitconfig with includeIf and templateDir never reaches cold builds", (t) => {
  const plainDir = tmpDir(t, "purr-test-hermetic-plain-");
  const plain = makeScratchRemote(plainDir, { baseCommits: 5, prCommits: 2 });

  const fakeHome = tmpDir(t, "purr-test-hermetic-home-");
  const canary = join(fakeHome, "hook-canary.txt");
  const hooksDir = join(fakeHome, "hooks");
  const templateDir = join(fakeHome, "templates");

  execFileSync("mkdir", ["-p", hooksDir, join(templateDir, "hooks")]);
  const hookScript = `#!/bin/sh\necho "hook ran" > "${canary}"\n`;
  writeFileSync(join(hooksDir, "post-commit"), hookScript, { mode: 0o755 });
  writeFileSync(join(hooksDir, "pre-commit"), hookScript, { mode: 0o755 });
  writeFileSync(join(templateDir, "hooks", "post-commit"), hookScript, { mode: 0o755 });
  writeFileSync(join(templateDir, "hooks", "pre-commit"), hookScript, { mode: 0o755 });

  const extraConfig = join(fakeHome, "extra.gitconfig");
  writeFileSync(extraConfig, `[core]\n    hooksPath = ${hooksDir}\n`);

  const globalConfig = join(fakeHome, ".gitconfig");
  writeFileSync(
    globalConfig,
    `[init]\n    templateDir = ${templateDir}\n[includeIf "gitdir:**/"]\n    path = ${extraConfig}\n`,
  );

  const prevEnv = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  };

  t.after(() => {
    if (prevEnv.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = prevEnv.HOME;
    if (prevEnv.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevEnv.XDG_CONFIG_HOME;
    if (prevEnv.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevEnv.GIT_CONFIG_GLOBAL;
  });

  process.env.HOME = fakeHome;
  process.env.XDG_CONFIG_HOME = fakeHome;
  process.env.GIT_CONFIG_GLOBAL = globalConfig;

  const cold = makeScratchRemote(tmpDir(t, "purr-test-hermetic-cold-"), {
    baseCommits: 5,
    prCommits: 2,
  });
  assert.equal(cold.headOid, plain.headOid);
  assert(!existsSync(canary), "Hook should not run in cold build");
});

void test("commitFile launch count and commitTree committer date", (t) => {
  const repo = initRepo(t, "purr-test-launches-");

  // Write: exactly 3 git launches (git add, git commit, one rev-parse HEAD HEAD:<path>)
  const spy = countGitAll(t);
  const writeRes = commitFile(repo, "launch-test.txt", "contents", "test write commit");
  assert.equal(spy.count(), 3, `Expected exactly 3 git calls, got ${spy.count()}`);
  assert.notEqual(writeRes.oid, "");
  assert.notEqual(writeRes.blob, "absent");

  // Deletion: returns blob: "absent"
  const delRes = commitFile(repo, "launch-test.txt", null, "delete commit");
  assert.notEqual(delRes.oid, "");
  assert.equal(delRes.blob, "absent");

  // commitTree honours caller-set GIT_COMMITTER_DATE
  const prevCommitter = process.env.GIT_COMMITTER_DATE;
  const prevAuthor = process.env.GIT_AUTHOR_DATE;
  t.after(() => {
    if (prevCommitter === undefined) delete process.env.GIT_COMMITTER_DATE;
    else process.env.GIT_COMMITTER_DATE = prevCommitter;
    if (prevAuthor === undefined) delete process.env.GIT_AUTHOR_DATE;
    else process.env.GIT_AUTHOR_DATE = prevAuthor;
  });

  const customDate = "2024-05-10T14:30:00Z";
  process.env.GIT_COMMITTER_DATE = customDate;
  process.env.GIT_AUTHOR_DATE = customDate;

  commitTree(repo, { "tree-file.txt": "tree content" }, "commitTree commit");
  const actualDate = execFileSync("git", ["-C", repo, "log", "-1", "--format=%cI"], {
    encoding: "utf8",
  }).trim();
  // Compared as instants: git 2.45+ prints UTC as `Z`, earlier versions as `+00:00`.
  assert.equal(Date.parse(actualDate), Date.parse(customDate));
});

void test("initRepo: sets identity at clone time and push lands in origin", (t) => {
  const clone = initRepo(t, "purr-test-initrepo-identity-");
  const copyOrigin = join(dirname(clone), "github.com", "octo", "smoke.git");

  // Clone config has user.name and user.email set locally
  const name = scratchGit(clone, "config", "--local", "user.name");
  const email = scratchGit(clone, "config", "--local", "user.email");
  assert.equal(name, "tester");
  assert.equal(email, "tester@example.com");

  // Push lands in origin
  commitFile(clone, "pushed.txt", "hello", "push commit");
  execFileSync("git", ["-C", clone, "push", "-q", "origin", "main:refs/heads/main"]);

  const originTip = execFileSync("git", ["-C", copyOrigin, "rev-parse", "refs/heads/main"], {
    encoding: "utf8",
  }).trim();
  const cloneTip = execFileSync("git", ["-C", clone, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  assert.equal(originTip, cloneTip);
});
