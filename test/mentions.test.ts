import { test } from "node:test";
import assert from "node:assert/strict";

import type { MentionableUser } from "@purr/api-types";

import {
  createMentionableProvider,
  dedupeMentionable,
  type MentionableDeps,
} from "../src/mentions.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import {
  createDisposerScope,
  type CacheAccount,
  type Classified,
  type DisposerScope,
} from "../src/cache.ts";
import { SignedOutError } from "../src/account/account.ts";

interface FakeContext {
  key: string;
}

const ctx = (key = "octo/purr#1"): FakeContext => ({ key });

/* -------------------------------------------------------- dedupeMentionable */

void test("dedupeMentionable keeps one entry per login, case-insensitively", () => {
  const users: MentionableUser[] = [
    { login: "Octocat" },
    { login: "octocat", name: "Mona Octocat", avatarUrl: "https://x/a.png" },
    { login: "someone-else" },
  ];
  assert.deepEqual(dedupeMentionable(users), [
    { login: "Octocat", name: "Mona Octocat", avatarUrl: "https://x/a.png" },
    { login: "someone-else" },
  ]);
});

void test("dedupeMentionable prefers the first login's casing and backfills missing fields either way", () => {
  const users: MentionableUser[] = [
    { login: "a", avatarUrl: "https://x/a.png" },
    { login: "A", name: "Ay" },
  ];
  assert.deepEqual(dedupeMentionable(users), [
    { login: "a", avatarUrl: "https://x/a.png", name: "Ay" },
  ]);
});

void test("dedupeMentionable never backfills kind/url from a LATER duplicate — a real participant's own (lack of) kind wins", () => {
  // `claude`, `dependabot`, `codecov`, and `copilot-pull-request-reviewer`
  // are all real, distinct human/org accounts TODAY (verified live) in
  // addition to being well-known bot logins. The well-known-bots entry
  // (`kind: "bot"`) lands SECOND here, mirroring `createMentionableProvider`'s
  // merge order (participants, then remote, then `alwaysAvailable()` last —
  // src/mentions.ts) — a REAL human participant who already commented on
  // THIS pr, with no `kind` of her own (because `mentionParticipants`
  // determined via GraphQL `__typename` that she's a `User`, not a `Bot`),
  // must NOT be relabeled "bot" just because the well-known list's static
  // entry for that same login arrives afterward. This was the confirmed
  // defect this test previously (wrongly) locked in as "desired".
  const users: MentionableUser[] = [
    { login: "claude" },
    { login: "claude", name: "Claude", kind: "bot", url: "https://github.com/apps/claude" },
  ];
  assert.deepEqual(dedupeMentionable(users), [{ login: "claude", name: "Claude" }]);
});

void test("dedupeMentionable DOES let a real bot participant's own kind/url stand when it arrives first", () => {
  // The mirror of the test above: here the FIRST entry is a genuine bot
  // participant (kind/url set from real GraphQL `__typename`/`url` data —
  // see `mentionParticipants`), and the well-known list's static duplicate
  // arrives second. The participant's own kind/url are what's kept — not
  // because the well-known entry "won", but because nothing overrides an
  // existing entry's kind/url at all, from either side.
  const users: MentionableUser[] = [
    {
      login: "copilot-pull-request-reviewer",
      kind: "bot",
      url: "https://github.com/apps/copilot-pull-request-reviewer",
    },
    { login: "copilot-pull-request-reviewer", name: "Copilot", kind: "bot" },
  ];
  assert.deepEqual(dedupeMentionable(users), [
    {
      login: "copilot-pull-request-reviewer",
      name: "Copilot",
      kind: "bot",
      url: "https://github.com/apps/copilot-pull-request-reviewer",
    },
  ]);
});

void test("a BRAND NEW login (not already present) takes its kind/url from whichever entry introduces it — the well-known list, when it's the only source", () => {
  const users: MentionableUser[] = [
    { login: "codecov", name: "Codecov", kind: "bot", url: "https://github.com/apps/codecov" },
  ];
  assert.deepEqual(dedupeMentionable(users), [
    { login: "codecov", name: "Codecov", kind: "bot", url: "https://github.com/apps/codecov" },
  ]);
});

void test("dedupeMentionable protects `unconfirmed` the same way as kind/url — a real participant's hit is never marked unconfirmed", () => {
  const users: MentionableUser[] = [
    { login: "dependabot", kind: "bot", url: "https://github.com/apps/dependabot" },
    {
      login: "dependabot",
      name: "Dependabot",
      kind: "bot",
      url: "https://github.com/apps/dependabot",
      unconfirmed: true,
    },
  ];
  assert.deepEqual(dedupeMentionable(users), [
    {
      login: "dependabot",
      name: "Dependabot",
      kind: "bot",
      url: "https://github.com/apps/dependabot",
    },
  ]);
});

void test("dedupeMentionable keeps `unconfirmed: true` for a well-known bot that ISN'T a participant at all", () => {
  const users: MentionableUser[] = [
    {
      login: "codecov",
      name: "Codecov",
      kind: "bot",
      url: "https://github.com/apps/codecov",
      unconfirmed: true,
    },
  ];
  assert.deepEqual(dedupeMentionable(users), [
    {
      login: "codecov",
      name: "Codecov",
      kind: "bot",
      url: "https://github.com/apps/codecov",
      unconfirmed: true,
    },
  ]);
});

void test("dedupeMentionable never demotes a bot back to a plain user", () => {
  const users: MentionableUser[] = [
    { login: "claude", kind: "bot" },
    { login: "Claude", name: "Claude" },
  ];
  assert.deepEqual(dedupeMentionable(users), [{ login: "claude", name: "Claude", kind: "bot" }]);
});

/* ------------------------------------------------------- createMentionableProvider */

const makeMentionable = (
  overrides: Omit<
    MentionableDeps<FakeContext>,
    "account" | "scope" | "key" | "participants" | "remote"
  > & {
    key?: (c: FakeContext) => string;
    participants?:
      | ((c: FakeContext) => Promise<Classified<MentionableUser[]>>)
      | (() => Promise<MentionableUser[]>);
    remote?: (c: FakeContext, query: string) => Promise<MentionableUser[]>;
    account?: CacheAccount;
    scope?: DisposerScope;
  },
) => {
  const account = overrides.account ?? fakeAccount();
  const scope = overrides.scope ?? createDisposerScope();
  const key = overrides.key ?? ((c: FakeContext) => c.key);
  const participants = overrides.participants
    ? async (c: FakeContext) => {
        const res = await overrides.participants!(c);
        if ("kind" in res) return res;
        return { kind: "ok" as const, value: res };
      }
    : async () => ({ kind: "ok" as const, value: [] });
  const remote = overrides.remote ?? (async () => []);
  return createMentionableProvider<FakeContext>({
    ...overrides,
    account,
    scope,
    key,
    participants,
    remote,
  });
};

void test("merges and dedupes participants with the remote lookup", async () => {
  const provider = makeMentionable({
    key: (c) => c.key,
    participants: async () => [{ login: "author" }, { login: "shared" }],
    remote: async () => [{ login: "SHARED", name: "Shared Person" }, { login: "collaborator" }],
  });
  const payload = await provider(ctx(), "");
  assert.equal(payload.error, undefined);
  assert.deepEqual(payload.users, [
    { login: "author" },
    { login: "shared", name: "Shared Person" },
    { login: "collaborator" },
  ]);
});

void test("degrades to participants-only when the remote lookup fails", async () => {
  const provider = makeMentionable({
    key: (c) => c.key,
    participants: async () => [{ login: "author" }],
    remote: async () => {
      throw new Error("gh exploded");
    },
  });
  const payload = await provider(ctx(), "q");
  assert.equal(payload.error, "gh exploded");
  assert.deepEqual(payload.users, [{ login: "author" }]);
});

void test("a failed remote lookup is not cached — the next call retries", async () => {
  let calls = 0;
  const provider = makeMentionable({
    key: (c) => c.key,
    participants: async () => [],
    remote: async () => {
      calls++;
      if (calls === 1) throw new Error("down");
      return [{ login: "ok" }];
    },
  });
  const first = await provider(ctx(), "q");
  assert.equal(first.error, "down");
  const second = await provider(ctx(), "q");
  assert.equal(second.error, undefined);
  assert.deepEqual(second.users, [{ login: "ok" }]);
  assert.equal(calls, 2);
});

void test("caches a successful merge per (context, query) within the TTL", async () => {
  let calls = 0;
  let clock = 0;
  const provider = makeMentionable({
    key: (c) => c.key,
    participants: async () => [],
    remote: async (c, query) => {
      calls++;
      return [{ login: `${c.key}-${query || "none"}` }];
    },
    ttlMs: 300_000,
    now: () => clock,
  });

  await provider(ctx(), "om");
  await provider(ctx(), "om");
  await provider(ctx(), "OM  "); // trimmed + lowercased into the same key
  assert.equal(calls, 1);

  await provider(ctx(), "other");
  assert.equal(calls, 2, "a different query fragment is its own cache entry");

  await provider(ctx("octo/purr#2"), "om");
  assert.equal(calls, 3, "a different PR context is its own cache entry");

  clock = 300_001;
  await provider(ctx(), "om");
  assert.equal(calls, 4, "an expired entry re-fetches");
});

void test("participants are cached per PR only — independent of the query fragment", async () => {
  let participantCalls = 0;
  let remoteCalls = 0;
  const provider = makeMentionable({
    key: (c) => c.key,
    participants: async () => {
      participantCalls++;
      return [{ login: "author" }];
    },
    remote: async (c, query) => {
      remoteCalls++;
      return [{ login: `${c.key}-${query}` }];
    },
    ttlMs: 300_000,
  });

  // Every keystroke in the popup is a distinct query fragment — participants
  // must not be refetched (that's `reviewPayload`'s three gh calls) for each
  // one; only the fragment-scoped remote lookup should.
  await provider(ctx(), "o");
  await provider(ctx(), "oc");
  await provider(ctx(), "oct");
  await provider(ctx(), "octo");
  assert.equal(participantCalls, 1, "participants fetched once for the whole PR");
  assert.equal(remoteCalls, 4, "remote re-queries per distinct fragment");

  await provider(ctx("octo/purr#2"), "o");
  assert.equal(participantCalls, 2, "a different PR context gets its own participants fetch");
});

/* --------------------------------------------------------- alwaysAvailable */

void test("alwaysAvailable candidates are merged into every response, regardless of query", async () => {
  const provider = makeMentionable({
    key: (c) => c.key,
    participants: async () => [{ login: "author" }],
    remote: async () => [],
    alwaysAvailable: () => [{ login: "copilot", name: "Copilot", kind: "bot" }],
  });
  const forEmptyQuery = await provider(ctx(), "");
  assert.deepEqual(forEmptyQuery.users, [
    { login: "author" },
    { login: "copilot", name: "Copilot", kind: "bot" },
  ]);
  // The provider itself never narrows by query — that's the CLIENT's job
  // (`filterMentionCandidates`), so a distinct query fragment still gets the
  // same always-available candidates merged in.
  const forOtherQuery = await provider(ctx(), "anything");
  assert.deepEqual(forOtherQuery.users, [
    { login: "author" },
    { login: "copilot", name: "Copilot", kind: "bot" },
  ]);
});

void test("alwaysAvailable is called synchronously — no extra gh call, and it still runs when the remote lookup fails", async () => {
  let alwaysAvailableCalls = 0;
  const provider = makeMentionable({
    key: (c) => c.key,
    participants: async () => [],
    remote: async () => {
      throw new Error("offline");
    },
    alwaysAvailable: () => {
      alwaysAvailableCalls++;
      return [{ login: "claude", kind: "bot" }];
    },
  });
  const payload = await provider(ctx(), "q");
  assert.equal(payload.error, "offline");
  assert.deepEqual(payload.users, [{ login: "claude", kind: "bot" }]);
  assert.equal(alwaysAvailableCalls, 1);
});

void test("a real bot participant keeps its own kind/url — the well-known list's duplicate for the same login changes nothing", async () => {
  const provider = makeMentionable({
    key: (c) => c.key,
    // Represents the fixed `mentionParticipants`: a bot that already
    // commented on THIS pr, correctly kind/url-tagged from real GraphQL
    // `__typename`/`url` data (never guessed from the login string).
    participants: async () => [
      {
        login: "copilot-pull-request-reviewer",
        kind: "bot" as const,
        url: "https://github.com/apps/copilot-pull-request-reviewer",
      },
    ],
    remote: async () => [],
    alwaysAvailable: () => [
      { login: "copilot-pull-request-reviewer", name: "Copilot", kind: "bot" },
    ],
  });
  const payload = await provider(ctx(), "");
  assert.deepEqual(payload.users, [
    {
      login: "copilot-pull-request-reviewer",
      name: "Copilot",
      kind: "bot",
      url: "https://github.com/apps/copilot-pull-request-reviewer",
    },
  ]);
});

void test("a CONFIRMED human participant whose login collides with a well-known bot is never relabeled or relinked", async () => {
  const provider = makeMentionable({
    key: (c) => c.key,
    // A real human named "claude" already commented on this PR —
    // `mentionParticipants` determined via GraphQL `__typename` that she's a
    // `User`, so her entry carries no `kind` at all (not even `kind:
    // undefined` — see `dedupeMentionable`'s own doc on spurious keys).
    participants: async () => [{ login: "claude" }],
    remote: async () => [],
    alwaysAvailable: () => [
      { login: "claude", name: "Claude", kind: "bot", url: "https://github.com/apps/claude" },
    ],
  });
  const payload = await provider(ctx(), "");
  // `kind`/`url` are the fields this test is actually about — neither
  // leaks in. `name` backfilling from the well-known entry (the same
  // "either side can fill in a gap" rule `listMentionableUsers` richer
  // remote data relies on) is unaffected: a cosmetic label at worst, never
  // a wrong bot badge or a wrong (`apps/<slug>`) link.
  assert.deepEqual(payload.users, [{ login: "claude", name: "Claude" }]);
});

void test("concurrent identical requests share one in-flight remote call", async () => {
  let calls = 0;
  let release!: (users: MentionableUser[]) => void;
  const provider = makeMentionable({
    key: (c) => c.key,
    participants: async () => [],
    remote: () => {
      calls++;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  const first = provider(ctx(), "q");
  const second = provider(ctx(), "q");
  await Promise.resolve();
  release([{ login: "a" }]);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.deepEqual(a.users, [{ login: "a" }]);
  assert.deepEqual(b.users, [{ login: "a" }]);
});

void test("the cache is capped, evicting the oldest entries", async () => {
  let calls = 0;
  const provider = makeMentionable({
    key: (c) => c.key,
    participants: async () => [],
    remote: async () => {
      calls++;
      return [];
    },
    ttlMs: Number.MAX_SAFE_INTEGER,
    now: () => 0,
  });

  for (let i = 0; i < 220; i++) await provider(ctx(), `q${i}`);
  assert.equal(calls, 220);

  await provider(ctx(), "q219");
  assert.equal(calls, 220, "a recent query is still cached");
  await provider(ctx(), "q0");
  assert.equal(calls, 221, "the oldest query was evicted by the cap");
});

const hasCandidate = (res: { users: readonly { login: string }[] }) =>
  res.users.some((u) => u.login === "candidate-1");

void test("mentionRemote survives an account change and a sign-out", async (t) => {
  // Spec §5: who can be mentioned in a repository does not depend on the viewer.
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let calls = 0;
  const provider = makeMentionable({
    key: (c) => c.key,
    participants: async () => [{ login: "alice" }],
    remote: async () => {
      calls++;
      return [{ login: `candidate-${calls}` }];
    },
    account,
    scope,
  });

  assert.equal(hasCandidate(await provider(ctx(), "cand")), true);
  assert.equal(calls, 1);

  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  account.advance(60_000);
  await account.lease();
  assert.equal(hasCandidate(await provider(ctx(), "cand")), true);
  assert.equal(calls, 1, "served across the account switch");

  await account.signOut();
  assert.equal(hasCandidate(await provider(ctx(), "cand")), true);
  assert.equal(calls, 1, "served while signed out");
});

void test("mentions: a signed-out answer is not served after sign-in", async (t) => {
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let remoteCalled = false;
  const provider = makeMentionable({
    key: (c) => c.key,
    participants: async () => [{ login: "alice" }],
    remote: async () => {
      if (!account.state() || account.state().kind !== "signed-in") {
        throw new SignedOutError("signed out");
      }
      remoteCalled = true;
      return [{ login: "remote-cand" }];
    },
    account,
    scope,
  });

  await account.signOut();
  const res1 = await provider(ctx(), "cand");
  assert.ok(res1.error);

  await account.useGh(null);
  const res2 = await provider(ctx(), "cand");
  assert.equal(res2.error, undefined);
  assert.equal(remoteCalled, true);
  assert.equal(
    res2.users.some((u) => u.login === "remote-cand"),
    true,
  );
});

void test("mentions: the author-only fallback is retried on the next request", async (t) => {
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let participantCalls = 0;
  let succeedParticipants = false;

  const provider = makeMentionable({
    key: (c) => c.key,
    participants: async () => {
      participantCalls++;
      if (!succeedParticipants) {
        // author-only fallback after a failed review read is classified as failure
        return { kind: "failure" as const, value: [{ login: "author" }] };
      }
      return { kind: "ok" as const, value: [{ login: "author" }, { login: "commenter" }] };
    },
    remote: async () => [],
    account,
    scope,
  });

  const res1 = await provider(ctx(), "");
  assert.equal(participantCalls, 1);
  assert.deepEqual(res1.users, [{ login: "author" }]);

  // Second request: fallback was failure, so it must be retried immediately (failureTtlMs = 0)
  succeedParticipants = true;
  const res2 = await provider(ctx(), "");
  assert.equal(participantCalls, 2, "the author-only fallback must be retried on next request");
  assert.deepEqual(res2.users, [{ login: "author" }, { login: "commenter" }]);

  // Third request: ok result was cached (okTtlMs = 5m), so no new call
  const res3 = await provider(ctx(), "");
  assert.equal(participantCalls, 2, "ok result must be cached");
  assert.deepEqual(res3.users, [{ login: "author" }, { login: "commenter" }]);
});

void test("mentionRemote gates a lookup on the account that fetched it", async () => {
  let defaultGen = 1;
  let fetchingGen = 1;
  const defaultAccount: CacheAccount = {
    generation: () => defaultGen,
    registerScoped: () => () => {},
  };
  const fetching: CacheAccount = { generation: () => fetchingGen, registerScoped: () => () => {} };
  let calls = 0;
  let release!: (users: MentionableUser[]) => void;
  const provider = makeMentionable({
    key: (c) => c.key,
    participants: async () => [],
    remote: () => {
      calls++;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
    account: defaultAccount,
    accountOf: () => fetching,
  });

  const moved = provider(ctx(), "q");
  await Promise.resolve();
  fetchingGen++;
  release([{ login: "late" }]);
  await moved;
  const again = provider(ctx(), "q");
  await Promise.resolve();
  assert.equal(calls, 2, "the fetching account moved: the lookup was not stored");
  defaultGen++;
  release([{ login: "kept" }]);
  await again;
  assert.deepEqual((await provider(ctx(), "q")).users, [{ login: "kept" }]);
  assert.equal(calls, 2, "the default account moving does not drop it");
});
