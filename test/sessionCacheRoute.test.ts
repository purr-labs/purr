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

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { openEvents, waitForEvent } from "./helpers/sseClient.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { postJson } from "./helpers/prServer.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { startServer, type StartServerOptions } from "../src/server.ts";
import { PR_STATUS_FIELDS } from "../src/github.ts";
import {
  defaultConnectivity,
  reportGitHubFailure,
  resetForTests as resetConnectivity,
} from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { resetForTests as resetViewedSync } from "../src/viewedSync.ts";
import type { ReviewPayload, SessionPayload } from "@purr/api-types";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";

/** A PR's API path, named by its locator on the fake GitHub's host. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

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
  rawPrResponse({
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

const mockGhReviewResponses = (fakeGh: FakeGitHub, headOid: string, title = "Smoke PR"): void => {
  fakeGh.respondWhen("PurrPullRequest", prJson(headOid, title));
  fakeGh.respondWhen(
    "reviews(states:[PENDING]",
    JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
  );
  fakeGh.respondWhen(
    "reviewThreads(first:50",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
  );
  fakeGh.respondWhen(
    "comments(first:100",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
  );
  fakeGh.respondWhen(
    "timelineItems(first:100",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            timelineItems: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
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
  fakeGh: FakeGitHub,
  options: Partial<StartServerOptions> = {},
): Promise<{ server: Server; url: string }> => {
  const { github: optGithub, connectivity: optConn, ...rest } = options;
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    sessionCache: true,
    github: optGithub ?? fakeGh.github,
    connectivity: optConn ?? fakeGh.connectivity,
    ...rest,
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
  const fakeGh = fakeGitHub(t, { connectivity: defaultConnectivity });

  // Setup saved session pointing to cloneDir so resolveRepoDir uses it
  const store = await import("../src/state.ts");
  store.save(
    "octo/diskcacheroute",
    1,
    {
      collapsed: [],
      notes: [],
      marks: [],
      acks: [],
      repoPath: cloneDir,
      title: "Smoke PR",
    },
    "github.com",
  );

  // Respond for first open
  mockGhReviewResponses(fakeGh, headOid);

  // Run 1: first server open
  const run1 = await startTestServer(fakeGh);
  try {
    const res1 = await fetch(`${run1.url}${prRoute("octo", "diskcacheroute", 1)}/session`);
    assert.equal(res1.status, 200);
    const session1 = await json<SessionPayload>(res1);
    assert.equal(session1.repo, "octo/diskcacheroute");
    assert.equal(session1.head, headOid);

    const reviewRes1 = await fetch(`${run1.url}${prRoute("octo", "diskcacheroute", 1)}/review`);
    assert.equal(reviewRes1.status, 200);
    const review1 = await json<ReviewPayload>(reviewRes1);
    assert.ok(Array.isArray(review1.threads));

    // Mark file.txt as reviewed in run 1
    const markRes = await postJson(`${run1.url}${prRoute("octo", "diskcacheroute", 1)}/reviewed`, {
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
  const reqsBeforeRun2 = fakeGh.requests().length;
  // The first-seen status check observes no upstream change:
  fakeGh.respondWhen("PurrPullRequestStatus", prJson(headOid));
  // A payload restored from disk is suspect and refreshed in the background:
  fakeGh.respondWhen(
    "reviews(states:[PENDING]",
    JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
  );
  fakeGh.respondWhen(
    "reviewThreads(first:50",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
  );
  fakeGh.respondWhen(
    "comments(first:100",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
  );
  fakeGh.respondWhen(
    "timelineItems(first:100",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            timelineItems: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
  );

  // Run 2: start fresh server (simulating app relaunch)
  const run2 = await startTestServer(fakeGh);
  const sse = await openEvents(run2.url);

  try {
    // GET session on run2 should hit disk cache!
    const res2 = await fetch(`${run2.url}${prRoute("octo", "diskcacheroute", 1)}/session`);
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
    const reviewRes2 = await fetch(`${run2.url}${prRoute("octo", "diskcacheroute", 1)}/review`);
    assert.equal(reviewRes2.status, 200);
    const review2 = await json<ReviewPayload>(reviewRes2);
    assert.deepEqual(review2.threads, []);

    // Wait for the background refresh to complete via review-changed SSE
    await waitForEvent(sse.events, "review-changed");
    const reqsDuringRun2 = fakeGh.requests().slice(reqsBeforeRun2);
    const allDuringRun2 = reqsDuringRun2.map((r) => JSON.stringify(r.body ?? ""));
    const statusCalls = allDuringRun2.filter(
      (a) => a.includes(PR_STATUS_FIELDS) || a.includes("PurrPullRequestStatus"),
    );
    assert.equal(statusCalls.length, 1, "1 status check");
    const commitCheckCalls = allDuringRun2.filter((s) =>
      s.includes("commits(first:100,after:$endCursor)"),
    );
    assert.equal(commitCheckCalls.length, 1, "1 commit checks rollup");
    const reviewCalls = allDuringRun2.filter(
      (a) =>
        a.includes("reviews(states:[PENDING]") ||
        a.includes("reviewThreads(first:50") ||
        a.includes("comments(first:100") ||
        a.includes("timelineItems(first:100"),
    );
    assert.equal(reviewCalls.length, 4, "4 review refresh queries");
    const queueCalls = allDuringRun2.filter((s) => s.includes("mergeQueueEntry"));
    assert.equal(queueCalls.length, 1, "1 queue batch");
    const queueTargetCalls = allDuringRun2.filter((s) => s.includes("MergeBoxQueue"));
    assert.equal(queueTargetCalls.length, 1, "1 queue target lookup");
    const viewedCalls = allDuringRun2.filter((s) => s.includes("viewerViewedState"));
    assert.equal(viewedCalls.length, 1, "1 viewed import query");
    assert.equal(
      reqsDuringRun2.length,
      9,
      "exact total 9 gh calls: 1 status + 1 commit checks + 4 review + 1 queue batch + 1 queue target lookup + 1 viewed import",
    );
    const callsAfterRun2 = fakeGh.requests().length;

    // Now test POST /refresh on run2: user explicitly asks for refresh
    mockGhReviewResponses(fakeGh, headOid, "Smoke PR (Updated)");

    const refreshRes = await fetch(`${run2.url}${prRoute("octo", "diskcacheroute", 1)}/refresh`, {
      method: "POST",
    });
    assert.equal(refreshRes.status, 200);
    const refreshedSession = await json<SessionPayload>(refreshRes);
    assert.equal(refreshedSession.pr.title, "Smoke PR (Updated)");

    // Subsequent GET review fetches fresh
    const refreshedReviewRes = await fetch(
      `${run2.url}${prRoute("octo", "diskcacheroute", 1)}/review`,
    );
    assert.equal(refreshedReviewRes.status, 200);
    assert.ok(
      fakeGh.requests().length > callsAfterRun2,
      "POST refresh made real gh calls to rebuild",
    );
  } finally {
    sse.close();
    await closeServer(run2.server);
  }
  resetViewedSync();

  // Run 3: test offline restore from disk cache. Offline, the poller's
  // first-seen status check fails the way gh fails without a network.
  reportGitHubFailure(new GitHubNetworkError("check your internet connection"));
  fakeGh.respondAlways(
    "PurrPullRequestStatus",
    "!error:error connecting to api.github.com\ncheck your internet connection",
  );
  fakeGh.respondAlways(
    PR_STATUS_FIELDS,
    "!error:error connecting to api.github.com\ncheck your internet connection",
  );
  fakeGh.respondWhen(
    "mergeQueueEntry",
    "!error:error connecting to api.github.com\ncheck your internet connection",
  );
  const run3 = await startTestServer(fakeGh);

  try {
    const offlineSessionRes = await fetch(
      `${run3.url}${prRoute("octo", "diskcacheroute", 1)}/session`,
    );
    assert.equal(offlineSessionRes.status, 200);
    const offlineSession = await json<SessionPayload>(offlineSessionRes);
    assert.equal(offlineSession.repo, "octo/diskcacheroute");
    assert.equal(offlineSession.pr.title, "Smoke PR (Updated)");

    const offlineReviewRes = await fetch(
      `${run3.url}${prRoute("octo", "diskcacheroute", 1)}/review`,
    );
    assert.equal(offlineReviewRes.status, 200);
    const offlineReview = await json<ReviewPayload>(offlineReviewRes);
    assert.equal(offlineReview.offline, true);

    // Local git diff also works offline from the local clone!
    const diffRes = await fetch(`${run3.url}${prRoute("octo", "diskcacheroute", 1)}/diff`);
    assert.equal(diffRes.status, 200);
  } finally {
    await closeServer(run3.server);
  }
});
