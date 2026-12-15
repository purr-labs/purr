// A tab's identity is read and switched per PR (PR 4a, spec §8.2, §8.3): `GET …/acting`
// answers the binding, `PUT …/acting` switches it, every PR request names the tab's identity
// (`X-Purr-Identity`), and a re-routed tab's first content write asks once.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { PrActingPayload } from "@purr/api-types";
import { fingerprint } from "../src/account/fingerprints.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { createInMemorySecretStore } from "./helpers/accountFakes.ts";
import {
  answerBuildAs,
  answerReviews,
  asHubot,
  eventually,
  hooksOf,
  hubot,
  queryOf,
  readyPr2,
  ref2,
  startSingleIdentity,
  startTwoIdentities,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { openEvents, waitForEvent } from "./helpers/sseClient.ts";
import { commitFile, initRepo, requestReached, startPrServer } from "./helpers/prServer.ts";

/** `userId`'s identity key on github.com, spelled out as the wire names it. */
const keyOf = (userId: string): string => `github:github.com:${encodeURIComponent(userId)}`;

/** `value` as the wire names its identity: the identity key in place of the user id. */
const wireIdentity = <T extends { userId: string }>({
  userId,
  ...rest
}: T): Omit<T, "userId"> & { identityKey: string } => ({ ...rest, identityKey: keyOf(userId) });

/** A PR event's data as the wire carries it for `ref`: the PR's locator. */
const locatedEvent = (ref: { owner: string; repo: string; number: number }) => ({
  locator: `github:github.com:${ref.owner}/${ref.repo}#${ref.number}`,
});

/** The remember scopes `…/acting` names for a PR of octo/smoke. */
const SMOKE_SCOPES = {
  repo: { key: "octo/smoke", label: "octo/smoke" },
  owner: { key: "octo", label: "octo" },
};

const carol = { login: "carol", userId: "U_carol" };
const octocat = { login: "octocat", userId: "U_octocat" };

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

const putActing = (pr: string, userId: string): Promise<Response> =>
  fetch(`${pr}/acting`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityKey: keyOf(userId) }),
  });

const addCommentAnswer = JSON.stringify({
  data: { addComment: { commentEdge: { node: { id: "C1" } } } },
});

const addCommentsOf = (gh: FakeGitHub) =>
  gh.requests().filter((r) => queryOf(r).includes("addComment("));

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
 * Stored: octocat (active), hubot through purr's app with its keychain entry missing (so not
 * usable), and carol. No PR opened yet.
 */
const startWithDeadHubot = async (t: TestContext, prefix: string) => {
  const secrets = createInMemorySecretStore();
  const s = await startWith(t, prefix, {
    secrets,
    others: [{ ...hubot, source: "app" }, carol],
  });
  secrets.data.delete(`github.com:${hubot.userId}`);
  return s;
};

/**
 * PR 1 re-routed from the unusable hubot to octocat, with its notice unanswered. The re-route
 * runs routing (4b), whose default answer names octocat the requested reviewer: `involved`.
 */
const startWithNotice = async (t: TestContext, prefix: string) => {
  const s = await startWithDeadHubot(t, prefix);
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr, hubot.userId));
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.deepEqual(acting.notice, {
    reason: "involved",
    from: wireIdentity({ userId: hubot.userId, login: hubot.login }),
  });
  return s;
};

// GET acting ---------------------------------------------------------------------------------

void test("GET acting reports the bound identity and its revision", async (t) => {
  const s = await startSingleIdentity(t, "purr-acting-get-");
  const res = await getActing(s.pr);
  const acting = await bodyOf<PrActingPayload>(res.clone());
  assert.deepEqual(acting, {
    identityKey: keyOf(octocat.userId),
    scopes: SMOKE_SCOPES,
    login: octocat.login,
    label: null,
    color: "purple",
    revision: s.gh.account.revision(),
    notice: null,
    choices: [],
  });
  assert.equal(res.headers.get("x-purr-account"), s.gh.account.revision());
});

void test("GET acting with a remembered identity binds an unbound PR to it", async (t) => {
  const s = await startWith(t, "purr-acting-remembered-", { others: [hubot] });
  const res = await getActing(s.pr, hubot.userId);
  const acting = await bodyOf<PrActingPayload>(res.clone());
  const hubotCtx = s.identities.contextFor(asHubot);
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal(acting.login, hubot.login);
  assert.equal(acting.revision, hubotCtx.account.revision());
  assert.equal(res.headers.get("x-purr-account"), hubotCtx.account.revision());
  assert.deepEqual(acting.choices, [
    wireIdentity({ userId: octocat.userId, login: octocat.login, color: "purple", label: null }),
  ]);
  assert.deepEqual(s.hook.identityOf(s.ref), asHubot);
});

void test("GET acting leaves a bound PR on its identity", async (t) => {
  const s = await startWith(t, "purr-acting-bound-", { others: [hubot] });
  await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  const res = await getActing(s.pr, hubot.userId);
  assert.equal(res.status, 200, "a bound PR answers its binding so the tab can learn it");
  const acting = await bodyOf<PrActingPayload>(res);
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.equal(acting.notice, null);
  assert.deepEqual(s.hook.identityOf(s.ref), { userId: octocat.userId });
});

void test("GET acting with a remembered identity that is not usable re-routes with a notice", async (t) => {
  const s = await startWithNotice(t, "purr-acting-unusable-");
  assert.deepEqual(s.hook.identityOf(s.ref), { userId: octocat.userId });
  assert.deepEqual(s.hook.notice(s.ref)?.from, { userId: hubot.userId, login: hubot.login });
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.deepEqual(
    acting.choices,
    [wireIdentity({ userId: carol.userId, login: carol.login, color: "pink", label: null })],
    "hubot is known not to be usable now",
  );
});

void test("GET acting opens no session", async (t) => {
  const s = await startWith(t, "purr-acting-no-session-", { others: [hubot] });
  const before = s.gh.requests().length;
  await bodyOf<PrActingPayload>(await getActing(s.pr));
  await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.equal(s.sessions.peekEntry(s.ref), undefined);
  const sent = s.gh.requests().slice(before);
  assert.equal(sent.length, 1, "only the one routing read");
  assert.ok(queryOf(sent[0]!).includes("PurrPullRequestRouting"));
});

void test("a server restart rebinds a PR to the identity its tab names", async (t) => {
  const prevState = process.env.PURR_STATE_DIR;
  const prevCache = process.env.PURR_CACHE_DIR;
  const root = initRepo(t, "purr-acting-restart-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const commits = [{ oid: head.oid, headline: "head" }];
  const gh1 = fakeGitHub(t, { others: [hubot] });
  const first = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits,
    gh: gh1,
  });
  answerReviews(gh1);
  await bodyOf<PrActingPayload>(await putActing(first.pr, hubot.userId));
  answerBuildAs(gh1, 1, head.oid, hubot.login);
  assert.equal((await fetch(`${first.pr}/session`, named(hubot.userId))).status, 200);
  await gh1.idle();
  await first.close();

  const gh2 = fakeGitHub(t, { others: [hubot] });
  const second = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits,
    gh: gh2,
    stateDirectory: first.stateDirectory,
    cacheDirectory: first.cacheDirectory,
  });
  t.after(() => {
    // Registered last: whichever order the hooks run in, the environment ends as it began.
    if (prevState === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prevState;
    if (prevCache === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = prevCache;
  });
  answerReviews(gh2);
  answerBuildAs(gh2, 1, head.oid, hubot.login);
  const before = gh2.requests().length;
  const res = await fetch(`${second.pr}/session`, named(hubot.userId));
  assert.equal(res.status, 200, await res.clone().text());
  await gh2.idle();
  const { hook } = hooksOf(second.server);
  assert.deepEqual(hook.identityOf(second.ref), asHubot);
  const sent = gh2.requests().slice(before);
  assert.ok(sent.length > 0, "the tab's first read reached GitHub");
  assert.deepEqual(
    sent.map((r) => r.login),
    sent.map(() => hubot.login),
    "every request went as hubot",
  );
});

void test("GET acting answers an unbound PR while the default is not signed out", async (t) => {
  // A legacy gh install booting offline: its user is not known yet, so PRs stay unbound.
  const s = await startWith(t, "purr-acting-unbound-", {
    legacyAuto: true,
    fingerprintKnown: false,
    fetchViewer: async () => {
      throw new Error("network down: dial tcp 140.82.121.4:443: i/o timeout");
    },
  });
  assert.equal(s.gh.account.state().kind, "unverified");
  assert.equal(s.gh.account.storedUserId(), null);
  const res = await getActing(s.pr);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(res.headers.get("x-purr-account"), s.gh.account.revision());
  assert.deepEqual(await bodyOf<PrActingPayload>(res), {
    identityKey: null,
    scopes: SMOKE_SCOPES,
    login: null,
    label: null,
    color: null,
    revision: s.gh.account.revision(),
    notice: null,
    choices: [],
  });
  const read = await fetch(`${s.pr}/session`);
  assert.equal(read.status, 200, await read.clone().text());
  assert.equal(s.hook.identityOf(s.ref), undefined, "still unbound");
});

void test("a provisional binding meeting a dead remembered identity is re-routed with a notice", async (t) => {
  const s = await startWithDeadHubot(t, "purr-acting-provisional-dead-");
  // The boot pre-open, or an <img> read: no identity named, so the binding is provisional.
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr, hubot.userId));
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  // Routed away from hubot (4b): octocat is the requested reviewer.
  assert.deepEqual(acting.notice, {
    reason: "involved",
    from: wireIdentity({ userId: hubot.userId, login: hubot.login }),
  });
  s.gh.respondAlways("addComment(", addCommentAnswer);
  const res = await postComment(s.pr, octocat.userId, s.gh.account.revision());
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "identity-unanswered");
  assert.deepEqual(addCommentsOf(s.gh), []);
});

void test("Keep makes a provisional binding the tab's choice", async (t) => {
  const s = await startWith(t, "purr-acting-keep-provisional-", { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200, "a provisional binding");
  await bodyOf<PrActingPayload>(await putActing(s.pr, octocat.userId));
  const res = await fetch(`${s.pr}/session`, named(hubot.userId));
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "identity-changed");
  assert.deepEqual(s.hook.identityOf(s.ref), { userId: octocat.userId }, "never moved silently");
});

// Header checks ------------------------------------------------------------------------------

void test("a read naming another identity than the binding answers identity-changed", async (t) => {
  const s = await startWith(t, "purr-acting-read-changed-", { others: [hubot] });
  await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  const res = await fetch(`${s.pr}/session`, named(hubot.userId));
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "identity-changed");
  assert.equal(s.sessions.peekEntry(s.ref), undefined, "refused before opening");
  assert.deepEqual(s.hook.identityOf(s.ref), { userId: octocat.userId });
  const unnamed = await fetch(`${s.pr}/session`);
  assert.equal(unnamed.status, 200, "a request naming none is served as the binding");
});

void test("a write naming another identity is refused", async (t) => {
  const s = await startWith(t, "purr-acting-write-changed-", { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`, named(octocat.userId))).status, 200);
  s.gh.respondAlways("addComment(", addCommentAnswer);
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  const res = await postComment(s.pr, hubot.userId, hubotCtx.account.revision());
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "identity-changed");
  await s.gh.idle();
  assert.deepEqual(addCommentsOf(s.gh), [], "nothing posts");
});

// PUT acting ---------------------------------------------------------------------------------

void test("PUT acting switches the PR and answers the new revision", async (t) => {
  const s = await startWith(t, "purr-acting-put-", { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`, named(octocat.userId))).status, 200);
  await s.gh.idle();
  assert.ok(s.sessions.peekEntry(s.ref));
  const res = await putActing(s.pr, hubot.userId);
  const acting = await bodyOf<PrActingPayload>(res.clone());
  const hubotCtx = s.identities.contextFor(asHubot);
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal(acting.revision, hubotCtx.account.revision());
  assert.equal(res.headers.get("x-purr-account"), hubotCtx.account.revision());
  assert.deepEqual(acting.choices, [
    wireIdentity({ userId: octocat.userId, login: octocat.login, color: "purple", label: null }),
  ]);
  assert.deepEqual(s.hook.identityOf(s.ref), asHubot);
  assert.equal(s.hook.servedBy(s.ref), hubotCtx);
  assert.equal(s.sessions.peekEntry(s.ref), undefined, "the old identity's session left memory");

  answerBuildAs(s.gh, 1, s.head.oid, hubot.login);
  const opened = await fetch(`${s.pr}/session`, named(hubot.userId));
  assert.equal(opened.status, 200, await opened.clone().text());
  assert.equal(s.sessions.peekEntry(s.ref)?.session.account, hubotCtx.account);
});

void test("PUT acting to an identity whose credential is dead is refused and the binding stays", async (t) => {
  const s = await startWithDeadHubot(t, "purr-acting-put-dead-");
  assert.equal((await fetch(`${s.pr}/session`, named(octocat.userId))).status, 200);
  await s.gh.idle();
  const entry = s.sessions.peekEntry(s.ref);
  assert.ok(entry);
  const listed = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.ok(
    listed.choices.some((c) => c.identityKey === keyOf(hubot.userId)),
    "listed until its credential is found dead",
  );

  const res = await putActing(s.pr, hubot.userId);
  assert.equal(res.status, 400, await res.clone().text());
  assert.equal(await codeOf(res), "identity-not-signed-in");
  assert.deepEqual(s.hook.identityOf(s.ref), { userId: octocat.userId });
  assert.equal(s.hook.servedBy(s.ref), s.identities.default);
  assert.equal(s.sessions.peekEntry(s.ref), entry, "nothing moved");
});

void test("two concurrent switches leave one binding and one session", async (t) => {
  const secrets = createInMemorySecretStore();
  // Hubot's keychain read waits until released: the first switch is awaiting it.
  const hubotRead = Promise.withResolvers<void>();
  const hubotReached = Promise.withResolvers<void>();
  const read = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    if (name === `github.com:${hubot.userId}`) {
      hubotReached.resolve();
      await hubotRead.promise;
    }
    return read(name);
  };
  const s = await startWith(t, "purr-acting-concurrent-", {
    secrets,
    others: [{ ...hubot, source: "app" }, carol],
  });
  assert.equal((await fetch(`${s.pr}/session`, named(octocat.userId))).status, 200);
  await s.gh.idle();

  const toHubot = putActing(s.pr, hubot.userId);
  await hubotReached.promise;
  // The second switch's resolution is queued behind the first's once its request arrives.
  const carolQueued = requestReached(s.server, "PUT", new URL(`${s.pr}/acting`).pathname);
  const toCarol = putActing(s.pr, carol.userId);
  await carolQueued;
  hubotRead.resolve();
  const [first, second] = await Promise.all([toHubot, toCarol]);
  assert.equal(first.status, 200, await first.clone().text());
  assert.equal(second.status, 200, await second.clone().text());

  const carolCtx = s.identities.contextFor({ userId: carol.userId });
  assert.deepEqual(s.hook.identityOf(s.ref), { userId: carol.userId }, "the later switch wins");
  assert.equal(s.hook.servedBy(s.ref), carolCtx);
  answerBuildAs(s.gh, 1, s.head.oid, carol.login);
  const opened = await fetch(`${s.pr}/session`, named(carol.userId));
  assert.equal(opened.status, 200, await opened.clone().text());
  assert.deepEqual(
    s.sessions.openRefs().filter((r) => r.number === 1),
    [s.ref],
  );
  assert.equal(s.sessions.peekEntry(s.ref)?.session.account, carolCtx.account);
});

void test("PUT acting to the bound identity clears the notice", async (t) => {
  const s = await startWithNotice(t, "purr-acting-keep-");
  assert.equal((await fetch(`${s.pr}/session`, named(octocat.userId))).status, 200);
  await s.gh.idle();
  const entry = s.sessions.peekEntry(s.ref);
  assert.ok(entry);
  const res = await putActing(s.pr, octocat.userId);
  const acting = await bodyOf<PrActingPayload>(res);
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.equal(acting.notice, null);
  assert.equal(s.hook.notice(s.ref), null);
  assert.equal(s.sessions.peekEntry(s.ref), entry, "Keep drops nothing");
});

// Events -------------------------------------------------------------------------------------

const prActingOf = (number: number) => locatedEvent({ owner: "octo", repo: "smoke", number });

void test("switching publishes a pr-acting event", async (t) => {
  const s = await startWith(t, "purr-acting-event-switch-", { others: [hubot] });
  await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());
  await bodyOf<PrActingPayload>(await putActing(s.pr, hubot.userId));
  const event = await waitForEvent(events.events, "pr-acting", 3_000);
  assert.deepEqual(event.data, prActingOf(1));
});

void test("a re-route publishes a pr-acting event", async (t) => {
  const s = await startWith(t, "purr-acting-event-reroute-", { others: [hubot, carol] });
  readyPr2(s.root, s.head.oid);
  await s.hook.rebind(ref2, asHubot);
  answerBuildAs(s.gh, 2, s.head.oid, hubot.login);
  assert.equal((await fetch(`${s.pr2}/session`, named(hubot.userId))).status, 200);
  await s.gh.idle();
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());

  await s.gh.account.removeIdentity(hubot.userId);
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  const event = await waitForEvent(events.events, "pr-acting", 3_000);
  assert.deepEqual(event.data, prActingOf(2));
});

void test("a tab that follows its one identity in place is told", async (t) => {
  const s = await startWith(t, "purr-acting-event-follow-", {});
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());
  await s.gh.account.replaceUser("token_hubot", { id: hubot.userId, login: hubot.login });
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal(acting.notice, null);
  const event = await waitForEvent(events.events, "pr-acting", 3_000);
  assert.deepEqual(event.data, prActingOf(1));
});

void test("a migration publishes a pr-acting event", async (t) => {
  const s = await startTwoIdentities(t, "purr-acting-event-migration-");
  const events = await openEvents(new URL(s.pr1).origin);
  t.after(() => events.close());
  await s.gh.account.activateIdentity(hubot.userId);
  await eventually(
    () =>
      events.events.some(
        (e) => e.name === "pr-acting" && JSON.stringify(e.data) === JSON.stringify(prActingOf(1)),
      ),
    "PR 1's pr-acting event",
  );
});

// Choices ------------------------------------------------------------------------------------

void test("choices list the other stored identities that do not need sign-in", async (t) => {
  const s = await startWith(t, "purr-acting-choices-", { others: [hubot, carol] });
  const carolCtx = s.identities.contextFor({ userId: carol.userId });
  const lease = await carolCtx.account.lease();
  await carolCtx.account.reportUnauthorized(lease, fingerprint("token_carol"));
  assert.equal(carolCtx.account.state().kind, "signed-out");
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.deepEqual(acting.choices, [
    wireIdentity({ userId: hubot.userId, login: hubot.login, color: "teal", label: null }),
  ]);

  const asHubotTab = await bodyOf<PrActingPayload>(await putActing(s.pr, hubot.userId));
  assert.deepEqual(
    asHubotTab.choices,
    [wireIdentity({ userId: octocat.userId, login: octocat.login, color: "purple", label: null })],
    "the bound identity is never a choice",
  );
});

// Writes across a switch and the re-route question -------------------------------------------

void test("a write admitted before a switch posts as the identity it named", async (t) => {
  const s = await startWith(t, "purr-acting-write-in-flight-", { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`, named(octocat.userId))).status, 200);
  await s.gh.idle();
  // The comment's pending-review lookup holds; the tab switches meanwhile.
  const gate = s.gh.respondWhenGated(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_smoke1", reviews: { nodes: [{ id: "PRR_1", body: "" }] } },
        },
      },
    }),
    { as: octocat.login },
  );
  s.gh.respondAlways(
    "addPullRequestReviewThread",
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "T" } } } }),
  );
  const write = fetch(`${s.pr}/review/comments`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.gh.account.revision(),
      "x-purr-identity": keyOf(octocat.userId),
    },
    body: JSON.stringify({ path: "file.txt", line: 2, body: "draft", mode: "review" }),
  });
  await gate.reached();

  await bodyOf<PrActingPayload>(await putActing(s.pr, hubot.userId));
  gate.release();
  const res = await write;
  assert.equal(res.status, 200, await res.clone().text());
  const posted = s.gh.requests().filter((r) => queryOf(r).includes("addPullRequestReviewThread"));
  assert.equal(posted.length, 1);
  assert.equal(posted[0]?.login, octocat.login, "it posted as the identity it named");
  assert.deepEqual(s.hook.identityOf(s.ref), asHubot);
});

void test("while a re-route is unanswered a comment answers identity-unanswered and nothing posts", async (t) => {
  const s = await startWithNotice(t, "purr-acting-question-");
  s.gh.respondAlways("addComment(", addCommentAnswer);
  const res = await postComment(s.pr, octocat.userId, s.gh.account.revision());
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "identity-unanswered");
  await s.gh.idle();
  assert.deepEqual(addCommentsOf(s.gh), [], "nothing posts");
  assert.equal(s.sessions.peekEntry(s.ref), undefined, "refused before leasing or opening");
});

void test("a Viewed push is not held by an unanswered re-route", async (t) => {
  const prevDebounce = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = "10";
  t.after(() => {
    if (prevDebounce === undefined) delete process.env.PURR_VIEWED_DEBOUNCE_MS;
    else process.env.PURR_VIEWED_DEBOUNCE_MS = prevDebounce;
  });
  const s = await startWithNotice(t, "purr-acting-question-viewed-");
  s.gh.respondAlways(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { pullRequest: { id: "PR" } } } }),
  );
  const res = await fetch(`${s.pr}/reviewed`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.gh.account.revision(),
      "x-purr-identity": keyOf(octocat.userId),
    },
    body: JSON.stringify({
      path: "file.txt",
      commit: "head",
      reviewed: true,
      expectedHead: s.head.oid,
      mode: "shown",
    }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  await eventually(
    () => s.gh.requests().some((r) => queryOf(r).includes("markFileAsViewed")),
    "the Viewed push",
  );
  const marks = s.gh.requests().filter((r) => queryOf(r).includes("markFileAsViewed"));
  assert.deepEqual(
    marks.map((r) => r.login),
    [octocat.login],
  );
  assert.ok(s.hook.notice(s.ref), "the notice is still unanswered");
});

void test("Keep lets the refused comment post as the new identity", async (t) => {
  const s = await startWithNotice(t, "purr-acting-question-keep-");
  s.gh.respondAlways("addComment(", addCommentAnswer);
  const refused = await postComment(s.pr, octocat.userId, s.gh.account.revision());
  assert.equal(refused.status, 409);
  await bodyOf<PrActingPayload>(await putActing(s.pr, octocat.userId));
  const res = await postComment(s.pr, octocat.userId, s.gh.account.revision());
  assert.equal(res.status, 200, await res.clone().text());
  const posted = addCommentsOf(s.gh);
  assert.equal(posted.length, 1);
  assert.equal(posted[0]?.login, octocat.login);
});
