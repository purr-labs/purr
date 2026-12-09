// The CPU cost of deriving the hide-whitespace view from the shown diff
// (src/hideWhitespace.ts, design 2026-12-09 §3) on its three expensive
// shapes: one long re-indented block, many small blocks, and a block the
// matcher gives up on. The input is built in memory, so the timing is the
// derivation alone. Timings are CPU time, not wall-clock, as in the other
// perf files; each case reports its median as a test diagnostic.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import type { DiffFile, DiffLine } from "@purr/api-types";
import { hideWhitespace } from "../src/hideWhitespace.ts";
import { cpuMs } from "./helpers/reviewWritePerfFixture.ts";

// TODO(sign-off): measured and set before merge (plan Task 11).
const REINDENT_BOUND_MS = Number.POSITIVE_INFINITY;
// TODO(sign-off): measured and set before merge (plan Task 11).
const SMALL_BLOCKS_BOUND_MS = Number.POSITIVE_INFINITY;
// TODO(sign-off): measured and set before merge (plan Task 11).
const MANY_SPLITS_BOUND_MS = Number.POSITIVE_INFINITY;
// TODO(sign-off): measured and set before merge (plan Task 11).
const PAST_LIMITS_BOUND_MS = Number.POSITIVE_INFINITY;

const RUNS = 5;

/** One hunk holding `rows`, numbered from line 1 on both sides. */
const fileOf = (rows: readonly ["context" | "del" | "add", string][]): DiffFile => {
  let oldNumber = 1;
  let newNumber = 1;
  const lines: DiffLine[] = rows.map(([type, text]) => {
    const line: DiffLine = {
      type,
      oldNumber: type === "add" ? null : oldNumber,
      newNumber: type === "del" ? null : newNumber,
      text,
    };
    if (type !== "add") oldNumber++;
    if (type !== "del") newNumber++;
    return line;
  });
  return {
    path: "perf.ts",
    oldPath: "perf.ts",
    displayPath: "perf.ts",
    status: "modified",
    binary: false,
    oldBlob: "1".repeat(40),
    newBlob: "2".repeat(40),
    oldMode: "100644",
    newMode: "100644",
    hunks: [{ header: "", oldStart: 1, newStart: 1, lines }],
    additions: lines.filter((l) => l.type === "add").length,
    deletions: lines.filter((l) => l.type === "del").length,
  };
};

/** The median CPU time of `RUNS` derivations of `file` at `context`. */
const medianMs = (file: DiffFile, context: number): number => {
  const times = Array.from({ length: RUNS }, () => {
    const start = cpuMs();
    hideWhitespace(file, "all", context);
    return cpuMs() - start;
  });
  return times.toSorted((a, b) => a - b)[Math.floor(RUNS / 2)]!;
};

const measure = (
  t: TestContext,
  name: string,
  file: DiffFile,
  bound: number,
  context = 3,
): void => {
  const ms = medianMs(file, context);
  t.diagnostic(`${name}: median ${ms.toFixed(1)} ms CPU over ${RUNS} runs`);
  assert.ok(ms <= bound, `${name}: ${ms.toFixed(1)} ms exceeds ${bound} ms`);
};

void test("a 5,000-line re-indented block derives within its bound", (t) => {
  const body = Array.from({ length: 5_000 }, (_, i) => `const value${i} = compute(${i});`);
  const file = fileOf([
    ...body.map((text): ["del", string] => ["del", text]),
    ...body.map((text): ["add", string] => ["add", `  ${text}`]),
  ]);
  assert.equal(hideWhitespace(file, "all", 3).outcome, "emptied");
  measure(t, "5,000-line re-indent", file, REINDENT_BOUND_MS);
});

void test("2,000 small blocks derive within their bound", (t) => {
  const rows: ["context" | "del" | "add", string][] = [];
  for (let i = 0; i < 2_000; i++) {
    rows.push(["context", `// before ${i}`], ["context", `// gap ${i}`]);
    rows.push(["del", `call(${i});`], ["add", `  call(${i});`]);
    rows.push(["del", `old(${i});`], ["add", `next(${i});`]);
  }
  const file = fileOf(rows);
  assert.equal(hideWhitespace(file, "all", 3).outcome, "reduced");
  measure(t, "2,000 small blocks", file, SMALL_BLOCKS_BOUND_MS);
});

void test("one shown hunk cut into 5,000 hidden hunks derives within its bound", (t) => {
  const rows: ["context" | "del" | "add", string][] = [];
  for (let i = 0; i < 5_000; i++) {
    rows.push(["del", `x${i}`], ["del", `  r${i}a`], ["del", `  r${i}b`]);
    rows.push(["add", `y${i}`], ["add", `    r${i}a`], ["add", `    r${i}b`]);
    rows.push(["context", `k${i}`]);
  }
  const file = fileOf(rows);
  assert.equal(hideWhitespace(file, "all", 1).file?.hunks.length, 5_000);
  measure(t, "5,000 hidden hunks from one", file, MANY_SPLITS_BOUND_MS, 1);
});

void test("a block past the matcher's limits gives up within its bound", (t) => {
  const file = fileOf([
    ...Array.from({ length: 3_000 }, (_, i): ["del", string] => ["del", `old line ${i}`]),
    ...Array.from({ length: 3_000 }, (_, i): ["add", string] => ["add", `new line ${i}`]),
  ]);
  assert.equal(hideWhitespace(file, "all", 3).outcome, "unchanged");
  measure(t, "past the limits", file, PAST_LIMITS_BOUND_MS);
});
