import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { openEvents, waitForEvent } from "./helpers/sseClient.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { boundOf } from "./helpers/prServer.ts";
import { pollerOf, sessionsOf, startServer, type StartServerOptions } from "../src/server.ts";
import {
  defaultConnectivity,
  reportGitHubFailure,
  reportGitHubSuccess,
  resetForTests as resetConnectivity,
} from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { resetForTests as resetViewedSync } from "../src/viewedSync.ts";
import * as sessionCache from "../src/sessionCache.ts";
import * as outbox from "../src/outbox.ts";
import type { ReviewPayload, WriteReceipt } from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";

/** A PR's API path, named by its locator on the fake GitHub's host. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

/** The fake account's signed-in principal, whose viewer file the disk cache reads. */
const principalOf = (gh: FakeGitHub) => {
  const state = gh.account.state();
  return state.kind === "signed-in" ? state.principal : null;
};

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const makeScratchRepos = (root: string): { cloneDir: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "freshness.git");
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

const prJson = (headOid: string, title = "Smoke PR", updatedAt = "2026-09-01T00:00:00Z"): string =>
  JSON.stringify({
    id: "PR_smoke1",
    number: 1,
    title,
    body: "",
    url: "https://github.com/octo/freshness/pull/1",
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
    updatedAt,
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
  });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses, mirroring the client's `api<T>`
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const emptyCommentsResponse = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
      },
    },
  },
});
const emptyTimelineResponse = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
      },
    },
  },
});
const threadsResponse = (nodes: unknown[]) =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes,
          },
        },
      },
    },
  });

const mockGhReviewResponses = (
  fakeGh: FakeGitHub,
  headOid: string,
  threads: unknown[] = [],
  title = "Smoke PR",
): void => {
  fakeGh.respondWhen("PurrPullRequest", rawPrResponse(prJson(headOid, title)));
  fakeGh.respondWhen(
    "reviews(states:[PENDING]",
    JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
  );
  fakeGh.respondWhen("reviewThreads(first:50", threadsResponse(threads));
  fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
  fakeGh.respondWhen("timelineItems(first:100", emptyTimelineResponse);
  fakeGh.respondAlways(
    "query ViewerLastReview",
    JSON.stringify({
      data: {
        viewer: { login: "smoke" },
        repository: { pullRequest: { reviews: { nodes: [] } } },
      },
    }),
  );
  fakeGh.respondAlways(
    "statusCheckRollup",
    JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [] } } } } }),
  );
  fakeGh.respondAlways("PurrPullRequestStatus", rawPrResponse(prJson(headOid, title)));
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

const makeThreadNode = (id: string, body: string) => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "file.txt",
  line: 1,
  originalLine: 1,
  startLine: null,
  originalStartLine: null,
  diffHunk: "@@ -1 +1 @@\n-base\n+changed\n",
  comments: {
    pageInfo: { hasNextPage: false, endCursor: null },
    nodes: [
      {
        id: `c_${id}`,
        databaseId: 101,
        body,
        createdAt: "2026-09-01T01:00:00Z",
        url: `https://github.com/octo/freshness/pull/1#${id}`,
        viewerCanUpdate: true,
        viewerCanDelete: true,
        author: { login: "smoke", __typename: "User" },
        reactionGroups: [],
      },
    ],
  },
});

/** The payload's read revision; every review answer carries a stamp. */
const revisionOf = (payload: ReviewPayload): number => {
  assert.ok(payload.stamp, "review payload carries a stamp");
  return payload.stamp.revision;
};

void test("a GET after the poller observed a new updatedAt serves cached payload, kicks refresh, and next GET returns new thread", async (t) => {
  const root = tmpDir(t, "purr-cache-freshness-");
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

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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

  mockGhReviewResponses(fakeGh, headOid, []);

  const run = await startTestServer(fakeGh);
  const sse = await openEvents(run.url);

  try {
    // First open: session and review
    const sessionRes = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    assert.equal(sessionRes.status, 200);

    const reviewRes1 = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(reviewRes1.status, 200);
    const review1 = await json<ReviewPayload>(reviewRes1);
    assert.equal(review1.threads.length, 0);

    const ref = { owner: "octo", repo: "freshness", number: 1 };
    const entry = sessionsOf(run.server)?.peekEntry(ref);
    assert.ok(entry, "session entry should be open");

    // The poller polls with a newer updatedAt
    const nextUpdatedAt = "2026-09-01T02:00:00Z";
    fakeGh.respondWhen(
      "PurrPullRequestStatus",
      rawPrResponse(prJson(headOid, "Smoke PR", nextUpdatedAt)),
    );

    // Drive the poll tick deterministically
    const poller = pollerOf(run.server);
    assert.ok(poller);
    await poller.pollNow(ref);

    // Wait for poller tick to mark stale and broadcast review-changed
    await waitForEvent(sse.events, "review-changed");
    assert.equal(
      entry.reviewPayloadStale,
      true,
      "poller observing new updatedAt marks entry stale",
    );

    // Prepare fakeGh response for the background refresh (a new thread added by someone else)
    const newThread = makeThreadNode("thread_new_1", "Looks good to me!");
    fakeGh.respondWhen(
      "reviews(states:[PENDING]",
      JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
    );
    fakeGh.respondWhen("reviewThreads(first:50", threadsResponse([newThread]));
    fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
    fakeGh.respondWhen("timelineItems(first:100", emptyTimelineResponse);

    // Stale GET review: returns cached payload immediately (0 threads)
    const staleGetRes = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(staleGetRes.status, 200);
    const stalePayload = await json<ReviewPayload>(staleGetRes);
    assert.equal(stalePayload.threads.length, 0, "stale GET must serve cached payload immediately");

    // Wait for background refresh to finish (review-changed broadcasted)
    await waitForEvent(sse.events, "review-changed");
    assert.equal(entry.reviewPayloadStale, false, "stale flag cleared after refresh completes");

    // Next GET review returns the newly added thread!
    const freshGetRes = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(freshGetRes.status, 200);
    const freshPayload = await json<ReviewPayload>(freshGetRes);
    assert.equal(freshPayload.threads.length, 1, "next GET after refresh returns new thread");
    assert.equal(freshPayload.threads[0]?.comments[0]?.body, "Looks good to me!");
  } finally {
    sse.close();
    await closeServer(run.server);
  }
});

void test("a payload restored from disk is served instantly and refreshed in the background", async (t) => {
  const root = tmpDir(t, "purr-cache-restore-");
  const cacheDir = join(root, "cache");
  const stateDir = join(root, "state");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    delete process.env.PURR_CACHE_DIR;
    delete process.env.PURR_STATE_DIR;
    resetConnectivity();
    resetViewedSync();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  const fakeGh = fakeGitHub(t, { connectivity: defaultConnectivity });

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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

  mockGhReviewResponses(fakeGh, headOid, []);

  // Run 1: initial open to persist to disk cache
  const run1 = await startTestServer(fakeGh);
  try {
    await fetch(`${run1.url}${prRoute("octo", "freshness", 1)}/session`);
    const r1 = await fetch(`${run1.url}${prRoute("octo", "freshness", 1)}/review`);
    const initialReview = await json<ReviewPayload>(r1);
    assert.equal(initialReview.threads.length, 0);
  } finally {
    await closeServer(run1.server);
  }
  resetViewedSync();

  // Run 2: server restart. Prepare responses for background refresh with a new comment
  const newThread = makeThreadNode("thread_reopen_1", "Comment from other user");
  fakeGh.respondWhen(
    "reviews(states:[PENDING]",
    JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
  );
  fakeGh.respondWhen("reviewThreads(first:50", threadsResponse([newThread]));
  fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
  fakeGh.respondWhen("timelineItems(first:100", emptyTimelineResponse);

  const run2 = await startTestServer(fakeGh);
  const sse = await openEvents(run2.url);

  try {
    // GET session on run2 restores from disk
    const res2 = await fetch(`${run2.url}${prRoute("octo", "freshness", 1)}/session`);
    assert.equal(res2.status, 200);

    const ref = { owner: "octo", repo: "freshness", number: 1 };
    const entry = sessionsOf(run2.server)?.peekEntry(ref);
    assert.ok(entry, "session entry exists");
    assert.equal(entry.reviewPayloadStale, true, "payload restored from disk must be marked stale");

    // GET review: served instantly from disk cache (0 threads)
    const reviewRes2 = await fetch(`${run2.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(reviewRes2.status, 200);
    const review2 = await json<ReviewPayload>(reviewRes2);
    assert.equal(review2.threads.length, 0, "served immediately from disk");

    // Wait for background refresh to finish
    await waitForEvent(sse.events, "review-changed");
    assert.equal(entry.reviewPayloadStale, false, "stale flag cleared after refresh");

    // Next GET review returns refreshed data
    const reviewRes3 = await fetch(`${run2.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(reviewRes3.status, 200);
    const review3 = await json<ReviewPayload>(reviewRes3);
    assert.equal(review3.threads.length, 1);
    assert.equal(review3.threads[0]?.comments[0]?.body, "Comment from other user");
  } finally {
    sse.close();
    await fakeGh.idle();
    await closeServer(run2.server);
  }
});

void test("review-changed is broadcast after the refresh", async (t) => {
  const root = tmpDir(t, "purr-cache-broadcast-");
  const cacheDir = join(root, "cache");
  const stateDir = join(root, "state");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    delete process.env.PURR_CACHE_DIR;
    delete process.env.PURR_STATE_DIR;
    resetConnectivity();
    resetViewedSync();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  const fakeGh = fakeGitHub(t, { connectivity: defaultConnectivity });

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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

  mockGhReviewResponses(fakeGh, headOid, []);

  const run = await startTestServer(fakeGh);
  const sse = await openEvents(run.url);

  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);

    const ref = { owner: "octo", repo: "freshness", number: 1 };
    const entry = sessionsOf(run.server)?.peekEntry(ref);
    assert.ok(entry);

    // Manually mark stale to trigger background refresh on next GET
    entry.reviewPayloadStale = true;

    fakeGh.respondWhen(
      "reviews(states:[PENDING]",
      JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
    );
    fakeGh.respondWhen("reviewThreads(first:50", threadsResponse([]));
    fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
    fakeGh.respondWhen("timelineItems(first:100", emptyTimelineResponse);

    const res = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(res.status, 200);

    const evt = await waitForEvent(sse.events, "review-changed");
    assert.deepEqual(evt.data, {
      locator: builtLocator("github.com", { owner: "octo", repo: "freshness", number: 1 }),
    });
  } finally {
    sse.close();
    await closeServer(run.server);
  }
});

void test("concurrent stale GETs start only one refresh", async (t) => {
  const root = tmpDir(t, "purr-cache-concurrent-");
  const cacheDir = join(root, "cache");
  const stateDir = join(root, "state");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    delete process.env.PURR_CACHE_DIR;
    delete process.env.PURR_STATE_DIR;
    resetConnectivity();
    resetViewedSync();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  const fakeGh = fakeGitHub(t, { connectivity: defaultConnectivity });

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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

  mockGhReviewResponses(fakeGh, headOid, []);

  const run = await startTestServer(fakeGh);
  const sse = await openEvents(run.url);

  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);

    const ref = { owner: "octo", repo: "freshness", number: 1 };
    const entry = sessionsOf(run.server)?.peekEntry(ref);
    assert.ok(entry);
    entry.reviewPayloadStale = true;

    const reqsBeforeConcurrent = fakeGh.requests().length;

    fakeGh.respondWhen(
      "reviews(states:[PENDING]",
      JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
    );
    fakeGh.respondWhen("reviewThreads(first:50", threadsResponse([]));
    fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
    fakeGh.respondWhen("timelineItems(first:100", emptyTimelineResponse);

    const results = await Promise.all([
      fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`),
      fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`),
      fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`),
      fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`),
    ]);

    for (const r of results) {
      assert.equal(r.status, 200);
    }

    await waitForEvent(sse.events, "review-changed");
    assert.equal(entry.reviewPayloadStale, false);

    const reqsMade = fakeGh.requests().slice(reqsBeforeConcurrent);
    const allMade = reqsMade.map((r) => JSON.stringify(r.body ?? ""));
    const pendingCalls = allMade.filter((s) => s.includes("reviews(states:[PENDING]"));
    assert.equal(
      pendingCalls.length,
      1,
      "exactly one background refresh occurred across concurrent GETs",
    );
  } finally {
    sse.close();
    await closeServer(run.server);
  }
});

void test("stale-flag race: marking stale during an in-flight refresh keeps the entry stale and next GET refreshes again", async (t) => {
  const root = tmpDir(t, "purr-cache-race-");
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

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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

  mockGhReviewResponses(fakeGh, headOid, []);

  const run = await startTestServer(fakeGh);
  const sse = await openEvents(run.url);

  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);

    const ref = { owner: "octo", repo: "freshness", number: 1 };
    const entry = sessionsOf(run.server)?.peekEntry(ref);
    assert.ok(entry);

    entry.reviewPayloadStale = true;
    entry.reviewStaleGen = 1;

    const thread1 = makeThreadNode("t1", "first refresh thread");
    const gate = fakeGh.respondWhenGated("reviewThreads(first:50", threadsResponse([thread1]));
    fakeGh.respondWhen(
      "reviews(states:[PENDING]",
      JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
    );
    fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
    fakeGh.respondWhen("timelineItems(first:100", emptyTimelineResponse);

    const r1 = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(r1.status, 200);

    await gate.reached();

    const newerUpdatedAt = "2026-09-01T04:00:00Z";
    fakeGh.respondWhen(
      "PurrPullRequestStatus",
      rawPrResponse(prJson(headOid, "Smoke PR", newerUpdatedAt)),
    );

    const poller = pollerOf(run.server);
    assert.ok(poller);
    await poller.pollNow(ref);

    // Verify that the poller incremented reviewStaleGen
    assert.ok(entry.reviewStaleGen > 1, "reviewStaleGen must have incremented");

    // Consume the event from the poller's onDiff
    await waitForEvent(sse.events, "review-changed");

    gate.release();

    // First refresh finishes: despite entry remaining stale, it broadcasts review-changed
    const firstRefreshEvt = await waitForEvent(sse.events, "review-changed");
    assert.deepEqual(
      firstRefreshEvt.data,
      { locator: builtLocator("github.com", { owner: "octo", repo: "freshness", number: 1 }) },
      "first refresh must broadcast review-changed upon completion",
    );

    assert.equal(
      entry.reviewPayloadStale,
      true,
      "entry must still be stale after refresh completed because another update intervened",
    );

    const thread2 = makeThreadNode("t2", "second refresh thread");
    fakeGh.respondWhen(
      "reviews(states:[PENDING]",
      JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
    );
    fakeGh.respondWhen("reviewThreads(first:50", threadsResponse([thread1, thread2]));
    fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
    fakeGh.respondWhen("timelineItems(first:100", emptyTimelineResponse);

    const r2 = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(r2.status, 200);

    await waitForEvent(sse.events, "review-changed");
    assert.equal(
      entry.reviewPayloadStale,
      false,
      "entry is not stale after second refresh completes",
    );

    const r3 = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(r3.status, 200);
    const p3 = await json<ReviewPayload>(r3);
    assert.equal(p3.threads.length, 2, "second refresh successfully brought in the newer comment");
    assert.equal(entry.reviewPayloadStale, false, "entry remains not stale");
  } finally {
    sse.close();
    await closeServer(run.server);
  }
});

void test("own write not reverted by older background refresh: latest-started read wins", async (t) => {
  const root = tmpDir(t, "purr-cache-write-revert-");
  const cacheDir = join(root, "cache");
  const stateDir = join(root, "state");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    delete process.env.PURR_CACHE_DIR;
    delete process.env.PURR_STATE_DIR;
    resetConnectivity();
    resetViewedSync();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  const fakeGh = fakeGitHub(t, { connectivity: defaultConnectivity });

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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

  const originalThread = makeThreadNode("t1", "original comment text");
  mockGhReviewResponses(fakeGh, headOid, [originalThread]);

  const run = await startTestServer(fakeGh);
  const sse = await openEvents(run.url);

  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    const r0 = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    const p0 = await json<ReviewPayload>(r0);
    assert.ok(Number.isSafeInteger(revisionOf(p0)));
    assert.equal(p0.threads[0]?.comments[0]?.body, "original comment text");

    const ref = { owner: "octo", repo: "freshness", number: 1 };
    const entry = sessionsOf(run.server)?.peekEntry(ref);
    assert.ok(entry);

    entry.reviewPayloadStale = true;

    // Background refresh starts (readSeq 1), gated on reviewThreads
    const gate = fakeGh.respondWhenGated(
      "reviewThreads(first:50",
      threadsResponse([originalThread]),
    );
    fakeGh.respondWhen(
      "reviews(states:[PENDING]",
      JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
    );
    fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
    fakeGh.respondWhen("timelineItems(first:100", emptyTimelineResponse);

    // Start background refresh
    const r1 = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(r1.status, 200);

    // Wait until the background refresh is paused in flight
    await gate.reached();

    // While gated, user edits the comment (readSeq 2)
    const editedThread = makeThreadNode("t1", "edited comment text");
    fakeGh.respondWhen(
      "updatePullRequestReviewComment",
      JSON.stringify({
        data: {
          updatePullRequestReviewComment: { pullRequestReviewComment: { id: "c_t1" } },
        },
      }),
    );
    fakeGh.respondWhen("PurrPullRequestStatus", rawPrResponse(prJson(headOid)));
    fakeGh.respondWhen(
      "reviews(states:[PENDING]",
      JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
    );
    fakeGh.respondWhen("reviewThreads(first:50", threadsResponse([editedThread]));
    fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
    fakeGh.respondWhen("timelineItems(first:100", emptyTimelineResponse);

    const patchRes = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review/comments`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-purr-account": fakeGh.account.revision() },
      body: JSON.stringify({ id: "c_t1", body: "edited comment text" }),
    });
    if (patchRes.status !== 200) {
      console.error("PATCH ERROR:", patchRes.status, await patchRes.text());
    }
    assert.equal(patchRes.status, 200);
    const patchPayload = await json<ReviewPayload>(patchRes);
    assert.ok(revisionOf(patchPayload) > revisionOf(p0));
    assert.equal(patchPayload.threads[0]?.comments[0]?.body, "edited comment text");

    // Release the older background refresh
    gate.release();

    // Wait for background refresh to complete and broadcast
    await waitForEvent(sse.events, "review-changed");

    // The older background refresh must NOT have overwritten the edited text!
    assert.equal(
      entry.reviewPayload?.threads[0]?.comments[0]?.body,
      "edited comment text",
      "entry.reviewPayload must retain the post-edit body",
    );

    const diskCached = sessionCache.loadReviewPayload(ref, principalOf(fakeGh), "github.com");
    assert.equal(
      diskCached?.threads[0]?.comments[0]?.body,
      "edited comment text",
      "disk cache must retain the post-edit body",
    );

    const getRes = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(getRes.status, 200);
    const getPayload = await json<ReviewPayload>(getRes);
    assert.ok(revisionOf(getPayload) >= revisionOf(patchPayload));
    assert.equal(
      getPayload.threads[0]?.comments[0]?.body,
      "edited comment text",
      "GET review serves edited text",
    );
    reportGitHubFailure(new GitHubNetworkError("offline"));
    const queuedResponse = await fetch(
      `${run.url}${prRoute("octo", "freshness", 1)}/review/conversation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-purr-account": fakeGh.account.revision(),
        },
        body: JSON.stringify({ body: "queued after the edit" }),
      },
    );
    assert.equal(queuedResponse.status, 200);
    const queued = await json<ReviewPayload>(queuedResponse);
    assert.ok(revisionOf(queued) >= revisionOf(patchPayload));
    assert.equal(queued.threads[0]?.comments[0]?.body, "edited comment text");
    assert.ok(queued.conversation.some((comment) => comment.body === "queued after the edit"));
    const offlineGet = await json<ReviewPayload>(
      await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review?refresh=1`),
    );
    assert.equal(offlineGet.threads[0]?.comments[0]?.body, "edited comment text");
    assert.deepEqual(offlineGet.stamp, queued.stamp);
    // A cold entry falls back to the separately retained adopted answer.
    entry.reviewPayload = undefined;
    const cold = await json<ReviewPayload>(
      await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review?refresh=1`),
    );
    assert.equal(cold.threads[0]?.comments[0]?.body, "edited comment text");
    assert.deepEqual(cold.stamp, queued.stamp);
    assert.ok(cold.conversation.some((comment) => comment.body === "queued after the edit"));
  } finally {
    sse.close();
    await closeServer(run.server);
  }
});

void test("a review read started before a write cannot claim its revision", async (t) => {
  const root = tmpDir(t, "purr-cache-write-revert-");
  const cacheDir = join(root, "cache");
  const stateDir = join(root, "state");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    delete process.env.PURR_CACHE_DIR;
    delete process.env.PURR_STATE_DIR;
    resetConnectivity();
    resetViewedSync();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  const fakeGh = fakeGitHub(t, { connectivity: defaultConnectivity });

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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

  const originalThread = makeThreadNode("t1", "original comment text");
  mockGhReviewResponses(fakeGh, headOid, [originalThread]);

  const run = await startTestServer(fakeGh);

  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    const r0 = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    const p0 = await json<ReviewPayload>(r0);
    assert.ok(Number.isSafeInteger(revisionOf(p0)));
    assert.equal(p0.threads[0]?.comments[0]?.body, "original comment text");

    const ref = { owner: "octo", repo: "freshness", number: 1 };
    const entry = sessionsOf(run.server)?.peekEntry(ref);
    assert.ok(entry);

    // Background refresh starts (readSeq 1), gated on reviewThreads
    const gate = fakeGh.respondWhenGated(
      "reviewThreads(first:50",
      threadsResponse([originalThread]),
    );
    fakeGh.respondWhen(
      "reviews(states:[PENDING]",
      JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
    );
    fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
    fakeGh.respondWhen("timelineItems(first:100", emptyTimelineResponse);

    // Force a read to start before the write and complete afterward.
    const oldRead = fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review?refresh=1`);

    // Wait until the background refresh is paused in flight
    await gate.reached();

    // While gated, user edits the comment (readSeq 2)
    const editedThread = makeThreadNode("t1", "edited comment text");
    fakeGh.respondWhen(
      "updatePullRequestReviewComment",
      JSON.stringify({
        data: {
          updatePullRequestReviewComment: { pullRequestReviewComment: { id: "c_t1" } },
        },
      }),
    );
    fakeGh.respondWhen("PurrPullRequestStatus", rawPrResponse(prJson(headOid)));
    fakeGh.respondWhen(
      "reviews(states:[PENDING]",
      JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
    );
    fakeGh.respondWhen("reviewThreads(first:50", threadsResponse([editedThread]));
    fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
    fakeGh.respondWhen("timelineItems(first:100", emptyTimelineResponse);

    const patchRes = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review/comments`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-purr-account": fakeGh.account.revision() },
      body: JSON.stringify({ id: "c_t1", body: "edited comment text" }),
    });
    if (patchRes.status !== 200) {
      console.error("PATCH ERROR:", patchRes.status, await patchRes.text());
    }
    assert.equal(patchRes.status, 200);
    const patchPayload = await json<ReviewPayload>(patchRes);
    assert.ok(revisionOf(patchPayload) > revisionOf(p0));
    assert.equal(patchPayload.threads[0]?.comments[0]?.body, "edited comment text");

    // Release the older background refresh
    gate.release();

    const oldResponse = await oldRead;
    assert.equal(oldResponse.status, 200);
    const oldPayload = await json<ReviewPayload>(oldResponse);
    assert.ok(revisionOf(oldPayload) < revisionOf(patchPayload));

    // The older background refresh must NOT have overwritten the edited text!
    assert.equal(
      entry.reviewPayload?.threads[0]?.comments[0]?.body,
      "edited comment text",
      "entry.reviewPayload must retain the post-edit body",
    );

    const diskCached = sessionCache.loadReviewPayload(ref, principalOf(fakeGh), "github.com");
    assert.equal(
      diskCached?.threads[0]?.comments[0]?.body,
      "edited comment text",
      "disk cache must retain the post-edit body",
    );

    const getRes = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(getRes.status, 200);
    const getPayload = await json<ReviewPayload>(getRes);
    assert.ok(revisionOf(getPayload) >= revisionOf(patchPayload));
    assert.equal(
      getPayload.threads[0]?.comments[0]?.body,
      "edited comment text",
      "GET review serves edited text",
    );
  } finally {
    await closeServer(run.server);
  }
});

void test("checks-only poller tick does not mark review payload stale or broadcast review-changed", async (t) => {
  const root = tmpDir(t, "purr-cache-checks-only-");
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

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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

  const initialUpdatedAt = "2026-09-01T00:00:00Z";
  mockGhReviewResponses(fakeGh, headOid, [], "Smoke PR");

  const run = await startTestServer(fakeGh);
  const sse = await openEvents(run.url);

  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);

    const ref = { owner: "octo", repo: "freshness", number: 1 };
    const entry = sessionsOf(run.server)?.peekEntry(ref);
    assert.ok(entry);
    assert.equal(entry.reviewPayloadStale, false);

    // Next poller observation has identical updatedAt, but checks changed
    const checksPayload = JSON.parse(prJson(headOid, "Smoke PR", initialUpdatedAt));
    checksPayload.statusCheckRollup = [
      {
        __typename: "CheckRun",
        id: "cr_1",
        name: "ci",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        workflowName: "CI",
      },
    ];
    fakeGh.respondWhen("PurrPullRequestStatus", rawPrResponse(checksPayload));

    // Drive the poll tick deterministically
    const poller = pollerOf(run.server);
    assert.ok(poller);
    await poller.pollNow(ref);

    // Wait for check-annotations-updated event to confirm the tick processed
    await waitForEvent(sse.events, "check-annotations-updated");

    // Entry must NOT be marked stale
    assert.equal(
      entry.reviewPayloadStale,
      false,
      "checks-only update must not mark reviewPayloadStale",
    );

    // SSE must not have received review-changed
    const reviewChangedEvents = sse.events.filter((e) => e.name === "review-changed");
    assert.equal(
      reviewChangedEvents.length,
      0,
      "checks-only update must not broadcast review-changed",
    );
  } finally {
    sse.close();
    await closeServer(run.server);
  }
});

void test("offline: background refresh does not run offline, and refresh after reconnect works", async (t) => {
  const root = tmpDir(t, "purr-cache-offline-bg-");
  const cacheDir = join(root, "cache");
  const stateDir = join(root, "state");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    delete process.env.PURR_CACHE_DIR;
    delete process.env.PURR_STATE_DIR;
    resetConnectivity();
    resetViewedSync();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  const fakeGh = fakeGitHub(t, { connectivity: defaultConnectivity });

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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

  mockGhReviewResponses(fakeGh, headOid, []);

  const run = await startTestServer(fakeGh);

  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);

    const ref = { owner: "octo", repo: "freshness", number: 1 };
    const entry = sessionsOf(run.server)?.peekEntry(ref);
    assert.ok(entry);

    entry.reviewPayloadStale = true;

    reportGitHubFailure(new GitHubNetworkError("check your internet connection"));

    const reqsBeforeOfflineGet = fakeGh.requests().length;

    const offlineGet = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(offlineGet.status, 200);
    const offlinePayload = await json<ReviewPayload>(offlineGet);
    assert.equal(offlinePayload.offline, true);

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(entry.reviewPayloadStale, true, "stale flag must remain true while offline");
    assert.equal(
      fakeGh.requests().length,
      reqsBeforeOfflineGet,
      "no background refresh gh calls spawned while offline",
    );

    reportGitHubSuccess();

    const reconnectedThread = makeThreadNode("t_reconnected", "after reconnect comment");
    fakeGh.respondWhen(
      "reviews(states:[PENDING]",
      JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
    );
    fakeGh.respondWhen("reviewThreads(first:50", threadsResponse([reconnectedThread]));
    fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
    fakeGh.respondWhen("timelineItems(first:100", emptyTimelineResponse);

    const getAfterReconnect = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(getAfterReconnect.status, 200);

    await new Promise<void>((resolve, reject) => {
      const start = Date.now();
      const interval = setInterval(() => {
        if (!entry.reviewPayloadStale) {
          clearInterval(interval);
          resolve();
        } else if (Date.now() - start > 3000) {
          clearInterval(interval);
          reject(new Error("Timed out waiting for refresh after reconnect to complete"));
        }
      }, 20);
    });

    const finalGet = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(finalGet.status, 200);
    const finalPayload = await json<ReviewPayload>(finalGet);
    assert.equal(finalPayload.threads.length, 1);
    assert.equal(finalPayload.threads[0]?.comments[0]?.body, "after reconnect comment");
  } finally {
    await closeServer(run.server);
  }
});

void test("offline: updateReviewPayload does not clear stale flag when payload is an offline fallback", async (t) => {
  const root = tmpDir(t, "purr-cache-offline-update-");
  const cacheDir = join(root, "cache");
  const stateDir = join(root, "state");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    delete process.env.PURR_CACHE_DIR;
    delete process.env.PURR_STATE_DIR;
    resetConnectivity();
    resetViewedSync();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  const fakeGh = fakeGitHub(t, { connectivity: defaultConnectivity });

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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

  mockGhReviewResponses(fakeGh, headOid, []);

  const run = await startTestServer(fakeGh);

  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);

    const ref = { owner: "octo", repo: "freshness", number: 1 };
    const entry = sessionsOf(run.server)?.peekEntry(ref);
    assert.ok(entry);
    entry.reviewPayloadStale = true;

    reportGitHubFailure(new GitHubNetworkError("check your internet connection"));

    const forcedGet = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review?refresh=1`);
    assert.equal(forcedGet.status, 200);
    const payload = await json<ReviewPayload>(forcedGet);
    assert.equal(payload.offline, true);

    assert.equal(
      entry.reviewPayloadStale,
      true,
      "updateReviewPayload must not clear stale flag for offline fallback",
    );
  } finally {
    await closeServer(run.server);
  }
});

void test("offline: offline local-comment PATCH does not overwrite cached payload or disk cache with offline: true", async (t) => {
  const root = tmpDir(t, "purr-cache-offline-patch-");
  const cacheDir = join(root, "cache");
  const stateDir = join(root, "state");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    delete process.env.PURR_CACHE_DIR;
    delete process.env.PURR_STATE_DIR;
    resetConnectivity();
    resetViewedSync();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  const fakeGh = fakeGitHub(t, { connectivity: defaultConnectivity });

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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

  mockGhReviewResponses(fakeGh, headOid, []);

  const run = await startTestServer(fakeGh);

  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);

    const ref = { owner: "octo", repo: "freshness", number: 1 };
    const entry = sessionsOf(run.server)?.peekEntry(ref);
    assert.ok(entry);
    assert.ok(entry.reviewPayload);
    assert.equal(entry.reviewPayload.offline, undefined);

    const acctState = fakeGh.account.state();
    const localEntryOwner = acctState.kind === "signed-in" ? acctState.principal : undefined;
    const localEntry = outbox.addEntry(
      "octo/freshness",
      1,
      "PR_smoke1",
      {
        kind: "conversation",
        body: "initial local body",
      },
      localEntryOwner,
      stateDir,
    );
    const localId = outbox.toLocalId(localEntry.id);

    reportGitHubFailure(new GitHubNetworkError("check your internet connection"));

    const patchRes = await fetch(
      `${run.url}${prRoute("octo", "freshness", 1)}/review/conversation`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "x-purr-account": fakeGh.account.revision(),
        },
        body: JSON.stringify({ id: localId, body: "edited local body" }),
      },
    );
    assert.equal(patchRes.status, 200);
    const patchPayload = await json<ReviewPayload>(patchRes);
    assert.equal(patchPayload.offline, true, "PATCH response indicates offline");
    assert.equal(patchPayload.receipt?.queued, true);
    assert.equal(
      patchPayload.conversation.find((item) => item.id === localId)?.body,
      "edited local body",
    );
    assert.deepEqual(patchPayload.stamp, entry.reviewPayload.stamp);
    const another = outbox.addEntry(
      "octo/freshness",
      1,
      "PR_smoke1",
      { kind: "conversation", body: "delete me" },
      localEntryOwner,
      stateDir,
    );
    const deletedId = outbox.toLocalId(another.id);
    const deleteResponse = await fetch(
      `${run.url}${prRoute("octo", "freshness", 1)}/review/conversation`,
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "x-purr-account": fakeGh.account.revision(),
        },
        body: JSON.stringify({ id: deletedId }),
      },
    );
    assert.equal(deleteResponse.status, 200);
    const deleted = await json<ReviewPayload>(deleteResponse);
    assert.equal(deleted.receipt?.queued, true);
    assert.equal(
      deleted.conversation.some((item) => item.id === deletedId),
      false,
    );
    assert.deepEqual(deleted.stamp, entry.reviewPayload.stamp);
    const afterDelete = await json<ReviewPayload>(
      await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`),
    );
    assert.equal(
      afterDelete.conversation.some((item) => item.id === deletedId),
      false,
    );

    assert.equal(
      entry.reviewPayload.offline,
      undefined,
      "entry.reviewPayload must not have offline: true baked in",
    );

    const diskCached = sessionCache.loadReviewPayload(ref, principalOf(fakeGh), "github.com");
    assert.ok(diskCached);
    assert.equal(diskCached.offline, undefined, "disk cache must not have offline: true baked in");

    // Holds the reconnect replay in flight so GET /review races the pending mutation.
    const gate = fakeGh.respondWhenGated("addComment", "{}");
    reportGitHubSuccess();

    const getRes = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(getRes.status, 200);
    const getPayload = await json<ReviewPayload>(getRes);
    assert.equal(getPayload.offline, undefined, "GET review after reconnect is not offline");
    const edited = getPayload.conversation.find((c) => c.id === localId);
    assert.equal(edited?.body, "edited local body");
    gate.release();
    await fakeGh.idle();
  } finally {
    await closeServer(run.server);
  }
});

void test("a timeline failure yields timelineError with clean message and keeps the rest of the payload (7b)", async (t) => {
  const root = tmpDir(t, "purr-cache-timeline-err-");
  const cacheDir = join(root, "cache");
  const stateDir = join(root, "state");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    delete process.env.PURR_CACHE_DIR;
    delete process.env.PURR_STATE_DIR;
    resetConnectivity();
    resetViewedSync();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  const fakeGh = fakeGitHub(t, { connectivity: defaultConnectivity });

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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

  const existingThread = makeThreadNode("thread_1", "an existing thread");

  fakeGh.respondWhen("PurrPullRequest", rawPrResponse(prJson(headOid)));
  fakeGh.respondWhen(
    "reviews(states:[PENDING]",
    JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
  );
  fakeGh.respondWhen("reviewThreads(first:50", threadsResponse([existingThread]));
  fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
  // Realistic GraphQL failure response
  fakeGh.respondWhen("timelineItems(first:100", {
    status: 200,
    body: {
      errors: [
        {
          message: "Field 'timelineItems' doesn't exist on type 'PullRequest'",
        },
      ],
    },
  });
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
    JSON.stringify({ data: { repository: { commits: { nodes: [] } } } }),
  );

  const run = await startTestServer(fakeGh);

  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);

    const reviewRes = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review?refresh=1`);
    assert.equal(reviewRes.status, 200);
    const payload = await json<ReviewPayload>(reviewRes);

    assert.equal(payload.threads.length, 1, "threads must be preserved despite timeline failure");
    assert.equal(payload.timeline.length, 0, "timeline should be empty array");
    assert.ok(payload.timelineError, "timelineError must be present");
    assert.equal(
      payload.timelineError,
      "Field 'timelineItems' doesn't exist on type 'PullRequest'",
      "timelineError must be cleaned of Command failed framing and GraphQL query text",
    );
  } finally {
    await closeServer(run.server);
  }
});

void test("background review refresh does not publish an answer that stopped being current", async (t) => {
  const root = tmpDir(t, "purr-test-bg-publish-");
  const { cloneDir, headOid } = makeScratchRepos(root);
  const fakeGh = fakeGitHub(t);

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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

  mockGhReviewResponses(fakeGh, headOid, []);

  const run = await startTestServer(fakeGh);
  const sse = await openEvents(run.url);

  try {
    const sessionRes = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    assert.equal(sessionRes.status, 200);

    const initialReview = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(initialReview.status, 200);

    const ref = { owner: "octo", repo: "freshness", number: 1 };
    const entry = sessionsOf(run.server)?.peekEntry(ref);
    assert.ok(entry, "session entry should be open");

    // Mark review payload stale so background refresh triggers on next GET
    entry.reviewPayloadStale = true;

    // Gate the background refresh's reviewThreads query
    const gate = fakeGh.respondWhenGated("reviewThreads(first:50", threadsResponse([]));
    fakeGh.respondWhen(
      "reviews(states:[PENDING]",
      JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
    );
    fakeGh.respondWhen("comments(first:100", emptyCommentsResponse);
    fakeGh.respondWhen("timelineItems(first:100", emptyTimelineResponse);

    // Drain existing SSE events
    sse.events.length = 0;

    // Trigger background refresh by GET
    const r1 = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`);
    assert.equal(r1.status, 200);

    // Wait until background refresh reaches the gate
    await gate.reached();

    // Account changes while background refresh is in flight
    await fakeGh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
    fakeGh.account.advance(60_000);
    await fakeGh.account.lease();

    // Release the gate
    gate.release();

    // Wait briefly for background promise to settle
    await new Promise((resolve) => setTimeout(resolve, 150));

    // The answer was from the older account generation, so it must NOT publish review-changed!
    const reviewChangedEvents = sse.events.filter((e) => e.name === "review-changed");
    assert.equal(
      reviewChangedEvents.length,
      0,
      "must not publish review-changed when answer is not current",
    );
  } finally {
    sse.close();
    await closeServer(run.server);
  }
});

void test("reaction acknowledgement survives an unavailable reread and a later read includes it", async (t) => {
  const root = tmpDir(t, "purr-reaction-stamp-");
  const cacheDir = join(root, "cache");
  const stateDir = join(root, "state");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    delete process.env.PURR_CACHE_DIR;
    delete process.env.PURR_STATE_DIR;
    resetConnectivity();
    resetViewedSync();
  });
  const { cloneDir, headOid } = makeScratchRepos(root);
  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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
  mockGhReviewResponses(gh, headOid, []);
  gh.github.addReaction = async () => {};
  const run = await startTestServer(gh);
  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    const before = await json<ReviewPayload>(
      await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`),
    );
    assert.ok(before.stamp);
    const originalRead = gh.github.listReviewThreads;
    gh.github.listReviewThreads = async () => {
      throw new Error("read unavailable");
    };
    const response = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review/reactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-purr-account": gh.account.revision() },
      body: JSON.stringify({ subjectId: "C", content: "HEART", remove: false }),
    });
    assert.equal(response.status, 200);
    const ack = (await json<{ receipt: WriteReceipt }>(response)).receipt.ack;
    assert.ok(ack);
    assert.equal(ack.epoch, before.stamp.epoch);
    assert.ok(ack.revision > before.stamp.revision);
    mockGhReviewResponses(gh, headOid, []);
    const failedRead = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review?refresh=1`);
    assert.equal(failedRead.status, 500);
    reportGitHubFailure(new GitHubNetworkError("offline"));
    const queuedResponse = await fetch(
      `${run.url}${prRoute("octo", "freshness", 1)}/review/conversation`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-purr-account": gh.account.revision() },
        body: JSON.stringify({ body: "queued offline" }),
      },
    );
    assert.equal(queuedResponse.status, 200);
    const queued = await json<ReviewPayload>(queuedResponse);
    assert.equal(queued.receipt?.queued, true);
    const queuedComment = queued.conversation.find((item) => item.body === "queued offline");
    assert.ok(queuedComment);
    assert.deepEqual(queued.stamp, before.stamp);
    const cached = await json<ReviewPayload>(
      await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`),
    );
    assert.deepEqual(cached.stamp, before.stamp);
    assert.ok(cached.conversation.some((item) => item.id === queuedComment.id));
    gh.github.listReviewThreads = originalRead;
    mockGhReviewResponses(gh, headOid, []);
    reportGitHubSuccess();
    const afterResponse = await fetch(
      `${run.url}${prRoute("octo", "freshness", 1)}/review?refresh=1`,
    );
    assert.equal(afterResponse.status, 200, await afterResponse.clone().text());
    const after = await json<ReviewPayload>(afterResponse);
    assert.ok(after.stamp);
    assert.equal(after.stamp.epoch, ack.epoch);
    assert.ok(after.stamp.revision >= ack.revision);
  } finally {
    await closeServer(run.server);
  }
});

void test("a successful resolve returns an acknowledgement even if its reread fails", async (t) => {
  const root = tmpDir(t, "purr-resolve-stamp-");
  const cacheDir = join(root, "cache");
  const stateDir = join(root, "state");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    delete process.env.PURR_CACHE_DIR;
    delete process.env.PURR_STATE_DIR;
    resetConnectivity();
    resetViewedSync();
  });
  const { cloneDir, headOid } = makeScratchRepos(root);
  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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
  mockGhReviewResponses(gh, headOid, [makeThreadNode("t1", "body")]);
  const run = await startTestServer(gh);
  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    const before = await json<ReviewPayload>(
      await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`),
    );
    assert.ok(before.stamp);
    const manager = sessionsOf(run.server)!;
    const ref = { owner: "octo", repo: "freshness", number: 1 };
    manager.drop(ref);
    const restored = await manager.open(ref, boundOf(run.server, ref));
    assert.equal(restored.reviewEpoch, before.stamp.epoch);
    assert.deepEqual(restored.reviewPayload?.stamp, before.stamp);
    restored.reviewPayload = undefined;
    gh.respondWhen(
      "resolveReviewThread",
      JSON.stringify({ data: { resolveReviewThread: { thread: { id: "t1", isResolved: true } } } }),
    );
    gh.github.listReviewThreads = async () => {
      throw new Error("read unavailable");
    };
    const response = await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-purr-account": gh.account.revision() },
      body: JSON.stringify({ threadId: "t1" }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const ack = await json<ReviewPayload>(response);
    assert.deepEqual(ack.stamp, before.stamp);
    const acked = ack.receipt?.ack;
    assert.ok(acked);
    assert.equal(acked.epoch, restored.reviewEpoch);
    assert.ok(acked.revision > before.stamp.revision);
    assert.equal(ack.writeUnconfirmed, true);
    restored.reviewPayload = before;
    const gate = gh.respondWhenGated(
      "addComment",
      JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C2" } } } } }),
    );
    t.after(() => gate.release());
    const commentRequest = fetch(
      `${run.url}${prRoute("octo", "freshness", 1)}/review/conversation`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-purr-account": gh.account.revision() },
        body: JSON.stringify({ body: "accepted comment" }),
      },
    );
    await gate.reached();
    const during = await json<ReviewPayload>(
      await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`),
    );
    assert.deepEqual(during.stamp, before.stamp);
    assert.equal(
      during.conversation.some((comment) => comment.body === "accepted comment"),
      false,
    );
    gate.release();
    const commentResponse = await commentRequest;
    assert.equal(commentResponse.status, 200, await commentResponse.clone().text());
    const commentAck = await json<ReviewPayload>(commentResponse);
    assert.equal(commentAck.writeUnconfirmed, true);
    assert.deepEqual(commentAck.stamp, before.stamp);
    assert.equal(commentAck.receipt?.ack?.epoch, acked.epoch);
    assert.ok(commentAck.receipt?.ack && commentAck.receipt.ack.revision > acked.revision);
  } finally {
    await closeServer(run.server);
  }
});

void test("a review payload restored from another process has no stamp", async (t) => {
  const root = tmpDir(t, "purr-review-foreign-epoch-");
  process.env.PURR_CACHE_DIR = join(root, "cache");
  process.env.PURR_STATE_DIR = join(root, "state");
  mkdirSync(process.env.PURR_CACHE_DIR, { recursive: true });
  mkdirSync(process.env.PURR_STATE_DIR, { recursive: true });
  t.after(() => {
    delete process.env.PURR_CACHE_DIR;
    delete process.env.PURR_STATE_DIR;
    resetConnectivity();
    resetViewedSync();
  });
  const { cloneDir, headOid } = makeScratchRepos(root);
  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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
  mockGhReviewResponses(gh, headOid, [makeThreadNode("t1", "body")]);
  const run = await startTestServer(gh);
  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    const payload = await json<ReviewPayload>(
      await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/review`),
    );
    assert.ok(payload.stamp);
    const ref = { owner: "octo", repo: "freshness", number: 1 };
    const state = gh.account.state();
    const result = sessionCache.saveReviewPayload(
      ref,
      { ...payload, stamp: { epoch: payload.stamp.epoch + 1, revision: 500 } },
      gh.account.host().host,
      { ...sessionCache.defaultSessionCacheDeps, account: gh.account },
      {
        principal: state.kind === "signed-in" ? state.principal : null,
        generation: gh.account.generation(),
        viewerStale: false,
      },
    );
    assert.equal(result.outcome, "written");
    const manager = sessionsOf(run.server)!;
    manager.drop(ref);
    const restored = await manager.open(ref, boundOf(run.server, ref));
    assert.equal(restored.reviewPayload?.stamp, undefined);
    assert.equal(restored.reviewPayload?.threads[0]?.comments[0]?.body, "body");
  } finally {
    await closeServer(run.server);
  }
});

void test("a poll that sees the PR move upstream broadcasts status-changed, so the drift dot shows without waiting for the client's status poll", async (t) => {
  const root = tmpDir(t, "purr-status-changed-");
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

  const store = await import("../src/state.ts");
  store.save(
    "octo/freshness",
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
  mockGhReviewResponses(fakeGh, headOid, [], "Smoke PR");

  const run = await startTestServer(fakeGh);
  const sse = await openEvents(run.url);

  try {
    await fetch(`${run.url}${prRoute("octo", "freshness", 1)}/session`);
    const ref = { owner: "octo", repo: "freshness", number: 1 };

    fakeGh.respondWhen(
      "PurrPullRequestStatus",
      rawPrResponse(prJson(headOid, "Smoke PR", "2026-09-01T02:00:00Z")),
    );
    const poller = pollerOf(run.server);
    assert.ok(poller);
    await poller.pollNow(ref);

    const event = await waitForEvent(sse.events, "status-changed");
    assert.deepEqual(event.data, { locator: builtLocator("github.com", ref) });
  } finally {
    sse.close();
    await closeServer(run.server);
  }
});
