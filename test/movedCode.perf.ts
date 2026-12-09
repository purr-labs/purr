// Move detection on a long moved block whose calls were reflowed: islands of
// unchanged lines, each followed by a call joined from three lines onto one.
// The gap walk crosses those reflows, and every island seeds a walk of the
// same chain. Caching each edge's whole walk keeps a chain that passes
// linear in its length. On a chain that falls short, caching each step and
// bounding how far a seed searches for a passing extent each keep the search
// linear; without both it grows quadratically. There every seed proposes its
// own extent, and the ambiguity check looks only at candidates near each one.
// The extents are applied after every pass, joining the moves found without
// crossing reflows, so these chains also pay the cost those passes have on
// `main` (pass 3 pairs up the reflowed lines left unclaimed).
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
// under PHASE_B's 2,000 moves, which the passes before the reflowed extents are applied would
// otherwise reach (as they do on `main`). Each bound sits about twice this code's time (0.51 s,
// 0.31-0.39 s and 0.44 s when written; `main` takes 0.31 s, 0.19 s and 0.24 s). Without both the
// step cache and the search bound, the first two took 12 s and 14 s. The other measures each
// save at most about 2x alone at this size, too little to gate reliably on a shared machine.
const CASES = [
  // The whole chain falls short of minSimilarity, so seeds search for passing extents
  { islands: 1900, islandLines: 5, boundMs: 1100 },
  // No extent past a seed's own island passes, so every seed searches and finds nothing
  { islands: 1950, islandLines: 3, boundMs: 800 },
  // The whole chain passes, so each seed's walk is the whole chain
  { islands: 1900, islandLines: 7, boundMs: 900 },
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

// Blocks moved one after another, each a 2-line island, a call joined onto one line, a 12-line
// island and two unrelated replaced lines. The reflow walk joins each block's islands; the
// adjacent-fragment bridge, which rescores a whole chain from every fragment in it, must not then
// chain the blocks across the replaced lines. Measured when written: this code 0.05 s; bridging
// reflowed extents 7.7 s.
void test("detectMoves does not bridge reflowed extents into a chain across replaced lines", (t) => {
  const before: string[] = [];
  const after: string[] = [];
  for (let i = 0; i < 100; i++) {
    for (let k = 0; k < 2; k++) {
      const line = `  const lead${i}_${k} = begin${i}_${k}(ctx);`;
      before.push(line);
      after.push(line);
    }
    before.push(`  report${i}(`, `    value${i},`, "  );");
    after.push(`  report${i}(value${i});`);
    for (let k = 0; k < 12; k++) {
      const line = `  const body${i}_${k} = work${i}_${k}(ctx);`;
      before.push(line);
      after.push(line);
    }
    for (let k = 0; k < 2; k++) {
      before.push(`  legacy${i}_${k}(old);`);
      after.push(`  modern${i}_${k}.run(fresh);`);
    }
  }
  const files = parseDiff(
    [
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
    ].join("\n"),
  );
  const start = cpuMs();
  const result = detectMoves(files, PHASE_B_OPTIONS);
  const ms = cpuMs() - start;
  t.diagnostic(`${ms.toFixed(0)} ms CPU`);
  assert.equal(result.curtailed, false);
  assert.equal(result.moves.length, 100);
  assert.ok(ms < 1000, `${ms.toFixed(0)} ms CPU exceeds 1000 ms`);
});
