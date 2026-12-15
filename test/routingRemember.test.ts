// Remember and forget through the acting route (PR 4b, Task 9; spec §7, §8.2): an explicit
// answer (`PUT …/acting` with `remember`) remembers an identity for the PR's repo or owner,
// and the next new PR in scope routes by it; `DELETE …/acting/remembered` forgets it. Open
// tabs never move: a remember clears the guess of in-scope tabs already bound to the chosen
// identity, and drops in-scope bindings with an unanswered guess that no window shows, so
// reopening them follows the new choice. One identity reads and writes no choices file.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prApiPath, type PrActingPayload } from "@purr/api-types";
import { fileIdentityChoices, IDENTITY_CHOICES_FILE } from "../src/identityChoices.ts";
import { storageRoot } from "../src/hostStorage.ts";
import type { PrRef } from "../src/sessions.ts";
import type { FakeGitHub } from "./helpers/fakeGitHub.ts";
import { createInMemorySecretStore } from "./helpers/accountFakes.ts";
import {
  answerBuildAs,
  answerPermissionAs,
  answerRoutingAs,
  asHubot,
  eventually,
  hubot,
  moveDefault,
  queryOf,
  routingAnswer,
  startSingleIdentity,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { openEvents, type SseClient } from "./helpers/sseClient.ts";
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

const getActing = (pr: string, userId?: string): Promise<Response> =>
  fetch(`${pr}/acting`, userId === undefined ? {} : named(userId));

const putActing = (pr: string, body: Record<string, unknown>): Promise<Response> =>
  fetch(`${pr}/acting`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** Forgets the choice the tab shows (`{ scope, userId }`, sent by identity key), naming `as` when given. */
const forgetActing = (
  pr: string,
  shown: { scope: string; userId: string },
  as?: string,
): Promise<Response> =>
  fetch(`${pr}/acting/remembered`, {
    method: "DELETE",
    headers: {
      "content-type": "application/json",
      ...(as ? { "x-purr-identity": keyOf(as) } : {}),
    },
    body: JSON.stringify({ scope: shown.scope, identityKey: keyOf(shown.userId) }),
  });

const routingReads = (gh: FakeGitHub) =>
  gh.requests().filter((r) => queryOf(r).includes("PurrPullRequestRouting"));

const refOf = (owner: string, repo: string, number: number): PrRef => ({ owner, repo, number });

const addCommentAnswer = JSON.stringify({
  data: { addComment: { commentEdge: { node: { id: "C1" } } } },
});

const addComments = (gh: FakeGitHub) =>
  gh.requests().filter((r) => queryOf(r).includes("addComment("));

/** The PR's API base on the same server as `pr` (octo/smoke#1). */
const prUrl = (pr: string, ref: PrRef): string =>
  `${new URL(pr).origin}${prApiPath(locatedEvent(ref))}`;

/** The `pr-acting` events that name `ref`. */
const actingEventsFor = (events: SseClient, ref: PrRef) =>
  events.events.filter(
    (e) => e.name === "pr-acting" && JSON.stringify(e.data) === JSON.stringify(locatedEvent(ref)),
  );

/** Window `window` shows a tab for each of `refs` (`PUT /api/presence`). */
const showTabs = async (pr: string, window: string, seq: number, refs: PrRef[]): Promise<void> => {
  const res = await fetch(`${new URL(pr).origin}/api/presence`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      window,
      seq,
      prs: refs.map((r) => locatedEvent(r).locator),
    }),
  });
  assert.equal(res.status, 200, await res.clone().text());
};

const choicesPath = (): string => join(storageRoot("state", "github.com"), IDENTITY_CHOICES_FILE);

const choicesOnDisk = () => fileIdentityChoices(choicesPath());

/** Every routing read as octocat: nobody involved, octocat may write: a write-access guess. */
const octocatGuesses = (gh: FakeGitHub): void => {
  answerRoutingAs(gh, octocat.login, { requestedReviewers: [], permission: "WRITE" });
};

/** Stored: octocat (active) and hubot (not live); PR 1 opened by a new tab as an octocat guess. */
const startGuessed = async (t: TestContext, prefix: string) => {
  const s = await startWith(t, prefix, { others: [hubot] });
  octocatGuesses(s.gh);
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.deepEqual(acting.notice, { reason: "write-access", from: null });
  assert.equal(acting.remembered, null, "two identities: the answer says no choice applies");
  return s;
};

const readyPr = (root: string, headOid: string, number: number): void => {
  execFileSync("git", ["-C", root, "push", "-qf", "origin", `${headOid}:refs/pull/${number}/head`]);
  writeStateFile(storageRoot("state", "github.com"), "octo/smoke", number, {
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: root,
  });
};

// Remembering ------------------------------------------------------------------------------

void test("Keep with remember repo writes the choice and the next new PR of that repo routes by it", async (t) => {
  const s = await startGuessed(t, "purr-remember-keep-repo-");

  const kept = await bodyOf<PrActingPayload>(
    await putActing(s.pr, { identityKey: keyOf(octocat.userId), remember: "repo" }),
  );
  assert.equal(kept.identityKey, keyOf(octocat.userId));
  assert.equal(kept.notice, null);
  assert.deepEqual(
    kept.remembered,
    wireIdentity({ scope: "repo", userId: octocat.userId, login: "octocat" }),
  );
  assert.equal(kept.rememberRefused, undefined);
  assert.deepEqual(choicesOnDisk().lookup("octo", "smoke"), {
    scope: "repo",
    userId: octocat.userId,
  });

  // Without the choice, routing would pick hubot (the requested reviewer).
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [hubot.login] });
  const readsBefore = routingReads(s.gh).length;
  const next = await bodyOf<PrActingPayload>(
    await getActing(prUrl(s.pr, refOf("octo", "smoke", 5))),
  );
  assert.equal(next.identityKey, keyOf(octocat.userId));
  assert.equal(next.notice, null, "a remembered choice is no guess");
  assert.deepEqual(
    next.remembered,
    wireIdentity({ scope: "repo", userId: octocat.userId, login: "octocat" }),
  );
  assert.equal(routingReads(s.gh).length, readsBefore, "decided with no routing read");
});

void test("remember owner applies to another repo of the owner", async (t) => {
  const s = await startGuessed(t, "purr-remember-owner-");

  const switched = await bodyOf<PrActingPayload>(
    await putActing(s.pr, { identityKey: keyOf(hubot.userId), remember: "owner" }),
  );
  assert.equal(switched.identityKey, keyOf(hubot.userId));
  assert.equal(switched.notice, null);
  assert.deepEqual(
    switched.remembered,
    wireIdentity({ scope: "owner", userId: hubot.userId, login: "hubot" }),
  );

  const readsBefore = routingReads(s.gh).length;
  const other = await bodyOf<PrActingPayload>(
    await getActing(prUrl(s.pr, refOf("octo", "other", 1))),
  );
  assert.equal(other.identityKey, keyOf(hubot.userId));
  assert.equal(other.notice, null);
  assert.deepEqual(
    other.remembered,
    wireIdentity({ scope: "owner", userId: hubot.userId, login: "hubot" }),
  );
  assert.equal(routingReads(s.gh).length, readsBefore);

  // Another owner's repo is not in scope: routing runs as before.
  const elsewhere = await bodyOf<PrActingPayload>(
    await getActing(prUrl(s.pr, refOf("elsewhere", "app", 1))),
  );
  assert.equal(elsewhere.identityKey, keyOf(octocat.userId));
  assert.equal(elsewhere.remembered, null);
  assert.equal(routingReads(s.gh).length, readsBefore + 1);
});

void test("a repo choice outranks an owner choice", async (t) => {
  const s = await startGuessed(t, "purr-remember-precedence-");
  await bodyOf<PrActingPayload>(
    await putActing(s.pr, { identityKey: keyOf(hubot.userId), remember: "owner" }),
  );

  // PR 3 opens by the owner choice; its tab then answers octocat for the repo.
  const pr3 = prUrl(s.pr, refOf("octo", "smoke", 3));
  assert.equal(
    (await bodyOf<PrActingPayload>(await getActing(pr3))).identityKey,
    keyOf(hubot.userId),
  );
  const answered = await bodyOf<PrActingPayload>(
    await putActing(pr3, { identityKey: keyOf(octocat.userId), remember: "repo" }),
  );
  assert.equal(answered.identityKey, keyOf(octocat.userId));
  assert.deepEqual(
    answered.remembered,
    wireIdentity({
      scope: "repo",
      userId: octocat.userId,
      login: "octocat",
    }),
  );

  const pr4 = await bodyOf<PrActingPayload>(
    await getActing(prUrl(s.pr, refOf("octo", "smoke", 4))),
  );
  assert.equal(pr4.identityKey, keyOf(octocat.userId), "the repo's choice");
  const other = await bodyOf<PrActingPayload>(
    await getActing(prUrl(s.pr, refOf("octo", "other", 1))),
  );
  assert.equal(
    other.identityKey,
    keyOf(hubot.userId),
    "the owner's choice, for the owner's other repos",
  );
});

void test("a refused switch remembers nothing", async (t) => {
  const secrets = createInMemorySecretStore();
  const s = await startWith(t, "purr-remember-refused-", {
    secrets,
    others: [{ ...hubot, source: "app" }, carol],
  });
  secrets.data.delete(`github.com:${hubot.userId}`);
  assert.equal(
    (await bodyOf<PrActingPayload>(await getActing(s.pr))).identityKey,
    keyOf(octocat.userId),
  );

  const res = await putActing(s.pr, { identityKey: keyOf(hubot.userId), remember: "repo" });
  assert.equal(res.status, 400, await res.clone().text());
  assert.equal(await codeOf(res), "identity-not-signed-in");
  assert.deepEqual(s.hook.identityOf(s.ref), { userId: octocat.userId });
  assert.ok(!s.choicesCalls.includes("remember"), "no write was attempted");
  assert.equal(choicesOnDisk().lookup("octo", "smoke"), null);
});

void test("remembering clears the guess of other open tabs in scope bound to that identity and moves none", async (t) => {
  const s = await startWith(t, "purr-remember-clears-", { others: [hubot] });
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  const ref1 = refOf("octo", "smoke", 1);
  const ref3 = refOf("octo", "smoke", 3);
  const ref4 = refOf("octo", "smoke", 4);
  const ref5 = refOf("octo", "smoke", 5);
  const other = refOf("octo", "other", 1);
  const otherClosed = refOf("octo", "other", 2);

  // PR 4: only hubot may write, so routing guesses hubot. Its tab is open.
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [], permission: "READ" });
  answerPermissionAs(s.gh, hubot.login, "WRITE");
  const guessedHubot = await bodyOf<PrActingPayload>(await getActing(prUrl(s.pr, ref4)));
  assert.equal(guessedHubot.identityKey, keyOf(hubot.userId));
  assert.deepEqual(guessedHubot.notice, { reason: "write-access", from: null });

  // PRs 1 and 3 of octo/smoke and octo/other#1: only octocat may write, an octocat guess each.
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [], permission: "WRITE" });
  answerPermissionAs(s.gh, hubot.login, "READ");
  for (const ref of [ref1, ref3, other]) {
    const acting = await bodyOf<PrActingPayload>(await getActing(prUrl(s.pr, ref)));
    assert.equal(acting.identityKey, keyOf(octocat.userId));
    assert.deepEqual(acting.notice, { reason: "write-access", from: null });
  }
  // PR 5: a tab restored as hubot, nothing to answer.
  assert.equal(
    (await bodyOf<PrActingPayload>(await getActing(prUrl(s.pr, ref5), hubot.userId))).identityKey,
    keyOf(hubot.userId),
  );
  await showTabs(s.pr, "w1", 1, [ref1, ref3, ref4, ref5, other]);
  // A tab of another repo opened and closed with no presence since: still bound (S4-05).
  const closed = await bodyOf<PrActingPayload>(await getActing(prUrl(s.pr, otherClosed)));
  assert.equal(closed.identityKey, keyOf(octocat.userId));
  assert.deepEqual(closed.notice, { reason: "write-access", from: null });
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());

  await bodyOf<PrActingPayload>(
    await putActing(s.pr, { identityKey: keyOf(octocat.userId), remember: "repo" }),
  );

  // PR 3, bound to the remembered identity: its guess is answered (in the background), and its
  // tabs are told. Every other bound PR of the repo re-reads once it has settled.
  await eventually(() => s.hook.notice(ref3) === null, "PR 3's guess answered");
  await eventually(
    () => [ref3, ref4, ref5].every((ref) => actingEventsFor(events, ref).length > 0),
    "the repo's PRs re-read",
  );
  // Nothing moved: PR 4 keeps hubot and its open question; octo/other is out of the repo scope.
  assert.deepEqual(s.hook.identityOf(ref3), { userId: octocat.userId });
  assert.deepEqual(s.hook.identityOf(ref4), asHubot);
  assert.deepEqual(s.hook.notice(ref4), { reason: "write-access", from: null });
  assert.deepEqual(s.hook.identityOf(ref5), asHubot);
  assert.equal(s.hook.notice(ref5), null);
  assert.deepEqual(s.hook.identityOf(other), { userId: octocat.userId });
  assert.deepEqual(s.hook.notice(other), { reason: "write-access", from: null });
  // A closed guessed tab of another repo is out of scope: kept, its guess still asked.
  assert.deepEqual(s.hook.identityOf(otherClosed), { userId: octocat.userId });
  assert.deepEqual(s.hook.notice(otherClosed), { reason: "write-access", from: null });
});

void test("a closed tab with an unanswered guess reopens by the remembered choice", async (t) => {
  const s = await startGuessed(t, "purr-remember-closed-");
  const ref3 = refOf("octo", "smoke", 3);
  const pr3 = prUrl(s.pr, ref3);
  readyPr(s.root, s.head.oid, 3);
  assert.deepEqual((await bodyOf<PrActingPayload>(await getActing(pr3))).notice, {
    reason: "write-access",
    from: null,
  });
  // PR 3's session is open (a header-less read keeps its binding), then its tab closes.
  answerBuildAs(s.gh, 3, s.head.oid, octocat.login);
  assert.equal((await fetch(`${pr3}/session`)).status, 200);
  assert.ok(s.sessions.peekEntry(ref3), "PR 3's session is open");
  await showTabs(s.pr, "w1", 1, [s.ref]);
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());

  await bodyOf<PrActingPayload>(
    await putActing(s.pr, { identityKey: keyOf(hubot.userId), remember: "repo" }),
  );

  // Its binding is dropped with its per-PR state, and any client holding its answer re-reads.
  await eventually(() => s.hook.identityOf(ref3) === undefined, "PR 3 dropped");
  assert.equal(s.sessions.peekEntry(ref3), undefined, "PR 3 left its recorded context");
  await eventually(() => actingEventsFor(events, ref3).length > 0, "PR 3's pr-acting");

  const readsBefore = routingReads(s.gh).length;
  const reopened = await bodyOf<PrActingPayload>(await getActing(pr3));
  assert.equal(reopened.identityKey, keyOf(hubot.userId));
  assert.equal(reopened.notice, null);
  assert.equal(routingReads(s.gh).length, readsBefore, "the remembered choice decides");
});

void test("forget removes the remembered choice and the acting answer shows none", async (t) => {
  const s = await startGuessed(t, "purr-remember-forget-");
  const ref3 = refOf("octo", "smoke", 3);
  const other = refOf("octo", "other", 1);
  // PR 3 is guessed as octocat while its tab is open.
  assert.deepEqual((await bodyOf<PrActingPayload>(await getActing(prUrl(s.pr, ref3)))).notice, {
    reason: "write-access",
    from: null,
  });
  await showTabs(s.pr, "w1", 1, [s.ref, ref3]);
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());
  await bodyOf<PrActingPayload>(
    await putActing(s.pr, { identityKey: keyOf(hubot.userId), remember: "owner" }),
  );
  await eventually(() => actingEventsFor(events, ref3).length > 0, "PR 3 settled");
  assert.deepEqual(s.hook.identityOf(ref3), { userId: octocat.userId }, "an open tab never moves");
  const otherActing = await bodyOf<PrActingPayload>(await getActing(prUrl(s.pr, other)));
  assert.equal(otherActing.identityKey, keyOf(hubot.userId));
  // PR 3's tab closes; octo/other's stays open. Shown nowhere, with no session, PR 3's guessed
  // binding is evicted at that presence (S4-05), and its clients re-read.
  events.events.length = 0;
  await showTabs(s.pr, "w1", 2, [s.ref, other]);
  await eventually(() => s.hook.identityOf(ref3) === undefined, "PR 3 evicted");

  const forgotten = await bodyOf<PrActingPayload>(
    await forgetActing(s.pr, { scope: "owner", userId: hubot.userId }),
  );
  assert.equal(forgotten.identityKey, keyOf(hubot.userId), "the tab keeps its identity");
  assert.equal(forgotten.remembered, null);
  assert.equal(choicesOnDisk().lookup("octo", "smoke"), null);
  assert.equal(
    (await bodyOf<PrActingPayload>(await getActing(prUrl(s.pr, other)))).remembered,
    null,
  );
  // Every bound PR in the owner's scope re-reads; the closed guessed PR 3 is gone.
  await eventually(() => actingEventsFor(events, other).length > 0, "octo/other's pr-acting");
  await eventually(() => actingEventsFor(events, ref3).length > 0, "PR 3's pr-acting");
  await eventually(() => s.hook.identityOf(ref3) === undefined, "PR 3 dropped");
  assert.deepEqual(s.hook.identityOf(other), asHubot, "an open tab never moves");

  // The next new PR routes as if nothing were remembered: an octocat guess.
  const next = await bodyOf<PrActingPayload>(
    await getActing(prUrl(s.pr, refOf("octo", "smoke", 6))),
  );
  assert.equal(next.identityKey, keyOf(octocat.userId));
  assert.deepEqual(next.notice, { reason: "write-access", from: null });
});

void test("a dropped guess's tab reading then writing as its guess is held, not posted", async (t) => {
  const s = await startGuessed(t, "purr-remember-dropped-write-");
  const ref3 = refOf("octo", "smoke", 3);
  const pr3 = prUrl(s.pr, ref3);
  assert.deepEqual((await bodyOf<PrActingPayload>(await getActing(pr3))).notice, {
    reason: "write-access",
    from: null,
  });
  await showTabs(s.pr, "w1", 1, [s.ref, ref3]);
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());
  await bodyOf<PrActingPayload>(
    await putActing(s.pr, { identityKey: keyOf(hubot.userId), remember: "repo" }),
  );
  await eventually(() => actingEventsFor(events, ref3).length > 0, "PR 3 settled");
  // PR 3's tab stops showing (its window's stream is down), then the choice is forgotten.
  await showTabs(s.pr, "w1", 2, [s.ref]);
  await bodyOf<PrActingPayload>(await forgetActing(s.pr, { scope: "repo", userId: hubot.userId }));
  await eventually(() => s.hook.identityOf(ref3) === undefined, "PR 3 dropped");

  // The tab still holds its guess: its read names no identity, its write names octocat.
  await fetch(`${pr3}/session`);
  const readsBefore = routingReads(s.gh).length;
  s.gh.respondAlways("addComment(", addCommentAnswer);
  const held = await fetch(`${pr3}/review/conversation`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.gh.account.revision(),
      "x-purr-identity": keyOf(octocat.userId),
    },
    body: JSON.stringify({ body: "hello" }),
  });
  assert.equal(held.status, 409, await held.clone().text());
  assert.equal(await codeOf(held), "identity-unanswered");
  assert.deepEqual(addComments(s.gh), []);
  assert.equal(routingReads(s.gh).length, readsBefore + 1, "the write routed PR 3 first");
});

void test("the acting answer carries no remembered choice and touches no file with one identity", async (t) => {
  const s = await startSingleIdentity(t, "purr-remember-single-");
  // A choices file left by an earlier two-identity period.
  const path = join(s.stateDirectory, IDENTITY_CHOICES_FILE);
  assert.equal(fileIdentityChoices(path).remember("octo", "smoke", "repo", "U_octocat"), true);
  const before = readFileSync(path, "utf8");

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(acting.identityKey, keyOf("U_octocat"));
  assert.ok(!("remembered" in acting), "the answer is as it was before choices existed");
  const kept = await bodyOf<PrActingPayload>(
    await putActing(s.pr, { identityKey: keyOf("U_octocat"), remember: "repo" }),
  );
  assert.ok(!("remembered" in kept));
  assert.ok(!("rememberRefused" in kept));
  const forgotten = await bodyOf<PrActingPayload>(
    await forgetActing(s.pr, { scope: "repo", userId: "U_octocat" }),
  );
  assert.ok(!("remembered" in forgotten));

  assert.deepEqual(s.choicesCalls, [], "the remembered choices were used");
  assert.deepEqual(s.choicesFsCalls, [], "the choices file was touched on disk");
  assert.equal(readFileSync(path, "utf8"), before);
});

void test("an invalid remember is a 400 and nothing moves", async (t) => {
  const s = await startGuessed(t, "purr-remember-invalid-");
  for (const remember of ["everything", 1, null]) {
    const res = await putActing(s.pr, { identityKey: keyOf(hubot.userId), remember });
    assert.equal(res.status, 400, await res.clone().text());
  }
  assert.deepEqual(s.hook.identityOf(s.ref), { userId: octocat.userId });
  assert.deepEqual(s.hook.notice(s.ref), { reason: "write-access", from: null });
  assert.ok(!s.choicesCalls.includes("remember"));
  assert.equal(choicesOnDisk().lookup("octo", "smoke"), null);
});

void test("a newer choices file is not overwritten and the switch still lands", async (t) => {
  const s = await startWith(t, "purr-remember-newer-", { others: [hubot] });
  const newer = `${JSON.stringify({ version: 2, repos: { "octo/smoke": "U_x" }, owners: {} })}\n`;
  mkdirSync(join(storageRoot("state", "github.com")), { recursive: true });
  writeFileSync(choicesPath(), newer);
  octocatGuesses(s.gh);
  assert.equal(
    (await bodyOf<PrActingPayload>(await getActing(s.pr))).identityKey,
    keyOf(octocat.userId),
  );

  const res = await putActing(s.pr, { identityKey: keyOf(hubot.userId), remember: "repo" });
  assert.equal(res.status, 200, await res.clone().text());
  const switched = await bodyOf<PrActingPayload>(res);
  assert.equal(switched.identityKey, keyOf(hubot.userId), "the switch landed");
  assert.equal(switched.notice, null);
  assert.equal(switched.remembered, null);
  assert.equal(switched.rememberRefused, true);
  assert.deepEqual(s.hook.identityOf(s.ref), asHubot);
  assert.equal(readFileSync(choicesPath(), "utf8"), newer, "the newer file is untouched");
});

void test("a dropped binding tells clients to re-read", async (t) => {
  const s = await startGuessed(t, "purr-remember-dropped-");
  const ref3 = refOf("octo", "smoke", 3);
  // The window shows PR 1 only, before PR 3 is bound: no later presence evicts PR 3 (S4-05).
  await showTabs(s.pr, "w1", 1, [s.ref]);
  assert.deepEqual((await bodyOf<PrActingPayload>(await getActing(prUrl(s.pr, ref3)))).notice, {
    reason: "write-access",
    from: null,
  });
  // The default becomes monalisa: PRs 1 and 3, bound to octocat, leave the default's record.
  // Their bindings and guesses stay, with no record: nothing for a drop to leave.
  await moveDefault(s.gh, "monalisa");
  await eventually(() => s.hook.servedBy(ref3) === null, "PR 3 left the default");
  assert.deepEqual(s.hook.notice(ref3), { reason: "write-access", from: null });
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());

  await bodyOf<PrActingPayload>(
    await putActing(s.pr, { identityKey: keyOf(hubot.userId), remember: "repo" }),
  );

  await eventually(() => s.hook.identityOf(ref3) === undefined, "the closed guessed PR dropped");
  await eventually(() => actingEventsFor(events, ref3).length > 0, "PR 3's pr-acting");
});

void test("a choice remembered for a removed identity is not shown", async (t) => {
  const s = await startWith(t, "purr-remember-removed-", { others: [hubot, carol] });
  assert.equal(choicesOnDisk().remember("octo", "smoke", "owner", hubot.userId), true);
  const before = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.equal(before.identityKey, keyOf(octocat.userId), "a restored tab keeps its identity");
  assert.deepEqual(
    before.remembered,
    wireIdentity({ scope: "owner", userId: hubot.userId, login: "hubot" }),
  );

  await s.gh.account.removeIdentity(hubot.userId);
  const after = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.deepEqual(after.choices, [
    wireIdentity({ userId: carol.userId, login: carol.login, color: "pink", label: null }),
  ]);
  assert.equal(after.remembered, null, "the entry is kept on disk and ignored");
  assert.deepEqual(choicesOnDisk().lookup("octo", "smoke"), {
    scope: "owner",
    userId: hubot.userId,
  });
});

void test("an owner remember answers no guess where a repo choice outranks it", async (t) => {
  const s = await startGuessed(t, "purr-remember-outranked-");
  const ref3 = refOf("octo", "smoke", 3);
  const other = refOf("octo", "other", 1);
  // PR 3 is guessed as octocat, its tab open; then hubot is remembered for octo/smoke.
  assert.deepEqual((await bodyOf<PrActingPayload>(await getActing(prUrl(s.pr, ref3)))).notice, {
    reason: "write-access",
    from: null,
  });
  await showTabs(s.pr, "w1", 1, [s.ref, ref3, other]);
  assert.equal(choicesOnDisk().remember("octo", "smoke", "repo", hubot.userId), true);
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());

  // octo/other's tab keeps octocat for the whole owner.
  assert.equal(
    (await bodyOf<PrActingPayload>(await getActing(prUrl(s.pr, other)))).identityKey,
    keyOf(octocat.userId),
  );
  await bodyOf<PrActingPayload>(
    await putActing(prUrl(s.pr, other), { identityKey: keyOf(octocat.userId), remember: "owner" }),
  );

  // octo/smoke's choice is still hubot's: PR 3's guess stays asked, so no write posts unasked.
  await eventually(() => actingEventsFor(events, ref3).length > 0, "PR 3 settled");
  assert.deepEqual(s.hook.notice(ref3), { reason: "write-access", from: null });
  assert.deepEqual(s.hook.notice(s.ref), { reason: "write-access", from: null });
});

void test("forgetting a repo choice answers the guesses its owner choice now covers", async (t) => {
  const s = await startGuessed(t, "purr-remember-revealed-");
  const ref3 = refOf("octo", "smoke", 3);
  assert.deepEqual((await bodyOf<PrActingPayload>(await getActing(prUrl(s.pr, ref3)))).notice, {
    reason: "write-access",
    from: null,
  });
  await showTabs(s.pr, "w1", 1, [s.ref, ref3]);
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());
  // PR 1 answers hubot for the repo; PR 3 (octocat, open) keeps its guess.
  await bodyOf<PrActingPayload>(
    await putActing(s.pr, { identityKey: keyOf(hubot.userId), remember: "repo" }),
  );
  await eventually(() => actingEventsFor(events, ref3).length > 0, "PR 3 settled");
  assert.deepEqual(s.hook.notice(ref3), { reason: "write-access", from: null });
  // Octocat is remembered for the owner (another window); PR 1's tab forgets the repo's choice.
  assert.equal(choicesOnDisk().remember("octo", "smoke", "owner", octocat.userId), true);
  events.events.length = 0;

  const forgotten = await bodyOf<PrActingPayload>(
    await forgetActing(s.pr, { scope: "repo", userId: hubot.userId }),
  );
  assert.deepEqual(
    forgotten.remembered,
    wireIdentity({
      scope: "owner",
      userId: octocat.userId,
      login: octocat.login,
    }),
  );
  // PR 3 is bound to the identity the owner's choice names now: its guess is answered.
  await eventually(() => s.hook.notice(ref3) === null, "PR 3's guess answered");
  assert.deepEqual(s.hook.identityOf(ref3), { userId: octocat.userId });
});

void test("a stale tab's forget is refused and removes nothing", async (t) => {
  const s = await startGuessed(t, "purr-remember-stale-forget-");
  await bodyOf<PrActingPayload>(
    await putActing(s.pr, { identityKey: keyOf(hubot.userId), remember: "repo" }),
  );
  const stored = { scope: "repo", userId: hubot.userId };

  // A tab still acting as octocat (another window switched it).
  const changed = await forgetActing(s.pr, stored, octocat.userId);
  assert.equal(changed.status, 409, await changed.clone().text());
  assert.equal(await codeOf(changed), "identity-changed");
  // A tab showing another choice than the one remembered now.
  for (const shown of [
    { scope: "owner", userId: hubot.userId },
    { scope: "repo", userId: octocat.userId },
  ]) {
    const res = await forgetActing(s.pr, shown, hubot.userId);
    assert.equal(res.status, 409, await res.clone().text());
    assert.equal(await codeOf(res), "remembered-changed");
  }
  const malformed = await forgetActing(s.pr, { scope: "all", userId: hubot.userId });
  assert.equal(malformed.status, 400, await malformed.clone().text());
  assert.deepEqual(choicesOnDisk().lookup("octo", "smoke"), stored);

  // The choice it shows is forgotten.
  await bodyOf<PrActingPayload>(await forgetActing(s.pr, stored, hubot.userId));
  assert.equal(choicesOnDisk().lookup("octo", "smoke"), null);
});

void test("a choices write that fails keeps the answer's remembered choice and says so", async (t) => {
  const s = await startWith(
    t,
    "purr-remember-write-fails-",
    { others: [hubot] },
    {
      wrapChoices: (choices) => ({
        ...choices,
        remember: () => {
          throw new Error("EACCES: permission denied");
        },
      }),
    },
  );
  assert.equal(choicesOnDisk().remember("octo", "smoke", "owner", octocat.userId), true);
  const opened = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.equal(opened.identityKey, keyOf(octocat.userId));

  const res = await putActing(s.pr, { identityKey: keyOf(hubot.userId), remember: "repo" });
  assert.equal(res.status, 200, await res.clone().text());
  const switched = await bodyOf<PrActingPayload>(res);
  assert.equal(switched.identityKey, keyOf(hubot.userId), "the switch landed");
  assert.deepEqual(
    switched.remembered,
    wireIdentity({
      scope: "owner",
      userId: octocat.userId,
      login: octocat.login,
    }),
  );
  assert.equal(switched.rememberRefused, true);
});

void test("a remember answers without waiting for another tab's routing", async (t) => {
  const s = await startGuessed(t, "purr-remember-background-");
  const ref3 = refOf("octo", "smoke", 3);
  const pr3 = prUrl(s.pr, ref3);
  // PR 3 is bound (a header-less read: the default, provisionally); its tab's first acting read
  // then routes it, and that routing read waits on GitHub.
  assert.equal((await fetch(`${pr3}/merge`)).status, 200);
  assert.deepEqual(s.hook.identityOf(ref3), { userId: octocat.userId });
  const gate = s.gh.respondWhenGated(
    "PurrPullRequestRouting",
    routingAnswer({ requestedReviewers: [], permission: "WRITE" }),
    { as: octocat.login },
  );
  const asking = getActing(pr3);
  await gate.reached();
  await showTabs(s.pr, "w1", 1, [s.ref, ref3]);

  const answered = await Promise.race([
    putActing(s.pr, { identityKey: keyOf(hubot.userId), remember: "repo" }).then(
      () => "answered" as const,
    ),
    new Promise<"waited">((resolve) => setTimeout(() => resolve("waited"), 2_000)),
  ]);
  assert.equal(answered, "answered", "the answer did not wait on PR 3's flight");
  gate.release();
  assert.equal((await bodyOf<PrActingPayload>(await asking)).identityKey, keyOf(octocat.userId));
});
