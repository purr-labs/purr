// Move detection on a long moved block whose calls were reflowed: islands of
// unchanged lines, each followed by a call joined from three lines onto one.
// The gap walk crosses those reflows, and every island seeds a walk of the
// same chain. Caching each edge's whole walk keeps a chain that passes
// linear in its length. On a chain that falls short, caching each step and
// bounding how far a seed searches for a passing extent each keep the search
// linear; without both it grows quadratically. There every seed proposes its
// own extent, and the ambiguity check looks only at candidates near each one.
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

// All three stay under the 25,000 diff lines a file may have before detection skips it.
// Each bound sits at least twice this code's time (0.42 s, 0.09-0.17 s and
// 0.16 s when written). Without both the step cache and the search bound, the
// first two cases took 21 s and 16 s; without the walk cache, all three took
// 0.5-1.05 s. The step cache, the search bound and the nearby-candidate lookup
// each save less than that alone (about 2x at most at this size), too little to
// gate reliably on a shared machine.
const CASES = [
  // The whole chain falls short of minSimilarity, so seeds search for passing extents
  { islands: 2400, islandLines: 5, boundMs: 900 },
  // No extent past a seed's own island passes, so every seed searches and finds nothing
  { islands: 1950, islandLines: 3, boundMs: 400 },
  // The whole chain passes, so each seed's walk is the whole chain
  { islands: 2400, islandLines: 7, boundMs: 350 },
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
