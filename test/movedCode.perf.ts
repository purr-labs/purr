// Move detection on a long moved block whose calls were reflowed: islands of
// unchanged lines, each followed by a call joined from three lines onto one.
// The passes find each island as its own move; joining them across the
// reflows walks the chain from every one of those moves. Caching each step,
// and each edge's whole walk, keeps a chain that passes linear in its length.
// On a chain that falls short, every move searches for a passing extent
// within a bounded number of steps; without both the step cache and that
// bound, the search grows quadratically.
// Timings are CPU time, not wall-clock: the suite runs test files in
// parallel, which stretches wall-clock time and CPU time barely.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDiff } from "../src/git.ts";
import { detectMoves, PHASE_B_OPTIONS } from "../src/movedCode.ts";

function reflowedChain(islands: number, islandLines: number): string {
  const before: string[] = [];
  const after: string[] = [];
  for (let i = 0; i < islands; i++) {
    for (let k = 0; k < islandLines; k++) {
      const line = `  const v${i}_${k} = step${i}_${k}(input${i});`;
      before.push(line);
      after.push(line);
    }
    before.push(`  report${i}(`, `    v${i}_0, v${i}_1,`, "  );");
    after.push(`  report${i}(v${i}_0, v${i}_1);`);
  }
  return [
    "diff --git a/src/old.ts b/src/old.ts",
    "--- a/src/old.ts",
    "+++ b/src/old.ts",
    `@@ -1,${before.length + 1} +1,1 @@`,
    ...before.map((l) => `-${l}`),
    " context",
    "diff --git a/src/new.ts b/src/new.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/new.ts",
    `@@ -0,0 +1,${after.length} @@`,
    ...after.map((l) => `+${l}`),
    "",
  ].join("\n");
}

const cpuMs = (): number => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};

// All three stay under the 25,000 diff lines a file may have before detection skips it, and
// under PHASE_B's 2,000 moves. Measured when written (CPU, median of 3): this code 0.47 s,
// 0.22 s and 0.24 s; `main`, whose passes are most of that, 0.23 s, 0.21 s and 0.22 s. Without
// both the step cache and the search bound, the first two took 15.7 s and 16.9 s; without both
// caches, the third took 14.7 s. Each alone saves at most about 3x at this size.
const CASES = [
  // The whole chain falls short of minSimilarity, so every move searches for a passing extent
  { islands: 1900, islandLines: 5, boundMs: 1000 },
  // Only a pair of islands passes, so every move searches and most find one
  { islands: 1950, islandLines: 3, boundMs: 600 },
  // The whole chain passes, so every move's walk is the whole chain
  { islands: 1900, islandLines: 7, boundMs: 600 },
];

for (const { islands, islandLines, boundMs } of CASES) {
  void test(`detectMoves stays linear across ${islands} reflowed calls between ${islandLines}-line islands`, (t) => {
    const files = parseDiff(reflowedChain(islands, islandLines));
    const runs: number[] = [];
    for (let run = 0; run < 3; run++) {
      const start = cpuMs();
      const result = detectMoves(files, PHASE_B_OPTIONS);
      runs.push(cpuMs() - start);
      assert.equal(result.curtailed, false);
    }
    const median = runs.toSorted((a, b) => a - b)[1]!;
    t.diagnostic(
      `median ${median.toFixed(0)} ms CPU (runs ${runs.map((ms) => ms.toFixed(0)).join(", ")})`,
    );
    assert.ok(median < boundMs, `median ${median.toFixed(0)} ms CPU exceeds ${boundMs} ms`);
  });
}

// A long block moved with one line in every five edited, as when a file moves and a name used
// throughout it changes. Each island is a move of its own, and the bridge chains them across the
// edits; every chain that stays similar is a candidate, so that one losing to a competing match
// leaves a shorter one. 400 islands make 80,000 such chains. Measured when written (CPU, median
// of 3): 0.57 s. Re-aligning the whole chain at each step took 31 s and was curtailed; scanning
// every other chain for competitors, 66 s; aligning each candidate before checking whether it
// stayed in place, 15 s. Weighing each widened extent once saves only about 2x at this size.
function editedChain(islands: number): string {
  const before: string[] = [];
  const after: string[] = [];
  for (let i = 0; i < islands; i++) {
    for (let k = 0; k < 4; k++) {
      const line = `  const v${i}_${k} = step${i}_${k}(input${i});`;
      before.push(line);
      after.push(line);
    }
    before.push(`  oldCall${i}(alpha${i});`);
    after.push(`  newCall${i}(beta${i});`);
  }
  return [
    "diff --git a/src/old.ts b/src/old.ts",
    "--- a/src/old.ts",
    "+++ b/src/old.ts",
    `@@ -1,${before.length + 1} +1,1 @@`,
    ...before.map((l) => `-${l}`),
    " context",
    "diff --git a/src/new.ts b/src/new.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/new.ts",
    `@@ -0,0 +1,${after.length} @@`,
    ...after.map((l) => `+${l}`),
    "",
  ].join("\n");
}

// The same chain re-indented in place, but shown split: git anchors the hunk on one unchanged
// `);`, with every removed line above it and every added line below.
function editedChainAcrossAnchor(islands: number): string {
  const before: string[] = [];
  const after: string[] = [];
  for (let i = 0; i < islands; i++) {
    for (let k = 0; k < 4; k++) {
      const line = `  const v${i}_${k} = step${i}_${k}(input${i});`;
      before.push(line);
      after.push(`  ${line}`);
    }
    before.push(`  oldCall${i}(alpha${i});`);
    after.push(`    newCall${i}(beta${i});`);
  }
  return [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    `@@ -1,${before.length + 1} +1,${after.length + 1} @@`,
    ...before.map((l) => `-${l}`),
    " );",
    ...after.map((l) => `+${l}`),
    "",
  ].join("\n");
}

void test("detectMoves bridges 160 islands split around one unchanged row without re-aligning each chain", (t) => {
  const files = parseDiff(editedChainAcrossAnchor(160));
  const runs: number[] = [];
  for (let run = 0; run < 3; run++) {
    const start = cpuMs();
    const result = detectMoves(files, PHASE_B_OPTIONS);
    runs.push(cpuMs() - start);
    assert.equal(result.curtailed, false);
    assert.deepEqual(
      result.moves.map((m) => [
        m.kind,
        m.source.startLine,
        m.source.endLine,
        m.target.startLine,
        m.target.endLine,
      ]),
      [["edited", 1, 799, 2, 800]],
    );
  }
  const median = runs.toSorted((a, b) => a - b)[1]!;
  t.diagnostic(
    `median ${median.toFixed(0)} ms CPU (runs ${runs.map((ms) => ms.toFixed(0)).join(", ")})`,
  );
  assert.ok(median < 600, `median ${median.toFixed(0)} ms CPU exceeds 600 ms`);
});

void test("detectMoves bridges 400 islands across one-line edits as one move without growing cubically", (t) => {
  const files = parseDiff(editedChain(400));
  const runs: number[] = [];
  for (let run = 0; run < 3; run++) {
    const start = cpuMs();
    const result = detectMoves(files, PHASE_B_OPTIONS);
    runs.push(cpuMs() - start);
    assert.equal(result.curtailed, false);
    assert.deepEqual(
      result.moves.map((m) => [
        m.kind,
        m.source.startLine,
        m.source.endLine,
        m.target.startLine,
        m.target.endLine,
      ]),
      [["edited", 1, 1999, 1, 1999]],
    );
  }
  const median = runs.toSorted((a, b) => a - b)[1]!;
  t.diagnostic(
    `median ${median.toFixed(0)} ms CPU (runs ${runs.map((ms) => ms.toFixed(0)).join(", ")})`,
  );
  assert.ok(median < 1500, `median ${median.toFixed(0)} ms CPU exceeds 1500 ms`);
});
