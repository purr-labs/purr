import { test, type TestContext } from "node:test";
import { sessionChangeOf } from "./helpers/sessionChange.ts";
import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { startServer, type StartServerOptions } from "../src/server.ts";
import type { PullRequest } from "../src/github.ts";
import { describeGitFailure, GitError, setGitLauncherForTests } from "../src/git.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { testLedger } from "./helpers/ledger.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";

/** A PR's API path, named by its locator on the fake GitHub's host. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

const createEnoentError = (binary = "git", args: string[] = []): Error => {
  const cmd = [binary, ...args].join(" ");
  const err = new Error(`spawn ${binary} ENOENT`);
  Object.assign(err, {
    code: "ENOENT",
    errno: -2,
    syscall: `spawn ${binary}`,
    path: binary,
    spawnfile: binary,
    file: binary,
    cmd,
    command: cmd,
    stdout: "",
    stderr: "",
  });
  return err;
};

const defaultTestServer = (
  t: TestContext,
  opts: Partial<StartServerOptions> = {},
  { servePr = false }: { servePr?: boolean } = {},
) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  // The PR is read before its clone is chosen: a test of the clone's failure needs the read.
  if (servePr) gh.respondAlways("PurrPullRequest", rawPrResponse({ number: 1 }));
  return startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    ...opts,
  });
};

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
  execFileSync("git", [
    "-C",
    repoDir,
    "remote",
    "add",
    "origin",
    "https://github.com/octo/sec.git",
  ]);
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

  const server = await defaultTestServer(t);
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

  const server = await defaultTestServer(t);
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}/api/repos/octo/sec/commits/${headOid}`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await res.json()) as { error?: string; detail?: string };

  assert.equal(body.detail, "GitHub refused purr's credentials for this repository");
  assert.doesNotMatch(body.detail ?? "", /\/|\\/);
  assert.equal(body.error, "git exited 128");
  assert.ok(!JSON.stringify(body).includes("/secret/repo"));
});

void test("git process failure (missing repository) maps to fixed description and suppresses paths", async (t) => {
  const { headOid } = setupTestRepo(t, "purr-git-repo-test-");
  installFakeGit(t);
  process.env.FAKE_GIT_STDERR =
    "fatal: not a git repository (or any of the parent directories): /secret/path/repo/.git";

  const server = await defaultTestServer(t);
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

  const server = await defaultTestServer(t);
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

void test("git clone process failure (missing binary ENOENT) reads git not found", async (t) => {
  const root = tmpDir(t, "purr-git-enoent-clone-test-");
  const cacheDir = join(root, "cache");
  mkdirSync(cacheDir);
  const previousCacheDir = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = cacheDir;
  t.after(() => {
    if (previousCacheDir === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = previousCacheDir;
    resetConnectivity();
  });
  resetConnectivity();

  t.after(
    setGitLauncherForTests(() => ({
      spawn: (_args) => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        });
        setImmediate(() => child.emit("error", createEnoentError("git", _args)));
        // oxlint-disable-next-line no-unsafe-type-assertion
        return child as unknown as ChildProcess;
      },
      execFile: (args) => Promise.reject(createEnoentError("git", args)),
    })),
  );

  const server = await defaultTestServer(t, {}, { servePr: true });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "ghleak", 1)}/session`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await res.json()) as { error?: string; detail?: string };

  assert.equal(body.error, "git not found");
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

  const server = await defaultTestServer(t);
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
  const gh = fakeGitHub(t);
  gh.respondAlways("viewerViewedState", "!error");
  gh.respondAlways("PurrPullRequest", "!error");
  gh.respondAlways("PurrPullRequestStatus", "!error");
  const { root, repoDir, headOid } = setupTestRepo(t, "purr-repos-repo-missing-");

  let openCalls = 0;
  const server = await startServer({
    initial: { owner: "octo", repo: "sec", number: 1 },
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    openFn: async (_ref, ledger) => {
      openCalls++;
      const state = { collapsed: [], notes: [], marks: [], acks: [] };
      return {
        snapshotId: "snapshot-test",
        repo: "octo/sec",
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        ...sessionChangeOf({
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
        } as unknown as import("../src/github.ts").PullRequest),
        head: headOid,
        base: headOid,
        state: ledger?.state ?? state,
        ledger: ledger ?? testLedger(state, { repo: "octo/sec", number: 1 }),
        dir: repoDir,
        owner: { scope: gh.github.scope, account: gh.account },
        scope: gh.github.scope,
        account: gh.account,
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

  assert.equal(body.code, "local-copy-gone");
  assert.match(body.error ?? "", /purr's local copy of this PR is gone/);
  const rawJson = JSON.stringify(body);
  assert.ok(!rawJson.includes("/"), "body must not contain /");
  assert.ok(!rawJson.includes(root), "body must not contain local root path");

  assert.equal(openCalls, 1);
  const sessionRes = await fetch(`${base}${prRoute("octo", "sec", 1)}/session`);
  assert.equal(sessionRes.status, 503);
  assert.equal(openCalls, 1, "no rebuild runs on a gone local copy");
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
  const server = await defaultTestServer(t, {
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

  const res = await fetch(`${base}${prRoute("octo", "secret-repo", 7)}/session`);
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

void test("git clone failure shapes error message without leaking paths, argv, or command-failed prefix", async (t) => {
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

  t.after(
    setGitLauncherForTests(() => ({
      spawn: (_args) => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        });
        setImmediate(() => {
          child.stderr.write("fatal: repository not found\n");
          child.emit("close", 1, null);
        });
        // oxlint-disable-next-line no-unsafe-type-assertion
        return child as unknown as ChildProcess;
      },
      execFile: (args) => Promise.reject(new GitError(args, 1, "fatal: repository not found\n")),
    })),
  );

  const server = await defaultTestServer(t, {}, { servePr: true });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "ghleak", 1)}/session`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await res.json()) as { error?: string; detail?: string };

  assert.equal(body.error, "git exited 1");
  assert.equal(body.detail, "command failed");

  const rawJson = JSON.stringify(body);
  assert.ok(!rawJson.includes(cacheDir), "body must not contain local cache path");
  assert.ok(!rawJson.includes("Command failed"), "body must not contain 'Command failed'");
  assert.ok(!rawJson.includes("clone"), "body must not contain argv");
  assert.ok(!rawJson.includes("--bare"), "body must not contain argv");
});

void test("describeGitFailure maps all known stderr shapes to fixed messages", () => {
  assert.equal(
    describeGitFailure("fatal: could not read Username for 'https://github.com'"),
    "GitHub refused purr's credentials for this repository",
  );
  assert.equal(
    describeGitFailure("fatal: Authentication failed for 'https://github.com'"),
    "GitHub refused purr's credentials for this repository",
  );
  assert.equal(
    describeGitFailure("fatal: terminal prompts disabled"),
    "GitHub refused purr's credentials for this repository",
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

  const server = await defaultTestServer(t);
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

void test("git clone process failure with string error code (EACCES) reads git exited EACCES", async (t) => {
  const root = tmpDir(t, "purr-git-eacces-clone-test-");
  const cacheDir = join(root, "cache");
  mkdirSync(cacheDir);
  const previousCacheDir = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = cacheDir;
  t.after(() => {
    if (previousCacheDir === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = previousCacheDir;
  });

  t.after(
    setGitLauncherForTests(() => ({
      spawn: (args) => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        });
        setImmediate(() => child.emit("error", eaccesError("git", args)));
        // oxlint-disable-next-line no-unsafe-type-assertion
        return child as unknown as ChildProcess;
      },
      execFile: (args) => Promise.reject(eaccesError("git", args)),
    })),
  );

  const server = await defaultTestServer(t, {}, { servePr: true });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "ghleak", 1)}/session`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await res.json()) as { error?: string; detail?: string };

  assert.equal(body.error, "git exited EACCES");
});

void test("404 on PR route returns not-found-or-inaccessible code, current login, and exact copy", async (t) => {
  setupTestRepo(t, "purr-err-404-");
  const gh = fakeGitHub(t, { login: "testuser" });
  gh.respondWhen("PurrPullRequest", {
    status: 404,
    body: { message: "Not Found" },
  });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "sec", 1)}/session`);
  assert.equal(res.status, 404);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const body = (await res.json()) as {
    code?: string;
    login?: string;
    message?: string;
    error?: string;
  };
  assert.equal(body.code, "not-found-or-inaccessible");
  assert.equal(body.login, "testuser");
  assert.equal(body.message, "doesn't exist, or @testuser can't see it");
  assert.equal(body.error, "doesn't exist, or @testuser can't see it");
});

void test("404 on PR route returns not-found-or-inaccessible code and copy without login when no login is known", async (t) => {
  setupTestRepo(t, "purr-err-404-no-login-");
  const gh = fakeGitHub(t);
  await gh.account.switchUser("token_anonymous", { id: "U_anonymous", login: "" });
  gh.respondWhen("PurrPullRequest", {
    status: 404,
    body: { message: "Not Found" },
  });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "sec", 1)}/session`);
  assert.equal(res.status, 404);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const body = (await res.json()) as {
    code?: string;
    login?: string;
    message?: string;
    error?: string;
  };
  assert.equal(body.code, "not-found-or-inaccessible");
  assert.equal(body.login, undefined);
  assert.equal(body.message, "doesn't exist, or you can't see it");
  assert.equal(body.error, "doesn't exist, or you can't see it");
});

void test("SSO required on PR route returns 403 with sso-required code, checked url, org, and exact copy", async (t) => {
  setupTestRepo(t, "purr-err-sso-");
  const gh = fakeGitHub(t);
  gh.respondWhen("PurrPullRequest", {
    status: 403,
    headers: { "x-github-sso": "required; url=https://github.com/orgs/my-org/sso?x=1" },
    body: { message: "Resource protected by organization SAML enforcement" },
  });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "sec", 1)}/session`);
  assert.equal(res.status, 403);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const body = (await res.json()) as {
    code?: string;
    url?: string;
    org?: string;
    message?: string;
  };
  assert.equal(body.code, "sso-required");
  assert.equal(body.url, "https://github.com/orgs/my-org/sso?x=1");
  assert.equal(body.org, "my-org");
  assert.equal(body.message, "Authorize purr for my-org's single sign-on.");
});

void test("OAuth app access restriction returns 403 with org-restricted code, org, and exact copy", async (t) => {
  setupTestRepo(t, "purr-err-org-");
  const gh = fakeGitHub(t);
  gh.respondWhen("PurrPullRequest", {
    status: 403,
    body: {
      message:
        "Resource not accessible by integration because OAuth App access restrictions are enabled for the 'acme' organization.",
    },
  });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "sec", 1)}/session`);
  assert.equal(res.status, 403);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const body = (await res.json()) as { code?: string; org?: string; message?: string };
  assert.equal(body.code, "org-restricted");
  assert.equal(body.org, "acme");
  assert.equal(
    body.message,
    "acme only allows apps its owners have approved. Ask an owner to approve purr, or use the GitHub CLI or a token instead.",
  );
});

void test("forbidden without SSO or org restriction returns 403 with forbidden code and GitHub message as detail", async (t) => {
  setupTestRepo(t, "purr-err-403-");
  const gh = fakeGitHub(t);
  gh.respondWhen("PurrPullRequest", {
    status: 403,
    body: { message: "Must have push access to repository" },
  });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "sec", 1)}/session`);
  assert.equal(res.status, 403);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const body = (await res.json()) as { code?: string; message?: string; detail?: string };
  assert.equal(body.code, "forbidden");
  assert.equal(body.message, "GitHub refused this request");
  assert.equal(body.detail, "Must have push access to repository");
});

void test("422 returns 422 with GitHub message", async (t) => {
  setupTestRepo(t, "purr-err-422-");
  const gh = fakeGitHub(t);
  gh.respondWhen("PurrPullRequest", {
    status: 422,
    body: { message: "Validation Failed", errors: [{ message: "title too long" }] },
  });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "sec", 1)}/session`);
  assert.equal(res.status, 422);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const body = (await res.json()) as { message?: string };
  assert.equal(body.message, "Validation Failed — title too long");
});

void test("5xx returns 5xx with generic trouble copy and suppresses raw details", async (t) => {
  setupTestRepo(t, "purr-err-5xx-");
  const gh = fakeGitHub(t);
  gh.respondWhen("PurrPullRequest", {
    status: 502,
    body: "Bad Gateway /internal/path/error",
  });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "sec", 1)}/session`);
  assert.equal(res.status, 502);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const body = (await res.json()) as { message?: string };
  assert.equal(body.message, "GitHub is having trouble — try again");
  assert.ok(!JSON.stringify(body).includes("/internal/path"));
});

void test("purr with no target in a repo whose only remote is on a foreign host prints Set GH_HOST and exits 1", async (t) => {
  const root = tmpDir(t, "purr-cli-foreign-host-");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://ghe.mycorp.internal/owner/repo.git",
  ]);

  const binPath = join(__dirname, "../bin/purr.ts");
  let error: { status?: number; stdout?: Buffer | string; stderr?: Buffer | string } | undefined;
  try {
    execFileSync(process.execPath, [binPath, "--no-open"], {
      cwd: root,
      env: {
        ...process.env,
        GH_HOST: "",
        GH_REPO: "",
      },
      stdio: "pipe",
      timeout: 5000,
    });
  } catch (err: unknown) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    error = err as typeof error;
  }
  assert.ok(error, "purr CLI should exit non-zero");
  assert.equal(error.status, 1);
  const stderr = String(error.stderr);
  assert.match(stderr, /Set GH_HOST=ghe\.mycorp\.internal to use purr with GitHub Enterprise/);
});

const installFakeGhBin = (root: string): string => {
  const dir = join(root, "fake-bin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
exit 1
`,
    { mode: 0o755 },
  );
  return dir;
};

void test("CLI foreign-host gate does not fire when GH_REPO names a github.com repo", (t) => {
  const root = tmpDir(t, "purr-cli-gh-repo-override-");
  const fakeBin = installFakeGhBin(root);
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://ghe.mycorp.internal/owner/repo.git",
  ]);

  const binPath = join(__dirname, "../bin/purr.ts");
  let error: { status?: number; stdout?: Buffer | string; stderr?: Buffer | string } | undefined;
  try {
    execFileSync(process.execPath, [binPath, "status"], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        GH_HOST: "",
        GH_REPO: "github.com/octo/sec",
      },
      stdio: "pipe",
      timeout: 5000,
    });
  } catch (err: unknown) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    error = err as typeof error;
  }
  const stderr = String(error?.stderr ?? "");
  assert.doesNotMatch(stderr, /Set GH_HOST=/);
});

void test("CLI foreign-host gate does not fire when there are two different foreign hosts", (t) => {
  const root = tmpDir(t, "purr-cli-two-foreign-hosts-");
  const fakeBin = installFakeGhBin(root);
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://ghe-a.mycorp.internal/owner/repo.git",
  ]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "upstream",
    "https://ghe-b.mycorp.internal/owner/repo.git",
  ]);

  const binPath = join(__dirname, "../bin/purr.ts");
  let error: { status?: number; stdout?: Buffer | string; stderr?: Buffer | string } | undefined;
  try {
    // Run 'status' which needsBaseRepo; without a matching remote it fails with repo error, NOT the foreign-host message
    execFileSync(process.execPath, [binPath, "status"], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        GH_HOST: "",
        GH_REPO: "",
      },
      stdio: "pipe",
      timeout: 5000,
    });
  } catch (err: unknown) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    error = err as typeof error;
  }
  const stderr = String(error?.stderr ?? "");
  assert.doesNotMatch(stderr, /Set GH_HOST=/);
});

void test("CLI foreign-host gate does not fire on list or gc commands", (t) => {
  const root = tmpDir(t, "purr-cli-gc-foreign-host-");
  const fakeBin = installFakeGhBin(root);
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://ghe.mycorp.internal/owner/repo.git",
  ]);

  const binPath = join(__dirname, "../bin/purr.ts");
  let error: { status?: number; stdout?: Buffer | string; stderr?: Buffer | string } | undefined;
  try {
    execFileSync(process.execPath, [binPath, "gc", "--dry-run"], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        GH_HOST: "",
        GH_REPO: "",
      },
      stdio: "pipe",
      timeout: 5000,
    });
  } catch (err: unknown) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    error = err as typeof error;
  }
  const stderr = String(error?.stderr ?? "");
  assert.doesNotMatch(stderr, /Set GH_HOST=/);
});

void test("source token: 403 on a review write produces forbidden code and pull requests write hint, token not invalidated", async (t) => {
  const { repoDir, headOid } = setupTestRepo(t, "purr-pat-403-");
  const gh = fakeGitHub(t);
  await gh.account.activate("token", "ghp_valid_pat_token");
  assert.equal(gh.account.state().kind, "signed-in");

  gh.respondAlways("reviews", {
    status: 200,
    body: {
      data: {
        repository: { pullRequest: { id: "PR_1", reviews: { nodes: [{ id: "PRR_123" }] } } },
      },
    },
  });
  gh.respondAlways("submitPullRequestReview", {
    status: 403,
    body: { message: "Resource not accessible by personal access token" },
  });
  gh.respondAlways("mutation", {
    status: 403,
    body: { message: "Resource not accessible by personal access token" },
  });

  const server = await startServer({
    initial: { owner: "octo", repo: "sec", number: 1 },
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
    openFn: async (_ref, ledger) => {
      return {
        snapshotId: "snapshot-test",
        repo: "octo/sec",
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        ...sessionChangeOf({
          id: "PR_1",
          number: 1,
          title: "test pr",
          url: "https://github.com/octo/sec/pull/1",
          author: { login: "someone_else" },
          headRefName: "feature",
          baseRefName: "main",
          headRefOid: headOid,
          commits: [{ oid: headOid, message: "commit one" }],
          statusCheckRollup: [],
          reviewRequests: [],
          latestReviews: [],
          state: "OPEN",
          isDraft: false,
          assignees: [],
          reviewDecision: null,
          mergedAt: null,
          mergedBy: null,
          mergeCommit: null,
          closedAt: null,
        } as unknown as PullRequest),
        head: headOid,
        base: "main",
        dir: repoDir,
        state: ledger.state,
        ledger,
        owner: { scope: gh.github.scope, account: gh.account },
        scope: gh.github.scope,
        account: gh.account,
        viewerLogin: "octocat",
        pendingReviewId: "review_123",
      };
    },
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "sec", 1)}/review/submit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": gh.account.revision(),
    },
    body: JSON.stringify({ event: "COMMENT", body: "looks good" }),
  });
  assert.equal(res.status, 403);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.code, "forbidden");
  assert.equal(body.hint, "pull requests write");

  // Token is NOT invalidated; account stays signed in
  assert.equal(gh.account.state().kind, "signed-in");
});

void test("source token: 403 on a GET read produces forbidden code and contents read hint", async (t) => {
  setupTestRepo(t, "purr-pat-403-read-");
  const gh = fakeGitHub(t);
  await gh.account.activate("token", "ghp_valid_pat_token");
  assert.equal(gh.account.state().kind, "signed-in");

  gh.respondAlways("PurrPullRequest", {
    status: 403,
    body: { message: "Resource not accessible by personal access token" },
  });

  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "sec", 1)}/session`);
  assert.equal(res.status, 403);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.code, "forbidden");
  assert.equal(body.hint, "contents read");
});

void test("source token: 403 on a merge produces forbidden code and contents write hint", async (t) => {
  const { repoDir, headOid } = setupTestRepo(t, "purr-pat-403-merge-");
  const gh = fakeGitHub(t);
  await gh.account.activate("token", "ghp_valid_pat_token");
  assert.equal(gh.account.state().kind, "signed-in");

  gh.respondAlways("MergeBox", {
    status: 403,
    body: { message: "Resource not accessible by personal access token" },
  });

  const server = await startServer({
    initial: { owner: "octo", repo: "sec", number: 1 },
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
    openFn: async (_ref, ledger) => {
      return {
        snapshotId: "snapshot-test",
        repo: "octo/sec",
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        ...sessionChangeOf({
          id: "PR_123",
          number: 1,
          title: "test pr",
          url: "https://github.com/octo/sec/pull/1",
          author: { login: "someone_else" },
          headRefName: "feature",
          baseRefName: "main",
          headRefOid: headOid,
          commits: [{ oid: headOid, message: "commit one" }],
          statusCheckRollup: [],
          reviewRequests: [],
          latestReviews: [],
          state: "OPEN",
          isDraft: false,
          assignees: [],
          reviewDecision: null,
          mergedAt: null,
          mergedBy: null,
          mergeCommit: null,
          closedAt: null,
        } as unknown as PullRequest),
        head: headOid,
        base: "main",
        dir: repoDir,
        state: ledger.state,
        ledger,
        owner: { scope: gh.github.scope, account: gh.account },
        scope: gh.github.scope,
        account: gh.account,
        viewerLogin: "octocat",
      };
    },
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "sec", 1)}/merge`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": gh.account.revision(),
    },
    body: JSON.stringify({
      action: "merge",
      method: "MERGE",
      pin: "any_pin",
      clientToken: "tok_1",
      expectedHeadOid: headOid,
      deleteBranch: false,
    }),
  });
  assert.equal(res.status, 403);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.code, "forbidden");
  assert.equal(body.hint, "contents write");
});

void test("source token: 404 on an excluded repository yields not-found message and repository access hint, session not marked deleted", async (t) => {
  setupTestRepo(t, "purr-pat-404-excl-");
  const gh = fakeGitHub(t, { login: "octocat" });
  await gh.account.activate("token", "ghp_valid_pat_token");
  assert.equal(gh.account.state().kind, "signed-in");

  gh.respondAlways("PurrPullRequest", {
    status: 404,
    body: {
      message: "Not Found",
      errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }],
    },
  });

  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "sec", 1)}/session`);
  assert.equal(res.status, 404);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.code, "not-found-or-inaccessible");
  assert.equal(body.login, "octocat");
  assert.equal(body.message, "doesn't exist, or @octocat can't see it");
  assert.equal(body.hint, "repository access");

  // Token is NOT invalidated; account stays signed in
  assert.equal(gh.account.state().kind, "signed-in");

  // A subsequent GET of the session still answers 404-with-code rather than a deleted marker
  const res2 = await fetch(`${base}${prRoute("octo", "sec", 1)}/session`);
  assert.equal(res2.status, 404);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body2 = (await res2.json()) as Record<string, unknown>;
  assert.equal(body2.code, "not-found-or-inaccessible");
});

void test("source token: GitHub masks both excluded repo and missing PR and purr gives the same answer", async (t) => {
  setupTestRepo(t, "purr-pat-404-missing-");
  const gh = fakeGitHub(t, { login: "octocat" });
  await gh.account.activate("token", "ghp_valid_pat_token");

  gh.respondWhen("PurrPullRequest", {
    status: 404,
    body: { message: "Not Found" },
  });

  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const res = await fetch(`${base}${prRoute("octo", "sec", 1)}/session`);
  assert.equal(res.status, 404);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.code, "not-found-or-inaccessible");
  assert.equal(body.hint, "repository access");

  // Token is NOT invalidated
  assert.equal(gh.account.state().kind, "signed-in");
});

void test("a startup with a failing git fetch prints no '-c credential' and no 'f() {' text", async (t) => {
  const tmp = tmpDir(t, "cli-git-fail-");
  const smokeDir = join(tmp, "smoke");
  mkdirSync(smokeDir);
  writeFileSync(
    join(smokeDir, "state.json"),
    JSON.stringify({
      headOid: "1234567890123456789012345678901234567890",
      title: "Test PR",
      files: [{ path: "f.txt", additions: 1, deletions: 0 }],
    }),
  );

  const preloadPath = join(tmp, "preload.ts");
  writeFileSync(
    preloadPath,
    `
import { createFakeFetch } from "${join(__dirname, "../.smoke/fakeGitHubFetch.ts")}";
const fake = createFakeFetch(${JSON.stringify(smokeDir)});
const origFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.includes("github.com")) return fake(input, init);
  return origFetch(input, init);
};
`,
  );

  const repoDir = join(tmp, "repo");
  mkdirSync(repoDir);
  execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "a@a"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "a"]);
  writeFileSync(join(repoDir, "f.txt"), "hello");
  execFileSync("git", ["-C", repoDir, "add", "."]);
  execFileSync("git", ["-C", repoDir, "commit", "-qm", "initial"]);
  execFileSync("git", [
    "-C",
    repoDir,
    "remote",
    "add",
    "origin",
    "https://github.com/octo/smoke.git",
  ]);

  const stateDir = join(tmp, "state");
  mkdirSync(stateDir);
  const smokeFp = createHash("sha256").update("smoke_token_octocat").digest("hex");
  writeFileSync(
    join(stateDir, "fingerprints.json"),
    JSON.stringify({
      [smokeFp]: { host: "github.com", userId: "U_octocat", login: "octocat" },
    }),
  );

  const binDir = join(tmp, "bin");
  mkdirSync(binDir);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(binDir, "git"),
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    echo "fatal: could not read Username for 'https://github.com': terminal prompts disabled" >&2
    exit 128
  fi
done
exec ${realGit} "$@"
`,
    { mode: 0o755 },
  );

  writeFileSync(
    join(binDir, "gh"),
    `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "token" ]; then
  echo "smoke_token_octocat"
  exit 0
fi
exit 1
`,
    { mode: 0o755 },
  );

  const binPath = join(__dirname, "../bin/purr.ts");
  let error: { status?: number; stdout?: Buffer | string; stderr?: Buffer | string } | undefined;
  try {
    execFileSync(
      process.execPath,
      ["--preload", preloadPath, binPath, "octo/smoke#42", "--no-open"],
      {
        cwd: repoDir,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          GH_REPO: "octo/smoke",
          GH_TOKEN: "smoke_token_octocat",
          PURR_STATE_DIR: stateDir,
          GIT_TERMINAL_PROMPT: "0",
        },
        stdio: "pipe",
        timeout: 10000,
      },
    );
  } catch (err: unknown) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    error = err as typeof error;
  }

  assert.ok(error, "purr CLI should exit non-zero on failing git fetch");
  assert.equal(error.status, 1);
  const stderr = String(error.stderr);
  assert.match(stderr, /GitHub refused purr's credentials for this repository/);
  assert.doesNotMatch(stderr, /-c credential/);
  assert.doesNotMatch(stderr, /f\(\) \{/);
});
