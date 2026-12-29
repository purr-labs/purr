// GET /api/hosts/<host>/user/:login, exercised at the HTTP level (the one branch of
// src/engine.ts's dynamic route dispatch that test/userProfile.test.ts's
// unit tests — isValidLogin, createUserProfileProvider, github.getUserProfile
// — never actually drive through the request handler itself): a valid login
// with a real gh user resolves to 200, a well-formed-but-unknown login to
// 404, and both an invalid-charset login and malformed percent-encoding
// (e.g. `%zz`, which throws a URIError out of decodeURIComponent) to 400.

import { test } from "node:test";
import assert from "node:assert/strict";

import { startServer } from "../src/server.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";

/** Starts a sessionless server (no PR pre-opened, browser-open disabled) on a random port. */
const startTestServer = async (fake: FakeGitHub) => {
  const server = await startServer({
    initial: null,
    port: 0,
    github: fake.github,
    connectivity: fake.connectivity,
  });
  const address = server.address();
  // `server.address()` is `string | AddressInfo | null` — a string only for
  // a Unix socket path, null only before `listen()` resolves; startServer
  // has already awaited that, bound to a TCP port, so neither applies here.
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  return { server, base: `http://127.0.0.1:${address.port}` };
};

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

void test("GET /api/hosts/<host>/user/:login returns 200 with the profile for a real gh user", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        user: {
          login: "octocat",
          name: "Mona Octocat",
          bio: "building purr",
          company: null,
          location: null,
          avatarUrl: "https://x/o.png",
        },
      },
    }),
  );
  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const response = await fetch(`${base}/api/hosts/github.com/user/octocat`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    login: "octocat",
    name: "Mona Octocat",
    bio: "building purr",
    avatarUrl: "https://x/o.png",
  });
});

void test("GET /api/hosts/<host>/user/:login returns 404 for a well-formed login gh has no user for", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(JSON.stringify({ data: { user: null } }));
  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const response = await fetch(`${base}/api/hosts/github.com/user/no-such-user`);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "no such user: no-such-user" });
});

void test("GET /api/hosts/<host>/user/:login rejects a login outside GitHub's charset with 400, never touching gh", async (t) => {
  const gh = fakeGitHub(t);
  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  // Underscores are outside GitHub's login charset — a same-segment
  // (no-slash) value, so this exercises the charset check itself rather
  // than the URL router's own path-segment matching.
  const response = await fetch(`${base}/api/hosts/github.com/user/not_a_valid_login`);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "login must be a valid GitHub username",
  });
  assert.equal(gh.requests().length, 0, "an invalid login must never reach gh");
});

void test("GET /api/hosts/<host>/user/:login rejects malformed percent-encoding with 400, not a 500", async (t) => {
  const gh = fakeGitHub(t);
  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  // %zz is not valid percent-encoding — decodeURIComponent throws a
  // URIError, which the route must map to the same structured 400 an
  // invalid-charset login gets rather than an uncaught 500.
  const response = await fetch(`${base}/api/hosts/github.com/user/%zz`);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "login must be a valid GitHub username",
  });
  assert.equal(gh.requests().length, 0, "malformed percent-encoding must never reach gh");
});

void test("userProfile route serves a cached profile across an account change", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "query($login:String!)",
    JSON.stringify({
      data: {
        user: {
          login: "testuser",
          name: "User 1",
          bio: null,
          company: null,
          location: null,
          avatarUrl: "https://x/u1.png",
        },
      },
    }),
  );

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const res1 = await fetch(`${base}/api/hosts/github.com/user/testuser`);
  assert.equal(res1.status, 200);
  const user1 = await json<{ name: string }>(res1);
  assert.equal(user1.name, "User 1");
  // Profile reads only: with two identities after the switch, the reach refresh of the new
  // live identity (PR 4c) reads too.
  const profileReads = (): number =>
    gh.requests().filter((r) => JSON.stringify(r).includes("query($login:String!)")).length;
  const requestsAfterFirst = profileReads();
  assert.equal(requestsAfterFirst, 1, "the first request read the profile");

  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  const res2 = await fetch(`${base}/api/hosts/github.com/user/testuser`);
  assert.equal(res2.status, 200);
  const user2 = await json<{ name: string }>(res2);
  assert.equal(user2.name, "User 1", "spec §5: a public profile is served across the switch");
  assert.equal(profileReads(), requestsAfterFirst, "the loader ran once");
});

void test("userProfile: a signed-out answer is not served after sign-in", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondAlways(
    "query($login:String!)",
    JSON.stringify({
      data: {
        user: {
          login: "testuser",
          name: "Test User",
          bio: null,
          company: null,
          location: null,
          avatarUrl: "https://x/u.png",
        },
      },
    }),
  );

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  await gh.account.signOut();
  const res1 = await fetch(`${base}/api/hosts/github.com/user/testuser`);
  assert.notEqual(res1.status, 200);

  await gh.account.useGh(null);
  const res2 = await fetch(`${base}/api/hosts/github.com/user/testuser`);
  assert.equal(res2.status, 200, "signed-out error must not outlive sign-in");
});

void test("GET /api/hosts/<host>/user/:login answers a rate limit with 429 and Retry-After, and asks GitHub nothing during the cooldown", async (t) => {
  const gh = fakeGitHub(t);
  const resetSeconds = Math.floor(Date.now() / 1000) + 120;
  gh.respond({
    status: 429,
    body: { message: "API rate limit exceeded" },
    headers: {
      "retry-after": "5",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(resetSeconds),
      "x-ratelimit-resource": "core",
    },
  });
  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const first = await fetch(`${base}/api/hosts/github.com/user/dependabot%5Bbot%5D`);
  assert.equal(first.status, 429);
  // Retry-After says 120 s, but the window is exhausted for longer: the
  // answer names the later deadline, the one the budget refuses until.
  assert.equal((await json<{ code?: string }>(first)).code, "rate-limited");
  assert.ok(
    Number(first.headers.get("retry-after")) > 60,
    "the first answer names the window's end",
  );
  const before = gh.requests().length;

  const second = await fetch(`${base}/api/hosts/github.com/user/renovate%5Bbot%5D`);
  assert.equal(second.status, 429);
  assert.ok(Number(second.headers.get("retry-after")) >= 1);
  assert.equal(gh.requests().length, before, "no request reaches GitHub during the cooldown");
});

void test("GET /api/hosts/<host>/user/:login names the fallback window, not a shorter Retry-After, when GitHub omits its reset", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond({
    status: 429,
    body: { message: "API rate limit exceeded" },
    headers: { "retry-after": "5", "x-ratelimit-remaining": "0", "x-ratelimit-resource": "core" },
  });
  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const first = await fetch(`${base}/api/hosts/github.com/user/dependabot%5Bbot%5D`);
  assert.equal(first.status, 429);
  assert.ok(
    Number(first.headers.get("retry-after")) > 30,
    "the first answer names the budget's window",
  );
});

void test("GET /api/hosts/<host>/user/:login's first 429 names the reserve's deadline when it outlasts a secondary limit", async (t) => {
  const gh = fakeGitHub(t);
  const resetSeconds = Math.floor(Date.now() / 1000) + 120;
  gh.respond({
    status: 429,
    body: { message: "secondary rate limit" },
    headers: {
      "retry-after": "5",
      "x-ratelimit-remaining": "1",
      "x-ratelimit-reset": String(resetSeconds),
      "x-ratelimit-resource": "core",
    },
  });
  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const first = await fetch(`${base}/api/hosts/github.com/user/dependabot%5Bbot%5D`);
  assert.equal(first.status, 429);
  assert.ok(Number(first.headers.get("retry-after")) > 60, "names the reserve's 120 s, not 5 s");
});

void test("GET /api/hosts/<host>/user/:login's first 429 names the reserve's deadline at a balance equal to the reserve", async (t) => {
  const gh = fakeGitHub(t);
  const resetSeconds = Math.floor(Date.now() / 1000) + 120;
  gh.respond({
    status: 429,
    body: { message: "secondary rate limit" },
    headers: {
      "retry-after": "5",
      "x-ratelimit-remaining": "100",
      "x-ratelimit-reset": String(resetSeconds),
      "x-ratelimit-resource": "core",
    },
  });
  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const first = await fetch(`${base}/api/hosts/github.com/user/dependabot%5Bbot%5D`);
  assert.equal(first.status, 429);
  const second = await fetch(`${base}/api/hosts/github.com/user/renovate%5Bbot%5D`);
  assert.equal(second.status, 429);
  // The next lookup needs a point the reserve keeps: both answers name the reserve's 120 s.
  assert.ok(Number(first.headers.get("retry-after")) > 60, "the first answer");
  assert.ok(Number(second.headers.get("retry-after")) > 60, "the next refusal");
});
