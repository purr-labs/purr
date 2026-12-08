// The outbox across identities (PR 4a, spec §8.3): entries are held only for identities that
// are not signed in. An entry owned by another signed-in identity shows as queued, naming its
// owner, and a replay posts it as that owner, building its context only because it has work.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { ConnectivityPayload, ReviewPayload } from "@purr/api-types";
import {
  addEntry,
  lastSyncResult,
  loadOutbox,
  replayAllOutboxes,
  resetReplayForTests,
  type OutboxEntryInput,
} from "../src/outbox.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import {
  asHubot,
  eventually,
  hubot,
  moveHubot,
  queryOf,
  startTwoIdentities,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { createInMemorySecretStore } from "./helpers/accountFakes.ts";

const octocatOwner = { host: "github.com", userId: "U_octocat", login: "octocat" };
const hubotOwner = { host: "github.com", userId: hubot.userId, login: hubot.login };
const ghostOwner = { host: "github.com", userId: "U_ghost", login: "ghost" };

const addCommentAnswer = JSON.stringify({
  data: { addComment: { commentEdge: { node: { id: "C" } } } },
});

const bodyOf = async <T>(response: Response): Promise<T> => {
  const text = await response.text();
  assert.ok(response.ok, `expected 2xx, got ${response.status}: ${text}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  return JSON.parse(text) as T;
};

const say = (body: string): OutboxEntryInput => ({ kind: "conversation", body });

/** Queues a conversation comment on PR `number` as `owner`, in github.com's outbox store. */
const queue = (owner: typeof hubotOwner, body: string, number = 1): void => {
  addEntry(
    "octo/smoke",
    number,
    `PR_smoke${number}`,
    say(body),
    owner,
    storageRoot("state", "github.com"),
  );
};

const outboxOf = (number = 1) =>
  loadOutbox("octo/smoke", number, storageRoot("state", "github.com"));

/** The logins every posted comment went out as, in order. */
const postsOf = (gh: FakeGitHub): (string | null)[] =>
  gh
    .requests()
    .filter((r) => queryOf(r).includes("addComment("))
    .map((r) => r.login);

/** GitHub goes away and comes back: the reconnect replays every outbox. */
const reconnect = (gh: FakeGitHub): void => {
  gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  gh.connectivity.reportGitHubSuccess();
};

/** The local (queued) comments of a review, as [body, ownerLogin]. */
const queuedOf = (review: ReviewPayload): [string, string | undefined][] =>
  review.conversation.filter((c) => c.local).map((c) => [c.body, c.ownerLogin]);

const reviewOf = async (pr: string): Promise<ReviewPayload> =>
  bodyOf<ReviewPayload>(await fetch(`${pr}/review`));

void test("an entry owned by another signed-in identity is not held and names its owner", async (t) => {
  const s = await startWith(t, "purr-outbox-signed-in-queued-", { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  queue(octocatOwner, "from octocat");
  queue(hubotOwner, "from hubot");

  const review = await reviewOf(s.pr);
  assert.deepEqual(review.heldOutbox, []);
  assert.deepEqual(queuedOf(review), [
    ["from octocat", undefined],
    ["from hubot", "hubot"],
  ]);
  // hubot's queued review comment names hubot and is not part of the tab's pending review:
  // it joins hubot's on replay.
  addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    {
      kind: "comment",
      comment: { path: "file.txt", subjectType: "FILE", body: "hubot's file note" },
    },
    hubotOwner,
    storageRoot("state", "github.com"),
  );
  const withThread = await reviewOf(s.pr);
  const comments = withThread.threads.flatMap((thread) => thread.comments).filter((c) => c.local);
  assert.deepEqual(
    comments.map((c) => [c.body, c.ownerLogin, c.pending]),
    [["hubot's file note", "hubot", false]],
  );

  // All three wait to sync, and showing them read no credential: hubot has no context.
  const connectivity = await bodyOf<ConnectivityPayload>(
    await fetch(`${new URL(s.pr).origin}/api/connectivity`),
  );
  assert.equal(connectivity.outboxCount, 3);
  assert.equal(s.identities.live().length, 1);
});

void test("an entry owned by an identity that is not signed in is held", async (t) => {
  const s = await startTwoIdentities(t, "purr-outbox-signed-in-held-");
  // hubot's token is refused: it is stored, but signed out.
  await moveHubot(s);
  queue(hubotOwner, "from hubot");
  queue(ghostOwner, "from ghost");

  const review = await reviewOf(s.pr1);
  assert.deepEqual(queuedOf(review), []);
  assert.deepEqual(
    review.heldOutbox?.map((group) => [group.owner?.login ?? null, group.count]),
    [
      ["hubot", 1],
      ["ghost", 1],
    ],
  );
  const connectivity = await bodyOf<ConnectivityPayload>(
    await fetch(`${new URL(s.pr1).origin}/api/connectivity`),
  );
  assert.equal(connectivity.outboxCount, 0);
});

void test("replay posts the entries of a signed-in identity with no open tab", async (t) => {
  const s = await startWith(t, "purr-outbox-signed-in-replay-", { others: [hubot] });
  s.gh.respondAlways("addComment(", addCommentAnswer);
  queue(hubotOwner, "from hubot");
  assert.equal(s.identities.live().length, 1);

  reconnect(s.gh);

  await eventually(() => outboxOf() === null, "hubot's entry sent");
  assert.deepEqual(postsOf(s.gh), [hubot.login]);
});

void test("no context is created for a signed-in identity with no entries", async (t) => {
  const s = await startWith(t, "purr-outbox-signed-in-no-work-", { others: [hubot] });
  s.gh.respondAlways("addComment(", addCommentAnswer);
  queue(octocatOwner, "from octocat");

  reconnect(s.gh);

  await eventually(() => outboxOf() === null, "octocat's entry sent");
  await s.gh.idle();
  assert.deepEqual(postsOf(s.gh), ["octocat"]);
  assert.equal(s.identities.live().length, 1, "no context was built for hubot");
});

void test("entries of an identity whose credential is dead become held after one replay", async (t) => {
  const s = await startWith(t, "purr-outbox-signed-in-dead-", { others: [hubot] });
  s.gh.respondAlways("addComment(", addCommentAnswer);
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  // gh no longer holds hubot's token; purr has not looked yet.
  s.gh.account.ghLogout(hubot.login);
  queue(hubotOwner, "from hubot");
  assert.deepEqual(queuedOf(await reviewOf(s.pr)), [["from hubot", "hubot"]]);

  reconnect(s.gh);

  await eventually(() => s.identities.live().length === 2, "the replay builds hubot's context");
  const hubotCtx = s.identities.live()[1];
  assert.ok(hubotCtx);
  await hubotCtx.account.ready;
  await s.gh.idle();
  const review = await reviewOf(s.pr);
  assert.deepEqual(queuedOf(review), []);
  assert.deepEqual(
    review.heldOutbox?.map((group) => [group.owner?.login ?? null, group.count]),
    [["hubot", 1]],
  );
  assert.deepEqual(postsOf(s.gh), []);
  assert.equal(outboxOf()?.entries.length, 1);
});

void test("a replay that owned nothing leaves lastSync alone", async (t) => {
  const store = tmpDir(t, "purr-outbox-last-sync-");
  t.after(resetReplayForTests);
  addEntry("octo/smoke", 1, "PR_smoke1", say("mine"), octocatOwner, store);
  addEntry("octo/smoke", 1, "PR_smoke1", say("ghost's"), ghostOwner, store);
  const deps = {
    addReviewComment: async () => {},
    addSingleComment: async () => {},
    replyToThread: async () => {},
    addConversationComment: async () => {},
  };
  const recorded: unknown[] = [];

  await replayAllOutboxes(deps, {
    stateDir: store,
    currentPrincipal: octocatOwner,
    onSyncResult: (result) => recorded.push(result),
  });
  const first = lastSyncResult();
  assert.equal(first?.synced, 1);
  assert.equal(recorded.length, 1);

  // hubot owns none of what is left (ghost's entry): its run reports nothing.
  await replayAllOutboxes(deps, {
    stateDir: store,
    currentPrincipal: hubotOwner,
    onSyncResult: (result) => recorded.push(result),
  });
  assert.equal(recorded.length, 1);
  assert.equal(lastSyncResult(), first);
});

void test("a removed identity's entries are posted after it signs back in", async (t) => {
  const s = await startWith(t, "purr-outbox-signed-in-removed-", { others: [hubot] });
  s.gh.respondAlways("addComment(", addCommentAnswer);
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  queue(hubotOwner, "from hubot");
  await s.gh.account.removeIdentity(hubot.userId);

  const review = await reviewOf(s.pr);
  assert.deepEqual(queuedOf(review), []);
  assert.deepEqual(
    review.heldOutbox?.map((group) => [group.owner?.login ?? null, group.count]),
    [["hubot", 1]],
  );
  // A reconnect posts nothing for it and builds no context. octocat's entry, queued after
  // it, is the witness: once it is sent, the replay has passed hubot's.
  queue(octocatOwner, "from octocat");
  reconnect(s.gh);
  await eventually(() => outboxOf()?.entries.length === 1, "octocat's entry sent");
  assert.deepEqual(postsOf(s.gh), [octocatOwner.login]);
  assert.equal(s.identities.live().length, 1);
  assert.equal(outboxOf()?.entries[0]?.owner?.userId, hubot.userId);

  // hubot signs back in: the next replay posts its entry as hubot.
  await s.gh.account.switchUser("token_hubot", { id: hubot.userId, login: hubot.login });
  await eventually(() => outboxOf() === null, "hubot's entry sent");
  assert.deepEqual(postsOf(s.gh), [octocatOwner.login, hubot.login]);
});

void test("one identity owning outbox entries replays through the default context", async (t) => {
  const s = await startWith(t, "purr-outbox-signed-in-one-", {});
  s.gh.respondAlways("addComment(", addCommentAnswer);
  queue(octocatOwner, "from octocat");

  reconnect(s.gh);

  await eventually(() => outboxOf() === null, "octocat's entry sent");
  assert.deepEqual(postsOf(s.gh), ["octocat"]);
  assert.equal(s.identities.live().length, 1);
});

void test("one identity booting offline keeps its entries held until it is verified, as today", async (t) => {
  // octocat is stored, but its token cannot be checked: the account stays unverified.
  const s = await startWith(t, "purr-outbox-signed-in-unverified-", {
    fingerprintKnown: false,
    fetchViewer: async () => {
      throw new Error("network down: dial tcp 140.82.121.4:443: i/o timeout");
    },
  });
  assert.equal(s.gh.account.state().kind, "unverified");
  assert.equal(s.gh.account.storedUserId(), "U_octocat");
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  queue(octocatOwner, "from octocat");

  const review = await reviewOf(s.pr);
  assert.deepEqual(queuedOf(review), []);
  assert.deepEqual(
    review.heldOutbox?.map((group) => [group.owner?.login ?? null, group.count]),
    [["octocat", 1]],
  );
  const connectivity = await bodyOf<ConnectivityPayload>(
    await fetch(`${new URL(s.pr).origin}/api/connectivity`),
  );
  assert.equal(connectivity.outboxCount, 0);
});

void test("a loading identity's entries stay queued until its account has loaded", async (t) => {
  // hubot's credential is in the keychain, whose read waits (a keychain prompt) until released.
  const secrets = createInMemorySecretStore();
  const s = await startWith(t, "purr-outbox-signed-in-loading-", {
    secrets,
    others: [{ ...hubot, source: "app" }],
  });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  const prompt = Promise.withResolvers<void>();
  const read = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    if (name === `github.com:${hubot.userId}`) await prompt.promise;
    return read(name);
  };
  t.after(() => prompt.resolve());
  queue(hubotOwner, "from hubot");

  // Something builds hubot's context (a tab binding to it); its load waits on the keychain.
  const hubotCtx = s.identities.contextFor(asHubot);
  assert.equal(hubotCtx.account.state().kind, "signed-out", "not loaded yet");
  const review = await reviewOf(s.pr);
  assert.deepEqual(review.heldOutbox, []);
  assert.deepEqual(queuedOf(review), [["from hubot", "hubot"]]);

  prompt.resolve();
  await hubotCtx.account.ready;
  assert.equal(hubotCtx.account.state().kind, "signed-in");
  assert.deepEqual(queuedOf(await reviewOf(s.pr)), [["from hubot", "hubot"]]);
});

void test("a stale signed-out context does not hold the entries of the user the default is signed in as", async (t) => {
  const s = await startTwoIdentities(t, "purr-outbox-signed-in-stale-pinned-");
  s.gh.respondAlways("addComment(", addCommentAnswer);
  // hubot's pinned context is signed out (its token refused) ...
  await moveHubot(s);
  assert.equal(s.hubotCtx.account.state().kind, "signed-out");
  // A held entry of hubot's is the witness of the sign-in's replay below.
  queue(hubotOwner, "before the sign-in");
  // ... and then the default signs in as hubot with a new token: the pinned one stays stale.
  await s.gh.account.switchUser("token_hubot_2", { id: hubot.userId, login: hubot.login });
  const state = s.gh.account.state();
  assert.equal(state.kind === "signed-in" ? state.principal.userId : null, hubot.userId);
  assert.ok(s.identities.live().includes(s.hubotCtx));
  assert.equal(s.hubotCtx.account.state().kind, "signed-out");

  assert.equal(s.identities.signedIn.has(hubotOwner), true);
  // The sign-in's replay has posted the witness, and GitHub is away: nothing posts the next
  // entry before it is counted.
  await eventually(() => outboxOf() === null, "the sign-in's replay sent the witness");
  assert.deepEqual(postsOf(s.gh), [hubot.login]);
  s.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  queue(hubotOwner, "from hubot");
  const connectivity = await bodyOf<ConnectivityPayload>(
    await fetch(`${new URL(s.pr1).origin}/api/connectivity`),
  );
  assert.equal(connectivity.outboxCount, 1, "hubot's entry waits to sync, not held");
});

/** A server whose state dir already holds `seed`'s outbox entries when it starts. */
const startSeeded = async (t: TestContext, seed: (store: string) => void) => {
  const root = initRepo(t, "purr-outbox-signed-in-startup-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const stateDirectory = join(tmpDir(t, "purr-outbox-signed-in-state-"), "state");
  seed(stateDirectory);
  const gh = fakeGitHub(t, { others: [hubot] });
  gh.respondAlways("addComment(", addCommentAnswer);
  await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    stateDirectory,
  });
  return { gh, stateDirectory };
};

void test("entries a signed-in identity left from a previous run are posted at startup", async (t) => {
  const { gh, stateDirectory } = await startSeeded(t, (store) => {
    addEntry("octo/smoke", 1, "PR_smoke1", say("from hubot"), hubotOwner, store);
  });

  await eventually(
    () => loadOutbox("octo/smoke", 1, stateDirectory) === null,
    "hubot's entry sent at startup",
  );
  assert.deepEqual(postsOf(gh), [hubot.login]);
});
