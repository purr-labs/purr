// test/marksHiddenOnly.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { updateMarksForBlobPair } from "../src/marks.ts";
import type { RelationTarget } from "../src/incarnations.ts";
import type { ReviewState } from "../src/state.ts";

const state = (): ReviewState => ({ collapsed: [], notes: [], marks: [], acks: [] });

const target: RelationTarget = {
  incarnation: null,
  path: "a.ts",
  oldPath: null,
  claimed: new Set(["a.ts"]),
};

const base = {
  oldBlob: "o",
  newBlob: "n",
  markedAt: "h",
  path: "a.ts",
  context: "head",
  target,
};

const byRange = (
  a: readonly [readonly [number, number] | null, boolean],
  b: readonly [readonly [number, number] | null, boolean],
): number => (a[0]?.[0] ?? 0) - (b[0]?.[0] ?? 0);

void test("adjacent ordinary and hidden-only ticks stay two records", async () => {
  const s = state();
  await updateMarksForBlobPair(s, {
    ...base,
    changes: [{ side: "RIGHT", start: 11, end: 11, on: true }],
  });
  await updateMarksForBlobPair(s, {
    ...base,
    hiddenOnly: true,
    changes: [{ side: "RIGHT", start: 10, end: 10, on: true }],
  });
  const ranges = s.marks.map((m) => [m.newRange, m.hiddenOnly ?? false] as const).toSorted(byRange);
  assert.deepEqual(ranges, [
    [[10, 10], true],
    [[11, 11], false],
  ]);
});

void test("an uncheck removes both kinds on its lines", async () => {
  const s = state();
  await updateMarksForBlobPair(s, {
    ...base,
    changes: [{ side: "RIGHT", start: 1, end: 5, on: true }],
  });
  await updateMarksForBlobPair(s, {
    ...base,
    hiddenOnly: true,
    changes: [{ side: "RIGHT", start: 6, end: 8, on: true }],
  });
  await updateMarksForBlobPair(s, {
    ...base,
    changes: [{ side: "RIGHT", start: 4, end: 7, on: false }],
  });
  const ranges = s.marks.map((m) => [m.newRange, m.hiddenOnly ?? false] as const).toSorted(byRange);
  assert.deepEqual(ranges, [
    [[1, 3], false],
    [[8, 8], true],
  ]);
});

void test("a re-tick of the same hidden-only range keeps its record", async () => {
  const s = state();
  const tick = {
    ...base,
    hiddenOnly: true,
    changes: [{ side: "RIGHT" as const, start: 3, end: 3, on: true }],
  };
  await updateMarksForBlobPair(s, tick);
  const id = s.marks[0]!.id;
  await updateMarksForBlobPair(s, tick);
  assert.equal(s.marks.length, 1);
  assert.equal(s.marks[0]!.id, id);
});
