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
import { execFileSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { startServer } from "../src/server.ts";
import { defaultConnectivity, resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { setGitLauncherForTests, GitError } from "../src/git.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import type { ConnectivityPayload, ReviewPayload, SessionPayload } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";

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
  });

const NETWORK_STDERR = "dial tcp: lookup api.github.com: no such host";

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses, mirroring the client's `api<T>`
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

void test("refresh during undetected connectivity loss keeps the session; comments still outbox", async (t) => {
  const root = tmpDir(t, "purr-offline-refresh-");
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
  writeStateFile(stateDir, "octo/smoke", 1, { collapsed: [], notes: [], repoPath: cloneDir });

  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  // The fake answers its FIFO queue by GLOBAL call index, and every session
  // build now also asks GraphQL for the viewer's last review (two calls: the
  // viewer's login, then the review) — answered with `{}`, which the
  // best-effort lookup treats as "unknown". So each payload this test drives
  // must be queued at the index the NEXT call will actually claim.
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
  const pr = `${base}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 }) })}`;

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
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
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
      data: {
        repository: {
          pullRequest: { id: "PR_smoke1", reviews: { nodes: [{ id: "REV_1", body: "" }] } },
        },
      },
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

void test("POST refresh failing on git fetch network error flips connectivity offline", async (t) => {
  const root = tmpDir(t, "purr-offline-refresh-git-");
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
  writeStateFile(stateDir, "octo/smoke", 1, { collapsed: [], notes: [], repoPath: cloneDir });

  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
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
  const pr = `${base}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 }) })}`;

  // 1. Open the session while online.
  queueNext(prJson(headOid));
  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200);
  assert.equal(defaultConnectivity.isOnline(), true);

  // 2. Intercept git fetch to simulate a DNS failure during refresh rebuild
  t.after(
    setGitLauncherForTests((baseLauncher) => ({
      ...baseLauncher,
      spawn: (args, options) => {
        if (args.includes("fetch")) {
          const child = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: () => true,
          });
          setImmediate(() => {
            child.stderr.write(
              "fatal: unable to access 'https://github.com/': Could not resolve host: github.com\n",
            );
            child.emit("close", 128, null);
          });
          // oxlint-disable-next-line no-unsafe-type-assertion
          return child as unknown as ChildProcess;
        }
        return baseLauncher.spawn(args, options);
      },
      execFile: async (args, options) => {
        if (args.includes("fetch")) {
          throw new GitError(
            args,
            128,
            "fatal: unable to access 'https://github.com/': Could not resolve host: github.com\n",
          );
        }
        return baseLauncher.execFile(args, options);
      },
    })),
  );

  // 3. POST refresh: GitHub metadata succeeds, but git fetch fails with "Could not resolve host"
  queueNext(prJson(headOid));
  const refresh = await fetch(`${pr}/refresh`, { method: "POST", body: "{}" });
  assert.equal(refresh.status, 503);
  const refreshBody = await json<{ offline?: boolean }>(refresh);
  assert.equal(refreshBody.offline, true);

  // 4. Assert isOnline() is false and indicator endpoint reports offline
  assert.equal(defaultConnectivity.isOnline(), false);
  const conn = await json<ConnectivityPayload>(await fetch(`${base}/api/connectivity`));
  assert.equal(conn.online, false);
});

const wirePage = (key: string, nodes: unknown[]): string =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: { [key]: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } },
      },
    },
  });

const wireReviewComment = (id: string, state: "SUBMITTED" | "PENDING") => ({
  id,
  databaseId: 7,
  body: `body ${id}`,
  createdAt: "2026-09-01T00:00:00Z",
  url: `https://github.com/octo/smoke/pull/1#discussion_${id}`,
  state,
  viewerCanUpdate: true,
  viewerCanDelete: false,
  author: { login: "smoke", __typename: "User", url: "https://github.com/smoke" },
  originalCommit: null,
  commit: null,
  diffHunk: "@@ -1 +1 @@",
  reactionGroups: [
    { content: "HEART", viewerHasReacted: true, reactors: { totalCount: 2 } },
    { content: "ROCKET", viewerHasReacted: false, reactors: { totalCount: 1 } },
  ],
});

void test("offline review payload is unchanged by the split", async (t) => {
  const root = tmpDir(t, "purr-offline-review-");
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
  writeStateFile(stateDir, "octo/smoke", 1, { collapsed: [], notes: [], repoPath: cloneDir });

  const gh = fakeGitHub(t);
  gh.respondAlways("PurrPullRequest", prJson(headOid));
  gh.respondAlways("PurrPullRequestStatus", prJson(headOid));
  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_smoke1", reviews: { nodes: [{ id: "PRR_1", body: "wip" }] } },
        },
      },
    }),
  );
  gh.respondAlways(
    "comments(first:100,after:$endCursor)",
    wirePage("comments", [
      {
        id: "IC_1",
        databaseId: 5,
        body: "hello",
        createdAt: "2026-09-01T00:00:00Z",
        url: "https://github.com/octo/smoke/pull/1#issuecomment-5",
        viewerCanUpdate: true,
        viewerCanDelete: true,
        author: { login: "smoke", __typename: "User", url: "https://github.com/smoke" },
        reactionGroups: [{ content: "EYES", viewerHasReacted: true, reactors: { totalCount: 3 } }],
      },
    ]),
  );
  gh.respondAlways("timelineItems(first:100", wirePage("timelineItems", []));
  gh.respondAlways(
    "reviewThreads(first:50",
    wirePage("reviewThreads", [
      {
        id: "PRRT_1",
        isResolved: false,
        isOutdated: false,
        path: "file.txt",
        subjectType: "LINE",
        line: 1,
        startLine: null,
        originalLine: 1,
        originalStartLine: null,
        diffSide: "RIGHT",
        startDiffSide: null,
        viewerCanResolve: true,
        viewerCanUnresolve: false,
        comments: {
          nodes: [wireReviewComment("PRRC_1", "SUBMITTED"), wireReviewComment("PRRC_2", "PENDING")],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    ]),
  );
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
  const pr = `http://127.0.0.1:${address.port}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 }) })}`;

  assert.equal((await fetch(`${pr}/session`)).status, 200);
  // A successful read: the answer every later offline read falls back to.
  const online = await fetch(`${pr}/review`);
  assert.equal(online.status, 200);
  const onlineBody = await json<ReviewPayload>(online);
  assert.equal(onlineBody.offline, undefined);
  assert.equal(onlineBody.threads[0]!.comments.length, 2);
  // A refresh swaps in a new session that holds no review of its own, so the
  // offline read below is served from the last successful read.
  assert.equal((await fetch(`${pr}/refresh`, { method: "POST", body: "{}" })).status, 200);

  gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  const offline = await fetch(`${pr}/review`);
  assert.equal(offline.status, 200);
  const offlineText = await offline.text();
  const expected = { ...onlineBody, offline: true };
  assert.deepEqual(JSON.parse(offlineText), expected);
  assert.equal(offlineText, JSON.stringify(expected), "same bytes, same key order");
});
