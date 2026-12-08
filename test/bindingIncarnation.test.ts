// A PR binding's incarnation: what a scoped read checks so it knows the binding it started under
// still stands. Reading it binds nothing; a new user or serving context, an eviction or a drop
// ends one, and no number is ever given again.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createSessionBindings, type SessionIdentity } from "../src/identityContexts.ts";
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
  assert.ok(second.incarnation > first.incarnation);

  // Evicted: none; bound again as the same user, a number never given before.
  shown = false;
  assert.deepEqual(bindings.evictIdle([ref]), [ref]);
  assert.equal(bindings.incarnationOf(ref), null);
  shown = true;
  await bindings.resolve(ref, asHubot);
  const third = bindings.incarnationOf(ref);
  assert.ok(third);
  assert.deepEqual(third.identity, asHubot);
  assert.ok(third.incarnation > second.incarnation);
});
