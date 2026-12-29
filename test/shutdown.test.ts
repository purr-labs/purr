// What `kill <purr>` leaves behind (review finding C6). It runs the CLI
// (`bin/purr.ts`) through process.execPath, the runtime running the tests.
//
// `stopAll` was wired to `server.on("close")` and nothing ever closed the
// server: `bin/purr.ts` had no signal handler, so `Ctrl-C` or `kill` took the
// process down while the background `git fetch` — and its
// `git-remote-https`/`curl` children — kept running, still writing a pack into
// a cache directory the NEXT purr instance's at-start sweep may rename out from
// under it. That is exactly the cross-process race the storage design exists to
// avoid, reachable by the most ordinary way to stop a program.
//
// Driven against a REAL `purr` process (`bin/purr.ts`, its own process group)
// with throwaway state/cache dirs, a scratch path remote, and a default-deny
// fake `gh` on PATH. Nothing here touches the network.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { tmpDir } from "./helpers/tmp.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { initShallowClone, makeScratchRemote, scratchGit } from "./helpers/scratchRemote.ts";
import { fetchPullRequest } from "../src/git.ts";
import { cloneDirFor } from "../src/cloneLayout.ts";

const BIN = fileURLToPath(new URL("../bin/purr.ts", import.meta.url));

/** Whether a pid is still alive, without signalling it. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitFor = async (
  predicate: () => boolean,
  what: string,
  timeoutMs = 20_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for: ${what}`);
};

/**
 * Every descendant pid of `root`, walked through `/proc`. `pgrep -P` only gives
 * direct children, and the whole point here is the grandchildren.
 */
const descendantsOf = (root: number): number[] => {
  const listed = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" }).stdout ?? "";
  const parents = new Map<number, number>();
  for (const line of listed.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match?.[1] && match[2]) parents.set(Number(match[1]), Number(match[2]));
  }
  const found: number[] = [];
  for (const pid of parents.keys()) {
    for (let walk: number | undefined = pid; walk !== undefined; walk = parents.get(walk)) {
      if (walk === root && pid !== root) {
        found.push(pid);
        break;
      }
      if (walk === 1 || walk === 0) break;
    }
  }
  return found;
};

/**
 * A `gh` on PATH that refuses `auth token` so purr starts signed out without
 * attempting network authentication.
 */
const installProcessFakeGh = (root: string): string => {
  const dir = join(root, "fake-bin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
# Refuses gh auth token so purr starts signed out without invoking a real gh
exit 1
`,
    { mode: 0o755 },
  );
  chmodSync(join(dir, "gh"), 0o755);
  return dir;
};

interface PurrProcess {
  pid: number;
  address: string;
  /** The fixture PR's route prefix -- a request that needs the clone's fetch lane. */
  prPath: string;
  exited: () => boolean;
  stderr: () => string;
}

/**
 * A real `purr` server in its OWN process group, against a scratch path remote
 * whose transport is deliberately slow, with a cache clone already depth-limited
 * so a `POST …/deepen` starts a fetch that is still running when the signal
 * arrives. Its own group, so a test proves the SERVER cleaned up rather than a
 * group kill from here doing it.
 */
const startPurr = async (t: TestContext, label: string): Promise<PurrProcess> => {
  const root = tmpDir(t, label);
  const stateDir = join(root, "state");
  const cacheDir = join(root, "cache");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(cacheDir, "repos"), { recursive: true });

  // A remote with enough history that a deepen step is still running when the
  // signal arrives, and a cache clone already depth-limited so the job has
  // something to do the moment the session builds.
  const fixture = makeScratchRemote(join(root, "remote"), { baseCommits: 60, prCommits: 3 });
  const previousCache = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = cacheDir;
  t.after(() => {
    process.env.PURR_CACHE_DIR = previousCache;
  });
  const dir = cloneDirFor({ host: "github.com", owner: fixture.owner, repo: fixture.repo });
  mkdirSync(join(dir, ".."), { recursive: true });
  initShallowClone(fixture, dir);
  await fetchPullRequest(
    {
      number: fixture.number,
      baseRefName: "main",
      commits: fixture.prCommits.map((oid) => ({ oid })),
    },
    {
      dir,
      managed: true,
      mergeBase: fixture.mergeBase,
      account: fakeAccount({ host: "github.com" }),
    },
  );

  // A deliberately SLOW remote for the deepen step, installed only after the
  // clone is already depth-limited. A custom uploadpack script sleeps before
  // serving objects, so the fetch both takes a while and forks a helper — the
  // grandchild that a SIGTERM to git alone would have left running.
  const slow = join(root, "slow-upload-pack.sh");
  writeFileSync(slow, `#!/bin/sh\nsleep 60\nexec git-upload-pack "$@"\n`, {
    mode: 0o755,
  });
  scratchGit(dir, "config", "remote.origin.url", fixture.originDir);
  scratchGit(dir, "config", "remote.origin.uploadpack", slow);

  const fakeBin = installProcessFakeGh(root);
  // No PR argument: the server listens immediately, and the test starts the
  // download itself through the route rather than racing the after-open trigger
  // against a step that finishes in milliseconds on a local remote.
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}`,
    PURR_STATE_DIR: stateDir,
    PURR_CACHE_DIR: cacheDir,
    PURR_HISTORY: "after-open",
    PURR_GC: "0",
  };
  delete childEnv.GH_TOKEN;
  delete childEnv.GITHUB_TOKEN;

  const purr = spawn(process.execPath, [BIN, "--no-open", "--port", "0"], {
    cwd: root,
    // Its own group, so this test can prove the SERVER cleaned up rather than
    // a group kill from here doing it.
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv,
  });
  const pid = purr.pid;
  assert.ok(pid !== undefined);
  let stdout = "";
  purr.stdout?.setEncoding("utf8");
  purr.stdout?.on("data", (chunk: string) => (stdout += chunk));
  let stderr = "";
  purr.stderr?.setEncoding("utf8");
  purr.stderr?.on("data", (chunk: string) => (stderr += chunk));
  let exited = false;
  purr.on("close", () => (exited = true));
  t.after(() => {
    if (!exited) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });

  await waitFor(
    () => /http:\/\/127\.0\.0\.1:\d+/.test(stdout),
    `purr to listen (stderr: ${stderr})`,
  );
  const port = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout)?.[1];
  assert.ok(port, stdout);
  const address = `http://127.0.0.1:${port}`;
  const started = await fetch(
    `${address}/api/hosts/github.com/repos/${fixture.owner}/${fixture.repo}/clone/deepen`,
    {
      method: "POST",
      headers: { origin: address },
    },
  );
  assert.equal(started.status, 200, await started.text());

  await waitFor(
    () => descendantsOf(pid).length >= 2,
    "the fetch and its transport helper to appear",
  );
  return {
    pid,
    address,
    exited: () => exited,
    stderr: () => stderr,
    prPath: `${address}/api/pr/${fixture.owner}/${fixture.repo}/${fixture.number}`,
  };
};

/**
 * SIGTERM, then: nothing purr started may survive — not the `git fetch`, and not
 * the transport helper it forked.
 */
const assertNothingSurvives = async (purr: PurrProcess, before: number[]): Promise<void> => {
  process.kill(purr.pid, "SIGTERM");
  await waitFor(purr.exited, `purr to exit (stderr: ${purr.stderr()})`);
  // A moment for the group's SIGTERM to be delivered and reaped.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const survivors = before.filter((child) => alive(child));
  assert.deepEqual(
    survivors.map((child) =>
      (
        spawnSync("ps", ["-o", "comm=", "-p", String(child)], { encoding: "utf8" }).stdout ?? ""
      ).trim(),
    ),
    [],
    "a killed purr must leave no git process writing into its cache",
  );
};

void test("SIGTERM to purr closes the server, which stops the deepen job's whole process group", async (t) => {
  const purr = await startPurr(t, "purr-shutdown-");
  const before = descendantsOf(purr.pid);
  assert.ok(before.length >= 2, `expected a git child and a helper, got ${before.length}`);
  await assertNothingSurvives(purr, before);
});

/**
 * C1: the same signal with ONE request in flight, which is the whole difference.
 * `stopAll` hung off `server.on("close")`, and node fires `close` only once every
 * in-flight connection has finished; a `GET .../session` parked on the clone's
 * fetch lane (waiting for the very step this test is about) is exactly such a
 * connection. So `close` never came, the 2 s grace timer called `process.exit(0)`
 * with `stopAll` never having run, and the `detached` git -- which the terminal's
 * own SIGINT does not reach -- was re-parented to pid 1 and kept writing into the
 * cache directory the NEXT purr's at-start sweep may rename away.
 */
void test("a request in flight at SIGTERM still stops the deepen job's process group", async (t) => {
  const purr = await startPurr(t, "purr-shutdown-inflight-");
  const before = descendantsOf(purr.pid);
  assert.ok(before.length >= 2, `expected a git child and a helper, got ${before.length}`);

  // A session build for the SAME repo: its depth fetch queues behind the running
  // deepen step on that clone's fetch lane, so the request is still open -- and
  // `close` therefore still pending -- when the signal lands. Never awaited
  // before the kill, and its rejection (the connection being destroyed by the
  // shutdown) is the correct outcome rather than a failure.
  const inFlight = fetch(`${purr.prPath}/session`).catch(() => undefined);
  // Long enough for the request to reach the server and park on the lane.
  await new Promise((resolve) => setTimeout(resolve, 500));

  await assertNothingSurvives(purr, before);
  await inFlight;
});
