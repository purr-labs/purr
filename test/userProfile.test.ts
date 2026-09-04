// GET /api/user/:login's backend: login validation (src/userProfile.ts's
// `isValidLogin`), the per-login TTL cache (`createUserProfileProvider`), and
// the gh-backed fetch itself (`github.getUserProfile`, against a fake gh —
// the wire query text and null-user handling are the contract with GitHub).

import { test } from "node:test";
import assert from "node:assert/strict";

import * as github from "../src/github.ts";
import { createUserProfileProvider, isValidLogin } from "../src/userProfile.ts";
import { installFakeGh, type FakeGh } from "./helpers/fakeGh.ts";

const onlyCall = (gh: FakeGh): string[] => {
  const calls = gh.calls();
  assert.equal(calls.length, 1, "expected exactly one gh call");
  return calls[0]!;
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
// route (GET /api/user/:login) 400'd on `dependabot[bot]` etc. before this
// allowance — the hovercard fetch never even reached `gh` for a real bot
// author. Kept aligned with the web client's own copy, `web/src/lib/
// author.ts`'s `isValidLogin` (same cases pinned in `author.test.ts`).
void test("isValidLogin accepts a real bot login's trailing [bot] suffix", () => {
  assert.ok(isValidLogin("dependabot[bot]"));
  assert.ok(isValidLogin("github-actions[bot]"));
  assert.ok(isValidLogin("copilot[bot]"));
  assert.ok(isValidLogin("renovate[bot]"));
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
  const provider = createUserProfileProvider({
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
  const provider = createUserProfileProvider({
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
  const provider = createUserProfileProvider({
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
  const provider = createUserProfileProvider({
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
  const provider = createUserProfileProvider({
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
  const gh = installFakeGh(t);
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
  const profile = await github.getUserProfile("octocat");
  assert.deepEqual(profile, {
    login: "octocat",
    name: "Mona Octocat",
    bio: "building purr",
    company: "@anthropic",
    location: "San Francisco",
    avatarUrl: "https://x/o.png",
  });
  const call = onlyCall(gh);
  assert.deepEqual(call.slice(0, 3), ["api", "graphql", "-f"]);
  assert.match(call[3]!, /user\(login:\$login\)\{\s*login name bio company location avatarUrl/);
  assert.deepEqual(call.slice(4), ["-f", "login=octocat"]);
});

void test("getUserProfile maps unset optional fields to undefined, not null", async (t) => {
  const gh = installFakeGh(t);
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
  const profile = await github.getUserProfile("octocat");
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
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ data: { user: null } }));
  assert.equal(await github.getUserProfile("no-such-user"), null);
});
