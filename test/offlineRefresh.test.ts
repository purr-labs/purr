// Server-level reproduction of the refresh-while-offline blocker: a POST
// refresh issued while gh's network has ALREADY died but the connectivity
// tracker is still stale-online (its poller probes at most every 60s) must
// not strand the PR. The old invalidate-then-open shape evicted the session,
// the rebuild failed on the network, and from then on EVERY PR-scoped route
// 503'd out of sessions.open — including POST review/comments, which was
// supposed to outbox. The fixed rebuild-then-swap keeps the cached session
// serving, flips connectivity offline, and lets comments reach the outbox.
//
// Runs the REAL server (startServer) against a scratch git origin/clone and
// the recording fake gh — the layer's gh boundary — so the whole route
// dispatch, session manager, connectivity seam, and outbox act together.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";

import { installFakeGh } from "./helpers/fakeGh.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import type { ConnectivityPayload, ReviewPayload, SessionPayload } from "@purr/api-types";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

/**
 * A scratch origin + clone shaped so purr accepts them as octo/smoke: the
 * bare origin lives under a `github.com/octo/smoke.git` path, which is what
 * `remoteRepoOf`'s URL parse keys on, while stays plain-filesystem fetchable.
 */
const makeScratchRepos = (root: string): { cloneDir: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    // A fresh clone of an empty repo warns on stderr; irrelevant here.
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

/** The `gh pr view --json <PR_FIELDS>` answer for the scratch PR. */
const prJson = (headOid: string): string =>
  JSON.stringify({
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
  });

const NETWORK_STDERR = "dial tcp: lookup api.github.com: no such host";

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses, mirroring the client's `api<T>`
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

void test("refresh during undetected connectivity loss keeps the session; comments still outbox", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "purr-offline-refresh-"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  // A saved session records the clone, so resolveRepoDir picks it (the test
  // process's own cwd is purr's repo, which is not octo/smoke).
  writeFileSync(
    join(stateDir, "octo__smoke__1.json"),
    JSON.stringify({ approved: {}, collapsed: [], labels: [], repoPath: cloneDir }),
  );

  const gh = installFakeGh(t);
  // The fake answers its FIFO queue by GLOBAL call index, and every session
  // build now also asks GraphQL for the viewer's last review (two calls: the
  // viewer's login, then the review) — answered with `{}`, which the
  // best-effort lookup treats as "unknown". So each payload this test drives
  // must be queued at the index the NEXT call will actually claim.
  let queued = 0;
  const queueNext = (payload: string): void => {
    const padding = Array.from({ length: Math.max(0, gh.calls().length - queued) }, () => "{}");
    gh.respond(...padding, payload);
    queued += padding.length + 1;
  };
  const server: Server = await startServer({ initial: null, port: 0, open: false });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}/api/pr/octo/smoke/1`;

  // 1. Open the session while online: one gh call (pr view).
  queueNext(prJson(headOid));
  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200);

  // 2. The network dies, but the tracker hasn't probed yet — still online.
  //    POST refresh: the rebuild's gh call fails with a network shape.
  queueNext(`!error:${NETWORK_STDERR}`);
  const refresh = await fetch(`${pr}/refresh`, { method: "POST", body: "{}" });
  assert.equal(refresh.status, 503);
  const refreshBody = await json<{ offline?: boolean }>(refresh);
  assert.equal(refreshBody.offline, true);

  // 3. The failed rebuild flipped connectivity — no waiting on the poller.
  const connectivity = await json<ConnectivityPayload>(await fetch(`${base}/api/connectivity`));
  assert.equal(connectivity.online, false);

  // 4. The OLD session still serves — the PR is not stranded.
  const session = await fetch(`${pr}/session`);
  assert.equal(session.status, 200);
  const sessionBody = await json<SessionPayload>(session);
  assert.equal(sessionBody.pr.number, 1);

  // 5. Comments still reach the outbox (this returned 503 pre-fix).
  const comment = await fetch(`${pr}/review/comments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "file.txt", line: 1, side: "RIGHT", body: "queued offline" }),
  });
  assert.equal(comment.status, 200);
  const payload = await json<ReviewPayload>(comment);
  assert.equal(payload.offline, true);
  assert.equal(payload.threads.length, 1);
  assert.equal(payload.threads[0]!.comments[0]!.local, true);
  assert.equal(payload.threads[0]!.comments[0]!.body, "queued offline");
  assert.ok(existsSync(join(stateDir, "octo__smoke__1.outbox.json")), "outbox persisted");

  // 6. And a refresh once gh answers again still swaps in a fresh session.
  //    (resetForTests also clears the server's transition listener, so no
  //    outbox replay races this refresh — but if that ever changes, the
  //    content-matched rules below answer the replay's own gh calls.)
  resetConnectivity(); // stand in for the poller's reconnect probe
  queueNext(prJson(headOid));
  gh.respondWhen(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: { repository: { pullRequest: { reviews: { nodes: [{ id: "REV_1", body: "" }] } } } },
    }),
  );
  gh.respondWhen(
    "addPullRequestReviewThread",
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "PRRT_1" } } } }),
  );
  const refreshedAgain = await fetch(`${pr}/refresh`, { method: "POST", body: "{}" });
  assert.equal(refreshedAgain.status, 200);
  const refreshedBody = await json<SessionPayload>(refreshedAgain);
  assert.equal(refreshedBody.pr.title, "Smoke PR");
});
