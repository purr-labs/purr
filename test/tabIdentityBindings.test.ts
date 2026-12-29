// Every PR is bound to a concrete identity (PR 4a, spec §5, §8.1): the default binding is
// gone. With one identity every PR is served by the default context, exactly as before;
// with more, an active switch leaves each PR on its identity (Review Focus 1 and 2).

import { test } from "node:test";
import type { PrActingPayload } from "@purr/api-types";
import assert from "node:assert/strict";
import { fingerprint } from "../src/account/fingerprints.ts";
import { createInMemorySettingsStore, setActive } from "../src/account/settings.ts";
import { getOrCreateAppDispatch } from "../src/appDispatch.ts";
import {
  createSessionBindings,
  type IdentityContext,
  type SessionIdentity,
} from "../src/identityContexts.ts";
import { pollerOf } from "../src/server.ts";
import type { PrRef } from "../src/sessions.ts";
import { fakeGitHub, type FakeGitHub, type FakeGitHubOptions } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import {
  APP_TOKEN_TTL_MS,
  answerBuildAs,
  answerBuildReadsAs,
  asHubot,
  eventually,
  hooksOf,
  hubot,
  moveHubot,
  prReadAnswer,
  queryOf,
  readyPr2,
  ref2,
  startSingleIdentity,
  startTwoIdentities,
  startWith,
  statusAnswer,
  type SingleIdentity,
} from "./helpers/multiAccountServer.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { legacyKey } from "../src/providers/github/prKeys.ts";
import { siblingPrUrl } from "./helpers/prServer.ts";

/** `userId`'s identity key on github.com, spelled out as the wire names it. */
const keyOf = (userId: string): string => `github:github.com:${encodeURIComponent(userId)}`;

const asOctocat: SessionIdentity = { userId: "U_octocat" };
const carol = { login: "carol", userId: "U_carol" };

/** The session build's PR read (not its status, reviews or commits pages). */
const isPrRead = (request: FakeRecordedRequest): boolean =>
  /query PurrPullRequest\(/.test(queryOf(request));

const codeOf = async (response: Response): Promise<unknown> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const body = (await response.json()) as { code?: unknown };
  return body.code;
};

/** Seeds one of each per-PR controller key a test can set for `ref`. */
const seedKeys = (controllers: ReturnType<typeof hooksOf>["controllers"], ref: PrRef): void => {
  const key = legacyKey(ref);
  controllers.boundedAckTokens.set(key, "token");
  controllers.lastCompletedFingerprints.set(`${key}@abc`, "fingerprint");
  controllers.reviewRefreshFailing.add(key);
  controllers.rollupRefreshFailing.add(key);
};

/** The per-PR controller maps still holding a key of `ref`. */
const keysLeft = (controllers: ReturnType<typeof hooksOf>["controllers"], ref: PrRef): string[] => {
  const key = legacyKey(ref);
  const ofRef = (k: string): boolean => k === key || k.startsWith(`${key}@`);
  return [
    ...([...controllers.boundedAckTokens.keys()].some(ofRef) ? ["boundedAckTokens"] : []),
    ...([...controllers.lastCompletedFingerprints.keys()].some(ofRef)
      ? ["lastCompletedFingerprints"]
      : []),
    ...([...controllers.reviewRefreshFailing].some(ofRef) ? ["reviewRefreshFailing"] : []),
    ...([...controllers.rollupRefreshFailing].some(ofRef) ? ["rollupRefreshFailing"] : []),
    ...([...controllers.inFlightReviewRefreshes.keys()].some(ofRef)
      ? ["inFlightReviewRefreshes"]
      : []),
    ...([...controllers.pendingReviewWaiters.keys()].some(ofRef) ? ["pendingReviewWaiters"] : []),
  ];
};

/** The device flow, approved at once, signs `login` in with `token`. */
const signIn = async (s: SingleIdentity, token: string, login: string): Promise<void> => {
  s.nextSignIn(token, { id: `U_${login}`, login });
  const origin = new URL(s.pr).origin;
  const started = await fetch(`${origin}/api/hosts/github.com/auth/device`, {
    method: "POST",
    headers: { "x-purr-account": s.gh.account.revision() },
  });
  assert.equal(started.status, 200, await started.clone().text());
  await s.approveSignIn();
  await eventually(() => {
    const state = s.gh.account.state();
    return state.kind === "signed-in" && state.principal.login === login;
  }, `signed in as ${login}`);
};

const signOut = async (s: SingleIdentity): Promise<void> => {
  const res = await fetch(`${new URL(s.pr).origin}/api/hosts/github.com/auth/sign-out`, {
    method: "POST",
    headers: { "x-purr-account": s.gh.account.revision() },
  });
  assert.equal(res.status, 200, await res.clone().text());
};

const prRef = (number: number): PrRef => ({ owner: "octo", repo: "smoke", number });

const named = (userId: string): RequestInit => ({ headers: { "x-purr-identity": keyOf(userId) } });

const viewerReviewsOf = (gh: FakeGitHub, ctx: IdentityContext) =>
  getOrCreateAppDispatch(ctx.github, gh.connectivity, { owns: () => true }).viewerReviews;

// One identity -----------------------------------------------------------------------------

void test("an unbound PR binds to the host's default identity", async (t) => {
  const s = await startSingleIdentity(t, "purr-tab-bind-");
  const { hook } = hooksOf(s.server);
  assert.equal(hook.identityOf(s.ref), undefined, "no request has bound it yet");
  assert.equal(hook.servedBy(s.ref), null);
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  assert.deepEqual(hook.identityOf(s.ref), asOctocat);
  assert.equal(hook.servedBy(s.ref), s.identities.default);
});

void test("with one identity every PR is served by the default context", async (t) => {
  const s = await startWith(t, "purr-tab-one-ctx-", {});
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  readyPr2(s.root, s.head.oid);
  answerBuildAs(s.gh, 2, s.head.oid, "octocat");
  const opened = await fetch(`${s.pr2}/session`, named("U_octocat"));
  assert.equal(opened.status, 200, await opened.clone().text());
  await s.gh.idle();
  assert.equal(s.hook.servedBy(s.ref), s.identities.default);
  assert.equal(s.hook.servedBy(ref2), s.identities.default);
  assert.deepEqual(s.hook.identityOf(ref2), asOctocat);
  assert.equal(s.identities.live().length, 1, "no pinned context exists");
  assert.deepEqual(
    s.gh.requests().filter((r) => r.login !== "octocat"),
    [],
    "every request went as octocat",
  );
});

void test("one identity, token rejected: PR routes answer signed-out and no pinned context exists", async (t) => {
  const s = await startSingleIdentity(t, "purr-tab-rejected-");
  const { hook, controllers } = hooksOf(s.server);
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  seedKeys(controllers, s.ref);

  s.gh.rejectToken("token_octocat");
  s.refreshAnswers.push({ error: "bad_refresh_token" });
  // The first read meets the rejection (a known 500, recorded by the characterization).
  await fetch(`${s.pr}/review?refresh=1`);
  await eventually(() => s.gh.account.state().kind === "signed-out", "signed out");
  const reads = s.gh.account.secretReads();
  // The default's reset cleared PR 1's keys (its next opens seed fresh fingerprints).
  assert.equal(controllers.boundedAckTokens.has(legacyKey(s.ref)), false);
  assert.equal(controllers.lastCompletedFingerprints.has(`${legacyKey(s.ref)}@abc`), false);

  for (const init of [undefined, named("U_octocat")]) {
    const res = await fetch(`${s.pr}/review?refresh=1`, init);
    assert.equal(res.status, 401, await res.clone().text());
    assert.equal(await codeOf(res), "signed-out");
  }
  assert.deepEqual(s.gh.account.secretReads(), reads, "no second keychain read");
  assert.equal(s.identities.live().length, 1, "no pinned context exists");
  assert.equal(hook.servedBy(s.ref), s.identities.default);
});

void test("one identity, keychain refused: PR routes answer signed-out and no pinned context exists", async (t) => {
  const s = await startSingleIdentity(t, "purr-tab-keychain-");
  const { hook } = hooksOf(s.server);
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();

  s.gh.account.advance(APP_TOKEN_TTL_MS + 1);
  s.keychain.refusing = true;
  const first = await fetch(`${s.pr}/review?refresh=1`);
  assert.equal(first.status, 401, await first.clone().text());
  assert.equal(await codeOf(first), "signed-out");
  const reads = s.gh.account.secretReads();

  const named401 = await fetch(`${s.pr}/review?refresh=1`, named("U_octocat"));
  assert.equal(named401.status, 401, await named401.clone().text());
  assert.equal(await codeOf(named401), "signed-out");
  assert.deepEqual(s.gh.account.secretReads(), reads, "no second keychain read");
  assert.equal(s.identities.live().length, 1, "no pinned context exists");
  assert.equal(hook.servedBy(s.ref), s.identities.default);
});

void test("after signing back in the PR is served by the default context", async (t) => {
  const s = await startSingleIdentity(t, "purr-tab-signback-");
  const { hook } = hooksOf(s.server);
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  s.gh.rejectToken("token_octocat");
  s.refreshAnswers.push({ error: "bad_refresh_token" });
  await fetch(`${s.pr}/review?refresh=1`);
  await eventually(() => s.gh.account.state().kind === "signed-out", "signed out");

  await signIn(s, "token_octocat_2", "octocat");
  const res = await fetch(`${s.pr}/review`, named("U_octocat"));
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(hook.servedBy(s.ref), s.identities.default);
  assert.deepEqual(hook.identityOf(s.ref), asOctocat);
  assert.equal(s.identities.live().length, 1);
});

/** A legacy gh install (settings "auto") whose token GitHub could not check yet. */
const legacyUnknownUser = (): FakeGitHubOptions => ({
  legacyAuto: true,
  fingerprintKnown: false,
  fetchViewer: async () => {
    throw new Error("network down: dial tcp 140.82.121.4:443: i/o timeout");
  },
});

void test("a legacy gh install whose user is unknown serves PRs from the default context unbound", async (t) => {
  const s = await startWith(t, "purr-tab-legacy-", legacyUnknownUser());
  assert.equal(s.gh.account.state().kind, "unverified");
  assert.equal(s.gh.account.storedUserId(), null);
  const res = await fetch(`${s.pr}/session`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(s.hook.identityOf(s.ref), undefined, "left unbound");
  assert.equal(s.hook.servedBy(s.ref), s.identities.default);
  assert.equal(s.identities.live().length, 1);
});

void test("an unbound PR is recorded on the default context and its open is not refused by the fence", async (t) => {
  const s = await startWith(t, "purr-tab-unbound-fence-", legacyUnknownUser());
  const res = await fetch(`${s.pr}/review`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(s.hook.servedBy(s.ref), s.identities.default);
  assert.equal(s.sessions.peekEntry(s.ref)?.session.account, s.gh.account, "installed");
});

void test("one identity replaced by another: open tabs follow with no notice and no question", async (t) => {
  const s = await startSingleIdentity(t, "purr-tab-replaced-");
  const { hook, sessions } = hooksOf(s.server);
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  assert.equal((await fetch(`${s.pr}/review`)).status, 200);
  const entry = sessions.peekEntry(s.ref);
  assert.ok(entry);

  await signOut(s);
  await signIn(s, "token_hubot", "hubot");

  assert.equal(sessions.peekEntry(s.ref), entry, "the session stays");
  assert.equal(hook.servedBy(s.ref), s.identities.default, "the record stays");
  s.gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C1" } } } } }),
  );
  const res = await fetch(`${s.pr}/review/conversation`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
    body: JSON.stringify({ body: "Posted as hubot" }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(hook.identityOf(s.ref), { userId: "U_hubot" }, "rebound in place");
  assert.equal(hook.notice(s.ref), null, "no notice");
  assert.equal(hook.servedBy(s.ref), s.identities.default);
  assert.equal(s.identities.live().length, 1);
});

void test("a provisional binding is moved silently by the first request naming a usable identity", async (t) => {
  const s = await startWith(t, "purr-tab-provisional-", { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  readyPr2(s.root, s.head.oid);
  answerBuildAs(s.gh, 2, s.head.oid, "octocat");
  // A read naming no identity binds it provisionally.
  const read = await fetch(`${s.pr2}/session`);
  assert.equal(read.status, 200, await read.clone().text());
  assert.deepEqual(s.hook.identityOf(ref2), asOctocat);

  answerBuildAs(s.gh, 2, s.head.oid, hubot.login);
  const res = await fetch(`${s.pr2}/session`, named(hubot.userId));
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(s.hook.identityOf(ref2), asHubot);
  assert.equal(s.hook.notice(ref2), null, "no notice");
  assert.deepEqual(s.hook.servedBy(ref2)?.kind, { pinned: hubot.userId });
  assert.equal(s.sessions.peekEntry(ref2)?.session.account, s.hook.servedBy(ref2)?.account);
});

void test("a named identity binds an unbound PR, and a request naming none leaves it", async (t) => {
  const s = await startWith(t, "purr-tab-concrete-", { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`, named(hubot.userId))).status, 200);
  assert.deepEqual(s.hook.identityOf(s.ref), asHubot, "the named identity binds an unbound PR");
  answerBuildAs(s.gh, 1, s.head.oid, "octocat");
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  assert.deepEqual(s.hook.identityOf(s.ref), asHubot, "a request naming none keeps it");
});

/** After a sign-out with its entry kept, the next sign-in is hubot's: PR 1 follows in place. */
const followsHubotInPlace = async (s: SingleIdentity, signedOut: () => Promise<void>) => {
  const { hook, sessions } = hooksOf(s.server);
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  assert.equal((await fetch(`${s.pr}/review`)).status, 200);
  await s.gh.idle();
  const entry = sessions.peekEntry(s.ref);
  assert.ok(entry);
  await signedOut();
  assert.equal(s.gh.account.storedUserId(), "U_octocat", "octocat's entry is kept");

  await signIn(s, "token_hubot", "hubot");
  assert.ok(
    s.gh.account.identities().some((i) => i.userId === "U_octocat"),
    "octocat is still stored, signed out",
  );
  const reads = s.gh.account.secretReads()["github.com:U_octocat"] ?? 0;
  const res = await fetch(`${s.pr}/review`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(hook.identityOf(s.ref), { userId: "U_hubot" }, "followed in place");
  assert.equal(hook.servedBy(s.ref), s.identities.default);
  assert.equal(sessions.peekEntry(s.ref), entry, "its session stays");
  assert.equal(hook.notice(s.ref), null, "no notice, so no question");
  assert.equal(s.identities.live().length, 1, "no pinned context");
  assert.equal(
    s.gh.account.secretReads()["github.com:U_octocat"] ?? 0,
    reads,
    "octocat's credential is not read again",
  );
};

void test("one identity, token rejected, then signed in as hubot: PR 1 follows in place, no pinned context, no notice, no question", async (t) => {
  const s = await startSingleIdentity(t, "purr-tab-rejected-hubot-");
  await followsHubotInPlace(s, async () => {
    s.gh.rejectToken("token_octocat");
    s.refreshAnswers.push({ error: "bad_refresh_token" });
    await fetch(`${s.pr}/review?refresh=1`);
    await eventually(() => s.gh.account.state().kind === "signed-out", "signed out");
  });
});

void test("one identity, keychain refused, then signed in as hubot: PR 1 follows in place, no pinned context, no notice, no question", async (t) => {
  const s = await startSingleIdentity(t, "purr-tab-keychain-hubot-");
  await followsHubotInPlace(s, async () => {
    s.gh.account.advance(APP_TOKEN_TTL_MS + 1);
    s.keychain.refusing = true;
    const res = await fetch(`${s.pr}/review?refresh=1`);
    assert.equal(res.status, 401, await res.clone().text());
    s.keychain.refusing = false;
  });
});

// A restored tab names the identity it was last served as on its first acting read (Task 11).
// With one identity that is the default user: it must answer exactly as a header-less read.

const actingOf = async (res: Response): Promise<PrActingPayload> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  (await res.json()) as PrActingPayload;

void test("one identity signed out: a restored tab naming the default user answers as a header-less tab, with no extra keychain read", async (t) => {
  const s = await startSingleIdentity(t, "purr-tab-restored-signed-out-");
  const { hook } = hooksOf(s.server);
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  s.gh.rejectToken("token_octocat");
  s.refreshAnswers.push({ error: "bad_refresh_token" });
  await fetch(`${s.pr}/review?refresh=1`);
  await eventually(() => s.gh.account.state().kind === "signed-out", "signed out");
  const reads = s.gh.account.secretReads();

  // PRs 2 and 3 were never opened in this process: a restored tab's first request names
  // the default user (PR 2); one restored from an old file names none (PR 3, today).
  const pr2 = siblingPrUrl(s.pr, 2);
  const pr3 = siblingPrUrl(s.pr, 3);
  const acting = await fetch(`${pr2}/acting`, named("U_octocat"));
  const unnamed = await fetch(`${pr3}/acting`);
  assert.equal(acting.status, unnamed.status, await acting.clone().text());
  assert.deepEqual(await acting.json(), await unnamed.json(), "the same answer as today");
  assert.deepEqual(hook.identityOf(prRef(2)), asOctocat);
  const review = await fetch(`${pr2}/review`, named("U_octocat"));
  assert.equal(review.status, 401, await review.clone().text());
  assert.equal(await codeOf(review), "signed-out");
  assert.deepEqual(s.gh.account.secretReads(), reads, "no second keychain read");
  assert.equal(hook.notice(prRef(2)), null, "no notice");
  assert.equal(s.identities.live().length, 1, "no pinned context exists");
});

void test("one identity replaced by another: a restored tab naming the old user follows in place, with no notice", async (t) => {
  const s = await startSingleIdentity(t, "purr-tab-restored-replaced-");
  const { hook } = hooksOf(s.server);
  // Restored before the change: PR 1's first read names octocat, as remembered.
  const first = await fetch(`${s.pr}/acting`, named("U_octocat"));
  assert.equal(first.status, 200, await first.clone().text());
  assert.equal((await actingOf(first)).identityKey, keyOf("U_octocat"));
  assert.equal(hook.servedBy(s.ref), s.identities.default);

  s.knowToken("token_hubot", { id: "U_hubot", login: "hubot" });
  await s.gh.account.replaceUser("token_hubot", { id: "U_hubot", login: "hubot" });

  // The tab re-reads naming the identity it was served as.
  const reread = await fetch(`${s.pr}/acting`, named("U_octocat"));
  assert.equal(reread.status, 200, await reread.clone().text());
  const answer = await actingOf(reread);
  assert.equal(answer.identityKey, keyOf("U_hubot"), "followed in place");
  assert.equal(answer.notice, null, "no notice");
  assert.deepEqual(answer.choices, []);
  assert.equal(hook.servedBy(s.ref), s.identities.default);

  // Restored after the change: PR 2 remembers octocat, who is no longer stored.
  const pr2 = siblingPrUrl(s.pr, 2);
  const restored = await fetch(`${pr2}/acting`, named("U_octocat"));
  assert.equal(restored.status, 200, await restored.clone().text());
  const restoredAnswer = await actingOf(restored);
  assert.equal(restoredAnswer.identityKey, keyOf("U_hubot"));
  assert.equal(restoredAnswer.notice, null, "no notice");
  assert.equal(hook.notice(prRef(2)), null);
  assert.equal(s.identities.live().length, 1, "no pinned context exists");
});

// Two identities ---------------------------------------------------------------------------

void test("a removal that leaves one identity re-routes without a notice", async (t) => {
  const s = await startTwoIdentities(t, "purr-tab-removal-one-");
  await s.gh.account.removeIdentity(hubot.userId);
  answerBuildAs(s.gh, 2, s.head.oid, "octocat");
  // The tab still names hubot: re-routed, and told its identity changed.
  const res = await fetch(`${s.pr2}/review`, named(hubot.userId));
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "identity-changed");
  assert.deepEqual(s.hook.identityOf(ref2), asOctocat);
  assert.equal(s.hook.notice(ref2), null);
  assert.equal(s.hook.servedBy(ref2), s.identities.default);
  const reread = await fetch(`${s.pr2}/review`, named("U_octocat"));
  assert.equal(reread.status, 200, await reread.clone().text());
});

void test("switching the active identity leaves an open PR on its identity", async (t) => {
  const s = await startTwoIdentities(t, "purr-tab-switch-stays-");
  await s.gh.account.activateIdentity(hubot.userId);
  const before = s.gh.requests().length;
  answerBuildAs(s.gh, 1, s.head.oid, "octocat");
  const res = await fetch(`${s.pr1}/review`, named("U_octocat"));
  assert.equal(res.status, 200, await res.clone().text());
  await s.gh.idle();
  assert.deepEqual(s.hook.identityOf(s.ref1), asOctocat);
  const served = s.hook.servedBy(s.ref1);
  assert.deepEqual(served?.kind, { pinned: "U_octocat" });
  assert.equal(s.sessions.peekEntry(s.ref1)?.session.account, served?.account);
  const prReads = s.gh.requests().slice(before).filter(isPrRead);
  assert.ok(prReads.length > 0, "PR 1 was read again");
  assert.deepEqual(
    prReads.map((r) => r.login),
    prReads.map(() => "octocat"),
    "PR 1 is read as octocat, not as the active hubot",
  );
});

void test("a migrated PR keeps no state captured from the default account", async (t) => {
  const s = await startTwoIdentities(t, "purr-tab-migrated-state-");
  const entry1 = s.sessions.peekEntry(s.ref1);
  assert.ok(entry1);
  assert.ok(viewerReviewsOf(s.gh, s.identities.default).peek(legacyKey(s.ref1)));
  seedKeys(s.controllers, s.ref1);
  // Commit checks tagged with the default's generation, which a fresh pinned account repeats.
  const sentinel = "f".repeat(40);
  entry1.session.commitChecks = new Map([
    [sentinel, [{ kind: "run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);
  entry1.session.commitChecksGeneration = s.gh.account.generation();

  await s.gh.account.activateIdentity(hubot.userId);

  assert.deepEqual(keysLeft(s.controllers, s.ref1), [], "no per-PR key survives");
  assert.equal(s.sessions.peekEntry(s.ref1), undefined, "its session left memory");
  assert.equal(viewerReviewsOf(s.gh, s.identities.default).peek(legacyKey(s.ref1)), undefined);
  assert.equal(s.hook.servedBy(s.ref1), null);

  answerBuildAs(s.gh, 1, s.head.oid, "octocat");
  const res = await fetch(`${s.pr1}/commit-checks`);
  assert.equal(res.status, 200, await res.clone().text());
  const after = s.sessions.peekEntry(s.ref1);
  assert.ok(after && after !== entry1, "served by a new session");
  const served = s.hook.servedBy(s.ref1);
  assert.equal(after.session.account, served?.account);
  assert.equal(served?.account.generation(), entry1.session.commitChecksGeneration);
  assert.equal(after.session.commitChecks?.get(sentinel), undefined, "nothing from the default");
});

const FILE_COMMENT = { subjectType: "FILE", path: "file.txt", body: "draft", mode: "review" };

const postComment = (pr: string, revision: string): Promise<Response> =>
  fetch(`${pr}/review/comments`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": revision },
    body: JSON.stringify(FILE_COMMENT),
  });

/** Two comments on PR 1: the first holds its pending-review lock, the second is parked. */
const parkWriterOnPr1 = async (s: Awaited<ReturnType<typeof startTwoIdentities>>) => {
  const gate = s.gh.respondWhenGated(
    "reviews(states:[PENDING]",
    JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
    { as: "octocat" },
  );
  const revision = s.gh.account.revision();
  const holder = postComment(s.pr1, revision);
  await gate.reached();
  const parked = postComment(s.pr1, revision);
  await eventually(
    () => (s.controllers.pendingReviewWaiters.get("octo/smoke#1")?.size ?? 0) > 0,
    "a parked writer",
  );
  return { gate, holder, parked };
};

void test("a parked pending-review waiter of a migrated PR is rejected", async (t) => {
  const s = await startTwoIdentities(t, "purr-tab-migrated-waiter-");
  const { gate, holder, parked } = await parkWriterOnPr1(s);

  await s.gh.account.activateIdentity(hubot.userId);

  const res = await parked;
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "account-changed");
  assert.deepEqual(keysLeft(s.controllers, s.ref1), []);
  gate.release();
  await holder;
});

void test("a PR reached before the default's reset migrates on its first request, rejecting its parked waiter", async (t) => {
  const s = await startTwoIdentities(t, "purr-tab-lazy-migration-");
  const { gate, holder, parked } = await parkWriterOnPr1(s);
  // Another process activated hubot; this process read the settings before its account
  // followed, so no reset has run: the default is still signed in as octocat.
  s.gh.account.settings.set(setActive(s.gh.account.settings.get(), hubot.userId));
  s.gh.account.identities();
  assert.equal(s.gh.account.storedUserId(), hubot.userId);
  assert.equal(s.gh.account.state().kind, "signed-in");

  answerBuildAs(s.gh, 1, s.head.oid, "octocat");
  const res = await fetch(`${s.pr1}/session`, named("U_octocat"));
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(s.hook.servedBy(s.ref1)?.kind, { pinned: "U_octocat" });
  const refused = await parked;
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.equal(await codeOf(refused), "account-changed");
  gate.release();
  await holder;
});

void test("a migrated PR that is not open keeps no controller keys", async (t) => {
  const s = await startTwoIdentities(t, "purr-tab-migrated-closed-");
  s.sessions.drop(s.ref1);
  seedKeys(s.controllers, s.ref1);
  await s.gh.account.activateIdentity(hubot.userId);
  assert.deepEqual(keysLeft(s.controllers, s.ref1), []);
  assert.equal(s.hook.servedBy(s.ref1), null);
  assert.deepEqual(s.hook.identityOf(s.ref1), asOctocat, "its binding stays");
});

void test("an activation that passes through unverified migrates before the first request", async (t) => {
  let offline = false;
  // oxlint-disable-next-line purr/no-adhoc-state -- test fake: who each token belongs to
  const viewers = new Map([
    ["token_octocat", { id: "U_octocat", login: "octocat" }],
    ["token_hubot", { id: hubot.userId, login: hubot.login }],
    ["token_hubot_2", { id: hubot.userId, login: hubot.login }],
  ]);
  const s = await startWith(t, "purr-tab-unverified-", {
    others: [hubot],
    fetchViewer: async (lease) => {
      if (offline) throw new Error("network down: dial tcp 140.82.121.4:443: i/o timeout");
      const rest = lease.profile.rest;
      const token = rest === null ? null : lease.authorize(rest);
      const viewer = token === null ? undefined : viewers.get(token);
      if (!viewer) throw Object.assign(new Error("Bad credentials"), { status: 401 });
      return viewer;
    },
  });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  assert.equal((await fetch(`${s.pr}/review`)).status, 200);
  await s.gh.idle();
  seedKeys(s.controllers, s.ref);

  // Another process activates hubot, whose gh token this process has not seen; offline, the
  // default follows it unverified.
  offline = true;
  s.gh.account.settings.set(setActive(s.gh.account.settings.get(), hubot.userId));
  s.gh.account.switchTo("token_hubot_2", { id: hubot.userId, login: hubot.login });
  s.gh.account.switchTo("token_octocat", { id: "U_octocat", login: "octocat" });
  s.gh.account.advance(60_001);
  await s.gh.account.lease().catch(() => undefined);
  await eventually(() => s.gh.account.state().kind === "unverified", "the default unverified");
  assert.equal(s.gh.account.storedUserId(), hubot.userId);

  assert.deepEqual(keysLeft(s.controllers, s.ref), [], "none of the default's keys survive");
  assert.equal(s.sessions.peekEntry(s.ref), undefined);
  answerBuildAs(s.gh, 1, s.head.oid, "octocat");
  const res = await fetch(`${s.pr}/session`, named("U_octocat"));
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(s.gh.account.state().kind, "unverified", "still during the hop");
  assert.deepEqual(s.hook.servedBy(s.ref)?.kind, { pinned: "U_octocat" });
});

void test("an open racing the active switch is not installed on the switched account", async (t) => {
  const s = await startWith(t, "purr-tab-open-race-", { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  readyPr2(s.root, s.head.oid);
  answerBuildReadsAs(s.gh, 2, s.head.oid, "octocat");
  const gate = s.gh.respondWhenGated("query PurrPullRequest(", prReadAnswer(2, s.head.oid), {
    as: "octocat",
  });
  const opening = fetch(`${s.pr2}/session`, named("U_octocat"));
  await gate.reached();
  assert.equal(s.hook.servedBy(ref2), s.identities.default);

  await s.gh.account.activateIdentity(hubot.userId);
  gate.release();
  const res = await opening;
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "account-changed");
  assert.notEqual(
    s.sessions.peekEntry(ref2)?.session.account,
    s.gh.account,
    "nothing installed on the default, which now serves hubot",
  );

  answerBuildAs(s.gh, 2, s.head.oid, "octocat");
  const again = await fetch(`${s.pr2}/session`, named("U_octocat"));
  assert.equal(again.status, 200, await again.clone().text());
  assert.deepEqual(s.hook.servedBy(ref2)?.kind, { pinned: "U_octocat" });
});

void test("a pinned context keeps serving after the default serves its user again", async (t) => {
  const s = await startTwoIdentities(t, "purr-tab-pinned-keeps-");
  await s.gh.account.activateIdentity(hubot.userId);
  answerBuildAs(s.gh, 1, s.head.oid, "octocat");
  assert.equal((await fetch(`${s.pr1}/review`)).status, 200);
  const pinnedOctocat = s.hook.servedBy(s.ref1);
  assert.deepEqual(pinnedOctocat?.kind, { pinned: "U_octocat" });
  const entry = s.sessions.peekEntry(s.ref1);
  assert.ok(entry);

  await s.gh.account.activateIdentity("U_octocat");
  const res = await fetch(`${s.pr1}/review`, named("U_octocat"));
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(s.hook.servedBy(s.ref1), pinnedOctocat);
  assert.equal(s.sessions.peekEntry(s.ref1), entry, "its session stays");
});

void test("a PR bound to a removed identity is routed among the others, here to the default", async (t) => {
  const s = await startWith(t, "purr-tab-reroute-notice-", { others: [hubot, carol] });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  readyPr2(s.root, s.head.oid);
  await s.hook.rebind(ref2, asHubot);
  answerBuildAs(s.gh, 2, s.head.oid, hubot.login);
  assert.equal((await fetch(`${s.pr2}/session`, named(hubot.userId))).status, 200);

  await s.gh.account.removeIdentity(hubot.userId);
  answerBuildAs(s.gh, 2, s.head.oid, "octocat");
  const res = await fetch(`${s.pr2}/review`, named(hubot.userId));
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "identity-changed");
  assert.deepEqual(s.hook.identityOf(ref2), asOctocat);
  // Routed among octocat and carol (4b): octocat is the requested reviewer.
  assert.deepEqual(s.hook.notice(ref2), {
    reason: "involved",
    from: { userId: hubot.userId, login: hubot.login },
  });
  assert.equal(s.hook.servedBy(ref2), s.identities.default);
  const reread = await fetch(`${s.pr2}/review`, named("U_octocat"));
  assert.equal(reread.status, 200, await reread.clone().text());
  assert.equal(s.sessions.peekEntry(ref2)?.session.account, s.gh.account);
});

void test("a PR served by a pinned context for the active user answers signed-out, not identity-signed-out", async (t) => {
  const s = await startTwoIdentities(t, "purr-tab-same-user-signed-out-");
  await s.gh.account.activateIdentity(hubot.userId);
  answerBuildAs(s.gh, 1, s.head.oid, "octocat");
  assert.equal((await fetch(`${s.pr1}/review`)).status, 200);
  const pinnedOctocat = s.hook.servedBy(s.ref1);
  assert.deepEqual(pinnedOctocat?.kind, { pinned: "U_octocat" });
  await s.gh.account.activateIdentity("U_octocat");
  assert.ok(pinnedOctocat);
  const lease = await pinnedOctocat.account.lease();
  await pinnedOctocat.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  assert.equal(pinnedOctocat.account.state().kind, "signed-out");

  const res = await fetch(`${s.pr1}/review?refresh=1`);
  assert.equal(res.status, 401, await res.clone().text());
  assert.equal(await codeOf(res), "signed-out", "octocat is the active identity");
});

void test("a key made while a PR is bound but unrecorded is reset by the context its binding resolves to", async (t) => {
  const s = await startTwoIdentities(t, "purr-tab-unrecorded-key-");
  await s.gh.account.activateIdentity(hubot.userId);
  assert.equal(s.hook.servedBy(s.ref1), null, "PR 1 migrated, not requested since");
  // A background acknowledgement builds octocat's context and takes a token for PR 1.
  const pinnedOctocat = s.identities.contextFor(asOctocat);
  await pinnedOctocat.account.ready;
  s.controllers.boundedAckTokens.set(legacyKey(s.ref1), "token");

  const lease = await pinnedOctocat.account.lease();
  await pinnedOctocat.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  assert.equal(s.controllers.boundedAckTokens.has(legacyKey(s.ref1)), false);
});

void test("a re-route with no other usable identity sets no notice", async (t) => {
  const s = await startWith(t, "purr-tab-reroute-no-usable-", { others: [hubot, carol] });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  readyPr2(s.root, s.head.oid);
  await s.hook.rebind(ref2, asHubot);
  answerBuildAs(s.gh, 2, s.head.oid, hubot.login);
  assert.equal((await fetch(`${s.pr2}/session`, named(hubot.userId))).status, 200);
  // Carol is stored, but her context is signed out.
  const carolCtx = s.identities.contextFor({ userId: carol.userId });
  const lease = await carolCtx.account.lease();
  await carolCtx.account.reportUnauthorized(lease, fingerprint("token_carol"));
  assert.equal(carolCtx.account.state().kind, "signed-out");

  await s.gh.account.removeIdentity(hubot.userId);
  answerBuildAs(s.gh, 2, s.head.oid, "octocat");
  const res = await fetch(`${s.pr2}/review`, named(hubot.userId));
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "identity-changed");
  assert.deepEqual(s.hook.identityOf(ref2), asOctocat);
  assert.equal(s.hook.notice(ref2), null, "no usable identity to choose instead");
});

void test("a PR the default's change moves off it loses what the default held for it", async (t) => {
  const s = await startTwoIdentities(t, "purr-tab-owned-once-");
  const key = legacyKey(s.ref1);
  s.server.mergesInFlight.set(key, { writer: s.gh.account });
  s.controllers.boundedAckTokens.set(key, "token");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  s.gh.respondAlways("PurrPullRequestStatus", statusAnswer(1, s.head.oid));
  await poller.pollNow(s.ref1);
  assert.notEqual(poller.status(s.ref1).updatedAt, "", "the default polled PR 1");
  await s.gh.account.activateIdentity(hubot.userId);
  assert.equal(s.server.mergesInFlight.has(key), false, "the merge reset saw it as the default's");
  assert.equal(s.controllers.boundedAckTokens.has(key), false, "and so did the controllers'");
  assert.equal(poller.status(s.ref1).updatedAt, "", "and the poller's");
});

void test("a switch drops what the poller held for the PR as its old identity, a read in flight included", async (t) => {
  const s = await startTwoIdentities(t, "purr-tab-switch-poller-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  s.gh.respondAlways("PurrPullRequestStatus", statusAnswer(1, s.head.oid));
  await poller.pollNow(s.ref1);
  assert.notEqual(poller.status(s.ref1).updatedAt, "", "octocat polled PR 1");
  // A status read as octocat is in flight when the tab switches to hubot.
  const gate = s.gh.respondWhenGated(
    "PurrPullRequestStatus",
    statusAnswer(1, s.head.oid, "2026-09-01T00:10:00Z"),
    { as: "octocat" },
  );
  const inFlight = poller.pollNow(s.ref1).catch(() => {});
  await gate.reached();
  await s.hook.rebind(s.ref1, asHubot);
  gate.release();
  await inFlight;
  // Nothing of octocat's is left for hubot's next poll to diff against.
  assert.equal(poller.status(s.ref1).updatedAt, "", "the poller's records went with octocat");
});

void test("no identity stored: a PR route answers signed-out", async (t) => {
  const s = await startSingleIdentity(t, "purr-tab-none-stored-");
  const { hook } = hooksOf(s.server);
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await signOut(s);
  assert.equal(s.gh.account.storedUserId(), null);
  const res = await fetch(`${s.pr}/review`, named("U_octocat"));
  assert.equal(res.status, 401, await res.clone().text());
  assert.equal(await codeOf(res), "signed-out");
  assert.equal(hook.identityOf(s.ref), undefined, "left unbound");
  assert.equal(hook.servedBy(s.ref), s.identities.default);
  assert.equal(s.identities.live().length, 1);
});

void test("a PR bound to a signed-out non-active identity answers identity-signed-out", async (t) => {
  const s = await startTwoIdentities(t, "purr-tab-identity-signed-out-");
  await moveHubot(s);
  assert.equal(s.hubotCtx.account.state().kind, "signed-out");
  const res = await fetch(`${s.pr2}/review?refresh=1`, named(hubot.userId));
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "identity-signed-out");
  assert.equal(res.headers.get("x-purr-account"), s.hubotCtx.account.revision());
  const pr1 = await fetch(`${s.pr1}/review?refresh=1`);
  assert.equal(pr1.status, 200, "the active identity still serves its PRs");
});

void test("a stale session dropped by a current open leaves the old identity no viewer slice or per-PR keys", async (t) => {
  const s = await startTwoIdentities(t, "purr-tab-stale-drop-");
  assert.ok(viewerReviewsOf(s.gh, s.hubotCtx).peek(legacyKey(ref2)), "hubot holds PR 2's slice");
  seedKeys(s.controllers, ref2);
  // A resolution that raced this test moved PR 2 to octocat; hubot's session is still open.
  s.hook.bind(ref2, asOctocat);
  answerBuildAs(s.gh, 2, s.head.oid, "octocat");
  const res = await fetch(`${s.pr2}/review`, named("U_octocat"));
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(s.sessions.peekEntry(ref2)?.session.account, s.gh.account);
  assert.equal(viewerReviewsOf(s.gh, s.hubotCtx).peek(legacyKey(ref2)), undefined);
  assert.equal(s.controllers.boundedAckTokens.has(legacyKey(ref2)), false);
  assert.equal(s.controllers.reviewRefreshFailing.has(legacyKey(ref2)), false);
  assert.equal(s.controllers.rollupRefreshFailing.has(legacyKey(ref2)), false);
});

// The resolution rule and bindings, without a server ----------------------------------------

void test("liveFor builds nothing: a live pinned context first, the default for its stored user, else null", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const created: IdentityContext[] = [];
  gh.identities.onCreated((ctx) => created.push(ctx));
  assert.equal(gh.identities.liveFor({ userId: "U_octocat" }), gh.identities.default);
  assert.equal(gh.identities.liveFor(asHubot), null, "hubot has no context yet");
  assert.deepEqual(created, []);
  const hubotCtx = gh.identities.contextFor(asHubot);
  assert.equal(gh.identities.liveFor(asHubot), hubotCtx);
  await gh.account.removeIdentity(hubot.userId);
  assert.equal(gh.identities.liveFor(asHubot), null, "a removed user's context is not live");
});

void test("contextFor never builds a pinned context for the default's stored user, even when its snapshot lags", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const created: IdentityContext[] = [];
  gh.identities.onCreated((ctx) => created.push(ctx));
  // Another process made hubot active; the default account has not read the settings since.
  gh.account.settings.set(setActive(gh.account.settings.get(), hubot.userId));
  assert.equal(gh.account.storedUserId(), "U_octocat", "the snapshot lags");

  assert.equal(gh.identities.contextFor(asHubot), gh.identities.default);
  assert.deepEqual(created, []);
});

void test("the default's stored user resolves to the default context without a settings read", async (t) => {
  const inner = createInMemorySettingsStore({
    mode: { source: "gh" },
    activeUserId: "U_octocat",
    identities: [ghIdentity("octocat"), ghIdentity("hubot")],
  });
  let reads = 0;
  const settings = {
    get: () => {
      reads += 1;
      return inner.get();
    },
    read: () => {
      reads += 1;
      return inner.read();
    },
    set: (data: Parameters<typeof inner.set>[0]) => inner.set(data),
  };
  const gh = fakeGitHub(t, { settings });
  await gh.account.ready;
  const before = reads;
  assert.equal(gh.identities.contextFor(asOctocat), gh.identities.default);
  assert.equal(reads, before, "no settings read on the one-identity path");
});

void test("migrateDefault has a signed-out default's PRs follow its new user in place", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const left: string[] = [];
  const bindings = createSessionBindings(gh.identities, {
    leave: (ref) => left.push(legacyKey(ref)),
  });
  await bindings.resolve(prRef(1));
  await gh.account.activateIdentity(hubot.userId);
  assert.deepEqual(bindings.migrateDefault(null), [], "the default served no one");
  assert.deepEqual(left, []);
  assert.deepEqual(bindings.identityOf(prRef(1)), asHubot);
  assert.equal(bindings.servedBy(prRef(1)), gh.identities.default);
});

void test("resolve has a signed-out default's PR follow its new user in place before any reset", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const left: string[] = [];
  const bindings = createSessionBindings(gh.identities, {
    leave: (ref) => left.push(legacyKey(ref)),
  });
  await bindings.resolve(prRef(1));
  const lease = await gh.account.lease();
  await gh.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  assert.equal(gh.account.state().kind, "signed-out");
  gh.account.settings.set(setActive(gh.account.settings.get(), hubot.userId));
  gh.account.identities();

  assert.equal(await bindings.resolve(prRef(1)), gh.identities.default);
  assert.deepEqual(bindings.identityOf(prRef(1)), asHubot);
  assert.deepEqual(left, []);
});

void test("resolve moves a PR off a record that no longer serves its user, without a reset", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const left: [string, IdentityContext | null][] = [];
  const bindings = createSessionBindings(gh.identities, {
    leave: (ref, from) => left.push([legacyKey(ref), from]),
  });
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  assert.equal(await bindings.resolve(ref), gh.identities.default);
  assert.deepEqual(bindings.identityOf(ref), asOctocat);

  gh.account.settings.set(setActive(gh.account.settings.get(), hubot.userId));
  gh.account.identities();
  const ctx = await bindings.resolve(ref);
  assert.deepEqual(ctx.kind, { pinned: "U_octocat" });
  assert.deepEqual(left, [[legacyKey(ref), gh.identities.default]]);
  assert.equal(bindings.servedBy(ref), ctx);
  assert.deepEqual(bindings.servedRefs(gh.identities.default), []);
});

void test("migrateDefault moves only PRs whose user is still stored and no longer the default's", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot, carol] });
  await gh.account.ready;
  const left: string[] = [];
  const bindings = createSessionBindings(gh.identities, {
    leave: (ref) => left.push(legacyKey(ref)),
  });
  await bindings.resolve(prRef(1));
  await bindings.resolve(prRef(2), asHubot);
  bindings.bind(prRef(3), { userId: carol.userId });
  assert.deepEqual(bindings.servedBy(prRef(2))?.kind, { pinned: hubot.userId });

  await gh.account.activateIdentity(carol.userId);
  // Carol's record is pinned, so only PR 1 (octocat, recorded on the default) moves.
  assert.deepEqual(bindings.migrateDefault("U_octocat").map(legacyKey), [legacyKey(prRef(1))]);
  assert.deepEqual(left, [legacyKey(prRef(1))]);
  assert.deepEqual(bindings.migrateDefault("U_octocat"), [], "idempotent");
});
