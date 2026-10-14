// End-to-end route integration test for session & review disk caching:
//
// 1. Initial PR open builds session from gh + git and caches to disk.
// 2. Restarting the server (desktop app reopen) serves both /session and /review
//    from disk cache with ZERO network/gh calls.
// 3. POST /refresh re-fetches from GitHub and updates the disk cache.
// 4. Opening offline succeeds from disk cache.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { installFakeGh } from "./helpers/fakeGh.ts";
import { openEvents, waitForEvent } from "./helpers/sseClient.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { postJson } from "./helpers/prServer.ts";
import { startServer, type StartServerOptions } from "../src/server.ts";
import { PR_STATUS_FIELDS } from "../src/github.ts";
import { reportGhFailure, resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { resetForTests as resetViewedSync } from "../src/viewedSync.ts";
import type { ReviewPayload, SessionPayload } from "@purr/api-types";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const makeScratchRepos = (root: string): { cloneDir: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "diskcacheroute.git");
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

const prJson = (headOid: string, title = "Smoke PR"): string =>
  JSON.stringify({
    id: "PR_smoke1",
    number: 1,
    title,
    body: "",
    url: "https://github.com/octo/diskcacheroute/pull/1",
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

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses, mirroring the client's `api<T>`
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const mockGhReviewResponses = (
  fakeGh: ReturnType<typeof installFakeGh>,
  headOid: string,
  title = "Smoke PR",
): void => {
  fakeGh.respondWhen("pr view", prJson(headOid, title));
  fakeGh.respondWhen(
    "reviews(states:[PENDING]",
    JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
  );
  fakeGh.respondWhen(
    "reviewThreads(first:50",
    JSON.stringify([{ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }]),
  );
  fakeGh.respondWhen(
    "comments(first:100",
    JSON.stringify([{ data: { repository: { pullRequest: { comments: { nodes: [] } } } } }]),
  );
  fakeGh.respondWhen(
    "timelineItems(first:100",
    JSON.stringify([{ data: { repository: { pullRequest: { timelineItems: { nodes: [] } } } } }]),
  );
  fakeGh.respondWhen(
    "query ViewerLastReview",
    JSON.stringify({
      data: {
        viewer: { login: "smoke" },
        repository: { pullRequest: { reviews: { nodes: [] } } },
      },
    }),
  );
  fakeGh.respondWhen(
    "statusCheckRollup",
    JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [] } } } } }),
  );
  fakeGh.respondAlways(
    "mergeQueueEntry",
    JSON.stringify({
      data: {
        q0: {
          pullRequest: {
            isInMergeQueue: false,
            mergeQueueEntry: null,
            autoMergeRequest: null,
            baseRefName: "main",
          },
        },
      },
    }),
  );
  fakeGh.respondAlways(
    "MergeBoxQueue",
    JSON.stringify({ data: { repository: { mergeQueue: null } } }),
  );
};

const startTestServer = async (
  options: StartServerOptions = {},
): Promise<{ server: Server; url: string }> => {
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    sessionCache: true,
    ...options,
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  return { server, url: `http://127.0.0.1:${address.port}` };
};

const closeServer = async (server: Server): Promise<void> =>
  new Promise<void>((resolve) => server.close(() => resolve()));

void test("disk session cache restores session and review instantly on reopen, refreshing review in the background", async (t) => {
  const root = tmpDir(t, "purr-cache-smoke-");
  const cacheDir = join(root, "cache");
  const stateDir = join(root, "state");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PURR_STATE_DIR = stateDir;
  process.env.PURR_POLL_INTERVAL_MS = "3600000";
  t.after(() => {
    delete process.env.PURR_CACHE_DIR;
    delete process.env.PURR_STATE_DIR;
    delete process.env.PURR_POLL_INTERVAL_MS;
    resetConnectivity();
    resetViewedSync();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  const fakeGh = installFakeGh(t);

  // Setup saved session pointing to cloneDir so resolveRepoDir uses it
  const store = await import("../src/state.ts");
  store.save("octo/diskcacheroute", 1, {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
    repoPath: cloneDir,
    title: "Smoke PR",
  });

  // Respond for first open
  mockGhReviewResponses(fakeGh, headOid);

  // Run 1: first server open
  const run1 = await startTestServer();
  try {
    const res1 = await fetch(`${run1.url}/api/pr/octo/diskcacheroute/1/session`);
    assert.equal(res1.status, 200);
    const session1 = await json<SessionPayload>(res1);
    assert.equal(session1.repo, "octo/diskcacheroute");
    assert.equal(session1.head, headOid);

    const reviewRes1 = await fetch(`${run1.url}/api/pr/octo/diskcacheroute/1/review`);
    assert.equal(reviewRes1.status, 200);
    const review1 = await json<ReviewPayload>(reviewRes1);
    assert.ok(Array.isArray(review1.threads));

    // Mark file.txt as reviewed in run 1
    const markRes = await postJson(`${run1.url}/api/pr/octo/diskcacheroute/1/reviewed`, {
      path: "file.txt",
      reviewed: true,
      expectedHead: headOid,
    });
    assert.equal(markRes.status, 200);
  } finally {
    await closeServer(run1.server);
  }
  resetViewedSync();

  // Reset fakeGh recorded calls and clear queued responses.
  const callsBeforeRun2 = fakeGh.calls().length;
  // The first-seen status check observes no upstream change:
  fakeGh.respondWhen(PR_STATUS_FIELDS, prJson(headOid));
  // A payload restored from disk is suspect and refreshed in the background:
  fakeGh.respondWhen(
    "reviews(states:[PENDING]",
    JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
  );
  fakeGh.respondWhen(
    "reviewThreads(first:50",
    JSON.stringify([{ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }]),
  );
  fakeGh.respondWhen(
    "comments(first:100",
    JSON.stringify([{ data: { repository: { pullRequest: { comments: { nodes: [] } } } } }]),
  );
  fakeGh.respondWhen(
    "timelineItems(first:100",
    JSON.stringify([{ data: { repository: { pullRequest: { timelineItems: { nodes: [] } } } } }]),
  );

  // Run 2: start fresh server (simulating app relaunch)
  const run2 = await startTestServer();
  const sse = await openEvents(run2.url);

  try {
    // GET session on run2 should hit disk cache!
    const res2 = await fetch(`${run2.url}/api/pr/octo/diskcacheroute/1/session`);
    assert.equal(res2.status, 200);
    const session2 = await json<SessionPayload>(res2);
    assert.equal(session2.repo, "octo/diskcacheroute");
    assert.equal(session2.head, headOid);

    // File review state must survive server close and reopen!
    assert.equal(session2.summary.reviewed, 1, "summary must reflect reviewed file on reopen");
    assert.equal(
      session2.headFiles[0]?.reviewed,
      true,
      "headFiles must reflect reviewed state on reopen",
    );
    assert.equal(
      session2.commits[0]?.files[0]?.reviewed,
      true,
      "commitViews must reflect reviewed state on reopen",
    );

    // GET review on run2 should hit disk cache immediately!
    const reviewRes2 = await fetch(`${run2.url}/api/pr/octo/diskcacheroute/1/review`);
    assert.equal(reviewRes2.status, 200);
    const review2 = await json<ReviewPayload>(reviewRes2);
    assert.deepEqual(review2.threads, []);

    // Wait for the background refresh to complete via review-changed SSE
    await waitForEvent(sse.events, "review-changed");
    const callsDuringRun2 = fakeGh.calls().slice(callsBeforeRun2);
    const statusCalls = callsDuringRun2.filter((c) => c.some((a) => a.includes(PR_STATUS_FIELDS)));
    assert.equal(statusCalls.length, 1, "1 status check");
    const reviewCalls = callsDuringRun2.filter((c) =>
      c.some(
        (a) =>
          a.includes("reviews(states:[PENDING]") ||
          a.includes("reviewThreads(first:50") ||
          a.includes("comments(first:100") ||
          a.includes("timelineItems(first:100"),
      ),
    );
    assert.equal(reviewCalls.length, 4, "4 review refresh queries");
    const recordedDuringRun2 = fakeGh.recorded().slice(callsBeforeRun2);
    const queueCalls = recordedDuringRun2.filter((c) =>
      (c.stdin ?? "").includes("mergeQueueEntry"),
    );
    assert.equal(queueCalls.length, 1, "1 queue batch");
    const queueTargetCalls = callsDuringRun2.filter((c) =>
      c.some((a) => a.includes("MergeBoxQueue")),
    );
    assert.equal(queueTargetCalls.length, 1, "1 queue target lookup");
    assert.equal(
      callsDuringRun2.length,
      7,
      "exact total 7 gh calls: 1 status + 4 review + 1 queue batch + 1 queue target lookup",
    );
    const callsAfterRun2 = fakeGh.calls().length;

    // Now test POST /refresh on run2: user explicitly asks for refresh
    mockGhReviewResponses(fakeGh, headOid, "Smoke PR (Updated)");

    const refreshRes = await fetch(`${run2.url}/api/pr/octo/diskcacheroute/1/refresh`, {
      method: "POST",
    });
    assert.equal(refreshRes.status, 200);
    const refreshedSession = await json<SessionPayload>(refreshRes);
    assert.equal(refreshedSession.pr.title, "Smoke PR (Updated)");

    // Subsequent GET review fetches fresh
    const refreshedReviewRes = await fetch(`${run2.url}/api/pr/octo/diskcacheroute/1/review`);
    assert.equal(refreshedReviewRes.status, 200);
    assert.ok(fakeGh.calls().length > callsAfterRun2, "POST refresh made real gh calls to rebuild");
  } finally {
    sse.close();
    await closeServer(run2.server);
  }
  resetViewedSync();

  // Run 3: test offline restore from disk cache. Offline, the poller's
  // first-seen status check fails the way gh fails without a network.
  reportGhFailure(new Error("check your internet connection"));
  fakeGh.respondAlways(
    PR_STATUS_FIELDS,
    "!error:error connecting to api.github.com\ncheck your internet connection",
  );
  fakeGh.respondWhen(
    "mergeQueueEntry",
    "!error:error connecting to api.github.com\ncheck your internet connection",
  );
  const run3 = await startTestServer();

  try {
    const offlineSessionRes = await fetch(`${run3.url}/api/pr/octo/diskcacheroute/1/session`);
    assert.equal(offlineSessionRes.status, 200);
    const offlineSession = await json<SessionPayload>(offlineSessionRes);
    assert.equal(offlineSession.repo, "octo/diskcacheroute");
    assert.equal(offlineSession.pr.title, "Smoke PR (Updated)");

    const offlineReviewRes = await fetch(`${run3.url}/api/pr/octo/diskcacheroute/1/review`);
    assert.equal(offlineReviewRes.status, 200);
    const offlineReview = await json<ReviewPayload>(offlineReviewRes);
    assert.equal(offlineReview.offline, true);

    // Local git diff also works offline from the local clone!
    const diffRes = await fetch(`${run3.url}/api/pr/octo/diskcacheroute/1/diff`);
    assert.equal(diffRes.status, 200);
  } finally {
    await closeServer(run3.server);
  }
});
