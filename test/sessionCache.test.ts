import { test, type TestContext } from "node:test";
import { editSessionPr, sessionChangeOf } from "./helpers/sessionChange.ts";
import { withoutCursor } from "../src/providers/operations.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { ensureLocalChangeDir } from "../src/providers/local/namespace.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { recordGitLaunches } from "./helpers/gitSpawnLog.ts";
import { join } from "node:path";

import type {
  ConversationCommentPayload,
  LastReviewPayload,
  ReviewPayload,
  ReviewThreadPayload,
} from "@purr/api-types";

import type { PullRequest } from "../src/github.ts";
import type { CommitCheck } from "../src/providers/operations.ts";
import type { GitHubSession } from "../src/review.ts";
import { createDisposerScope } from "../src/cache.ts";
import { splitReviewPayload } from "../src/prLayers.ts";
import * as sessionCache from "../src/sessionCache.ts";
import type { SessionCacheDeps } from "../src/sessionCache.ts";
import type { PrRef } from "../src/sessions.ts";
import * as store from "../src/state.ts";
import type { Account } from "../src/account/account.ts";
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

const defaultAccount = fakeAccount();

const writerDeps = (
  deps: sessionCache.SessionCacheDeps,
  account: Account = defaultAccount,
): sessionCache.SessionWriterDeps => ({ ...deps, account });

const testWriterContext = (
  session: GitHubSession,
  viewerStale = false,
): sessionCache.SessionWriteContext => {
  const curState = session.account?.state();
  const curPrincipal = curState && curState.kind === "signed-in" ? curState.principal : null;
  return {
    principal: curPrincipal,
    generation: session.account?.generation() ?? 0,
    viewerStale,
  };
};

const makeFakeSession = (
  repo: string,
  number: number,
  dir: string,
  extra?: Partial<GitHubSession>,
): GitHubSession => {
  const owner = extra?.owner ?? {
    scope: createDisposerScope(),
    account: extra?.account ?? defaultAccount,
  };
  return {
    repo,
    ...sessionChangeOf(fakePullRequest(repo, number)),
    head: "1111111111111111111111111111111111111111",
    base: "0000000000000000000000000000000000000000",
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    clone: { managed: true, history: "full" },
    viewerLogin: "viewer",
    lastReview: fakeLastReview,
    owner,
    account: owner.account,
    ...extra,
    snapshotId: extra?.snapshotId ?? "snapshot-test",
  };
};

// Both in the producer's key order (src/github.ts), so a composed payload
// compares byte for byte.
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
  comments: [],
  commentsTruncated: false,
});

const makeConversationComment = (id: string, body: string): ConversationCommentPayload => ({
  id,
  databaseId: 1,
  body,
  createdAt: "2026-09-01T00:00:00Z",
  url: null,
  viewerCanUpdate: false,
  viewerCanDelete: false,
  reactions: [],
});

void test("sessionCacheFile canonicalizes owner and repo to lowercase", (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const ref: PrRef = { owner: "OctoCat", repo: "MyRepo", number: 42 };
  const deps: sessionCache.SessionFileOps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    readdirSync,
    remoteRepoOf: () => "octocat/myrepo",
    hasCommit: () => true,
  };

  const file = sessionCache.sessionCacheFile(ref, "github.com", deps);
  assert.equal(file, join(cache, "sessions", "octocat__myrepo__42.json"));
});

void test("saveSession and loadSession round-trip session data and review payload", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };

  const fakeChecks = new Map<string, CommitCheck[] | null>([
    [
      "1111111111111111111111111111111111111111",
      [{ kind: "run", name: "ci", conclusion: "SUCCESS" }],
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
    readdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: defaultAccount },
  };

  sessionCache.saveSession(
    ref,
    session,
    fakeReview,
    "github.com",
    writerDeps(deps, session.account),
    testWriterContext(session),
  );

  const restored = await sessionCache.loadSession(
    ref,
    testLedger(savedState),
    session.account,
    deps,
  );
  assert.equal(restored.outcome, "restored");
  if (restored.outcome !== "restored") throw new Error("expected restored");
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

void test("loadSession runs git where a stored alias really leads, from its first probe on", async (t) => {
  const state = realpathSync(tmpDir(t, "purr-ns-state-"));
  const cache = realpathSync(tmpDir(t, "purr-ns-cache-"));
  withEnv(t, { PURR_STATE_DIR: state, PURR_CACHE_DIR: cache });
  const repoDir = ensureLocalChangeDir("repos", "demo", "sandbox", 1);
  builderGit("init", "-q", "--bare", repoDir);
  const alias = join(realpathSync(tmpDir(t, "purr-alias-")), "alias");
  symlinkSync(repoDir, alias);
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };
  const session = makeFakeSession("octo/widget", 7, alias, {
    clone: { managed: false, history: "full" },
  });
  const deps: SessionCacheDeps = {
    ...sessionCache.defaultSessionCacheOps,
    cacheDir: () => cache,
    owner: { scope: createDisposerScope(), account: defaultAccount },
  };
  sessionCache.saveSession(
    ref,
    session,
    { pending: null, threads: [], conversation: [], timeline: [] },
    "github.com",
    writerDeps(deps, session.account),
    testWriterContext(session),
  );
  const launches = recordGitLaunches(t);
  await sessionCache.loadSession(ref, testLedger(emptyReviewState()), session.account, deps);
  assert.ok(launches.length > 0);
  assert.ok(launches[0]?.args.includes("protocol.allow=never"), launches[0]?.args.join(" "));
});

void test("a session is restored when the reader's git config rewrites github.com to a caching mirror", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  builderGit("init", "-q", cloneDir);
  builderGit("-C", cloneDir, "remote", "add", "origin", "https://github.com/octo/widget.git");
  const config = join(cache, "gitconfig");
  const mirror = "url.https://git-cache.example/github.com/.insteadOf";
  builderGit("config", "-f", config, mirror, "https://github.com/");
  withEnv(t, { GIT_CONFIG_GLOBAL: config });
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };
  const session = makeFakeSession("octo/widget", 7, cloneDir);
  const deps: SessionCacheDeps = {
    ...sessionCache.defaultSessionCacheOps,
    cacheDir: () => cache,
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: defaultAccount },
  };
  sessionCache.saveSession(
    ref,
    session,
    undefined,
    "github.com",
    writerDeps(deps, session.account),
    testWriterContext(session),
  );
  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    session.account,
    deps,
  );
  assert.equal(restored.outcome, "restored");
});

void test("loadSession reads a check stored before checks had a kind as GitHub reported it", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };
  const oid = "1".repeat(40);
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
    owner: { scope: createDisposerScope(), account: defaultAccount },
  };
  const session = makeFakeSession("octo/widget", 7, cloneDir, {
    commitChecks: new Map([[oid, [{ kind: "status", context: "ci/legacy", state: "SUCCESS" }]]]),
  });
  sessionCache.saveSession(
    ref,
    session,
    undefined,
    "github.com",
    writerDeps(deps, session.account),
    testWriterContext(session),
  );
  // As an older purr wrote it: GitHub's own context, no kind.
  const stored = readdirSync(cache, { recursive: true, encoding: "utf8" })
    .map((name) => join(cache, name))
    .filter(
      (path) => path.endsWith(".json") && /"kind":\s*"status"/.test(readFileSync(path, "utf8")),
    );
  assert.equal(stored.length, 1);
  writeFileSync(
    stored[0]!,
    readFileSync(stored[0]!, "utf8").replace(/"kind":\s*"status"/, '"__typename": "StatusContext"'),
  );

  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    session.account,
    deps,
  );
  if (restored.outcome !== "restored") throw new Error("expected restored");
  assert.equal(restored.session.commitChecks?.get(oid)?.[0]?.kind, "status");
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
    readdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: defaultAccount },
  };

  const session = makeFakeSession("octo/widget", 7, cloneDir, { reviewCommitsBefore: null });
  sessionCache.saveSession(
    ref,
    session,
    undefined,
    "github.com",
    writerDeps(deps, session.account),
    testWriterContext(session),
  );
  const r1 = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    session.account,
    deps,
  );
  assert.equal(r1.outcome, "restored");
  assert.equal(r1.session.reviewCommitsBefore, null);

  // Simulate a cache file written before `reviewCommitsBefore` existed: the
  // key is simply absent from the JSON, not present-and-null.
  const file = sessionCache.sessionViewerFile(ref, "github.com", "U_octocat", deps);
  const raw: Record<string, unknown> = JSON.parse(readFileSync(file, "utf8"));
  delete raw.reviewCommitsBefore;
  writeFileSync(file, JSON.stringify(raw));
  const r2 = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    session.account,
    deps,
  );
  assert.equal(r2.outcome, "restored");
  assert.equal(r2.session.reviewCommitsBefore, undefined);
});

void test("loadSession returns unrestorable when clone directory does not exist", async (t) => {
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
    readdirSync,
    remoteRepoOf: () => "octo/widget",
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: defaultAccount },
  };

  sessionCache.saveSession(
    ref,
    session,
    undefined,
    "github.com",
    writerDeps(deps, session.account),
    testWriterContext(session),
  );
  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    session.account,
    deps,
  );
  assert.deepEqual(restored, { outcome: "unrestorable", reason: "clone" });
});

void test("a session saved with its head as its base is built again, not restored", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };
  const session = makeFakeSession("octo/widget", 7, tmpDir(t, "purr-repo-"));
  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    readdirSync,
    remoteRepoOf: () => "octo/widget",
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: defaultAccount },
  };
  const restoredWith = async (base: string): Promise<string> => {
    sessionCache.saveSession(
      ref,
      { ...session, base },
      undefined,
      "github.com",
      writerDeps(deps, session.account),
      testWriterContext(session),
    );
    const ledger = testLedger(emptyReviewState());
    return (await sessionCache.loadSession(ref, ledger, session.account, deps)).outcome;
  };
  assert.ok(session.pr.commits.length > 0);
  assert.equal(await restoredWith(session.base), "restored");
  assert.equal(await restoredWith(session.head), "no-file");
});

void test("loadSession returns unrestorable when local git repository is missing head or base commits", async (t) => {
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
    readdirSync,
    remoteRepoOf: () => "octo/widget",
    // Simulate commit missing locally (e.g. after branch rebase or prune)
    hasCommit: (oid) => oid !== session.head,
    owner: { scope: createDisposerScope(), account: defaultAccount },
  };

  sessionCache.saveSession(
    ref,
    session,
    undefined,
    "github.com",
    writerDeps(deps, session.account),
    testWriterContext(session),
  );
  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    session.account,
    deps,
  );
  assert.deepEqual(restored, { outcome: "unrestorable", reason: "head" });
});

void test("loadSession returns unrestorable for corrupt JSON or mismatched version, and no-file for missing file", async (t) => {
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
    readdirSync,
    remoteRepoOf: () => "octo/widget",
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: defaultAccount },
  };

  const file = sessionCache.sessionCacheFile(ref, "github.com", deps);

  // 1. Missing file returns no-file
  assert.deepEqual(
    await sessionCache.loadSession(ref, testLedger(emptyReviewState()), defaultAccount, deps),
    { outcome: "no-file" },
  );

  // 2. Corrupt JSON returns unrestorable malformed
  mkdirSync(sessionCache.sessionCacheDir("github.com", deps), { recursive: true });
  writeFileSync(file, "{ bad json");
  const r2 = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    defaultAccount,
    deps,
  );
  assert.equal(r2.outcome, "unrestorable");
  assert.equal(r2.reason, "malformed");

  // 3. Version mismatch returns unrestorable malformed
  writeFileSync(file, JSON.stringify({ version: 999, repo: "octo/widget" }));
  const r3 = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    defaultAccount,
    deps,
  );
  assert.equal(r3.outcome, "unrestorable");
  assert.equal(r3.reason, "malformed");

  // 4. A cache written by an older format (version 1, old lastReview shape) is discarded
  assert.equal(sessionCache.CACHE_VERSION, 3);
  writeFileSync(file, JSON.stringify({ version: 1, repo: "octo/widget" }));
  const r4 = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    defaultAccount,
    deps,
  );
  assert.equal(r4.outcome, "unrestorable");
  assert.equal(r4.reason, "malformed");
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
    readdirSync,
    remoteRepoOf: () => "octo/widget",
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: defaultAccount },
  };

  // Initially save session with no review payload
  sessionCache.saveSession(
    ref,
    session,
    undefined,
    "github.com",
    writerDeps(deps, session.account),
    testWriterContext(session),
  );
  assert.equal(
    sessionCache.loadReviewPayload(ref, testWriterContext(session).principal, "github.com", deps),
    null,
  );

  // Save review payload
  const review: ReviewPayload = {
    pending: null,
    threads: [makeThread("t1", true)],
    conversation: [],
    timeline: [],
  };
  sessionCache.saveReviewPayload(
    ref,
    review,
    "github.com",
    writerDeps(deps, session.account),
    testWriterContext(session),
  );
  assert.deepEqual(
    sessionCache.loadReviewPayload(ref, testWriterContext(session).principal, "github.com", deps),
    review,
  );

  // Invalidate review payload clears it while keeping session data
  sessionCache.invalidateReviewPayload(
    ref,
    "github.com",
    writerDeps(deps, session.account),
    testWriterContext(session),
  );
  assert.equal(
    sessionCache.loadReviewPayload(ref, testWriterContext(session).principal, "github.com", deps),
    null,
  );

  // GitHubSession itself still loads
  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    defaultAccount,
    deps,
  );
  assert.equal(restored.outcome, "restored");
  if (restored.outcome !== "restored") throw new Error("expected restored");
  assert.equal(restored.session.repo, "octo/widget");
  assert.equal(restored.reviewPayload, undefined);

  // Delete session removes file completely
  sessionCache.deleteSession(ref, "github.com", deps);
  assert.deepEqual(
    await sessionCache.loadSession(ref, testLedger(emptyReviewState()), defaultAccount, deps),
    { outcome: "no-file" },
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
  store.save({ owner: "octo", repo: "widget" }, 7, preDiskCacheState, "github.com");

  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    readdirSync,
    remoteRepoOf: () => "octo/widget",
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: defaultAccount },
  };

  // Case A: No cache file exists yet (PR opened for the first time in new version)
  assert.deepEqual(
    await sessionCache.loadSession(
      ref,
      testLedger(store.load(ref, 7, "github.com")),
      defaultAccount,
      deps,
    ),
    { outcome: "no-file" },
  );
  // store.load directly loads the pre-existing state
  assert.deepEqual(store.load(ref, 7, "github.com"), preDiskCacheState);

  // Case B: GitHubSession was cached by a build after disk caching landed
  const session = makeFakeSession("octo/widget", 7, cloneDir);
  sessionCache.saveSession(
    ref,
    session,
    undefined,
    "github.com",
    writerDeps(deps, session.account),
    testWriterContext(session),
  );

  const restored = await sessionCache.loadSession(
    ref,
    testLedger(store.load(ref, 7, "github.com")),
    session.account,
    deps,
  );
  assert.equal(restored.outcome, "restored");
  if (restored.outcome !== "restored") throw new Error("expected restored");
  assert.deepEqual(restored.session.state, preDiskCacheState);
  assert.deepEqual(restored.session.state.collapsed, ["legacy.ts"]);
});

/* ------------------------------------------------- Format v3: shared and viewer files */

const layerRef: PrRef = { owner: "octo", repo: "widget", number: 7 };
const HEAD = "1111111111111111111111111111111111111111";

const layerDeps = (cache: string, cloneDir: string, account: Account): SessionCacheDeps => ({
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
  owner: { scope: createDisposerScope(), account },
});

const layerContext = (account: Account, viewerStale = false): sessionCache.SessionWriteContext => {
  const state = account.state();
  return {
    principal: state.kind === "signed-in" ? state.principal : null,
    generation: account.generation(),
    viewerStale,
  };
};

const lastReviewOf = (anchor: string): LastReviewPayload => ({ ...fakeLastReview, anchor });

/** A payload carrying every kind of viewer fact: pending review, pending
 * comment, permissions and the viewer's own reactions. */
const viewerFacingReview = (canEdit: boolean): ReviewPayload => ({
  stamp: { epoch: 1, revision: 3 },
  pending: canEdit ? { id: "PRR_pending", body: "draft" } : null,
  threads: [
    {
      ...makeThread("t1"),
      viewerCanResolve: canEdit,
      comments: [
        {
          id: "c1",
          databaseId: 11,
          author: "alice",
          body: "published",
          createdAt: "2026-09-01T00:00:00Z",
          pending: false,
          viewerCanUpdate: canEdit,
          viewerCanDelete: canEdit,
          url: null,
          reactions: [{ content: "THUMBS_UP", count: 2, viewerHasReacted: canEdit }],
        },
        ...(canEdit
          ? [
              {
                id: "c2",
                databaseId: null,
                author: "alice",
                body: "mine, pending",
                createdAt: "2026-09-02T00:00:00Z",
                pending: true,
                viewerCanUpdate: true,
                viewerCanDelete: true,
                url: null,
                reactions: [],
              },
            ]
          : []),
      ],
    },
  ],
  conversation: [
    {
      ...makeConversationComment("ic1", "Hello"),
      viewerCanUpdate: canEdit,
      viewerCanDelete: canEdit,
      reactions: [{ content: "HEART", count: 1, viewerHasReacted: canEdit }],
    },
  ],
  timeline: [
    {
      type: "review",
      id: "PRR_submitted",
      at: "2026-09-03T00:00:00Z",
      actor: "alice",
      state: "COMMENTED",
      body: "looks fine",
      url: null,
      commentCount: 1,
      viewerCanUpdate: canEdit,
    },
    {
      type: "review",
      id: "PRR_unasked",
      at: "2026-09-04T00:00:00Z",
      actor: "bob",
      state: "APPROVED",
      body: "",
      url: null,
      commentCount: 0,
    },
  ],
});

const layerChecks: [string, CommitCheck[] | null][] = [
  [HEAD, [{ kind: "run", name: "ci", conclusion: "SUCCESS" }]],
];

/** Today's (version 2) single-file format, as an older build wrote it. */
const v2Fixture = (cloneDir: string, reviewPayload: ReviewPayload) => ({
  version: 2,
  cachedAt: "2026-11-01T00:00:00.000Z",
  snapshotId: "snap-v2",
  principal: { host: "github.com", userId: "U_alice" },
  repo: "octo/widget",
  pr: fakePullRequest("octo/widget", 7),
  head: HEAD,
  base: "0000000000000000000000000000000000000000",
  dir: cloneDir,
  clone: { managed: true, history: "full" },
  viewerLogin: "alice",
  lastReview: lastReviewOf("anchor-v2"),
  reviewCommits: [HEAD],
  reviewCommitsBefore: "cursor-v2",
  commitChecks: layerChecks,
  reviewPayload,
});

const writeV2 = (deps: SessionCacheDeps, fixture: object): void => {
  mkdirSync(sessionCache.sessionCacheDir("github.com", deps), { recursive: true });
  writeFileSync(
    sessionCache.sessionCacheFile(layerRef, "github.com", deps),
    JSON.stringify(fixture, null, 2),
  );
};

const restoredOrThrow = (result: sessionCache.SessionLoadResult): sessionCache.RestoredOutcome => {
  if (result.outcome !== "restored") throw new Error(`expected restored, got ${result.outcome}`);
  return result;
};

const readJson = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, "utf8"));

/** The fields a session file persists, for comparing a restore with what was saved. */
const persistedFields = (s: GitHubSession) => ({
  snapshotId: s.snapshotId,
  repo: s.repo,
  source: s.source,
  head: s.head,
  base: s.base,
  dir: s.dir,
  clone: s.clone,
  viewerLogin: s.viewerLogin,
  lastReview: s.lastReview,
  reviewCommits: s.reviewCommits,
  reviewCommitsBefore: s.reviewCommitsBefore,
  commitChecks: s.commitChecks,
});

void test("v3 round-trip keeps shared and viewer parts in separate files", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  // A GitHub node id with `=`: the file name must still be one safe segment.
  const alice = fakeAccount({ login: "alice", userId: "MDQ6VXNlcjE=" });
  await alice.ready;
  const deps = layerDeps(cache, cloneDir, alice);
  const session = makeFakeSession("octo/widget", 7, cloneDir, {
    account: alice,
    owner: { scope: createDisposerScope(), account: alice },
    viewerLogin: "alice",
    lastReview: lastReviewOf("anchor-alice"),
    reviewCommits: [HEAD],
    reviewCommitsBefore: "cursor-alice",
    commitChecks: new Map(layerChecks),
  });
  const review = viewerFacingReview(true);

  const res = sessionCache.saveSession(
    layerRef,
    session,
    review,
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice),
  );
  assert.equal(res.outcome, "written");

  const sharedFile = sessionCache.sessionCacheFile(layerRef, "github.com", deps);
  const viewerFile = sessionCache.sessionViewerFile(layerRef, "github.com", "MDQ6VXNlcjE=", deps);
  assert.equal(
    viewerFile,
    join(
      cache,
      "sessions",
      `octo__widget__7.viewer.${Buffer.from("MDQ6VXNlcjE=").toString("base64url")}.json`,
    ),
  );
  assert.ok(!viewerFile.slice(viewerFile.lastIndexOf("/")).includes("="));
  assert.ok(existsSync(sharedFile), "shared file exists");
  assert.ok(existsSync(viewerFile), "viewer file exists");

  const sharedJson = JSON.stringify(JSON.parse(readFileSync(sharedFile, "utf8")));
  for (const needle of [
    "viewerLogin",
    "lastReview",
    "reviewCommits",
    "principal",
    "viewerCan",
    "viewerHasReacted",
    '"pending":true',
    "PRR_pending",
  ]) {
    assert.ok(!sharedJson.includes(needle), `shared file must not contain ${needle}`);
  }
  assert.equal(readJson(sharedFile).version, 3);
  assert.equal(readJson(viewerFile).version, 3);

  const restored = restoredOrThrow(
    await sessionCache.loadSession(layerRef, testLedger(emptyReviewState()), alice, deps),
  );
  assert.equal(restored.viewerStale, false);
  assert.deepEqual(persistedFields(restored.session), persistedFields(session));
  assert.equal(restored.session.principal?.userId, "MDQ6VXNlcjE=");
  assert.deepEqual(restored.reviewPayload, review);
  assert.equal(JSON.stringify(restored.reviewPayload), JSON.stringify(review));
});

void test("v2 file for the same principal migrates fully", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  await alice.ready;
  const deps = layerDeps(cache, cloneDir, alice);
  const review = viewerFacingReview(true);
  writeV2(deps, v2Fixture(cloneDir, review));

  // Load half: a characterization guard (a v2 file restores today too).
  const restored = restoredOrThrow(
    await sessionCache.loadSession(layerRef, testLedger(emptyReviewState()), alice, deps),
  );
  assert.equal(restored.viewerStale, false);
  assert.equal(restored.session.snapshotId, "snap-v2");
  assert.equal(restored.session.viewerLogin, "alice");
  assert.deepEqual(restored.session.lastReview, lastReviewOf("anchor-v2"));
  assert.deepEqual(restored.session.reviewCommits, [HEAD]);
  assert.equal(restored.session.reviewCommitsBefore, "cursor-v2");
  assert.deepEqual(restored.session.commitChecks, new Map(layerChecks));
  assert.deepEqual(restored.reviewPayload, review);

  // Save half: the next save writes the v3 shared and viewer files.
  const res = sessionCache.saveSession(
    layerRef,
    restored.session,
    undefined,
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice),
  );
  assert.equal(res.outcome, "written");
  const shared = readJson(sessionCache.sessionCacheFile(layerRef, "github.com", deps));
  assert.equal(shared.version, 3);
  assert.equal(shared.viewerLogin, undefined);
  assert.equal(shared.reviewPayload, undefined);
  const viewerFile = sessionCache.sessionViewerFile(layerRef, "github.com", "U_alice", deps);
  assert.ok(existsSync(viewerFile), "viewer file written");
  assert.equal(readJson(viewerFile).viewerLogin, "alice");

  const again = restoredOrThrow(
    await sessionCache.loadSession(layerRef, testLedger(emptyReviewState()), alice, deps),
  );
  assert.equal(again.viewerStale, false);
  assert.deepEqual(again.session.lastReview, lastReviewOf("anchor-v2"));
  assert.deepEqual(again.reviewPayload, review);
});

void test("v2 file for another principal migrates shared part only", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const bob = fakeAccount({ login: "bob", userId: "U_bob" });
  await bob.ready;
  const deps = layerDeps(cache, cloneDir, bob);
  const review = viewerFacingReview(true);
  writeV2(deps, v2Fixture(cloneDir, review));

  const restored = restoredOrThrow(
    await sessionCache.loadSession(layerRef, testLedger(emptyReviewState()), bob, deps),
  );
  assert.equal(restored.viewerStale, true);
  const restoredSource = restored.session.source;
  assert.ok(restoredSource.provider === "github");
  assert.deepEqual(restoredSource.pr, fakePullRequest("octo/widget", 7));
  assert.equal(restored.session.head, HEAD);
  assert.deepEqual(restored.session.commitChecks, new Map(layerChecks));
  assert.equal(restored.session.principal, undefined);
  assert.equal(restored.session.viewerLogin, undefined);
  assert.equal(restored.session.lastReview, undefined);
  assert.equal(restored.session.reviewCommits, undefined);
  assert.equal(restored.reviewPayload, undefined);

  // The shared review travels to the v3 shared file on the next save; no
  // viewer file is written while viewerStale, and Alice's v2 viewer part is gone.
  const res = sessionCache.saveSession(
    layerRef,
    restored.session,
    undefined,
    "github.com",
    writerDeps(deps, bob),
    layerContext(bob, true),
  );
  assert.equal(res.outcome, "stale-aborted");
  const shared = readJson(sessionCache.sessionCacheFile(layerRef, "github.com", deps));
  assert.equal(shared.version, 3);
  assert.deepEqual(shared.review, splitReviewPayload(review).shared);
  assert.deepEqual(shared.commitChecks, layerChecks);
  for (const userId of ["U_alice", "U_bob"]) {
    assert.ok(!existsSync(sessionCache.sessionViewerFile(layerRef, "github.com", userId, deps)));
  }
  const sharedJson = JSON.stringify(shared);
  assert.ok(!sharedJson.includes("viewerLogin") && !sharedJson.includes("anchor-v2"));
});

void test("a viewer file for another user is ignored", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  const bob = fakeAccount({ login: "bob", userId: "U_bob" });
  await Promise.all([alice.ready, bob.ready]);
  const deps = layerDeps(cache, cloneDir, alice);
  const sessionAs = (account: Account, login: string) =>
    makeFakeSession("octo/widget", 7, cloneDir, {
      account,
      owner: { scope: createDisposerScope(), account },
      viewerLogin: login,
      lastReview: lastReviewOf(`anchor-${login}`),
      reviewCommits: [login === "alice" ? HEAD : "b".repeat(40)],
    });
  const aliceReview = viewerFacingReview(true);
  const bobReview = viewerFacingReview(false);

  sessionCache.saveSession(
    layerRef,
    sessionAs(alice, "alice"),
    aliceReview,
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice),
  );
  sessionCache.saveSession(
    layerRef,
    sessionAs(bob, "bob"),
    bobReview,
    "github.com",
    writerDeps(deps, bob),
    layerContext(bob),
  );
  assert.ok(existsSync(sessionCache.sessionViewerFile(layerRef, "github.com", "U_alice", deps)));
  assert.ok(existsSync(sessionCache.sessionViewerFile(layerRef, "github.com", "U_bob", deps)));

  const asBob = restoredOrThrow(
    await sessionCache.loadSession(layerRef, testLedger(emptyReviewState()), bob, deps),
  );
  assert.equal(asBob.viewerStale, false);
  assert.equal(asBob.session.principal?.userId, "U_bob");
  assert.equal(asBob.session.viewerLogin, "bob");
  assert.deepEqual(asBob.session.lastReview, lastReviewOf("anchor-bob"));
  assert.deepEqual(asBob.session.reviewCommits, ["b".repeat(40)]);
  assert.deepEqual(asBob.reviewPayload, bobReview);

  // Alice keeps her own facts AND her paired review payload across Bob's save
  // (never mixed with Bob's viewer overlay).
  const asAlice = restoredOrThrow(
    await sessionCache.loadSession(layerRef, testLedger(emptyReviewState()), alice, deps),
  );
  assert.equal(asAlice.viewerStale, false);
  assert.equal(asAlice.session.viewerLogin, "alice");
  assert.deepEqual(asAlice.session.lastReview, lastReviewOf("anchor-alice"));
  assert.deepEqual(asAlice.reviewPayload, aliceReview);
});

void test("a viewer file whose recorded principal does not match is ignored", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  const bob = fakeAccount({ login: "bob", userId: "U_bob" });
  await Promise.all([alice.ready, bob.ready]);
  const deps = layerDeps(cache, cloneDir, alice);
  sessionCache.saveSession(
    layerRef,
    makeFakeSession("octo/widget", 7, cloneDir, {
      account: alice,
      owner: { scope: createDisposerScope(), account: alice },
    }),
    viewerFacingReview(true),
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice),
  );
  // Alice's viewer file placed under Bob's name.
  writeFileSync(
    sessionCache.sessionViewerFile(layerRef, "github.com", "U_bob", deps),
    readFileSync(sessionCache.sessionViewerFile(layerRef, "github.com", "U_alice", deps), "utf8"),
  );
  const asBob = restoredOrThrow(
    await sessionCache.loadSession(layerRef, testLedger(emptyReviewState()), bob, deps),
  );
  assert.equal(asBob.viewerStale, true);
  assert.equal(asBob.session.viewerLogin, undefined);
  assert.equal(asBob.session.lastReview, undefined);
  assert.equal(asBob.reviewPayload, undefined);
});

void test("invalidateReviewPayload removes the viewer review only", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  await alice.ready;
  const deps = layerDeps(cache, cloneDir, alice);
  const review = viewerFacingReview(true);
  sessionCache.saveSession(
    layerRef,
    makeFakeSession("octo/widget", 7, cloneDir, {
      account: alice,
      owner: { scope: createDisposerScope(), account: alice },
      viewerLogin: "alice",
    }),
    review,
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice),
  );
  const sharedBefore = readFileSync(
    sessionCache.sessionCacheFile(layerRef, "github.com", deps),
    "utf8",
  );

  const res = sessionCache.invalidateReviewPayload(
    layerRef,
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice),
  );
  assert.equal(res.outcome, "written");
  assert.equal(
    readFileSync(sessionCache.sessionCacheFile(layerRef, "github.com", deps), "utf8"),
    sharedBefore,
  );
  const viewer = readJson(sessionCache.sessionViewerFile(layerRef, "github.com", "U_alice", deps));
  assert.equal(viewer.review, undefined);
  assert.equal(viewer.viewerLogin, "alice");

  const restored = restoredOrThrow(
    await sessionCache.loadSession(layerRef, testLedger(emptyReviewState()), alice, deps),
  );
  assert.equal(restored.viewerStale, false);
  assert.equal(restored.session.viewerLogin, "alice");
  assert.equal(restored.reviewPayload, undefined);
  assert.equal(
    sessionCache.loadReviewPayload(layerRef, layerContext(alice).principal, "github.com", deps),
    null,
  );
});

void test("deleteSession removes viewer siblings", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  const bob = fakeAccount({ login: "bob", userId: "U_bob" });
  await Promise.all([alice.ready, bob.ready]);
  const deps = layerDeps(cache, cloneDir, alice);
  for (const account of [alice, bob]) {
    sessionCache.saveSession(
      layerRef,
      makeFakeSession("octo/widget", 7, cloneDir, {
        account,
        owner: { scope: createDisposerScope(), account },
      }),
      undefined,
      "github.com",
      writerDeps(deps, account),
      layerContext(account),
    );
  }
  // PR 70's files share the prefix up to the number and must survive.
  const otherRef: PrRef = { owner: "octo", repo: "widget", number: 70 };
  const otherShared = sessionCache.sessionCacheFile(otherRef, "github.com", deps);
  const otherViewer = sessionCache.sessionViewerFile(otherRef, "github.com", "U_alice", deps);
  writeFileSync(otherShared, "{}");
  writeFileSync(otherViewer, "{}");
  // A repo whose name continues this PR's viewer prefix: its viewer files
  // start with `octo__widget__7.viewer.` too, and must survive.
  const prefixRef: PrRef = { owner: "octo", repo: "widget__7.viewer.x", number: 2 };
  const prefixViewer = sessionCache.sessionViewerFile(prefixRef, "github.com", "U_alice", deps);
  assert.ok(prefixViewer.includes("octo__widget__7.viewer.x__2.viewer."));
  writeFileSync(prefixViewer, "{}");

  sessionCache.deleteSession(layerRef, "github.com", deps);

  assert.ok(!existsSync(sessionCache.sessionCacheFile(layerRef, "github.com", deps)));
  assert.ok(!existsSync(sessionCache.sessionViewerFile(layerRef, "github.com", "U_alice", deps)));
  assert.ok(!existsSync(sessionCache.sessionViewerFile(layerRef, "github.com", "U_bob", deps)));
  assert.ok(existsSync(otherShared));
  assert.ok(existsSync(otherViewer));
  assert.ok(existsSync(prefixViewer), "another repo's viewer file must survive");
});

void test("a viewer file written against another head or base is ignored", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  const bob = fakeAccount({ login: "bob", userId: "U_bob" });
  await Promise.all([alice.ready, bob.ready]);
  const deps = layerDeps(cache, cloneDir, alice);
  const sessionAs = (account: Account, extra: Partial<GitHubSession>) =>
    makeFakeSession("octo/widget", 7, cloneDir, {
      account,
      owner: { scope: createDisposerScope(), account },
      ...extra,
    });

  // Alice saves at H1/B1.
  sessionCache.saveSession(
    layerRef,
    sessionAs(alice, { viewerLogin: "alice", lastReview: lastReviewOf("anchor-h1") }),
    viewerFacingReview(true),
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice),
  );

  // A later shared write moves the head (Bob's refresh) ...
  sessionCache.saveSession(
    layerRef,
    sessionAs(bob, { head: "2".repeat(40), viewerLogin: "bob" }),
    undefined,
    "github.com",
    writerDeps(deps, bob),
    layerContext(bob),
  );
  const movedHead = restoredOrThrow(
    await sessionCache.loadSession(layerRef, testLedger(emptyReviewState()), alice, deps),
  );
  assert.equal(movedHead.session.head, "2".repeat(40));
  assert.equal(movedHead.viewerStale, true, "Alice's H1-era facts do not stand at H2");
  assert.equal(movedHead.session.viewerLogin, undefined);
  assert.equal(movedHead.session.lastReview, undefined);
  assert.equal(movedHead.reviewPayload, undefined);

  // ... or the base (a viewerStale save after a retarget).
  sessionCache.saveSession(
    layerRef,
    sessionAs(alice, { viewerLogin: "alice", lastReview: lastReviewOf("anchor-h1") }),
    undefined,
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice),
  );
  sessionCache.saveSession(
    layerRef,
    sessionAs(bob, { base: "3".repeat(40), viewerLogin: undefined, lastReview: undefined }),
    undefined,
    "github.com",
    writerDeps(deps, bob),
    layerContext(bob, true),
  );
  const movedBase = restoredOrThrow(
    await sessionCache.loadSession(layerRef, testLedger(emptyReviewState()), alice, deps),
  );
  assert.equal(movedBase.session.base, "3".repeat(40));
  assert.equal(movedBase.viewerStale, true, "Alice's B1-era facts do not stand at B3");
  assert.equal(movedBase.session.lastReview, undefined);

  // A shared write at the same head and base keeps Alice's facts.
  sessionCache.saveSession(
    layerRef,
    sessionAs(alice, { viewerLogin: "alice", lastReview: lastReviewOf("anchor-h1") }),
    undefined,
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice),
  );
  sessionCache.saveSession(
    layerRef,
    sessionAs(bob, { viewerLogin: "bob" }),
    undefined,
    "github.com",
    writerDeps(deps, bob),
    layerContext(bob),
  );
  const sameHead = restoredOrThrow(
    await sessionCache.loadSession(layerRef, testLedger(emptyReviewState()), alice, deps),
  );
  assert.equal(sameHead.viewerStale, false);
  assert.deepEqual(sameHead.session.lastReview, lastReviewOf("anchor-h1"));
});

void test("loadReviewPayload reads only the principal's viewer file at the shared head and base", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  const bob = fakeAccount({ login: "bob", userId: "U_bob" });
  await Promise.all([alice.ready, bob.ready]);
  const deps = layerDeps(cache, cloneDir, alice);
  const sessionAs = (account: Account, extra: Partial<GitHubSession> = {}) =>
    makeFakeSession("octo/widget", 7, cloneDir, {
      account,
      owner: { scope: createDisposerScope(), account },
      ...extra,
    });
  const review = viewerFacingReview(true);
  sessionCache.saveSession(
    layerRef,
    sessionAs(alice),
    review,
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice),
  );
  const payloadFor = (account: Account) =>
    sessionCache.loadReviewPayload(layerRef, layerContext(account).principal, "github.com", deps);

  assert.equal(JSON.stringify(payloadFor(alice)), JSON.stringify(review));
  assert.equal(payloadFor(bob), null, "Bob never reads Alice's viewer review");
  assert.equal(sessionCache.loadReviewPayload(layerRef, null, "github.com", deps), null);

  // Bob's shared write moves the head; the shared review stays paired with
  // Alice's viewer file, but her H1-era facts do not stand at H2.
  sessionCache.saveSession(
    layerRef,
    sessionAs(bob, { head: "2".repeat(40) }),
    undefined,
    "github.com",
    writerDeps(deps, bob),
    layerContext(bob),
  );
  assert.equal(payloadFor(alice), null);
  assert.equal(payloadFor(bob), null);
});

void test("beside a v2 file, a v3 viewer file yields to the v2 file's own viewer part, older or newer", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  await alice.ready;
  const deps = layerDeps(cache, cloneDir, alice);
  // The v2 file (cachedAt 2026-11-01) replaced a v3 shared file; Alice's v3
  // viewer file from before the downgrade is still there.
  writeV2(deps, v2Fixture(cloneDir, viewerFacingReview(true)));
  const viewerFile = sessionCache.sessionViewerFile(layerRef, "github.com", "U_alice", deps);
  const writeViewer = (cachedAt: string, anchor: string) =>
    writeFileSync(
      viewerFile,
      JSON.stringify({
        version: 3,
        cachedAt,
        principal: { host: "github.com", userId: "U_alice" },
        head: HEAD,
        base: "0000000000000000000000000000000000000000",
        viewerLogin: "alice",
        lastReview: lastReviewOf(anchor),
      }),
    );
  const lastReviewRead = async () =>
    restoredOrThrow(
      await sessionCache.loadSession(layerRef, testLedger(emptyReviewState()), alice, deps),
    ).session.lastReview;

  writeViewer("2026-10-01T00:00:00.000Z", "anchor-v3-older");
  assert.deepEqual(await lastReviewRead(), lastReviewOf("anchor-v2"), "the newer v2 part wins");

  // Newer: the first half of a conversion whose shared half never landed.
  writeViewer("2026-12-01T00:00:00.000Z", "anchor-v3-newer");
  assert.deepEqual(await lastReviewRead(), lastReviewOf("anchor-v2"), "the committed v2 part wins");
});

/** The review with its conversation comment's body replaced: a shared change. */
const withConversationBody = (review: ReviewPayload, body: string): ReviewPayload => ({
  ...review,
  conversation: [{ ...review.conversation[0]!, body }],
});

void test("a conversion from v2 interrupted at the shared file keeps the v2 review readable, and the next save completes it", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  await alice.ready;
  const deps = layerDeps(cache, cloneDir, alice);
  const review = viewerFacingReview(true);
  writeV2(deps, v2Fixture(cloneDir, review));
  const sharedFile = sessionCache.sessionCacheFile(layerRef, "github.com", deps);
  const updated = withConversationBody(review, "Hello again");

  const failingShared: SessionCacheDeps = {
    ...deps,
    renameSync: (from, to) => {
      if (to === sharedFile) throw new Error("rename refused");
      renameSync(from, to);
    },
  };
  const failed = sessionCache.saveReviewPayload(
    layerRef,
    updated,
    "github.com",
    writerDeps(failingShared, alice),
    layerContext(alice),
  );
  assert.equal(failed.outcome, "disk-failed");
  assert.equal(readJson(sharedFile).version, 2, "the shared file is still the v2 file");
  assert.ok(existsSync(sessionCache.sessionViewerFile(layerRef, "github.com", "U_alice", deps)));

  const restored = restoredOrThrow(
    await sessionCache.loadSession(layerRef, testLedger(emptyReviewState()), alice, deps),
  );
  assert.equal(restored.viewerStale, false);
  assert.deepEqual(restored.reviewPayload, review, "the intact v2 review is served");
  assert.deepEqual(restored.session.lastReview, lastReviewOf("anchor-v2"));

  const done = sessionCache.saveReviewPayload(
    layerRef,
    updated,
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice),
  );
  assert.equal(done.outcome, "written");
  assert.equal(readJson(sharedFile).version, 3);
  assert.deepEqual(
    sessionCache.loadReviewPayload(layerRef, layerContext(alice).principal, "github.com", deps),
    updated,
  );
});

void test("with one viewer, each changed review replaces the shared review and keeps no prior copy", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  await alice.ready;
  const deps = layerDeps(cache, cloneDir, alice);
  const review = viewerFacingReview(true);
  sessionCache.saveSession(
    layerRef,
    makeFakeSession("octo/widget", 7, cloneDir, {
      account: alice,
      owner: { scope: createDisposerScope(), account: alice },
    }),
    review,
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice),
  );
  let last = review;
  for (const body of ["b1", "b2", "b3", "b4"]) {
    last = withConversationBody(review, body);
    const res = sessionCache.saveReviewPayload(
      layerRef,
      last,
      "github.com",
      writerDeps(deps, alice),
      layerContext(alice),
    );
    assert.equal(res.outcome, "written");
  }
  const shared = readJson(sessionCache.sessionCacheFile(layerRef, "github.com", deps));
  assert.equal(shared.priorReviews, undefined, "no prior shared review is kept");
  assert.deepEqual(
    sessionCache.loadReviewPayload(layerRef, layerContext(alice).principal, "github.com", deps),
    last,
  );
});

void test("a prior shared review is kept while another viewer file pairs with it, and dropped once none does", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  const bob = fakeAccount({ login: "bob", userId: "U_bob" });
  await Promise.all([alice.ready, bob.ready]);
  const deps = layerDeps(cache, cloneDir, alice);
  const sessionAs = (account: Account) =>
    makeFakeSession("octo/widget", 7, cloneDir, {
      account,
      owner: { scope: createDisposerScope(), account },
    });
  const bobReview = viewerFacingReview(false);
  sessionCache.saveSession(
    layerRef,
    sessionAs(bob),
    bobReview,
    "github.com",
    writerDeps(deps, bob),
    layerContext(bob),
  );
  const aliceBase = viewerFacingReview(true);
  for (const body of ["a1", "a2", "a3"]) {
    sessionCache.saveSession(
      layerRef,
      sessionAs(alice),
      withConversationBody(aliceBase, body),
      "github.com",
      writerDeps(deps, alice),
      layerContext(alice),
    );
  }
  const payloadFor = (account: Account) =>
    sessionCache.loadReviewPayload(layerRef, layerContext(account).principal, "github.com", deps);
  assert.deepEqual(payloadFor(bob), bobReview, "Bob's viewer file still pairs");
  assert.deepEqual(payloadFor(alice), withConversationBody(aliceBase, "a3"));
  const priors = readJson(sessionCache.sessionCacheFile(layerRef, "github.com", deps)).priorReviews;
  assert.equal(
    Object.keys(priors ?? {}).length,
    1,
    "only Bob's review is kept, not Alice's older ones",
  );

  // Bob moves to the current review; nothing pairs with his old one any more.
  sessionCache.saveSession(
    layerRef,
    sessionAs(bob),
    withConversationBody(bobReview, "a3"),
    "github.com",
    writerDeps(deps, bob),
    layerContext(bob),
  );
  sessionCache.saveSession(
    layerRef,
    sessionAs(alice),
    withConversationBody(aliceBase, "a4"),
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice),
  );
  assert.deepEqual(payloadFor(bob), withConversationBody(bobReview, "a3"));
  assert.deepEqual(payloadFor(alice), withConversationBody(aliceBase, "a4"));
  const after = readJson(sessionCache.sessionCacheFile(layerRef, "github.com", deps)).priorReviews;
  assert.equal(
    Object.keys(after ?? {}).length,
    1,
    "Bob's old review is gone; his current one stays",
  );
});

/** Alice (and optionally Bob) with one stored session pair each at the same review. */
const pairedViewers = async (t: TestContext, withBob: boolean) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  const bob = fakeAccount({ login: "bob", userId: "U_bob" });
  await Promise.all([alice.ready, bob.ready]);
  const deps = layerDeps(cache, cloneDir, alice);
  const review = viewerFacingReview(true);
  for (const account of withBob ? [bob, alice] : [alice]) {
    sessionCache.saveSession(
      layerRef,
      makeFakeSession("octo/widget", 7, cloneDir, {
        account,
        owner: { scope: createDisposerScope(), account },
      }),
      review,
      "github.com",
      writerDeps(deps, account),
      layerContext(account),
    );
  }
  const payloadFor = (account: Account) =>
    sessionCache.loadReviewPayload(layerRef, layerContext(account).principal, "github.com", deps);
  assert.deepEqual(payloadFor(alice), review, "Alice's pair is readable before the save");
  return { alice, bob, deps, review, payloadFor, cloneDir };
};

void test("a review save that writes only the shared file while viewerStale keeps the review the unchanged viewer file pairs with", async (t) => {
  const { alice, deps, review, payloadFor, cloneDir } = await pairedViewers(t, false);
  const result = sessionCache.saveReviewPayload(
    layerRef,
    withConversationBody(review, "changed"),
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice, true),
  );
  assert.equal(result.outcome, "stale-aborted", "no viewer data is written");
  assert.deepEqual(payloadFor(alice), review, "Alice's cached review is still readable");

  const sessionResult = sessionCache.saveSession(
    layerRef,
    makeFakeSession("octo/widget", 7, cloneDir, {
      account: alice,
      owner: { scope: createDisposerScope(), account: alice },
    }),
    withConversationBody(review, "changed again"),
    "github.com",
    writerDeps(deps, alice),
    layerContext(alice, true),
  );
  assert.equal(sessionResult.outcome, "stale-aborted");
  assert.deepEqual(payloadFor(alice), review, "a whole-session save keeps it readable too");
});

void test("a review save keeps the review another viewer file pairs with when that file cannot be read or parsed", async (t) => {
  for (const failure of ["read", "malformed", "not a viewer file"] as const) {
    const { alice, bob, deps, review, payloadFor } = await pairedViewers(t, true);
    const bobFile = sessionCache.sessionViewerFile(layerRef, "github.com", "U_bob", deps);
    const failing: SessionCacheDeps = {
      ...deps,
      readFileSync: (path) => {
        if (path !== bobFile) return readFileSync(path, "utf8");
        if (failure === "read") throw Object.assign(new Error("EIO"), { code: "EIO" });
        return failure === "malformed" ? "{" : "{}";
      },
    };
    const result = sessionCache.saveReviewPayload(
      layerRef,
      withConversationBody(review, "changed"),
      "github.com",
      writerDeps(failing, alice),
      layerContext(alice),
    );
    assert.equal(result.outcome, "written");
    assert.deepEqual(payloadFor(bob), review, `Bob's pair survives: ${failure}`);
    assert.deepEqual(payloadFor(alice), withConversationBody(review, "changed"));
  }
});

void test("a single viewer's review saves list the sessions directory only when the review changes", async (t) => {
  const { alice, deps, review, payloadFor } = await pairedViewers(t, false);
  let listings = 0;
  const counted: SessionCacheDeps = {
    ...deps,
    readdirSync: (path) => {
      listings++;
      return readdirSync(path);
    },
  };
  for (let i = 0; i < 3; i++) {
    sessionCache.saveReviewPayload(
      layerRef,
      review,
      "github.com",
      writerDeps(counted, alice),
      layerContext(alice),
    );
  }
  assert.equal(listings, 0, "an unchanged review lists nothing");
  const changed = withConversationBody(review, "changed");
  sessionCache.saveReviewPayload(
    layerRef,
    changed,
    "github.com",
    writerDeps(counted, alice),
    layerContext(alice),
  );
  assert.equal(listings, 1, "a changed review lists once");
  assert.deepEqual(payloadFor(alice), changed);
  assert.equal(
    readJson(sessionCache.sessionCacheFile(layerRef, "github.com", deps)).priorReviews,
    undefined,
    "no prior shared review is kept",
  );
});

void test("a restored session drops a bot author URL that is not on the configured web origin", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };
  const account = fakeAccount({ host: "ghe.example:8443" });
  const deps: SessionCacheDeps = {
    cacheDir: () => cache,
    existsSync,
    readFileSync: (p) => readFileSync(p, "utf8"),
    writeFileSync,
    renameSync,
    unlinkSync,
    mkdirSync,
    readdirSync,
    // The clone's origin is on the account's host: read for any other, it is no repository.
    remoteRepoOf: (d, host) =>
      d === cloneDir && host === "ghe.example:8443" ? "octo/widget" : null,
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account },
  };
  const owner = { scope: createDisposerScope(), account };
  const restoreWithAuthorUrl = async (url: string) => {
    const session = makeFakeSession("octo/widget", 7, cloneDir, { owner, account });
    editSessionPr(session, { author: { is_bot: true, login: "ci", url } });
    sessionCache.saveSession(
      ref,
      session,
      undefined,
      "ghe.example:8443",
      writerDeps(deps, account),
      testWriterContext(session),
    );
    const restored = await sessionCache.loadSession(
      ref,
      testLedger(emptyReviewState()),
      account,
      deps,
    );
    assert.equal(restored.outcome, "restored");
    if (restored.outcome !== "restored") throw new Error("expected restored");
    return restored.session.pr.author;
  };

  // A legacy session saved with the synthetic github.com URL: the stale URL goes, and the
  // byline falls back to the configured origin.
  assert.deepEqual(await restoreWithAuthorUrl("https://github.com/apps/ci"), {
    isBot: true,
    login: "ci",
  });
  // GitHub's own URL on the origin is kept exactly.
  assert.deepEqual(await restoreWithAuthorUrl("https://ghe.example:8443/apps/acme-ci"), {
    isBot: true,
    login: "ci",
    url: "https://ghe.example:8443/apps/acme-ci",
  });
});

void test("a saved session keeps what it learned since GitHub answered: every commit, no page left, an edited description", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const cloneDir = tmpDir(t, "purr-repo-");
  const ref: PrRef = { owner: "octo", repo: "widget", number: 7 };
  const account = fakeAccount();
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
    owner: { scope: createDisposerScope(), account },
  };
  const session = makeFakeSession("octo/widget", 7, cloneDir, {
    owner: { scope: createDisposerScope(), account },
    account,
  });
  // GitHub answered the first page, with a next one to read.
  editSessionPr(session, {
    body: "as opened",
    commits: [{ oid: "a".repeat(40) }],
    commitsEndCursor: "cursor-1",
  });
  // Since then: the rest of the commits were read, and the description was edited.
  session.pr = {
    ...withoutCursor(session.pr),
    body: "edited",
    commits: [{ oid: "a".repeat(40) }, { oid: "b".repeat(40) }],
  };
  sessionCache.saveSession(
    ref,
    session,
    undefined,
    "github.com",
    writerDeps(deps, account),
    testWriterContext(session),
  );

  // oxlint-disable-next-line no-unsafe-type-assertion -- the file this test just wrote
  const saved = readJson(sessionCache.sessionCacheFile(ref, "github.com", deps)).pr as Record<
    string,
    unknown
  >;
  assert.equal(saved.body, "edited");
  assert.deepEqual(saved.commits, [{ oid: "a".repeat(40) }, { oid: "b".repeat(40) }]);
  assert.equal(saved.commitsEndCursor, undefined);
});

void test("the viewer's permission to edit the PR is not stored in the shared snapshot", async (t) => {
  // The shared file is read by whichever account opens the PR next: one account's
  // `viewerCanUpdate` must not become another's. A restored session leaves it unknown.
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
    readdirSync,
    remoteRepoOf: (d) => (d === cloneDir ? "octo/widget" : null),
    hasCommit: () => true,
    owner: { scope: createDisposerScope(), account: defaultAccount },
  };
  const session = makeFakeSession("octo/widget", 7, cloneDir);
  editSessionPr(session, { viewerCanUpdate: true });
  assert.equal(session.pr.viewerCanUpdate, true);
  sessionCache.saveSession(
    ref,
    session,
    undefined,
    "github.com",
    writerDeps(deps, session.account),
    testWriterContext(session),
  );
  for (const file of readdirSync(cache, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".json")) continue;
    assert.ok(!readFileSync(join(cache, file), "utf8").includes("viewerCanUpdate"), file);
  }
  const restored = await sessionCache.loadSession(
    ref,
    testLedger(emptyReviewState()),
    session.account,
    deps,
  );
  assert.equal(restored.outcome, "restored");
  if (restored.outcome !== "restored") throw new Error("expected restored");
  assert.equal(restored.session.pr.viewerCanUpdate, undefined);
});
