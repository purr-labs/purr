import { strict as assert } from "node:assert";
import { test } from "node:test";

// @ts-expect-error — a plain .mjs module without types
import { compareToBase, compareToBudgets, median } from "../perf/perf.mjs";

void test("median of an odd and an even sample", () => {
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

void test("a metric over its budget fails; at or under passes", () => {
  const rows = compareToBudgets(
    { "single-full-scroll": { maxFrameMs: 51, p95FrameMs: 33 } },
    { "single-full-scroll": { maxFrameMs: 50, p95FrameMs: 33 } },
  );
  assert.deepEqual(
    rows.map((row: { metric: string; ok: boolean }) => [row.metric, row.ok]),
    [
      ["maxFrameMs", false],
      ["p95FrameMs", true],
    ],
  );
});

void test("a budget with no measurement fails, so a broken scenario cannot pass silently", () => {
  const rows = compareToBudgets({}, { "hover-scroll": { maxFrameMs: 50 } });
  assert.equal(rows[0].ok, false);
});

void test("against a base, a regression beyond max(5%, the base's spread) fails", () => {
  const rows = compareToBase(
    { s: { a: [110, 111, 112], b: [104, 105, 106] } },
    { s: { a: [100, 100, 100], b: [100, 95, 105] } },
  );
  const byMetric = Object.fromEntries(
    rows.map((row: { metric: string; ok: boolean }) => [row.metric, row.ok]),
  );
  // a: 111 vs 100, bound max(5, 0) → fails. b: 105 vs 100, bound max(5, 10) → passes.
  assert.deepEqual(byMetric, { a: false, b: true });
});
