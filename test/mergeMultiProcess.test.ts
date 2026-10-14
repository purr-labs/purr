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

const prJson = (headOid: string): string =>
  JSON.stringify({
    id: "PR_1",
    number: 1,
    title: "Smoke PR",
    body: "",
    url: "https://github.com/octo/smoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    commits: [
      {
        oid: headOid,
        messageHeadline: "pr change",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [{ path: "file.txt", additions: 1, deletions: 1 }],
    reviewDecision: "",
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    updatedAt: "2026-09-01T00:00:00Z",
  });

const boxJson = (headOid: string): string =>
  JSON.stringify({
    data: {
      repository: {
        id: "R_1",
        viewerPermission: "WRITE",
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        viewerDefaultMergeMethod: "SQUASH",
        deleteBranchOnMerge: false,
        autoMergeAllowed: true,
        defaultBranchRef: { name: "main" },
        mergeQueue: null,
        pullRequest: {
          id: "PR_1",
          number: 1,
          state: "OPEN",
          isDraft: false,
          headRefOid: headOid,
          baseRefName: "main",
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          headRef: { id: "REF_feature", name: "feature" },
          headRepository: { id: "R_1" },
          baseRepository: { id: "R_1" },
          autoMergeRequest: null,
          mergeQueueEntry: null,
          viewerCanUpdateBranch: false,
          viewerCanMergeAsAdmin: false,
          reviewDecision: null,
          baseRef: null,
          mergeHeadline: "Merge pull request #1 from octo/feature",
          mergeBody: "",
          squashHeadline: "pr change (#1)",
          squashBody: "",
          stackEntry: null,
          stack: null,
        },
      },
    },
  });

/**
 * A scripted `gh` shared by every child process. It answers by what was asked:
 * the session read, status refetches, the merge box, and merge-async. The first
 * merge PUT (decided by an exclusive file create, so it is atomic across
 * processes) is accepted with uuid `u1`; any later PUT gets GitHub's 409 naming
 * that same running operation. Every PUT is logged as a file in `puts/`.
 */
const installScriptedGh = (binDir: string, stateRoot: string, headOid: string): void => {
  const putsDir = join(stateRoot, "puts");
  mkdirSync(putsDir, { recursive: true });
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const joined = args.join(" ");
const http = (status, body) => "HTTP/2.0 " + status + "\\r\\nContent-Type: application/json\\r\\n\\r\\n" + JSON.stringify(body);
const out = (text) => { process.stdout.write(text); process.exit(0); };

if (args[0] === "pr" && args[1] === "view") out(${JSON.stringify(prJson(headOid))});
if (args[0] === "api" && args.includes("--include")) {
  if (joined.includes("PUT") && joined.includes("merge-async")) {
    try { fs.readFileSync(0, "utf8"); } catch {}
    fs.writeFileSync(path.join(${JSON.stringify(putsDir)}, String(process.pid) + "-" + Date.now()), "");
    let first = false;
    try { fs.closeSync(fs.openSync(path.join(${JSON.stringify(stateRoot)}, "first-put"), "wx")); first = true; } catch {}
    if (first) out(http("202 Accepted", { status: "pending", details: { uuid: "u1" } }));
    process.stdout.write(http("409 Conflict", { status: "pending", details: { uuid: "u1", merge_method: "squash", merge_action: "direct_merge", bypass_rules: false } }));
    process.exit(1);
  }
  if (joined.includes("merge-async/u1")) {
    const readyFile = path.join(${JSON.stringify(stateRoot)}, "ready-merged");
    const pendingMarker = path.join(${JSON.stringify(stateRoot)}, "polled-pending");
    if (!fs.existsSync(readyFile)) {
      try { fs.writeFileSync(pendingMarker, ""); } catch {}
      out(http("200 OK", { status: "pending", details: { uuid: "u1" } }));
    }
    out(http("200 OK", { status: "merged", details: { sha: "${"f".repeat(40)}" } }));
  }
}
if (args[0] === "api" && args[1] === "graphql") {
  if (joined.includes("viewerMergeHeadlineText")) out(${JSON.stringify(boxJson(headOid))});
  out("{}");
}
out("{}");
`;
  writeFileSync(join(binDir, "gh"), script);
  execFileSync("chmod", ["+x", join(binDir, "gh")]);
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
        resolve({ base, pr: `${base}/api/pr/octo/smoke/1`, proc });
      }
    });
    proc.on("exit", (code) => reject(new Error(`child exited before listening (${code})`)));
  });

/** The fixture both processes share: state dir, clone, scripted gh, child env. */
const setup = (t: import("node:test").TestContext) => {
  const root = tmpDir(t, "purr-merge-multi-");
  const stateDir = join(root, "state");
  const binDir = join(root, "bin");
  const barrier = join(root, "barrier");
  mkdirSync(stateDir);
  mkdirSync(binDir);
  mkdirSync(barrier);
  const { cloneDir, headOid } = makeScratchRepo(root);
  writeFileSync(
    join(stateDir, "octo__smoke__1.json"),
    JSON.stringify({ collapsed: [], notes: [], repoPath: cloneDir }),
  );
  installScriptedGh(binDir, root, headOid);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PURR_STATE_DIR: stateDir,
    PURR_POLL_INTERVAL_MS: "200",
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
  };
  delete env.PURR_NO_MERGE;
  return { root, barrier, headOid, env, putCount: () => readdirSync(join(root, "puts")).length };
};

const json = async <T>(res: Response): Promise<T> => {
  // oxlint-disable-next-line no-unsafe-type-assertion -- purr's own response shapes
  return (await res.json()) as T;
};

const mergeOf = async (child: Child, headOid: string): Promise<Response> => {
  const read = await json<MergeReadPayload>(await fetch(`${child.pr}/merge`));
  const pin =
    read.box?.startActions.find((offer) => offer.action === "merge")?.pin ?? "p".repeat(64);
  return fetch(`${child.pr}/merge`, {
    method: "POST",
    headers: { "content-type": "application/json" },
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
