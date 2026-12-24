import { test } from "node:test";
import assert from "node:assert/strict";
import { countsForReview, scopeTally, type FileCoverage } from "../src/coverage.ts";

const cov = (path: string, over: Partial<FileCoverage> = {}): FileCoverage => ({
  path,
  covered: 0,
  total: 0,
  outstanding: 0,
  reviewed: false,
  ...over,
});
const file = (path: string, additions: number, deletions: number, generated = false) => ({
  path,
  additions,
  deletions,
  generated,
});

void test("countsForReview: absent and ordinary entries count; nothingToReview does not", () => {
  assert.equal(countsForReview(undefined), true);
  assert.equal(countsForReview(cov("a")), true);
  assert.equal(countsForReview(cov("a", { nothingToReview: true })), false);
});

void test("scopeTally shown mode uses numstat churn; absent coverage counts with nothing covered", () => {
  const t = scopeTally(
    [file("a", 3, 1), file("b", 2, 0)],
    new Map([["a", cov("a", { covered: 5, total: 6 })]]),
    "shown",
  );
  assert.deepEqual(t.counted, ["a", "b"]);
  assert.equal(t.reviewed, 0);
  // "a" was repaired: 6 rows on screen for git's 4, and 5 of 6 is 3 of 4.
  assert.deepEqual(t.lines, { total: 6, reviewed: 3 });
});

void test("scopeTally hidden mode uses coverage.total and skips nothingToReview", () => {
  const t = scopeTally(
    [file("a", 3, 1), file("ws", 4, 4), file("b", 1, 0)],
    new Map([
      ["a", cov("a", { covered: 2, total: 2, reviewed: true })],
      ["ws", cov("ws", { nothingToReview: true })],
    ]),
    "hidden",
  );
  assert.deepEqual(t.counted, ["a", "b"]);
  assert.equal(t.reviewed, 1);
  assert.deepEqual(t.lines, { total: 2, reviewed: 2 });
});

void test("scopeTally: a reviewed file counts all its units; generated files leave the excluding total", () => {
  const t = scopeTally(
    [file("a", 3, 1), file("gen", 10, 0, true)],
    new Map([
      ["a", cov("a", { covered: 1, total: 4, reviewed: true })],
      ["gen", cov("gen", { covered: 5, total: 10 })],
    ]),
    "shown",
  );
  assert.deepEqual(t.lines, { total: 14, reviewed: 9 });
  assert.deepEqual(t.linesExcludingGenerated, { total: 4, reviewed: 4 });
});
