import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { writeFileSync, readFileSync, rmSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { describeGitFailure, setGitLauncherForTests } from "../src/git.ts";
import { createGitHubContext } from "../src/github.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { installFakeGh } from "./helpers/fakeGh.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { testLedger } from "./helpers/ledger.ts";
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

const installFakeGit = (t: TestContext): void => {
  const dir = tmpDir(t, "purr-fake-git-");
  const realGit = execFileSync("which", ["git"]).toString().trim();
  const gitScript = `#!${process.execPath}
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
  process.env.FAKE_GIT_STDERR =
    "fatal: unknown internal git failure occurred in /secret/path/repo\nfatal: second failure line";

  const logged: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalConsoleError;
  });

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
  assert.ok(
    logged.some(
      (entry) =>
        entry.includes("unknown internal git failure") &&
        entry.includes("\n") &&
        entry.includes("second failure line"),
    ),
  );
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

void test("missing git binary (spawn ENOENT) reads git not found", async (t) => {
  const { headOid } = setupTestRepo(t, "purr-git-enoent-test-");
  const emptyBinDir = tmpDir(t, "purr-empty-bin-");
  const previousPath = process.env.PATH;
  process.env.PATH = emptyBinDir;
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

  assert.equal(body.error, "git not found");
});

void test("non-PR-scoped repos route with a session whose repo is missing returns repo-missing response without leaking paths", async (t) => {
  const gh = installFakeGh(t);
  gh.respondAlways("viewerViewedState", "!error");
  gh.respondAlways("pr view", "!error");
  const { root, repoDir, headOid } = setupTestRepo(t, "purr-repos-repo-missing-");

  let openCalls = 0;
  const server = await startServer({
    initial: { owner: "octo", repo: "sec", number: 1 },
    port: 0,
    open: false,
    openFn: async (_ref, ledger) => {
      openCalls++;
      const state = { collapsed: [], notes: [], marks: [], acks: [] };
      return {
        repo: "octo/sec",
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        pr: {
          number: 1,
          title: "test pr",
          state: "OPEN",
          headRefOid: headOid,
          baseRefName: "main",
          headRefName: "feature",
          statusCheckRollup: [],
          commits: [
            {
              oid: headOid,
              messageHeadline: "test",
              authoredDate: "",
              committedDate: "",
              authors: [],
            },
          ],
          reviewRequests: [],
          latestReviews: [],
          files: [],
        } as unknown as import("../src/github.ts").PullRequest,
        head: headOid,
        base: headOid,
        state: ledger?.state ?? state,
        ledger: ledger ?? testLedger(state, { repo: "octo/sec", number: 1 }),
        dir: repoDir,
      };
    },
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  // Evict the scratch clone so the live session's repo directory is gone
  rmSync(repoDir, { recursive: true, force: true });

  const res = await fetch(`${base}/api/repos/octo/sec/commits/${headOid}`);
  assert.equal(res.status, 503);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await res.json()) as { error?: string; code?: string };

  assert.equal(body.code, "repo_missing");
  assert.match(body.error ?? "", /clone is gone/);
  const rawJson = JSON.stringify(body);
  assert.ok(!rawJson.includes("/"), "body must not contain /");
  assert.ok(!rawJson.includes(root), "body must not contain local root path");

  assert.equal(openCalls, 1);
  const sessionRes = await fetch(`${base}/api/pr/octo/sec/1/session`);
  assert.equal(sessionRes.status, 503);
  assert.equal(openCalls, 2);
});

void test("route throwing real readFileSync ENOENT does not format as command not found", async (t) => {
  const root = tmpDir(t, "purr-fs-enoent-test-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const stateFile = join(stateDir, "octo__secret-repo__7.json");
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    if (previousStateDir === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });
  resetConnectivity();

  const logged: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalConsoleError;
  });

  let rawError: unknown;
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    openFn: () => {
      try {
        rmSync(stateFile, { force: true });
        readFileSync(stateFile, "utf8");
        throw new Error("unreachable");
      } catch (error) {
        rawError = error;
        throw error;
      }
    },
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}/api/pr/octo/secret-repo/7/session`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await res.json()) as { error?: string; detail?: string };
  const rawBody = JSON.stringify(body);

  assert.ok(!rawBody.includes("/"), "body must not contain /");
  assert.ok(!rawBody.includes("octo__secret-repo__7.json"), "body must not contain file name");
  assert.ok(!rawBody.includes("ENOENT"), "body must not contain ENOENT");
  assert.ok(!rawBody.includes("not found"), "body must not contain 'not found'");
  assert.doesNotMatch(body.error ?? "", /not found/);
  assert.equal(body.error, "internal error");
  assert.equal(body.detail, undefined);

  assert.ok(rawError instanceof Error);
  const rawMessage = rawError.message;
  assert.ok(rawMessage.length > 0);
  assert.ok(
    logged.some((line) => line.includes(rawMessage)),
    "server log must contain the raw error message",
  );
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

// A git or gh binary that exists but cannot execute makes the launch fail with
// EACCES. The failure is injected, not set up with a real non-executable file:
// Bun reports a non-executable binary found on PATH as ENOENT (it gives EACCES
// only for an absolute path), so on Bun the real setup cannot produce it. Both
// launchers reject the way Node's `execFile` and `spawn` do for EACCES.

/** What Node reports when `command` exists but may not be executed. */
const eaccesError = (command: string, args: string[]): Error =>
  Object.assign(new Error(`spawn ${command} EACCES`), {
    errno: -13,
    code: "EACCES",
    syscall: `spawn ${command}`,
    path: command,
    spawnargs: args,
    cmd: [command, ...args].join(" "),
    stdout: "",
    stderr: "",
  });

void test("git process failure with string error code (spawn EACCES) reads git exited EACCES", async (t) => {
  const { headOid } = setupTestRepo(t, "purr-git-eacces-test-");
  t.after(
    setGitLauncherForTests(() => ({
      spawn: (args) => {
        // `gitRaw` hears of a failed launch on the child's `error` event.
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        });
        setImmediate(() => child.emit("error", eaccesError("git", args)));
        // oxlint-disable-next-line no-unsafe-type-assertion -- a child that never started: only the events `gitRaw` listens to
        return child as unknown as ChildProcess;
      },
      execFile: (args) => Promise.reject(eaccesError("git", args)),
    })),
  );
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
  const previousCacheDir = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = cacheDir;
  t.after(() => {
    if (previousCacheDir === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = previousCacheDir;
  });
  const context = createGitHubContext({
    transport: (args) => Promise.reject(eaccesError("gh", args)),
  });

  const server = await startServer({ initial: null, port: 0, open: false, context });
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
