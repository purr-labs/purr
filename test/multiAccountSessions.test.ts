// Sessions bound to an identity (multi-account core, spec §5): a PR's session is
// built, restored and stamped as the identity it is bound to. Production binds
// every PR to "default"; these tests reach other bindings through the test hook.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type {
  CommitChecksPayload,
  DescriptionPayload,
  ReviewPayload,
  SyncStatusPayload,
} from "@purr/api-types";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { openEvents, waitForEvent } from "./helpers/sseClient.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { getOrCreateAppDispatch } from "../src/appDispatch.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import type { GitHub } from "../src/github.ts";
import type { CommitCheck } from "../src/providers/operations.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { identitiesOf, pollerOf, sessionIdentitiesOf, sessionsOf } from "../src/server.ts";
import { loadReviewPayload, sessionCacheFile, sessionViewerFile } from "../src/sessionCache.ts";
import type { PrRef } from "../src/sessions.ts";
import type { CarryOverLogEntry, Mark } from "../src/state.ts";
import { installGitBarrier } from "./helpers/gitBarrier.ts";
import { commitTree } from "./helpers/reviewScenario.ts";
import { boxJson, STACK_ONE_BEHIND, stackBox, stackPin } from "./helpers/mergeRouteFixture.ts";
import { createScopeResolver, resolverOf } from "../src/scopeResolver.ts";
import { answerReviews, pullRequest } from "./helpers/multiAccountServer.ts";
import { legacyKey } from "../src/providers/github/prKeys.ts";
import { located } from "./helpers/wireKeys.ts";
import { viewedTarget } from "./helpers/viewedTarget.ts";

const hubot = { login: "hubot", userId: "U_hubot" };

// oxlint-disable-next-line no-unnecessary-type-parameters, typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const jsonOf = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const queryOf = (request: FakeRecordedRequest): string => JSON.stringify(request.body ?? "");

/** The session build's PR read (not its status, reviews or commits pages). */
const isPrRead = (request: FakeRecordedRequest): boolean =>
  /query PurrPullRequest\(/.test(queryOf(request));

/** The poller's status read of the PR at `headOid`, with no checks of its own. */
const statusAnswer = (headOid: string): string =>
  rawPrResponse({
    id: "PR_smoke1",
    number: 1,
    headRefOid: headOid,
    updatedAt: "2026-09-01T00:09:00Z",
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

const start = async (t: TestContext, prefix: string, extra: { sessionCache?: boolean } = {}) => {
  const root = initRepo(t, prefix);
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const gh: FakeGitHub = fakeGitHub(t, { others: [hubot] });
  const started = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    // Each server its own session cache: the suite's shared one may hold another test's PR.
    ...(extra.sessionCache ? { cacheDirectory: join(tmpDir(t, `${prefix}cache-`), "cache") } : {}),
    ...extra,
  });
  answerReviews(gh);
  const hook = sessionIdentitiesOf(started.server);
  assert.ok(hook, "the server registers its session bindings");
  return { ...started, hook, head, root };
};

const viewerFile = (ref: PrRef, userId: string): string =>
  sessionViewerFile(ref, "github.com", userId);

/** Waits until `check` holds (a background write lands), or fails after ~3 s. */
const eventually = async (check: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
};

/** A client's dispatch, as the server built it (identity contexts' own, or the default's). */
const dispatchOf = (gh: FakeGitHub, github: GitHub) =>
  getOrCreateAppDispatch(github, gh.connectivity, { owns: () => true });

const viewerReviewsOf = (gh: FakeGitHub, github: GitHub) => dispatchOf(gh, github).viewerReviews;

void test("a session bound to the default identity sends every request as it", async (t) => {
  const { pr, gh, ref, hook } = await start(t, "purr-multi-default-");
  assert.equal(hook.identityOf(ref), undefined, "unbound until its first request");
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  assert.deepEqual(hook.identityOf(ref), { userId: "U_octocat" });
  assert.ok(gh.requests().some(isPrRead), "the session build read the PR");
  assert.deepEqual(gh.requestsAs(hubot.login), []);
  assert.deepEqual(
    gh.requests().filter((r) => r.login !== "octocat"),
    [],
    "every request went as octocat",
  );
});

void test("a session bound to a second identity is built as that identity", async (t) => {
  const { pr, gh, ref, hook } = await start(t, "purr-multi-bound-build-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.deepEqual(hook.identityOf(ref), { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  assert.deepEqual(gh.requestsAs("octocat"), []);
  assert.ok(gh.requestsAs(hubot.login).some(isPrRead), "the PR read went as hubot");
});

void test("a bound session's disk files are written for its identity, and another identity's viewer file survives a rebind", async (t) => {
  const { pr, ref, hook, head, refresh } = await start(t, "purr-multi-bound-disk-", {
    sessionCache: true,
  });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  assert.equal((await fetch(`${pr}/review`)).status, 200);
  const octocatFile = viewerFile(ref, "U_octocat");
  assert.ok(existsSync(octocatFile), "the default identity's viewer file is written");
  const octocatBytes = readFileSync(octocatFile);

  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  assert.equal((await fetch(`${pr}/review`)).status, 200);
  const hubotFile = viewerFile(ref, hubot.userId);
  await eventually(() => existsSync(hubotFile), "hubot's viewer file");
  assert.deepEqual(readFileSync(octocatFile), octocatBytes, "octocat's viewer file is untouched");

  // A refresh of the bound session clears only its identity's cached review.
  await refresh(head.oid, [{ oid: head.oid, headline: "head" }]);
  assert.deepEqual(readFileSync(octocatFile), octocatBytes, "octocat's viewer file is untouched");
});

void test("a bound session's build and review are saved for its identity while the default identity has moved", async (t) => {
  const { pr, gh, ref, hook } = await start(t, "purr-multi-bound-save-", { sessionCache: true });
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  assert.ok(existsSync(viewerFile(ref, hubot.userId)), "the build saved hubot's viewer file");
  assert.equal((await fetch(`${pr}/review`)).status, 200);
  assert.ok(
    loadReviewPayload(ref, { host: "github.com", userId: hubot.userId }),
    "the review read saved hubot's review",
  );
});

void test("a rebind restores the session from disk without a network rebuild", async (t) => {
  const { pr, gh, ref, hook } = await start(t, "purr-multi-bound-restore-", {
    sessionCache: true,
  });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  assert.equal((await fetch(`${pr}/review`)).status, 200);
  await gh.idle();

  await hook.rebind(ref, { userId: hubot.userId });
  const before = gh.requests().length;
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await gh.idle();
  const after = gh.requests().slice(before);
  assert.deepEqual(after.filter(isPrRead), [], "no PR read: the session came from disk");
  // The restored session has no viewer layer for hubot: its viewer refresh reads it as hubot.
  const viewerLayer = after.filter((r) => /\bviewer\s*\{|viewerViewedState/.test(queryOf(r)));
  assert.ok(viewerLayer.length > 0, "the viewer layer is read");
  assert.deepEqual(
    after.filter((r) => r.login !== hubot.login),
    [],
    "every request after the rebind went as hubot",
  );
});

/**
 * Starts a bound session's viewer refresh as hubot and holds its first read, moves only the
 * default generation, then asks again through `retrigger`: a refresh keyed on hubot's
 * generation is already in flight, so the retrigger joins it. Answers how many times hubot
 * read its last review.
 */
const viewerRefreshesAfterDefaultMoves = async (
  t: TestContext,
  prefix: string,
  retrigger: (s: Awaited<ReturnType<typeof start>>) => Promise<void>,
): Promise<number> => {
  const started = await start(t, prefix, { sessionCache: true });
  const { pr, gh, ref, hook } = started;
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  assert.equal((await fetch(`${pr}/review`)).status, 200);
  await gh.idle();

  // Restored without hubot's viewer layer: the open starts a viewer refresh as hubot.
  await hook.rebind(ref, { userId: hubot.userId });
  const gate = gh.respondWhenGated(
    "viewer{login}",
    JSON.stringify({ data: { viewer: { login: hubot.login }, repository: { pullRequest: null } } }),
    { as: hubot.login },
  );
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await gate.reached();
  const flightOf = () => sessionsOf(started.server)?.peekEntry(ref)?.viewerRefresh;
  const flight = flightOf();
  assert.ok(flight, "a viewer refresh as hubot is in flight");

  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  await retrigger(started);
  assert.equal(flightOf(), flight, "the retrigger joined the refresh in flight");
  gate.release();
  await gh.idle();
  return gh.requestsAs(hubot.login).filter((r) => queryOf(r).includes("viewer{login}")).length;
};

void test("a bound session's viewer refresh is deduplicated on its identity's generation", async (t) => {
  // An open (openTracked) asks again.
  const onOpen = await viewerRefreshesAfterDefaultMoves(t, "purr-multi-dedupe-open-", async (s) => {
    assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  });
  // The switch also stores bob, so the "you" set changed: the joined read (begun with the old
  // set) is followed by exactly one read with the new set, never one per retrigger.
  assert.equal(onOpen, 2, "the joined viewer refresh as hubot, then one with the new you set");

  // The poller's hot tick asks again.
  const onHotTick = await viewerRefreshesAfterDefaultMoves(
    t,
    "purr-multi-dedupe-hot-",
    async (s) => {
      s.answerOpen();
      await pollerOf(s.server)?.pollNow(s.ref);
    },
  );
  assert.equal(onHotTick, 2, "the joined viewer refresh as hubot, then one with the new you set");
});

void test("the disk session cache of a removed identity's binding is deleted", async (t) => {
  const { pr, gh, ref, hook, server } = await start(t, "purr-multi-removed-delete-", {
    sessionCache: true,
  });
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  const sharedFile = sessionCacheFile(ref, "github.com");
  assert.ok(existsSync(sharedFile), "the bound session was saved");
  await gh.account.removeIdentity(hubot.userId);
  sessionsOf(server)?.invalidate(ref);
  assert.equal(existsSync(sharedFile), false, "the shared file is deleted");
  assert.equal(existsSync(viewerFile(ref, hubot.userId)), false, "hubot's viewer file is deleted");
});

void test("a description adopted for a bound session is stamped against its identity's generation", async (t) => {
  const { pr, gh, ref, hook, server } = await start(t, "purr-multi-desc-stamp-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  const bound = identitiesOf(server)?.contextFor({ userId: hubot.userId });
  assert.ok(bound);
  /** Reads the description as `body` while `move` changes an account's generation. */
  const readWhile = async (body: string, move: () => Promise<void>): Promise<Response> => {
    const gate = gh.respondWhenGated(
      "PullRequestBody",
      JSON.stringify({ data: { node: { body } } }),
    );
    const read = fetch(`${pr}/review/description`);
    await gate.reached();
    await move();
    gate.release();
    return await read;
  };
  gh.respondWhen("PullRequestBody", JSON.stringify({ data: { node: { body: "first" } } }));
  const firstRes = await fetch(`${pr}/review/description`);
  assert.equal(firstRes.status, 200);
  const first = await jsonOf<DescriptionPayload>(firstRes);

  // The default identity moves while the description is read: the bound session adopts.
  const adoptedRes = await readWhile("second", async () => {
    const before = gh.account.generation();
    await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
    assert.ok(gh.account.generation() > before, "the default generation moved");
  });
  assert.equal(adoptedRes.status, 200);
  const adopted = await jsonOf<DescriptionPayload>(adoptedRes);
  assert.equal(adopted.body, "second");
  assert.ok(first.stamp && adopted.stamp, "both reads are stamped");
  assert.ok(adopted.stamp.revision > first.stamp.revision, "the stamp advanced");

  // The bound identity moves while the description is read: the adoption is refused.
  const refused = await readWhile("third", async () => {
    const before = bound.account.generation();
    const lease = await bound.account.lease();
    await bound.account.reportUnauthorized(lease, fingerprint("token_hubot"));
    assert.ok(bound.account.generation() > before, "hubot's generation moved");
  });
  assert.equal(refused.status, 409);
  assert.equal((await jsonOf<{ code?: string }>(refused)).code, "account-changed");
});

const CONVERSATION = "nodes{id databaseId body createdAt url viewerCanUpdate";

/** The PR conversation: one comment the reader may or may not edit. */
const conversationAnswer = (viewerCanUpdate: boolean): string =>
  pullRequest({
    comments: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: "IC_1",
          databaseId: 1,
          body: "hello",
          createdAt: "2026-09-01T00:00:00Z",
          url: "https://github.com/octo/smoke/pull/1#issuecomment-1",
          viewerCanUpdate,
          viewerCanDelete: false,
          author: { login: "author", __typename: "User", url: "https://github.com/author" },
          reactionGroups: [],
        },
      ],
    },
  });

void test("the review of a bound session is read and composed as its identity", async (t) => {
  const { pr, gh, ref, hook, server } = await start(t, "purr-multi-review-", {
    sessionCache: true,
  });
  gh.respondAlways(CONVERSATION, conversationAnswer(true), { as: hubot.login });
  gh.respondAlways(CONVERSATION, conversationAnswer(false), { as: "octocat" });
  await hook.rebind(ref, { userId: hubot.userId });
  const res = await fetch(`${pr}/review`);
  assert.equal(res.status, 200);
  const review = await jsonOf<ReviewPayload>(res);
  assert.equal(review.conversation[0]?.viewerCanUpdate, true, "composed from hubot's answer");
  await gh.idle();
  assert.deepEqual(
    gh.requests().filter((r) => r.login !== hubot.login),
    [],
    "only hubot's requests were made",
  );
  // The payload saved under hubot's principal is the one hubot read.
  const saved = loadReviewPayload(ref, { host: "github.com", userId: hubot.userId });
  assert.equal(saved?.conversation[0]?.viewerCanUpdate, true, "hubot's read is saved as hubot's");
  // Its viewer part is remembered in hubot's slice only.
  const bound = identitiesOf(server)?.contextFor({ userId: hubot.userId });
  assert.ok(bound);
  assert.ok(viewerReviewsOf(gh, bound.github).peek(legacyKey(ref)), "hubot's slice has it");
  assert.equal(
    viewerReviewsOf(gh, gh.github).peek(legacyKey(ref)),
    undefined,
    "the default's has not",
  );
});

void test("an offline review of a bound session is composed from its identity's caches", async (t) => {
  const { pr, gh, ref, hook, server } = await start(t, "purr-multi-offline-review-");
  gh.respondAlways(CONVERSATION, conversationAnswer(true), { as: hubot.login });
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/review`)).status, 200);
  await gh.idle();
  const entry = sessionsOf(server)?.peekEntry(ref);
  assert.ok(entry);
  // Nothing adopted in memory: the offline answer comes from the stored review.
  entry.reviewPayload = undefined;
  gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  const res = await fetch(`${pr}/review`);
  assert.equal(res.status, 200);
  const review = await jsonOf<ReviewPayload>(res);
  assert.equal(review.offline, true);
  assert.equal(review.conversation[0]?.viewerCanUpdate, true, "hubot's stored review");
});

/** A review thread whose one comment is still pending (a discarded review's lag). */
const pendingThreadAnswer = (commit: string): string =>
  pullRequest({
    reviewThreads: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: "T_1",
          isResolved: false,
          isOutdated: false,
          path: "file.txt",
          subjectType: "LINE",
          line: 2,
          startLine: null,
          originalLine: 2,
          originalStartLine: null,
          diffSide: "RIGHT",
          startDiffSide: null,
          viewerCanResolve: true,
          viewerCanUnresolve: false,
          comments: {
            nodes: [
              {
                id: "C_1",
                databaseId: 1,
                body: "draft",
                createdAt: "2026-09-01T00:00:00Z",
                url: "https://github.com/octo/smoke/pull/1#discussion_r1",
                state: "PENDING",
                viewerCanUpdate: true,
                viewerCanDelete: true,
                author: { login: hubot.login, __typename: "User", url: "https://github.com/hubot" },
                originalCommit: { oid: commit },
                commit: { oid: commit },
                diffHunk: "@@ -1 +1,2 @@",
                reactionGroups: [],
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      ],
    },
  });

void test("a discard on a bound session is recorded and reconciled in its identity's slice", async (t) => {
  const { pr, gh, ref, hook, server, head } = await start(t, "purr-multi-discard-");
  gh.respondAlways("reviewThreads(first:50", pendingThreadAnswer(head.oid));
  await hook.rebind(ref, { userId: hubot.userId });
  const read = await jsonOf<ReviewPayload>(await fetch(`${pr}/review`));
  assert.equal(read.threads.length, 1, "no discard yet: the pending comment shows");
  const entry = sessionsOf(server)?.peekEntry(ref);
  assert.ok(entry?.reviewPayload);
  const unreconciled = entry.reviewPayload;

  const discarded = await fetch(`${pr}/review`, {
    method: "DELETE",
    headers: { "X-Purr-Account": hubotRevision(server) },
  });
  assert.equal(discarded.status, 200, await discarded.clone().text());
  assert.deepEqual((await jsonOf<ReviewPayload>(discarded)).threads, [], "the re-read strips it");
  const bound = identitiesOf(server)?.contextFor({ userId: hubot.userId });
  assert.ok(bound);
  const key = "octo/smoke#1";
  assert.ok(dispatchOf(gh, bound.github).pendingDiscards.has(key), "recorded in hubot's slice");
  assert.equal(dispatchOf(gh, gh.github).pendingDiscards.has(key), false);

  // The cached answer is reconciled against the same slice.
  entry.reviewPayload = unreconciled;
  const cached = await jsonOf<ReviewPayload>(await fetch(`${pr}/review`));
  assert.deepEqual(cached.threads, [], "the cached read strips it too");
});

void test("a refresh of a bound session reads as its identity and reconciles its identity's Viewed flags", async (t) => {
  const { pr, gh, ref, hook, server, head, refresh } = await start(t, "purr-multi-refresh-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await gh.idle();
  const bound = identitiesOf(server)?.contextFor({ userId: hubot.userId });
  assert.ok(bound);
  const viewed = dispatchOf(gh, bound.github).viewedSync;
  // A push hubot dropped as stale: the next refresh owes hubot a Viewed reconcile.
  await viewed.queueViewedChanges(
    legacyKey(ref),
    viewedTarget("PR_smoke1"),
    [{ path: "file.txt", reviewed: true }],
    {
      admit: () => () => {},
      sessionHeadOid: "0".repeat(40),
      fetchHeadOid: () => Promise.resolve(head.oid),
      debounceMs: 0,
    },
  );
  assert.equal(viewed.syncStatus(legacyKey(ref)).staleSkipped, true);

  const before = gh.requests().length;
  await refresh(head.oid, [{ oid: head.oid, headline: "head" }]);
  await eventually(
    () => !viewed.syncStatus(legacyKey(ref)).staleSkipped,
    "hubot's Viewed reconcile",
  );
  await gh.idle();
  assert.deepEqual(
    gh
      .requests()
      .slice(before)
      .filter((r) => r.login !== hubot.login),
    [],
    "every request of the refresh went as hubot",
  );
});

void test("a bound session whose local copy is gone forgets its identity's viewer review", async (t) => {
  const { pr, gh, ref, hook, server, root } = await start(t, "purr-multi-gone-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/review`)).status, 200);
  const bound = identitiesOf(server)?.contextFor({ userId: hubot.userId });
  assert.ok(bound);
  assert.ok(viewerReviewsOf(gh, bound.github).peek(legacyKey(ref)));
  rmSync(root, { recursive: true, force: true });
  const res = await fetch(`${pr}/diff?path=file.txt`);
  assert.equal(res.status, 503);
  assert.equal(viewerReviewsOf(gh, bound.github).peek(legacyKey(ref)), undefined);
});

void test("a background review refresh of a bound session survives a default generation change", async (t) => {
  const { pr, gh, ref, hook, server } = await start(t, "purr-multi-bg-refresh-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/review`)).status, 200);
  await gh.idle();
  const entry = sessionsOf(server)?.peekEntry(ref);
  assert.ok(entry);
  const sse = await openEvents(new URL(pr).origin);
  t.after(() => sse.close());

  entry.reviewPayloadStale = true;
  const gate = gh.respondWhenGated(
    "reviews(states:[PENDING]",
    pullRequest({ reviews: { nodes: [] } }),
  );
  assert.equal((await fetch(`${pr}/review`)).status, 200);
  await gate.reached();
  const before = gh.account.generation();
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  assert.ok(gh.account.generation() > before, "the default generation moved");
  gate.release();

  const event = await waitForEvent(sse.events, "review-changed", 3_000);
  assert.deepEqual(event.data, {
    locator: located({ owner: "octo", repo: "smoke", number: 1 }).locator,
  });
  assert.equal(entry.reviewPayloadStale, false, "the refresh adopted");
  assert.equal(
    sse.events.some((e) => e.name === "status-changed"),
    false,
    "the event is the refresh's, not a poll's",
  );
});

void test("the description of a bound session is read as its identity", async (t) => {
  const { pr, gh, ref, hook } = await start(t, "purr-multi-desc-identity-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  gh.respondWhen("PullRequestBody", JSON.stringify({ data: { node: { body: "hubot's" } } }));
  const res = await fetch(`${pr}/review/description`);
  assert.equal(res.status, 200);
  assert.equal((await jsonOf<DescriptionPayload>(res)).body, "hubot's");
  assert.deepEqual(
    gh
      .requests()
      .filter((r) => queryOf(r).includes("PullRequestBody"))
      .map((r) => r.login),
    [hubot.login],
  );
});

void test("sync-status of a bound session reports its identity's Viewed queue", async (t) => {
  const { pr, gh, ref, hook, head } = await start(t, "purr-multi-sync-status-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  // Held if the push goes out before the status read: it stays pending either way.
  const gate = gh.respondWhenGated(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { clientMutationId: null } } }),
  );
  t.after(() => gate.release());
  const checked = await fetch(`${pr}/reviewed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: "file.txt",
      commit: "head",
      reviewed: true,
      expectedHead: head.oid,
      mode: "shown",
    }),
  });
  assert.equal(checked.status, 200, await checked.text());
  const status = await jsonOf<SyncStatusPayload>(await fetch(`${pr}/sync-status`));
  assert.deepEqual(status.pending, ["file.txt"], "hubot's push is pending");
  const defaultStatus = dispatchOf(gh, gh.github).viewedSync.syncStatus(legacyKey(ref));
  assert.deepEqual(defaultStatus.pending, [], "the default identity queued nothing");
});

/** The per-commit rollup read (not the PR read, which carries the head's rollup). */
const isRollupRead = (request: FakeRecordedRequest): boolean =>
  /commit\{\s*id\s*oid\s*statusCheckRollup/.test(queryOf(request).replaceAll("\\n", " "));

const checkRun = (status: string, conclusion?: string): CommitCheck => ({
  kind: "run",
  name: "ci",
  status,
  ...(conclusion === undefined ? {} : { conclusion }),
  detailsUrl: null,
  startedAt: null,
  completedAt: null,
});

void test("commit checks of a bound session are read as its identity", async (t) => {
  const { pr, gh, ref, hook, server, head } = await start(t, "purr-multi-commit-checks-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await gh.idle();
  const bound = identitiesOf(server)?.contextFor({ userId: hubot.userId });
  const session = sessionsOf(server)?.peek?.(ref);
  assert.ok(bound && session);
  // The default identity moves on and hubot stays: the two generations differ.
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  await gh.account.lease();
  assert.notEqual(gh.account.generation(), bound.account.generation());

  // A run still going on the head: the next poll re-reads the rollups.
  session.commitChecks = new Map([[head.oid, [checkRun("IN_PROGRESS")]]]);
  session.commitChecksGeneration = bound.account.generation();
  gh.respondAlways("PurrPullRequestStatus", statusAnswer(head.oid));
  gh.respondWhen(
    "contexts(first:100){",
    pullRequest({
      commits: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            commit: {
              id: "C_head",
              oid: head.oid,
              statusCheckRollup: {
                contexts: {
                  nodes: [checkRun("COMPLETED", "SUCCESS")],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        ],
      },
    }),
  );
  const before = gh.requests().length;
  await pollerOf(server)?.pollNow(ref);
  assert.deepEqual(
    gh
      .requests()
      .slice(before)
      .filter(isRollupRead)
      .map((r) => r.login),
    [hubot.login],
    "the rollups are read as hubot",
  );
  assert.equal(session.commitChecksGeneration, bound.account.generation());
  const payload = await jsonOf<CommitChecksPayload>(await fetch(`${pr}/commit-checks`));
  assert.equal(payload.checks[head.oid]?.overall, "success", "judged by hubot's generation");
});

const isAnnotationsRead = (request: FakeRecordedRequest): boolean =>
  queryOf(request).includes("checkSuites(first:20");

void test("annotations of a bound session are fetched as its identity and served from the shared cache", async (t) => {
  const { pr, gh, ref, hook, server, head } = await start(t, "purr-multi-annotations-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await gh.idle();
  const bound = identitiesOf(server)?.contextFor({ userId: hubot.userId });
  const session = sessionsOf(server)?.peek?.(ref);
  assert.ok(bound && session);
  // The default identity moves on and hubot stays: the two generations differ.
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  assert.notEqual(gh.account.generation(), bound.account.generation());
  // A completed run on the head, as hubot read it.
  session.commitChecks = new Map([[head.oid, [checkRun("COMPLETED", "FAILURE")]]]);
  session.commitChecksGeneration = bound.account.generation();
  const gate = gh.respondWhenGated(
    "checkSuites(first:20",
    JSON.stringify({
      data: {
        repository: {
          object: { checkSuites: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
        },
      },
    }),
  );
  const before = gh.requests().length;
  const first = fetch(`${pr}/annotations`);
  await gate.reached();
  // The default identity moves again while hubot fetches: hubot's answer is still stored.
  await gh.account.switchUser("token_carol", { id: "U_carol", login: "carol" });
  gate.release();
  assert.equal((await first).status, 200);
  assert.deepEqual(
    gh
      .requests()
      .slice(before)
      .filter(isAnnotationsRead)
      .map((r) => r.login),
    [hubot.login],
    "one request, as hubot",
  );

  const again = gh.requests().length;
  assert.equal((await fetch(`${pr}/annotations`)).status, 200);
  assert.deepEqual(gh.requests().slice(again).filter(isAnnotationsRead), [], "served from cache");
});

/** One page of the head's check suites; `endCursor` means another page follows. */
const suitesPage = (endCursor: string | null): string =>
  JSON.stringify({
    data: {
      repository: {
        object: {
          checkSuites: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes: [] },
        },
      },
    },
  });

void test("a bound session's annotation pages finish loading across a default generation change", async (t) => {
  const { pr, gh, ref, hook, server, head } = await start(t, "purr-multi-annotations-drain-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await gh.idle();
  const bound = identitiesOf(server)?.contextFor({ userId: hubot.userId });
  const session = sessionsOf(server)?.peek?.(ref);
  assert.ok(bound && session);
  session.commitChecks = new Map([[head.oid, [checkRun("COMPLETED", "FAILURE")]]]);
  session.commitChecksGeneration = bound.account.generation();
  const sse = await openEvents(new URL(pr).origin);
  t.after(() => sse.close());
  gh.respondWhen("checkSuites(first:20", suitesPage("cursor-1"));
  const lastPage = gh.respondWhenGated("checkSuites(first:20", suitesPage(null));
  const first = await jsonOf<{ loading: boolean }>(await fetch(`${pr}/annotations`));
  assert.equal(first.loading, true, "the first page is served while the rest loads");
  await lastPage.reached();
  // The default identity moves while hubot reads the rest.
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  lastPage.release();

  await waitForEvent(sse.events, "check-annotations-updated", 3_000);
  const again = gh.requests().length;
  const settled = await jsonOf<{ loading: boolean }>(await fetch(`${pr}/annotations`));
  assert.equal(settled.loading, false, "the rest is stored");
  assert.deepEqual(gh.requests().slice(again).filter(isAnnotationsRead), [], "served from cache");
});

const SIX = "1\n2\n3\n4\n5\n6\n";

/**
 * A PR whose one mark was made on a commit the clone no longer has, with a log entry for a
 * carry-over that could not fetch it: each new session at this head retries the fetch once
 * per account generation, and its carry-over writes one more log entry.
 */
const startStranded = async (t: TestContext, prefix: string) => {
  const root = initRepo(t, prefix);
  const baseOid = commitTree(root, { "a.ts": SIX }, "base");
  const headOid = commitTree(root, { "a.ts": `${SIX}7\n8\n` }, "head");
  const missingOid = "d".repeat(40);
  const legacyEntry: CarryOverLogEntry = {
    oldTips: [missingOid],
    head: headOid,
    mode: "content",
    reason: "fetch",
    matched: 0,
    unmatched: 1,
    keptLines: 0,
    lostLines: 0,
    at: "2026-09-28T00:00:00.000Z",
    revisions: [missingOid],
  };
  const mark: Mark = {
    id: "m_fetch",
    path: "a.ts",
    oldBlob: "0".repeat(40),
    newBlob: "1".repeat(40),
    oldRange: null,
    newRange: [7, 8],
    markedAt: missingOid,
  };
  const gh: FakeGitHub = fakeGitHub(t, { others: [hubot] });
  const started = await startPrServer(t, {
    repoDir: root,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head" }],
    gh,
    state: { marks: [mark], carryOvers: [legacyEntry] },
  });
  const hook = sessionIdentitiesOf(started.server);
  assert.ok(hook);
  const carryOvers = (): number => {
    const raw: unknown = JSON.parse(
      readFileSync(join(started.stateDirectory, "octo__smoke__1.json"), "utf8"),
    );
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the state file this test seeded
    return (raw as { carryOvers?: unknown[] }).carryOvers?.length ?? 0;
  };
  return { ...started, gh, hook, carryOvers };
};

/** Moves hubot's generation: its token is reported unauthorized. */
const moveHubot = async (server: Awaited<ReturnType<typeof start>>["server"]): Promise<void> => {
  const bound = identitiesOf(server)?.contextFor({ userId: hubot.userId });
  assert.ok(bound);
  const before = bound.account.generation();
  const lease = await bound.account.lease();
  await bound.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  assert.ok(bound.account.generation() > before, "hubot's generation moved");
};

const moveDefault = async (gh: FakeGitHub): Promise<void> => {
  const before = gh.account.generation();
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  assert.ok(gh.account.generation() > before, "the default generation moved");
};

void test("a carry-over of a bound session is abandoned when its identity's generation changes, not the default's", async (t) => {
  for (const [who, applies] of [
    ["default", true],
    ["hubot", false],
  ] as const) {
    const { pr, gh, ref, hook, server, carryOvers } = await startStranded(
      t,
      `purr-multi-carry-${who}-`,
    );
    await hook.rebind(ref, { userId: hubot.userId });
    assert.equal(carryOvers(), 1);
    // The carry-over's plan is held after it started (and took its generation).
    const held = installGitBarrier(t, '*"patch-id --stable"*');
    assert.equal((await fetch(`${pr}/session`)).status, 200);
    await held.captured();
    if (who === "default") await moveDefault(gh);
    else await moveHubot(server);
    held.release();
    if (applies) {
      await eventually(() => carryOvers() === 2, "the carry-over across a default change");
    } else {
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(carryOvers(), 1, "the carry-over was abandoned with hubot's generation");
    }
  }
});

void test("a default generation change does not scan a bound session's carry-over again", async (t) => {
  const { pr, gh, ref, hook, carryOvers } = await startStranded(t, "purr-multi-carry-rescan-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await eventually(() => carryOvers() === 2, "hubot's carry-over");
  await moveDefault(gh);
  // A scan with stranded marks asks whether the clone is shallow; that answer is held.
  const rescan = installGitBarrier(t, '*"rev-parse --is-shallow-repository"*');
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  const rescanned = await Promise.race([
    rescan.captured().then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500)),
  ]);
  rescan.release();
  assert.equal(rescanned, false, "the bound session was not scanned again");
});

void test("a bound session retries the fetch its own identity has not tried at this head", async (t) => {
  const { pr, ref, hook, carryOvers, answerOpen } = await startStranded(
    t,
    "purr-multi-carry-retry-",
  );
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await eventually(() => carryOvers() === 2, "the default identity's carry-over");
  // The same head, served as hubot: hubot never tried that fetch.
  await hook.rebind(ref, { userId: hubot.userId });
  answerOpen();
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await eventually(() => carryOvers() === 3, "hubot's carry-over");
});

void test("mentions for a bound session are read as its identity", async (t) => {
  const { pr, gh, ref, hook } = await start(t, "purr-multi-mentions-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  const res = await fetch(`${pr}/mentionable?q=a`);
  assert.equal(res.status, 200);
  assert.deepEqual(
    gh
      .requests()
      .filter((r) => queryOf(r).includes("mentionableUsers("))
      .map((r) => r.login),
    [hubot.login],
  );
});

const MENTIONABLE = JSON.stringify({
  data: {
    repository: {
      mentionableUsers: { nodes: [{ login: "alice", name: null, avatarUrl: "" }] },
    },
  },
});

void test("a bound session's mention lookup is kept across a default generation change", async (t) => {
  const { pr, gh, ref, hook } = await start(t, "purr-multi-mentions-cache-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  const gate = gh.respondWhenGated("mentionableUsers(", MENTIONABLE);
  const first = fetch(`${pr}/mentionable?q=al`);
  await gate.reached();
  // The default identity moves while hubot reads: hubot's answer is still kept.
  await moveDefault(gh);
  gate.release();
  const body = await jsonOf<{ users: { login: string }[] }>(await first);
  assert.ok(
    body.users.some((u) => u.login === "alice"),
    "hubot's answer is served",
  );
  const again = gh.requests().length;
  assert.equal((await fetch(`${pr}/mentionable?q=al`)).status, 200);
  assert.deepEqual(
    gh
      .requests()
      .slice(again)
      .filter((r) => queryOf(r).includes("mentionableUsers(")),
    [],
    "served from cache",
  );
});

void test("the merge box of a bound session is read as its identity", async (t) => {
  const { pr, gh, ref, hook, head } = await start(t, "purr-multi-merge-box-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  gh.respondAlways("viewerMergeHeadlineText", boxJson(head.oid));
  const res = await fetch(`${pr}/merge`);
  assert.equal(res.status, 200);
  assert.ok((await jsonOf<{ box: unknown }>(res)).box, "the box was read");
  assert.deepEqual(
    gh
      .requests()
      .filter((r) => queryOf(r).includes("viewerMergeHeadlineText"))
      .map((r) => r.login),
    [hubot.login],
  );
});

void test("a merge read whose PR is rebound mid-read is refused, not read as the new identity", async (t) => {
  const { pr, gh, ref, hook, head, server } = await start(t, "purr-multi-merge-rebound-");
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  gh.respondAlways("viewerMergeHeadlineText", boxJson(head.oid));
  // The read's first step (the PR's merge records) is held while the PR is rebound.
  const held = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const viewsFor = server.mergeOps.viewsFor.bind(server.mergeOps);
  server.mergeOps.viewsFor = async (key) => {
    reached.resolve();
    await held.promise;
    return viewsFor(key);
  };
  const before = gh.requests().length;
  const reading = fetch(`${pr}/merge`);
  await reached.promise;
  await hook.rebind(ref, { userId: hubot.userId });
  held.resolve();

  const res = await reading;
  assert.equal(res.status, 409);
  assert.equal((await jsonOf<{ code?: string }>(res)).code, "account-changed");
  assert.deepEqual(
    gh
      .requests()
      .slice(before)
      .filter((r) => queryOf(r).includes("viewerMergeHeadlineText"))
      .map((r) => r.login),
    [],
    "no box was read as hubot for octocat's request",
  );
});

const isStatusRead = (request: FakeRecordedRequest): boolean =>
  /query PurrPullRequestStatus\(/.test(queryOf(request));

/** POSTs a write to a PR route carrying `revision` (a write is admitted only as its bound identity). */
const postWithRevision = (revision: string, url: string, body: unknown): Promise<Response> =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Purr-Account": revision },
    body: JSON.stringify(body),
  });

/** Hubot's current revision, as a bound session's writes carry it. */
const hubotRevision = (server: Parameters<typeof identitiesOf>[0]): string => {
  const ctx = identitiesOf(server)?.contextFor({ userId: hubot.userId });
  assert.ok(ctx);
  return ctx.account.revision();
};

void test("the own-update acknowledgement of a bound session is read as its identity", async (t) => {
  const { pr, gh, ref, hook, head, server } = await start(t, "purr-multi-merge-ack-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await gh.idle();
  gh.respondAlways(
    "viewerMergeHeadlineText",
    boxJson(head.oid, {
      pr: { autoMergeRequest: { enabledAt: "x", mergeMethod: "SQUASH", enabledBy: null } },
    }),
  );
  gh.respondWhen(
    "disablePullRequestAutoMerge",
    JSON.stringify({ data: { disablePullRequestAutoMerge: {} } }),
  );
  gh.respondAlways("PurrPullRequestStatus", statusAnswer(head.oid));
  const before = gh.requests().length;
  const res = await postWithRevision(hubotRevision(server), `${pr}/merge/disable-auto`, {});
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(
    gh
      .requests()
      .slice(before)
      .filter(isStatusRead)
      .map((r) => r.login),
    [hubot.login],
    "the acknowledgement's status read went as hubot",
  );
});

void test("the head-move acknowledgement of a bound session is read as its identity", async (t) => {
  const { pr, gh, ref, hook, head, server } = await start(t, "purr-multi-merge-head-ack-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await gh.idle();
  gh.respondAlways(
    "viewerMergeHeadlineText",
    boxJson(head.oid, { pr: { viewerCanUpdateBranch: true } }),
  );
  gh.respondWhen(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: null } } }),
  );
  // The new head has landed: one status read ends the wait.
  gh.respondAlways("PurrPullRequestStatus", statusAnswer("2".repeat(40)));
  const before = gh.requests().length;
  const res = await postWithRevision(hubotRevision(server), `${pr}/merge/update-branch`, {
    expectedHeadOid: head.oid,
    method: "MERGE",
  });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await jsonOf(res), { landed: true });
  assert.deepEqual(
    gh
      .requests()
      .slice(before)
      .filter(isStatusRead)
      .map((r) => r.login),
    [hubot.login],
    "the head-move wait read as hubot",
  );
});

void test("a reviewer write on a bound session carrying another identity's revision is refused before it posts", async (t) => {
  const { pr, gh, ref, hook } = await start(t, "purr-multi-checks-stamp-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  gh.respondWhen("user(login:", JSON.stringify({ data: { user: { id: "U_alice" } } }));
  gh.respondWhen(
    "requestReviews",
    JSON.stringify({ data: { requestReviews: { pullRequest: { id: "PR_smoke1" } } } }),
  );
  const res = await postWithRevision(gh.account.revision(), `${pr}/review/reviewers`, {
    login: "alice",
  });
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal((await jsonOf<{ code?: string }>(res)).code, "account-changed");
  assert.deepEqual(
    gh.requests().filter((r) => queryOf(r).includes("requestReviews")),
    [],
    "nothing was posted",
  );
});

void test("scope preparation for a bound session runs as its identity", async (t) => {
  const { pr, gh, ref, hook, server } = await start(t, "purr-multi-scopes-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await gh.idle();
  const session = sessionsOf(server)?.peek?.(ref);
  assert.ok(session);
  // A since baseline no known review names: resolving it pages older reviews.
  session.reviewCommitsBefore = "cursor-1";
  gh.respondAlways(
    "reviews(last:100,before:$before",
    pullRequest({
      reviews: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
    }),
  );
  const before = gh.requests().length;
  await fetch(`${pr}/diff?path=file.txt&commit=since:${"e".repeat(40)}`);
  await gh.idle();
  const made = gh.requests().slice(before);
  assert.ok(
    made.some((r) => queryOf(r).includes("reviews(last:100,before:$before")),
    "the older reviews were paged",
  );
  assert.deepEqual(
    made.filter((r) => r.login !== hubot.login),
    [],
    "every request went as hubot, none as octocat",
  );
});

void test("the stack layers' head-move waits of a bound session are read as its identity", async (t) => {
  const { pr, gh, ref, hook, head, server } = await start(t, "purr-multi-merge-ref-move-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await gh.idle();
  gh.respondAlways("viewerMergeHeadlineText", stackBox(head.oid));
  gh.respondAlways("StackLinearity", STACK_ONE_BEHIND);
  gh.respondAlways(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: null } } }),
  );
  // Every layer's new head has landed: each wait ends at its first read.
  gh.respondAlways("PurrPullRequestStatus", statusAnswer("a".repeat(40)));
  gh.respondAlways(
    "query HeadRefOid",
    JSON.stringify({ data: { node: { target: { oid: "9".repeat(40) } } } }),
  );
  const res = await postWithRevision(hubotRevision(server), `${pr}/merge/rebase-stack`, {
    pin: stackPin(head.oid),
  });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await jsonOf(res), { rebased: [1, 2, 3] });
  assert.deepEqual(
    gh
      .requests()
      .filter((r) => queryOf(r).includes("query HeadRefOid"))
      .map((r) => r.login),
    [hubot.login, hubot.login],
    "layers 2 and 3 were watched as hubot",
  );
});

void test("a bound session's scopes resolve in its identity's resolver", async (t) => {
  const { pr, ref, hook, server, head } = await start(t, "purr-multi-scope-resolver-");
  await hook.rebind(ref, { userId: hubot.userId });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  const bound = identitiesOf(server)?.contextFor({ userId: hubot.userId });
  const session = sessionsOf(server)?.peek?.(ref);
  assert.ok(bound && session);
  const hubotResolver = createScopeResolver({ account: bound.account, scope: bound.scope });
  const defaults = identitiesOf(server)?.default;
  assert.ok(defaults);
  const defaultResolver = createScopeResolver({ account: defaults.account, scope: defaults.scope });
  for (const path of [
    `diff?path=file.txt&commit=${head.oid}`,
    `highlight?path=file.txt&rev=${head.oid}`,
  ]) {
    assert.equal((await fetch(`${pr}/${path}`)).status, 200, path);
    assert.equal(resolverOf(session), hubotResolver, `${path}: hubot's resolver`);
    assert.equal(defaultResolver.entries.get(session), undefined, `${path}: not the default's`);
  }
});
