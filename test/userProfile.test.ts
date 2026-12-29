// GET /api/hosts/<host>/user/:login's backend: login validation (src/userProfile.ts's
// `isValidLogin`), the per-login TTL cache (`createUserProfileProvider`), and
// the gh-backed fetch itself (`github.getUserProfile`, against a fake gh —
// the wire query text and null-user handling are the contract with GitHub).

import { test } from "node:test";
import assert from "node:assert/strict";

import { isValidLogin } from "@purr/github-refs";

import { createUserProfileProvider, type UserProfileDeps } from "../src/userProfile.ts";
import { RateLimitedError } from "../src/githubErrors.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope, type CacheAccount, type DisposerScope } from "../src/cache.ts";

const makeProfileProvider = (
  overrides: Omit<UserProfileDeps, "account" | "scope"> & {
    account?: CacheAccount;
    scope?: DisposerScope;
  },
) => {
  const account = overrides.account ?? fakeAccount();
  const scope = overrides.scope ?? createDisposerScope();
  return createUserProfileProvider({
    account,
    scope,
    ...overrides,
  });
};

/* --------------------------------------------------------------- isValidLogin */

void test("isValidLogin accepts GitHub's own username charset", () => {
  assert.ok(isValidLogin("octocat"));
  assert.ok(isValidLogin("a"));
  assert.ok(isValidLogin("a-b-c"));
  assert.ok(isValidLogin("A1"));
  assert.ok(isValidLogin("x".repeat(39)));
});

void test("isValidLogin rejects leading/trailing/consecutive hyphens, bad characters, and length", () => {
  assert.ok(!isValidLogin("-abc"));
  assert.ok(!isValidLogin("abc-"));
  assert.ok(!isValidLogin("a--b"));
  assert.ok(!isValidLogin("a_b"));
  assert.ok(!isValidLogin("a b"));
  assert.ok(!isValidLogin(""));
  assert.ok(!isValidLogin("x".repeat(40)));
  assert.ok(!isValidLogin("../../etc/passwd"));
});

// GitHub's own REST/GraphQL suffix for a GitHub App/bot actor's login. This
// route (GET /api/hosts/<host>/user/:login) 400'd on `dependabot[bot]` etc. before this
// allowance — the hovercard fetch never even reached `gh` for a real bot
// author. The web client applies the same shared rule (`@purr/github-refs`).
void test("isValidLogin accepts a real bot login's trailing [bot] suffix", () => {
  assert.ok(isValidLogin("dependabot[bot]"));
  assert.ok(isValidLogin("github-actions[bot]"));
  assert.ok(isValidLogin("copilot[bot]"));
  assert.ok(isValidLogin("renovate[bot]"));
});

// An Enterprise Managed User: the handle, `_`, and the enterprise's 3-8
// character alphanumeric shortcode, 39 characters in all (GitHub's
// username considerations for external authentication).
void test("isValidLogin accepts an Enterprise Managed User's _shortcode suffix", () => {
  assert.ok(isValidLogin("mona-cat_octo"));
  assert.ok(isValidLogin("octo_admin"));
  assert.ok(isValidLogin("mona_2abvd19d"));
  assert.ok(isValidLogin(`${"x".repeat(34)}_octo`));
});

void test("isValidLogin rejects a malformed or over-long managed-user suffix", () => {
  assert.ok(!isValidLogin("mona_ab"));
  assert.ok(!isValidLogin("mona_abcdefghi"));
  assert.ok(!isValidLogin("mona_oc-to"));
  assert.ok(!isValidLogin("mona_octo_octo"));
  assert.ok(!isValidLogin("_octo"));
  assert.ok(!isValidLogin("mona-_octo"));
  assert.ok(!isValidLogin(`${"x".repeat(35)}_octo`));
});

void test("isValidLogin still rejects a bracket anywhere other than a literal trailing [bot]", () => {
  assert.ok(!isValidLogin("[bot]dependabot"));
  assert.ok(!isValidLogin("depend[bot]abot"));
  assert.ok(!isValidLogin("dependabot[bo]"));
  assert.ok(!isValidLogin("dependabot[bot][bot]"));
  assert.ok(!isValidLogin("dependabot[BOT]"));
});

/* ------------------------------------------------------ createUserProfileProvider */

void test("createUserProfileProvider caches a resolved profile per login within the TTL", async () => {
  let calls = 0;
  let clock = 0;
  const provider = makeProfileProvider({
    fetch: async (login) => {
      calls++;
      return { login, avatarUrl: "https://x/a.png" };
    },
    ttlMs: 600_000,
    now: () => clock,
  });

  await provider("octocat");
  await provider("octocat");
  assert.equal(calls, 1, "same login within the TTL hits the cache");

  await provider("someone-else");
  assert.equal(calls, 2, "a different login is its own cache entry");

  clock = 600_001;
  await provider("octocat");
  assert.equal(calls, 3, "an expired entry re-fetches");
});

void test("createUserProfileProvider caches case-insensitively, like GitHub logins", async () => {
  let calls = 0;
  const provider = makeProfileProvider({
    fetch: async (login) => {
      calls++;
      return { login, avatarUrl: "https://x/a.png" };
    },
  });
  await provider("Octocat");
  await provider("octocat");
  await provider("OCTOCAT");
  assert.equal(calls, 1);
});

void test("createUserProfileProvider caches a resolved null (no such user) too", async () => {
  let calls = 0;
  const provider = makeProfileProvider({
    fetch: async () => {
      calls++;
      return null;
    },
  });
  assert.equal(await provider("ghost"), null);
  assert.equal(await provider("ghost"), null);
  assert.equal(calls, 1);
});

void test("createUserProfileProvider does not cache a rejected fetch — the next call retries", async () => {
  let calls = 0;
  const provider = makeProfileProvider({
    fetch: async (login) => {
      calls++;
      if (calls === 1) throw new Error("gh down");
      return { login, avatarUrl: "https://x/a.png" };
    },
  });
  await assert.rejects(provider("octocat"), /gh down/);
  const second = await provider("octocat");
  assert.deepEqual(second, { login: "octocat", avatarUrl: "https://x/a.png" });
  assert.equal(calls, 2);
});

void test("createUserProfileProvider shares one in-flight fetch for concurrent identical logins", async () => {
  let calls = 0;
  let release!: (value: { login: string; avatarUrl: string } | null) => void;
  const provider = makeProfileProvider({
    fetch: () => {
      calls++;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  const first = provider("octocat");
  const second = provider("octocat");
  await Promise.resolve();
  release({ login: "octocat", avatarUrl: "https://x/a.png" });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.deepEqual(a, { login: "octocat", avatarUrl: "https://x/a.png" });
  assert.deepEqual(b, { login: "octocat", avatarUrl: "https://x/a.png" });
});

/* --------------------------------------------------------- github.getUserProfile */

void test("getUserProfile queries user(login:) and maps hovercard-shaped fields", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        user: {
          login: "octocat",
          name: "Mona Octocat",
          bio: "building purr",
          company: "@anthropic",
          location: "San Francisco",
          avatarUrl: "https://x/o.png",
        },
      },
    }),
  );
  const profile = await gh.github.getUserProfile("octocat");
  assert.deepEqual(profile, {
    login: "octocat",
    name: "Mona Octocat",
    bio: "building purr",
    company: "@anthropic",
    location: "San Francisco",
    avatarUrl: "https://x/o.png",
  });
  const reqs = gh.requests();
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0]?.endpoint, "graphql");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = reqs[0]?.body as { query: string; variables: Record<string, unknown> };
  assert.match(body.query, /user\(login:\$login\)\{\s*login name bio company location avatarUrl/);
  assert.deepEqual(body.variables, { login: "octocat" });
});

void test("getUserProfile maps unset optional fields to undefined, not null", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        user: {
          login: "octocat",
          name: null,
          bio: null,
          company: null,
          location: null,
          avatarUrl: "https://x/c.png",
        },
      },
    }),
  );
  const profile = await gh.github.getUserProfile("octocat");
  assert.deepEqual(profile, {
    login: "octocat",
    name: undefined,
    bio: undefined,
    company: undefined,
    location: undefined,
    avatarUrl: "https://x/c.png",
  });
});

void test("getUserProfile returns null for a login GitHub has no user for", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(JSON.stringify({ data: { user: null } }));
  assert.equal(await gh.github.getUserProfile("no-such-user"), null);
});

// A GitHub App's actor: GraphQL's user(login:) cannot resolve it, and the bare
// login is often a different account, so the [bot] login goes to REST.
void test("getUserProfile asks REST for a [bot] login and returns the bot's own avatar", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond({
    status: 200,
    body: {
      login: "dependabot[bot]",
      type: "Bot",
      name: null,
      avatar_url: "https://avatars.githubusercontent.com/in/29110?v=4",
    },
  });
  const profile = await gh.github.getUserProfile("dependabot[bot]");
  assert.deepEqual(profile, {
    login: "dependabot[bot]",
    name: undefined,
    avatarUrl: "https://avatars.githubusercontent.com/in/29110?v=4",
  });
  const reqs = gh.requests();
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0]?.endpoint, "rest");
  assert.equal(reqs[0]?.method, "GET");
  assert.equal(reqs[0]?.path, "/users/dependabot%5Bbot%5D");
});

void test("getUserProfile returns null for a [bot] login GitHub has no bot for", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond({ status: 404, body: { message: "Not Found" } });
  assert.equal(await gh.github.getUserProfile("no-such-app[bot]"), null);
});

void test("getUserProfile returns null when a [bot] login answers as anything but a Bot", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond({
    status: 200,
    body: { login: "dependabot", type: "User", avatar_url: "https://x/u.png" },
  });
  assert.equal(await gh.github.getUserProfile("dependabot[bot]"), null);
});

void test("getUserProfile keeps a [bot] lookup's rate limit as the typed error purr backs off on", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond({
    status: 429,
    body: { message: "API rate limit exceeded" },
    headers: { "retry-after": "120" },
  });
  await assert.rejects(gh.github.getUserProfile("dependabot[bot]"), RateLimitedError);
});

void test("getUserProfile's rate-limit errors name the deadline the budget enforces, the later of two", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("/users/dependabot", {
    status: 429,
    body: { message: "secondary rate limit" },
    headers: { "retry-after": "120" },
  });
  gh.respondWhen("/users/renovate", {
    status: 429,
    body: { message: "secondary rate limit" },
    headers: { "retry-after": "5" },
  });
  const before = Date.now();
  const errors = await Promise.all(
    ["dependabot[bot]", "renovate[bot]"].map((login) =>
      gh.github.getUserProfile(login).then(
        () => assert.fail("expected a rate limit"),
        (error: unknown) => error,
      ),
    ),
  );
  for (const error of errors) {
    assert.ok(error instanceof RateLimitedError);
    const resetMs = Date.parse(error.resetAt ?? "");
    assert.ok(resetMs - before >= 100_000, `${error.resetAt} names the 120 s deadline`);
  }
});

void test("getUserProfile fails, rather than answering no bot, on a [bot] server error", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond({ status: 502, body: { message: "Bad Gateway" } });
  await assert.rejects(gh.github.getUserProfile("dependabot[bot]"));
});

void test("userProfile survives an account change and a sign-out", async (t) => {
  // Spec §5: a public profile is the same for every viewer.
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  let calls = 0;
  const provider = makeProfileProvider({
    account,
    scope,
    fetch: async (login) => {
      calls++;
      return { login, avatarUrl: "https://x/a.png" };
    },
  });

  await provider("octocat");
  assert.equal(calls, 1);

  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  account.advance(60_000);
  await account.lease();
  await provider("octocat");
  assert.equal(calls, 1, "served across the account switch");

  await account.signOut();
  assert.equal((await provider("octocat"))?.login, "octocat");
  assert.equal(calls, 1, "served while signed out");
});
