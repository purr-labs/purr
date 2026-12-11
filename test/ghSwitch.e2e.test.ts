import { test } from "node:test";
import assert from "node:assert/strict";

import { createGitHub } from "../src/github.ts";
import { createDisposerScope } from "../src/cache.ts";
import { type GitHubTransport, validatePathAndBuildUrl } from "../src/githubTransport.ts";
import { loadOutbox } from "../src/outbox.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";

// oxlint-disable-next-line no-unnecessary-type-parameters, typescript/no-unsafe-type-assertion -- test-side trust boundary for server JSON responses
const jsonOf = async <T = unknown>(res: Response): Promise<T> => (await res.json()) as T;

void test("an identity switch mid-session, seen by a normal web GET: switches token, holds outbox, clears old review, rejects stale revision, accepts new revision", async (t) => {
  const repoDir = initRepo(t, "purr-ghswitch-get-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line 1\nline 2\n", "base commit");
  const { oid: headOid } = commitFile(
    repoDir,
    "file.txt",
    "line 1\nline 2 edited\n",
    "head commit",
  );

  const account = fakeAccount({
    login: "user1",
    userId: "U_user1",
    token: "token_A",
  });

  const gh = fakeGitHub(t);
  const sentAuthHeaders: string[] = [];
  const sentRequests: { body: string | Uint8Array | undefined; authorization: string }[] = [];
  const rawTransport = gh.httpTransport({ account });
  const transport: GitHubTransport = async (lease, request) => {
    const { token } = validatePathAndBuildUrl(lease, request);
    if (token) {
      const authorization = `Bearer ${token}`;
      sentAuthHeaders.push(authorization);
      sentRequests.push({ body: request.body, authorization });
    }
    return rawTransport(lease, request);
  };
  const github = createGitHub({
    http: transport,
    account,
    connectivity: gh.connectivity,
    scope: createDisposerScope(),
  });

  // Pre-seed viewer review query for user 1
  gh.respondAlways(
    "reviews(last:100",
    JSON.stringify({
      data: {
        viewer: { login: "user1" },
        repository: {
          pullRequest: {
            id: "PR_smoke1",
            reviews: {
              nodes: [
                {
                  state: "APPROVED",
                  submittedAt: "2026-09-01T00:00:00Z",
                  viewerDidAuthor: true,
                  commit: { oid: headOid },
                },
              ],
            },
          },
        },
      },
    }),
  );

  const server = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head commit" }],
    gh: { ...gh, github },
    account,
  });

  // Setup PR review query doubles
  gh.respondAlways(
    "node(id:",
    JSON.stringify({ data: { node: { number: 1, repository: { nameWithOwner: "octo/smoke" } } } }),
  );
  gh.respondAlways(
    "reviewThreads(",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } },
        },
      },
    }),
  );
  gh.respondAlways(
    "comments(first:",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { comments: { nodes: [], pageInfo: { hasNextPage: false } } },
        },
      },
    }),
  );
  gh.respondAlways(
    "timelineItems(",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false } } },
        },
      },
    }),
  );

  // User 1 has a pending review and an approved last review
  gh.respondWhen(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_smoke1",
            reviews: {
              nodes: [{ id: "PRR_user1", body: "draft user 1", state: "PENDING" }],
            },
          },
        },
      },
    }),
  );

  // Step 1: User 1 opens the PR
  const initialReviewRes = await fetch(`${server.pr}/review`);
  assert.equal(initialReviewRes.status, 200);
  const initialReview = await jsonOf<{ pending: { id: string } | null }>(initialReviewRes);
  assert.equal(initialReview.pending?.id, "PRR_user1");
  const revA = account.revision();

  // Step 2: User 1 queues a comment while GitHub is unreachable ({reject:"network"})
  gh.respondWhen("reviews(states:[PENDING]", { reject: "network" });
  gh.respondWhen("addPullRequestReviewThread", { reject: "network" });
  gh.respondWhen("addPullRequestReview", { reject: "network" });

  const queueRes = await fetch(`${server.pr}/review/comments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": revA,
    },
    body: JSON.stringify({
      path: "file.txt",
      line: 2,
      body: "comment queued while offline by user 1",
    }),
  });
  assert.equal(queueRes.status, 200);

  const diskOutbox = loadOutbox("octo/smoke", 1, server.stateDirectory);
  assert.ok(diskOutbox);
  assert.equal(diskOutbox.entries.length, 1);
  assert.equal(diskOutbox.entries[0]?.owner?.login, "user1");

  // Step 3: purr's one identity is replaced by user2's gh account (a gh auth switch alone
  // changes nothing, spec §6); with user1 still stored, the open tab would stay user1's.
  await account.replaceUser("token_B", { id: "U_user2", login: "user2" });
  account.advance(65_000);

  gh.respondAlways(
    "user(login:",
    JSON.stringify({
      data: {
        user: {
          login: "alice",
          name: "Alice",
          avatarUrl: "https://avatars.githubusercontent.com/u/1",
        },
      },
    }),
  );

  // User 2 has no pending reviews
  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_smoke1",
            reviews: {
              nodes: [],
            },
          },
        },
      },
    }),
  );

  // Step 4: Let a NORMAL request run — a real web-style GET (no manual refresh/lease call)
  const authBeforeNormalGet = sentAuthHeaders.length;
  const address = server.server.address();
  if (!address || typeof address === "string") throw new Error("no server address");
  const userCardRes = await fetch(`http://127.0.0.1:${String(address.port)}/api/user/alice`);
  assert.equal(userCardRes.status, 200);

  const revB = account.revision();
  assert.notEqual(revB, revA);
  assert.equal(userCardRes.headers.get("x-purr-account"), revB);

  // Assert: the next GitHub request carries Bearer B
  const newAuthHeaders = sentAuthHeaders.slice(authBeforeNormalGet);
  assert.ok(newAuthHeaders.length > 0, "must have dispatched requests to GitHub");
  assert.equal(newAuthHeaders[0], "Bearer token_B");
  for (const h of newAuthHeaders) {
    assert.equal(h, "Bearer token_B");
  }

  // Assert: the queued comment is NOT sent
  assert.ok(
    !gh
      .requests()
      .some((r) => JSON.stringify(r.body ?? "").includes("comment queued while offline by user 1")),
    "queued comment by user 1 must not be sent after switching to user 2",
  );

  // Assert: the review payload shows heldOutbox with user 1's login
  const normalRes = await fetch(`${server.pr}/review`);
  assert.equal(normalRes.status, 200);
  assert.equal(normalRes.headers.get("x-purr-account"), revB);
  const reviewData = await jsonOf<{
    pending: unknown;
    heldOutbox?: { owner: { login: string } | null; count: number }[];
  }>(normalRes);
  assert.ok(reviewData.heldOutbox, "review payload must contain heldOutbox");
  assert.equal(reviewData.heldOutbox.length, 1);
  assert.equal(reviewData.heldOutbox[0]?.owner?.login, "user1");
  assert.equal(reviewData.heldOutbox[0]?.count, 1);

  // Assert: the review payload no longer contains user 1's pending review/lastReview
  assert.equal(reviewData.pending, null);

  const sessionRes = await fetch(`${server.pr}/session`);
  assert.equal(sessionRes.status, 200);
  const sessionData = await jsonOf<{ lastReview: unknown }>(sessionRes);
  assert.equal(sessionData.lastReview, null);

  // Assert: a web-style mutation sent with the OLD X-Purr-Account revision gets 409 account-changed
  const oldMutRes = await fetch(`${server.pr}/review/comments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": revA,
    },
    body: JSON.stringify({
      path: "file.txt",
      line: 2,
      body: "comment with old rev",
    }),
  });
  assert.equal(oldMutRes.status, 409);
  const oldMutBody = await jsonOf<{ code: string }>(oldMutRes);
  assert.equal(oldMutBody.code, "account-changed");

  // Assert: a mutation with the new revision is accepted and posts as user 2
  gh.respondWhen(
    "addPullRequestReview",
    JSON.stringify({
      data: {
        addPullRequestReview: {
          pullRequestReview: { id: "PRR_user2", body: "" },
        },
      },
    }),
  );
  gh.respondWhen(
    "addPullRequestReviewThread",
    JSON.stringify({
      data: {
        addPullRequestReviewThread: {
          thread: { id: "TH_user2" },
        },
      },
    }),
  );

  const newMutRes = await fetch(`${server.pr}/review/comments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": revB,
    },
    body: JSON.stringify({
      path: "file.txt",
      line: 2,
      body: "comment posted as user 2",
    }),
  });
  assert.equal(newMutRes.status, 200);

  // Verify the mutation was dispatched to GitHub carrying Bearer B and generation of user 2
  const comment = "comment posted as user 2";
  const mutation = gh
    .requests()
    .findLast((request) => JSON.stringify(request.body ?? "").includes(comment));
  assert.ok(mutation, "mutation must reach GitHub");
  const sentMutation = sentRequests.findLast(
    (request) => typeof request.body === "string" && request.body.includes(comment),
  );
  assert.equal(sentMutation?.authorization, "Bearer token_B");
  assert.equal(mutation.generation, account.generation());

  await server.close();
});

void test("an identity switch mid-session, seen by a poller tick: switches token, holds outbox, clears old review, rejects stale revision, accepts new revision", async (t) => {
  const prevInterval = process.env.PURR_POLL_INTERVAL_MS;
  process.env.PURR_POLL_INTERVAL_MS = "20";
  t.after(() => {
    if (prevInterval === undefined) delete process.env.PURR_POLL_INTERVAL_MS;
    else process.env.PURR_POLL_INTERVAL_MS = prevInterval;
  });

  const repoDir = initRepo(t, "purr-ghswitch-poll-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line 1\nline 2\n", "base commit");
  const { oid: headOid } = commitFile(
    repoDir,
    "file.txt",
    "line 1\nline 2 edited\n",
    "head commit",
  );

  const account = fakeAccount({
    login: "user1",
    userId: "U_user1",
    token: "token_A",
  });

  const gh = fakeGitHub(t);
  const sentAuthHeaders: string[] = [];
  const sentRequests: { body: string | Uint8Array | undefined; authorization: string }[] = [];
  const rawTransport = gh.httpTransport({ account });
  const transport: GitHubTransport = async (lease, request) => {
    const { token } = validatePathAndBuildUrl(lease, request);
    if (token) {
      const authorization = `Bearer ${token}`;
      sentAuthHeaders.push(authorization);
      sentRequests.push({ body: request.body, authorization });
    }
    return rawTransport(lease, request);
  };
  const github = createGitHub({
    http: transport,
    account,
    connectivity: gh.connectivity,
    scope: createDisposerScope(),
  });

  const server = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head commit" }],
    gh: { ...gh, github },
    account,
  });

  // Setup review queries for user 1
  gh.respondAlways(
    "node(id:",
    JSON.stringify({ data: { node: { number: 1, repository: { nameWithOwner: "octo/smoke" } } } }),
  );
  gh.respondAlways(
    "reviewThreads(",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } },
        },
      },
    }),
  );
  gh.respondAlways(
    "comments(first:",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { comments: { nodes: [], pageInfo: { hasNextPage: false } } },
        },
      },
    }),
  );
  gh.respondAlways(
    "timelineItems(",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false } } },
        },
      },
    }),
  );

  // User 1 has a pending review
  gh.respondWhen(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_smoke1",
            reviews: {
              nodes: [{ id: "PRR_user1", body: "draft user 1", state: "PENDING" }],
            },
          },
        },
      },
    }),
  );

  // Step 1: User 1 opens the PR
  const initialReviewRes = await fetch(`${server.pr}/review`);
  assert.equal(initialReviewRes.status, 200);
  const initialReview = await jsonOf<{ pending: { id: string } | null }>(initialReviewRes);
  assert.equal(initialReview.pending?.id, "PRR_user1");

  const revA = account.revision();

  // Step 2: User 1 queues a comment while GitHub is unreachable ({reject:"network"})
  gh.respondWhen("reviews(states:[PENDING]", { reject: "network" });
  gh.respondWhen("addPullRequestReviewThread", { reject: "network" });
  gh.respondWhen("addPullRequestReview", { reject: "network" });

  const queueRes = await fetch(`${server.pr}/review/comments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": revA,
    },
    body: JSON.stringify({
      path: "file.txt",
      line: 2,
      body: "comment queued offline by user 1",
    }),
  });
  assert.equal(queueRes.status, 200);

  // Step 3: purr's one identity is replaced by user2's gh account (a gh auth switch alone
  // changes nothing, spec §6); with user1 still stored, the open tab would stay user1's.
  await account.replaceUser("token_B", { id: "U_user2", login: "user2" });
  account.advance(65_000);

  // Poller status response for PR
  const statusPayload = rawPrResponse({
    id: "PR_smoke1",
    number: 1,
    headRefOid: headOid,
    updatedAt: "2026-09-01T00:10:00Z",
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    reviews: [],
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    state: "OPEN",
    isDraft: false,
  });
  gh.respondAlways("PurrPullRequestStatus", statusPayload);
  gh.respondAlways("headRefOid,updatedAt", statusPayload);

  // User 2 has no pending reviews
  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_smoke1",
            reviews: {
              nodes: [],
            },
          },
        },
      },
    }),
  );

  // Step 4: Let a NORMAL request run — the poller's tick on its configured interval
  const authBeforePollerTick = sentAuthHeaders.length;
  for (let i = 0; i < 50; i++) {
    if (sentAuthHeaders.length > authBeforePollerTick) break;
    await new Promise((r) => setTimeout(r, 10));
  }

  // Assert: the next GitHub request carries Bearer B
  const pollerAuthHeaders = sentAuthHeaders.slice(authBeforePollerTick);
  assert.ok(pollerAuthHeaders.length > 0, "poller tick must make a GitHub request on its interval");
  assert.equal(pollerAuthHeaders[0], "Bearer token_B");

  const revB = account.revision();
  assert.notEqual(revB, revA);

  // Assert: the queued comment is NOT sent
  assert.ok(
    !gh
      .requests()
      .some((r) => JSON.stringify(r.body ?? "").includes("comment queued offline by user 1")),
    "queued comment by user 1 must not be sent after switching to user 2",
  );

  // Assert: review payload shows heldOutbox with user 1's login and no user 1 pending review
  const reviewRes = await fetch(`${server.pr}/review`);
  assert.equal(reviewRes.status, 200);
  assert.equal(reviewRes.headers.get("x-purr-account"), revB);
  const reviewData = await jsonOf<{
    pending: unknown;
    heldOutbox?: { owner: { login: string } | null; count: number }[];
  }>(reviewRes);
  assert.ok(reviewData.heldOutbox, "review payload must contain heldOutbox");
  assert.equal(reviewData.heldOutbox.length, 1);
  assert.equal(reviewData.heldOutbox[0]?.owner?.login, "user1");
  assert.equal(reviewData.heldOutbox[0]?.count, 1);
  assert.equal(reviewData.pending, null);

  // Assert: a web-style mutation sent with the OLD X-Purr-Account revision gets 409 account-changed
  const oldMutRes = await fetch(`${server.pr}/review/comments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": revA,
    },
    body: JSON.stringify({
      path: "file.txt",
      line: 2,
      body: "comment with old rev",
    }),
  });
  assert.equal(oldMutRes.status, 409);
  const oldMutBody = await jsonOf<{ code: string }>(oldMutRes);
  assert.equal(oldMutBody.code, "account-changed");

  // Assert: a mutation with the new revision is accepted and posts as user 2
  gh.respondWhen(
    "addPullRequestReview",
    JSON.stringify({
      data: {
        addPullRequestReview: {
          pullRequestReview: { id: "PRR_user2", body: "" },
        },
      },
    }),
  );
  gh.respondWhen(
    "addPullRequestReviewThread",
    JSON.stringify({
      data: {
        addPullRequestReviewThread: {
          thread: { id: "TH_user2" },
        },
      },
    }),
  );

  const newMutRes = await fetch(`${server.pr}/review/comments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": revB,
    },
    body: JSON.stringify({
      path: "file.txt",
      line: 2,
      body: "comment posted as user 2 after poller tick",
    }),
  });
  assert.equal(newMutRes.status, 200);

  const comment = "comment posted as user 2 after poller tick";
  const mutation = gh
    .requests()
    .findLast((request) => JSON.stringify(request.body ?? "").includes(comment));
  assert.ok(mutation, "mutation must reach GitHub");
  const sentMutation = sentRequests.findLast(
    (request) => typeof request.body === "string" && request.body.includes(comment),
  );
  assert.equal(sentMutation?.authorization, "Bearer token_B");
  assert.equal(mutation.generation, account.generation());

  await server.close();
});
