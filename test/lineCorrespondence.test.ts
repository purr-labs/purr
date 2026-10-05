// Which old line is a line's previous version: the spec's fixtures
// (design 2026-10-03 §2.4), each with its outcome fixed.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  informativeTokens,
  previousLine,
  type CorrespondenceInput,
  type PreviousLine,
} from "../src/lineCorrespondence.ts";

const input = (
  oldLines: string[],
  newLines: string[],
  tracked: number,
  extra: Partial<CorrespondenceInput> = {},
): CorrespondenceInput => ({
  oldLines,
  newLines,
  tracked,
  before: { old: [], new: [] },
  after: { old: [], new: [] },
  whitespace: "all",
  ...extra,
});

const matched = (oldIndex: number, rest: Partial<Extract<PreviousLine, { kind: "matched" }>>) => ({
  kind: "matched" as const,
  oldIndex,
  confidence: "likely" as const,
  shape: "line" as const,
  whitespaceOnly: false,
  ...rest,
});

void test("an in-place edit is a likely match", () => {
  assert.deepEqual(
    previousLine(input(["const total = price * qty;"], ["const total = price * quantity;"], 0)),
    matched(0, {}),
  );
});

void test("an unchanged line inside a hunk is exact", () => {
  assert.deepEqual(
    previousLine(input(["a();", "keep(x);", "b();"], ["keep(x);", "c();"], 0)),
    matched(1, { confidence: "exact" }),
  );
});

void test("a rename of an identifier crossing the line is followed", () => {
  assert.deepEqual(
    previousLine(
      input(["return computeTotal(order, taxRate);"], ["return computeTotals(order, taxRate);"], 0),
    ),
    matched(0, {}),
  );
});

void test("both halves of a split line point at the original line", () => {
  const old = ["const result = calculate(alpha, beta);"];
  const halves = ["const result = calculate(alpha,", "  beta);"];
  assert.deepEqual(previousLine(input(old, halves, 0)), matched(0, { shape: "split" }));
  assert.deepEqual(previousLine(input(old, halves, 1)), matched(0, { shape: "split" }));
});

void test("a nearby line reusing a name doesn't make an edit a split", () => {
  assert.deepEqual(
    previousLine(input(["const x = compute(a);"], ["const x = compute(a, b);", "return x;"], 0)),
    matched(0, {}),
  );
});

void test("a symmetric join is ambiguous", () => {
  assert.deepEqual(previousLine(input(["log(x);", "log(x);"], ["log(x, x);"], 0)), {
    kind: "ambiguous",
  });
});

void test("a distinct join is joined from 2 lines, following the first", () => {
  assert.deepEqual(
    previousLine(input(["const a = 1;", "const b = 2;"], ["const a = 1, b = 2;"], 0)),
    matched(0, { shape: "joined", joinedCount: 2 }),
  );
});

void test("a duplicated old line counts once toward a join", () => {
  assert.deepEqual(
    previousLine(
      input(["const a = 1;", "const b = 2;", "const b = 2;"], ["const a = 1, b = 2;"], 0),
    ),
    matched(0, { shape: "joined", joinedCount: 2 }),
  );
});

void test("a join whose lines cover little of the tracked line is not a join", () => {
  const result = previousLine(
    input(
      ["alpha(beta);", "gamma(delta);"],
      ["omega(alpha, beta, gamma, delta, eps, zeta, eta, theta, iota, kappa, lambda, mu, nu);"],
      0,
    ),
  );
  assert.ok(result.kind !== "matched" || result.shape !== "joined", JSON.stringify(result));
});

void test("a line close to one of two similar lines is likely that one, not joined", () => {
  assert.deepEqual(
    previousLine(
      input(
        ["process(alpha, beta, gamma);", "process(alpha, beta, delta);"],
        ["process(alpha, beta, gamma, extra);"],
        0,
      ),
    ),
    matched(0, {}),
  );
});

void test("a call unrelated to every old line is no match", () => {
  assert.deepEqual(
    previousLine(input(["fetchData();", "computeTotal();"], ["renderWidget();"], 0)),
    { kind: "no-match" },
  );
});

void test("identical blank candidates are told apart by neighbours, or ambiguous, never by position", () => {
  const old = ["", "x := 1", "", "y := 2", ""];
  const neu = ["", "x := 1", "", "z := 3", ""];
  const decided = previousLine(input(old, neu, 2));
  assert.ok(
    decided.kind === "ambiguous" ||
      (decided.kind === "matched" && decided.confidence === "context"),
    JSON.stringify(decided),
  );
  // Neighbours above and below the middle blank line match only at index 2.
  assert.deepEqual(decided, matched(2, { confidence: "context" }));
  // Three blanks with nothing to tell them apart.
  assert.deepEqual(previousLine(input(["", "", ""], [""], 0)), { kind: "ambiguous" });
});

void test("a Python dedent is not whitespace-only", () => {
  const result = previousLine(
    input(["    return value"], ["return value"], 0, { whitespace: "eol" }),
  );
  assert.ok(result.kind !== "matched" || !result.whitespaceOnly, JSON.stringify(result));
});

void test("a JS reindent is whitespace-only", () => {
  assert.deepEqual(
    previousLine(input(["    return value;"], ["  return value;"], 0)),
    matched(0, { confidence: "whitespace", whitespaceOnly: true }),
  );
});

void test("swapped tokens still match: tokens are unordered", () => {
  assert.deepEqual(previousLine(input(["parse(value)"], ["value(parse)"], 0)), matched(0, {}));
});

void test("prCreate's signature becoming createRun's stops at the bar (a known stop)", () => {
  assert.deepEqual(
    previousLine(
      input(
        ["func prCreate(cmd *cobra.Command, _ []string) error {"],
        ["func createRun(opts *CreateOptions) error {"],
        0,
      ),
    ),
    { kind: "no-match" },
  );
});

void test("lines identical only past character 500 are not exact", () => {
  const prefix = "x".repeat(500);
  const result = previousLine(input([`${prefix}aaa`], [`${prefix}bbb`], 0));
  assert.ok(result.kind !== "matched" || result.confidence !== "exact", JSON.stringify(result));
});

void test("an empty old side is an insertion", () => {
  assert.deepEqual(previousLine(input([], ["new();"], 0)), { kind: "insertion" });
});

void test("a hunk too large for similarity is too-large once exact tiers can't decide", () => {
  const old = Array.from({ length: 2001 }, (_, i) => `old${i}();`);
  assert.deepEqual(previousLine(input(old, ["fresh();"], 0)), { kind: "too-large" });
  // …but an exact line still decides.
  assert.deepEqual(previousLine(input(old, ["old7();"], 0)), matched(7, { confidence: "exact" }));
});

const ident = (line: number, k: number): string => `someRatherLongIdentifierName_${line}_${k}`;

void test("100 old lines of 40 long identifiers return within budget", () => {
  const old = Array.from({ length: 100 }, (_line, i) =>
    Array.from({ length: 40 }, (_token, k) => ident(i, k)).join(" + "),
  );
  const tracked = Array.from({ length: 40 }, (_token, k) => ident(50, k) + "x").join(" + ");
  const started = performance.now();
  previousLine(input(old, [tracked], 0));
  assert.ok(performance.now() - started < 2000, "well inside a worker's budget");
});

void test("keywords are not informative tokens; literals and identifiers are", () => {
  assert.deepEqual(informativeTokens('const x = foo("bar", 42) if return'), [
    "x",
    "foo",
    '"bar"',
    "42",
  ]);
});

void test("a long hunk never leaves the right line out of the candidates", () => {
  const old = Array.from({ length: 240 }, (_, i) => `discard_${i}();`);
  old[0] = "return collect(alpha, beta, gamma, wrongTarget);";
  old[220] = "return collect(alpha, beta, gamma, targetItem);";
  // Both lines are scored: too close to call, so no confident wrong answer.
  const result = previousLine(input(old, ["return collect(alpha, beta, gamma, targetItems);"], 0));
  assert.ok(result.kind !== "matched" || result.oldIndex === 220, JSON.stringify(result));
  // With the near-miss gone, the far line is found.
  old[0] = "discard_0();";
  assert.deepEqual(
    previousLine(input(old, ["return collect(alpha, beta, gamma, targetItems);"], 0)),
    matched(220, {}),
  );
});

void test("an identical twin past the candidate cut still makes the match ambiguous", () => {
  const twin = "process(alpha, beta, old);";
  // 199 lines sharing as many tokens, nearer by position, push the second
  // twin out of a cut made by shared tokens and position alone.
  const near = Array.from(
    { length: 199 },
    (_, i) =>
      `process(alpha, beta, ${Array.from({ length: 20 }, (_unused, j) => `z${i}Q${j}`).join(", ")});`,
  );
  const old = [twin, ...near, twin];
  assert.deepEqual(previousLine(input(old, ["process(alpha, beta, gamma);"], 0)), {
    kind: "ambiguous",
  });
});
