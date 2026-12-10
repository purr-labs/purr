import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  baseBuildSteps,
  budgetDecided,
  compareToBase,
  compareToBudgets,
  headGrammarsProblem,
  median,
  // @ts-expect-error — a plain .mjs module without types
} from "../perf/perf.mjs";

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

void test("a median of five is decided once three runs land on the same side of the budget", () => {
  assert.equal(budgetDecided([10, 12], 50, 5), false);
  assert.equal(budgetDecided([10, 12, 49], 50, 5), true);
  assert.equal(budgetDecided([10, 60, 12], 50, 5), false);
  assert.equal(budgetDecided([60, 70, 80], 50, 5), true);
  assert.equal(budgetDecided([10, 60, 12, 70], 50, 5), false);
  assert.equal(budgetDecided([10, 60, 12, 70, 12], 50, 5), true);
});

void test("an even run count is decided only when its middle pair is", () => {
  assert.equal(budgetDecided([10, 10], 50, 4), false);
  assert.equal(budgetDecided([10, 10, 10], 50, 4), true);
  assert.equal(budgetDecided([60, 60, 60], 50, 4), true);
});

void test("a metric a scenario never reported is decided: the check fails it", () => {
  assert.equal(budgetDecided(undefined, 50, 5), true);
});

// `--base` installs with lifecycle scripts off, which skips `prepare` and with
// it Panda's codegen: the web build then failed on a missing `styled-system`.
// The base must also be built as this checkout is (`build:web:perf`, which
// installs the probe scenarios wait on) and highlight with grammars built from
// its own sources, or the comparison measures the setup, not the change.
void test("a base checkout is built like this one before it is measured", () => {
  const scripts = {
    codegen: "panda codegen",
    "build:web:perf": "vite build",
    "build:grammars": "x",
  };
  const base = { ref: "main", scripts, headHasGrammars: true, headGrammarsFitBase: true };
  assert.deepEqual(baseBuildSteps(base), ["install", "codegen", "build:web:perf", "copy-grammars"]);
  // Same manifest but another compiler or build script: the base builds its own.
  assert.deepEqual(baseBuildSteps({ ...base, headGrammarsFitBase: false }), [
    "install",
    "codegen",
    "build:web:perf",
    "build:grammars",
  ]);
  // Without grammars here, neither side highlights; a base before Panda has no
  // codegen to run.
  assert.deepEqual(baseBuildSteps({ ...base, headHasGrammars: false }), [
    "install",
    "codegen",
    "build:web:perf",
  ]);
  assert.deepEqual(
    baseBuildSteps({
      ...base,
      scripts: { "build:web:perf": "vite build" },
      headHasGrammars: false,
    }),
    ["install", "build:web:perf"],
  );
  // Grammars that don't fit a base that can't build its own: one side would highlight
  // and the other not, so it isn't measured at all.
  assert.throws(
    () =>
      baseBuildSteps({
        ...base,
        headGrammarsFitBase: false,
        scripts: { "build:web:perf": "vite build" },
      }),
    /main has no build:grammars/,
  );
  // A base that can't build the probe isn't measured at all.
  assert.throws(
    () => baseBuildSteps({ ...base, scripts: { "build:web": "vite build" } }),
    /main has no build:web:perf/,
  );
});

// A dist left from another ref (gitignored, so it survives a branch switch)
// that matches the base's sources would be copied to the base: both sides
// would run the same old grammars and hide the branch's change.
void test("--base refuses grammars not built from this checkout", () => {
  assert.equal(
    headGrammarsProblem({ headHasGrammars: false, fitsHead: false, verified: false }),
    null,
  );
  assert.equal(
    headGrammarsProblem({ headHasGrammars: true, fitsHead: true, verified: true }),
    null,
  );
  assert.match(
    headGrammarsProblem({ headHasGrammars: true, fitsHead: false, verified: true }) ?? "",
    /wasn't built from this checkout's grammar sources/,
  );
  assert.match(
    headGrammarsProblem({ headHasGrammars: true, fitsHead: true, verified: false }) ?? "",
    /fails verification/,
  );
});
