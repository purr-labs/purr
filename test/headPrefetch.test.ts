import { test } from "node:test";
import assert from "node:assert/strict";
import { createHeadPrefetch } from "../src/headPrefetch.ts";
import type { Session } from "../src/review.ts";

const ref = { owner: "o", repo: "r", number: 1 };
const session = (history: "full" | "shallow", managed = true): Session =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only fields the prefetch controller reads are needed
  ({ head: "old", dir: "/clone", clone: { history, managed } }) as Session;

void test("a moved head starts one prefetch, including across repeated polls", async () => {
  const current = session("full");
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  const prefetch = createHeadPrefetch({
    sessionFor: () => current,
    generation: () => 1,
    fetch: async () => {
      calls++;
      await gate.promise;
    },
  });
  prefetch(ref, "new", () => true);
  prefetch(ref, "new", () => true);
  assert.equal(calls, 1);
  gate.resolve();
  await gate.promise;
  await new Promise((resolve) => setImmediate(resolve));
  prefetch(ref, "new", () => true);
  assert.equal(calls, 1);
});

void test("untracked and shallow sessions do not prefetch", () => {
  let current: Session | undefined;
  let calls = 0;
  const prefetch = createHeadPrefetch({
    sessionFor: () => current,
    generation: () => 1,
    fetch: async () => {
      calls++;
    },
  });
  prefetch(ref, "new", () => true);
  current = session("shallow");
  prefetch(ref, "new", () => true);
  current = session("full", false);
  prefetch(ref, "new", () => true);
  assert.equal(calls, 0);
});

void test("account and session changes invalidate queued work", async () => {
  let current = session("full");
  let gen = 1;
  let valid: (() => boolean) | undefined;
  const prefetch = createHeadPrefetch({
    sessionFor: () => current,
    generation: () => gen,
    fetch: async (_session, _head, isCurrent) => {
      valid = isCurrent;
    },
  });
  prefetch(ref, "new", () => true);
  assert.equal(valid?.(), true);
  gen++;
  assert.equal(valid?.(), false);
  gen--;
  current = session("full");
  assert.equal(valid?.(), false);
});

void test("a later head is prefetched after an in-flight fetch finishes", async () => {
  const current = session("full");
  const gate = Promise.withResolvers<void>();
  const calls: string[] = [];
  let pollCurrent = true;
  const prefetch = createHeadPrefetch({
    sessionFor: () => current,
    generation: () => 1,
    fetch: async (_session, head) => {
      calls.push(head);
      if (head === "one") await gate.promise;
    },
  });
  prefetch(ref, "one", () => true);
  prefetch(ref, "two", () => pollCurrent);
  pollCurrent = false;
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["one", "two"]);
});

void test("a newer head seen after a finished prefetch is prefetched too, though the session still shows an older one", async () => {
  const current = session("full");
  const calls: string[] = [];
  const prefetch = createHeadPrefetch({
    sessionFor: () => current,
    generation: () => 1,
    fetch: async (_session, head) => {
      calls.push(head);
    },
  });
  prefetch(ref, "one", () => true);
  await new Promise((resolve) => setImmediate(resolve));
  // The session still shows "old"; "one" is already local. A newer push must still be fetched.
  prefetch(ref, "two", () => true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["one", "two"]);
});

void test("a failed prefetch is retried when the next poll sees the same head", async () => {
  const current = session("full");
  const calls: string[] = [];
  let fail = true;
  const prefetch = createHeadPrefetch({
    sessionFor: () => current,
    generation: () => 1,
    fetch: async (_session, head) => {
      calls.push(head);
      if (fail) throw new Error("network down");
    },
  });
  const quiet = console.error;
  console.error = () => {};
  try {
    prefetch(ref, "one", () => true);
    await new Promise((resolve) => setImmediate(resolve));
    fail = false;
    prefetch(ref, "one", () => true);
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    console.error = quiet;
  }
  assert.deepEqual(calls, ["one", "one"]);
});

void test("a prefetch is abandoned when its session's account changes", async () => {
  const first = session("full");
  const second = session("full");
  const refs = { first: { ...ref, number: 1 }, second: { ...ref, number: 2 } };
  // Each session is fetched as an account of its own.
  const generations = new Map<Session, number>([
    [first, 1],
    [second, 1],
  ]);
  const valid = new Map<Session, () => boolean>();
  const prefetch = createHeadPrefetch({
    sessionFor: (r) => (r.number === 1 ? first : second),
    generation: (s) => generations.get(s) ?? -1,
    fetch: async (s, _head, isCurrent) => {
      valid.set(s, isCurrent);
    },
  });
  prefetch(refs.first, "new", () => true);
  prefetch(refs.second, "new", () => true);
  assert.equal(valid.get(first)?.(), true);
  assert.equal(valid.get(second)?.(), true);
  generations.set(first, 2);
  assert.equal(valid.get(first)?.(), false, "the first session's account moved");
  assert.equal(valid.get(second)?.(), true, "the second session's account did not");
});
