// Error responses for a git or gh binary that exists but cannot execute.
// Node only (`*.node.test.ts`): Bun reports a non-executable binary as not
// found, not EACCES.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";

const setupTestRepo = (
  t: TestContext,
  name: string,
): { root: string; repoDir: string; headOid: string; treeOid: string; stateDir: string } => {
  const root = tmpDir(t, name);
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    if (previousStateDir === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });
  resetConnectivity();

  const repoDir = join(root, "repo");
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "test"]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@test"]);
  writeFileSync(join(repoDir, "file.txt"), "hello\n");
  execFileSync("git", ["-C", repoDir, "add", "file.txt"]);
  execFileSync("git", ["-C", repoDir, "commit", "-qm", "commit one"]);
  const headOid = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"]).toString().trim();
  const treeOid = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD^{tree}"])
    .toString()
    .trim();

  writeStateFile(stateDir, "octo/sec", 1, { collapsed: [], notes: [], repoPath: repoDir });

  return { root, repoDir, headOid, treeOid, stateDir };
};

void test("git process failure with string error code (spawn EACCES) reads git exited EACCES", async (t) => {
  const { headOid } = setupTestRepo(t, "purr-git-eacces-test-");
  const binDir = tmpDir(t, "purr-git-eacces-bin-");
  const gitPath = join(binDir, "git");
  writeFileSync(gitPath, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  const previousPath = process.env.PATH;
  process.env.PATH = binDir;
  t.after(() => {
    process.env.PATH = previousPath;
    resetConnectivity();
  });
  resetConnectivity();

  const server = await startServer({ initial: null, port: 0, open: false });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}/api/repos/octo/sec/commits/${headOid}`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await res.json()) as { error?: string; detail?: string };

  assert.equal(body.error, "git exited EACCES");
});

void test("gh process failure with string error code (EACCES) reads gh exited EACCES", async (t) => {
  const root = tmpDir(t, "purr-gh-eacces-test-");
  const cacheDir = join(root, "cache");
  mkdirSync(cacheDir);
  const binDir = join(root, "bin");
  mkdirSync(binDir);
  const ghPath = join(binDir, "gh");
  writeFileSync(ghPath, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  const realGit = execFileSync("which", ["git"]).toString().trim();
  symlinkSync(realGit, join(binDir, "git"));
  const previousCacheDir = process.env.PURR_CACHE_DIR;
  const previousPath = process.env.PATH;
  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PATH = binDir;
  t.after(() => {
    process.env.PURR_CACHE_DIR = previousCacheDir;
    process.env.PATH = previousPath;
    resetConnectivity();
  });
  resetConnectivity();

  const server = await startServer({ initial: null, port: 0, open: false });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}/api/pr/octo/ghleak/1/session`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await res.json()) as { error?: string; detail?: string };

  assert.equal(body.error, "gh exited EACCES");
});
