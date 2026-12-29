// Which changes are open in a purr, and what is said about them to the others, which go by it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { createOpenChanges } from "../src/ai/openChanges.ts";

/** Tabs and leases a test sets, and marks it lets through or refuses one by one. */
const world = (saved: string[] = []) => {
  const leased = new Set<string>();
  const closed: string[] = [];
  const marks: { change: string; done: (isMarked: boolean) => void }[] = [];
  const open = createOpenChanges({
    saved: () => new Set(saved),
    leased: () => leased,
    mark: (change) => {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      marks.push({ change, done: resolve });
      return promise;
    },
    onClosed: (change) => void closed.push(change),
  });
  /** Answers every mark asked for since; says which. */
  const answer = (isMarked: boolean): string[] =>
    marks.splice(0).map(({ change, done }) => {
      done(isMarked);
      return change;
    });
  return { open, leased, closed, marks, answer };
};

void test("a change closed by its last lease is waited for until its mark is made", async () => {
  const { open, leased, closed, answer } = world();
  leased.add("a");
  const listing = open.listed(["a"]);
  answer(true);
  await listing;
  const emptied = open.listed([]);
  assert.deepEqual(answer(true), []);
  await emptied;
  assert.deepEqual(closed, [], "a window still shows it");
  leased.clear();
  const looking = open.look();
  assert.deepEqual(closed, ["a"]);
  // Purr quits before that is made: it is among those that are marked then.
  assert.deepEqual([...open.here()], ["a"]);
  const quitting = open.settle();
  assert.deepEqual(answer(true), ["a", "a"]);
  await Promise.all([looking, quitting]);
  assert.deepEqual([...open.here()], []);
});

void test("the other way around, it is closed by the list", async () => {
  const { open, leased, closed, answer } = world(["a", "b"]);
  leased.add("a");
  await open.look();
  leased.clear();
  await open.look();
  assert.deepEqual(closed, [], "its tab is still there");
  const listing = open.listed(["b"]);
  assert.deepEqual([closed, [...open.here()].toSorted()], [["a"], ["a", "b"]]);
  assert.deepEqual(answer(true).toSorted(), ["a", "b"]);
  await listing;
  assert.deepEqual([...open.here()], ["b"]);
});

void test("a mark that failed is made again, also when an older one of it works out", async () => {
  const { open, leased, marks, answer } = world();
  const listing = open.listed(["a"]);
  const [older] = marks.splice(0);
  leased.clear();
  const closing = open.listed([]);
  assert.deepEqual(answer(false), ["a"]);
  older?.done(true);
  await Promise.all([listing, closing]);
  assert.deepEqual([...open.here()], ["a"], "for all others know, it is still open");
  const again = open.settle();
  assert.deepEqual(answer(true), ["a"]);
  await again;
  await open.settle();
  assert.deepEqual([marks, [...open.here()]], [[], []]);
});
