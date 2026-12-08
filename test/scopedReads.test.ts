// A PR's scoped reads (its detached clone reads here; profiles, repo reads and assets beside
// them) are served by the PR's **existing** binding: never by resolving one. A PR with none is
// refused, and none is created; an answer carries the binding's identity and incarnation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { BINDING_INCARNATION_HEADER, SERVED_IDENTITY_HEADER } from "@purr/api-types";
import { asHubot, hubot, startWith } from "./helpers/multiAccountServer.ts";

type Started = Awaited<ReturnType<typeof startWith>>;

const codeOf = async (response: Response): Promise<unknown> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const body = (await response.json()) as { code?: unknown };
  return body.code;
};

/** The PR's two detached reads, at its head. */
const detached = (s: Started): string[] => [
  `${s.pr}/raw?path=file.txt&rev=${s.head.oid}`,
  `${s.pr}/line-history?path=file.txt&rev=${s.head.oid}&line=2&side=RIGHT`,
];

/** A window's presence: the PRs it shows a tab for. */
const show = async (s: Started, seq: number, prs: string[]): Promise<void> => {
  const res = await fetch(`${new URL(s.pr).origin}/api/presence`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ window: "w1", seq, prs }),
  });
  assert.equal(res.status, 200, await res.clone().text());
};

void test("a detached read of a PR with no binding is refused, and binds nothing", async (t) => {
  const s = await startWith(t, "purr-scoped-unbound-", {});
  const before = s.gh.requests().length;
  for (const url of detached(s)) {
    const res = await fetch(url);
    assert.equal(res.status, 409, url);
    assert.equal(await codeOf(res), "binding-gone");
  }
  assert.equal(s.hook.identityOf(s.ref), undefined);
  assert.deepEqual(s.hook.retained(), { bound: [], served: [] });
  assert.equal(s.gh.requests().length, before, "GitHub is asked nothing");
});

void test("a detached read after its PR's binding was evicted is refused, and none is made", async (t) => {
  const s = await startWith(t, "purr-scoped-evicted-", {});
  // Bound by its tab's acting read, with no session; then no window shows it: evicted.
  assert.equal((await fetch(`${s.pr}/acting`)).status, 200);
  assert.ok(s.hook.incarnationOf(s.ref));
  await show(s, 1, ["octo/smoke#1"]);
  await show(s, 2, []);
  assert.equal(s.hook.incarnationOf(s.ref), null);
  for (const url of detached(s)) {
    const res = await fetch(url);
    assert.equal(res.status, 409, url);
    assert.equal(await codeOf(res), "binding-gone");
  }
  assert.deepEqual(s.hook.retained(), { bound: [], served: [] });
});

void test("a detached read is served by the PR's binding, stamped with its identity and incarnation", async (t) => {
  const s = await startWith(t, "purr-scoped-bound-", { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  const live = s.hook.incarnationOf(s.ref);
  assert.ok(live);
  for (const url of detached(s)) {
    const res = await fetch(url);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get(SERVED_IDENTITY_HEADER), live.identity.userId);
    assert.equal(res.headers.get(BINDING_INCARNATION_HEADER), String(live.incarnation));
    await res.arrayBuffer();
  }
  // Naming another identity than the binding's: refused, and the binding stays.
  const named = await fetch(detached(s)[0]!, { headers: { "x-purr-identity": hubot.userId } });
  assert.equal(named.status, 409);
  assert.equal(await codeOf(named), "identity-changed");
  assert.equal(s.hook.incarnationOf(s.ref)?.incarnation, live.incarnation);
});

void test("a scoped read naming no change is refused, never read as global", async (t) => {
  const s = await startWith(t, "purr-scoped-missing-", {});
  const origin = new URL(s.pr).origin;
  const before = s.gh.requests().length;
  for (const path of [
    "/api/pr/user/octocat",
    "/api/pr//user/octocat",
    "/api/pr/%zz/user/octocat",
  ]) {
    const res = await fetch(`${origin}${path}`);
    assert.ok(res.status >= 400 && res.status < 500, `${path}: ${res.status}`);
  }
  assert.equal(s.gh.requests().length, before, "GitHub is asked nothing");
  assert.deepEqual(s.hook.retained(), { bound: [], served: [] });
});

/** GitHub's answer for `login`'s profile, naming who read it in its name. */
const profileAnswer = (login: string, readAs: string): string =>
  JSON.stringify({
    data: {
      user: {
        login,
        name: `read as ${readAs}`,
        bio: null,
        company: null,
        location: null,
        avatarUrl: "https://x/a.png",
      },
    },
  });

void test("a PR's hovercard is read as its binding's identity, and stamped with it", async (t) => {
  const s = await startWith(t, "purr-scoped-user-", { others: [hubot] });
  await s.hook.rebind(s.ref, asHubot);
  s.gh.respondWhen("user(login:$login)", profileAnswer("octocat", "hubot"), { as: hubot.login });
  const res = await fetch(`${s.pr}/user/octocat`);
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  assert.equal(((await res.json()) as { name?: string }).name, "read as hubot");
  assert.equal(res.headers.get(SERVED_IDENTITY_HEADER), hubot.userId);
  assert.equal(
    res.headers.get(BINDING_INCARNATION_HEADER),
    String(s.hook.incarnationOf(s.ref)?.incarnation),
  );
  // A malformed login is the global route's 400.
  assert.equal((await fetch(`${s.pr}/user/%zz`)).status, 400);
});

void test("a hovercard read whose binding moves before it answers is refused, never shown", async (t) => {
  const s = await startWith(t, "purr-scoped-user-moved-", { others: [hubot] });
  await s.hook.rebind(s.ref, asHubot);
  const read = s.gh.respondWhenGated("user(login:$login)", profileAnswer("octocat", "hubot"), {
    as: hubot.login,
  });
  const reading = fetch(`${s.pr}/user/octocat`);
  await read.reached();
  const admitted = s.hook.incarnationOf(s.ref)?.incarnation;
  await s.hook.rebind(s.ref, { userId: "U_octocat" });
  assert.notEqual(s.hook.incarnationOf(s.ref)?.incarnation, admitted);
  read.release();
  const res = await reading;
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "binding-gone");
});
