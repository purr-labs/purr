import { test, type TestContext } from "node:test";
import { editSessionPr, sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

import type {
  ConversationCommentPayload,
  LastReviewPayload,
  ReviewPayload,
  SessionPayload,
  PrIdentity,
} from "@purr/api-types";
import { createPoller } from "../src/poller.ts";
import type { PullRequest } from "../src/github.ts";
import * as review from "../src/review.ts";
import type { GitHubSession } from "../src/review.ts";
import * as sessionCache from "../src/sessionCache.ts";
import type {
  SessionCacheDeps,
  SessionWriterDeps,
  SessionWriteContext,
} from "../src/sessionCache.ts";
import { createBaseChangeDeps } from "../src/baseChange.ts";
import { createScopeDeps } from "../src/scopeResolver.ts";
import { createPrBrowser, type PrBrowseRemoteOutcome } from "../src/browse.ts";
import { createPrIdentityProvider } from "../src/prIdentity.ts";
import { createCache, createDisposerScope, type DisposerScope } from "../src/cache.ts";
import {
  createSessionManager,
  type SessionEntry,
  type PrRef,
  type ViewerRefreshOutcome,
} from "../src/sessions.ts";
import { AccountChangedError, type Account } from "../src/account/account.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { createInMemorySecretStore, ghIdentity } from "./helpers/accountFakes.ts";
import { ALL_SCOPE_PARAMS, ensureScopesForRequest } from "../src/requestScopes.ts";
import {
  offlineReviewPayload,
  refreshViewerState,
  reviewPayload,
  triggerViewerRefresh,
} from "../src/engine.ts";
import { serverControllersOf, sessionsOf, startServer } from "../src/server.ts";
import { defaultConnectivity, resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { buildSinceScenarios, sessionFor as sinceSessionFor } from "./helpers/sinceScenarios.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { withLedger, emptyReviewState, testLedger, testOwners } from "./helpers/ledger.ts";
import { initRepo, commitFile, startPrServer, boundOf } from "./helpers/prServer.ts";
import { getOrCreateAppDispatch } from "../src/appDispatch.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { splitReviewPayload, type SharedReview, type ViewerReview } from "../src/prLayers.ts";
import { legacyKey } from "../src/providers/github/prKeys.ts";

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
    },
  ],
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

const reviewCaches = (account: Account, s: DisposerScope) => ({
  sharedReviews: createCache<string, SharedReview>(
    {
      name: "sharedReviews",
      invalidation: { on: "shared" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 100,
    },
    { account, scope: s },
    (k) => k,
  ),
  viewerReviews: createCache<string, ViewerReview>(
    {
      name: "viewerReviews",
      invalidation: { on: "generation" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 100,
    },
    { account, scope: s },
    (k) => k,
  ),
});

/** Stores `payload` the way the server does: both layers, from one split. */
const putReview = (
  reviews: ReturnType<typeof reviewCaches>,
  key: string,
  payload: ReviewPayload,
): void => {
  const { shared, viewer } = splitReviewPayload(payload);
  reviews.sharedReviews.put(key, { kind: "ok", value: shared });
  reviews.viewerReviews.put(key, { kind: "ok", value: viewer });
};

const conversationComment = (id: string, body: string): ConversationCommentPayload => ({
  id,
  databaseId: 1,
  author: "octocat",
  body,
  createdAt: "2026-09-01T00:00:00Z",
  url: `https://github.com/octo/smoke/pull/1#issuecomment-${id}`,
  viewerCanUpdate: true,
  viewerCanDelete: true,
  reactions: [],
});

const makeFakeSession = (
  repo: string,
  number: number,
  dir: string,
  account: ReturnType<typeof fakeAccount>,
  extra?: Partial<GitHubSession>,
): GitHubSession => {
  const scope = extra?.owner?.scope ?? createDisposerScope();
  const owner = extra?.owner ?? { scope, account };
  return {
    repo,
    ...sessionChangeOf(fakePullRequest(repo, number)),
    head: "1111111111111111111111111111111111111111",
    base: "0000000000000000000000000000000000000000",
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    clone: { managed: true, history: "full" },
    viewerLogin: "viewer",
    principal: { host: "github.com", userId: "U_viewer", login: "viewer" },
    lastReview: fakeLastReview,
    owner,
    account,
    ...extra,
    snapshotId: extra?.snapshotId ?? "snapshot-test",
  };
};

const mockSessionManager = (entry: SessionEntry): import("../src/sessions.ts").SessionManager => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return { peekEntry: () => entry } as unknown as import("../src/sessions.ts").SessionManager;
};

/** The shared session file holds nothing that depends on the viewer. */
const assertNoViewerData = (sharedFile: string): void => {
  const compact = JSON.stringify(JSON.parse(readFileSync(sharedFile, "utf8")));
  for (const needle of [
    "principal",
    "viewerLogin",
    "lastReview",
    "reviewCommits",
    "viewerCan",
    "viewerHasReacted",
    '"pending":true',
  ]) {
    assert.ok(!compact.includes(needle), `shared file must not contain ${needle}`);
  }
};

/* ------------------------------------------------------------- GitHubSession Cache Tests */

void test("restore under another principal keeps the commit list and files, drops every viewer field (session principal, viewer login, last review, review commits, review payload, pending review), and marks viewerStale", async (t) => {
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
    readdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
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
    pending: {
      id: "pending-1",
      body: "pending body",
    },
    threads: [],
    conversation: [],
    timeline: [],
  };

  sessionCache.saveSession(
    ref,
    session,
    fakeReview,
    "github.com",
    { ...deps, account: accountUser1 },
    {
      principal: { host: "github.com", userId: "U_user1" },
      generation: accountUser1.generation(),
      viewerStale: false,
    },
  );

  // User 2 loads cache file written by User 1: restored with viewerStale: true, all viewer fields dropped
  const restoredUser2 = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    accountUser2,
    deps,
  );
  assert.equal(restoredUser2.outcome, "restored");
  if (restoredUser2.outcome !== "restored") throw new Error("expected restored");
  assert.equal(restoredUser2.viewerStale, true);
  assert.equal(restoredUser2.session.principal, undefined);
  assert.equal(restoredUser2.session.viewerLogin, undefined);
  assert.equal(restoredUser2.session.lastReview, undefined);
  assert.equal(restoredUser2.session.reviewCommits, undefined);
  assert.equal(restoredUser2.session.reviewCommitsBefore, undefined);
  assert.equal(restoredUser2.reviewPayload, undefined);
  assert.equal(restoredUser2.session.head, session.head);
  assert.equal(restoredUser2.session.base, session.base);
  assert.equal(restoredUser2.session.repo, session.repo);

  // User 1 loads cache file written by User 1: accepted with viewer fields
  const restoredUser1 = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    accountUser1,
    deps,
  );
  assert.equal(restoredUser1.outcome, "restored", "cache file of user 1 must load for user 1");
  assert.equal(restoredUser1.session.viewerLogin, "viewer");
  assert.deepEqual(restoredUser1.session.lastReview, fakeLastReview);
  assert.deepEqual(restoredUser1.session.reviewCommits, [
    "1111111111111111111111111111111111111111",
  ]);
  assert.equal(restoredUser1.session.account, accountUser1);
  assert.ok(restoredUser1.reviewPayload);
  assert.equal(restoredUser1.viewerStale, false);
});

void test("while viewerStale, every writer in Contract 3 leaves the viewer file unchanged and writes no viewer data", async (t) => {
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
    readdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
  };

  const accountUser1 = fakeAccount({ login: "user1", userId: "U_user1" });
  await accountUser1.ready;

  const session = makeFakeSession("octo/widget", 7, cloneDir, accountUser1);
  const fakeReview: ReviewPayload = {
    pending: null,
    threads: [],
    conversation: [],
    timeline: [],
  };

  sessionCache.saveSession(
    ref,
    session,
    fakeReview,
    "github.com",
    { ...deps, account: accountUser1 },
    {
      principal: { host: "github.com", userId: "U_user1" },
      generation: accountUser1.generation(),
      viewerStale: false,
    },
  );

  const sharedPath = sessionCache.sessionCacheFile(ref, "github.com", deps);
  const viewerPath = sessionCache.sessionViewerFile(ref, "github.com", "U_user1", deps);
  const otherViewerPath = sessionCache.sessionViewerFile(ref, "github.com", "U_user2", deps);
  const initialViewer = readFileSync(viewerPath, "utf8");
  const assertViewerUntouched = (writer: string): void => {
    assert.equal(
      readFileSync(viewerPath, "utf8"),
      initialViewer,
      `${writer} must leave the viewer file unchanged`,
    );
    assert.ok(!existsSync(otherViewerPath), `${writer} must write no viewer file for user2`);
    assertNoViewerData(sharedPath);
  };

  const accountUser2 = fakeAccount({ login: "user2", userId: "U_user2" });
  await accountUser2.ready;

  const writerDeps: SessionWriterDeps = { ...deps, account: accountUser2 };
  const staleContext: SessionWriteContext = {
    principal: { host: "github.com", userId: "U_user2" },
    generation: accountUser2.generation(),
    viewerStale: true,
  };

  // 1. saveSession refuses while viewerStale
  const res1 = sessionCache.saveSession(
    ref,
    session,
    fakeReview,
    "github.com",
    writerDeps,
    staleContext,
  );
  assert.equal(res1.outcome, "stale-aborted");
  assertViewerUntouched("saveSession");

  // 2. saveReviewPayload refuses while viewerStale
  const res2 = sessionCache.saveReviewPayload(
    ref,
    fakeReview,
    "github.com",
    writerDeps,
    staleContext,
  );
  assert.equal(res2.outcome, "stale-aborted");
  assertViewerUntouched("saveReviewPayload");

  // 3. invalidateReviewPayload refuses while viewerStale
  const res3 = sessionCache.invalidateReviewPayload(ref, "github.com", writerDeps, staleContext);
  assert.equal(res3.outcome, "stale-aborted");
  assertViewerUntouched("invalidateReviewPayload");
});

void test("identity: remaining call sites pass viewerStale and preserve file after mismatched restore", async (t) => {
  const cache = tmpDir(t, "purr-ident-cache-");
  const cloneDir = tmpDir(t, "purr-ident-repo-");
  const ref = { owner: "octo", repo: "widget", number: 7 };

  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    readdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
  };

  const accountUser1 = fakeAccount({ login: "user1", userId: "U_user1" });
  await accountUser1.ready;

  const session = makeFakeSession("octo/widget", 7, cloneDir, accountUser1);
  sessionCache.saveSession(
    ref,
    session,
    undefined,
    "github.com",
    { ...deps, account: accountUser1 },
    {
      principal: { host: "github.com", userId: "U_user1" },
      generation: accountUser1.generation(),
      viewerStale: false,
    },
  );

  const sharedPath = sessionCache.sessionCacheFile(ref, "github.com", deps);
  const viewerPath = sessionCache.sessionViewerFile(ref, "github.com", "U_user1", deps);
  const initialViewer = readFileSync(viewerPath, "utf8");

  const accountUser2 = fakeAccount({ login: "user2", userId: "U_user2" });
  await accountUser2.ready;

  // Restore under user2: restored with viewerStale: true
  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    accountUser2,
    deps,
  );
  assert.equal(restored.outcome, "restored");
  if (restored.outcome !== "restored") throw new Error("expected restored");
  assert.equal(restored.viewerStale, true);

  // Calling saveSession on the restored session with viewerStale: true writes no viewer data and preserves user1's viewer file
  const curState = accountUser2.state();
  const curPrincipal = curState.kind === "signed-in" ? curState.principal : null;
  const res = sessionCache.saveSession(
    ref,
    restored.session,
    undefined,
    "github.com",
    { ...deps, account: accountUser2 },
    {
      principal: curPrincipal,
      generation: accountUser2.generation(),
      viewerStale: restored.viewerStale,
    },
  );
  assert.equal(res.outcome, "stale-aborted");
  assert.equal(
    readFileSync(viewerPath, "utf8"),
    initialViewer,
    "saveSession with viewerStale must preserve user1's viewer file",
  );
  assert.ok(!existsSync(sessionCache.sessionViewerFile(ref, "github.com", "U_user2", deps)));
  assertNoViewerData(sharedPath);
});

void test("the file is rewritten under the new principal only after refreshViewerState returns 'published'", async (t) => {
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
    readdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
  };

  const accountUser1 = fakeAccount({ login: "user1", userId: "U_user1" });
  await accountUser1.ready;

  const session = makeFakeSession("octo/widget", 7, cloneDir, accountUser1);
  const fakeReview: ReviewPayload = {
    pending: null,
    threads: [],
    conversation: [],
    timeline: [],
  };

  sessionCache.saveSession(
    ref,
    session,
    fakeReview,
    "github.com",
    { ...deps, account: accountUser1 },
    {
      principal: { host: "github.com", userId: "U_user1" },
      generation: accountUser1.generation(),
      viewerStale: false,
    },
  );

  const accountUser2 = fakeAccount({ login: "user2", userId: "U_user2" });
  await accountUser2.ready;

  // Restore under user2
  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    accountUser2,
    deps,
  );
  assert.equal(restored.outcome, "restored");
  if (restored.outcome !== "restored") throw new Error("expected restored");
  assert.equal(restored.viewerStale, true);

  const user1File = sessionCache.sessionViewerFile(ref, "github.com", "U_user1", deps);
  const user2File = sessionCache.sessionViewerFile(ref, "github.com", "U_user2", deps);
  assert.ok(existsSync(user1File), "user1's viewer file stays before refresh");
  assert.ok(!existsSync(user2File), "no viewer file for user2 before refresh");

  restored.session.ledger.attach(restored.session);
  const entry: SessionEntry = {
    session: restored.session,
    commitViews: async () => [],
    viewerStale: true,
    reviewStaleGen: 0,
    reviewEpoch: 1,
    reviewAdoptedSeq: 0,
  };

  const gh = fakeGitHub(t);
  gh.account = accountUser2;
  gh.github.viewerLastReview = async () => ({
    login: "user2",
    review: null,
    reviewCommits: [],
    reviewCommitsBefore: null,
    baseChanges: [],
    baseTip: null,
  });

  const testScope = createDisposerScope();
  t.after(() => testScope.dispose());

  const outcome = await refreshViewerState(ref, entry, {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    account: accountUser2,
    connectivity: defaultConnectivity,
    github: gh.github,
    sessions: mockSessionManager(entry),
    serverDisposerScope: testScope,
    useSessionCache: true,
    sessionCacheDeps: deps,
    getReviewPayload: async () => fakeReview,
  });

  assert.equal(outcome, "published");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const fileAfter = JSON.parse(readFileSync(user2File, "utf8")) as sessionCache.CachedViewerFile;
  assert.equal(
    fileAfter.principal.userId,
    "U_user2",
    "viewer file after refresh must be written under user2",
  );
  assert.equal(fileAfter.viewerLogin, "user2");
  assert.equal(entry.viewerStale, false);
});

void test("a viewer refresh whose read began before an own write's re-read does not replace it", async (t) => {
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
    readdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
  };

  const accountUser1 = fakeAccount({ login: "user1", userId: "U_user1" });
  await accountUser1.ready;

  const session = makeFakeSession("octo/widget", 7, cloneDir, accountUser1);
  const fakeReview: ReviewPayload = {
    pending: null,
    threads: [],
    conversation: [],
    timeline: [],
  };

  sessionCache.saveSession(
    ref,
    session,
    fakeReview,
    "github.com",
    { ...deps, account: accountUser1 },
    {
      principal: { host: "github.com", userId: "U_user1" },
      generation: accountUser1.generation(),
      viewerStale: false,
    },
  );

  const accountUser2 = fakeAccount({ login: "user2", userId: "U_user2" });
  await accountUser2.ready;

  // Restore under user2
  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    accountUser2,
    deps,
  );
  assert.equal(restored.outcome, "restored");
  if (restored.outcome !== "restored") throw new Error("expected restored");
  assert.equal(restored.viewerStale, true);

  const user1File = sessionCache.sessionViewerFile(ref, "github.com", "U_user1", deps);
  const user2File = sessionCache.sessionViewerFile(ref, "github.com", "U_user2", deps);
  assert.ok(existsSync(user1File), "user1's viewer file stays before refresh");
  assert.ok(!existsSync(user2File), "no viewer file for user2 before refresh");

  restored.session.ledger.attach(restored.session);
  const entry: SessionEntry = {
    session: restored.session,
    commitViews: async () => [],
    viewerStale: true,
    reviewStaleGen: 0,
    reviewEpoch: 1,
    reviewAdoptedSeq: 0,
  };

  const gh = fakeGitHub(t);
  gh.account = accountUser2;
  gh.github.viewerLastReview = async () => ({
    login: "user2",
    review: null,
    reviewCommits: [],
    reviewCommitsBefore: null,
    baseChanges: [],
    baseTip: null,
  });

  const testScope = createDisposerScope();
  t.after(() => testScope.dispose());

  const newerReview: ReviewPayload = {
    pending: null,
    threads: [],
    conversation: [],
    timeline: [],
    stamp: { epoch: 1, revision: 2 },
  };

  const outcome = await refreshViewerState(ref, entry, {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    account: accountUser2,
    connectivity: defaultConnectivity,
    github: gh.github,
    sessions: mockSessionManager(entry),
    serverDisposerScope: testScope,
    useSessionCache: true,
    sessionCacheDeps: deps,
    // An own write's re-read starts and is adopted while this read is in flight.
    getReviewPayload: async () => {
      entry.reviewAdoptedSeq = Number.MAX_SAFE_INTEGER;
      entry.reviewPayload = newerReview;
      return fakeReview;
    },
  });

  assert.equal(outcome, "published");
  assert.equal(entry.reviewPayload, newerReview, "the newer adopted answer stands");
  assert.equal(
    entry.reviewAdoptedSeq,
    Number.MAX_SAFE_INTEGER,
    "the adopted revision never moves back",
  );
  assert.equal(entry.viewerStale, false);
});
void test("refreshViewerState: the review-payload read failing after the last-review read succeeded publishes nothing, keeps viewerStale, returns 'failed'; a 'none' last review is a success; an offline fallback payload is a failure", async (t) => {
  const cloneDir = tmpDir(t, "purr-ref-repo-");
  const ref = { owner: "octo", repo: "widget", number: 7 };
  const account = fakeAccount({ login: "bob", userId: "U_bob" });
  await account.ready;

  const testScope = createDisposerScope();
  t.after(() => testScope.dispose());

  // Part A: review-payload read failing after last-review succeeded publishes nothing, keeps viewerStale, returns "failed"
  {
    const session = makeFakeSession("octo/widget", 7, cloneDir, account, {
      viewerLogin: undefined,
      principal: undefined,
    });
    session.ledger.attach(session);
    const entry: SessionEntry = {
      session,
      commitViews: async () => [],
      viewerStale: true,
      reviewStaleGen: 0,
      reviewEpoch: 1,
      reviewAdoptedSeq: 0,
    };
    const gh = fakeGitHub(t);
    gh.account = account;
    gh.github.viewerLastReview = async () => ({
      login: "bob",
      review: null,
      reviewCommits: [],
      reviewCommitsBefore: null,
      baseChanges: [],
      baseTip: null,
    });

    const outcome = await refreshViewerState(ref, entry, {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      account,
      connectivity: defaultConnectivity,
      github: gh.github,
      sessions: mockSessionManager(entry),
      serverDisposerScope: testScope,
      useSessionCache: false,
      getReviewPayload: async () => {
        throw new Error("network error fetching payload");
      },
    });
    assert.equal(outcome, "failed");
    assert.equal(entry.viewerStale, true);
    assert.equal(session.viewerLogin, undefined);
  }

  // Part B: a "none" last review is a success
  {
    const session = makeFakeSession("octo/widget", 7, cloneDir, account, {
      viewerLogin: undefined,
      principal: undefined,
    });
    session.ledger.attach(session);
    const entry: SessionEntry = {
      session,
      commitViews: async () => [],
      viewerStale: true,
      reviewStaleGen: 0,
      reviewEpoch: 1,
      reviewAdoptedSeq: 0,
    };
    const gh = fakeGitHub(t);
    gh.account = account;
    gh.github.viewerLastReview = async () => ({
      login: "bob",
      review: null,
      reviewCommits: [],
      reviewCommitsBefore: null,
      baseChanges: [],
      baseTip: null,
    });
    const fakeReview: ReviewPayload = {
      pending: null,
      threads: [],
      conversation: [],
      timeline: [],
    };
    const outcome = await refreshViewerState(ref, entry, {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      account,
      connectivity: defaultConnectivity,
      github: gh.github,
      sessions: mockSessionManager(entry),
      serverDisposerScope: testScope,
      useSessionCache: false,
      getReviewPayload: async () => fakeReview,
    });
    assert.equal(outcome, "published");
    assert.equal(entry.viewerStale, false);
    assert.equal(session.viewerLogin, "bob");
    assert.equal(session.lastReview, null);
  }

  // Part C: an offline fallback payload is a failure
  {
    const session = makeFakeSession("octo/widget", 7, cloneDir, account, {
      viewerLogin: undefined,
      principal: undefined,
    });
    session.ledger.attach(session);
    const entry: SessionEntry = {
      session,
      commitViews: async () => [],
      viewerStale: true,
      reviewStaleGen: 0,
      reviewEpoch: 1,
      reviewAdoptedSeq: 0,
    };
    const gh = fakeGitHub(t);
    gh.account = account;
    gh.github.viewerLastReview = async () => ({
      login: "bob",
      review: null,
      reviewCommits: [],
      reviewCommitsBefore: null,
      baseChanges: [],
      baseTip: null,
    });
    const offlinePayload: ReviewPayload = {
      offline: true,
      pending: null,
      threads: [],
      conversation: [],
      timeline: [],
    };
    const outcome = await refreshViewerState(ref, entry, {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      account,
      connectivity: defaultConnectivity,
      github: gh.github,
      sessions: mockSessionManager(entry),
      serverDisposerScope: testScope,
      useSessionCache: false,
      getReviewPayload: async () => offlinePayload,
    });
    assert.equal(outcome, "failed");
    assert.equal(entry.viewerStale, true);
    assert.equal(session.viewerLogin, undefined);
  }
});

void test("refreshViewerState: a read that finishes after the you set changed keeps viewerStale and installs nothing; a published read saves the set it read with", async (t) => {
  const cache = tmpDir(t, "purr-id-cache-");
  const cloneDir = tmpDir(t, "purr-ref-repo-");
  const ref = { owner: "octo", repo: "widget", number: 7 };
  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    readdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
  };
  const account = fakeAccount({ login: "bob", userId: "U_bob" });
  await account.ready;
  const testScope = createDisposerScope();
  t.after(() => testScope.dispose());
  const fakeReview: ReviewPayload = { pending: null, threads: [], conversation: [], timeline: [] };
  const entryOf = (): SessionEntry => {
    const session = makeFakeSession("octo/widget", 7, cloneDir, account, {
      viewerLogin: undefined,
      principal: undefined,
    });
    session.ledger.attach(session);
    return {
      session,
      commitViews: async () => [],
      viewerStale: true,
      reviewStaleGen: 0,
      reviewEpoch: 1,
      reviewAdoptedSeq: 0,
    };
  };
  const viewerFile = sessionCache.sessionViewerFile(ref, "github.com", "U_bob", deps);

  // The set shrinks while the last-review read is in flight.
  {
    const entry = entryOf();
    let you: string[] = ["bob", "carol", "dave"];
    const gh = fakeGitHub(t);
    gh.account = account;
    gh.github.viewerLastReview = async () => {
      you = ["bob", "carol"];
      return {
        login: "bob",
        review: null,
        reviewCommits: [],
        reviewCommitsBefore: null,
        baseChanges: [],
        baseTip: null,
      };
    };
    const outcome = await refreshViewerState(ref, entry, {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => you,
      account,
      connectivity: defaultConnectivity,
      github: gh.github,
      sessions: mockSessionManager(entry),
      serverDisposerScope: testScope,
      useSessionCache: true,
      sessionCacheDeps: deps,
      getReviewPayload: async () => fakeReview,
    });
    assert.notEqual(outcome, "published");
    assert.equal(
      entry.viewerStale,
      true,
      "the session stays dirty for a read with the current set",
    );
    assert.equal(entry.session.viewerLogin, undefined, "nothing was installed");
    assert.ok(!existsSync(viewerFile), "nothing was saved");
    // The last-review read itself answers failed: every path that reads it shares the fence.
    you = ["bob", "carol", "dave"];
    const read = await review.readLastReview(entry.session, {
      capabilities: PROVIDER_COLUMNS.github,
      github: gh.github,
      connectivity: defaultConnectivity,
      youLogins: () => you,
    });
    assert.equal(read.kind, "failed");
  }

  // The set shrinks after the last-review read answered, while the review payload is read.
  {
    const entry = entryOf();
    let you: string[] = ["bob", "carol", "dave"];
    const gh = fakeGitHub(t);
    gh.account = account;
    gh.github.viewerLastReview = async () => ({
      login: "bob",
      review: null,
      reviewCommits: [],
      reviewCommitsBefore: null,
      baseChanges: [],
      baseTip: null,
    });
    const outcome = await refreshViewerState(ref, entry, {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => you,
      account,
      connectivity: defaultConnectivity,
      github: gh.github,
      sessions: mockSessionManager(entry),
      serverDisposerScope: testScope,
      useSessionCache: true,
      sessionCacheDeps: deps,
      getReviewPayload: async () => {
        you = ["bob", "carol"];
        return fakeReview;
      },
    });
    assert.equal(outcome, "stale");
    assert.equal(entry.viewerStale, true);
    assert.equal(entry.session.viewerLogin, undefined);
    assert.ok(!existsSync(viewerFile));
  }

  // The set changes after the result is installed but before it is saved: the saved set is the
  // one the read used, so a restart still sees the mismatch.
  {
    const entry = entryOf();
    let you: string[] = ["bob", "carol"];
    const gh = fakeGitHub(t);
    gh.account = account;
    gh.github.viewerLastReview = async () => ({
      login: "bob",
      review: null,
      reviewCommits: [],
      reviewCommitsBefore: null,
      baseChanges: [],
      baseTip: null,
    });
    const outcome = await refreshViewerState(ref, entry, {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => you,
      account,
      connectivity: defaultConnectivity,
      github: gh.github,
      sessions: mockSessionManager(entry),
      serverDisposerScope: testScope,
      useSessionCache: true,
      sessionCacheDeps: deps,
      getReviewPayload: async () => fakeReview,
      onReviewAdopted: () => {
        you = ["bob", "carol", "erin"];
      },
    });
    assert.equal(outcome, "published");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side read of the server's own file
    const saved = JSON.parse(readFileSync(viewerFile, "utf8")) as sessionCache.CachedViewerFile;
    assert.deepEqual(saved.you, ["bob", "carol"]);
  }
});

void test("found last review + failing payload read -> outcome 'failed', viewerStale still true, no viewer field changed, ledger revision advances from scope preparation", async (t) => {
  const repoDir = initRepo(t, "purr-lr-found-fail-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: revOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "review commit");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\nline3\n", "head commit");
  const ref = { owner: "octo", repo: "widget", number: 7 };

  const account = fakeAccount({ login: "bob", userId: "U_bob" });
  await account.ready;

  const testScope = createDisposerScope();
  t.after(() => testScope.dispose());

  const gh = fakeGitHub(t);
  gh.account = account;

  const baseChangeDeps = createBaseChangeDeps({
    account,
    github: gh.github,
    connectivity: defaultConnectivity,
    scope: testScope,
  });
  const scopeDeps = createScopeDeps({ account, scope: testScope });

  const session = makeFakeSession("octo/widget", 7, repoDir, account, {
    base: baseOid,
    head: headOid,
    viewerLogin: undefined,
    principal: undefined,
    lastReview: undefined,
    reviewCommits: undefined,
    reviewCommitsBefore: undefined,
    owner: { scope: testScope, account },
  });
  session.pr.commits = [{ oid: revOid }, { oid: headOid }];
  session.ledger.attach(session);
  const revBefore = session.ledger.revision;

  const entry: SessionEntry = {
    session,
    commitViews: async () => [],
    viewerStale: true,
    reviewStaleGen: 0,
    reviewEpoch: 1,
    reviewAdoptedSeq: 0,
  };

  gh.github.viewerLastReview = async () => ({
    login: "bob",
    review: {
      oid: revOid,
      submittedAt: "2026-09-02T00:00:00Z",
      state: "APPROVED",
    },
    reviewCommits: [revOid],
    reviewCommitsBefore: null,
    baseChanges: [],
    baseTip: baseOid,
  });

  let payloadRead = false;
  const outcome = await refreshViewerState(ref, entry, {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    account,
    connectivity: defaultConnectivity,
    github: gh.github,
    baseChangeDeps,
    scopeDeps,
    sessions: mockSessionManager(entry),
    serverDisposerScope: testScope,
    useSessionCache: false,
    getReviewPayload: async () => {
      payloadRead = true;
      throw new Error("network error fetching review payload");
    },
  });

  assert.equal(payloadRead, true, "payload failure branch must be reached");
  assert.equal(outcome, "failed");
  assert.equal(entry.viewerStale, true, "viewerStale must remain true on failure");

  // No viewer fields changed on session or entry
  assert.equal(session.viewerLogin, undefined, "viewerLogin must not be assigned");
  assert.equal(session.principal, undefined, "principal must not be assigned");
  assert.equal(session.lastReview, undefined, "lastReview must not be assigned");
  assert.equal(session.reviewCommits, undefined, "reviewCommits must not be assigned");
  assert.equal(session.reviewCommitsBefore, undefined, "reviewCommitsBefore must not be assigned");
  assert.equal(entry.reviewPayload, undefined, "reviewPayload must not be assigned");

  // The ledger revision may advance from content-addressed scope preparation
  assert.ok(
    session.ledger.revision > revBefore,
    "ledger revision must advance from scope preparation",
  );
});

void test("refreshViewerState: a generation change between the reads and the publication returns 'stale' and assigns nothing", async (t) => {
  const cloneDir = tmpDir(t, "purr-ref-repo-");
  const ref = { owner: "octo", repo: "widget", number: 7 };
  const account = fakeAccount({ login: "bob", userId: "U_bob" });
  await account.ready;

  const testScope = createDisposerScope();
  t.after(() => testScope.dispose());

  const session = makeFakeSession("octo/widget", 7, cloneDir, account, {
    viewerLogin: undefined,
    principal: undefined,
  });
  session.ledger.attach(session);
  const entry: SessionEntry = {
    session,
    commitViews: async () => [],
    viewerStale: true,
    reviewStaleGen: 0,
    reviewEpoch: 1,
    reviewAdoptedSeq: 0,
  };

  const gh = fakeGitHub(t);
  gh.account = account;
  gh.github.viewerLastReview = async () => ({
    login: "bob",
    review: null,
    reviewCommits: [],
    reviewCommitsBefore: null,
    baseChanges: [],
    baseTip: null,
  });

  const fakeReview: ReviewPayload = {
    pending: null,
    threads: [],
    conversation: [],
    timeline: [],
  };

  // Hold the ledger gate with a reader
  const entered = Promise.withResolvers<void>();
  const releaseGate = Promise.withResolvers<void>();
  let starts = 0;
  const reader = session.ledger.read(async () => {
    if (++starts <= 3) await session.ledger.publish({ install: () => {} });
    else {
      entered.resolve();
      await releaseGate.promise;
    }
  });
  await entered.promise;

  // Intercept ledger.publish to detect when refreshViewerState enters the waiting queue
  const origPublish = session.ledger.publish.bind(session.ledger);
  const publishWaiting = Promise.withResolvers<void>();
  session.ledger.publish = (change) => {
    publishWaiting.resolve();
    return origPublish(change);
  };

  const refreshPromise = refreshViewerState(ref, entry, {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    account,
    connectivity: defaultConnectivity,
    github: gh.github,
    sessions: mockSessionManager(entry),
    serverDisposerScope: testScope,
    useSessionCache: false,
    getReviewPayload: async () => fakeReview,
  });

  const raced = await Promise.race([
    publishWaiting.promise.then(() => "waiting"),
    refreshPromise.then((res) => res),
  ]);
  if (raced !== "waiting") {
    releaseGate.resolve();
    assert.equal(raced, "stale", "expected refreshViewerState to publish and become stale");
    return;
  }

  // Switch account / advance generation while publication is waiting behind the reader gate
  await account.switchUser("token_next", { id: "U_next", login: "next" });
  account.advance(60_000);
  await account.lease();

  // Release the reader gate
  releaseGate.resolve();
  await reader;

  const outcome = await refreshPromise;
  assert.equal(outcome, "stale");
  assert.equal(entry.viewerStale, true, "viewerStale must remain true on stale publication");
  assert.equal(session.viewerLogin, undefined, "viewerLogin must not be assigned");
  assert.equal(session.principal, undefined, "principal must not be assigned");
});

void test("switch during the viewer read -> 'stale', no unhandled rejection", async (t) => {
  const cloneDir = tmpDir(t, "purr-switch-read-");
  const ref = { owner: "octo", repo: "widget", number: 7 };
  const account = fakeAccount({ login: "bob", userId: "U_bob" });
  await account.ready;

  const testScope = createDisposerScope();
  t.after(() => testScope.dispose());

  const session = makeFakeSession("octo/widget", 7, cloneDir, account, {
    viewerLogin: undefined,
    principal: undefined,
  });
  session.ledger.attach(session);
  const entry: SessionEntry = {
    session,
    commitViews: async () => [],
    viewerStale: true,
    reviewStaleGen: 0,
    reviewEpoch: 1,
    reviewAdoptedSeq: 0,
  };

  const gh = fakeGitHub(t);
  gh.account = account;

  const readStarted = Promise.withResolvers<void>();
  const allowReadToThrow = Promise.withResolvers<void>();

  gh.github.viewerLastReview = async () => {
    readStarted.resolve();
    await allowReadToThrow.promise;
    throw new AccountChangedError("account changed during read");
  };

  let unhandledRejection: unknown = null;
  const onUnhandled = (err: unknown) => {
    unhandledRejection = err;
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  // Start refresh through triggerViewerRefresh (background flight)
  triggerViewerRefresh(ref, entry, account, (r, e) =>
    refreshViewerState(r, e, {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      account,
      connectivity: defaultConnectivity,
      github: gh.github,
      sessions: mockSessionManager(entry),
      serverDisposerScope: testScope,
      useSessionCache: false,
      getReviewPayload: async () => {
        throw new Error("unreachable");
      },
    }),
  );

  await readStarted.promise;

  // Switch account while viewer read is waiting
  await account.switchUser("token_charlie", { id: "U_charlie", login: "charlie" });
  account.advance(60_000);
  await account.lease();

  // Release the read error
  allowReadToThrow.resolve();

  // Await the flight promise on entry.viewerRefresh
  const flight = entry.viewerRefresh;
  const outcome = await flight?.promise;

  assert.equal(outcome, "stale", "switch during read must settle as 'stale'");
  assert.equal(entry.viewerStale, true, "viewerStale must remain true");
  assert.equal(session.viewerLogin, undefined, "viewerLogin must remain undefined");
  assert.equal(unhandledRejection, null, "no unhandled rejection must escape");
});

void test("Viewed import: positive control imports eligible file; generation switch during read abandons publication and imports nothing", async (t) => {
  const repoDir = initRepo(t, "purr-vi-ctrl-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const account = fakeAccount({ login: "bob", userId: "U_bob" });
  await account.ready;

  // 1. Positive control: without an account switch, file.txt IS imported
  {
    const sessionControl = makeFakeSession("octo/smoke", 1, repoDir, account, {
      base: baseOid,
      head: headOid,
    });
    sessionControl.pr.commits = [{ oid: headOid }];
    sessionControl.ledger.attach(sessionControl);
    const ghControl = fakeGitHub(t);
    ghControl.account = account;
    ghControl.github.viewedStates = async () => ({
      pullRequestIds: [sessionControl.pr.id],
      states: { "file.txt": "VIEWED" },
    });

    await review.importViewedStates(sessionControl, {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: ghControl.github,
      connectivity: defaultConnectivity,
      account,
    });

    assert.ok(
      sessionControl.state.marks.length > 0 || sessionControl.state.acks.length > 0,
      "positive control must import eligible VIEWED file",
    );
  }

  // 2. Guarded run: gate the read, switch generation to G2, verify nothing is imported
  {
    const sessionGuarded = makeFakeSession("octo/smoke", 1, repoDir, account, {
      base: baseOid,
      head: headOid,
    });
    sessionGuarded.pr.commits = [{ oid: headOid }];
    sessionGuarded.ledger.attach(sessionGuarded);
    const ghGuarded = fakeGitHub(t);
    ghGuarded.account = account;

    const readBlocked = Promise.withResolvers<void>();
    const allowRead = Promise.withResolvers<void>();

    ghGuarded.github.viewedStates = async () => {
      readBlocked.resolve();
      await allowRead.promise;
      return { pullRequestIds: [sessionGuarded.pr.id], states: { "file.txt": "VIEWED" } };
    };

    const importPromise = review.importViewedStates(sessionGuarded, {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: ghGuarded.github,
      connectivity: defaultConnectivity,
      account,
    });

    await readBlocked.promise;

    // Switch account to G2 before read completes
    await account.switchUser("token_g2", { id: "U_g2", login: "g2" });
    account.advance(60_000);
    await account.lease();

    allowRead.resolve();
    await importPromise;

    assert.equal(
      sessionGuarded.state.marks.length,
      0,
      "marks must not be imported across account generation change",
    );
    assert.equal(
      sessionGuarded.state.acks.length,
      0,
      "acks must not be imported across account generation change",
    );
  }
});

void test("openTracked retry: a viewerStale entry starts one refresh per generation, at most once per 60s; a new generation starts a fresh flight instead of joining the old one; an old completion does not clear a newer flight", async () => {
  const ref = { owner: "octo", repo: "widget", number: 7 };
  let currentGen = 1;
  const mockAccount = {
    generation: () => currentGen,
  };

  const entry: SessionEntry = {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    session: {} as GitHubSession,
    commitViews: async () => [],
    viewerStale: true,
    reviewStaleGen: 0,
    reviewEpoch: 1,
    reviewAdoptedSeq: 0,
  };

  let nowMs = 1000;
  let refreshCount = 0;
  const flightResolvers: Array<PromiseWithResolvers<ViewerRefreshOutcome>> = [];

  const refreshFn = async (): Promise<ViewerRefreshOutcome> => {
    refreshCount++;
    const res = Promise.withResolvers<ViewerRefreshOutcome>();
    flightResolvers.push(res);
    return res.promise;
  };

  // 1. Initial call under G1 starts flight 1
  triggerViewerRefresh(ref, entry, mockAccount, refreshFn, () => nowMs);
  assert.equal(refreshCount, 1, "first call must start a refresh");
  assert.ok(entry.viewerRefresh, "viewerRefresh flight record must be stored");
  assert.equal(entry.viewerRefresh.generation, 1);
  const flight1 = entry.viewerRefresh;

  // 2. Second call under G1 while flight 1 is running: does nothing (joins/leaves flight 1 running)
  triggerViewerRefresh(ref, entry, mockAccount, refreshFn, () => nowMs + 5000);
  assert.equal(
    refreshCount,
    1,
    "concurrent call in same generation must not start a second flight",
  );
  assert.equal(entry.viewerRefresh, flight1);

  // 3. New generation G2 arrives while flight 1 is still running:
  // Starts a fresh flight for G2 instead of joining flight 1
  currentGen = 2;
  triggerViewerRefresh(ref, entry, mockAccount, refreshFn, () => nowMs + 10_000);
  assert.equal(refreshCount, 2, "new generation must start a fresh flight");
  assert.notEqual(entry.viewerRefresh, flight1, "must not keep flight 1");
  assert.equal(entry.viewerRefresh?.generation, 2, "new flight must have generation 2");
  const flight2 = entry.viewerRefresh;

  // 4. Flight 1 now completes: must NOT clear flight 2
  flightResolvers[0]!.resolve("stale");
  await Promise.resolve(); // tick microtasks
  assert.equal(entry.viewerRefresh, flight2, "completion of old flight 1 must not clear flight 2");

  // 5. Flight 2 completes: clears entry.viewerRefresh
  flightResolvers[1]!.resolve("failed");
  await Promise.resolve(); // tick microtasks
  await Promise.resolve();
  assert.equal(
    Boolean(entry.viewerRefresh),
    false,
    "completion of current flight 2 must clear viewerRefresh",
  );

  // 6. Another call in G2 within 60s (at 10s + 20s = 30s): does nothing (at most once per 60s)
  triggerViewerRefresh(ref, entry, mockAccount, refreshFn, () => nowMs + 30_000);
  assert.equal(refreshCount, 2, "call within 60s under same generation must be throttled");

  // 7. Another call in G2 after 60s (at 10s + 61s = 71s): starts flight 3
  triggerViewerRefresh(ref, entry, mockAccount, refreshFn, () => nowMs + 71_000);
  assert.equal(refreshCount, 3, "call after 60s under same generation must start a new flight");
  const flight3 = entry.viewerRefresh;
  assert.equal(flight3?.generation, 2);
});

void test("the existing GET session viewer-refresh path no longer clears viewerStale itself; only refreshViewerState does", async (t) => {
  const repoDir = initRepo(t, "purr-get-stale-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

  const cacheDir = tmpDir(t, "purr-serv-cache-");
  const ref: PrRef = { owner: "octo", repo: "smoke", number: 1 };

  // Save session file under Alice
  const accountAlice = fakeAccount({ login: "alice", userId: "U_alice" });
  await accountAlice.ready;
  const aliceSession = makeFakeSession("octo/smoke", 1, repoDir, accountAlice, {
    head: headOid,
    base: baseOid,
    viewerLogin: "alice",
    principal: { host: "github.com", userId: "U_alice", login: "alice" },
  });
  editSessionPr(aliceSession, { commits: [{ oid: headOid }] });

  const fileDeps: sessionCache.SessionFileOps = {
    cacheDir: () => cacheDir,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    readdirSync,
    remoteRepoOf: () => "octo/smoke",
    hasCommit: () => true,
  };

  sessionCache.saveSession(
    ref,
    aliceSession,
    undefined,
    "github.com",
    { ...fileDeps, account: accountAlice },
    {
      principal: { host: "github.com", userId: "U_alice" },
      generation: accountAlice.generation(),
      viewerStale: false,
    },
  );

  // Start PR server with Bob
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  await gh.account.lease();

  // Hold viewerLastReview so refreshViewerState doesn't publish before we inspect GET session
  const holdReview = Promise.withResolvers<void>();
  gh.github.viewerLastReview = async () => {
    await holdReview.promise;
    return {
      login: "bob",
      review: null,
      reviewCommits: [],
      reviewCommitsBefore: null,
      baseChanges: [],
      baseTip: null,
    };
  };
  gh.github.getPendingReview = async () => null;
  gh.github.listReviewThreads = async () => [];
  gh.github.listConversationComments = async () => [];
  gh.github.listTimeline = async () => [];

  const { server, answerOpen, pr } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    files: [{ path: "file.txt", additions: 1, deletions: 0 }],
    changedFiles: 1,
    gh,
    cacheDirectory: cacheDir,
    sessionCache: true,
  });
  t.after(() => void server.close());
  answerOpen();

  const sessions = sessionsOf(server);
  assert.ok(sessions);

  // Perform GET /session immediately after restore (must not hang on background review)
  const resSession = await Promise.race([
    fetch(`${pr}/session`),
    new Promise<Response>((_, reject) =>
      setTimeout(() => reject(new Error("GET session hung synchronously on viewer refresh")), 2000),
    ),
  ]);
  assert.equal(resSession.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const data = (await resSession.json()) as SessionPayload;

  // GET session must show NO viewer data and must NOT have cleared viewerStale
  assert.equal(
    data.viewerLogin,
    null,
    "GET session right after mismatched restore must have no viewer login",
  );
  const entry = sessions.peekEntry(ref);
  assert.ok(entry);
  assert.equal(entry.viewerStale, true, "GET session must not clear viewerStale itself");

  // Verify only Alice has a viewer file on disk (none for Bob yet)
  assert.ok(existsSync(sessionCache.sessionViewerFile(ref, "github.com", "U_alice", fileDeps)));
  assert.ok(
    !existsSync(sessionCache.sessionViewerFile(ref, "github.com", "U_bob", fileDeps)),
    "no viewer file for Bob until refreshViewerState publishes",
  );

  // Release the background review and verify it settles
  holdReview.resolve();
  await entry.viewerRefresh?.promise;
  assert.equal(entry.viewerStale, false);
  assert.equal(entry.session.viewerLogin, "bob");
});

void test("a description save (and every other writer) right after a mismatched restore, before refreshViewerState publishes, leaves the old viewer file unchanged and writes no viewer data", async (t) => {
  const repoDir = initRepo(t, "purr-desc-stale-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

  const cacheDir = tmpDir(t, "purr-desc-cache-");
  const ref: PrRef = { owner: "octo", repo: "smoke", number: 1 };

  // Save session file under Alice with initial description
  const accountAlice = fakeAccount({ login: "alice", userId: "U_alice" });
  await accountAlice.ready;
  const aliceSession = makeFakeSession("octo/smoke", 1, repoDir, accountAlice, {
    head: headOid,
    base: baseOid,
    viewerLogin: "alice",
    principal: { host: "github.com", userId: "U_alice", login: "alice" },
  });
  editSessionPr(aliceSession, { body: "Original PR description", commits: [{ oid: headOid }] });

  const fileDeps: sessionCache.SessionFileOps = {
    cacheDir: () => cacheDir,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    readdirSync,
    remoteRepoOf: () => "octo/smoke",
    hasCommit: () => true,
  };

  sessionCache.saveSession(
    ref,
    aliceSession,
    undefined,
    "github.com",
    { ...fileDeps, account: accountAlice },
    {
      principal: { host: "github.com", userId: "U_alice" },
      generation: accountAlice.generation(),
      viewerStale: false,
    },
  );

  const sessionFile = sessionCache.sessionCacheFile(ref, "github.com", fileDeps);
  const aliceViewerFile = sessionCache.sessionViewerFile(ref, "github.com", "U_alice", fileDeps);
  const rawBefore = readFileSync(aliceViewerFile, "utf8");

  // Start PR server with Bob (replacing Alice so single-identity restore is exercised)
  await gh.account.replaceUser("token_bob", { id: "U_bob", login: "bob" });
  await gh.account.lease();

  // Block viewerLastReview so refreshViewerState does not publish
  const holdReview = Promise.withResolvers<void>();
  gh.github.viewerLastReview = async () => {
    await holdReview.promise;
    return {
      login: "bob",
      review: null,
      reviewCommits: [],
      reviewCommitsBefore: null,
      baseChanges: [],
      baseTip: null,
    };
  };
  gh.github.getPendingReview = async () => null;
  gh.github.listReviewThreads = async () => [];
  gh.github.listConversationComments = async () => [];
  gh.github.listTimeline = async () => [];
  gh.github.updatePullRequestBody = async () => {};

  const { server, answerOpen, pr } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    files: [{ path: "file.txt", additions: 1, deletions: 0 }],
    changedFiles: 1,
    gh,
    cacheDirectory: cacheDir,
    sessionCache: true,
  });
  t.after(() => void server.close());
  answerOpen();

  const sessions = sessionsOf(server);
  assert.ok(sessions);

  gh.respondAlways("PullRequestBody", JSON.stringify({ data: { node: { body: "Test PR body" } } }));

  // Send PATCH review/description before refreshViewerState publishes
  const resPatch = await fetch(`${pr}/review/description`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": gh.account.revision(),
    },
    body: JSON.stringify({ body: "Mutated PR description" }),
  });
  assert.equal(resPatch.status, 200);

  // Alice's viewer file must remain completely unchanged; nothing is written for Bob
  const rawAfter = readFileSync(aliceViewerFile, "utf8");
  assert.equal(rawAfter, rawBefore, "viewer file must remain unchanged while viewerStale");
  assert.ok(!existsSync(sessionCache.sessionViewerFile(ref, "github.com", "U_bob", fileDeps)));
  assertNoViewerData(sessionFile);

  holdReview.resolve();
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
    readdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
  };

  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  await account.ready;

  // Write a legacy payload with NO principal field and viewerLogin "other_user"
  const file = sessionCache.sessionCacheFile(ref, "github.com", deps);
  mkdirSync(sessionCache.sessionCacheDir("github.com", deps), { recursive: true });
  const legacyPayload = {
    version: 2,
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
  assert.equal(
    restored.outcome,
    "restored",
    "legacy session cache file should restore non-viewer fields",
  );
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
    readdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
  };

  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  await account.ready;

  const file = sessionCache.sessionCacheFile(ref, "github.com", deps);
  mkdirSync(sessionCache.sessionCacheDir("github.com", deps), { recursive: true });
  const legacyPayload = {
    version: 2,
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
  assert.equal(restored.outcome, "restored");
  assert.equal(restored.session.viewerLogin, "user1");
  assert.deepEqual(restored.session.lastReview, fakeLastReview);
  assert.deepEqual(restored.session.reviewCommits, ["1111111111111111111111111111111111111111"]);
  assert.ok(restored.reviewPayload);
});

/* ------------------------------------------------------------- Generation Fencing */

void test("a late old-generation response does not repopulate browse", async (_t) => {
  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  await account.ready;
  const scope = createDisposerScope();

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
    scope,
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
  // A new generation is a change of user (a same-user rotation keeps it, spec §6)
  await account.switchUser("token_gen2", { id: "U_user2", login: "user2" });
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

void test("a late old-generation response does not repopulate tab identities", async (t) => {
  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  await account.ready;

  let resolveRemote!: (value: {
    byKey: Record<string, { kind: "ok"; identity: PrIdentity & { headRefOid: string } }>;
  }) => void;
  let remoteCalls = 0;

  const poller = createPoller({
    account,
    fetchStatus: async () => ({ headOid: "1111", updatedAt: "t0" }),
    fetchIdentitiesDetailed: async () => {
      remoteCalls++;
      return new Promise((resolve) => {
        resolveRemote = resolve;
      });
    },
    budget: {
      reserveFor: () => ({ ok: true as const }),
      markExhausted: () => {},
      snapshot: () => ({ remaining: 5000, resetAt: null, limit: 5000, exhaustedUntil: null }),
    },
  });
  t.after(() => poller.stop());

  const identities = createPrIdentityProvider({
    poller,
    saved: () => null,
    skips: poller.skips,
  });

  const refs = [{ owner: "octo", repo: "purr", number: 7 }];
  const p1 = identities(refs);
  assert.equal(remoteCalls, 1);

  // A new generation is a change of user (a same-user rotation keeps it, spec §6)
  await account.switchUser("token_gen2", { id: "U_user2", login: "user2" });
  assert.ok(account.generation() > 1);

  resolveRemote({
    byKey: {
      "octo/purr#7": {
        kind: "ok",
        identity: {
          title: "PR 7",
          headRefOid: "1111",
          asOf: "2026-01-01T00:00:00Z",
        },
      },
    },
  });
  await p1.catch(() => {});

  const p2 = identities(refs);
  p2.catch(() => {});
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

  // The account changes user (generation 2) while viewer lookup is in flight
  await gh.account.switchUser("token_gen2", { id: "U_other", login: "other" });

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
    {
      lookup: true,
      reviewDeps: {
        capabilities: PROVIDER_COLUMNS.github,
        youLogins: () => undefined,
        github: gh.github,
        connectivity: gh.connectivity,
      },
    },
  );

  // Switch user to bob while lookup is in flight
  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });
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

function adopt(session: GitHubSession, ledger: import("../src/ledger.ts").Ledger): GitHubSession {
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
        outcome: "restored",
        session: adopt(cachedSession, l),
        reviewPayload: { pending: null, threads: [], conversation: [], timeline: [] },
        viewerStale: false,
      }),
    },
    testOwners().forHost("github.com"),
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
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
  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });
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
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  // Rebuild session: createOpenFn carries previous only if principal matches
  const rebuilt = await sessions.rebuild(ref, { bound: boundOf(server, ref) });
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
        repository: { pullRequest: { id: "PR_smoke1", reviews: { nodes: [] } } },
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

  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_smoke1",
            reviews: { nodes: [] },
          },
        },
      },
    }),
  );
  gh.respondAlways(
    "reviewThreads(last:",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
  );
  gh.respondAlways(
    "comments(last:",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [],
            },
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
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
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

  // Perform rotation (same userId U_octocat, new token): the generation stays (spec §6)
  gh.account.switchTo("token_rotated", { id: "U_octocat", login: "octocat" });
  gh.account.advance(60_000);
  const lease = await gh.account.lease();
  assert.equal(lease.generation, 1);
  assert.equal(lease.authorize("https://api.github.com/graphql"), "token_rotated");

  // Browse request under the rotated token is served from the same generation's caches
  const browseRes2 = await fetch(
    `http://127.0.0.1:${addr.port}/api/prs/browse?scope=repo:octo/smoke`,
  );
  assert.equal(browseRes2.status, 200);

  // Search yours request under rotated token re-queries under new generation
  const searchRes2 = await fetch(`http://127.0.0.1:${addr.port}/api/prs/search?q=&scope=global`);
  assert.equal(searchRes2.status, 200);

  const requestsAfterRotation = gh
    .requests()
    .filter((r) => JSON.stringify(r.body ?? "").includes("search(query:")).length;
  assert.equal(
    requestsAfterRotation,
    requestsBeforeRotation,
    "a rotation keeps browse and search yours caches (spec §6)",
  );

  // GitHubSession viewer state is preserved across rotation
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
  gh.account.ghLogout("octocat"); // gh auth logout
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

  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_smoke1",
            reviews: { nodes: [] },
          },
        },
      },
    }),
  );
  gh.respondAlways(
    "reviewThreads(last:",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
  );
  gh.respondAlways(
    "comments(last:",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [],
            },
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
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();
  const bobState = gh.account.state();
  assert.equal(bobState.kind, "signed-in");
  assert.equal(bobState.principal.login, "bob");

  // The next session request triggers background refresh via openTracked
  const resSession2 = await fetch(`${pr}/session`);
  assert.equal(resSession2.status, 200);

  const entry2 = sessions.peekEntry(ref);
  assert.ok(entry2);
  await entry2.viewerRefresh?.promise;
  assert.equal(entry2.session.viewerLogin, "bob");
  assert.deepEqual(entry2.session.reviewCommits, [baseOid]);
  assert.equal(
    entry2.session.reviewCommits?.includes(headOid),
    false,
    "old user's review commit must not be merged in",
  );
});

void test("M3: unverified -> signed-in as someone else drops viewer state through lastKnownPrincipal", async (t) => {
  // octocat (gh, active) and bob (a saved token). Disconnecting octocat while GitHub is
  // unreachable makes bob active unverified; bob's verification lands later.
  const secrets = createInMemorySecretStore();
  secrets.data.set("github.com:U_bob", "token_bob");
  let bobViewerCalls = 0;
  const bobAnswers = Promise.withResolvers<void>();
  const gh = fakeGitHub(t, {
    secrets,
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [
        ghIdentity("octocat"),
        { userId: "U_bob", login: "bob", source: "token", confirmed: true, addedAt: "1" },
      ],
    }),
    fetchViewer: async (lease) => {
      if (lease.authorize("https://api.github.com/graphql") !== "token_bob") {
        return { id: "U_octocat", login: "octocat" };
      }
      bobViewerCalls++;
      if (bobViewerCalls === 1) throw new GitHubNetworkError("network down");
      await bobAnswers.promise;
      return { id: "U_bob", login: "bob" };
    },
  });
  const repoDir = initRepo(t, "purr-m3-unver-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];

  gh.respondAlways(
    "comments(last:",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [],
            },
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

  // Through unverified (onChange: octocat → null) …
  await gh.account.removeIdentity("U_octocat");
  assert.equal(gh.account.state().kind, "unverified");
  // … to signed-in as bob (onChange: null → bob); only lastKnownPrincipal remembers octocat.
  bobAnswers.resolve();
  await gh.account.lease();
  const state = gh.account.state();
  assert.equal(state.kind, "signed-in");
  assert.equal(state.principal.login, "bob");

  // Server subscriber recognized lastKnownPrincipal (octocat) !== next (bob)
  assert.equal(entry1.session.viewerLogin, undefined);
  assert.equal(entry1.viewerStale, true);
});

const reviewPage = (key: string, nodes: unknown[]): string =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: { [key]: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } },
      },
    },
  });

const reviewCommentNode = (id: string, state: "SUBMITTED" | "PENDING") => ({
  id,
  databaseId: 7,
  body: `body ${id}`,
  createdAt: "2026-09-01T00:00:00Z",
  url: `https://github.com/octo/smoke/pull/1#discussion_${id}`,
  state,
  viewerCanUpdate: true,
  viewerCanDelete: true,
  author: { login: "octocat", __typename: "User", url: "https://github.com/octocat" },
  originalCommit: null,
  commit: null,
  diffHunk: "@@ -1 +1 @@",
  reactionGroups: [],
});

void test("after a principal change the review route serves no previous viewer facts", async (t) => {
  const repoDir = initRepo(t, "purr-review-viewer-facts-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const gh = fakeGitHub(t);
  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_smoke1", reviews: { nodes: [{ id: "PRR_1", body: "" }] } },
        },
      },
    }),
  );
  gh.respondAlways("comments(first:100,after:$endCursor)", reviewPage("comments", []));
  gh.respondAlways("timelineItems(first:100", reviewPage("timelineItems", []));
  gh.respondAlways(
    "reviewThreads(first:50",
    reviewPage("reviewThreads", [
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
          nodes: [reviewCommentNode("PRRC_1", "SUBMITTED"), reviewCommentNode("PRRC_2", "PENDING")],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    ]),
  );
  const { pr, answerOpen } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "edit" }],
    gh,
  });
  answerOpen();
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  const before = await fetch(`${pr}/review`);
  assert.equal(before.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const beforeBody = (await before.json()) as ReviewPayload;
  assert.equal(beforeBody.threads[0]!.viewerCanResolve, true, "control: the old viewer's facts");
  assert.ok(beforeBody.threads[0]!.comments.some((c) => c.pending));

  await gh.account.replaceUser("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();
  gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));

  const dispatch = getOrCreateAppDispatch(gh.github, gh.connectivity, { owns: () => true });
  assert.ok(dispatch.sharedReviews.peek("octo/smoke#1"), "the shared review is kept");
  assert.equal(dispatch.viewerReviews.peek("octo/smoke#1"), undefined);

  const after = await fetch(`${pr}/review`);
  assert.equal(after.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const afterBody = (await after.json()) as ReviewPayload;
  assert.equal(afterBody.offline, true);
  const comments = afterBody.threads.flatMap((thread) => thread.comments);
  assert.ok(!comments.some((c) => c.pending), "no pending comment of the old viewer");
  assert.ok(
    !afterBody.threads.some((thread) => thread.viewerCanResolve),
    "no viewerCanResolve of the old viewer",
  );
  assert.equal(afterBody.pending, null, "no pending review of the old viewer");
});

void test("review caches: generation fence discards payload if account generation changed in flight", async (t) => {
  const gh = fakeGitHub(t);
  const repoDir = initRepo(t, "purr-lrp-fence-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const session = makeFakeSession("octo/smoke", 1, repoDir, gh.account, {
    head: headOid,
    base: baseOid,
  });

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const reviews = reviewCaches(gh.account, scope);

  // While getPendingReview is in flight, switch user to bob
  gh.github.getPendingReview = async () => {
    await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
    gh.account.advance(60_000);
    await gh.account.lease();
    return null;
  };
  gh.github.listReviewThreads = async () => [];
  gh.github.listConversationComments = async () => [];
  gh.github.listTimeline = async () => [];

  await reviewPayload(session, false, {
    pendingDiscards: new Map(),
    capabilities: PROVIDER_COLUMNS.github,
    github: gh.github,
    connectivity: gh.connectivity,
    signedIn: gh.identities.signedIn,
    reviews,
  });

  assert.equal(
    reviews.sharedReviews.peek("octo/smoke#1")?.value,
    undefined,
    "the shared review must not be cached when account generation changed",
  );
  assert.equal(
    reviews.viewerReviews.peek("octo/smoke#1")?.value,
    undefined,
    "the viewer review must not be cached when account generation changed",
  );
});

void test("review caches: two successive successful reads then offline fallback returns second", async (t) => {
  const gh = fakeGitHub(t);
  const repoDir = initRepo(t, "purr-lrp-tworeads-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const session = makeFakeSession("octo/smoke", 1, repoDir, gh.account, {
    head: headOid,
    base: baseOid,
  });

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const reviews = reviewCaches(gh.account, scope);

  gh.github.getPendingReview = async () => null;
  gh.github.listReviewThreads = async () => [];
  gh.github.listTimeline = async () => [];

  let comments: ConversationCommentPayload[] = [];
  gh.github.listConversationComments = async () => comments;

  // First read: empty comments
  const first = await reviewPayload(session, false, {
    pendingDiscards: new Map(),
    capabilities: PROVIDER_COLUMNS.github,
    github: gh.github,
    connectivity: gh.connectivity,
    signedIn: gh.identities.signedIn,
    reviews,
  });
  assert.equal(reviews.sharedReviews.peek("octo/smoke#1"), undefined);
  putReview(reviews, "octo/smoke#1", first);
  assert.deepEqual(reviews.sharedReviews.peek("octo/smoke#1")?.value?.conversation, []);

  // Second read: contains a new comment (must overwrite!)
  comments = [conversationComment("IC_123", "new comment")];
  const second = await reviewPayload(session, false, {
    pendingDiscards: new Map(),
    capabilities: PROVIDER_COLUMNS.github,
    github: gh.github,
    connectivity: gh.connectivity,
    signedIn: gh.identities.signedIn,
    reviews,
  });
  assert.deepEqual(reviews.sharedReviews.peek("octo/smoke#1")?.value?.conversation, []);
  putReview(reviews, "octo/smoke#1", second);
  assert.deepEqual(
    reviews.sharedReviews.peek("octo/smoke#1")?.value?.conversation.map((c) => c.id),
    ["IC_123"],
  );

  // Now offline fallback returns the second read's payload
  const offline = offlineReviewPayload(
    session,
    gh.identities.signedIn,
    PROVIDER_COLUMNS.github,
    reviews,
  );
  assert.equal(offline.offline, true);
  assert.deepEqual(
    offline.conversation,
    comments,
    "offline fallback must return the latest successful read",
  );
});

void test("review caches: a generation change keeps the shared part, clears the viewer part, and serves nothing stored", async (t) => {
  const gh = fakeGitHub(t);
  const repoDir = initRepo(t, "purr-lrp-reset-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const session = makeFakeSession("octo/smoke", 1, repoDir, gh.account, {
    head: headOid,
    base: baseOid,
  });

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const reviews = reviewCaches(gh.account, scope);

  gh.github.getPendingReview = async () => null;
  gh.github.listReviewThreads = async () => [];
  gh.github.listConversationComments = async () => [conversationComment("IC_1", "hello")];
  gh.github.listTimeline = async () => [];

  const adopted = await reviewPayload(session, false, {
    pendingDiscards: new Map(),
    capabilities: PROVIDER_COLUMNS.github,
    github: gh.github,
    connectivity: gh.connectivity,
    signedIn: gh.identities.signedIn,
    reviews,
  });
  putReview(reviews, "octo/smoke#1", adopted);
  assert.equal(
    offlineReviewPayload(session, gh.identities.signedIn, PROVIDER_COLUMNS.github, reviews)
      .conversation.length,
    1,
  );

  // Account switch / reset
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  assert.ok(reviews.sharedReviews.peek("octo/smoke#1")?.value, "the shared part is kept");
  assert.equal(
    reviews.viewerReviews.peek("octo/smoke#1")?.value,
    undefined,
    "generation reset must clear the viewer part",
  );
  assert.deepEqual(
    offlineReviewPayload(session, gh.identities.signedIn, PROVIDER_COLUMNS.github, reviews)
      .conversation,
    [],
    "with one part missing nothing stored is served",
  );
});

void test("review caches: close during an outstanding read does not store or throw", async (t) => {
  const gh = fakeGitHub(t);
  const repoDir = initRepo(t, "purr-lrp-close-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const session = makeFakeSession("octo/smoke", 1, repoDir, gh.account, {
    head: headOid,
    base: baseOid,
  });

  const scope = createDisposerScope();
  const reviews = reviewCaches(gh.account, scope);

  gh.github.getPendingReview = async () => {
    // Close / dispose during read
    scope.dispose();
    return null;
  };
  gh.github.listReviewThreads = async () => [];
  gh.github.listConversationComments = async () => [conversationComment("IC_1", "hello")];
  gh.github.listTimeline = async () => [];

  await reviewPayload(session, false, {
    pendingDiscards: new Map(),
    capabilities: PROVIDER_COLUMNS.github,
    github: gh.github,
    connectivity: gh.connectivity,
    signedIn: gh.identities.signedIn,
    reviews,
  });

  assert.equal(
    reviews.sharedReviews.peek("octo/smoke#1")?.value,
    undefined,
    "disposed store must not accept write",
  );
  assert.equal(reviews.viewerReviews.peek("octo/smoke#1")?.value, undefined);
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
    await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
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
  session.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  };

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
    await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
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

  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_smoke1",
            reviews: { nodes: [] },
          },
        },
      },
    }),
  );
  gh.respondAlways(
    "reviewThreads(last:",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
  );
  gh.respondAlways(
    "comments(last:",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
  );

  // Hook pullRequestLocated (which runs during openFn in the build path) to switch account to bob
  const origPullRequestLocated = gh.github.pullRequestLocated.bind(gh.github);
  gh.github.pullRequestLocated = async (repo, number, opts) => {
    await gh.account.replaceUser("token_bob", { id: "U_bob", login: "bob" });
    gh.account.advance(60_000);
    await gh.account.lease();
    return origPullRequestLocated(repo, number, opts);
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
  const entry = await sessions.open(ref, boundOf(server, ref));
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

  // Next, GET session requests session and triggers background refresh via openTracked
  const resSession = await fetch(`${pr}/session`);
  assert.equal(resSession.status, 200);

  await entry.viewerRefresh?.promise;
  assert.equal(entry.viewerStale, false, "refreshViewerState must clear viewerStale");
  assert.equal(entry.session.viewerLogin, "bob");
  assert.ok(
    entry.session.state.marks.length > 0 &&
      entry.session.state.marks.some((m) => m.path === "file.txt"),
    "refreshViewerState must run importViewedStates when handling viewerStale",
  );
});

void test("review: last-review publisher rechecks account after ledger gate", async (t) => {
  const gh = fakeGitHub(t);
  const session = sinceSessionFor(
    tmpDir(t, "purr-lr-gate-"),
    { base: "0".repeat(40), head: "1".repeat(40) },
    [],
  );
  session.account = gh.account;
  session.ledger.attach(session);
  gh.github.viewerLastReview = async () => ({
    login: "alice",
    review: null,
    reviewCommits: [],
    reviewCommitsBefore: null,
    baseChanges: [],
    baseTip: null,
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let starts = 0;
  const reader = session.ledger.read(async () => {
    if (++starts <= 3) await session.ledger.publish({ install: () => {} });
    else {
      entered.resolve();
      await release.promise;
    }
  });
  await entered.promise;
  const orig = session.ledger.publish.bind(session.ledger);
  const waiting = Promise.withResolvers<void>();
  session.ledger.publish = (change) => {
    waiting.resolve();
    return orig(change);
  };
  const work = review.attachLastReview(
    session,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      lookup: true,
      reviewDeps: {
        capabilities: PROVIDER_COLUMNS.github,
        youLogins: () => undefined,
        github: gh.github,
        connectivity: gh.connectivity,
      },
    },
  );
  await waiting.promise;
  await gh.account.switchUser("tokenB", { id: "U_B", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();
  release.resolve();
  await Promise.all([reader, work]);
  assert.notEqual(session.viewerLogin, "alice", "old viewer answer installed after switch");
});

void test("Refresh provenance: switch while merge warming is pending drops viewer fields and saves with viewerStale", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  gh.respondAlways("viewerViewedState", "!error");
  const ref = { owner: "octo", repo: "widget", number: 7 };
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let building = false;
  const saved: { login: string | undefined; context: SessionWriteContext }[] = [];
  const manager = createSessionManager(
    async (_ref, ledger) => {
      const session = makeFakeSession("octo/widget", 7, "/tmp/fake-refresh", gh.account, {
        viewerLogin: "octocat",
        principal: { host: "github.com", userId: "U_octocat", login: "octocat" },
        reviewCommits: ["1111111111111111111111111111111111111111"],
      });
      session.ledger = ledger;
      session.state = ledger.state;
      if (building) {
        entered.resolve();
        await released.promise;
      }
      return session;
    },
    {
      save: (_ref, session, context) => {
        saved.push({ login: session.viewerLogin, context });
      },
    },
    testOwners().forHost("github.com"),
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
    },
  );
  await manager.open(ref);
  building = true;
  const flight = manager.rebuild(ref);
  await entered.promise;
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();
  review.dropSessionViewerState(manager.peekEntry(ref)!.session);
  manager.peekEntry(ref)!.viewerStale = true;
  released.resolve();
  const rebuilt = await flight;
  assert.equal(rebuilt.session.viewerLogin, undefined);
  assert.equal(rebuilt.viewerStale, true);
  const lastSave = saved.at(-1);
  assert.ok(lastSave);
  assert.equal(lastSave.login, undefined);
  assert.equal(lastSave.context.viewerStale, true);
});

void test("Refresh provenance: switch while swap waits at ledger gate drops viewer fields and sets viewerStale", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  gh.respondAlways("viewerViewedState", "!error");
  const ref = { owner: "octo", repo: "widget", number: 7 };
  const saved: { login: string | undefined; context: SessionWriteContext }[] = [];

  const manager = createSessionManager(
    async (_ref, ledger) => {
      const session = makeFakeSession("octo/widget", 7, "/tmp/fake-refresh-gate", gh.account, {
        viewerLogin: "octocat",
        principal: { host: "github.com", userId: "U_octocat", login: "octocat" },
        reviewCommits: ["1111111111111111111111111111111111111111"],
      });
      session.ledger = ledger;
      session.state = ledger.state;
      return session;
    },
    {
      save: (_ref, session, context) => {
        saved.push({ login: session.viewerLogin, context });
      },
    },
    testOwners().forHost("github.com"),
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
    },
  );

  const initialEntry = await manager.open(ref);
  const ledger = initialEntry.session.ledger;

  // Hold the ledger gate with a reader before calling rebuild
  const enteredGate = Promise.withResolvers<void>();
  const releaseGate = Promise.withResolvers<void>();
  let starts = 0;
  const reader = ledger.read(async () => {
    if (++starts <= 3) await ledger.publish({ install: () => {} });
    else {
      enteredGate.resolve();
      await releaseGate.promise;
    }
  });
  await enteredGate.promise;

  // Intercept ledger.publish to know when rebuildOn's swap enters the gate queue
  const origPublish = ledger.publish.bind(ledger);
  const swapWaiting = Promise.withResolvers<void>();
  ledger.publish = (change) => {
    swapWaiting.resolve();
    return origPublish(change);
  };

  const flight = manager.rebuild(ref);
  await swapWaiting.promise;

  // While swap waits behind the reader gate, switch account to Bob
  const savesBeforeSwitch = saved.length;
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();
  review.dropSessionViewerState(manager.peekEntry(ref)!.session);
  manager.peekEntry(ref)!.viewerStale = true;

  // Release the reader gate
  releaseGate.resolve();
  await reader;

  const rebuilt = await flight;
  assert.equal(
    rebuilt.session.viewerLogin,
    undefined,
    "viewerLogin must be dropped on currency check",
  );
  assert.equal(rebuilt.viewerStale, true, "viewerStale must be true");
  // A swap that crossed a generation publishes nothing to the session cache
  // (spec §5.1 publication gate); the next save in the new generation does.
  assert.deepEqual(
    saved.slice(savesBeforeSwitch),
    [],
    "the swap after the switch must not save the session",
  );
});

/* ------------------------------------------------------------- Publication gate on session saves */

/**
 * A session manager whose cache saves go through the real `saveSession`,
 * recording the account generation at every rename onto the shared file.
 * `hold()` makes the next build wait in `openFn` until `release()`.
 */
const crossingHarness = async (t: TestContext) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  gh.respondAlways("viewerViewedState", "!error");
  const cache = tmpDir(t, "purr-cross-cache-");
  const cloneDir = tmpDir(t, "purr-cross-repo-");
  const ref = { owner: "octo", repo: "widget", number: 7 };
  const sharedWrites: number[] = [];
  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync: (from, to) => {
      if (to === sharedPath) sharedWrites.push(gh.account.generation());
      renameSync(from, to);
    },
    unlinkSync,
    mkdirSync,
    readdirSync,
    remoteRepoOf: () => "octo/widget",
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: gh.account },
  };
  const sharedPath = sessionCache.sessionCacheFile(ref, "github.com", deps);
  let held: { entered: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> } | null =
    null;
  const manager = createSessionManager(
    async (_ref, ledger) => {
      const session = makeFakeSession("octo/widget", 7, cloneDir, gh.account, {
        viewerLogin: "octocat",
        principal: { host: "github.com", userId: "U_octocat", login: "octocat" },
      });
      session.ledger = ledger;
      session.state = ledger.state;
      const gate = held;
      held = null;
      if (gate) {
        gate.entered.resolve();
        await gate.released.promise;
      }
      return session;
    },
    {
      save: (saveRef, session, context) =>
        sessionCache.saveSession(
          saveRef,
          session,
          undefined,
          "github.com",
          { ...deps, account: gh.account },
          context,
        ),
    },
    testOwners().forHost("github.com"),
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
    },
  );
  const hold = () => {
    held = { entered: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
    return held;
  };
  const switchToBob = async () => {
    await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
    gh.account.advance(60_000);
    await gh.account.lease();
  };
  return { gh, ref, manager, sharedPath, sharedWrites, hold, switchToBob };
};

void test("publication gate: a fresh build that crosses a generation writes no shared session file", async (t) => {
  const { gh, ref, manager, sharedPath, sharedWrites, hold, switchToBob } =
    await crossingHarness(t);
  const gate = hold();
  const flight = manager.open(ref);
  await gate.entered.promise;
  const startGen = gh.account.generation();
  await switchToBob();
  assert.notEqual(gh.account.generation(), startGen);
  gate.released.resolve();
  const entry = await flight;
  assert.equal(entry.viewerStale, true);
  assert.deepEqual(sharedWrites, [], "no shared-file write from a build that crossed");
  assert.ok(!existsSync(sharedPath), "shared session file must not be written");
});

void test("publication gate: a rebuild that crosses a generation leaves the shared session file unchanged", async (t) => {
  const { gh, ref, manager, sharedPath, sharedWrites, hold, switchToBob } =
    await crossingHarness(t);
  await manager.open(ref);
  const startGen = gh.account.generation();
  assert.deepEqual(sharedWrites, [startGen], "the open wrote the shared file once");
  const before = readFileSync(sharedPath, "utf8");

  const gate = hold();
  const flight = manager.rebuild(ref);
  await gate.entered.promise;
  await switchToBob();
  gate.released.resolve();
  const rebuilt = await flight;
  assert.equal(rebuilt.viewerStale, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(sharedWrites, [startGen], "no shared-file write from a rebuild that crossed");
  assert.equal(readFileSync(sharedPath, "utf8"), before);
});

void test("publication gate: a rebuild whose swap crosses a generation writes no shared session file after the switch", async (t) => {
  const { gh, ref, manager, sharedPath, sharedWrites, switchToBob } = await crossingHarness(t);
  const initialEntry = await manager.open(ref);
  const startGen = gh.account.generation();
  const ledger = initialEntry.session.ledger;

  // Hold the ledger gate with a reader so the rebuild's swap waits behind it.
  const enteredGate = Promise.withResolvers<void>();
  const releaseGate = Promise.withResolvers<void>();
  let starts = 0;
  const reader = ledger.read(async () => {
    if (++starts <= 3) await ledger.publish({ install: () => {} });
    else {
      enteredGate.resolve();
      await releaseGate.promise;
    }
  });
  await enteredGate.promise;
  const origPublish = ledger.publish.bind(ledger);
  const swapWaiting = Promise.withResolvers<void>();
  ledger.publish = (change) => {
    swapWaiting.resolve();
    return origPublish(change);
  };

  const flight = manager.rebuild(ref);
  await swapWaiting.promise;
  // The rebuild's own save settled in its generation; the swap's must not.
  const before = readFileSync(sharedPath, "utf8");
  await switchToBob();
  releaseGate.resolve();
  await reader;
  const rebuilt = await flight;
  assert.equal(rebuilt.viewerStale, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(
    sharedWrites.every((generation) => generation === startGen),
    `no shared-file write after the switch (writes at generations ${sharedWrites.join(", ")})`,
  );
  assert.equal(readFileSync(sharedPath, "utf8"), before);
});

void test("per-ref controller state of a dropped PR is cleared by a default generation change", async (t) => {
  const repoDir = initRepo(t, "purr-dropped-controllers-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const gh = fakeGitHub(t);
  const { server, pr, ref } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "edit" }],
    gh,
  });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  const controllers = serverControllersOf(server);
  const sessions = sessionsOf(server);
  assert.ok(controllers && sessions);
  const key = legacyKey(ref);
  controllers.boundedAckTokens.set(key, "token");
  controllers.lastCompletedFingerprints.set(`${key}@${headOid}`, "fingerprint");
  controllers.reviewRefreshFailing.add(key);
  controllers.rollupRefreshFailing.add(key);
  // The PR is released: no open session holds it any more.
  sessions.drop(ref);
  assert.deepEqual(sessions.openRefs(), []);

  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });

  assert.equal(controllers.boundedAckTokens.size, 0);
  assert.equal(controllers.lastCompletedFingerprints.size, 0);
  assert.equal(controllers.reviewRefreshFailing.size, 0);
  assert.equal(controllers.rollupRefreshFailing.size, 0);
});

void test("an account change drops the viewer's permission to edit the PR with the rest of its viewer state", () => {
  const session = makeFakeSession("octo/widget", 7, "/tmp/fake-drop-can-update", fakeAccount());
  editSessionPr(session, { viewerCanUpdate: true });
  review.dropSessionViewerState(session);
  assert.equal(session.pr.viewerCanUpdate, undefined);
  assert.equal(session.viewerLogin, undefined);
  // Not saved for the next account either.
  assert.ok(session.source.provider === "github");
  assert.equal(session.source.pr.viewerCanUpdate, undefined);
});
