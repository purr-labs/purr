// Regression tests for Group 2a-2c: shared cache joiner isolation, sessionCache you/reviewId,
// and Spec §5/§13 owedTo Viewed sync on "Choose another".

import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import type { LastReviewPayload, ReviewPayload } from "@purr/api-types";
import { AccountChangedError, type Account } from "../src/account/account.ts";
import { createCache, createDisposerScope, type CacheAccount } from "../src/cache.ts";
import type { PullRequest } from "../src/github.ts";
import type { GitHubSession } from "../src/review.ts";
import * as sessionCache from "../src/sessionCache.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { emptyReviewState, testLedger } from "./helpers/ledger.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtIdentityKey } from "./helpers/builtKeys.ts";
import { answerBuildAs, hubot, queryOf, startWith } from "./helpers/multiAccountServer.ts";

/* -------------------------------------------------------------------- 2a */

const stubAccount = (): CacheAccount & { bump: () => void } => {
  let gen = 1;
  return {
    generation: () => gen,
    registerScoped: () => () => {},
    bump: () => {
      gen += 1;
    },
  };
};

void test("2a: shared cache joiner retries its own load when starter's gate moves mid-flight", async () => {
  const gateA = stubAccount();
  const gateB = stubAccount();
  const scope = createDisposerScope();
  const cache = createCache<string, string>(
    {
      name: "shared-joiner-isolation",
      invalidation: { on: "shared" },
      okTtlMs: 60_000,
      failureTtlMs: 1_000,
      maxEntries: 10,
    },
    { account: gateA, scope },
    (k) => k,
  );

  const firstGate = Promise.withResolvers<string>();
  let aLoads = 0;
  let bLoads = 0;

  const callA = cache.get(
    "pr-1",
    async () => {
      aLoads += 1;
      return { kind: "ok", value: await firstGate.promise };
    },
    { account: gateA },
  );
  const callB = cache.get(
    "pr-1",
    async () => {
      bLoads += 1;
      return { kind: "ok", value: "fresh-from-B" };
    },
    { account: gateB },
  );

  // A's generation moves mid-flight while B's generation stays untouched.
  gateA.bump();
  firstGate.resolve("stale-from-A");

  const [ansA, ansB] = await Promise.all([callA, callB]);
  assert.equal(ansA.value, "stale-from-A");
  assert.equal(ansA.isCurrent(), false);
  assert.equal(ansB.value, "fresh-from-B");
  assert.equal(ansB.isCurrent(), true);
  assert.equal(aLoads, 1);
  assert.equal(bLoads, 1);
  assert.equal(cache.peek("pr-1")?.value, "fresh-from-B");

  // Also test when A's load rejects with AccountChangedError while B's gate is still current.
  const errGate = Promise.withResolvers<void>();
  const callA2 = cache.get(
    "pr-2",
    async () => {
      await errGate.promise;
      throw new AccountChangedError("A changed");
    },
    { account: gateA },
  );
  const callB2 = cache.get("pr-2", async () => ({ kind: "ok", value: "recovered-by-B" }), {
    account: gateB,
  });
  gateA.bump();
  errGate.resolve();

  await assert.rejects(() => callA2, AccountChangedError);
  const ansB2 = await callB2;
  assert.equal(ansB2.value, "recovered-by-B");
  assert.equal(ansB2.isCurrent(), true);
  scope.dispose();
});

/* -------------------------------------------------------------------- 2b */

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const ref1 = { owner: "octo", repo: "widget", number: 7 };

const makeFakeSession = (
  repo: string,
  number: number,
  dir: string,
  extra: Partial<GitHubSession> & { account: Account; owner: GitHubSession["owner"] },
): GitHubSession => {
  const pr: PullRequest = {
    id: "PR_kwDOtest",
    number,
    title: "Test PR",
    body: "",
    url: `https://github.com/${repo}/pull/${number}`,
    author: { login: "octocat", is_bot: false, url: "https://github.com/octocat" },
    baseRefName: "main",
    headRefName: "feat",
    headRefOid: HEAD,
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    commits: [{ oid: HEAD }],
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
  };
  const state = emptyReviewState();
  return {
    snapshotId: "snap-1",
    repo,
    ...sessionChangeOf(pr),
    head: HEAD,
    base: BASE,
    dir,
    clone: { managed: false, history: "full" },
    state,
    ledger: testLedger(state),
    ...extra,
  };
};

const makeReview = (body: string, viewerPending: string | null): ReviewPayload => ({
  threads: [],
  conversation: [
    {
      id: "ic1",
      databaseId: 1,
      body,
      createdAt: "2026-09-01T00:00:00Z",
      viewerCanUpdate: viewerPending !== null,
      viewerCanDelete: viewerPending !== null,
      url: null,
      reactions: [],
    },
  ],
  timeline: [],
  pending: viewerPending ? { id: "PRR_1", body: viewerPending } : null,
  stamp: { epoch: 1, revision: 1 },
});

const makeLastReview = (anchor: string): LastReviewPayload => ({
  anchor,
  reviewedOid: "0".repeat(40),
  reviewedShort: "0000000",
  submittedAt: "2026-09-01T00:00:00Z",
  state: "COMMENTED",
  status: "at-head",
  baseline: "exact",
  baseChanged: false,
});

const cacheDepsFor = (
  cacheDir: string,
  account: Account,
  youLogins?: () => readonly string[] | undefined,
): sessionCache.SessionCacheDeps => ({
  ...sessionCache.defaultSessionCacheOps,
  cacheDir: () => cacheDir,
  remoteRepoOf: () => "octo/widget",
  hasCommit: () => true,
  owner: { scope: createDisposerScope(), account },
  ...(youLogins ? { youLogins } : {}),
});

void test("2b: sessionCache invalidates cached lastReview when youLogins changes", async (t) => {
  const cache = tmpDir(t, "sc-2b-you-");
  const cloneDir = tmpDir(t, "sc-2b-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  await alice.ready;

  let currentYou: readonly string[] | undefined = ["alice", "bob"];
  const deps = cacheDepsFor(cache, alice, () => currentYou);
  const session = makeFakeSession("octo/widget", 7, cloneDir, {
    account: alice,
    owner: { scope: createDisposerScope(), account: alice },
    head: HEAD,
    base: BASE,
    viewerLogin: "alice",
    lastReview: makeLastReview("c".repeat(40)),
  });
  const principal = { host: "github.com", userId: "U_alice", login: "alice" };
  sessionCache.saveSession(
    ref1,
    session,
    makeReview("hello", "alice draft"),
    "github.com",
    { ...deps, account: alice },
    { principal, generation: alice.generation(), viewerStale: false, you: currentYou },
  );

  // Same youLogins (different case/order) restores lastReview cleanly.
  currentYou = ["BOB", "Alice"];
  const hit = await sessionCache.loadSession(ref1, testLedger(emptyReviewState()), alice, deps);
  assert.equal(hit.outcome, "restored");
  assert.equal(hit.viewerStale, false);
  assert.deepEqual(hit.session.lastReview, makeLastReview("c".repeat(40)));

  // Adding a third identity changes youLogins -> cached lastReview is cleared & viewerStale is true.
  currentYou = ["alice", "bob", "carol"];
  const stale = await sessionCache.loadSession(ref1, testLedger(emptyReviewState()), alice, deps);
  assert.equal(stale.outcome, "restored");
  assert.equal(stale.viewerStale, true);
  assert.equal(stale.session.lastReview, undefined);

  // Dropping back to single-identity (undefined) also invalidates the 2-identity cached lastReview.
  currentYou = undefined;
  const staleSingle = await sessionCache.loadSession(
    ref1,
    testLedger(emptyReviewState()),
    alice,
    deps,
  );
  assert.equal(staleSingle.outcome, "restored");
  assert.equal(staleSingle.viewerStale, true);
  assert.equal(staleSingle.session.lastReview, undefined);
});

void test("2b: sessionCache preserves paired ViewerReview across A -> B -> A even when B updates shared content, and rejects unknown reviewId", async (t) => {
  const cache = tmpDir(t, "sc-2b-pair-");
  const cloneDir = tmpDir(t, "sc-2b-pair-repo-");
  const alice = fakeAccount({ login: "alice", userId: "U_alice" });
  const bob = fakeAccount({ login: "bob", userId: "U_bob" });
  await Promise.all([alice.ready, bob.ready]);

  const aliceDeps = cacheDepsFor(cache, alice);
  const bobDeps = cacheDepsFor(cache, bob);
  const aliceReview = makeReview("comment v1", "alice draft");
  const bobReview = makeReview("comment v2 (edited by bob)", "bob draft");

  sessionCache.saveSession(
    ref1,
    makeFakeSession("octo/widget", 7, cloneDir, {
      account: alice,
      owner: { scope: createDisposerScope(), account: alice },
      head: HEAD,
      base: BASE,
      viewerLogin: "alice",
    }),
    aliceReview,
    "github.com",
    { ...aliceDeps, account: alice },
    {
      principal: { host: "github.com", userId: "U_alice", login: "alice" },
      generation: alice.generation(),
      viewerStale: false,
    },
  );
  sessionCache.saveSession(
    ref1,
    makeFakeSession("octo/widget", 7, cloneDir, {
      account: bob,
      owner: { scope: createDisposerScope(), account: bob },
      head: HEAD,
      base: BASE,
      viewerLogin: "bob",
    }),
    bobReview,
    "github.com",
    { ...bobDeps, account: bob },
    {
      principal: { host: "github.com", userId: "U_bob", login: "bob" },
      generation: bob.generation(),
      viewerStale: false,
    },
  );

  // Both Bob and Alice restore their exact paired reviewPayload without cross-contamination.
  const asBob = await sessionCache.loadSession(ref1, testLedger(emptyReviewState()), bob, bobDeps);
  assert.equal(asBob.outcome, "restored");
  assert.deepEqual(asBob.reviewPayload, bobReview);

  const asAlice = await sessionCache.loadSession(
    ref1,
    testLedger(emptyReviewState()),
    alice,
    aliceDeps,
  );
  assert.equal(asAlice.outcome, "restored");
  assert.deepEqual(asAlice.reviewPayload, aliceReview);

  // Tampering Alice's viewer file with an unknown reviewId must NOT compose with any shared review.
  const aliceViewerPath = sessionCache.sessionViewerFile(ref1, "github.com", "U_alice", aliceDeps);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test boundary
  const parsed = JSON.parse(readFileSync(aliceViewerPath, "utf8")) as Record<string, unknown>;
  parsed.reviewId = "nonexistent-review-id";
  writeFileSync(aliceViewerPath, JSON.stringify(parsed));

  const unlinked = await sessionCache.loadSession(
    ref1,
    testLedger(emptyReviewState()),
    alice,
    aliceDeps,
  );
  assert.equal(unlinked.outcome, "restored");
  assert.equal(unlinked.reviewPayload, undefined);
});

/* -------------------------------------------------------------------- 2c */

const markLoginsOf = (gh: ReturnType<typeof fakeGitHub>): string[] =>
  gh
    .requests()
    .filter((r) => queryOf(r).includes("markFileAsViewed"))
    .map((r) => r.login ?? "");

const setupUnconfirmedServer = async (t: TestContext, prefix: string) => {
  const prevDebounce = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = "10";
  t.after(() => {
    if (prevDebounce === undefined) delete process.env.PURR_VIEWED_DEBOUNCE_MS;
    else process.env.PURR_VIEWED_DEBOUNCE_MS = prevDebounce;
  });
  const gh = fakeGitHub(t, {
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat", { confirmed: false })],
    }),
    fetchViewer: async (lease) => {
      const token = lease.authorize("https://api.github.com/user");
      if (token === "token_work") return { id: "U_work", login: "work" };
      return { id: "U_octocat", login: "octocat" };
    },
  });
  gh.respondAlways(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "a.ts", viewerViewedState: "UNVIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  gh.respondAlways(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { pullRequest: { id: "PR" } } } }),
  );
  const root = initRepo(t, prefix);
  const base = commitFile(root, "a.ts", "1\n", "base");
  const head = commitFile(root, "a.ts", "2\n", "head");
  const commits = [{ oid: head.oid, headline: "head" }];
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits,
    gh,
  });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  assert.equal(
    (
      await fetch(`${s.pr}/reviewed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "a.ts",
          commit: "head",
          reviewed: true,
          expectedHead: head.oid,
          mode: "shown",
        }),
      })
    ).status,
    200,
  );
  // Wait for deferred push to enter pending queue.
  for (let i = 0; i < 100; i++) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test boundary
    const st = (await (await fetch(`${s.pr}/sync-status`)).json()) as { pending: string[] };
    if (st.pending.length > 0) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(markLoginsOf(gh), [], "nothing pushed while unconfirmed");
  return { gh, s, head, commits };
};

void test("2c: replacing sole unconfirmed identity via POST /api/hosts/<host>/auth/token rebinds tab and reconciles owed Viewed marks", async (t) => {
  const { gh, s, head, commits } = await setupUnconfirmedServer(t, "vs-2c-token-");
  const baseUrl = new URL(s.pr).origin;

  // User clicks "Choose another" and signs in with a PAT via POST /api/hosts/<host>/auth/token.
  const signIn = await fetch(`${baseUrl}/api/hosts/github.com/auth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": gh.account.revision(),
    },
    body: JSON.stringify({ token: "token_work" }),
  });
  assert.equal(signIn.status, 200, await signIn.text());

  // Tab should now act as U_work (not stuck on unconfirmed U_octocat).
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test boundary
  const acting = (await (await fetch(`${s.pr}/acting`)).json()) as { identityKey: string };
  assert.equal(acting.identityKey, builtIdentityKey("github.com", "U_work"));
  assert.deepEqual(markLoginsOf(gh), [], "owed marks wait until refresh");

  // Refresh reconciles the owed Viewed mark as work!
  await s.refresh(head.oid, commits);
  for (let i = 0; i < 150 && markLoginsOf(gh).length === 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(markLoginsOf(gh), ["work"]);
});

void test("2c: switching a tab with live deferred pushes away from an unconfirmed identity via PUT .../acting owes Viewed sync to chosen identity", async (t) => {
  const prevDebounce = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = "10";
  t.after(() => {
    if (prevDebounce === undefined) delete process.env.PURR_VIEWED_DEBOUNCE_MS;
    else process.env.PURR_VIEWED_DEBOUNCE_MS = prevDebounce;
  });

  const { gh, pr, head } = await startWith(t, "vs-2c-tab-", {
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat", { confirmed: false }), ghIdentity(hubot.login)],
    }),
    others: [hubot],
  });
  gh.respondAlways(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "file.txt", viewerViewedState: "UNVIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  gh.respondAlways(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { pullRequest: { id: "PR" } } } }),
  );

  // Open on unconfirmed octocat and mark file viewed -> deferred push waiting.
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  assert.equal(
    (
      await fetch(`${pr}/reviewed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "file.txt",
          commit: "head",
          reviewed: true,
          expectedHead: head.oid,
          mode: "shown",
        }),
      })
    ).status,
    200,
  );
  for (let i = 0; i < 100; i++) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test boundary
    const st = (await (await fetch(`${pr}/sync-status`)).json()) as { pending: string[] };
    if (st.pending.length > 0) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(markLoginsOf(gh), []);

  // Switch this tab directly to hubot via PUT .../acting while octocat's deferred push is waiting.
  const switched = await fetch(`${pr}/acting`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ identityKey: builtIdentityKey("github.com", hubot.userId) }),
  });
  assert.equal(switched.status, 200, await switched.text());
  assert.deepEqual(markLoginsOf(gh), [], "nothing pushed before refresh");

  // Open + refresh as hubot -> reconciles the owed Viewed mark as hubot!
  answerBuildAs(gh, 1, head.oid, hubot.login);
  answerBuildAs(gh, 1, head.oid, hubot.login);
  assert.equal(
    (
      await fetch(`${pr}/session`, {
        headers: { "x-purr-identity": builtIdentityKey("github.com", hubot.userId) },
      })
    ).status,
    200,
  );
  const refreshed = await fetch(`${pr}/refresh`, {
    method: "POST",
    headers: { "x-purr-identity": builtIdentityKey("github.com", hubot.userId) },
  });
  assert.equal(refreshed.status, 200, await refreshed.text());
  for (let i = 0; i < 150 && markLoginsOf(gh).length === 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(markLoginsOf(gh), [hubot.login]);
});
