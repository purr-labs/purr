import { test } from "node:test";
import assert from "node:assert/strict";

import { mapBounded } from "../src/mapBounded.ts";

void test("mapBounded keeps order and runs at most `limit` at once", async () => {
  let running = 0;
  let peak = 0;
  const out = await mapBounded([5, 1, 4, 2, 3], 2, async (n) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, n));
    running--;
    return n * 10;
  });
  assert.deepEqual(out, [50, 10, 40, 20, 30]);
  assert.equal(peak, 2);
});

void test("mapBounded rejects with the first failure and starts nothing after it", async () => {
  const started: number[] = [];
  await assert.rejects(
    mapBounded([1, 2, 3, 4, 5, 6], 2, async (n) => {
      started.push(n);
      await new Promise((resolve) => setTimeout(resolve, n === 1 ? 1 : 30));
      if (n === 1) throw new Error("item 1 failed");
      return n;
    }),
    /item 1 failed/,
  );
  // Item 2 was already running beside the failure; nothing else began.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(started, [1, 2]);
});

void test("mapBounded over nothing runs nothing", async () => {
  assert.deepEqual(await mapBounded([], 4, () => Promise.reject(new Error("never"))), []);
});
