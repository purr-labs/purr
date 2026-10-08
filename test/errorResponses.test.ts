import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, rmSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { describeGitFailure } from "../src/git.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { installFakeGh } from "./helpers/fakeGh.ts";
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
    process.env.PURR_STATE_DIR = previousStateDir;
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

const installFakeGit = (t: TestContext): void => {
  const dir = tmpDir(t, "purr-fake-git-");
  const realGit = execFileSync("which", ["git"]).toString().trim();
  const gitScript = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const realGit = ${JSON.stringify(realGit)};
const args = process.argv.slice(2);
const stderrOverride = process.env.FAKE_GIT_STDERR;
if (stderrOverride && !args.includes("rev-parse")) {
  process.stderr.write(stderrOverride + "\\n");
  process.exit(128);
}
try {
  execFileSync(realGit, args, { stdio: "inherit" });
} catch (e) {
  process.exit(e.status ?? 1);
}
`;
  const gitPath = join(dir, "git");
  writeFileSync(gitPath, gitScript, { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath ?? ""}`;
  t.after(() => {
    process.env.PATH = previousPath;
    delete process.env.FAKE_GIT_STDERR;
  });
};

void test("git process failure (missing object) maps to fixed description and suppresses paths", async (t) => {
  const { repoDir, headOid, treeOid } = setupTestRepo(t, "purr-git-obj-test-");

  // Delete tree object to trigger a GitError with stderr on git show
  const objPath = join(repoDir, ".git", "objects", treeOid.slice(0, 2), treeOid.slice(2));
  rmSync(objPath);

  const server = await startServer({ initial: null, port: 0, open: false });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  // Capture console.error
  const logged: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalConsoleError;
  });

  const res = await fetch(`${base}/api/repos/octo/sec/commits/${headOid}`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await res.json()) as { error?: string; detail?: string };

  assert.equal(body.detail, "a commit or file purr needs is missing from the local clone");
  assert.doesNotMatch(body.detail ?? "", /fatal:/);
  assert.doesNotMatch(body.detail ?? "", /\/home\//);
  assert.doesNotMatch(body.detail ?? "", /\/|\\/);
  assert.equal(body.error, "git exited 128");

  // Raw stderr was logged server-side via console.error
  assert.ok(logged.some((line) => line.includes("unable to read tree")));
});

void test("git process failure (authentication) maps to fixed description and suppresses paths", async (t) => {
  const { headOid } = setupTestRepo(t, "purr-git-auth-test-");
  installFakeGit(t);
  process.env.FAKE_GIT_STDERR =
    "fatal: could not read Username for 'https://github.com/secret/repo': terminal prompts disabled";

  const server = await startServer({ initial: null, port: 0, open: false });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}/api/repos/octo/sec/commits/${headOid}`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await res.json()) as { error?: string; detail?: string };

  assert.equal(body.detail, "GitHub authentication failed — run `gh auth login`");
  assert.doesNotMatch(body.detail ?? "", /\/|\\/);
  assert.equal(body.error, "git exited 128");
  assert.ok(!JSON.stringify(body).includes("/secret/repo"));
});

void test("git process failure (missing repository) maps to fixed description and suppresses paths", async (t) => {
  const { headOid } = setupTestRepo(t, "purr-git-repo-test-");
  installFakeGit(t);
  process.env.FAKE_GIT_STDERR =
    "fatal: not a git repository (or any of the parent directories): /secret/path/repo/.git";

  const server = await startServer({ initial: null, port: 0, open: false });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}/api/repos/octo/sec/commits/${headOid}`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await res.json()) as { error?: string; detail?: string };

  assert.equal(body.detail, "the repository clone is missing or damaged");
  assert.doesNotMatch(body.detail ?? "", /\/|\\/);
  assert.equal(body.error, "git exited 128");
  assert.ok(!JSON.stringify(body).includes("/secret/path"));
});

void test("git process failure fallback returns command failed without leaking paths", async (t) => {
  const { headOid } = setupTestRepo(t, "purr-git-fallback-test-");
  installFakeGit(t);
  process.env.FAKE_GIT_STDERR = "fatal: unknown internal git failure occurred in /secret/path/repo";

  const server = await startServer({ initial: null, port: 0, open: false });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}/api/repos/octo/sec/commits/${headOid}`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await res.json()) as { error?: string; detail?: string };

  assert.equal(body.detail, "command failed");
  assert.equal(body.error, "git exited 128");
  assert.ok(!JSON.stringify(body).includes("/secret/path"));
});

void test("missing gh binary (ENOENT) reads gh not found", async (t) => {
  const root = tmpDir(t, "purr-gh-enoent-test-");
  const cacheDir = join(root, "cache");
  mkdirSync(cacheDir);
  const emptyBinDir = join(root, "bin");
  mkdirSync(emptyBinDir);
  const realGit = execFileSync("which", ["git"]).toString().trim();
  symlinkSync(realGit, join(emptyBinDir, "git"));
  const previousCacheDir = process.env.PURR_CACHE_DIR;
  const previousPath = process.env.PATH;
  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PATH = emptyBinDir;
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

  assert.equal(body.error, "gh not found");
});

void test("gh failure shapes error message without leaking paths, argv, or command-failed prefix", async (t) => {
  const root = tmpDir(t, "purr-gh-err-test-");
  const cacheDir = join(root, "cache");
  mkdirSync(cacheDir);
  const previousCacheDir = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = cacheDir;
  t.after(() => {
    process.env.PURR_CACHE_DIR = previousCacheDir;
    resetConnectivity();
  });
  resetConnectivity();

  const gh = installFakeGh(t);
  gh.respond("!error:gh: repository not found");

  const server = await startServer({ initial: null, port: 0, open: false });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}/api/pr/octo/ghleak/1/session`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await res.json()) as { error?: string; detail?: string };

  assert.equal(body.error, "gh exited 1");
  assert.equal(body.detail, "gh: repository not found");

  const rawJson = JSON.stringify(body);
  assert.ok(!rawJson.includes(cacheDir), "body must not contain local cache path");
  assert.ok(!rawJson.includes("Command failed"), "body must not contain 'Command failed'");
  assert.ok(!rawJson.includes("repo clone"), "body must not contain argv");
  assert.ok(!rawJson.includes("--bare"), "body must not contain argv");
});

void test("describeGitFailure maps all known stderr shapes to fixed messages", () => {
  assert.equal(
    describeGitFailure("fatal: could not read Username for 'https://github.com'"),
    "GitHub authentication failed — run `gh auth login`",
  );
  assert.equal(
    describeGitFailure("fatal: Authentication failed for 'https://github.com'"),
    "GitHub authentication failed — run `gh auth login`",
  );
  assert.equal(
    describeGitFailure("fatal: terminal prompts disabled"),
    "GitHub authentication failed — run `gh auth login`",
  );
  assert.equal(
    describeGitFailure("fatal: not a git repository (or any of the parent directories): .git"),
    "the repository clone is missing or damaged",
  );
  assert.equal(
    describeGitFailure("fatal: bad object 1234567"),
    "a commit or file purr needs is missing from the local clone",
  );
  assert.equal(
    describeGitFailure("fatal: unable to read tree 1234567"),
    "a commit or file purr needs is missing from the local clone",
  );
  assert.equal(
    describeGitFailure("error: pathspec 'foo' did not match any file(s) known to git"),
    "a commit or file purr needs is missing from the local clone",
  );
  assert.equal(
    describeGitFailure("fatal: ambiguous argument 'foo': unknown revision or path"),
    "a commit or file purr needs is missing from the local clone",
  );
  assert.equal(describeGitFailure("fatal: some other error"), "command failed");
});
