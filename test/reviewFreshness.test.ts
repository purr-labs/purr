import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

import { openFixture, type FakeGh } from "./helpers/mergeRouteFixture.ts";
import { sessionsOf, pollerOf } from "../src/server.ts";
import { statusBaseline } from "../src/engine.ts";
import { createPoller } from "../src/poller.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { initRepo, commitFile, startPrServer, boundOf } from "./helpers/prServer.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { signedInAccount } from "./helpers/signedInAccount.ts";

const mockReviewQueries = (gh: FakeGh, login = "smoke", reviewNodes: any[] = []) => {
  gh.respondAlways(
    "viewer{login}",
    JSON.stringify({
      data: {
        viewer: { login },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: reviewNodes,
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );
  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
  );
  gh.respondAlways(
    "reviewThreads(first:50",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
          },
        },
      },
    }),
  );
  gh.respondAlways(
    "comments(first:100",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
          },
        },
      },
    }),
  );
  gh.respondAlways(
    "timelineItems(first:100",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            timelineItems: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
          },
        },
      },
    }),
  );
  gh.respondAlways(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        },
      },
    }),
  );
};

void test("hot hook waits for asynchronous onDiff", async (t) => {
  const ref = { owner: "o", repo: "r", number: 1 };
  const base = { headOid: "A", updatedAt: "t0" };
  const gate = Promise.withResolvers<void>();
  let done = false;
  let ranBefore = false;
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ ...base, updatedAt: "t1" }),
    onDiff: async () => {
      await gate.promise;
      done = true;
    },
    onHotTick: () => {
      ranBefore = !done;
    },
  });
  t.after(() => {
    gate.resolve();
    p.stop();
  });
  p.track(ref, base);
  await p.pollNow(ref);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  gate.resolve();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(ranBefore, false, "onHotTick must not run before async onDiff resolves");
});

void test("queued hot hook does not run after poller disposal", async (t) => {
  const ref = { owner: "o", repo: "r", number: 1 };
  const base = { headOid: "A", updatedAt: "t0" };
  let ticks = 0;
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ ...base, updatedAt: "t1" }),
    onDiff: () => {
      p.stop();
    },
    onHotTick: () => {
      ticks++;
    },
  });
  t.after(() => p.stop());
  p.track(ref, base);
  await p.pollNow(ref).catch(() => {});
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(ticks, 0, "onHotTick must not run after poller is stopped");
});

void test("slow hooks coalesce multiple successful ticks", async (t) => {
  const ref = { owner: "o", repo: "r", number: 1 };
  const base = { headOid: "A", updatedAt: "t0" };
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  let seq = 0;
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ ...base, updatedAt: `t${++seq}` }),
    onDiff: async () => {
      calls++;
      await gate.promise;
    },
  });
  t.after(() => {
    gate.resolve();
    p.stop();
  });
  p.track(ref, base);
  for (let i = 0; i < 30; i++) await p.pollNow(ref);
  assert.equal(calls, 1);
  gate.resolve();
  for (let i = 0; i < 200; i++) await Promise.resolve();
  assert.ok(calls <= 2, `all ${calls} historical hooks replayed instead of coalescing`);
});

void test("new-account hooks do not wait for a hung old-account chain", async (t) => {
  const ref = { owner: "o", repo: "r", number: 1 };
  const base = { headOid: "A", updatedAt: "t0" };
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  let seq = 0;
  const p = createPoller({
    account: gh.account,
    fetchStatus: async () => ({ ...base, updatedAt: `t${++seq}` }),
    onDiff: async () => {
      calls++;
      if (calls === 1) await gate.promise;
    },
  });
  t.after(() => {
    gate.resolve();
    p.stop();
  });
  p.track(ref, base);
  await p.pollNow(ref);
  assert.equal(calls, 1);
  await gh.account.switchUser("token_B", { id: "U_B", login: "bob" });
  gh.account.advance(60001);
  await gh.account.lease();
  await p.pollNow(ref);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  const beforeRelease = calls;
  gate.resolve();
  for (let i = 0; i < 50; i++) await Promise.resolve();
  assert.equal(beforeRelease, 2, "new account hook blocked behind old account work");
});

void test("coalesced diff survives unchanged ticks and arrivals during the second running job are drained", async (t) => {
  const ref = { owner: "o", repo: "r", number: 1 };
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  let at = "t1";
  let diffs = 0;
  let ticks = 0;
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({ headOid: "A", updatedAt: at }),
    onDiff: () => {
      diffs++;
    },
    onHotTick: async () => {
      ticks++;
      if (ticks === 1) await first.promise;
      if (ticks === 2) await second.promise;
    },
  });
  t.after(() => {
    first.resolve();
    second.resolve();
    p.stop();
  });
  p.track(ref, { headOid: "A", updatedAt: "t0" });
  await p.pollNow(ref);
  assert.equal(ticks, 1);
  at = "t2";
  await p.pollNow(ref);
  await p.pollNow(ref);
  first.resolve();
  for (let i = 0; i < 30; i++) await Promise.resolve();
  assert.equal(diffs, 2);
  assert.equal(ticks, 2);
  await p.pollNow(ref);
  second.resolve();
  for (let i = 0; i < 30; i++) await Promise.resolve();
  assert.equal(ticks, 3);
  assert.equal(diffs, 2);
});

void test("forced review refresh must not report a rejected GitHub read as online success", async (t) => {
  const { pr, gh } = await openFixture(t);
  mockReviewQueries(gh);
  const first = await fetch(`${pr}/review?refresh=1`);
  assert.equal(first.status, 200);
  await first.json();
  gh.respondWhen("reviews(states:[PENDING]", "!error:permission denied");
  const res = await fetch(`${pr}/review?refresh=1`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const body = (await res.json()) as { offline?: boolean };
  assert.notEqual(
    res.status,
    200,
    `failed forced read returned ${res.status} offline=${body.offline}`,
  );
});

void test("a review submitted outside purr moves the since-review anchor after the next hot tick", async (t) => {
  const { headOid, gh, server } = await openFixture(t);
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  const sessions = sessionsOf(server)!;
  const poller = pollerOf(server)!;
  const session = sessions.peek(ref)!;
  const initialAnchor = session.lastReview?.anchor;

  // An external review arrives on GitHub: PR status updatedAt moves, and viewerLastReview returns a new review
  gh.respondAlways(
    "PurrPullRequestStatus",
    rawPrResponse({
      id: "PR_smoke1",
      number: 1,
      headRefOid: headOid,
      updatedAt: "2026-09-02T12:00:00Z",
      title: "Smoke PR",
      state: "OPEN",
      isDraft: false,
      baseRefName: "main",
    }),
  );
  mockReviewQueries(gh, "smoke", [
    {
      id: "REV_OUTSIDE",
      commit: { oid: headOid },
      submittedAt: "2026-09-02T12:00:00Z",
      state: "APPROVED",
      viewerDidAuthor: true,
      author: { login: "smoke" },
    },
  ]);

  await poller.pollNow(ref);
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline && session.lastReview?.anchor === undefined) {
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.notEqual(
    session.lastReview?.anchor,
    initialAnchor,
    "since-review anchor must move to the external review",
  );
});

void test("a failed background review refresh is retried on the next successful hot tick and cleared on success", async (t) => {
  const { pr, headOid, gh, server } = await openFixture(t);
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  const sessions = sessionsOf(server)!;
  const poller = pollerOf(server)!;
  const entry = sessions.peekEntry(ref)!;

  gh.respondAlways(
    "PurrPullRequestStatus",
    rawPrResponse({
      id: "PR_smoke1",
      number: 1,
      headRefOid: headOid,
      updatedAt: "2026-09-01T00:00:00Z",
      title: "Smoke PR",
      state: "OPEN",
      isDraft: false,
      baseRefName: "main",
    }),
  );

  // 1. Initial review payload is present
  mockReviewQueries(gh, "smoke", []);
  const initialReviewRes = await fetch(`${pr}/review`);
  assert.equal(initialReviewRes.status, 200);
  const initialPayload = await initialReviewRes.json();
  assert.equal(initialPayload.threads.length, 0);

  // 2. Mark review payload stale and trigger a real background refresh that encounters a network error (DNS)
  entry.reviewPayloadStale = true;
  gh.respondWhen("reviews(states:[PENDING]", "!error:Could not resolve host: api.github.com");

  // GET /review serves cached payload immediately and triggers triggerBackgroundReviewRefresh
  const cachedReviewRes = await fetch(`${pr}/review`);
  assert.equal(cachedReviewRes.status, 200);
  await gh.idle();
  await new Promise((r) => setTimeout(r, 50));

  // The refresh hit the offline fallback; payload must remain stale
  assert.equal(
    entry.reviewPayloadStale,
    true,
    "reviewPayloadStale remains true after offline fallback",
  );

  // 3. Drive hot ticks while network is restored with fresh review data
  const freshThread = {
    id: "th_fresh",
    isResolved: false,
    isOutdated: false,
    path: "file.txt",
    subjectType: "LINE",
    line: 1,
    diffSide: "RIGHT",
    startDiffSide: "RIGHT",
    viewerCanResolve: true,
    viewerCanUnresolve: false,
    comments: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: "c_fresh",
          databaseId: 101,
          body: "Fresh comment",
          createdAt: "2026-09-02T00:00:00Z",
          url: "https://github.com/octo/smoke/pull/1#discussion_r101",
          state: "SUBMITTED",
          viewerCanUpdate: false,
          viewerCanDelete: false,
          author: { login: "alice", __typename: "User", url: "https://github.com/alice" },
          originalCommit: { oid: headOid },
          commit: { oid: headOid },
          diffHunk: "@@ -1 +1 @@",
          reactionGroups: [],
        },
      ],
    },
  };

  gh.respondAlways(
    "reviewThreads(first:50",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [freshThread],
            },
          },
        },
      },
    }),
  );

  const requestsBeforeTick = gh.requests().length;
  // A successful hot tick must retry the failed review refresh
  await poller.pollNow(ref);
  await gh.idle();
  await new Promise((r) => setTimeout(r, 50));

  // Verify that review refresh was retried
  const reviewQueriesRetried = gh
    .requests()
    .slice(requestsBeforeTick)
    .filter((r) => JSON.stringify(r.body).includes("reviews(states:[PENDING]"));
  assert.ok(reviewQueriesRetried.length > 0, "hot tick must retry review refresh");
  assert.equal(
    entry.reviewPayloadStale,
    false,
    "reviewPayloadStale cleared after successful adoption",
  );

  // Served payload now reflects the fresh review
  const freshReviewRes = await fetch(`${pr}/review`);
  assert.equal(freshReviewRes.status, 200);
  const freshPayload = await freshReviewRes.json();
  assert.equal(freshPayload.threads.length, 1);
  assert.equal(freshPayload.threads[0].id, "th_fresh");

  // 4. A further unchanged hot tick does NOT repeat the refresh
  const requestsAfterSuccess = gh.requests().length;
  await poller.pollNow(ref);
  await gh.idle();
  await new Promise((r) => setTimeout(r, 50));

  const reviewQueriesAfter = gh
    .requests()
    .slice(requestsAfterSuccess)
    .filter((r) => JSON.stringify(r.body).includes("reviews(states:[PENDING]"));
  assert.equal(reviewQueriesAfter.length, 0, "further unchanged hot ticks do not repeat refresh");
});

void test("a viewerStale entry is refreshed on the next hot tick (one flight per generation)", async (t) => {
  const { headOid, gh, server } = await openFixture(t);
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  const sessions = sessionsOf(server)!;
  const poller = pollerOf(server)!;
  const entry = sessions.peekEntry(ref)!;

  gh.respondAlways(
    "PurrPullRequestStatus",
    rawPrResponse({
      id: "PR_smoke1",
      number: 1,
      headRefOid: headOid,
      updatedAt: "2026-09-01T00:00:00Z",
      title: "Smoke PR",
      state: "OPEN",
      isDraft: false,
      baseRefName: "main",
    }),
  );
  mockReviewQueries(gh, "smoke");

  entry.viewerStale = true;

  // The hot tick triggers viewer refresh
  await poller.pollNow(ref);
  assert.ok(entry.viewerRefresh, "viewerRefresh flight was started");
  const flightPromise = entry.viewerRefresh.promise;

  // Another hot tick in the same generation does not duplicate the flight
  await poller.pollNow(ref);
  assert.equal(entry.viewerRefresh?.promise, flightPromise, "one flight per generation");

  await flightPromise;
  assert.equal(entry.viewerStale, false, "viewerStale cleared after refresh");
});

void test("cached restore does not wait for a slow Viewed import", async (t) => {
  const repoDir = initRepo(t, "purr-rf-viewed-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

  mockReviewQueries(gh, "alice");
  gh.respondAlways(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "file.txt", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );

  // 1. Initial server builds and saves cache
  const server1 = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    files: [{ path: "file.txt", additions: 1, deletions: 0 }],
    changedFiles: 1,
    gh,
    sessionCache: true,
  });
  server1.answerOpen();
  const res1 = await fetch(`${server1.pr}/session`);
  assert.equal(res1.status, 200);
  const cacheDir = server1.cacheDirectory;
  await server1.close();

  // 2. Same-principal restore under alice: imports Viewed without blocking reopen, and late import lands
  const serverSame = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    cacheDirectory: cacheDir,
    gh,
    sessionCache: true,
  });
  serverSame.answerOpen();
  const sameSessions = sessionsOf(serverSame.server)!;
  gh.github.budget.record(
    "graphql",
    { remaining: 0, resetAt: new Date(Date.now() + 60000).toISOString() },
    gh.account.generation(),
  );
  const gate = gh.respondWhenGated(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "file.txt", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  t.after(() => gate.release());
  let settled = false;
  const restoring = sameSessions
    .open(serverSame.ref, boundOf(serverSame.server, serverSame.ref))
    .then((v) => {
      settled = true;
      return v;
    });
  await gate.reached();
  await new Promise((r) => setTimeout(r, 50));
  const waitedForNetwork = !settled;
  assert.equal(waitedForNetwork, false, "cached restore must not wait for the slow Viewed request");
  gate.release();
  const sameEntry = await restoring;
  assert.equal(Boolean(sameEntry.viewerStale), false, "same-principal restore is not viewerStale");

  // Verify late import lands correctly
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && sameEntry.session.state.marks.length === 0) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(
    sameEntry.session.state.marks.length > 0 &&
      sameEntry.session.state.marks.some((m) => m.path === "file.txt"),
    "late Viewed import lands correctly after release",
  );
  await serverSame.close();

  // 3. Late Viewed import is dropped if account changed while in flight
  const ghAcct = fakeGitHub(t);
  mockReviewQueries(ghAcct, "alice");
  const serverAcct = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    cacheDirectory: cacheDir,
    gh: ghAcct,
    sessionCache: true,
  });
  serverAcct.answerOpen();
  const acctSessions = sessionsOf(serverAcct.server)!;
  const gateAcct = ghAcct.respondWhenGated(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "file.txt", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  t.after(() => gateAcct.release());
  const acctEntry = await acctSessions.open(
    serverAcct.ref,
    boundOf(serverAcct.server, serverAcct.ref),
  );
  await gateAcct.reached();
  // Switch account while Viewed import is in flight
  await ghAcct.account.switchUser("token_alice_2", { id: "U_alice2", login: "alice2" });
  ghAcct.account.advance(61_000);
  await ghAcct.account.lease();
  gateAcct.release();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(
    acctEntry.session.state.marks.length,
    0,
    "late Viewed import must be dropped when account changed in flight",
  );
  await serverAcct.close();

  // 4. Mismatched principal restore under bob: viewer-stale restore does NOT import Viewed until refreshViewerState publishes
  const ghBob = fakeGitHub(t);
  await ghBob.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  await ghBob.account.lease();
  mockReviewQueries(ghBob, "bob");
  ghBob.respondAlways(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "file.txt", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );

  const serverBob = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    cacheDirectory: cacheDir,
    gh: ghBob,
    sessionCache: true,
  });
  serverBob.answerOpen();
  const bobSessions = sessionsOf(serverBob.server)!;
  const bobEntry = await bobSessions.open(serverBob.ref, boundOf(serverBob.server, serverBob.ref));
  assert.equal(bobEntry.viewerStale, true, "mismatched restore is viewerStale");
  assert.equal(
    bobEntry.session.state.marks.length,
    0,
    "viewer-stale restore must NOT import Viewed before refreshViewerState",
  );

  // When refreshViewerState publishes, Viewed IS imported
  const resBobSession = await fetch(`${serverBob.pr}/session`);
  assert.equal(resBobSession.status, 200);
  await bobEntry.viewerRefresh?.promise;
  assert.equal(bobEntry.viewerStale, false);
  assert.ok(
    bobEntry.session.state.marks.length > 0 &&
      bobEntry.session.state.marks.some((m) => m.path === "file.txt"),
    "refreshViewerState must import Viewed upon publishing",
  );
  await serverBob.close();
});

void test("rebuild swaps before the Viewed import completes", async (t) => {
  const repoDir = initRepo(t, "purr-rebuild-viewed-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "a\n", "base");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "a\nb\n", "edit");
  const gh = fakeGitHub(t);
  mockReviewQueries(gh, "alice");
  const server = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "edit" }],
    gh,
  });
  server.answerOpen();
  const sessions = sessionsOf(server.server)!;
  await sessions.open(server.ref, boundOf(server.server, server.ref));
  server.answerOpen();
  const gate = gh.respondWhenGated(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { files: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
        },
      },
    }),
  );
  t.after(() => gate.release());
  let settled = false;
  const rebuilding = sessions
    .rebuild(server.ref, { bound: boundOf(server.server, server.ref) })
    .then((entry) => {
      settled = true;
      return entry;
    });
  await gate.reached();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, true, "rebuild must not wait for Viewed");
  gate.release();
  await rebuilding;
});

void test("rebuild returns while last review and commit checks reads are held", async (t) => {
  const repoDir = initRepo(t, "purr-rebuild-side-reads-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "a\n", "base");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "a\nb\n", "edit");
  const gh = fakeGitHub(t);
  mockReviewQueries(gh, "alice");
  const server = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "edit" }],
    gh,
  });
  server.answerOpen();
  const sessions = sessionsOf(server.server)!;
  await sessions.open(server.ref, boundOf(server.server, server.ref));
  server.answerOpen();
  const reviewGate = gh.respondWhenGated(
    "viewer{login}",
    JSON.stringify({
      data: {
        viewer: { login: "alice" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );
  const checksGate = gh.respondWhenGated(
    "commits(first:100,after:$endCursor)",
    JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [] } } } } }),
  );
  t.after(() => {
    reviewGate.release();
    checksGate.release();
  });
  let settled = false;
  const rebuilding = sessions
    .rebuild(server.ref, { bound: boundOf(server.server, server.ref) })
    .then((entry) => {
      settled = true;
      return entry;
    });
  await Promise.all([reviewGate.reached(), checksGate.reached()]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, true);
  reviewGate.release();
  checksGate.release();
  await rebuilding;
});

void test("a lagging post-swap review cannot replace the newer carried review", async (t) => {
  const repoDir = initRepo(t, "purr-rebuild-older-review-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "a\n", "base");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "a\nb\n", "edit");
  const gh = fakeGitHub(t);
  const reviewNode = (submittedAt: string) => ({
    commit: { oid: headOid },
    submittedAt,
    state: "APPROVED",
    viewerDidAuthor: true,
    author: { login: "alice" },
  });
  mockReviewQueries(gh, "alice", [reviewNode("2026-09-03T12:00:00Z")]);
  const server = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "edit" }],
    gh,
  });
  server.answerOpen();
  const sessions = sessionsOf(server.server)!;
  const original = await sessions.open(server.ref, boundOf(server.server, server.ref));
  assert.equal(original.session.lastReview?.submittedAt, "2026-09-03T12:00:00Z");
  server.answerOpen();
  const gate = gh.respondWhenGated(
    "viewer{login}",
    JSON.stringify({
      data: {
        viewer: { login: "alice" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: {
              nodes: [
                reviewNode("2026-09-02T12:00:00Z"),
                {
                  commit: { oid: baseOid },
                  submittedAt: "2026-09-04T12:00:00Z",
                  state: "COMMENTED",
                  viewerDidAuthor: false,
                  author: { login: "other" },
                },
              ],
              pageInfo: { hasPreviousPage: false, startCursor: null },
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );
  t.after(() => gate.release());
  const rebuilt = await sessions.rebuild(server.ref, { bound: boundOf(server.server, server.ref) });
  await gate.reached();
  const knownCommit = "d".repeat(40);
  rebuilt.session.reviewCommits = [headOid, knownCommit];
  rebuilt.session.reviewCommitsBefore = undefined;
  gate.release();
  await gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(rebuilt.session.lastReview?.submittedAt, "2026-09-03T12:00:00Z");
  assert.ok(
    rebuilt.session.reviewCommits?.includes(baseOid),
    "other reviewers remain since candidates",
  );
  assert.ok(
    rebuilt.session.reviewCommits?.includes(knownCommit),
    "known candidates survive an unknown pagination cursor",
  );
  server.answerOpen();
  const otherCommit = "e".repeat(40);
  const noneGate = gh.respondWhenGated(
    "viewer{login}",
    JSON.stringify({
      data: {
        viewer: { login: "alice" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: {
              nodes: [
                {
                  commit: { oid: otherCommit },
                  submittedAt: "2026-09-05T12:00:00Z",
                  state: "COMMENTED",
                  viewerDidAuthor: false,
                },
              ],
              pageInfo: { hasPreviousPage: true, startCursor: "older-page" },
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );
  t.after(() => noneGate.release());
  const rebuiltAgain = await sessions.rebuild(server.ref, {
    bound: boundOf(server.server, server.ref),
  });
  await noneGate.reached();
  noneGate.release();
  await gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(rebuiltAgain.session.lastReview?.submittedAt, "2026-09-03T12:00:00Z");
  assert.ok(rebuiltAgain.session.reviewCommits?.includes(otherCommit));
  assert.ok(rebuiltAgain.session.reviewCommits?.includes(knownCommit));
  assert.equal(rebuiltAgain.session.reviewCommitsBefore, "older-page");
});

void test("a rebuild after an account generation change awaits the last-review lookup", async (t) => {
  const repoDir = initRepo(t, "purr-rebuild-new-account-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "a\n", "base");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "a\nb\n", "edit");
  const gh = fakeGitHub(t);
  mockReviewQueries(gh, "alice");
  const server = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "edit" }],
    gh,
  });
  server.answerOpen();
  const sessions = sessionsOf(server.server)!;
  await sessions.open(server.ref, boundOf(server.server, server.ref));
  // A generation change is a change of user (a same-user rotation keeps the generation, spec §6).
  await gh.account.switchUser("new-token", { id: "U_bob", login: "bob" });
  server.answerOpen();
  const gate = gh.respondWhenGated(
    "viewer{login}",
    JSON.stringify({
      data: {
        viewer: { login: "bob" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );
  t.after(() => gate.release());
  let settled = false;
  const rebuilding = sessions
    .rebuild(server.ref, { bound: boundOf(server.server, server.ref) })
    .then((entry) => {
      settled = true;
      return entry;
    });
  await gate.reached();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, false);
  gate.release();
  await rebuilding;
});

void test("a checks refill is discarded when another rebuild replaces its session", async (t) => {
  const repoDir = initRepo(t, "purr-rebuild-stale-checks-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "a\n", "base");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "a\nb\n", "edit");
  const gh = fakeGitHub(t);
  mockReviewQueries(gh, "alice");
  const server = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "edit" }],
    gh,
  });
  server.answerOpen();
  const sessions = sessionsOf(server.server)!;
  await sessions.open(server.ref, boundOf(server.server, server.ref));
  server.answerOpen();
  const gate = gh.respondWhenGated(
    "commits(first:100,after:$endCursor)",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: { nodes: [{ commit: { oid: headOid, statusCheckRollup: null } }] },
          },
        },
      },
    }),
  );
  t.after(() => gate.release());
  const first = await sessions.rebuild(server.ref, { bound: boundOf(server.server, server.ref) });
  await gate.reached();
  const before = first.session.commitChecks;
  server.answerOpen();
  const second = await sessions.rebuild(server.ref, { bound: boundOf(server.server, server.ref) });
  assert.notEqual(second.session, first.session);
  gate.release();
  await gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(first.session.commitChecks, before);
});

void test("a late last-review lookup cannot update a replaced session", async (t) => {
  const repoDir = initRepo(t, "purr-rebuild-stale-review-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "a\n", "base");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "a\nb\n", "edit");
  const gh = fakeGitHub(t);
  mockReviewQueries(gh, "alice");
  const server = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "edit" }],
    gh,
  });
  server.answerOpen();
  const sessions = sessionsOf(server.server)!;
  await sessions.open(server.ref, boundOf(server.server, server.ref));
  server.answerOpen();
  const gate = gh.respondWhenGated(
    "viewer{login}",
    JSON.stringify({
      data: {
        viewer: { login: "alice" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: {
              nodes: [
                {
                  commit: { oid: headOid },
                  submittedAt: "2026-09-03T12:00:00Z",
                  state: "APPROVED",
                  viewerDidAuthor: true,
                },
              ],
              pageInfo: { hasPreviousPage: false, startCursor: null },
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );
  t.after(() => gate.release());
  const first = await sessions.rebuild(server.ref, { bound: boundOf(server.server, server.ref) });
  await gate.reached();
  server.answerOpen();
  const second = await sessions.rebuild(server.ref, { bound: boundOf(server.server, server.ref) });
  gate.release();
  await gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(first.session.lastReview, null);
  assert.equal(second.session.lastReview, null);
});

void test("a status poll leaves a user-owned complete clone untouched", async (t) => {
  const repoDir = initRepo(t, "purr-poll-prefetch-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "a\n", "base");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "a\nb\n", "edit");
  const gh = fakeGitHub(t);
  mockReviewQueries(gh, "alice");
  const server = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "edit" }],
    gh,
  });
  server.answerOpen();
  const sessions = sessionsOf(server.server)!;
  const entry = await sessions.open(server.ref, boundOf(server.server, server.ref));
  assert.equal(entry.session.clone?.history, "full");
  const writer = join(tmpDir(t, "purr-prefetch-writer-"), "writer");
  const origin = execFileSync("git", ["-C", repoDir, "remote", "get-url", "origin"], {
    encoding: "utf8",
  }).trim();
  execFileSync("git", [
    "clone",
    "-q",
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    origin,
    writer,
  ]);
  execFileSync("git", ["-C", writer, "checkout", "-q", "-B", "pr", headOid]);
  const moved = commitFile(writer, "file.txt", "a\nb\nc\n", "push").oid;
  execFileSync("git", ["-C", writer, "push", "-q", "origin", `${moved}:refs/pull/1/head`]);
  const hasMoved = () => spawnSync("git", ["-C", repoDir, "cat-file", "-e", moved]).status === 0;
  assert.equal(hasMoved(), false);
  gh.reset();
  mockReviewQueries(gh, "alice");
  gh.respondAlways(
    "PurrPullRequestStatus",
    rawPrResponse({
      id: "PR_smoke1",
      number: 1,
      headRefOid: moved,
      updatedAt: "2026-09-02T12:00:00Z",
      state: "OPEN",
      baseRefName: "main",
    }),
  );
  const poller = pollerOf(server.server)!;
  poller.track(server.ref, statusBaseline(entry.session));
  await poller.pollNow(server.ref);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(hasMoved(), false);
  assert.equal(
    sessions.peek(server.ref)?.head,
    headOid,
    "prefetch does not replace the open session",
  );
});
