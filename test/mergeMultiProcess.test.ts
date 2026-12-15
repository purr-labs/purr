// Merge operations across purr server PROCESSES (async-merge spec §3.6):
// in the single-owner world (#257), one process owns a PR's review state.
// 1. A second process opening the same PR is refused (owned_elsewhere).
// 2. Handoff: process A claims and submits a merge (GitHub answers 202 + uuid)
//    and then exits mid-operation; process B then opens the PR and its
//    reconciler drives the persisted op to its outcome (merged), visible
//    through B's GET merge.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { MergeReadPayload } from "@purr/api-types";

import { tmpDir } from "./helpers/tmp.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";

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

/** One purr server in its own process; resolves once it prints its port. */
const startChild = (
  t: import("node:test").TestContext,
  env: NodeJS.ProcessEnv,
  args: string[],
): Promise<Child> =>
  new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      [join(import.meta.dirname, "helpers", "mergeServerChild.ts"), ...args],
      {
        env,
        stdio: ["ignore", "pipe", "inherit"],
      },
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

/** The fixture both processes share: state dir, clone, child env. */
const setup = (t: import("node:test").TestContext) => {
  const root = tmpDir(t, "purr-merge-multi-");
  const stateDir = join(root, "state");
  const barrier = join(root, "barrier");
  mkdirSync(stateDir);
  mkdirSync(barrier);
  const { cloneDir, headOid } = makeScratchRepo(root);
  writeFileSync(
    join(stateDir, "octo__smoke__1.json"),
    JSON.stringify({ collapsed: [], notes: [], repoPath: cloneDir }),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PURR_STATE_DIR: stateDir,
    PURR_POLL_INTERVAL_MS: "200",
    PURR_TEST_HEAD_OID: headOid,
  };
  delete env.PURR_NO_MERGE;
  return {
    root,
    barrier,
    headOid,
    env,
    putCount: () => (existsSync(join(root, "puts")) ? readdirSync(join(root, "puts")).length : 0),
  };
};

const json = async <T>(res: Response): Promise<T> => {
  // oxlint-disable-next-line no-unsafe-type-assertion -- purr's own response shapes
  return (await res.json()) as T;
};

const mergeOf = async (child: Child, headOid: string): Promise<Response> => {
  const mergeRes = await fetch(`${child.pr}/merge`);
  const accountRev = mergeRes.headers.get("x-purr-account");
  const read = await json<MergeReadPayload>(mergeRes);
  const pin =
    read.box?.startActions.find((offer) => offer.action === "merge")?.pin ?? "p".repeat(64);
  return fetch(`${child.pr}/merge`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(accountRev ? { "x-purr-account": accountRev } : {}),
    },
    body: JSON.stringify({
      action: "merge",
      pin,
      clientToken: `tok-${child.base}`,
      method: "SQUASH",
      expectedHeadOid: headOid,
      commitHeadline: "pr change (#1)",
      commitBody: "",
      deleteBranch: false,
    }),
  });
};

const waitFor = async (
  ready: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out");
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

void test("a second process opening the same PR is refused", async (t) => {
  const { barrier, env } = setup(t);
  const [a, b] = await Promise.all([
    startChild(t, env, ["", barrier, "0"]),
    startChild(t, env, ["", barrier, "0"]),
  ]);
  assert.equal((await fetch(`${a.pr}/session`)).status, 200);
  const resB = await fetch(`${b.pr}/session`);
  assert.equal(resB.status, 409);
  const body = await json<{ code: string; owner: { port: number } }>(resB);
  assert.equal(body.code, "owned_elsewhere");
  assert.equal(body.owner.port, Number(new URL(a.pr).port));
});

void test("handoff: process A claims and submits a merge and exits mid-operation; process B opens the PR and its reconciler drives it to merged", async (t) => {
  const { root, barrier, headOid, env } = setup(t);
  const a = await startChild(t, env, ["", barrier, "0"]);
  assert.equal((await fetch(`${a.pr}/session`)).status, 200);

  // Process A submits the merge; GitHub answers 202 + uuid u1, and A starts observing
  void mergeOf(a, headOid).catch(() => {});
  await waitFor(() => existsSync(join(root, "polled-pending")));

  // Process A exits mid-operation
  const exited = new Promise((resolve) => a.proc.on("exit", resolve));
  a.proc.kill("SIGKILL");
  await exited;

  // GitHub reports the merge as merged for subsequent observations
  writeFileSync(join(root, "ready-merged"), "");

  // Process B then opens the PR and its reconciler drives the persisted op to outcome (merged)
  const b = await startChild(t, env, ["", barrier, "0"]);
  assert.equal((await fetch(`${b.pr}/session`)).status, 200);

  // Visible through B's GET merge
  let read: MergeReadPayload | undefined;
  await waitFor(async () => {
    read = await json<MergeReadPayload>(await fetch(`${b.pr}/merge`));
    return read.operations.some((op) => op.state === "merged");
  });

  assert.ok(read);
  assert.equal(read.operations.length, 1);
  assert.equal(read.operations[0]?.state, "merged");
  assert.equal(read.operations[0]?.result?.mergeCommitOid, "f".repeat(40));
});

void test("a creator killed before its record leaves an unknown outcome for the next owner", async (t) => {
  const { barrier, headOid, env, putCount } = setup(t);
  const a = await startChild(t, env, ["--pause-submitted", barrier, "0"]);
  assert.equal((await fetch(`${a.pr}/session`)).status, 200);

  // Process A claims and its merge-async PUT is answered 202 (uuid u1)
  void mergeOf(a, headOid).catch(() => {});
  await waitFor(() => readdirSync(barrier).some((entry) => entry.startsWith("paused-")));

  // A is killed BEFORE it writes submitted.json
  const exited = new Promise((resolve) => a.proc.on("exit", resolve));
  a.proc.kill("SIGKILL");
  await exited;

  // Process B then opens the PR, running 151s ahead so the claim's submitDeadline has passed
  const b = await startChild(t, env, ["", barrier, "151000"]);
  assert.equal((await fetch(`${b.pr}/session`)).status, 200);

  // B's GET merge reports that operation as outcome_unknown
  const read = await json<MergeReadPayload>(await fetch(`${b.pr}/merge`));
  assert.equal(read.operations.length, 1);
  assert.equal(read.operations[0]?.state, "outcome_unknown");

  // A new POST merge from B is refused 409 outcome_unknown with no second PUT recorded
  const resB = await mergeOf(b, headOid);
  assert.equal(resB.status, 409);
  const body = await json<{ code: string }>(resB);
  assert.equal(body.code, "outcome_unknown");
  assert.equal(putCount(), 1, "no second PUT recorded");
});
