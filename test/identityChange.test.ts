import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

import type { LastReviewPayload, ReviewPayload, SessionPayload } from "@purr/api-types";
import type { PullRequest } from "../src/github.ts";
import * as review from "../src/review.ts";
import type { Session } from "../src/review.ts";
import * as sessionCache from "../src/sessionCache.ts";
import type { SessionCacheDeps } from "../src/sessionCache.ts";
import { createPrBrowser, type PrBrowseRemoteOutcome } from "../src/browse.ts";
import { createPrIdentityProvider } from "../src/prIdentity.ts";
import { createSessionManager } from "../src/sessions.ts";
import {
  ALL_SCOPE_PARAMS,
  ensureScopesForRequest,
  reviewPayload,
  sessionsOf,
  startServer,
} from "../src/server.ts";
import { defaultConnectivity, resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { buildSinceScenarios, sessionFor as sinceSessionFor } from "./helpers/sinceScenarios.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { withLedger, emptyReviewState, testLedger } from "./helpers/ledger.ts";
import { initRepo, commitFile, startPrServer } from "./helpers/prServer.ts";

const fakePullRequest = (repo: string, number: number): PullRequest => ({
  id: "PR_kwDOtest",
  number,
  title: "Test PR title",
  body: "Test PR body",
  url: `https://github.com/${repo}/pull/${number}`,
  author: { login: "alice", is_bot: false, url: "https://github.com/alice" },
  baseRefName: "main",
  headRefName: "feature",
  headRefOid: "1111111111111111111111111111111111111111",
  isDraft: false,
  state: "OPEN",
  additions: 10,
  deletions: 2,
  changedFiles: 1,
  commits: [
    {
      oid: "1111111111111111111111111111111111111111",
      messageHeadline: "Commit 1",
      authoredDate: "2026-09-01T00:00:00Z",
    },
  ],
  files: [{ path: "foo.ts", additions: 10, deletions: 2 }],
  reviewDecision: "APPROVED",
  statusCheckRollup: [],
  reviewRequests: [],
  latestReviews: [],
  assignees: [],
  updatedAt: "2026-09-01T12:00:00Z",
  mergedAt: null,
  mergedBy: null,
  mergeCommit: null,
  closedAt: null,
});

const fakeLastReview: LastReviewPayload = {
  anchor: "anchor-fake",
  reviewedOid: "0000000000000000000000000000000000000000",
  reviewedShort: "0000000",
  submittedAt: "2026-08-30T00:00:00Z",
  state: "APPROVED",
  status: "at-head",
  baseline: "exact" as const,
  baseChanged: false,
};

const makeFakeSession = (
  repo: string,
  number: number,
  dir: string,
  account: ReturnType<typeof fakeAccount>,
  extra?: Partial<Session>,
): Session => ({
  repo,
  pr: fakePullRequest(repo, number),
  head: "1111111111111111111111111111111111111111",
  base: "0000000000000000000000000000000000000000",
  ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
  dir,
  clone: { managed: true, history: "full" },
  viewerLogin: "viewer",
  principal: { host: "github.com", userId: "U_viewer", login: "viewer" },
  lastReview: fakeLastReview,
  account,
  ...extra,
});

/* ------------------------------------------------------------- Session Cache Tests */

void test("a cache file of user 1 is ignored for user 2 and used for user 1", async (t) => {
  const cache = tmpDir(t, "purr-id-cache-");
  const cloneDir = tmpDir(t, "purr-id-repo-");
  const ref = { owner: "octo", repo: "widget", number: 7 };

  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
  };

  const accountUser1 = fakeAccount({ login: "user1", userId: "U_user1" });
  await accountUser1.ready;

  const accountUser2 = fakeAccount({ login: "user2", userId: "U_user2" });
  await accountUser2.ready;

  const session = makeFakeSession("octo/widget", 7, cloneDir, accountUser1, {
    reviewCommits: ["1111111111111111111111111111111111111111"],
    reviewCommitsBefore: "cursor-before",
  });

  const fakeReview: ReviewPayload = {
    pending: null,
    threads: [],
    conversation: [],
    timeline: [],
  };

  sessionCache.saveSession(ref, session, fakeReview, "github.com", deps);

  // User 2 tries to load cache file written by User 1: ignored (returns null)
  const restoredUser2 = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    accountUser2,
    deps,
  );
  assert.equal(restoredUser2, null, "cache file of user 1 must be ignored for user 2");

  // User 1 loads cache file written by User 1: accepted with viewer fields
  const restoredUser1 = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    accountUser1,
    deps,
  );
  assert.ok(restoredUser1, "cache file of user 1 must load for user 1");
  assert.equal(restoredUser1.session.viewerLogin, "viewer");
  assert.deepEqual(restoredUser1.session.lastReview, fakeLastReview);
  assert.deepEqual(restoredUser1.session.reviewCommits, [
    "1111111111111111111111111111111111111111",
  ]);
  assert.equal(restoredUser1.session.account, accountUser1);
  assert.ok(restoredUser1.reviewPayload);
});

void test("legacy session cache file without principal drops viewer-dependent fields for mismatched viewerLogin", async (t) => {
  const cache = tmpDir(t, "purr-legacy-cache-");
  const cloneDir = tmpDir(t, "purr-legacy-repo-");
  const ref = { owner: "octo", repo: "widget", number: 7 };

  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
  };

  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  await account.ready;

  // Write a legacy payload with NO principal field and viewerLogin "other_user"
  const file = sessionCache.sessionCacheFile(ref, deps);
  mkdirSync(sessionCache.sessionCacheDir(deps), { recursive: true });
  const legacyPayload = {
    version: sessionCache.CACHE_VERSION,
    cachedAt: new Date().toISOString(),
    repo: "octo/widget",
    pr: fakePullRequest("octo/widget", 7),
    head: "1111111111111111111111111111111111111111",
    base: "0000000000000000000000000000000000000000",
    dir: cloneDir,
    viewerLogin: "other_user",
    lastReview: fakeLastReview,
    reviewCommits: ["1111111111111111111111111111111111111111"],
    reviewCommitsBefore: "cursor-legacy",
    reviewPayload: {
      pending: null,
      threads: [],
      conversation: [],
      timeline: [],
    },
  };
  writeFileSync(file, JSON.stringify(legacyPayload, null, 2));

  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    account,
    deps,
  );
  assert.ok(restored, "legacy session cache file should restore non-viewer fields");
  assert.equal(restored.session.repo, "octo/widget");
  assert.equal(restored.session.head, "1111111111111111111111111111111111111111");
  assert.equal(restored.session.dir, cloneDir);

  // Viewer-dependent fields must be dropped for mismatched viewerLogin
  assert.equal(restored.session.viewerLogin, undefined);
  assert.equal(restored.session.lastReview, undefined);
  assert.equal(restored.session.reviewCommits, undefined);
  assert.equal(restored.session.reviewCommitsBefore, undefined);
  assert.equal(restored.reviewPayload, undefined);
});

void test("legacy session cache file without principal keeps viewer-dependent fields if viewerLogin matches", async (t) => {
  const cache = tmpDir(t, "purr-legacy-match-");
  const cloneDir = tmpDir(t, "purr-legacy-match-repo-");
  const ref = { owner: "octo", repo: "widget", number: 7 };

  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
  };

  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  await account.ready;

  const file = sessionCache.sessionCacheFile(ref, deps);
  mkdirSync(sessionCache.sessionCacheDir(deps), { recursive: true });
  const legacyPayload = {
    version: sessionCache.CACHE_VERSION,
    cachedAt: new Date().toISOString(),
    repo: "octo/widget",
    pr: fakePullRequest("octo/widget", 7),
    head: "1111111111111111111111111111111111111111",
    base: "0000000000000000000000000000000000000000",
    dir: cloneDir,
    viewerLogin: "user1",
    lastReview: fakeLastReview,
    reviewCommits: ["1111111111111111111111111111111111111111"],
    reviewCommitsBefore: "cursor-legacy",
    reviewPayload: {
      pending: null,
      threads: [],
      conversation: [],
      timeline: [],
    },
  };
  writeFileSync(file, JSON.stringify(legacyPayload, null, 2));

  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    account,
    deps,
  );
  assert.ok(restored);
  assert.equal(restored.session.viewerLogin, "user1");
  assert.deepEqual(restored.session.lastReview, fakeLastReview);
  assert.deepEqual(restored.session.reviewCommits, ["1111111111111111111111111111111111111111"]);
  assert.ok(restored.reviewPayload);
});

/* ------------------------------------------------------------- Generation Fencing */

void test("a late old-generation response does not repopulate browse", async (_t) => {
  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  await account.ready;

  let resolveRemote!: (value: PrBrowseRemoteOutcome) => void;
  let remoteCalls = 0;

  const browser = createPrBrowser({
    remote: () => {
      remoteCalls++;
      return new Promise((resolve) => {
        resolveRemote = resolve;
      });
    },
    account,
    budget: {
      reserveFor: () => ({ ok: true as const }),
      markExhausted: () => {},
      snapshot: () => ({ remaining: 5000, resetAt: null, limit: 5000, exhaustedUntil: null }),
    },
  });

  const request = {
    scope: { kind: "owner" as const, owner: "user1" },
    filter: "involves" as const,
    state: "open" as const,
    sort: "updated-desc" as const,
  };

  // Browse request 1 starts under generation 1
  const p1 = browser(request);
  assert.equal(remoteCalls, 1);

  // Account rotates to a new generation while request 1 is in flight
  account.switchTo("token_gen2", { id: "U_user1", login: "user1" });
  account.advance(60_000);
  await account.lease();
  assert.ok(account.generation() > 1);

  // Late generation 1 response resolves
  resolveRemote({
    rows: [],
    total: 1,
  });
  await p1;

  // Next browse request under generation 2 must NOT hit cache from generation 1
  void browser(request);
  assert.equal(remoteCalls, 2, "late old-generation answer must not repopulate browse cache");
});

void test("a late old-generation response does not repopulate tab identities", async (_t) => {
  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  await account.ready;

  let resolveRemote!: (value: Record<string, never>) => void;
  let remoteCalls = 0;

  const identities = createPrIdentityProvider({
    remote: () => {
      remoteCalls++;
      return new Promise((resolve) => {
        resolveRemote = resolve;
      });
    },
    saved: () => null,
    generation: () => account.generation(),
    budget: {
      reserveFor: () => ({ ok: true as const }),
      markExhausted: () => {},
      snapshot: () => ({ remaining: 5000, resetAt: null, limit: 5000, exhaustedUntil: null }),
    },
  });

  const refs = [{ owner: "octo", repo: "purr", number: 7 }];
  const p1 = identities(refs);
  assert.equal(remoteCalls, 1);

  account.switchTo("token_gen2", { id: "U_user1", login: "user1" });
  account.advance(60_000);
  await account.lease();
  assert.ok(account.generation() > 1);

  resolveRemote({});
  await p1;

  void identities(refs);
  assert.equal(remoteCalls, 2, "late old-generation answer must not repopulate the identity cache");
});

void test("a late old-generation response does not populate viewerLogin memo", async (t) => {
  const gh = fakeGitHub(t);
  let resolveViewer!: (login: string | null) => void;
  let viewerCalls = 0;
  gh.github.getViewerLogin = () => {
    viewerCalls++;
    return new Promise((resolve) => {
      resolveViewer = resolve;
    });
  };

  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  const waitForCalls = async (count: number) => {
    for (let i = 0; i < 50; i++) {
      if (viewerCalls >= count) return;
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  // Request 1 triggers viewerLogin under generation 1
  const bootPromise1 = fetch(`http://127.0.0.1:${addr.port}/api/boot`);
  await waitForCalls(1);
  assert.equal(viewerCalls, 1);

  // Account rotates to generation 2 while viewer lookup is in flight
  gh.account.switchTo("token_gen2", { id: "U_octocat", login: "octocat" });
  gh.account.advance(60_000);
  await gh.account.lease();

  // Generation 1 viewer lookup finishes
  resolveViewer("octocat");
  await bootPromise1;

  // Next boot request under generation 2 must trigger a fresh viewer lookup
  let resolveViewer2!: (login: string | null) => void;
  gh.github.getViewerLogin = () => {
    viewerCalls++;
    return new Promise((resolve) => {
      resolveViewer2 = resolve;
    });
  };
  const bootPromise2 = fetch(`http://127.0.0.1:${addr.port}/api/boot`);
  await waitForCalls(2);
  assert.equal(viewerCalls, 2, "late viewer lookup from old generation must not populate memo");
  resolveViewer2("octocat");
  await bootPromise2;
});

void test("attachLastReview in flight across a different-user switch publishes nothing old", async (t) => {
  const gh = fakeGitHub(t);
  const account = gh.account;
  const cloneDir = tmpDir(t, "purr-attach-flight-");
  const session = makeFakeSession("octo/widget", 7, cloneDir, account, {
    viewerLogin: undefined,
    lastReview: undefined,
    reviewCommits: undefined,
  });

  let resolveLookup!: (v: unknown) => void;
  const lookupPromise = new Promise((resolve) => {
    resolveLookup = resolve;
  });

  gh.github.viewerLastReview = () =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    lookupPromise as Promise<any>;

  const attachPromise = review.attachLastReview(
    session,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { lookup: true, reviewDeps: { github: gh.github, connectivity: gh.connectivity } },
  );

  // Switch user to bob while lookup is in flight
  account.switchTo("token_bob", { id: "U_bob", login: "bob" });
  account.advance(60_000);
  await account.lease();

  // Resolve old user's lookup
  resolveLookup({
    login: "octocat",
    review: {
      oid: "1111111111111111111111111111111111111111",
      submittedAt: "2026-09-01T00:00:00Z",
      state: "APPROVED",
    },
    reviewCommits: ["1111111111111111111111111111111111111111"],
    reviewCommitsBefore: null,
  });
  await attachPromise;

  // Generation check in attachLastReview must prevent publishing old user's state
  assert.equal(session.viewerLogin, undefined);
  assert.equal(session.lastReview, undefined);
  assert.equal(session.reviewCommits, undefined);
});

/* ------------------------------------------------------------- M1 & M2 Tests */

function adopt(session: Session, ledger: import("../src/ledger.ts").Ledger): Session {
  if (session.ledger !== ledger) {
    Object.assign(ledger.state, session.state);
    session.state = ledger.state;
    session.ledger = ledger;
  }
  return session;
}

void test("M1: an open blocked in warmMergeCommits drops viewer state and sets viewerStale on user switch", async (t) => {
  const gh = fakeGitHub(t);
  const account = gh.account;
  await account.ready;
  const cloneDir = "/tmp/fake-m1-repo";
  const ref = { owner: "octo", repo: "widget", number: 7 };

  const cachedSession = makeFakeSession("octo/widget", 7, cloneDir, account, {
    viewerLogin: "octocat",
    reviewCommits: ["1111111111111111111111111111111111111111"],
  });

  let enteredWarm!: () => void;
  const warmEntered = new Promise<void>((resolve) => {
    enteredWarm = resolve;
  });
  let resolveWarm!: () => void;
  const warmBlocker = new Promise<void>((resolve) => {
    resolveWarm = resolve;
  });

  const manager = createSessionManager(
    (_r, l) => adopt(makeFakeSession("octo/widget", 7, cloneDir, account), l),
    {
      load: (_r, l) => ({
        session: adopt(cachedSession, l),
        reviewPayload: { pending: null, threads: [], conversation: [], timeline: [] },
      }),
    },
    undefined,
    {
      github: gh.github,
      connectivity: gh.connectivity,
      warmMergeCommits: async () => {
        enteredWarm();
        await warmBlocker;
      },
    },
  );

  const openPromise = manager.open(ref);
  await warmEntered;

  // Switch user while open is blocked in warmMergeCommits
  account.switchTo("token_bob", { id: "U_bob", login: "bob" });
  account.advance(60_000);
  await account.lease();

  // Now let warmMergeCommits resolve
  resolveWarm();

  const entry = await openPromise;
  assert.equal(
    entry.session.viewerLogin,
    undefined,
    "viewerLogin must be dropped on switch during open",
  );
  assert.equal(
    entry.session.lastReview,
    undefined,
    "lastReview must be dropped on switch during open",
  );
  assert.equal(
    entry.session.reviewCommits,
    undefined,
    "reviewCommits must be dropped on switch during open",
  );
  assert.equal(
    entry.reviewPayload,
    undefined,
    "reviewPayload must be discarded on switch during open",
  );
  assert.equal(
    entry.viewerStale,
    true,
    "viewerStale must be marked when principal changes during open",
  );
});

void test("M2: rebuild carry-over drops previous review state if principal changed", async (t) => {
  const repoDir = initRepo(t, "purr-m2-repo-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

  gh.respondAlways("reviews(last:100", "!error");

  const { server, answerOpen, pr, ref } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    gh,
  });
  t.after(() => void server.close());
  answerOpen();

  const resSession1 = await fetch(`${pr}/session`);
  assert.equal(resSession1.status, 200);

  const sessions = sessionsOf(server);
  assert.ok(sessions);
  const entry1 = sessions.peekEntry(ref);
  assert.ok(entry1);

  // Manually attach user 1 review state to session 1
  entry1.session.viewerLogin = "octocat";
  entry1.session.principal = { host: "github.com", userId: "U_octocat", login: "octocat" };
  entry1.session.lastReview = fakeLastReview;
  entry1.session.reviewCommits = [headOid];
  entry1.session.reviewCommitsBefore = "cursor-1";

  // Switch user to bob
  gh.account.switchTo("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  // Rebuild session: createOpenFn carries previous only if principal matches
  const rebuilt = await sessions.rebuild(ref);
  assert.equal(
    rebuilt.session.viewerLogin,
    undefined,
    "viewerLogin must not carry over from previous user",
  );
  assert.equal(
    rebuilt.session.lastReview,
    undefined,
    "lastReview must not carry over from previous user",
  );
  assert.equal(
    rebuilt.session.reviewCommits,
    undefined,
    "reviewCommits must not carry over from previous user",
  );
  assert.equal(
    rebuilt.session.reviewCommitsBefore,
    undefined,
    "reviewCommitsBefore must not carry over from previous user",
  );
});

/* ------------------------------------------------------------- M3: Real Server Subscriber Tests */

void test("M3: different-user switch through real server subscriber drops browse, viewer memo, and search yours keys", async (t) => {
  const repoDir = initRepo(t, "purr-m3-server-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

  gh.respondAlways(
    "search(query:",
    JSON.stringify({
      data: { search: { issueCount: 0, nodes: [] } },
    }),
  );
  gh.respondAlways(
    "viewer { id login }",
    JSON.stringify({
      data: {
        viewer: { login: "octocat" },
        repository: { pullRequest: { reviews: { nodes: [] } } },
      },
    }),
  );
  gh.respondAlways(
    "reviews(last:100",
    JSON.stringify({
      data: {
        viewer: { login: "octocat" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );

  const { server, answerOpen } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    gh,
  });
  t.after(() => void server.close());
  answerOpen();

  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const port = addr.port;

  // 1. Populate browse cache
  const bRes1 = await fetch(`http://127.0.0.1:${port}/api/prs/browse?scope=repo:octo/smoke`);
  assert.equal(bRes1.status, 200);

  // 2. Populate search yours cache (via search route with empty query and global scope)
  const sRes1 = await fetch(`http://127.0.0.1:${port}/api/prs/search?q=&scope=global`);
  assert.equal(sRes1.status, 200);

  // 3. Populate viewer memo
  const bootRes1 = await fetch(`http://127.0.0.1:${port}/api/boot`);
  assert.equal(bootRes1.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const bootData1 = (await bootRes1.json()) as { login?: string };
  assert.equal(bootData1.login, "octocat");

  const searchReqsCount = () =>
    gh.requests().filter((r) => JSON.stringify(r.body ?? "").includes("search(query:")).length;

  const countBeforeSwitch = searchReqsCount();

  // Switch user to bob through account transition
  gh.account.switchTo("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();
  assert.equal(gh.account.state().kind, "signed-in");

  // Verify browse cache dropped: second call fires a new search request to GitHub
  const bRes2 = await fetch(`http://127.0.0.1:${port}/api/prs/browse?scope=repo:octo/smoke`);
  assert.equal(bRes2.status, 200);
  assert.ok(
    searchReqsCount() > countBeforeSwitch,
    "browse cache must be dropped on principal change",
  );

  const countAfterBrowse = searchReqsCount();

  // Verify search yoursCache dropped: second search fires a new search request to GitHub
  const sRes2 = await fetch(`http://127.0.0.1:${port}/api/prs/search?q=&scope=global`);
  assert.equal(sRes2.status, 200);
  assert.ok(
    searchReqsCount() > countAfterBrowse,
    "search yoursCache must be dropped on principal change",
  );

  // Verify viewer memo dropped: boot returns bob
  gh.github.getViewerLogin = async () => "bob";
  const bootRes2 = await fetch(`http://127.0.0.1:${port}/api/boot`);
  assert.equal(bootRes2.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const bootData2 = (await bootRes2.json()) as { login?: string };
  assert.equal(bootData2.login, "bob");
});

void test("rotation keeps caches and session viewer state", async (t) => {
  const repoDir = initRepo(t, "purr-rot-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

  gh.respondAlways(
    "reviews(last:100",
    JSON.stringify({
      data: {
        viewer: { login: "octocat" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [
                {
                  id: "REV_1",
                  commit: { oid: headOid },
                  author: { login: "octocat" },
                  state: "APPROVED",
                  submittedAt: "2026-09-01T00:00:00Z",
                  viewerDidAuthor: true,
                },
              ],
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );

  const { server, answerOpen, pr, ref } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    gh,
  });
  t.after(() => void server.close());
  answerOpen();

  // Populate session by calling session route
  const resSession = await fetch(`${pr}/session`);
  assert.equal(resSession.status, 200);

  const sessions = sessionsOf(server);
  assert.ok(sessions);
  const entryBefore = sessions.peekEntry(ref);
  assert.ok(entryBefore);
  assert.equal(entryBefore.session.viewerLogin, "octocat");
  assert.deepEqual(entryBefore.session.reviewCommits, [headOid]);

  // Browse and search calls before rotation
  gh.respondAlways(
    "search(query:",
    JSON.stringify({
      data: { search: { issueCount: 0, nodes: [] } },
    }),
  );

  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const browseRes1 = await fetch(
    `http://127.0.0.1:${addr.port}/api/prs/browse?scope=repo:octo/smoke`,
  );
  assert.equal(browseRes1.status, 200);

  const searchRes1 = await fetch(`http://127.0.0.1:${addr.port}/api/prs/search?q=&scope=global`);
  assert.equal(searchRes1.status, 200);

  const requestsBeforeRotation = gh
    .requests()
    .filter((r) => JSON.stringify(r.body ?? "").includes("search(query:")).length;

  // Perform rotation (same userId U_octocat, new token)
  gh.account.switchTo("token_rotated", { id: "U_octocat", login: "octocat" });
  gh.account.advance(60_000);
  const lease = await gh.account.lease();
  assert.ok(lease.generation > 1);

  // Browse request under rotated token hits browse cache (no new search requests to gh)
  const browseRes2 = await fetch(
    `http://127.0.0.1:${addr.port}/api/prs/browse?scope=repo:octo/smoke`,
  );
  assert.equal(browseRes2.status, 200);

  // Search yours request under rotated token hits yoursCache (no new search requests to gh)
  const searchRes2 = await fetch(`http://127.0.0.1:${addr.port}/api/prs/search?q=&scope=global`);
  assert.equal(searchRes2.status, 200);

  const requestsAfterRotation = gh
    .requests()
    .filter((r) => JSON.stringify(r.body ?? "").includes("search(query:")).length;
  assert.equal(
    requestsAfterRotation,
    requestsBeforeRotation,
    "browse and search yours caches must be preserved across rotation",
  );

  // Session viewer state is preserved across rotation
  const entryAfter = sessions.peekEntry(ref);
  assert.ok(entryAfter);
  assert.equal(entryAfter.session.viewerLogin, "octocat");
  assert.deepEqual(entryAfter.session.reviewCommits, [headOid]);
});

void test("signed-out drops viewer state", async (t) => {
  const repoDir = initRepo(t, "purr-signout-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

  gh.respondAlways(
    "reviews(last:100",
    JSON.stringify({
      data: {
        viewer: { login: "octocat" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [
                {
                  id: "REV_1",
                  commit: { oid: headOid },
                  author: { login: "octocat" },
                  state: "APPROVED",
                  submittedAt: "2026-09-01T00:00:00Z",
                  viewerDidAuthor: true,
                },
              ],
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );

  const { server, answerOpen, pr, ref } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    gh,
  });
  t.after(() => void server.close());
  answerOpen();

  const resSession = await fetch(`${pr}/session`);
  assert.equal(resSession.status, 200);

  const sessions = sessionsOf(server);
  assert.ok(sessions);
  const entryBefore = sessions.peekEntry(ref);
  assert.ok(entryBefore);
  assert.equal(entryBefore.session.viewerLogin, "octocat");
  assert.deepEqual(entryBefore.session.reviewCommits, [headOid]);

  // Switch to signed-out
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  gh.account.switchTo(null as unknown as string, { id: "", login: "" });
  gh.account.advance(60_000);
  await gh.account.lease().catch(() => {});

  assert.equal(gh.account.state().kind, "signed-out");

  // The server subscriber should have dropped viewer state on open session
  const entryAfter = sessions.peekEntry(ref);
  assert.ok(entryAfter);
  assert.equal(entryAfter.session.viewerLogin, undefined);
  assert.equal(entryAfter.session.lastReview, undefined);
  assert.equal(entryAfter.session.reviewCommits, undefined);
  assert.equal(entryAfter.session.reviewCommitsBefore, undefined);
  assert.equal(entryAfter.reviewPayload, undefined);
});

void test("after a different-user change the next payload's review commits come only from the new fetch", async (t) => {
  const repoDir = initRepo(t, "purr-userchange-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

  // Setup viewerLastReview response for user 1 (octocat)
  gh.respondWhen(
    "reviews(last:100",
    JSON.stringify({
      data: {
        viewer: { login: "octocat" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [
                {
                  id: "REV_1",
                  commit: { oid: headOid },
                  author: { login: "octocat" },
                  state: "APPROVED",
                  submittedAt: "2026-09-01T00:00:00Z",
                  viewerDidAuthor: true,
                },
              ],
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );

  const { server, answerOpen, pr, ref } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    gh,
  });
  t.after(() => void server.close());
  answerOpen();

  const resSession1 = await fetch(`${pr}/session`);
  assert.equal(resSession1.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const data1 = (await resSession1.json()) as SessionPayload;
  assert.equal(data1.viewerLogin, "octocat");

  const sessions = sessionsOf(server);
  assert.ok(sessions);
  const entry1 = sessions.peekEntry(ref);
  assert.ok(entry1);
  assert.deepEqual(entry1.session.reviewCommits, [headOid]);

  // Update response for viewerLastReview to return Bob's review commits
  gh.respondAlways(
    "reviews(last:100",
    JSON.stringify({
      data: {
        viewer: { login: "bob" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [
                {
                  id: "REV_2",
                  commit: { oid: baseOid },
                  author: { login: "bob" },
                  state: "APPROVED",
                  submittedAt: "2026-09-02T00:00:00Z",
                  viewerDidAuthor: true,
                },
              ],
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );

  // Switch to user 2 (bob)
  gh.account.switchTo("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();
  const bobState = gh.account.state();
  assert.equal(bobState.kind, "signed-in");
  assert.equal(bobState.principal.login, "bob");

  // The next session request refetches fresh
  const resSession2 = await fetch(`${pr}/session`);
  assert.equal(resSession2.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const data2 = (await resSession2.json()) as SessionPayload;
  assert.equal(data2.viewerLogin, "bob");

  const entry2 = sessions.peekEntry(ref);
  assert.ok(entry2);
  assert.equal(entry2.session.viewerLogin, "bob");
  assert.deepEqual(entry2.session.reviewCommits, [baseOid]);
  assert.equal(
    entry2.session.reviewCommits?.includes(headOid),
    false,
    "old user's review commit must not be merged in",
  );
});

void test("M3: unverified -> signed-in as someone else drops viewer state through lastKnownPrincipal", async (t) => {
  const gh = fakeGitHub(t);
  const repoDir = initRepo(t, "purr-m3-unver-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];

  gh.respondAlways(
    "reviews(last:100",
    JSON.stringify({
      data: {
        viewer: { login: "octocat" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );

  const { server, answerOpen, pr, ref } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    gh,
  });
  t.after(() => void server.close());
  answerOpen();

  const resSession1 = await fetch(`${pr}/session`);
  assert.equal(resSession1.status, 200);

  const sessions = sessionsOf(server);
  assert.ok(sessions);
  const entry1 = sessions.peekEntry(ref);
  assert.ok(entry1);
  entry1.session.viewerLogin = "octocat";
  entry1.session.principal = { host: "github.com", userId: "U_octocat", login: "octocat" };

  // Switch to unknown token with bob
  gh.account.switchTo("token_unknown_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  // Transition through unverified to signed-in as Bob
  await gh.account.lease();
  const state = gh.account.state();
  assert.equal(state.kind, "signed-in");
  assert.equal(state.principal.login, "bob");

  // Server subscriber recognized lastKnownPrincipal (octocat) !== next (bob)
  assert.equal(entry1.session.viewerLogin, undefined);
  assert.equal(entry1.viewerStale, true);
});

void test("lastReviewPayloads: generation fence discards payload if account generation changed in flight", async (t) => {
  const gh = fakeGitHub(t);
  const repoDir = initRepo(t, "purr-lrp-fence-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const session = makeFakeSession("octo/smoke", 1, repoDir, gh.account, {
    head: headOid,
    base: baseOid,
  });

  const lastReviewPayloads = new Map<string, ReviewPayload>();

  // While getPendingReview is in flight, switch user to bob
  gh.github.getPendingReview = async () => {
    gh.account.switchTo("token_bob", { id: "U_bob", login: "bob" });
    gh.account.advance(60_000);
    await gh.account.lease();
    return null;
  };
  gh.github.listReviewThreads = async () => [];
  gh.github.listConversationComments = async () => [];
  gh.github.listTimeline = async () => [];

  await reviewPayload(session, false, {
    github: gh.github,
    connectivity: gh.connectivity,
    lastReviewPayloads,
  });

  assert.equal(
    lastReviewPayloads.size,
    0,
    "lastReviewPayloads must not cache payload when account generation changed",
  );
});

void test("updateReviewPayload: generation fence prevents adoption if account generation changed in flight", async (t) => {
  const repoDir = initRepo(t, "purr-urp-fence-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

  const { server, answerOpen, pr, ref } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    gh,
  });
  t.after(() => void server.close());
  answerOpen();

  // Open the session first
  const resSession = await fetch(`${pr}/session`);
  assert.equal(resSession.status, 200);

  const sessions = sessionsOf(server);
  assert.ok(sessions);
  const entry = sessions.peekEntry(ref);
  assert.ok(entry);
  entry.reviewPayload = undefined;
  entry.reviewAdoptedSeq = 0;
  entry.reviewPayloadStale = true;

  // While getPendingReview is in flight, switch user to bob
  gh.github.getPendingReview = async () => {
    gh.account.switchTo("token_bob", { id: "U_bob", login: "bob" });
    gh.account.advance(60_000);
    await gh.account.lease();
    return null;
  };
  gh.github.listReviewThreads = async () => [];
  gh.github.listConversationComments = async () => [];
  gh.github.listTimeline = async () => [];

  const res = await fetch(`${pr}/review?refresh=1`);
  assert.equal(res.status, 200);

  // Because account generation changed, updateReviewPayload must NOT adopt reviewPayload
  assert.equal(entry.reviewPayload, undefined, "entry.reviewPayload must not be adopted");
  assert.equal(entry.reviewAdoptedSeq, 0, "reviewAdoptedSeq must not advance");
  assert.equal(entry.reviewPayloadStale, true, "reviewPayloadStale must not be cleared");
});

void test("pageOlderReviews: generation fence discards older commits if account generation changed in flight", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const root = tmpDir(t, "purr-por-fence-");
  const s2 = buildSinceScenarios(root)[1]!;
  const session = sinceSessionFor(root, s2, []);
  session.reviewCommitsBefore = "cursor-1";

  const gh = fakeGitHub(t, { defaultDeny: true, connectivity: defaultConnectivity });
  session.account = gh.account;
  session.deps = { github: gh.github, connectivity: gh.connectivity };

  gh.respondWhen(
    "reviews(last:100,before:",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviews: {
              pageInfo: { hasPreviousPage: true, startCursor: "cursor-2" },
              nodes: [{ submittedAt: "2026-08-01T00:00:00Z", commit: { oid: s2.reviewed } }],
            },
          },
        },
      },
    }),
  );

  // While olderReviewCommits is in flight, switch user to bob
  const origOlder = gh.github.olderReviewCommits.bind(gh.github);
  gh.github.olderReviewCommits = async (repo, number, before) => {
    gh.account.switchTo("token_bob", { id: "U_bob", login: "bob" });
    gh.account.advance(60_000);
    await gh.account.lease();
    return origOlder(repo, number, before);
  };

  await ensureScopesForRequest(
    session,
    new URL(`http://x/?since=${s2.reviewed}`),
    null,
    ALL_SCOPE_PARAMS,
  );

  assert.deepEqual(
    session.reviewCommits,
    [],
    "older commits must not be adopted on generation mismatch",
  );
  assert.equal(
    session.reviewCommitsBefore,
    "cursor-1",
    "cursor must not advance on generation mismatch",
  );
});

void test("openOn build path: principal change drops viewer state, and GET session re-runs importViewedStates on viewerStale", async (t) => {
  const repoDir = initRepo(t, "purr-bp-open-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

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

  gh.respondAlways(
    "reviews(last:100",
    JSON.stringify({
      data: {
        viewer: { login: "bob" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [
                {
                  id: "REV_BOB",
                  commit: { oid: headOid },
                  author: { login: "bob" },
                  state: "APPROVED",
                  submittedAt: "2026-09-02T00:00:00Z",
                  viewerDidAuthor: true,
                },
              ],
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );

  // Hook pullRequestFor (which runs during openFn in the build path) to switch account to bob
  const origPullRequestFor = gh.github.pullRequestFor.bind(gh.github);
  gh.github.pullRequestFor = async (repo, number, opts) => {
    gh.account.switchTo("token_bob", { id: "U_bob", login: "bob" });
    gh.account.advance(60_000);
    await gh.account.lease();
    return origPullRequestFor(repo, number, opts);
  };

  const { server, answerOpen, pr, ref } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    files: [{ path: "file.txt", additions: 1, deletions: 0 }],
    changedFiles: 1,
    gh,
  });
  t.after(() => void server.close());
  answerOpen();

  const sessions = sessionsOf(server);
  assert.ok(sessions);

  // First open via sessions.open(ref) to verify openOn build-path behavior directly
  const entry = await sessions.open(ref);
  assert.equal(
    entry.viewerStale,
    true,
    "openOn must set viewerStale when principal changed in build path",
  );
  assert.equal(
    entry.session.viewerLogin,
    undefined,
    "openOn must drop viewerLogin on principal change",
  );
  assert.equal(
    entry.session.state.marks.length,
    0,
    "openOn must skip importViewedStates when principal changed",
  );

  // Next, GET session handles viewerStale
  const resSession = await fetch(`${pr}/session`);
  assert.equal(resSession.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const data = (await resSession.json()) as SessionPayload;
  assert.equal(data.viewerLogin, "bob");
  assert.equal(entry.viewerStale, false, "GET session must clear viewerStale");
  assert.ok(
    entry.session.state.marks.length > 0 &&
      entry.session.state.marks.some((m) => m.path === "file.txt"),
    "GET session must run importViewedStates when handling viewerStale",
  );
});
