import { test, type TestContext } from "node:test";
import { builtLocator } from "./helpers/builtKeys.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { tmpDir } from "./helpers/tmp.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  connecting,
  heldAccount,
  hostWithPr1,
  launched,
  ownDirectories,
} from "./helpers/launchedWeb.ts";
import { eventually } from "./helpers/multiAccountServer.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { PAGE_SECRET_PARAM } from "@purr/api-types";
import { githubServer, type SourceContext } from "../src/hostSource.ts";
import { sessionsOf, slotsOf, startServer } from "../src/server.ts";
import { terminalLocatorRefusal } from "../src/review.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

const BIN_PATH = fileURLToPath(new URL("../bin/purr.ts", import.meta.url));

const installNoTokenGh = (dir: string): string => {
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, "gh"),
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "gh version 2.50.0 (2026-01-01)"
  exit 0
fi
# Any auth token or command returns non-zero (not signed in)
exit 1
`,
    { mode: 0o755 },
  );
  return binDir;
};

const installTokenGh = (dir: string, token = "gho_test_token_123"): string => {
  const binDir = join(dir, "bin-token");
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, "gh");
  writeFileSync(
    scriptPath,
    `#!/bin/sh
echo "CALLED with: $@" >> "${dir}/gh.log"
case "$1" in
  --version)
    echo "gh version 2.50.0 (2026-01-01)"
    exit 0
    ;;
  auth)
    echo "${token}"
    exit 0
    ;;
esac
exit 1
`,
    { mode: 0o755 },
  );
  return binDir;
};

void test("purr list when signed out exits 1 with exact copy", (t) => {
  const root = tmpDir(t, "purr-cli-list-");
  const fakeBin = installNoTokenGh(root);
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/octo/smoke.git"]);

  let error: { status?: number; stdout?: Buffer | string; stderr?: Buffer | string } | undefined;
  try {
    execFileSync(process.execPath, [BIN_PATH, "list"], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        PURR_STATE_DIR: tmpDir(t, "purr-state-"),
        PURR_CACHE_DIR: tmpDir(t, "purr-cache-"),
        GH_HOST: "github.com",
      },
      stdio: "pipe",
      timeout: 10_000,
    });
  } catch (err: unknown) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    error = err as typeof error;
  }
  assert.ok(error, "purr list should exit non-zero when signed out");
  assert.equal(error.status, 1);
  const stderr = String(error.stderr ?? "").trim();
  assert.equal(stderr, "Not signed in to GitHub. Open purr to sign in, or run `gh auth login`.");
});

void test("purr status when signed out exits 1 with exact copy", (t) => {
  const root = tmpDir(t, "purr-cli-status-");
  const fakeBin = installNoTokenGh(root);
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/octo/smoke.git"]);

  let error: { status?: number; stdout?: Buffer | string; stderr?: Buffer | string } | undefined;
  try {
    execFileSync(process.execPath, [BIN_PATH, "status"], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        PURR_STATE_DIR: tmpDir(t, "purr-state-"),
        PURR_CACHE_DIR: tmpDir(t, "purr-cache-"),
        GH_HOST: "github.com",
      },
      stdio: "pipe",
      timeout: 10_000,
    });
  } catch (err: unknown) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    error = err as typeof error;
  }
  assert.ok(error, "purr status should exit non-zero when signed out");
  assert.equal(error.status, 1);
  const stderr = String(error.stderr ?? "").trim();
  assert.equal(stderr, "Not signed in to GitHub. Open purr to sign in, or run `gh auth login`.");
});

void test("purr sync when signed out exits 1 with exact copy", (t) => {
  const root = tmpDir(t, "purr-cli-sync-");
  const fakeBin = installNoTokenGh(root);
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/octo/smoke.git"]);

  let error: { status?: number; stdout?: Buffer | string; stderr?: Buffer | string } | undefined;
  try {
    execFileSync(process.execPath, [BIN_PATH, "sync"], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        PURR_STATE_DIR: tmpDir(t, "purr-state-"),
        PURR_CACHE_DIR: tmpDir(t, "purr-cache-"),
        GH_HOST: "github.com",
      },
      stdio: "pipe",
      timeout: 10_000,
    });
  } catch (err: unknown) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    error = err as typeof error;
  }
  assert.ok(error, "purr sync should exit non-zero when signed out");
  assert.equal(error.status, 1);
  const stderr = String(error.stderr ?? "").trim();
  assert.equal(stderr, "Not signed in to GitHub. Open purr to sign in, or run `gh auth login`.");
});

void test("signed-out start with target 123 -> after activate, boot/initialPr yields the PR", async (t) => {
  const origGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "octo/smoke";
  t.after(() => {
    if (origGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = origGhRepo;
  });

  const gh = fakeGitHub(t);
  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  gh.respondAlways(
    "pullRequest",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_123",
            number: 123,
            title: "PR 123",
            url: "https://github.com/octo/smoke/pull/123",
            author: { login: "octocat" },
            baseRefName: "main",
            headRefName: "feature",
            headRefOid: "1111111111111111111111111111111111111111",
            state: "OPEN",
            isDraft: false,
            commits: { nodes: [] },
            files: { nodes: [] },
          },
        },
      },
    }),
  );
  await gh.account.signOut();
  assert.equal(gh.account.state().kind, "signed-out");

  const server = await startServer({
    initial: null,
    launchTarget: "123",
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  // 1. Initial boot while signed out: initialPr is null, state is signed-out
  const bootRes1 = await fetch(`${base}/api/boot`);
  assert.equal(bootRes1.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const boot1 = (await bootRes1.json()) as Record<string, unknown>;
  assert.equal(boot1.state, "signed-out");
  assert.equal(boot1.initialPr, null);

  // 2. Activate with token
  const activateRes = await fetch(`${base}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "ghp_valid_test_token" }),
  });
  assert.equal(activateRes.status, 200);
  assert.equal(gh.account.state().kind, "signed-in");

  // 3. Second boot after activate: initialPr is resolved to PR 123!
  const bootRes2 = await fetch(`${base}/api/boot`);
  assert.equal(bootRes2.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const boot2 = (await bootRes2.json()) as Record<string, unknown>;
  assert.equal(boot2.state, "signed-in");
  assert.ok(boot2.initialPr !== null && typeof boot2.initialPr === "object");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const initialPr = boot2.initialPr as Record<string, unknown>;
  assert.equal(initialPr.number, 123);
  assert.equal(initialPr.repoPath, "octo/smoke");
  assert.equal(
    initialPr.locator,
    builtLocator("github.com", { owner: "octo", repo: "smoke", number: 123 }),
  );
});

void test("signed-out start with PR URL target -> after useGh, boot/initialPr yields the PR", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.signOut();

  const server = await startServer({
    initial: null,
    launchTarget: "https://github.com/octo/smoke/pull/42",
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  // 1. Initial boot while signed out: initialPr is null
  const bootRes1 = await fetch(`${base}/api/boot`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const boot1 = (await bootRes1.json()) as Record<string, unknown>;
  assert.equal(boot1.state, "signed-out");
  assert.equal(boot1.initialPr, null);

  // 2. Sign in with gh
  const ghAuthRes = await fetch(`${base}/api/auth/gh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ghAccount: "octocat" }),
  });
  assert.equal(ghAuthRes.status, 200);

  // 3. Second boot: initialPr is resolved to PR 42
  const bootRes2 = await fetch(`${base}/api/boot`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const boot2 = (await bootRes2.json()) as Record<string, unknown>;
  assert.equal(boot2.state, "signed-in");
  assert.ok(boot2.initialPr !== null && typeof boot2.initialPr === "object");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const initialPr = boot2.initialPr as Record<string, unknown>;
  assert.equal(initialPr.number, 42);
  assert.equal(initialPr.repoPath, "octo/smoke");
  assert.equal(
    initialPr.locator,
    builtLocator("github.com", { owner: "octo", repo: "smoke", number: 42 }),
  );
});

void test("a launch target no locator names boots with no initial PR, as a link to it would", async (t) => {
  const gh = fakeGitHub(t);
  const server = await startServer({
    initial: null,
    // Past the largest number a locator names: the launch resolves it, but nothing routes it.
    launchTarget: "octo/smoke#1234567890",
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  const res = await fetch(`http://127.0.0.1:${addr.port}/api/boot`);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const boot = (await res.json()) as Record<string, unknown>;
  assert.equal(boot.initialPr, null);
});

void test("purr list when unverified does NOT print the signed-out copy", (t) => {
  const root = tmpDir(t, "purr-cli-unverified-");
  const fakeBin = installTokenGh(root);
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://127.0.0.1:59999/octo/smoke.git",
  ]);
  // An install from before identities that chose gh: it reads gh at boot (a fresh
  // install would read nothing and print the signed-out copy).
  const stateDirectory = tmpDir(t, "purr-state-");
  mkdirSync(join(stateDirectory, "127.0.0.1:59999"), { recursive: true });
  writeFileSync(
    join(stateDirectory, "127.0.0.1:59999", "settings.json"),
    JSON.stringify({ mode: { source: "gh" } }),
  );

  let error: { status?: number; stdout?: Buffer | string; stderr?: Buffer | string } | undefined;
  try {
    execFileSync(process.execPath, [BIN_PATH, "list"], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        PURR_STATE_DIR: stateDirectory,
        PURR_CACHE_DIR: tmpDir(t, "purr-cache-"),
        GH_HOST: "127.0.0.1:59999",
      },
      stdio: "pipe",
      timeout: 10_000,
    });
  } catch (err: unknown) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    error = err as typeof error;
  }
  assert.ok(error, "should exit non-zero due to network/viewer failure");
  const stderr = String(error.stderr ?? "").trim();
  assert.doesNotMatch(
    stderr,
    /Not signed in to GitHub\. Open purr to sign in/,
    "unverified account must not print the signed-out copy",
  );
});

void test("once-only target resolution across onChange, boot, and auth routes", async (t) => {
  const origGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "octo/smoke";
  t.after(() => {
    if (origGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = origGhRepo;
  });

  const gh = fakeGitHub(t);
  await gh.account.signOut();

  let prCalls = 0;
  const originalPullRequest = gh.github.pullRequest;
  gh.github.pullRequest = (...args) => {
    prCalls++;
    return originalPullRequest(...args);
  };

  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  gh.respondAlways(
    "pullRequest",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_123",
            number: 123,
            title: "PR 123",
            url: "https://github.com/octo/smoke/pull/123",
            author: { login: "octocat" },
            baseRefName: "main",
            headRefName: "feature",
            headRefOid: "1111111111111111111111111111111111111111",
            state: "OPEN",
            isDraft: false,
            commits: { nodes: [] },
            files: { nodes: [] },
          },
        },
      },
    }),
  );

  const server = await startServer({
    initial: null,
    launchTarget: "123",
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  // 1. Initial boot while signed out: 0 resolution calls
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const b1 = (await (await fetch(`${base}/api/boot`)).json()) as Record<string, unknown>;
  assert.equal(b1.initialPr, null);
  assert.equal(prCalls, 0);

  // 2. Activate via token -> onChange fires and starts resolution promise
  await fetch(`${base}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "ghp_valid_token" }),
  });

  // 3. Boot call awaits the same pending resolution promise
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const b2 = (await (await fetch(`${base}/api/boot`)).json()) as Record<string, unknown>;
  assert.ok(b2.initialPr !== null);

  // 4. Repeated boot call does not trigger new resolution
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const b3 = (await (await fetch(`${base}/api/boot`)).json()) as Record<string, unknown>;
  assert.ok(b3.initialPr !== null);

  // Resolved exactly once across onChange + boot + auth routes
  assert.equal(prCalls, 1);
});

void test("failed pending target resolution surfaces launchError in boot payload", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.signOut();

  const server = await startServer({
    initial: null,
    // Outside a clone, a bare number cannot be resolved
    launchTarget: "999",
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  // Activate account
  await fetch(`${base}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "ghp_valid_token" }),
  });

  // Boot should report launchError
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const boot = (await (await fetch(`${base}/api/boot`)).json()) as Record<string, unknown>;
  assert.equal(boot.initialPr, null);
  assert.ok(boot.launchError !== null && typeof boot.launchError === "object");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const err = boot.launchError as Record<string, unknown>;
  assert.equal(err.target, "999");
  assert.ok(
    String(err.message).includes("cannot resolve") || String(err.message).includes("not found"),
  );
});

void test("launchError is cleared on the server once delivered in a boot response", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.signOut();

  const server = await startServer({
    initial: null,
    launchTarget: "999",
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  await fetch(`${base}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "ghp_valid_token" }),
  });

  // First boot delivers launchError
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const b1 = (await (await fetch(`${base}/api/boot`)).json()) as Record<string, unknown>;
  assert.ok(b1.launchError !== null);

  // Second boot delivers null (one-shot, cleared on delivery)
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const b2 = (await (await fetch(`${base}/api/boot`)).json()) as Record<string, unknown>;
  assert.equal(b2.launchError, null, "launchError must be cleared on server once delivered");
});

void test("sign-out during slow target lookup keeps pending target, produces no launchError, and resolves on next sign-in", async (t) => {
  const origGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "octo/smoke";
  t.after(() => {
    if (origGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = origGhRepo;
  });

  const gh = fakeGitHub(t);
  await gh.account.signOut();

  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  gh.respondAlways(
    "pullRequest",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_123",
            number: 123,
            title: "PR 123",
            url: "https://github.com/octo/smoke/pull/123",
            author: { login: "octocat" },
            baseRefName: "main",
            headRefName: "feature",
            headRefOid: "1111111111111111111111111111111111111111",
            state: "OPEN",
            isDraft: false,
            commits: { nodes: [] },
            files: { nodes: [] },
          },
        },
      },
    }),
  );

  let pullRequestGate: Promise<void> | null = null;
  let releaseGate: (() => void) | null = null;
  const originalPullRequest = gh.github.pullRequest;
  gh.github.pullRequest = async (...args) => {
    if (pullRequestGate) await pullRequestGate;
    return originalPullRequest(...args);
  };

  const server = await startServer({
    initial: null,
    launchTarget: "123",
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  // 1. Initial boot while signed out: initialPr is null, launchError is null
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const b1 = (await (await fetch(`${base}/api/boot`)).json()) as Record<string, unknown>;
  assert.equal(b1.initialPr, null);
  assert.equal(b1.launchError, null);

  // 2. Set up gate for slow pullRequest lookup
  pullRequestGate = new Promise((resolve) => {
    releaseGate = resolve;
  });

  // 3. Trigger sign in with slow lookup
  const tokenFetch = fetch(`${base}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "ghp_first_token" }),
  });

  // Wait a moment for resolution to start and block on gate
  await new Promise((r) => setTimeout(r, 50));

  // 4. Sign out while lookup is in-flight!
  await gh.account.signOut();

  // Now release the slow lookup
  (releaseGate as (() => void) | null)?.();
  await tokenFetch.catch(() => null);

  // 5. Check boot while signed out: launchError MUST NOT be set!
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const b2 = (await (await fetch(`${base}/api/boot`)).json()) as Record<string, unknown>;
  assert.equal(b2.state, "signed-out");
  assert.equal(b2.initialPr, null);
  assert.equal(b2.launchError, null, "sign-out during lookup must not produce a launchError");

  // 6. Sign in again with a new token
  pullRequestGate = null;
  await fetch(`${base}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "ghp_second_token" }),
  });

  // 7. Resolves and opens PR 123!
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const b3 = (await (await fetch(`${base}/api/boot`)).json()) as Record<string, unknown>;
  assert.equal(b3.state, "signed-in");
  assert.ok(b3.initialPr !== null && typeof b3.initialPr === "object");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const initialPr = b3.initialPr as Record<string, unknown>;
  assert.equal(initialPr.number, 123);
  assert.equal(b3.launchError, null);
});

void test("clearing pending target: target is cleared after resolution and does not re-apply on subsequent account changes", async (t) => {
  const origGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "octo/smoke";
  t.after(() => {
    if (origGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = origGhRepo;
  });

  const gh = fakeGitHub(t);
  await gh.account.signOut();

  let prCalls = 0;
  const originalPullRequest = gh.github.pullRequest;
  gh.github.pullRequest = (...args) => {
    prCalls++;
    return originalPullRequest(...args);
  };

  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  gh.respondAlways(
    "pullRequest",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_123",
            number: 123,
            title: "PR 123",
            url: "https://github.com/octo/smoke/pull/123",
            author: { login: "octocat" },
            baseRefName: "main",
            headRefName: "feature",
            headRefOid: "1111111111111111111111111111111111111111",
            state: "OPEN",
            isDraft: false,
            commits: { nodes: [] },
            files: { nodes: [] },
          },
        },
      },
    }),
  );

  const server = await startServer({
    initial: null,
    launchTarget: "123",
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  // 1. First activation resolves target 123
  await fetch(`${base}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "ghp_first_token" }),
  });
  assert.equal(prCalls, 1);

  // 2. Sign out
  await fetch(`${base}/api/auth/sign-out`, { method: "POST" });

  // 3. Second activation with another token
  await fetch(`${base}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "ghp_second_token" }),
  });

  // Because pending target was cleared, prCalls must remain 1
  assert.equal(prCalls, 1, "pending target must be cleared after first resolution");
});

void test("device-flow/external sign in: boot awaits pending target resolution", async (t) => {
  const origGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "octo/smoke";
  t.after(() => {
    if (origGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = origGhRepo;
  });

  const gh = fakeGitHub(t);
  await gh.account.signOut();

  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  gh.respondAlways(
    "pullRequest",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_42",
            number: 42,
            title: "PR 42",
            url: "https://github.com/octo/smoke/pull/42",
            author: { login: "octocat" },
            baseRefName: "main",
            headRefName: "feature",
            headRefOid: "1111111111111111111111111111111111111111",
            state: "OPEN",
            isDraft: false,
            commits: { nodes: [] },
            files: { nodes: [] },
          },
        },
      },
    }),
  );

  const server = await startServer({
    initial: null,
    launchTarget: "42",
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  // External / background sign-in switches account without hitting an auth route
  await gh.account.useGh(null);

  // Boot must await the resolution and return the PR
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const boot = (await (await fetch(`${base}/api/boot`)).json()) as Record<string, unknown>;
  assert.equal(boot.state, "signed-in");
  assert.ok(boot.initialPr !== null && typeof boot.initialPr === "object");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const initialPr = boot.initialPr as Record<string, unknown>;
  assert.equal(initialPr.number, 42);
});

void test("signed-in start with broken pre-open ref fails startup", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondAlways("PurrPullRequest", { status: 404, body: { message: "Not Found" } });

  await assert.rejects(
    startServer({
      initial: { owner: "octo", repo: "bad-broken", number: 999 },
      port: 0,
      github: gh.github,
      connectivity: gh.connectivity,
      account: gh.account,
    }),
  );
});

void test("purr --version and -v print the version without needing a repo or GitHub auth", (t) => {
  const emptyDir = tmpDir(t, "purr-cli-version-");
  for (const flag of ["--version", "-v"]) {
    const out = execFileSync(process.execPath, [BIN_PATH, flag], {
      cwd: emptyDir,
      env: {
        ...process.env,
        PURR_STATE_DIR: tmpDir(t, "purr-state-"),
        PURR_CACHE_DIR: tmpDir(t, "purr-cache-"),
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.match(out.trim(), /^purr \d+\.\d+\.\d+/);
  }
});

const ENTERPRISE_PR_URL = "https://ghe.example:8443/o/r/pull/1";

/** A server on an Enterprise host on :8443, run from a directory that is not a clone. */
const startEnterpriseServer = async (t: TestContext, launchTarget: string | null) => {
  const outside = tmpDir(t, "purr-cli-ghe-outside-");
  const prevCwd = process.cwd();
  process.chdir(outside);
  t.after(() => process.chdir(prevCwd));
  const gh = fakeGitHub(t, { host: "ghe.example:8443" });
  const server = await startServer({
    initial: null,
    launchTarget,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return { gh, base: `http://127.0.0.1:${addr.port}` };
};

void test("an Enterprise PR URL on :8443 opens through the deferred launch, outside a clone", async (t) => {
  const { base } = await startEnterpriseServer(t, ENTERPRISE_PR_URL);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const boot = (await (await fetch(`${base}/api/boot`)).json()) as Record<string, unknown>;
  assert.deepEqual(boot.initialPr, {
    host: "ghe.example:8443",
    repoPath: "o/r",
    repoName: "r",
    repoOwner: "o",
    number: 1,
    locator: "github:ghe.example:8443:o/r#1",
    needsAccount: true,
    subjectsKey: "github",
    webLinks: true,
    capabilities: PROVIDER_COLUMNS.github,
    providerName: "GitHub",
  });
  assert.equal(boot.launchError ?? null, null);
});

void test("POST /api/pr/open opens an Enterprise PR URL on :8443 and refuses another host's", async (t) => {
  const { gh, base } = await startEnterpriseServer(t, null);
  const open = (ref: string) =>
    fetch(`${base}/api/pr/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Purr-Account": gh.account.revision() },
      body: JSON.stringify({ ref }),
    });
  const res = await open(ENTERPRISE_PR_URL);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ref: {
      host: "ghe.example:8443",
      repoPath: "o/r",
      repoName: "r",
      repoOwner: "o",
      number: 1,
      locator: "github:ghe.example:8443:o/r#1",
      needsAccount: true,
      subjectsKey: "github",
      webLinks: true,
      capabilities: PROVIDER_COLUMNS.github,
      providerName: "GitHub",
    },
  });
  for (const foreign of ["https://github.com/o/r/pull/1", "https://ghe.example/o/r/pull/1"]) {
    assert.equal((await open(foreign)).status, 400, foreign);
  }
});

/** Runs the CLI with `args` outside any clone; returns its exit status and stderr. */
const runCli = (
  t: TestContext,
  args: string[],
  env: Record<string, string> = {},
): { status: number; stderr: string } => {
  const root = tmpDir(t, "purr-cli-url-");
  const fakeBin = installNoTokenGh(root);
  try {
    execFileSync(process.execPath, [BIN_PATH, ...args], {
      cwd: root,
      env: {
        ...process.env,
        GH_HOST: "",
        GH_REPO: "",
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        PURR_STATE_DIR: tmpDir(t, "purr-state-"),
        PURR_CACHE_DIR: tmpDir(t, "purr-cache-"),
        ...env,
      },
      stdio: "pipe",
      timeout: 10_000,
    });
    return { status: 0, stderr: "" };
  } catch (err: unknown) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const error = err as { status?: number; stderr?: Buffer | string };
    return { status: error.status ?? -1, stderr: String(error.stderr ?? "") };
  }
};

void test("the CLI refuses an unusable explicit URL at entry, without echoing its credentials", (t) => {
  for (const target of [
    "https://alice:PURR-SECRET-PW@ghe.example/o/r/pull/1",
    "https://alice@example.test:secret@host.test/o/r",
    "https://u:secret@host.test/private report",
    "tel:5550100",
    "https://\\github.com/o/r/pull/4",
    "https://ghe.example:99999/o/r/pull/1",
    "mailto:team@example.test?subject=private",
    "magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a",
    "https:/private.example/o/r/pull/7",
    "https:///github.com/o/r/pull/4",
  ]) {
    const { status, stderr } = runCli(t, ["status", target]);
    assert.equal(status, 1, target);
    assert.match(stderr, /the PR URL given is not usable/, target);
    assert.doesNotMatch(stderr, /PURR-SECRET-PW|secret/, target);
  }
});

void test("the CLI refuses an explicit PR URL whose host purr cannot use, never defaulting to github.com", (t) => {
  const { status, stderr } = runCli(t, ["status", "https://[::1]/o/r/pull/4"]);
  assert.equal(status, 1);
  assert.match(stderr, /the PR URL given names a host purr cannot use/);
});

void test("the CLI reads the host of an upper-case HTTPS:// positional: a GH_HOST conflict is refused", (t) => {
  const { status, stderr } = runCli(t, ["status", "HTTPS://ghe.example/o/r/pull/1"], {
    GH_HOST: "other.example",
  });
  assert.equal(status, 1);
  assert.match(stderr, /other\.example/);
  assert.match(stderr, /ghe\.example/);
});

void test("the deferred launch never echoes a refused target's credentials in /api/boot", async (t) => {
  const { base } = await startEnterpriseServer(
    t,
    "https://alice@example.test:secret@host.test/o/r",
  );
  const text = await (await fetch(`${base}/api/boot`)).text();
  assert.doesNotMatch(text, /secret/);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const boot = JSON.parse(text) as { launchError?: { target: string; message: string } | null };
  assert.equal(boot.launchError?.target, "the PR URL given");
  assert.match(boot.launchError?.message ?? "", /is not a pull request on/);
});

for (const command of ["status", "sync"]) {
  void test(`purr ${command} naming a local change nobody serves is refused as such, before the sign-in gate`, (t) => {
    const root = tmpDir(t, `purr-cli-${command}-local-`);
    const fakeBin = installNoTokenGh(root);
    execFileSync("git", ["init", "-q", root]);
    let error: { status?: number; stderr?: Buffer | string } | undefined;
    try {
      execFileSync(process.execPath, [BIN_PATH, command, "testlocal:local:sandbox#1"], {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          PURR_STATE_DIR: tmpDir(t, "purr-state-"),
          PURR_CACHE_DIR: tmpDir(t, "purr-cache-"),
          GH_HOST: "github.com",
        },
        stdio: "pipe",
        timeout: 10_000,
      });
    } catch (err: unknown) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      error = err as typeof error;
    }
    assert.ok(error, `purr ${command} should exit non-zero`);
    assert.equal(error.status, 1);
    assert.equal(String(error.stderr ?? "").trim(), "purr: invalid PR locator");
    // No account was asked about: gh was never run for a token.
    assert.equal(existsSync(join(root, "gh.log")), false);
  });
}

void test("terminalLocatorRefusal decides a local locator with no GitHub host", () => {
  assert.equal(terminalLocatorRefusal("testlocal:local:sandbox#1"), "invalid PR locator");
  assert.equal(
    terminalLocatorRefusal(
      "testlocal:local:sandbox#1",
      new Map([
        [
          "testlocal",
          {
            capabilities: PROVIDER_COLUMNS.github,
            lookup: () => assert.fail("classifying looked the change up"),
          },
        ],
      ]),
    ),
    null,
  );
  for (const text of ["github:github.com:octo/smoke#1", "octo/smoke#1", "feature/x", undefined]) {
    assert.equal(terminalLocatorRefusal(text), null, text);
  }
});

// How a launch opens its window ----------------------------------------------------------------

const DOTCOM = "github.com";
const GHE = "ghe.example.com";
const PR_1 = { owner: "octo", repo: "smoke", number: 1 };
const PR_1_PATH = `/api/pr/${encodeURIComponent(builtLocator(DOTCOM, PR_1))}/session`;

const bootOf = async (address: string): Promise<Record<string, unknown>> => {
  const res = await fetch(`${address}/api/boot`);
  assert.equal(res.status, 200);
  const boot: unknown = await res.json();
  assert.ok(typeof boot === "object" && boot !== null);
  return { ...boot };
};

const locatorIn = (boot: Record<string, unknown>): unknown => {
  const { initialPr } = boot;
  return typeof initialPr === "object" && initialPr !== null && "locator" in initialPr
    ? initialPr.locator
    : null;
};

/** The server `host`, whose tries `make` the contexts of. */
const serverOn = (host: string, make: () => SourceContext) => githubServer(host, make);

void test("an unreachable second server does not delay the window", async (t) => {
  ownDirectories(t);
  // Its account check never settles.
  const unreachable = heldAccount();
  const dotcom = hostWithPr1(t, DOTCOM);
  const locator = builtLocator(DOTCOM, PR_1);
  for (const target of [undefined, locator]) {
    const ghe = fakeGitHub(t, { ...unreachable.options, host: GHE, defaultDeny: true });
    const servers = [
      serverOn(GHE, () => ghe),
      serverOn(DOTCOM, () => (target === undefined ? fakeGitHub(t) : dotcom)),
    ];
    const { server, address, opened, close } = await launched(t, { servers, asked: { target } });
    assert.deepEqual(await opened, { kind: "none" });
    assert.equal(slotsOf(server)?.phaseOf(GHE).phase, "loading");
    if (target !== undefined) assert.equal((await fetch(`${address}${PR_1_PATH}`)).status, 200);
    await close();
    assert.deepEqual(ghe.requests(), []);
  }
});

void test("a signed-out launch opens the window, and the pull request after sign-in", async (t) => {
  ownDirectories(t);
  const gh = fakeGitHub(t);
  await gh.account.signOut();
  const { address, opened } = await launched(t, {
    servers: [serverOn(DOTCOM, () => gh)],
    asked: { target: "octo/smoke#42" },
  });
  assert.deepEqual(await opened, { kind: "sign-in", host: DOTCOM });
  assert.equal(locatorIn(await bootOf(address)), null);
  assert.deepEqual(gh.requests(), []);

  await gh.account.useGh(null);
  const boot = await bootOf(address);
  assert.equal(boot.state, "signed-in");
  assert.equal(locatorIn(boot), builtLocator(DOTCOM, { ...PR_1, number: 42 }));
});

void test("a launch whose account GitHub can't confirm keeps its target as well", async (t) => {
  ownDirectories(t);
  const gh = fakeGitHub(t, {
    fingerprintKnown: false,
    fetchViewer: () => Promise.reject(new Error("no route to host")),
  });
  const { opened } = await launched(t, {
    servers: [serverOn(DOTCOM, () => gh)],
    // No clone holds it: signed in, it would fail the launch.
    asked: { target: "https://github.com/octo/smoke/issues/1" },
  });
  assert.deepEqual(await opened, { kind: "sign-in", host: DOTCOM });
  assert.equal(gh.account.state().kind, "unverified");
});

void test("one of two servers failed: the window opens with its error, and Try again finds the target", async (t) => {
  t.mock.method(console, "error", () => {});
  ownDirectories(t);
  const ghe = hostWithPr1(t, GHE);
  let tries = 0;
  const servers = [
    serverOn(DOTCOM, () => fakeGitHub(t)),
    serverOn(GHE, () => {
      tries += 1;
      if (tries === 1) throw new Error("settings unreadable");
      return ghe;
    }),
  ];
  const asked = { target: builtLocator(GHE, PR_1) };
  const { server, address, opened } = await launched(t, { servers, asked });
  assert.deepEqual(await opened, {
    kind: "host-failed",
    host: GHE,
    error: "settings unreadable",
  });
  assert.equal((await fetch(`${address}/api/ui-state`)).status, 200);

  const slots = slotsOf(server);
  assert.ok(slots);
  await slots.whenReady(DOTCOM);
  slots.retry(GHE);
  await slots.whenReady(GHE);
  await eventually(
    () => sessionsOf(server, GHE)?.openRefs().length === 1,
    "the launch's pull request opened",
  );
  assert.deepEqual(sessionsOf(server, GHE)?.openRefs(), [PR_1]);
  assert.deepEqual(sessionsOf(server, DOTCOM)?.openRefs(), []);
});

void test("none of two servers could start: the window opens with the first one's error", async (t) => {
  t.mock.method(console, "error", () => {});
  ownDirectories(t);
  const failing = (host: string) =>
    serverOn(host, () => {
      throw new Error(`${host}'s settings are unreadable`);
    });
  const { address, opened } = await launched(t, { servers: [failing(GHE), failing(DOTCOM)] });
  assert.deepEqual(await opened, {
    kind: "host-failed",
    host: GHE,
    error: `${GHE}'s settings are unreadable`,
  });
  assert.equal((await fetch(`${address}/api/ui-state`)).status, 200);
});

void test("the only server failed: the command ends with its error", async (t) => {
  ownDirectories(t);
  const gh = fakeGitHub(t);
  const closed = t.mock.method(gh.scope, "dispose").mock;
  const logged = t.mock.method(console, "error", () => {});
  // The context was made, and its engine can't be.
  const crossed = { ...gh, identities: fakeGitHub(t).identities };
  const { address, opened } = await launched(t, { servers: [serverOn(DOTCOM, () => crossed)] });
  await assert.rejects(opened, {
    message: "identity contexts must be built over the server's account",
  });
  assert.equal(await connecting(Number(new URL(address).port)), "ECONNREFUSED");
  assert.equal(closed.callCount(), 1, "the context it made is closed");
  assert.equal(logged.mock.callCount(), 0, "whoever launched it tells the error");
});

const LOCAL_GHE = "127.0.0.1:59999";

/** What a `purr` of `runPurr` printed, and how it ended. */
interface PurrRun {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

/**
 * The real `purr` with `args`, outside any clone, on a server nothing answers for. `token` is what
 * its `gh` gives it, `octocat`'s when `known`. `gh auth token` waits while the file `hold` is there.
 */
const runPurr = (
  t: TestContext,
  args: string[],
  { token, known = false, hold = false }: { token?: string; known?: boolean; hold?: boolean } = {},
) => {
  const root = tmpDir(t, "purr-cli-run-");
  const [bin, state, cwd] = ["bin", "state", "cwd"].map((name) => join(root, name));
  assert.ok(bin && state && cwd);
  const hostState = join(state, LOCAL_GHE);
  for (const dir of [bin, hostState, cwd]) mkdirSync(dir, { recursive: true });
  const [ghLog, openLog, holding] = ["gh.log", "open.log", "hold"].map((name) => join(root, name));
  assert.ok(ghLog && openLog && holding);
  if (hold) writeFileSync(holding, "");
  // Bounded, so none outlives a test that failed by much.
  const wait = `for _ in $(seq 200); do [ -e "${holding}" ] || break; sleep 0.1; done`;
  const answer = token === undefined ? "exit 1" : `echo ${token}`;
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${ghLog}"\n${wait}\n${answer}\n`, {
    mode: 0o755,
  });
  // Logs where the file it is given leads.
  const follow = `sed -n 's/.*;url=\\([^"]*\\)".*/\\1/p' "$1" >> "${openLog}"`;
  writeFileSync(join(bin, "open"), `#!/bin/sh\n${follow}\n`, { mode: 0o755 });
  if (token !== undefined) {
    writeFileSync(join(hostState, "settings.json"), JSON.stringify({ mode: { source: "gh" } }));
    if (known) {
      const octocat = { host: LOCAL_GHE, userId: "U_octocat", login: "octocat" };
      writeFileSync(
        join(hostState, "fingerprints.json"),
        JSON.stringify({ [fingerprint(token)]: octocat }),
      );
    }
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GH_HOST: LOCAL_GHE,
    GH_REPO: "",
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    PURR_STATE_DIR: state,
    PURR_CACHE_DIR: join(root, "cache"),
    PURR_GC: "0",
    PURR_TELEMETRY: "0",
  };
  const child = spawn(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    execFileSync("rm", ["-f", holding]);
    child.kill("SIGKILL");
  });
  let [stdout, stderr] = ["", ""];
  child.stdout.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const ended = new Promise<PurrRun>((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  const linesOf = (log: string): string[] =>
    existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return {
    ended,
    stdout: () => stdout,
    signal: (name: NodeJS.Signals) => child.kill(name),
    ghCalls: () => linesOf(ghLog),
    browsed: () => linesOf(openLog),
  };
};

const PATIENCE_MS = 20_000;

void test("a pull request that can't be found ends the command with its message", async (t) => {
  // Signed in, outside a clone: no server is asked, and the message says what to pass.
  const purr = runPurr(t, ["123"], { token: "gho_known", known: true });
  assert.deepEqual(await purr.ended, {
    code: 1,
    signal: null,
    stdout: "",
    stderr: 'purr: cannot resolve "123" — pass a PR URL or owner/repo#N, or run inside a clone\n',
  });
  assert.deepEqual(purr.browsed(), []);
});

void test("the terminal is told where purr is, and the browser opened there, unless --no-open", async (t) => {
  for (const flags of [[], ["--no-open"]]) {
    const purr = runPurr(t, ["octo/smoke#1", ...flags]);
    await eventually(() => purr.stdout().includes("http://"), "purr's address", PATIENCE_MS);
    const address = /http:\/\/127\.0\.0\.1:\d+/.exec(purr.stdout())?.[0];
    assert.ok(address !== undefined);
    if (flags.length === 0) {
      await eventually(() => purr.browsed().length > 0, "the browser opened", PATIENCE_MS);
    } else {
      await eventually(() => purr.stdout().includes("in a terminal"), "all told", PATIENCE_MS);
    }
    const noLink = "purr — AI features need the link purr shows when it runs in a terminal\n";
    assert.equal(
      purr.stdout(),
      `purr — no PR open; pick one in the UI\n  ${address}\n${flags.length === 0 ? "" : noLink}`,
    );
    purr.signal("SIGTERM");
    const { code, stderr } = await purr.ended;
    assert.deepEqual([code, stderr], [0, ""]);
    const [opened, ...more] = purr.browsed();
    assert.deepEqual(more, []);
    if (flags.length > 0) {
      assert.equal(opened, undefined);
      continue;
    }
    const { origin, href } = new URL(opened ?? "");
    assert.equal(origin, address);
    assert.match(href.slice(origin.length), new RegExp(`^/#${PAGE_SECRET_PARAM}=[\\w-]{43}$`));
  }
});

void test("a port in use ends the command before gh is asked for anything", async (t) => {
  const taken = createServer();
  await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => taken.close());
  const address = taken.address();
  assert.ok(address !== null && typeof address === "object");
  const purr = runPurr(t, ["--port", String(address.port)], { token: "gho_known", known: true });
  const { code, stdout, stderr } = await purr.ended;
  assert.deepEqual([code, stdout], [1, ""]);
  assert.match(stderr, /^purr: .*(EADDRINUSE|in use).*\n$/);
  assert.deepEqual(purr.ghCalls(), []);
});

void test("Ctrl-C while gh is still asked for its token ends purr cleanly", async (t) => {
  const purr = runPurr(t, ["octo/smoke#1"], { token: "gho_known", known: true, hold: true });
  await eventually(() => purr.ghCalls().length > 0, "gh being asked", PATIENCE_MS);
  assert.equal(purr.stdout(), "", "the window waits for the account");
  purr.signal("SIGINT");
  assert.deepEqual(await purr.ended, { code: 0, signal: null, stdout: "", stderr: "" });
  assert.deepEqual(purr.browsed(), []);
});
