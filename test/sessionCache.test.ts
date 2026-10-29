import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type {
  ConversationCommentPayload,
  LastReviewPayload,
  ReviewPayload,
  ReviewThreadPayload,
} from "@purr/api-types";

import type { PullRequest, StatusCheckRollupItem } from "../src/github.ts";
import type { Session } from "../src/review.ts";
import * as sessionCache from "../src/sessionCache.ts";
import type { SessionCacheDeps } from "../src/sessionCache.ts";
import type { PrRef } from "../src/sessions.ts";
import * as store from "../src/state.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import type { ReviewState } from "../src/state.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { withLedger } from "./helpers/ledger.ts";
import { emptyReviewState, testLedger } from "./helpers/ledger.ts";

const withEnv = (t: TestContext, values: Record<string, string | undefined>): void => {
  const original = { ...process.env };
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const k of Object.keys(values)) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  });
};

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

const defaultAccount = fakeAccount();

const makeFakeSession = (
  repo: string,
  number: number,
  dir: string,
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
  lastReview: fakeLastReview,
  account: defaultAccount,
  ...extra,
});

const makeThread = (id: string, isResolved = false): ReviewThreadPayload => ({
  id,
  path: "src/a.ts",
  subjectType: "LINE",
  line: 3,
  startLine: null,
  originalLine: 3,
  originalStartLine: null,
  originalCommit: null,
  commit: null,
  diffHunk: "",
  side: "RIGHT",
  startSide: null,
  isResolved,
  isOutdated: false,
  viewerCanResolve: true,
  viewerCanUnresolve: false,
  commentsTruncated: false,
  comments: [],
});

const makeConversationComment = (id: string, body: string): ConversationCommentPayload => ({
  id,
  databaseId: 1,
  body,
  createdAt: "2026-09-01T00:00:00Z",
  viewerCanUpdate: false,
  viewerCanDelete: false,
  url: null,
  reactions: [],
});

void test("sessionCacheFile canonicalizes owner and repo to lowercase", (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const ref: PrRef = { owner: "OctoCat", repo: "MyRepo", number: 42 };
  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    remoteRepoOf: () => "octocat/myrepo",
    hasCommit: () => true,
  };

  const file = sessionCache.sessionCacheFile(ref, deps);
  assert.equal(file, join(cache, "sessions", "octocat__myrepo__42.json"));
});

void test("saveSession and loadSession round-trip session data and review payload", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };

  const fakeChecks = new Map<string, StatusCheckRollupItem[] | null>([
    [
      "1111111111111111111111111111111111111111",
      [{ __typename: "CheckRun", name: "ci", conclusion: "SUCCESS" }],
    ],
  ]);

  const session = makeFakeSession("octo/widget", 7, cloneDir, {
    commitChecks: fakeChecks,
    reviewCommits: ["a".repeat(40)],
    reviewCommitsBefore: "cursor-before",
  });

  const fakeReview: ReviewPayload = {
    pending: null,
    threads: [makeThread("t1", false)],
    conversation: [makeConversationComment("c1", "Hello")],
    timeline: [],
  };

  const savedState: ReviewState = {
    collapsed: ["bar.ts"],
    notes: [],
    marks: [],
    acks: [],
  };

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

  sessionCache.saveSession(ref, session, fakeReview, "github.com", deps);

  const restored = await sessionCache.loadSession(
    ref,
    testLedger(savedState),
    session.account,
    deps,
  );
  assert.ok(restored);
  assert.equal(restored.session.repo, "octo/widget");
  assert.equal(restored.session.head, session.head);
  assert.equal(restored.session.base, session.base);
  assert.equal(restored.session.dir, cloneDir);
  assert.equal(restored.session.viewerLogin, "viewer");
  assert.deepEqual(restored.session.lastReview, session.lastReview);
  assert.deepEqual(restored.session.reviewCommits, ["a".repeat(40)]);
  assert.equal(restored.session.reviewCommitsBefore, "cursor-before");
  assert.ok(restored.session.commitChecks instanceof Map);
  assert.equal(restored.session.commitChecks.size, 1);
  assert.deepEqual(restored.session.state, savedState);
  assert.deepEqual(restored.reviewPayload, fakeReview);
});

void test("loadSession reads a `null` reviewCommitsBefore as done paging, and a missing one (a cache written before this field existed) as unknown, may page", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };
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

  const session = makeFakeSession("octo/widget", 7, cloneDir, { reviewCommitsBefore: null });
  sessionCache.saveSession(ref, session, undefined, "github.com", deps);
  assert.equal(
    (await sessionCache.loadSession(ref, testLedger(emptyReviewState()), session.account, deps))
      ?.session.reviewCommitsBefore,
    null,
  );

  // Simulate a cache file written before `reviewCommitsBefore` existed: the
  // key is simply absent from the JSON, not present-and-null.
  const file = sessionCache.sessionCacheFile(ref, deps);
  const raw: Record<string, unknown> = JSON.parse(readFileSync(file, "utf8"));
  delete raw.reviewCommitsBefore;
  writeFileSync(file, JSON.stringify(raw));
  assert.equal(
    (await sessionCache.loadSession(ref, testLedger(emptyReviewState()), session.account, deps))
      ?.session.reviewCommitsBefore,
    undefined,
  );
});

void test("loadSession returns null when clone directory does not exist", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };
  const session = makeFakeSession("octo/widget", 7, "/nonexistent/repo/dir");

  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    remoteRepoOf: () => "octo/widget",
    hasCommit: () => true,
  };

  sessionCache.saveSession(ref, session, undefined, "github.com", deps);
  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    session.account,
    deps,
  );
  assert.equal(restored, null);
});

void test("loadSession returns null when local git repository is missing head or base commits", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };
  const session = makeFakeSession("octo/widget", 7, cloneDir);

  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    remoteRepoOf: () => "octo/widget",
    // Simulate commit missing locally (e.g. after branch rebase or prune)
    hasCommit: (oid) => oid !== session.head,
  };

  sessionCache.saveSession(ref, session, undefined, "github.com", deps);
  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    session.account,
    deps,
  );
  assert.equal(restored, null);
});

void test("loadSession returns null for corrupt JSON or mismatched version", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };
  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    remoteRepoOf: () => "octo/widget",
    hasCommit: () => true,
  };

  const file = sessionCache.sessionCacheFile(ref, deps);

  // 1. Missing file returns null
  assert.equal(
    await sessionCache.loadSession(ref, testLedger(emptyReviewState()), defaultAccount, deps),
    null,
  );

  // 2. Corrupt JSON returns null
  mkdirSync(sessionCache.sessionCacheDir(deps), { recursive: true });
  writeFileSync(file, "{ bad json");
  assert.equal(
    await sessionCache.loadSession(ref, testLedger(emptyReviewState()), defaultAccount, deps),
    null,
  );

  // 3. Version mismatch returns null
  writeFileSync(file, JSON.stringify({ version: 999, repo: "octo/widget" }));
  assert.equal(
    await sessionCache.loadSession(ref, testLedger(emptyReviewState()), defaultAccount, deps),
    null,
  );

  // 4. A cache written by the previous format (version 1, old lastReview shape) is discarded
  assert.equal(sessionCache.CACHE_VERSION, 2);
  writeFileSync(file, JSON.stringify({ version: 1, repo: "octo/widget" }));
  assert.equal(
    await sessionCache.loadSession(ref, testLedger(emptyReviewState()), defaultAccount, deps),
    null,
  );
});

void test("saveReviewPayload and invalidateReviewPayload manage review payload in cache", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };
  const session = makeFakeSession("octo/widget", 7, cloneDir);

  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    remoteRepoOf: () => "octo/widget",
    hasCommit: () => true,
  };

  // Initially save session with no review payload
  sessionCache.saveSession(ref, session, undefined, "github.com", deps);
  assert.equal(sessionCache.loadReviewPayload(ref, deps), null);

  // Save review payload
  const review: ReviewPayload = {
    pending: null,
    threads: [makeThread("t1", true)],
    conversation: [],
    timeline: [],
  };
  sessionCache.saveReviewPayload(ref, review, deps);
  assert.deepEqual(sessionCache.loadReviewPayload(ref, deps), review);

  // Invalidate review payload clears it while keeping session data
  sessionCache.invalidateReviewPayload(ref, deps);
  assert.equal(sessionCache.loadReviewPayload(ref, deps), null);

  // Session itself still loads
  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    defaultAccount,
    deps,
  );
  assert.ok(restored);
  assert.equal(restored.session.repo, "octo/widget");
  assert.equal(restored.reviewPayload, undefined);

  // Delete session removes file completely
  sessionCache.deleteSession(ref, deps);
  assert.equal(
    await sessionCache.loadSession(ref, testLedger(emptyReviewState()), defaultAccount, deps),
    null,
  );
});

void test("loadSession restores review state saved before or after disk cache creation", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const stateHome = tmpDir(t, "purr-state-");
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };

  // 1. Simulate review state saved by a build BEFORE disk caching existed:
  // Written to <stateDir>/octo__widget__7.json via store.save
  const preDiskCacheState: ReviewState = {
    collapsed: ["legacy.ts"],
    notes: [],
    marks: [],
    acks: [],
    names: [],
  };
  withEnv(t, { PURR_STATE_DIR: stateHome });
  store.save({ owner: "octo", repo: "widget" }, 7, preDiskCacheState);

  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    remoteRepoOf: () => "octo/widget",
    hasCommit: () => true,
  };

  // Case A: No cache file exists yet (PR opened for the first time in new version)
  assert.equal(
    await sessionCache.loadSession(ref, testLedger(store.load(ref, 7)), defaultAccount, deps),
    null,
  );
  // store.load directly loads the pre-existing state
  assert.deepEqual(store.load(ref, 7), preDiskCacheState);

  // Case B: Session was cached by a build after disk caching landed
  const session = makeFakeSession("octo/widget", 7, cloneDir);
  sessionCache.saveSession(ref, session, undefined, "github.com", deps);

  const restored = await sessionCache.loadSession(
    ref,
    testLedger(store.load(ref, 7)),
    session.account,
    deps,
  );
  assert.ok(restored);
  assert.deepEqual(restored.session.state, preDiskCacheState);
  assert.deepEqual(restored.session.state.collapsed, ["legacy.ts"]);
});
