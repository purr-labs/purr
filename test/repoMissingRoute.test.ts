// C2 (whole-batch review): a clone evicted out from under a LIVE session
// used to make every git-backed route serve a silent 200 with empty data
// (`gitOrNull` folded "the repo directory is gone" into the same `null` as
// "git ran and found nothing" — src/git.ts). This is the end-to-end pin:
// build a real session against a real scratch clone, delete that clone's
// directory exactly like an eviction/`purr gc --all` from another process
// would, then assert the diff route never answers 200 — it 503s with a
// stable `code`, and never even calls the fake `gh` again (the repo-missing
// path is fs-only, same discipline as everything else in the storage design).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { prApiPath, type SessionPayload } from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { builtLocator } from "./helpers/builtKeys.ts";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

/** Same scratch-origin shape as checksRoute.test.ts's `makeScratchRepos`. */
const makeScratchRepos = (root: string): { cloneDir: string; headOid: string } => {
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
  writeFileSync(join(cloneDir, "file.txt"), "changed\n");
  git(cloneDir, "commit", "-aqm", "pr change");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, headOid };
};

const prJson = (headOid: string): string =>
  rawPrResponse({
    id: "PR_smoke1",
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
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:00:00Z",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
  });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

void test("a clone evicted out from under a live session never serves a silent 200-with-empty diff — it 503s with code: repo_missing", async (t) => {
  const root = tmpDir(t, "purr-repo-missing-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  // Sandboxed too: once the diff route invalidates the session (below), the
  // NEXT request rebuilds it, and that rebuild's cache-path fallback branch
  // must never so much as `existsSync` the REAL `~/.cache/purr` — only this
  // throwaway one.
  const cacheDir = join(root, "cache");
  const previousCacheDir = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = cacheDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    process.env.PURR_CACHE_DIR = previousCacheDir;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, { collapsed: [], notes: [], repoPath: cloneDir });

  const gh = fakeGitHub(t);
  let queued = 0;
  const queueNext = (payload: string): void => {
    const padding = Array.from({ length: Math.max(0, gh.requests().length - queued) }, () => "{}");
    gh.respond(...padding, payload);
    queued += padding.length + 1;
  };

  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prApiPath({
    locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "smoke", number: 1 }),
  })}`;

  // 1. Open the session for real — this is a LIVE session holding `cloneDir`.
  queueNext(prJson(headOid));
  const session = await fetch(`${pr}/session`);
  assert.equal(session.status, 200);
  const sessionBody = await json<SessionPayload>(session);
  assert.equal(sessionBody.pr.number, 1);

  // 2. Simulate exactly what an eviction (this process's own janitor past
  //    the grace floor, or `purr gc --all` from another terminal/process —
  //    which has no SessionManager and so protects nothing at all) leaves
  //    behind: the directory this live session's `dir` field still points
  //    at is simply gone.
  rmSync(cloneDir, { recursive: true, force: true });

  // 3. The diff route must NEVER answer 200 with an empty diff now that the
  //    repo directory is gone — that is silently indistinguishable from "no
  //    changes here", which is a lie.
  const callsBeforeDiff = gh.requests().length;
  const diff = await fetch(`${pr}/diff?path=file.txt`);
  assert.notEqual(
    diff.status,
    200,
    "a gone repo directory must never look like a successful, empty diff",
  );
  assert.equal(diff.status, 503);
  const diffBody = await json<{ error: string; code: string }>(diff);
  assert.equal(diffBody.code, "local-copy-gone");
  assert.match(diffBody.error, /purr's local copy of this PR is gone/);
  assert.equal(
    gh.requests().length,
    callsBeforeDiff,
    "the repo-missing path is fs-only — it never calls gh",
  );

  // 4. And the session was marked gone — `sessions.markGone` — rather than
  //    rebuilt or left to serve the gone directory.
  const lines = await fetch(`${pr}/lines?path=file.txt&rev=${headOid}&from=1&to=1`);
  assert.equal(lines.status, 503);
  const linesBody = await json<{ code: string }>(lines);
  assert.equal(linesBody.code, "local-copy-gone");
});
