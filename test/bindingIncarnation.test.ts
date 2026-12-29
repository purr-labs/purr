// A PR binding's incarnation: what a scoped read checks so it knows the binding it started under
// still stands. Reading it binds nothing; a new user or serving context, an eviction, a drop, or
// its context no longer serving its user ends one, and none is ever given again, even by a
// later process.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createSessionBindings, type SessionIdentity } from "../src/identityContexts.ts";
import { withoutIdentity } from "../src/account/settings.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";

const hubot = { login: "hubot", userId: "U_hubot" };
const asHubot: SessionIdentity = { userId: hubot.userId };
const ref = { owner: "octo", repo: "smoke", number: 1 };

void test("reading a PR's incarnation binds nothing", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const bindings = createSessionBindings(gh.identities, { leave: () => {} });
  assert.equal(bindings.incarnationOf(ref), null);
  assert.deepEqual(bindings.boundRefs(), []);
  assert.equal(bindings.identityOf(ref), undefined);
  assert.equal(bindings.servedBy(ref), null);
});

void test("an incarnation lasts while its user and context do, and is never given again", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  let shown = true;
  const bindings = createSessionBindings(gh.identities, {
    leave: () => {},
    shown: () => shown,
    sessionKeys: () => new Set(),
  });
  const ctx = await bindings.resolve(ref);
  const first = bindings.incarnationOf(ref);
  assert.ok(first);
  assert.equal(first.ctx, ctx);
  assert.deepEqual(first.identity, { userId: "U_octocat" });
  // Resolved again as the same user, by the same context: the same incarnation.
  await bindings.resolve(ref);
  assert.equal(bindings.incarnationOf(ref)?.incarnation, first.incarnation);

  // Another user: a new one.
  await bindings.rebind(ref, asHubot);
  const second = bindings.incarnationOf(ref);
  assert.ok(second);
  assert.deepEqual(second.identity, asHubot);
  assert.notEqual(second.incarnation, first.incarnation);

  // Evicted: none; bound again as the same user, a number never given before.
  shown = false;
  assert.deepEqual(bindings.evictIdle([ref]), [ref]);
  assert.equal(bindings.incarnationOf(ref), null);
  shown = true;
  await bindings.resolve(ref, asHubot);
  const third = bindings.incarnationOf(ref);
  assert.ok(third);
  assert.deepEqual(third.identity, asHubot);
  assert.ok(![first.incarnation, second.incarnation].includes(third.incarnation));
});

void test("an incarnation ends when its pinned context retires, and none is made", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const bindings = createSessionBindings(gh.identities, { leave: () => {} });
  await bindings.rebind(ref, asHubot);
  const live = bindings.incarnationOf(ref);
  assert.ok(live);
  assert.notEqual(live.ctx, gh.identities.default);
  await gh.account.removeIdentity(hubot.userId);
  // Read first: no sweep has retired it before its incarnation is asked for.
  assert.equal(bindings.incarnationOf(ref), null);
  assert.equal(gh.identities.isLive(live.ctx), false);
  assert.equal(bindings.incarnationOf(ref), null, "reading it again made none");
});

void test("an incarnation reads as ended once its pinned user is no longer stored, before any sweep", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const bindings = createSessionBindings(gh.identities, { leave: () => {} });
  await bindings.rebind(ref, asHubot);
  const live = bindings.incarnationOf(ref);
  assert.ok(live);
  await live.ctx.account.ready;
  const state = live.ctx.account.state().kind;
  assert.notEqual(state, "signed-out");
  // Another purr process removes hubot from the shared settings: nothing here has swept.
  gh.account.settings.set(withoutIdentity(gh.account.settings.get(), hubot.userId));
  assert.equal(bindings.incarnationOf(ref), null);
  // Reading it retired nothing: only a sweep does.
  assert.equal(live.ctx.account.state().kind, state, "the read retired the context");
  assert.equal(gh.identities.isLive(live.ctx), false);
  assert.equal(live.ctx.account.state().kind, "signed-out");
});

void test("an incarnation on the default ends once the default serves another user", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const bindings = createSessionBindings(gh.identities, { leave: () => {} });
  await bindings.resolve(ref);
  const live = bindings.incarnationOf(ref);
  assert.ok(live);
  assert.equal(live.ctx, gh.identities.default);
  assert.deepEqual(live.identity, { userId: "U_octocat" });
  // The default's account now serves hubot, before any binding has moved.
  await gh.account.activateIdentity(hubot.userId);
  assert.equal(gh.identities.default.account.storedUserId(), hubot.userId);
  assert.equal(bindings.incarnationOf(ref), null);
});

for (const [who, reader] of [
  ["the default's", { login: "octocat", userId: "U_octocat" }],
  ["a pinned user's", hubot],
] as const) {
  void test(`an incarnation outlasts ${who} token, which the same sign-in replaced`, async (t) => {
    const gh = fakeGitHub(t, { others: [hubot] });
    await gh.account.ready;
    const bindings = createSessionBindings(gh.identities, { leave: () => {} });
    await bindings.rebind(ref, { userId: reader.userId });
    const live = bindings.incarnationOf(ref);
    assert.ok(live);
    const { account } = live.ctx;
    await account.ready;
    const old = (await account.lease()).authorize("https://api.github.com/graphql");
    // gh has another token for them now, which is read once the one held is due.
    gh.account.switchTo("token_rotated", { id: reader.userId, login: reader.login });
    gh.account.advance(60_001);
    const token = (await account.lease()).authorize("https://api.github.com/graphql");
    assert.deepEqual([old === token, token], [false, "token_rotated"]);
    assert.equal(bindings.incarnationOf(ref)?.incarnation, live.incarnation);
    await bindings.resolve(ref);
    assert.equal(bindings.incarnationOf(ref)?.incarnation, live.incarnation);
  });
}

void test("an incarnation from an earlier process never matches one this process gives", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  /** The first incarnation a freshly started process gives: its module evaluated anew. */
  const firstOfProcess = async (run: string): Promise<string | undefined> => {
    const specifier = `../src/identityContexts.ts?process=${run}`;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the same module, evaluated anew
    const fresh = (await import(specifier)) as typeof import("../src/identityContexts.ts");
    const bindings = fresh.createSessionBindings(gh.identities, { leave: () => {} });
    await bindings.resolve(ref);
    return bindings.incarnationOf(ref)?.incarnation;
  };
  const before = await firstOfProcess("before");
  const after = await firstOfProcess("after");
  assert.ok(before !== undefined && after !== undefined);
  assert.notEqual(after, before, "a restarted counter gave an earlier process's incarnation");
});

void test("a binding recorded on a context that does not serve its user has no incarnation", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  // Hubot's PR lands on the default, which serves octocat: as in the turn between a principal
  // transition and the bindings moving off it.
  const contexts = { ...gh.identities, contextFor: () => gh.identities.default };
  const bindings = createSessionBindings(contexts, { leave: () => {} });
  bindings.bind(ref, asHubot);
  assert.equal(bindings.servedBy(ref), gh.identities.default);
  assert.deepEqual(bindings.identityOf(ref), asHubot);
  assert.equal(bindings.incarnationOf(ref), null);
});

void test("an incarnation ended by an unstored user stays ended when the user is restored", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const bindings = createSessionBindings(gh.identities, { leave: () => {} });
  await bindings.rebind(ref, asHubot);
  const live = bindings.incarnationOf(ref);
  assert.ok(live);
  const stored = gh.account.settings.get();
  gh.account.settings.set(withoutIdentity(stored, hubot.userId));
  assert.equal(bindings.incarnationOf(ref), null);
  // Restored before any sweep: what was read under the old incarnation stays refused.
  gh.account.settings.set(stored);
  assert.equal(bindings.incarnationOf(ref), null);
  await bindings.resolve(ref, asHubot);
  const fresh = bindings.incarnationOf(ref);
  assert.ok(fresh);
  assert.deepEqual(fresh.identity, asHubot);
  assert.notEqual(fresh.incarnation, live.incarnation);
});
