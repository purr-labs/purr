// Re-routes run routing (PR 4b, Task 8; spec §7, §8.1): a tab moved off a removed identity, or
// a restored tab naming an identity that cannot serve, is routed among the others (the one it
// leaves excluded), shows the notice with `from` set, and a content write that meets the
// re-route is held with `identity-unanswered`. With one identity left it is 4a's re-route.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { PrActingPayload } from "@purr/api-types";
import { join } from "node:path";
import { fileIdentityChoices, IDENTITY_CHOICES_FILE } from "../src/identityChoices.ts";
import { storageRoot } from "../src/hostStorage.ts";
import type { FakeGitHub } from "./helpers/fakeGitHub.ts";
import { createInMemorySecretStore } from "./helpers/accountFakes.ts";
import {
  answerBuildAs,
  answerRoutingAs,
  asHubot,
  hubot,
  queryOf,
  readyPr2,
  ref2,
  routingAnswer,
  startTwoIdentities,
  startWith,
} from "./helpers/multiAccountServer.ts";

/** `userId`'s identity key on github.com, spelled out as the wire names it. */
const keyOf = (userId: string): string => `github:github.com:${encodeURIComponent(userId)}`;

/** `value` as the wire names its identity: the identity key in place of the user id. */
const wireIdentity = <T extends { userId: string }>({
  userId,
  ...rest
}: T): Omit<T, "userId"> & { identityKey: string } => ({ ...rest, identityKey: keyOf(userId) });

/** The remember scopes `…/acting` names for a PR of octo/smoke. */
const SMOKE_SCOPES = {
  repo: { key: "octo/smoke", label: "octo/smoke" },
  owner: { key: "octo", label: "octo" },
};

const octocat = { login: "octocat", userId: "U_octocat" };
const monalisa = { login: "monalisa", userId: "U_monalisa" };

const named = (userId: string, init: RequestInit = {}): RequestInit => {
  const headers = new Headers(init.headers);
  headers.set("x-purr-identity", keyOf(userId));
  return { ...init, headers };
};

const bodyOf = async <T>(response: Response): Promise<T> => {
  const text = await response.text();
  assert.ok(response.ok, `expected 2xx, got ${response.status}: ${text}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  return JSON.parse(text) as T;
};

const codeOf = async (response: Response): Promise<unknown> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const body = (await response.json()) as { code?: unknown };
  return body.code;
};

const getActing = (pr: string, userId?: string): Promise<Response> =>
  fetch(`${pr}/acting`, userId === undefined ? {} : named(userId));

const routingReads = (gh: FakeGitHub) =>
  gh.requests().filter((r) => queryOf(r).includes("PurrPullRequestRouting"));

const addCommentsOf = (gh: FakeGitHub) =>
  gh.requests().filter((r) => queryOf(r).includes("addComment("));

const addCommentAnswer = JSON.stringify({
  data: { addComment: { commentEdge: { node: { id: "C1" } } } },
});

const fromHubot = { userId: hubot.userId, login: hubot.login };

const postComment = (pr: string, userId: string, revision: string): Promise<Response> =>
  fetch(`${pr}/review/conversation`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": revision,
      "x-purr-identity": keyOf(userId),
    },
    body: JSON.stringify({ body: "hello" }),
  });

/**
 * Stored: octocat (active), hubot and monalisa. PR 2 is bound to hubot and open as hubot;
 * routing reads answer that monalisa is the requested reviewer. Then hubot is removed.
 */
const startWithRemovedHubot = async (t: TestContext, prefix: string) => {
  const s = await startWith(t, prefix, { others: [hubot, monalisa] });
  readyPr2(s.root, s.head.oid);
  await s.hook.rebind(ref2, asHubot);
  answerBuildAs(s.gh, 2, s.head.oid, hubot.login);
  assert.equal((await fetch(`${s.pr2}/session`, named(hubot.userId))).status, 200);
  await s.gh.idle();
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [monalisa.login] });
  assert.deepEqual(routingReads(s.gh), [], "binding PR 2 by hand routed nothing");
  await s.gh.account.removeIdentity(hubot.userId);
  return s;
};

void test("a removed identity's tab is re-routed through routing with from set", async (t) => {
  const s = await startWithRemovedHubot(t, "purr-reroute-removed-");

  // The tab still names hubot: its re-read learns where routing moved it.
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  const monalisaCtx = s.identities.liveFor({ userId: monalisa.userId });
  assert.ok(monalisaCtx, "binding to monalisa built her context");
  assert.deepEqual(acting, {
    identityKey: keyOf(monalisa.userId),
    scopes: SMOKE_SCOPES,
    login: monalisa.login,
    label: null,
    color: "pink",
    revision: monalisaCtx.account.revision(),
    notice: { reason: "involved", from: wireIdentity(fromHubot) },
    choices: [
      wireIdentity({ userId: octocat.userId, login: octocat.login, color: "purple", label: null }),
    ],
    remembered: null,
  });
  assert.deepEqual(s.hook.identityOf(ref2), { userId: monalisa.userId });
  assert.equal(s.hook.servedBy(ref2), monalisaCtx, "the PR left hubot's retired context");
  assert.deepEqual(
    routingReads(s.gh).map((r) => r.login),
    [octocat.login],
    "one routing read, through the live default",
  );

  // A request naming the old identity is refused; one naming the new identity is served.
  const stale = await fetch(`${s.pr2}/session`, named(hubot.userId));
  assert.equal(stale.status, 409, await stale.clone().text());
  assert.equal(await codeOf(stale), "identity-changed");
  answerBuildAs(s.gh, 2, s.head.oid, monalisa.login);
  const opened = await fetch(`${s.pr2}/session`, named(monalisa.userId));
  assert.equal(opened.status, 200, await opened.clone().text());
  assert.equal(s.sessions.peekEntry(ref2)?.session.account, monalisaCtx.account);
  assert.equal(routingReads(s.gh).length, 1, "the re-routed PR is not routed again");
});

void test("with one remaining identity a removal re-routes as in 4a", async (t) => {
  const s = await startTwoIdentities(t, "purr-reroute-one-left-");
  const before = routingReads(s.gh).length;
  await s.gh.account.removeIdentity(hubot.userId);
  answerBuildAs(s.gh, 2, s.head.oid, octocat.login);

  const res = await fetch(`${s.pr2}/review`, named(hubot.userId));
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "identity-changed");
  assert.deepEqual(s.hook.identityOf(ref2), { userId: octocat.userId });
  assert.equal(s.hook.notice(ref2), null, "no other identity to offer");
  assert.equal(s.hook.servedBy(ref2), s.identities.default);
  assert.equal(routingReads(s.gh).length, before, "nothing to choose: no routing read");
  assert.deepEqual(s.choicesCalls, [], "no remembered-choices read");

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr2, octocat.userId));
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.equal(acting.notice, null);
  assert.deepEqual(acting.choices, []);
});

void test("a restored tab naming an unusable identity is re-routed through routing", async (t) => {
  const secrets = createInMemorySecretStore();
  const s = await startWith(t, "purr-reroute-restored-unusable-", {
    secrets,
    others: [{ ...hubot, source: "app" }, monalisa],
  });
  // Hubot's keychain entry is gone: binding to it cannot serve.
  secrets.data.delete(`github.com:${hubot.userId}`);
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [monalisa.login] });

  // A restored tab names hubot on a PR this process has not bound.
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr, hubot.userId));
  const monalisaCtx = s.identities.liveFor({ userId: monalisa.userId });
  assert.ok(monalisaCtx, "binding to monalisa built her context");
  assert.equal(acting.identityKey, keyOf(monalisa.userId));
  assert.deepEqual(acting.notice, { reason: "involved", from: wireIdentity(fromHubot) });
  assert.deepEqual(
    acting.choices,
    [wireIdentity({ userId: octocat.userId, login: octocat.login, color: "purple", label: null })],
    "hubot is known not to be usable now",
  );
  assert.deepEqual(s.hook.identityOf(s.ref), { userId: monalisa.userId });
  assert.deepEqual(
    routingReads(s.gh).map((r) => r.login),
    [octocat.login],
    "routed once, hubot excluded",
  );

  // The re-route made the binding the tab's: another preference no longer moves it.
  const again = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.equal(again.identityKey, keyOf(monalisa.userId));
  assert.equal(routingReads(s.gh).length, 1);
});

void test("a re-route reached by a comment refuses it with identity-unanswered", async (t) => {
  const s = await startWithRemovedHubot(t, "purr-reroute-comment-");
  s.gh.respondAlways("addComment(", addCommentAnswer);

  // A comment naming no identity is the first request to meet the removal: routing runs
  // inside it, and the new notice holds it before it leases or opens anything.
  const res = await fetch(`${s.pr2}/review/conversation`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
    body: JSON.stringify({ body: "hello" }),
  });
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "identity-unanswered");
  await s.gh.idle();
  assert.deepEqual(addCommentsOf(s.gh), [], "nothing posts");
  assert.deepEqual(s.hook.identityOf(ref2), { userId: monalisa.userId });
  assert.deepEqual(s.hook.notice(ref2), { reason: "involved", from: fromHubot });
  assert.equal(routingReads(s.gh).length, 1);
  assert.equal(s.sessions.peekEntry(ref2), undefined, "refused before opening as monalisa");
});

void test("a re-route whose routing cannot read guesses with its reason and keeps from", async (t) => {
  const s = await startWith(t, "purr-reroute-unchecked-", { others: [hubot, monalisa] });
  readyPr2(s.root, s.head.oid);
  await s.hook.rebind(ref2, asHubot);
  // The routing read fails: an unchecked guess, bound to the default.
  s.gh.respondAlways("query PurrPullRequestRouting(", { reject: "timeout" }, { as: octocat.login });
  await s.gh.account.removeIdentity(hubot.userId);

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.deepEqual(acting.notice, { reason: "unchecked", from: wireIdentity(fromHubot) });
  assert.equal(routingReads(s.gh).length, 1);
});

void test("a re-route that routing settles by a remembered choice says so", async (t) => {
  const s = await startWithRemovedHubot(t, "purr-reroute-remembered-");
  // Remembered for the owner before the removal is met: step 2, no routing read.
  const choicesOnDisk = fileIdentityChoices(
    join(storageRoot("state", "github.com"), IDENTITY_CHOICES_FILE),
  );
  assert.equal(choicesOnDisk.remember("octo", "smoke", "owner", octocat.userId), true);

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.deepEqual(acting.notice, { reason: "remembered", from: wireIdentity(fromHubot) });
  assert.deepEqual(routingReads(s.gh), [], "a remembered choice decides with no read");
});

void test("a binding that moves while a re-route's routing runs is left where it moved", async (t) => {
  const s = await startWithRemovedHubot(t, "purr-reroute-race-");
  const gate = s.gh.respondWhenGated(
    "PurrPullRequestRouting",
    routingAnswer({ requestedReviewers: [octocat.login] }),
    { as: octocat.login },
  );

  const asking = getActing(s.pr2, hubot.userId);
  await gate.reached();
  // A racing resolution binds the PR to monalisa while routing waits on GitHub.
  s.hook.bind(ref2, { userId: monalisa.userId });
  gate.release();

  const acting = await bodyOf<PrActingPayload>(await asking);
  assert.equal(
    acting.identityKey,
    keyOf(monalisa.userId),
    "routing's answer does not overwrite the move",
  );
  assert.equal(acting.notice, null);
});

void test("a content write naming the removed identity is refused, then held until answered", async (t) => {
  const s = await startWithRemovedHubot(t, "purr-reroute-write-named-");
  s.gh.respondAlways("addComment(", addCommentAnswer);

  // The tab has not re-read yet: its first request after the removal is a comment as hubot.
  const stale = await postComment(s.pr2, hubot.userId, s.gh.account.revision());
  assert.equal(stale.status, 409, await stale.clone().text());
  assert.equal(await codeOf(stale), "identity-changed");
  assert.deepEqual(s.hook.identityOf(ref2), { userId: monalisa.userId });
  assert.deepEqual(s.hook.notice(ref2), { reason: "involved", from: fromHubot });

  // Retried as the identity it was moved to, it asks first.
  const monalisaCtx = s.identities.liveFor({ userId: monalisa.userId });
  assert.ok(monalisaCtx);
  const held = await postComment(s.pr2, monalisa.userId, monalisaCtx.account.revision());
  assert.equal(held.status, 409, await held.clone().text());
  assert.equal(await codeOf(held), "identity-unanswered");
  await s.gh.idle();
  assert.deepEqual(addCommentsOf(s.gh), [], "nothing posts");
  assert.equal(routingReads(s.gh).length, 1);
});

void test("a re-route that only one identity can see says reach", async (t) => {
  const s = await startWithRemovedHubot(t, "purr-reroute-reach-");
  // The default cannot see the repo: monalisa is the last one standing (step 7, no guess).
  answerRoutingAs(s.gh, octocat.login, "not-visible");

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(acting.identityKey, keyOf(monalisa.userId));
  assert.deepEqual(acting.notice, { reason: "reach", from: wireIdentity(fromHubot) });
});

void test("a re-route off an involved identity says tied when remaining identities tie on involvement", async (t) => {
  const s = await startWithRemovedHubot(t, "purr-reroute-tied-");
  answerRoutingAs(s.gh, octocat.login, {
    author: hubot.login,
    requestedReviewers: [],
    assignees: [octocat.login, monalisa.login],
  });

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.deepEqual(acting.notice, { reason: "tied", from: wireIdentity(fromHubot) });
});

void test("a routed PR meeting an unusable preference is not routed again", async (t) => {
  const secrets = createInMemorySecretStore();
  const s = await startWith(t, "purr-reroute-routed-dead-pref-", {
    secrets,
    others: [{ ...hubot, source: "app" }, monalisa],
  });
  secrets.data.delete(`github.com:${hubot.userId}`);
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [monalisa.login] });

  // A new tab routes the PR to monalisa (involved, no guess).
  const routed = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(routed.identityKey, keyOf(monalisa.userId));
  assert.equal(routed.notice, null);
  assert.equal(routingReads(s.gh).length, 1);

  // Another window restores a tab naming hubot, whose credential is gone: the routed binding
  // stays, concrete, and its notice gives routing's reason. No second routing read.
  const restored = await bodyOf<PrActingPayload>(await getActing(s.pr, hubot.userId));
  assert.equal(restored.identityKey, keyOf(monalisa.userId));
  assert.deepEqual(restored.notice, { reason: "involved", from: wireIdentity(fromHubot) });
  assert.equal(routingReads(s.gh).length, 1, "a routed PR is not routed again");

  // Concrete: a usable preference no longer moves it.
  const again = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.equal(again.identityKey, keyOf(monalisa.userId));
});

void test("with one usable identity left a provisional binding meeting an unusable preference stays, with no notice", async (t) => {
  const secrets = createInMemorySecretStore();
  const s = await startWith(t, "purr-reroute-provisional-one-left-", {
    secrets,
    others: [{ ...hubot, source: "app" }],
  });
  secrets.data.delete(`github.com:${hubot.userId}`);
  // A header-less read binds the default provisionally ("fallback").
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr, hubot.userId));
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.equal(acting.notice, null, "no other identity to offer");
  assert.deepEqual(acting.choices, []);
  assert.deepEqual(routingReads(s.gh), [], "nothing to choose: no routing read");
  assert.deepEqual(s.choicesCalls, [], "no remembered-choices read");
  assert.equal(s.hook.servedBy(s.ref), s.identities.default);
});
