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
