import { test } from "node:test";
import assert from "node:assert/strict";

import type { MentionableUser } from "@purr/api-types";

import { createMentionableProvider, dedupeMentionable } from "../src/mentions.ts";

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

void test('dedupeMentionable backfills kind: "bot" from either side — a real participant hit must not lose the badge', () => {
  // The well-known-bots entry (no avatarUrl, `kind: "bot"`) lands SECOND here,
  // mirroring `createMentionableProvider`'s merge order (participants, then
  // remote, then `alwaysAvailable()` last) — the plain participant entry for
  // a bot that already commented on THIS pr must still end up badged.
  const users: MentionableUser[] = [
    { login: "copilot-pull-request-reviewer" },
    { login: "copilot-pull-request-reviewer", name: "Copilot", kind: "bot" },
  ];
  assert.deepEqual(dedupeMentionable(users), [
    { login: "copilot-pull-request-reviewer", name: "Copilot", kind: "bot" },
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

void test("merges and dedupes participants with the remote lookup", async () => {
  const provider = createMentionableProvider<FakeContext>({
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
  const provider = createMentionableProvider<FakeContext>({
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
  const provider = createMentionableProvider<FakeContext>({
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
  const provider = createMentionableProvider<FakeContext>({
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
  const provider = createMentionableProvider<FakeContext>({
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
  const provider = createMentionableProvider<FakeContext>({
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
  const provider = createMentionableProvider<FakeContext>({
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

void test("a real participant for a well-known bot's login is deduped with (and keeps) the alwaysAvailable badge", async () => {
  const provider = createMentionableProvider<FakeContext>({
    key: (c) => c.key,
    // The bot already commented on THIS pr, so it also shows up as a plain
    // (unbadged) participant — the merge must still end up with one badged
    // entry, not two rows for the same login.
    participants: async () => [{ login: "copilot-pull-request-reviewer" }],
    remote: async () => [],
    alwaysAvailable: () => [{ login: "copilot-pull-request-reviewer", kind: "bot" }],
  });
  const payload = await provider(ctx(), "");
  assert.deepEqual(payload.users, [{ login: "copilot-pull-request-reviewer", kind: "bot" }]);
});

void test("concurrent identical requests share one in-flight remote call", async () => {
  let calls = 0;
  let release!: (users: MentionableUser[]) => void;
  const provider = createMentionableProvider<FakeContext>({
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
  const provider = createMentionableProvider<FakeContext>({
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
