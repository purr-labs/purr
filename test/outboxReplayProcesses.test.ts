// Outbox replay across purr server PROCESSES sharing one state dir (WP2-3):
// replay runs only in the PR's owner process. A startup replay skips a PR
// another live process owns; once that owner exits, the next process to
// acquire the PR replays it, though it never went offline. A PR no tab shows
// is replayed after a restart, without a session.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { addEntry, loadOutbox } from "../src/outbox.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";

const OCTOCAT = { host: "github.com", userId: "U_octocat", login: "octocat" };

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const makeScratchRepo = (root: string): { cloneDir: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");
  writeFileSync(join(cloneDir, "file.txt"), "base\n");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  writeFileSync(join(cloneDir, "file.txt"), "changed\n");
  git(cloneDir, "commit", "-aqm", "pr change");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, headOid };
};

interface Child {
  base: string;
  pr: string;
  proc: ChildProcess;
}

const startChild = (t: TestContext, env: NodeJS.ProcessEnv): Promise<Child> =>
  new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      [join(import.meta.dirname, "helpers", "outboxServerChild.ts")],
      { env, stdio: ["ignore", "pipe", "inherit"] },
    );
    t.after(() => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
    });
    let buffered = "";
    proc.stdout?.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      const match = /PORT=(\d+)/.exec(buffered);
      if (match) {
        const base = `http://127.0.0.1:${match[1]}`;
        resolve({
          base,
          pr: `${base}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 }) })}`,
          proc,
        });
      }
    });
    proc.on("exit", (code) => reject(new Error(`child exited before listening (${code})`)));
  });

const setup = (t: TestContext) => {
  const root = tmpDir(t, "purr-outbox-procs-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const { cloneDir, headOid } = makeScratchRepo(root);
  writeFileSync(
    join(stateDir, "octo__smoke__1.json"),
    JSON.stringify({ collapsed: [], notes: [], repoPath: cloneDir }),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PURR_STATE_DIR: stateDir,
    PURR_CACHE_DIR: join(root, "cache"),
    PURR_POLL_INTERVAL_MS: "200",
    PURR_TEST_HEAD_OID: headOid,
    PURR_TEST_ROOT: root,
  };
  const queue = (body: string): void => {
    addEntry("octo/smoke", 1, "PR_smoke1", { kind: "conversation", body }, OCTOCAT, stateDir);
  };
  /** Every recorded post: who sent it (pid) and what. */
  const posts = (): { pid: number; body: string }[] => {
    const dir = join(root, "posts");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).map((name) => {
      const sent: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
      const body =
        typeof sent === "object" && sent !== null && "body" in sent && typeof sent.body === "string"
          ? sent.body
          : "";
      return { pid: Number(name.split("-")[0]), body };
    });
  };
  return { root, stateDir, env, queue, posts };
};

const waitFor = async (ready: () => boolean, timeoutMs = 20_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out");
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** Resolves once the child's replay run has finished (its `lastSync` is recorded). */
const replayed = async (child: Child): Promise<void> => {
  const deadline = Date.now() + 20_000;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- polling the child's own record
    const res = await fetch(`${child.base}/api/connectivity`);
    const body: unknown = await res.json();
    if (typeof body === "object" && body !== null && "lastSync" in body && body.lastSync !== null) {
      return;
    }
    if (Date.now() > deadline) throw new Error("the child never finished its replay");
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

void test("a closed-tab PR is replayed after a restart, without a session", async (t) => {
  const { stateDir, env, queue, posts } = setup(t);
  queue("queued before the restart");
  const child = await startChild(t, env);
  await waitFor(() => loadOutbox("octo/smoke", 1, stateDir) === null);
  assert.deepEqual(posts(), [{ pid: child.proc.pid, body: "queued before the restart" }]);
});

void test("only the owner replays; once it exits, the next process to acquire the PR replays it", async (t) => {
  const { stateDir, env, queue, posts } = setup(t);
  const owner = await startChild(t, env);
  assert.equal((await fetch(`${owner.pr}/session`)).status, 200, "the first process owns PR 1");

  // Queued while the first process owns the PR; the second starts with work owed.
  queue("owed");
  const other = await startChild(t, env);
  // The second process's startup replay meets a PR another live process owns: it skips it.
  await replayed(other);
  assert.deepEqual(posts(), [], "a process that doesn't own the PR never posts its outbox");
  assert.equal(loadOutbox("octo/smoke", 1, stateDir)?.entries.length, 1);

  const exited = new Promise((resolve) => owner.proc.on("exit", resolve));
  owner.proc.kill("SIGKILL");
  await exited;

  // The second process stays online throughout; acquiring the PR is what replays it.
  assert.equal((await fetch(`${other.pr}/session`)).status, 200);
  await waitFor(() => loadOutbox("octo/smoke", 1, stateDir) === null);
  assert.deepEqual(posts(), [{ pid: other.proc.pid, body: "owed" }]);
});

void test("a lock taken only to replay is given back: another process then opens the PR", async (t) => {
  const { stateDir, env, queue, posts } = setup(t);
  queue("from a closed tab");
  const replayer = await startChild(t, env);
  await waitFor(() => loadOutbox("octo/smoke", 1, stateDir) === null);
  await replayed(replayer);
  assert.deepEqual(posts(), [{ pid: replayer.proc.pid, body: "from a closed tab" }]);

  const opener = await startChild(t, env);
  const res = await fetch(`${opener.pr}/session`);
  assert.equal(res.status, 200, `the PR opens in another process (got ${await res.text()})`);
});

void test("a lock taken to replay is kept when a tab opens the PR during the post", async (t) => {
  const { root, stateDir, env, queue, posts } = setup(t);
  queue("posted while a tab opens");
  writeFileSync(join(root, "hold"), "");
  const replayer = await startChild(t, env);
  // The startup replay took the lock fresh and is waiting on GitHub for its post.
  await waitFor(() => existsSync(join(root, `posting-${replayer.proc.pid}`)));
  assert.equal((await fetch(`${replayer.pr}/session`)).status, 200, "a tab opens the PR");
  rmSync(join(root, "hold"));
  await waitFor(() => loadOutbox("octo/smoke", 1, stateDir) === null);
  await replayed(replayer);
  assert.deepEqual(posts(), [{ pid: replayer.proc.pid, body: "posted while a tab opens" }]);

  // The process serving the tab still owns the PR: no second owner.
  const other = await startChild(t, env);
  const res = await fetch(`${other.pr}/session`);
  assert.equal(res.status, 409);
  const body: unknown = await res.json();
  assert.ok(typeof body === "object" && body !== null && "code" in body);
  assert.equal(body.code, "owned_elsewhere");
  assert.equal((await fetch(`${replayer.pr}/session`)).status, 200, "and keeps serving it");
});
