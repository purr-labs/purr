// Bindings use routing (PR 4b, Task 7; spec §7, §8.1, §8.2): a new tab's first `GET …/acting`
// naming no identity routes the PR once, guesses set an unanswered notice that holds content
// writes with `identity-unanswered` (never Viewed pushes), preferences and restored tabs still
// win, and the boot pre-open does not route until its tab asks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { PrActingPayload } from "@purr/api-types";
import { fileIdentityChoices, IDENTITY_CHOICES_FILE } from "../src/identityChoices.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { pollerOf } from "../src/server.ts";
import type { PrRef } from "../src/sessions.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { createInMemorySecretStore } from "./helpers/accountFakes.ts";
import {
  answerBuildAs,
  answerReviews,
  answerRoutingAs,
  answerRoutingByDefault,
  asHubot,
  eventually,
  hooksOf,
  hubot,
  queryOf,
  readyPr2,
  ref2,
  startTwoIdentities,
  startWith,
  statusAnswer,
} from "./helpers/multiAccountServer.ts";
import { openEvents, waitForEvent } from "./helpers/sseClient.ts";
import { commitFile, initRepo, startPrServer, siblingPrUrl } from "./helpers/prServer.ts";
import { writeStateFile } from "./helpers/stateFile.ts";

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

const octocat = { login: "octocat", userId: "U_octocat" };
const carol = { login: "carol", userId: "U_carol" };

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

const getActing = (pr: string, userId?: string, query = ""): Promise<Response> =>
  fetch(`${pr}/acting${query}`, userId === undefined ? {} : named(userId));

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

const routingReads = (gh: FakeGitHub) =>
  gh.requests().filter((r) => queryOf(r).includes("PurrPullRequestRouting"));

const permissionReads = (gh: FakeGitHub) =>
  gh.requests().filter((r) => queryOf(r).includes("PurrRepoPermission"));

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

const prRef = (number: number): PrRef => ({ owner: "octo", repo: "smoke", number });

/** Whether a `pr-acting` event's data names PR `number` of octo/smoke. */
const isPr = (data: unknown, number: number): boolean =>
  JSON.stringify(data) === JSON.stringify(locatedEvent(prRef(number)));

const readyPr = (root: string, headOid: string, number: number): void => {
  execFileSync("git", ["-C", root, "push", "-qf", "origin", `${headOid}:refs/pull/${number}/head`]);
  writeStateFile(storageRoot("state", "github.com"), "octo/smoke", number, {
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: root,
  });
};

// Routing on acting reads --------------------------------------------------------------------

void test("a new tab's first acting read routes to the requested reviewer", async (t) => {
  const s = await startWith(t, "purr-route-bind-reviewer-", { others: [hubot] });
  assert.equal(s.identities.liveFor(asHubot), null, "hubot is not live before routing");
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [hubot.login] });

  const res = await getActing(s.pr);
  const acting = await bodyOf<PrActingPayload>(res.clone());
  const hubotCtx = s.identities.liveFor(asHubot);
  assert.ok(hubotCtx, "binding to hubot built its pinned context");
  assert.deepEqual(acting, {
    identityKey: keyOf(hubot.userId),
    scopes: SMOKE_SCOPES,
    login: hubot.login,
    label: null,
    color: "teal",
    revision: hubotCtx.account.revision(),
    notice: null,
    choices: [
      wireIdentity({ userId: octocat.userId, login: octocat.login, color: "purple", label: null }),
    ],
    remembered: null,
  });
  assert.equal(res.headers.get("x-purr-account"), hubotCtx.account.revision());
  assert.deepEqual(s.hook.identityOf(s.ref), asHubot);
  assert.equal(s.hook.servedBy(s.ref), hubotCtx);
  assert.equal(routingReads(s.gh).length, 1);
  assert.equal(routingReads(s.gh)[0]?.login, octocat.login);
});

void test("a header-less first request binds the default without routing", async (t) => {
  const s = await startWith(t, "purr-route-bind-headerless-", { others: [hubot, carol] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [hubot.login] });

  // A CLI, <img> or test request naming no identity keeps 4a's fallback without routing.
  const sessionRes = await fetch(`${s.pr}/session`);
  assert.equal(sessionRes.status, 200, await sessionRes.clone().text());
  await s.gh.idle();
  assert.deepEqual(routingReads(s.gh), [], "no routing read on a header-less non-acting request");
  assert.deepEqual(s.hook.identityOf(s.ref), { userId: octocat.userId });
  assert.equal(s.hook.servedBy(s.ref), s.identities.default);

  // Even if the default signs out after recording the fallback, a tab's first acting read
  // drops the fallback record and routes among the remaining candidates (hubot + carol).
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  answerRoutingAs(s.gh, hubot.login, { requestedReviewers: [hubot.login] });
  s.gh.rejectToken("token_octocat");
  await fetch(`${s.pr}/review?refresh=1`);
  await eventually(() => s.gh.account.state().kind === "signed-out", "default signed out");

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal(acting.notice, null);
  assert.equal(routingReads(s.gh).length, 1);
  assert.equal(s.sessions.peekEntry(s.ref), undefined, "the fallback session left memory");
});

void test("a guess answers with its reason and holds a comment with identity-unanswered", async (t) => {
  const s = await startWith(t, "purr-route-bind-guess-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [], permission: "WRITE" });
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.deepEqual(acting.notice, { reason: "write-access", from: null });

  s.gh.respondAlways("addComment(", addCommentAnswer);
  const held = await postComment(s.pr, octocat.userId, s.gh.account.revision());
  assert.equal(held.status, 409, await held.clone().text());
  assert.equal(await codeOf(held), "identity-unanswered");
  assert.deepEqual(addCommentsOf(s.gh), []);
  assert.equal(s.sessions.peekEntry(s.ref), undefined, "refused before opening");

  // Answering Keep clears the guess and lets the comment post.
  await bodyOf<PrActingPayload>(await putActing(s.pr, octocat.userId));
  // Keep's pr-acting must be PR 1's only one: one published when the guess was set, inside the
  // binding's own first resolution, would be a second. Events arrive in publication order, so
  // once a later marker (PR 3 switching to hubot) is in, every PR 1 event before it is too.
  await s.hook.rebind(prRef(3), asHubot);
  await eventually(
    () => events.events.some((e) => e.name === "pr-acting" && isPr(e.data, 3)),
    "the marker event",
  );
  assert.equal(
    events.events.filter((e) => e.name === "pr-acting" && isPr(e.data, 1)).length,
    1,
    "the acting answer already carried the guess notice",
  );
  const posted = await postComment(s.pr, octocat.userId, s.gh.account.revision());
  assert.equal(posted.status, 200, await posted.clone().text());
  assert.equal(addCommentsOf(s.gh).length, 1);
  assert.equal(addCommentsOf(s.gh)[0]?.login, octocat.login);

  // Removing a guessed identity when only one remains clears the stale guess notice too.
  readyPr2(s.root, s.head.oid);
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [], permission: "READ" });
  s.gh.respondAlways(
    "PurrRepoPermission",
    JSON.stringify({ data: { repository: { viewerPermission: "WRITE" } } }),
    {
      as: hubot.login,
    },
  );
  const pr2Acting = await bodyOf<PrActingPayload>(await getActing(s.pr2));
  assert.equal(pr2Acting.identityKey, keyOf(hubot.userId));
  assert.deepEqual(pr2Acting.notice, { reason: "write-access", from: null });

  await s.gh.account.removeIdentity(hubot.userId);
  const afterRemoval = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(afterRemoval.identityKey, keyOf(octocat.userId));
  assert.equal(afterRemoval.notice, null, "no stale guess survives when one identity remains");
});

void test("a guess on a fallback binding tells the tabs already showing it", async (t) => {
  const s = await startWith(t, "purr-route-bind-fallback-guess-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [] });
  // A header-less read (the boot pre-open, another window's <img>) binds the default as 4a.
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  assert.deepEqual(s.hook.identityOf(s.ref), { userId: octocat.userId });
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());

  // The tab's first acting read routes it: the same user, now with a guess the others lack.
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.deepEqual(acting.notice, { reason: "default", from: null });
  const event = await waitForEvent(events.events, "pr-acting", 3_000);
  assert.deepEqual(event.data, locatedEvent({ owner: "octo", repo: "smoke", number: 1 }));
});

void test("a Viewed push is not held by a guess", async (t) => {
  const prevDebounce = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = "10";
  t.after(() => {
    if (prevDebounce === undefined) delete process.env.PURR_VIEWED_DEBOUNCE_MS;
    else process.env.PURR_VIEWED_DEBOUNCE_MS = prevDebounce;
  });
  const s = await startWith(t, "purr-route-bind-viewed-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [] });
  s.gh.respondAlways(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { pullRequest: { id: "PR" } } } }),
  );

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.deepEqual(acting.notice, { reason: "default", from: null });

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
  assert.deepEqual(s.hook.notice(s.ref), { reason: "default", from: null }, "still unanswered");
});

void test("a routed PR is not routed again", async (t) => {
  const s = await startTwoIdentities(t, "purr-route-bind-once-");
  const pr3 = siblingPrUrl(s.pr1, 3);
  const ref3 = prRef(3);
  readyPr(s.root, s.head.oid, 3);
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [hubot.login] });

  // 1. First tab opens PR 3: one routing read.
  const first = await bodyOf<PrActingPayload>(await getActing(pr3));
  assert.equal(first.identityKey, keyOf(hubot.userId));
  assert.equal(routingReads(s.gh).length, 1);

  // 2. Second tab asks with no header while still "routed": no second routing read.
  const second = await bodyOf<PrActingPayload>(await getActing(pr3));
  assert.equal(second.identityKey, keyOf(hubot.userId));
  assert.equal(routingReads(s.gh).length, 1);

  // 3. Session open + server poller tick + acting re-read: still one routing read.
  answerBuildAs(s.gh, 3, s.head.oid, hubot.login);
  assert.equal((await fetch(`${pr3}/session`, named(hubot.userId))).status, 200);
  const poller = pollerOf(s.server);
  assert.ok(poller);
  s.gh.respondAlways("PurrPullRequestStatus", statusAnswer(3, s.head.oid), { as: hubot.login });
  await poller.pollNow(ref3);
  await bodyOf<PrActingPayload>(await getActing(pr3));
  assert.equal(routingReads(s.gh).length, 1);

  // 4. Write on the routed PR: still one routing read in total.
  s.gh.respondAlways("addComment(", addCommentAnswer);
  const write = await postComment(pr3, hubot.userId, s.hubotCtx.account.revision());
  assert.equal(write.status, 200, await write.clone().text());
  assert.equal(addCommentsOf(s.gh).length, 1);
  assert.equal(addCommentsOf(s.gh)[0]?.login, hubot.login);
  assert.equal(routingReads(s.gh).length, 1);
});

// Preferences and multiple windows -----------------------------------------------------------

void test("a remembered identity on a restored tab wins over routing", async (t) => {
  const s = await startWith(t, "purr-route-bind-restored-", { others: [hubot] });
  readyPr2(s.root, s.head.oid);
  // Routing would pick hubot, as PR 2 shows.
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [hubot.login] });

  // Restored tab on PR 1 names octocat: wins with no routing read.
  const restored = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.equal(restored.identityKey, keyOf(octocat.userId));
  assert.equal(restored.notice, null);
  assert.deepEqual(routingReads(s.gh), [], "restored tab needed no routing read");

  // Unrestored PR 2 routes to hubot.
  const fresh = await bodyOf<PrActingPayload>(await getActing(s.pr2));
  assert.equal(fresh.identityKey, keyOf(hubot.userId));
  assert.equal(routingReads(s.gh).length, 1);
});

void test("a preference moves a routed binding silently and clears its guess", async (t) => {
  const s = await startWith(t, "purr-route-bind-prefer-moves-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [] });

  const routed = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(routed.identityKey, keyOf(octocat.userId));
  assert.deepEqual(routed.notice, { reason: "default", from: null });

  // A live client or restored tab naming hubot moves the "routed" binding silently and clears the guess.
  answerBuildAs(s.gh, 1, s.head.oid, hubot.login);
  const moved = await fetch(`${s.pr}/session`, named(hubot.userId));
  assert.equal(moved.status, 200, await moved.clone().text());
  const hubotCtx = s.identities.contextFor(asHubot);
  assert.deepEqual(s.hook.identityOf(s.ref), asHubot);
  assert.equal(s.hook.servedBy(s.ref), hubotCtx);
  assert.equal(s.hook.notice(s.ref), null, "the guess notice was cleared");

  s.gh.respondAlways("addComment(", addCommentAnswer);
  const write = await postComment(s.pr, hubot.userId, hubotCtx.account.revision());
  assert.equal(write.status, 200, await write.clone().text());
});

void test("naming the routed identity makes it concrete and keeps the guess", async (t) => {
  const s = await startWith(t, "purr-route-bind-same-keeps-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [] });

  const routed = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(routed.identityKey, keyOf(octocat.userId));
  assert.deepEqual(routed.notice, { reason: "default", from: null });

  // The tab's own follow-up read names the routed identity: concrete now, notice kept.
  const opened = await fetch(`${s.pr}/session`, named(octocat.userId));
  assert.equal(opened.status, 200, await opened.clone().text());
  assert.deepEqual(s.hook.notice(s.ref), { reason: "default", from: null });

  // Because it is concrete, another preference on GET acting does not move it.
  const otherActing = await bodyOf<PrActingPayload>(await getActing(s.pr, hubot.userId));
  assert.equal(otherActing.identityKey, keyOf(octocat.userId));

  // And the kept guess still holds content writes.
  s.gh.respondAlways("addComment(", addCommentAnswer);
  const held = await postComment(s.pr, octocat.userId, s.gh.account.revision());
  assert.equal(held.status, 409, await held.clone().text());
  assert.equal(await codeOf(held), "identity-unanswered");
});

void test("a second window naming another identity than the routed one gets identity-changed", async (t) => {
  const s = await startWith(t, "purr-route-bind-second-window-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [hubot.login] });

  // Window 1 opens the PR: routed to hubot, then made concrete by Window 1's session read.
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  const hubotCtx = s.identities.contextFor(asHubot);
  answerBuildAs(s.gh, 1, s.head.oid, hubot.login);
  assert.equal((await fetch(`${s.pr}/session`, named(hubot.userId))).status, 200);

  // Window 2 names octocat: refused with identity-changed, stamped with hubot's revision.
  const second = await fetch(`${s.pr}/session`, named(octocat.userId));
  assert.equal(second.status, 409, await second.clone().text());
  assert.equal(await codeOf(second), "identity-changed");
  assert.equal(second.headers.get("x-purr-account"), hubotCtx.account.revision());
  assert.deepEqual(s.hook.identityOf(s.ref), asHubot);
});

// Launch pre-open, dead winners, mid-route remember, restart ---------------------------------

void test("the launch PR is routed when its tab first asks; a saved tab's identity wins without a routing read", async (t) => {
  // 1. Fresh launch tab: boot pre-open keeps "fallback" without routing; first acting GET routes.
  {
    const root = initRepo(t, "purr-route-launch-fresh-");
    const base = commitFile(root, "file.txt", "line1\n", "base");
    const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
    const gh = fakeGitHub(t, { others: [hubot] });
    answerReviews(gh);
    answerRoutingByDefault(gh);
    answerRoutingAs(gh, octocat.login, { requestedReviewers: [hubot.login] });
    const started = await startPrServer(t, {
      repoDir: root,
      baseOid: base.oid,
      headOid: head.oid,
      commits: [{ oid: head.oid, headline: "head" }],
      gh,
      launch: true,
    });
    await gh.idle();
    const { hook, identities, sessions } = hooksOf(started.server);
    assert.deepEqual(routingReads(gh), [], "boot pre-open did not route (ruling B1)");
    assert.equal(identities.live().length, 1, "no non-default credential read at launch");
    assert.deepEqual(hook.identityOf(started.ref), { userId: octocat.userId });
    assert.ok(sessions.peekEntry(started.ref), "pre-opened as fallback");

    const acting = await bodyOf<PrActingPayload>(await getActing(started.pr));
    assert.equal(acting.identityKey, keyOf(hubot.userId));
    assert.equal(acting.notice, null);
    assert.equal(routingReads(gh).length, 1, "launch tab's first acting read routed");
    assert.equal(sessions.peekEntry(started.ref), undefined, "fallback session dropped on move");

    answerBuildAs(gh, 1, head.oid, hubot.login);
    const opened = await fetch(`${started.pr}/session`, named(hubot.userId));
    assert.equal(opened.status, 200, await opened.clone().text());
    assert.equal(
      sessions.peekEntry(started.ref)?.session.account,
      identities.contextFor(asHubot).account,
    );
    await started.close();
  }

  // 2. Saved tab on the launch PR: its remembered identity wins with zero routing reads.
  {
    const root = initRepo(t, "purr-route-launch-saved-");
    const base = commitFile(root, "file.txt", "line1\n", "base");
    const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
    const gh = fakeGitHub(t, { others: [hubot] });
    answerReviews(gh);
    answerRoutingByDefault(gh);
    answerRoutingAs(gh, octocat.login, { requestedReviewers: [octocat.login] });
    const started = await startPrServer(t, {
      repoDir: root,
      baseOid: base.oid,
      headOid: head.oid,
      commits: [{ oid: head.oid, headline: "head" }],
      gh,
      launch: true,
    });
    await gh.idle();
    const acting = await bodyOf<PrActingPayload>(await getActing(started.pr, hubot.userId));
    assert.equal(acting.identityKey, keyOf(hubot.userId));
    assert.equal(acting.notice, null);
    assert.deepEqual(routingReads(gh), [], "saved tab won without a routing read");
    await started.close();
  }
});

void test("a routed winner whose credential is dead is re-decided without new reads", async (t) => {
  const secrets = createInMemorySecretStore();
  const s = await startWith(t, "purr-route-dead-winner-", {
    secrets,
    others: [
      { ...hubot, source: "app" },
      { ...carol, source: "app" },
    ],
  });
  secrets.data.delete(`github.com:${hubot.userId}`);
  // Hubot is requested (ranks 1st), carol is assignee (ranks 2nd).
  answerRoutingAs(s.gh, octocat.login, {
    requestedReviewers: [hubot.login],
    assignees: [carol.login],
  });

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(
    acting.identityKey,
    keyOf(carol.userId),
    "re-decided to carol after hubot's credential failed",
  );
  assert.equal(acting.login, carol.login);
  assert.equal(acting.notice, null);
  assert.deepEqual(acting.choices, [
    wireIdentity({ userId: octocat.userId, login: octocat.login, color: "purple", label: null }),
  ]);
  assert.equal(routingReads(s.gh).length, 1, "no second routing read");
  assert.equal(permissionReads(s.gh).length, 0, "no permission read");

  // Second dead winner on PR 2: bound as is, then meets 4a's identity-signed-out with chip choices.
  const mona = { login: "mona", userId: "U_mona" };
  const secrets2 = createInMemorySecretStore();
  const s2 = await startWith(t, "purr-route-two-dead-winners-", {
    secrets: secrets2,
    others: [
      { ...hubot, source: "app" },
      { ...mona, source: "app" },
    ],
  });
  secrets2.data.delete(`github.com:${hubot.userId}`);
  secrets2.data.delete(`github.com:${mona.userId}`);
  answerRoutingAs(s2.gh, octocat.login, {
    requestedReviewers: [hubot.login],
    assignees: [mona.login],
  });

  const secondActing = await bodyOf<PrActingPayload>(await getActing(s2.pr));
  assert.equal(secondActing.identityKey, keyOf(mona.userId), "second dead winner bound as is");
  assert.deepEqual(secondActing.choices, [
    wireIdentity({ userId: octocat.userId, login: octocat.login, color: "purple", label: null }),
  ]);
  assert.equal(routingReads(s2.gh).length, 1);

  const sessionRes = await fetch(`${s2.pr}/session`, named(mona.userId));
  assert.equal(sessionRes.status, 409, await sessionRes.clone().text());
  assert.equal(await codeOf(sessionRes), "identity-signed-out");
});

void test("a remember that lands mid-route leaves no guess for the remembered identity", async (t) => {
  const s = await startWith(t, "purr-route-mid-remember-", { others: [hubot] });
  readyPr2(s.root, s.head.oid);
  const choicesOnDisk = fileIdentityChoices(
    join(storageRoot("state", "github.com"), IDENTITY_CHOICES_FILE),
  );

  // PR 1: routing will guess octocat ("default"); mid-route, octocat is remembered for the owner.
  const gate1 = s.gh.respondWhenGated(
    "PurrPullRequestRouting",
    JSON.stringify({
      data: {
        repository: {
          viewerPermission: "READ",
          pullRequest: {
            author: { login: "someone" },
            body: "",
            reviewRequests: { nodes: [] },
            assignees: { nodes: [] },
            latestReviews: { nodes: [] },
            participants: { nodes: [] },
            comments: { nodes: [] },
          },
        },
      },
    }),
    { as: octocat.login },
  );

  const asking1 = getActing(s.pr);
  const firstStep = await Promise.race([
    gate1.reached().then(() => "gated" as const),
    asking1.then(() => "unrouted" as const),
  ]);
  assert.equal(firstStep, "gated", "GET acting entered routing");
  assert.equal(choicesOnDisk.remember("octo", "smoke", "owner", octocat.userId), true);
  gate1.release();

  const acting1 = await bodyOf<PrActingPayload>(await asking1);
  assert.equal(acting1.identityKey, keyOf(octocat.userId));
  assert.equal(acting1.notice, null, "no guess left when the bound identity was remembered");

  // Forget the owner choice; on PR 2, remembering a DIFFERENT identity mid-route keeps the guess.
  choicesOnDisk.forget("octo", "smoke");
  const gate2 = s.gh.respondWhenGated(
    "PurrPullRequestRouting",
    JSON.stringify({
      data: {
        repository: {
          viewerPermission: "READ",
          pullRequest: {
            author: { login: "someone" },
            body: "",
            reviewRequests: { nodes: [] },
            assignees: { nodes: [] },
            latestReviews: { nodes: [] },
            participants: { nodes: [] },
            comments: { nodes: [] },
          },
        },
      },
    }),
    { as: octocat.login },
  );
  const asking2 = getActing(s.pr2);
  await gate2.reached();
  assert.equal(choicesOnDisk.remember("octo", "smoke", "repo", hubot.userId), true);
  gate2.release();

  const acting2 = await bodyOf<PrActingPayload>(await asking2);
  assert.equal(acting2.identityKey, keyOf(octocat.userId));
  assert.deepEqual(
    acting2.notice,
    { reason: "default", from: null },
    "remembering another identity mid-route keeps the guess on octocat",
  );
});

void test("after a server restart an acting read naming no identity routes again and the guess still asks", async (t) => {
  const prevState = process.env.PURR_STATE_DIR;
  const prevCache = process.env.PURR_CACHE_DIR;
  const root = initRepo(t, "purr-route-restart-guess-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const commits = [{ oid: head.oid, headline: "head" }];

  const gh1 = fakeGitHub(t, { others: [hubot] });
  answerReviews(gh1);
  answerRoutingByDefault(gh1);
  answerRoutingAs(gh1, octocat.login, { requestedReviewers: [] });
  const first = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits,
    gh: gh1,
  });
  const firstActing = await bodyOf<PrActingPayload>(await getActing(first.pr));
  assert.equal(firstActing.identityKey, keyOf(octocat.userId));
  assert.deepEqual(firstActing.notice, { reason: "default", from: null });
  assert.equal((await fetch(`${first.pr}/session`, named(octocat.userId))).status, 200);
  await gh1.idle();
  await first.close();

  const gh2 = fakeGitHub(t, { others: [hubot] });
  answerReviews(gh2);
  answerRoutingByDefault(gh2);
  answerRoutingAs(gh2, octocat.login, { requestedReviewers: [] });
  const second = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits,
    gh: gh2,
    stateDirectory: first.stateDirectory,
    cacheDirectory: first.cacheDirectory,
  });
  // Registered after both servers on purpose: `t.after` hooks run in registration order, and
  // the second server's own restore puts back the first server's directories, so this one,
  // running last, is what leaves the environment as the test found it.
  t.after(() => {
    if (prevState === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prevState;
    if (prevCache === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = prevCache;
  });

  // Per ruling R6, a tab whose cached acting answer has an unanswered guess omits X-Purr-Identity.
  const secondActing = await bodyOf<PrActingPayload>(await getActing(second.pr));
  assert.equal(routingReads(gh2).length, 1, "restarted server routed again");
  assert.equal(secondActing.identityKey, keyOf(octocat.userId));
  assert.deepEqual(secondActing.notice, { reason: "default", from: null });

  gh2.respondAlways("addComment(", addCommentAnswer);
  const held = await postComment(second.pr, octocat.userId, gh2.account.revision());
  assert.equal(held.status, 409, await held.clone().text());
  assert.equal(await codeOf(held), "identity-unanswered");
  assert.deepEqual(addCommentsOf(gh2), []);
});

void test("a named write on a PR its header-less read bound as the default routes first and is held", async (t) => {
  const s = await startWith(t, "purr-route-write-after-read-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [] });
  s.gh.respondAlways("addComment(", addCommentAnswer);

  // A restarted server (or a dropped guess): the guessed tab's reads name no identity, so the
  // first one binds the default as a fallback, with no routing and no notice.
  await fetch(`${s.pr}/session`);
  assert.deepEqual(s.hook.identityOf(s.ref), { userId: octocat.userId });
  assert.equal(routingReads(s.gh).length, 0);

  // Its write names the guessed identity: the PR routes first, and the guess holds it.
  const held = await postComment(s.pr, octocat.userId, s.gh.account.revision());
  assert.equal(held.status, 409, await held.clone().text());
  assert.equal(await codeOf(held), "identity-unanswered");
  assert.deepEqual(addCommentsOf(s.gh), []);
  assert.equal(routingReads(s.gh).length, 1);
  assert.deepEqual(s.hook.notice(s.ref), { reason: "default", from: null });

  // Once per PR: the acting read answers the same guess without routing again.
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.deepEqual(acting.notice, { reason: "default", from: null });
  assert.equal(routingReads(s.gh).length, 1);
});

void test("a read and a write sent together to a restarted server keep the guess", async (t) => {
  // A fresh server holds no binding, as a restarted one does.
  const s = await startWith(t, "purr-route-read-write-together-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [] });
  s.gh.respondAlways("addComment(", addCommentAnswer);

  const [, held] = await Promise.all([
    fetch(`${s.pr}/session`),
    postComment(s.pr, octocat.userId, s.gh.account.revision()),
  ]);
  assert.equal(held.status, 409, await held.clone().text());
  assert.equal(await codeOf(held), "identity-unanswered");
  assert.deepEqual(addCommentsOf(s.gh), []);
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.deepEqual(acting.notice, { reason: "default", from: null });
  assert.equal(routingReads(s.gh).length, 1);
});

void test("a named write routed to another identity is refused as identity-changed, never re-routed", async (t) => {
  const s = await startWith(t, "purr-route-write-elsewhere-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [hubot.login] });
  s.gh.respondAlways("addComment(", addCommentAnswer);

  const refused = await postComment(s.pr, octocat.userId, s.gh.account.revision());
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.equal(await codeOf(refused), "identity-changed");
  assert.deepEqual(addCommentsOf(s.gh), []);
  assert.deepEqual(s.hook.identityOf(s.ref), asHubot);
});

void test("Keep on an unbound PR after a restart lands", async (t) => {
  const s = await startWith(t, "purr-route-keep-unbound-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [] });

  // The tab still shows its guess and answers Keep, naming the guessed identity.
  const kept = await bodyOf<PrActingPayload>(
    await fetch(`${s.pr}/acting`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-purr-identity": keyOf(octocat.userId) },
      body: JSON.stringify({ identityKey: keyOf(octocat.userId) }),
    }),
  );
  assert.equal(kept.identityKey, keyOf(octocat.userId));
  assert.equal(kept.notice, null);
  assert.equal(routingReads(s.gh).length, 1, "the explicit answer went through routing once");
});

void test("with one identity a named write on a fallback binding posts without routing", async (t) => {
  const s = await startWith(t, "purr-route-one-identity-write-", {});
  s.gh.respondAlways("addComment(", addCommentAnswer);
  await fetch(`${s.pr}/session`);
  const posted = await postComment(s.pr, octocat.userId, s.gh.account.revision());
  assert.equal(posted.status, 200, await posted.clone().text());
  assert.equal(addCommentsOf(s.gh).length, 1);
  assert.equal(routingReads(s.gh).length, 0);
});

void test("a header-less content write on an unbound or fallback PR routes first and is held", async (t) => {
  const s = await startWith(t, "purr-route-headerless-content-write-", { others: [hubot] });
  readyPr2(s.root, s.head.oid);
  answerBuildAs(s.gh, 2, s.head.oid, octocat.login);
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [] });
  s.gh.respondAlways("addComment(", addCommentAnswer);
  s.gh.respondAlways(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { pullRequest: { id: "PR" } } } }),
  );

  const postHeaderlessComment = (pr: string): Promise<Response> =>
    fetch(`${pr}/review/conversation`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-purr-account": s.gh.account.revision(),
      },
      body: JSON.stringify({ body: "hello" }),
    });

  // Unbound PR: routes first, sets the guess notice, and holds the content write.
  const heldUnbound = await postHeaderlessComment(s.pr);
  assert.equal(heldUnbound.status, 409, await heldUnbound.clone().text());
  assert.equal(await codeOf(heldUnbound), "identity-unanswered");
  assert.deepEqual(addCommentsOf(s.gh), []);
  assert.equal(routingReads(s.gh).length, 1);
  assert.deepEqual(s.hook.notice(s.ref), { reason: "default", from: null });

  // PR 2: a non-content header-less write binds the fallback without routing.
  const reviewed = await fetch(`${s.pr2}/reviewed`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.gh.account.revision(),
    },
    body: JSON.stringify({
      path: "file.txt",
      commit: "head",
      reviewed: true,
      expectedHead: s.head.oid,
      mode: "shown",
    }),
  });
  assert.equal(reviewed.status, 200, await reviewed.clone().text());
  assert.equal(routingReads(s.gh).length, 1, "non-content header-less write did not route");
  assert.equal(s.hook.notice(ref2), null);

  // A header-less content write on that fallback PR routes first and is held too.
  const heldFallback = await postHeaderlessComment(s.pr2);
  assert.equal(heldFallback.status, 409, await heldFallback.clone().text());
  assert.equal(await codeOf(heldFallback), "identity-unanswered");
  assert.deepEqual(addCommentsOf(s.gh), []);
  assert.equal(routingReads(s.gh).length, 2);
  assert.deepEqual(s.hook.notice(ref2), { reason: "default", from: null });
});

void test("with one identity a header-less content write on an unbound PR posts without routing", async (t) => {
  const s = await startWith(t, "purr-route-one-identity-headerless-write-", {});
  s.gh.respondAlways("addComment(", addCommentAnswer);

  const posted = await fetch(`${s.pr}/review/conversation`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.gh.account.revision(),
    },
    body: JSON.stringify({ body: "hello" }),
  });
  assert.equal(posted.status, 200, await posted.clone().text());
  assert.equal(addCommentsOf(s.gh).length, 1);
  assert.equal(routingReads(s.gh).length, 0);
  assert.deepEqual(s.choicesCalls, []);
});

void test("via on GET acting validates header-safe ids and opens the choices store once", async (t) => {
  const badStored = { login: "bad", userId: "U bad" };
  const s = await startWith(t, "purr-route-via-", { others: [hubot, badStored] });
  readyPr2(s.root, s.head.oid);
  const pr3 = siblingPrUrl(s.pr, 3);
  readyPr(s.root, s.head.oid, 3);
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [octocat.login] });

  // Valid ?via= decides at step 3 with no GitHub routing read.
  const viaHubot = await bodyOf<PrActingPayload>(
    await getActing(s.pr, undefined, `?via=${keyOf(hubot.userId)}`),
  );
  assert.equal(viaHubot.identityKey, keyOf(hubot.userId));
  assert.equal(viaHubot.notice, null);
  assert.deepEqual(routingReads(s.gh), []);

  // Non-header-safe ?via= (even matching a stored candidate id) is ignored at entry; routing runs.
  const badVia = await bodyOf<PrActingPayload>(
    await getActing(s.pr2, undefined, `?via=${encodeURIComponent(keyOf(badStored.userId))}`),
  );
  assert.equal(badVia.identityKey, keyOf(octocat.userId));
  assert.equal(routingReads(s.gh).length, 1);

  // ?via= on a non-acting route is ignored.
  assert.equal((await fetch(`${pr3}/session?via=${keyOf(hubot.userId)}`)).status, 200);
  assert.deepEqual(s.hook.identityOf(ref2), { userId: octocat.userId });
  assert.deepEqual(s.hook.identityOf(prRef(3)), { userId: octocat.userId });

  // The choices factory was opened once lazily and reused across both routed PRs.
  assert.deepEqual(
    s.choicesCalls.filter((c) => c === "open"),
    ["open"],
    "identityChoices factory opened once and kept",
  );
});
