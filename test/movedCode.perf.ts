// Move detection on a long moved block whose calls were reflowed: islands of
// unchanged lines, each followed by a call joined from three lines onto one.
// The gap walk crosses those reflows, so without care every seed walks (and
// aligns) the same chain again: ~1 s of CPU here for 640 ten-line islands, or
// ~300 ms for 640 five-line islands scored with a whole-extent LCS, against
// ~50 ms each now and ~50-65 ms for the detector before reflows were crossed.
// Timings are CPU time, not wall-clock: the suite runs test files in
// parallel, which stretches wall-clock time and CPU time barely.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDiff } from "../src/git.ts";
import { detectMoves, PHASE_B_OPTIONS } from "../src/movedCode.ts";

const ISLANDS = 640;
const BOUND_MS = 150;

function reflowedChain(islandLines: number): string {
  const before: string[] = [];
  const after: string[] = [];
  for (let i = 0; i < ISLANDS; i++) {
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

for (const islandLines of [5, 10]) {
  void test(`detectMoves stays fast across ${ISLANDS} reflowed calls between ${islandLines}-line islands`, (t) => {
    const files = parseDiff(reflowedChain(islandLines));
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
    assert.ok(median < BOUND_MS, `median ${median.toFixed(0)} ms CPU exceeds ${BOUND_MS} ms`);
  });
}
