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
