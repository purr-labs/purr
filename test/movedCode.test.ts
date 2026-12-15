import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { parseDiff } from "../src/git.ts";
import {
  computeMoveId,
  detectMoves,
  qualifiesBoundaryAffix,
  MAX_SKIPPED_PATHS,
  DETECTOR_VERSION,
  PHASE_A_OPTIONS,
  PHASE_B_OPTIONS,
  isGroupMove,
  getMoveGroup,
} from "../src/movedCode.ts";
import type { MoveDetectionOptions, MoveDetectionProgress } from "../src/movedCode.ts";
import type { CodeMove, DiffFile, DiffHunk } from "@purr/api-types";
import { collectDiffFiles } from "../src/moveWorker.ts";
import { diffFor } from "../src/review.ts";
import { resolvedScope } from "../src/scopeResolver.ts";
import { scenario } from "./helpers/reviewScenario.ts";
import { sessionFor } from "./helpers/prServer.ts";

/* ------------------------------------------------------------- exact moves */

void test("detectMoves finds an exact function moved between files with inclusive line ranges", () => {
  const diff = `diff --git a/a.ts b/a.ts
index 1111111..2222222 100644
--- a/a.ts
+++ b/a.ts
@@ -10,6 +10,1 @@
-function calculateTotal(items: number[]): number {
-  let sum = 0;
-  for (const n of items) {
-    sum += n;
-  }
-  return sum;
-}
 context
diff --git a/b.ts b/b.ts
index 3333333..4444444 100644
--- a/b.ts
+++ b/b.ts
@@ -25,1 +25,7 @@
 context
+function calculateTotal(items: number[]): number {
+  let sum = 0;
+  for (const n of items) {
+    sum += n;
+  }
+  return sum;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.curtailed, false);
  assert.equal(result.skippedFiles, 0);
  assert.equal(result.moves.length, 1);

  const move = result.moves[0]!;
  assert.equal(move.kind, "exact");
  assert.deepEqual(move.source, {
    path: "a.ts",
    startLine: 10,
    endLine: 16,
  });
  assert.deepEqual(move.target, {
    path: "b.ts",
    startLine: 26,
    endLine: 32,
  });
  assert.ok(typeof move.id === "string" && move.id.length > 0);
});

void test("detectMoves supports extraction into a brand new file", () => {
  const diff = `diff --git a/src/old.ts b/src/old.ts
index 1111111..2222222 100644
--- a/src/old.ts
+++ b/src/old.ts
@@ -50,5 +50,1 @@
-export function formatCurrency(cents: number): string {
-  const dollars = cents / 100;
-  return dollars.toFixed(2);
-}
 context
diff --git a/src/currency.ts b/src/currency.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/currency.ts
@@ -0,0 +1,4 @@
+export function formatCurrency(cents: number): string {
+  const dollars = cents / 100;
+  return dollars.toFixed(2);
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "exact");
  assert.deepEqual(move.source, {
    path: "src/old.ts",
    startLine: 50,
    endLine: 53,
  });
  assert.deepEqual(move.target, {
    path: "src/currency.ts",
    startLine: 1,
    endLine: 4,
  });
});

/* ------------------------------------------------------------- sub-block matching */

void test("detectMoves finds sub-blocks inside larger deletion hunks without excluding the region", () => {
  const diff = `diff --git a/src/large.ts b/src/large.ts
index 1111111..2222222 100644
--- a/src/large.ts
+++ b/src/large.ts
@@ -1,15 +1,1 @@
-const prefix = "pre";
-const count = 42;
-function helperExtracted(x: number): number {
-  const factor = 10;
-  return x * factor + 1;
-}
-const suffix = "post";
-const unused = true;
-const anotherOne = false;
-const finalVal = 999;
 context
diff --git a/src/extracted.ts b/src/extracted.ts
new file mode 100644
index 0000000..4444444
--- /dev/null
+++ b/src/extracted.ts
@@ -0,0 +1,4 @@
+function helperExtracted(x: number): number {
+  const factor = 10;
+  return x * factor + 1;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "exact");
  assert.deepEqual(move.source, {
    path: "src/large.ts",
    startLine: 3,
    endLine: 6,
  });
  assert.deepEqual(move.target, {
    path: "src/extracted.ts",
    startLine: 1,
    endLine: 4,
  });
});

void test("detectMoves finds multiple independent sub-blocks extracted to different targets", () => {
  const diff = `diff --git a/src/monolith.ts b/src/monolith.ts
index 1111111..2222222 100644
--- a/src/monolith.ts
+++ b/src/monolith.ts
@@ -10,16 +10,1 @@
-function firstModuleLogic(a: string): string {
-  const res = a.trim();
-  return res.toLowerCase();
-}
-const spacer = "----";
-function secondModuleLogic(b: number): number {
-  const mult = 2;
-  return b * mult;
-}
 context
diff --git a/src/sub1.ts b/src/sub1.ts
new file mode 100644
--- /dev/null
+++ b/src/sub1.ts
@@ -0,0 +1,4 @@
+function firstModuleLogic(a: string): string {
+  const res = a.trim();
+  return res.toLowerCase();
+}
diff --git a/src/sub2.ts b/src/sub2.ts
new file mode 100644
--- /dev/null
+++ b/src/sub2.ts
@@ -0,0 +1,4 @@
+function secondModuleLogic(b: number): number {
+  const mult = 2;
+  return b * mult;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 2);
  assert.deepEqual(result.moves[0]!.source, {
    path: "src/monolith.ts",
    startLine: 10,
    endLine: 13,
  });
  assert.equal(result.moves[0]!.target.path, "src/sub1.ts");

  assert.deepEqual(result.moves[1]!.source, {
    path: "src/monolith.ts",
    startLine: 15,
    endLine: 18,
  });
  assert.equal(result.moves[1]!.target.path, "src/sub2.ts");
});

/* ------------------------------------------------------------- reindented and edited */

void test("detectMoves marks reindented moves as edited kind", () => {
  const diff = `diff --git a/src/old.ts b/src/old.ts
index 1111111..2222222 100644
--- a/src/old.ts
+++ b/src/old.ts
@@ -1,5 +1,1 @@
-function parseConfig(raw: string): object {
-  const parsed = JSON.parse(raw);
-  return parsed;
-}
 context
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,6 @@
+class ConfigService {
+  function parseConfig(raw: string): object {
+    const parsed = JSON.parse(raw);
+    return parsed;
+  }
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "edited");
  assert.deepEqual(move.source, {
    path: "src/old.ts",
    startLine: 1,
    endLine: 4,
  });
  assert.deepEqual(move.target, {
    path: "src/new.ts",
    startLine: 2,
    endLine: 5,
  });
});

void test("detectMoves identifies lightly edited moves across files as edited kind", () => {
  const diff = `diff --git a/src/builder.ts b/src/builder.ts
index 1111111..2222222 100644
--- a/src/builder.ts
+++ b/src/builder.ts
@@ -10,6 +10,1 @@
-function buildSqlQuery(table: string, id: number): string {
-  const selectClause = "SELECT id, count FROM " + table;
-  const whereClause = "WHERE id = " + id;
-  const orderClause = "ORDER BY id ASC";
-  return selectClause + " " + whereClause + " " + orderClause;
-}
 context
diff --git a/src/queries.ts b/src/queries.ts
new file mode 100644
--- /dev/null
+++ b/src/queries.ts
@@ -0,0 +1,6 @@
+function buildSqlQuery(table: string, id: string): string {
+  const selectClause = "SELECT id, title FROM " + table;
+  const whereClause = "WHERE id = " + id;
+  const orderClause = "ORDER BY id DESC";
+  return selectClause + " " + whereClause + " " + orderClause;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "edited");
  assert.deepEqual(move.source, {
    path: "src/builder.ts",
    startLine: 10,
    endLine: 15,
  });
  assert.deepEqual(move.target, {
    path: "src/queries.ts",
    startLine: 1,
    endLine: 6,
  });
});

void test("detectMoves handles moved functions with an internal line insertion as a single edited range", () => {
  const diff = `diff --git a/src/oldService.ts b/src/oldService.ts
index 1111111..2222222 100644
--- a/src/oldService.ts
+++ b/src/oldService.ts
@@ -1,7 +1,1 @@
-function processOrder(orderId: string, amount: number) {
-  validateOrder(orderId);
-  chargeCard(amount);
-  sendReceipt(orderId);
-  return { status: "completed" };
-}
 context
diff --git a/src/newService.ts b/src/newService.ts
new file mode 100644
--- /dev/null
+++ b/src/newService.ts
@@ -0,0 +1,7 @@
+function processOrder(orderId: string, amount: number) {
+  validateOrder(orderId);
+  auditLog("process_order", orderId);
+  chargeCard(amount);
+  sendReceipt(orderId);
+  return { status: "completed" };
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "edited");
  assert.deepEqual(move.source, {
    path: "src/oldService.ts",
    startLine: 1,
    endLine: 6,
  });
  assert.deepEqual(move.target, {
    path: "src/newService.ts",
    startLine: 1,
    endLine: 7,
  });
});

void test("detectMoves suppresses in-place edits in renamed files", () => {
  const diff = `diff --git a/old.ts b/renamed.ts
similarity index 90%
rename from old.ts
rename to renamed.ts
@@ -10,3 +10,3 @@
-const x = 100;
-const y = 200;
-const z = 300;
+const x = 100;
+const y = 205;
+const z = 300;
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 0);
});

void test("detectMoves does not absorb adjacent unrelated lines into an exact move", () => {
  const diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -10,8 +10,1 @@
-const scoreOld = 100;
-function calculateTotal(items: number[]): number {
-  let sum = 0;
-  for (const n of items) {
-    sum += n;
-  }
-  return sum;
-}
 context
diff --git a/b.ts b/b.ts
--- /dev/null
+++ b/b.ts
@@ -0,0 +1,8 @@
+const scoreNew = 100;
+function calculateTotal(items: number[]): number {
+  let sum = 0;
+  for (const n of items) {
+    sum += n;
+  }
+  return sum;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "exact");
  assert.deepEqual(move.source, {
    path: "a.ts",
    startLine: 11,
    endLine: 17,
  });
  assert.deepEqual(move.target, {
    path: "b.ts",
    startLine: 2,
    endLine: 8,
  });
});

/* ------------------------------------------------------------- same-file moves vs replacements */

void test("detectMoves finds same-file moves between different hunks", () => {
  const diff = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -10,5 +10,1 @@
-function internalWorker(): void {
-  const active = true;
-  runTask(active);
-}
 contextLineOne
@@ -80,1 +76,5 @@
 contextLineTwo
+function internalWorker(): void {
+  const active = true;
+  runTask(active);
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "exact");
  assert.equal(move.source.path, "src/app.ts");
  assert.equal(move.target.path, "src/app.ts");
  assert.equal(move.source.startLine, 10);
  assert.equal(move.source.endLine, 13);
  assert.equal(move.target.startLine, 77);
  assert.equal(move.target.endLine, 80);
});

void test("detectMoves recognizes same-hunk function reordering/swap", () => {
  const diff = `diff --git a/src/swap.ts b/src/swap.ts
index 1111111..2222222 100644
--- a/src/swap.ts
+++ b/src/swap.ts
@@ -1,8 +1,8 @@
-function alphaOrder(): string {
-  const msg = "alpha";
-  return msg;
-}
-function betaOrder(): string {
-  const msg = "beta";
-  return msg;
-}
+function betaOrder(): string {
+  const msg = "beta";
+  return msg;
+}
+function alphaOrder(): string {
+  const msg = "alpha";
+  return msg;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 2);
  const [m1, m2] = result.moves;
  assert.equal(m1!.kind, "exact");
  assert.equal(m2!.kind, "exact");
  assert.deepEqual(m1!.source, { path: "src/swap.ts", startLine: 1, endLine: 4 });
  assert.deepEqual(m1!.target, { path: "src/swap.ts", startLine: 5, endLine: 8 });

  assert.deepEqual(m2!.source, { path: "src/swap.ts", startLine: 5, endLine: 8 });
  assert.deepEqual(m2!.target, { path: "src/swap.ts", startLine: 1, endLine: 4 });
});

void test("detectMoves suppresses in-place same-hunk ordinary replacements", () => {
  const diff = `diff --git a/src/replace.ts b/src/replace.ts
index 1111111..2222222 100644
--- a/src/replace.ts
+++ b/src/replace.ts
@@ -10,6 +10,6 @@
-function computeRatio(a: number, b: number): number {
-  const numerator = a * 10;
-  const denominator = b * 10;
-  return numerator / denominator;
-}
+function computeRatio(a: number, b: number): number {
+  const numerator = a * 100;
+  const denominator = b * 100;
+  return numerator / denominator;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  // An in-place edit in the same hunk is an ordinary replacement, NOT a move!
  assert.equal(result.moves.length, 0);
});

void test("detectMoves suppresses same-hunk in-place reindentation", () => {
  const diff = `diff --git a/src/indent.ts b/src/indent.ts
index 1111111..2222222 100644
--- a/src/indent.ts
+++ b/src/indent.ts
@@ -5,5 +5,5 @@
-  const itemA = 1;
-  const itemB = 2;
-  const itemC = 3;
-  const itemD = 4;
+    const itemA = 1;
+    const itemB = 2;
+    const itemC = 3;
+    const itemD = 4;
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  // In-place reindentation in the same hunk is not a move!
  assert.equal(result.moves.length, 0);
});

/* ------------------------------------------------------------- ambiguity & boilerplate suppression */

void test("detectMoves rejects M x N ambiguous candidates (2 deleted, 2 added)", () => {
  const diff = `diff --git a/src/source1.ts b/src/source1.ts
index 1111111..2222222 100644
--- a/src/source1.ts
+++ b/src/source1.ts
@@ -1,5 +1,1 @@
-function commonSnippet(): string {
-  const value = "duplicate";
-  return value;
-}
 context
diff --git a/src/source2.ts b/src/source2.ts
index 3333333..4444444 100644
--- a/src/source2.ts
+++ b/src/source2.ts
@@ -1,5 +1,1 @@
-function commonSnippet(): string {
-  const value = "duplicate";
-  return value;
-}
 context
diff --git a/src/dest1.ts b/src/dest1.ts
new file mode 100644
--- /dev/null
+++ b/src/dest1.ts
@@ -0,0 +1,4 @@
+function commonSnippet(): string {
+  const value = "duplicate";
+  return value;
+}
diff --git a/src/dest2.ts b/src/dest2.ts
new file mode 100644
--- /dev/null
+++ b/src/dest2.ts
@@ -0,0 +1,4 @@
+function commonSnippet(): string {
+  const value = "duplicate";
+  return value;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  // M x N: two identical blocks deleted and two added is genuinely ambiguous; emit nothing!
  assert.equal(result.moves.length, 0);
});

void test("detectMoves suppresses copies when source was not deleted", () => {
  const diff = `diff --git a/src/dest.ts b/src/dest.ts
new file mode 100644
--- /dev/null
+++ b/src/dest.ts
@@ -0,0 +1,4 @@
+function copiedFunction(): string {
+  const value = "hello";
+  return value;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  // Code was added, but no source deletion exists
  assert.equal(result.moves.length, 0);
});

void test("detectMoves suppresses tiny or boilerplate non-substantive lines", () => {
  const diff = `diff --git a/src/old.ts b/src/old.ts
index 1111111..2222222 100644
--- a/src/old.ts
+++ b/src/old.ts
@@ -1,4 +1,1 @@
-}
-}
-}
 context
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,3 @@
+}
+}
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 0);
});

/* ------------------------------------------------------------- renames and binaries */

void test("detectMoves ignores whole-file rename-only changes", () => {
  const diff = `diff --git a/old.ts b/renamed.ts
similarity index 100%
rename from old.ts
rename to renamed.ts
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 0);
  assert.equal(result.skippedFiles, 0);
});

void test("detectMoves skips binary files without counting them in skippedFiles or skippedPaths", () => {
  const diff = `diff --git a/image.png b/image.png
index 1111111..2222222 100644
Binary files a/image.png and b/image.png differ
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 0);
  assert.equal(result.skippedFiles, 0);
  assert.deepEqual(result.skippedPaths, []);
  assert.equal(result.curtailed, false);
});

/* ------------------------------------------------------------- deterministic ordering and IDs */

void test("detectMoves produces deterministic ordering and stable IDs", () => {
  const diff = `diff --git a/z.ts b/z.ts
index 1111111..2222222 100644
--- a/z.ts
+++ b/z.ts
@@ -50,5 +50,1 @@
-function zFunction(): string {
-  const val = "zzz";
-  return val;
-}
 context
diff --git a/a.ts b/a.ts
index 3333333..4444444 100644
--- a/a.ts
+++ b/a.ts
@@ -10,5 +10,1 @@
-function aFunction(): string {
-  const val = "aaa";
-  return val;
-}
 context
diff --git a/out.ts b/out.ts
new file mode 100644
--- /dev/null
+++ b/out.ts
@@ -0,0 +1,8 @@
+function aFunction(): string {
+  const val = "aaa";
+  return val;
+}
+function zFunction(): string {
+  const val = "zzz";
+  return val;
+}
`;
  const files = parseDiff(diff);
  const result1 = detectMoves(files);
  const result2 = detectMoves(files);

  assert.equal(result1.moves.length, 2);
  assert.deepEqual(result1.moves, result2.moves);

  // a.ts must precede z.ts deterministically
  assert.equal(result1.moves[0]!.source.path, "a.ts");
  assert.equal(result1.moves[1]!.source.path, "z.ts");

  const expectedId0 = computeMoveId(result1.moves[0]!.source, result1.moves[0]!.target);
  assert.equal(result1.moves[0]!.id, expectedId0);
});

/* ------------------------------------------------------------- limit budgets */

void test("detectMoves honors maxMoves budget and sets limited flag", () => {
  const diff = `diff --git a/a.ts b/a.ts
index 1111111..2222222 100644
--- a/a.ts
+++ b/a.ts
@@ -1,4 +1,1 @@
-function funcOne(): string {
-  const a = "one";
-  return a;
-}
 context
diff --git a/b.ts b/b.ts
index 3333333..4444444 100644
--- a/b.ts
+++ b/b.ts
@@ -1,4 +1,1 @@
-function funcTwo(): string {
-  const b = "two";
-  return b;
-}
 context
diff --git a/outA.ts b/outA.ts
new file mode 100644
--- /dev/null
+++ b/outA.ts
@@ -0,0 +1,4 @@
+function funcOne(): string {
+  const a = "one";
+  return a;
+}
diff --git a/outB.ts b/outB.ts
new file mode 100644
--- /dev/null
+++ b/outB.ts
@@ -0,0 +1,4 @@
+function funcTwo(): string {
+  const b = "two";
+  return b;
+}
`;
  const files = parseDiff(diff);
  const options: MoveDetectionOptions = { maxMoves: 1 };
  const result = detectMoves(files, options);

  assert.equal(result.moves.length, 1);
  assert.equal(result.curtailed, true);
});

void test("detectMoves honors maxDiffLinesPerFile budget", () => {
  const diff = `diff --git a/huge.ts b/huge.ts
index 1111111..2222222 100644
--- a/huge.ts
+++ b/huge.ts
@@ -1,10 +1,1 @@
-line1
-line2
-line3
-line4
-line5
-line6
-line7
-line8
-line9
-line10
 context
`;
  const files = parseDiff(diff);
  const result = detectMoves(files, { maxDiffLinesPerFile: 5 });

  assert.equal(result.skippedFiles, 1);
  assert.deepEqual(result.skippedPaths, ["huge.ts"]);
  assert.equal(result.curtailed, true);
  assert.equal(result.skippedFiles, result.skippedPaths.length);
});

void test("detectMoves honors maxTimeMs budget", () => {
  const diff = `diff --git a/a.ts b/a.ts
index 1111111..2222222 100644
--- a/a.ts
+++ b/a.ts
@@ -1,5 +1,1 @@
-function funcTiming(): string {
  const t = "test";
  return t;
}
 context
diff --git a/b.ts b/b.ts
new file mode 100644
--- /dev/null
+++ b/b.ts
@@ -0,0 +1,4 @@
+function funcTiming(): string {
+  const t = "test";
+  return t;
+}
`;
  const files = parseDiff(diff);
  // Setting maxTimeMs to 0 forces the budget check to trip immediately
  const result = detectMoves(files, { maxTimeMs: 0 });

  assert.equal(result.curtailed, true);
});

void test("detectMoves honors maxCandidates budget and sets limited flag", () => {
  const diff = `diff --git a/a.ts b/a.ts
index 1111111..2222222 100644
--- a/a.ts
+++ b/a.ts
@@ -1,5 +1,1 @@
-function funcCandidate(): string {
  const t = "test";
  return t;
}
 context
diff --git a/b.ts b/b.ts
new file mode 100644
--- /dev/null
+++ b/b.ts
@@ -0,0 +1,4 @@
+function funcCandidate(): string {
  const t = "test";
  return t;
}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files, { maxCandidates: 0 });

  assert.equal(result.curtailed, true);
});

void test("detectMoves Pass 3 backward lookahead handles line insertions with asymmetric source and target offsets", () => {
  const diff = `diff --git a/src/calc_old.ts b/src/calc_old.ts
--- a/src/calc_old.ts
+++ b/src/calc_old.ts
@@ -10,6 +10,1 @@
-function computeMetrics(a: number, b: number) {
-  const stepOne = a * 2;
-  const stepTwo = b * 3;
-  const stepThree = stepOne + stepTwo;
-  return stepThree;
-}
 context
diff --git a/src/calc_new.ts b/src/calc_new.ts
--- /dev/null
+++ b/src/calc_new.ts
@@ -0,0 +1,12 @@
+const pad1 = "unrelated padding line 1";
+const pad2 = "unrelated padding line 2";
+const pad3 = "unrelated padding line 3";
+const pad4 = "unrelated padding line 4";
+const pad5 = "unrelated padding line 5";
+function computeMetrics(a: number, b: number) {
+  const stepOne = a * 2;
+  const insertedAudit = logOperation("audit");
+  const stepTwo = b * 3;
+  const stepThree = stepOne + stepTwo;
+  return stepThree;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "edited");
  assert.deepEqual(move.source, {
    path: "src/calc_old.ts",
    startLine: 10,
    endLine: 15,
  });
  assert.deepEqual(move.target, {
    path: "src/calc_new.ts",
    startLine: 6,
    endLine: 12,
  });
});

/* ------------------------------------------------------------- boundary absorption */

void test("detectMoves absorbs leading and trailing boundaries with column markers on partial line extraction", () => {
  const diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,8 +1,3 @@
-const arr = [{ foo: 1,
-  bar: 2,
-  baz: 3 },
-{ foo: 2,
-  bar: 3,
-  baz: 5 }].map(a => {
+const arr = objArr.map(a => {
   return a.bar;
 })
diff --git a/b.ts b/b.ts
new file mode 100644
--- /dev/null
+++ b/b.ts
@@ -0,0 +1,6 @@
+export const objArr = [{ foo: 1,
+  bar: 2,
+  baz: 3 },
+{ foo: 2,
+  bar: 3,
+  baz: 5 }];
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "exact");
  assert.deepEqual(move.source, {
    path: "a.ts",
    startLine: 1,
    endLine: 6,
    startColumn: 13,
    endColumn: 11,
  });
  assert.deepEqual(move.target, {
    path: "b.ts",
    startLine: 1,
    endLine: 6,
    startColumn: 23,
    endColumn: 11,
  });

  const delLine1 = "const arr = [{ foo: 1,";
  const addLine1 = "export const objArr = [{ foo: 1,";
  const delLine6 = "  baz: 5 }].map(a => {";
  const addLine6 = "  baz: 5 }];";
  assert.equal(delLine1.slice(move.source.startColumn - 1), "[{ foo: 1,");
  assert.equal(addLine1.slice(move.target.startColumn - 1), "[{ foo: 1,");
  assert.equal(delLine6.slice(0, move.source.endColumn), "  baz: 5 }]");
  assert.equal(addLine6.slice(0, move.target.endColumn), "  baz: 5 }]");
});

void test("detectMoves does not absorb boundary lines when they share only whitespace", () => {
  const diff = `diff --git a/src/orig.ts b/src/orig.ts
--- a/src/orig.ts
+++ b/src/orig.ts
@@ -1,6 +1,1 @@
-    // original unshared heading
-    const alpha = 1;
-    const beta = 2;
-    const gamma = 3;
-    const delta = 4;
-    origFooterAction();
+    context
diff --git a/src/dest.ts b/src/dest.ts
new file mode 100644
--- /dev/null
+++ b/src/dest.ts
@@ -0,0 +1,6 @@
+    // different unshared header
+    const alpha = 1;
+    const beta = 2;
+    const gamma = 3;
+    const delta = 4;
+    destFooterOther();
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.deepEqual(move.source, {
    path: "src/orig.ts",
    startLine: 2,
    endLine: 5,
  });
  assert.deepEqual(move.target, {
    path: "src/dest.ts",
    startLine: 2,
    endLine: 5,
  });
});

void test("detectMoves does not absorb boundary lines when shared affix is lone punctuation like });", () => {
  const diff = `diff --git a/src/caller.ts b/src/caller.ts
--- a/src/caller.ts
+++ b/src/caller.ts
@@ -1,5 +1,1 @@
-    item.process();
-    item.validate();
-    item.save();
-  }); return first;
+    context
diff --git a/src/worker.ts b/src/worker.ts
new file mode 100644
--- /dev/null
+++ b/src/worker.ts
@@ -0,0 +1,4 @@
+    item.process();
+    item.validate();
+    item.save();
+  }); throw err;
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.deepEqual(move.source, {
    path: "src/caller.ts",
    startLine: 1,
    endLine: 3,
  });
  assert.deepEqual(move.target, {
    path: "src/worker.ts",
    startLine: 1,
    endLine: 3,
  });
});

void test("detectMoves absorbs only one boundary when only one end qualifies", () => {
  const diff = `diff --git a/src/init_old.ts b/src/init_old.ts
--- a/src/init_old.ts
+++ b/src/init_old.ts
@@ -1,6 +1,1 @@
-const config = initializeApp({
-  host: "localhost",
-  port: 8080,
-  timeout: 5000,
-}); console.log("old");
+context
diff --git a/src/init_new.ts b/src/init_new.ts
new file mode 100644
--- /dev/null
+++ b/src/init_new.ts
@@ -0,0 +1,5 @@
+export const appConfig = initializeApp({
+  host: "localhost",
+  port: 8080,
+  timeout: 5000,
+}); return instance;
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.deepEqual(move.source, {
    path: "src/init_old.ts",
    startLine: 1,
    endLine: 4,
    startColumn: 16,
  });
  assert.deepEqual(move.target, {
    path: "src/init_new.ts",
    startLine: 1,
    endLine: 4,
    startColumn: 26,
  });
});

void test("detectMoves absorbs boundaries on edited indentation-adjusted moves", () => {
  const diff = `diff --git a/src/setup_old.ts b/src/setup_old.ts
--- a/src/setup_old.ts
+++ b/src/setup_old.ts
@@ -1,5 +1,1 @@
-const settings = buildEnvironment({
-  enableCache: true,
-  retryAttempts: 3,
-  fallbackMode: null,
-}); console.log("old");
+context
diff --git a/src/setup_new.ts b/src/setup_new.ts
new file mode 100644
--- /dev/null
+++ b/src/setup_new.ts
@@ -0,0 +1,5 @@
+export const envSettings = buildEnvironment({
+    enableCache: true,
+    retryAttempts: 3,
+    fallbackMode: null,
+}); return result;
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "edited");
  assert.deepEqual(move.source, {
    path: "src/setup_old.ts",
    startLine: 1,
    endLine: 4,
    startColumn: 18,
  });
  assert.deepEqual(move.target, {
    path: "src/setup_new.ts",
    startLine: 1,
    endLine: 4,
    startColumn: 28,
  });
});

void test("detectMoves snaps leading boundary affix to avoid identifier-overlap trap", () => {
  const diff = `diff --git a/src/view_old.ts b/src/view_old.ts
--- a/src/view_old.ts
+++ b/src/view_old.ts
@@ -1,6 +1,1 @@
-const fooBar = renderWidget(id);
-  const propA = 10;
-  const propB = 20;
-  const propC = 30;
-  displayView();
+context
diff --git a/src/view_new.ts b/src/view_new.ts
new file mode 100644
--- /dev/null
+++ b/src/view_new.ts
@@ -0,0 +1,6 @@
+export const customBar = renderWidget(id);
+  const propA = 10;
+  const propB = 20;
+  const propC = 30;
+  displayView();
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  // "fooBar" vs "customBar" share "Bar = renderWidget(id);"
  // Snapping drops "Bar" and " = ", landing column on token "renderWidget", not inside the identifier
  assert.equal(move.source.startLine, 1);
  assert.equal(move.source.startColumn, 16);
  assert.equal(move.target.startLine, 1);
  assert.equal(move.target.startColumn, 26);
});

void test("detectMoves suppresses boundary absorption when snapping shrinks affix below qualification threshold", () => {
  const diff = `diff --git a/src/shrink_old.ts b/src/shrink_old.ts
--- a/src/shrink_old.ts
+++ b/src/shrink_old.ts
@@ -1,6 +1,1 @@
-const items = [1, 2];
-  const step1 = 1;
-  const step2 = 2;
-  const step3 = 3;
-  const step4 = 4;
-  finish();
+context
diff --git a/src/shrink_new.ts b/src/shrink_new.ts
new file mode 100644
--- /dev/null
+++ b/src/shrink_new.ts
@@ -0,0 +1,6 @@
+export const oldItems = [1, 2];
+  const step1 = 1;
+  const step2 = 2;
+  const step3 = 3;
+  const step4 = 4;
+  finish();
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  // "items" vs "oldItems" share "Items = [1, 2];"
  // Snapping drops "Items" and " = ", leaving "[1, 2];" which has no substantive identifier sequence.
  // Below qualification threshold -> no absorption occurs!
  assert.deepEqual(move.source, {
    path: "src/shrink_old.ts",
    startLine: 2,
    endLine: 6,
  });
  assert.deepEqual(move.target, {
    path: "src/shrink_new.ts",
    startLine: 2,
    endLine: 6,
  });
  assert.equal("startColumn" in move.source, false);
  assert.equal("startColumn" in move.target, false);
});

void test("detectMoves keeps same-hunk in-place replacements rejected even if boundaries share affixes", () => {
  const diff = `diff --git a/src/mod.ts b/src/mod.ts
--- a/src/mod.ts
+++ b/src/mod.ts
@@ -10,10 +10,10 @@
-const oldHandler = setupListener({
-  listenPort: 3000,
-  maxConnections: 100,
-  bufferSize: 4096,
-});
+const newHandler = setupListener({
+  listenPort: 3000,
+  maxConnections: 100,
+  bufferSize: 4096,
+});
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 0);
});

void test("detectMoves emits no column properties on whole-line moves and maintains stable IDs", () => {
  const diff = `diff --git a/src/service_old.ts b/src/service_old.ts
--- a/src/service_old.ts
+++ b/src/service_old.ts
@@ -10,5 +10,1 @@
-function runWorkerTask(): void {
-  const a = 10;
-  const b = 20;
-  return a + b;
-}
+context
diff --git a/src/service_new.ts b/src/service_new.ts
new file mode 100644
--- /dev/null
+++ b/src/service_new.ts
@@ -0,0 +1,5 @@
+function runWorkerTask(): void {
+  const a = 10;
+  const b = 20;
+  return a + b;
+}
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.source.startColumn, undefined);
  assert.equal(move.source.endColumn, undefined);
  assert.equal(move.target.startColumn, undefined);
  assert.equal(move.target.endColumn, undefined);
  assert.equal("startColumn" in move.source, false);
  assert.equal("endColumn" in move.source, false);
  assert.equal("startColumn" in move.target, false);
  assert.equal("endColumn" in move.target, false);

  const baselineId = computeMoveId(
    { path: "src/service_old.ts", startLine: 10, endLine: 14 },
    { path: "src/service_new.ts", startLine: 1, endLine: 5 },
  );
  assert.equal(move.id, baselineId);

  const withColsId = computeMoveId(
    { path: "src/service_old.ts", startLine: 10, endLine: 14, startColumn: 5 },
    { path: "src/service_new.ts", startLine: 1, endLine: 5, endColumn: 20 },
  );
  assert.notEqual(withColsId, baselineId);
});

void test("detectMoves absorbs leading boundary when destination line moved in its entirety", () => {
  const diff = `diff --git a/src/asym_old.ts b/src/asym_old.ts
--- a/src/asym_old.ts
+++ b/src/asym_old.ts
@@ -1,6 +1,1 @@
-const config = initializeApp({
-  host: "localhost",
-  port: 8080,
-  timeout: 5000,
-});
+context
diff --git a/src/asym_new.ts b/src/asym_new.ts
new file mode 100644
--- /dev/null
+++ b/src/asym_new.ts
@@ -0,0 +1,5 @@
+initializeApp({
+  host: "localhost",
+  port: 8080,
+  timeout: 5000,
+});
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.source.startLine, 1);
  assert.equal(move.source.startColumn, 16);
  assert.equal(move.target.startLine, 1);
  assert.equal(move.target.startColumn, undefined);
  assert.equal("startColumn" in move.target, false);

  const delLine = "const config = initializeApp({";
  const addLine = "initializeApp({";
  assert.equal(delLine.slice(move.source.startColumn - 1), "initializeApp({");
  assert.equal(addLine, "initializeApp({");
});

void test("detectMoves absorbs trailing boundary when destination line moved in its entirety", () => {
  const diff = `diff --git a/src/asym_trail_old.ts b/src/asym_trail_old.ts
--- a/src/asym_trail_old.ts
+++ b/src/asym_trail_old.ts
@@ -1,6 +1,1 @@
-  const a = 1;
-  const b = 2;
-  const c = 3;
-  baz: 5 }].map(a => {
+context
diff --git a/src/asym_trail_new.ts b/src/asym_trail_new.ts
new file mode 100644
--- /dev/null
+++ b/src/asym_trail_new.ts
@@ -0,0 +1,5 @@
+  const a = 1;
+  const b = 2;
+  const c = 3;
+  baz: 5 }]
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.source.endLine, 4);
  assert.equal(move.source.endColumn, 11);
  assert.equal(move.target.endLine, 4);
  assert.equal(move.target.endColumn, undefined);
  assert.equal("endColumn" in move.target, false);

  const delLine = "  baz: 5 }].map(a => {";
  const addLine = "  baz: 5 }]";
  assert.equal(delLine.slice(0, move.source.endColumn), "  baz: 5 }]");
  assert.equal(addLine, "  baz: 5 }]");
});

void test("detectMoves treats < as an opening bracket for JSX element boundary absorption", () => {
  const diff = `diff --git a/src/jsx_old.tsx b/src/jsx_old.tsx
--- a/src/jsx_old.tsx
+++ b/src/jsx_old.tsx
@@ -1,6 +1,1 @@
-const dialog = <ModalDialog title="test"
-  isOpen={true}
-  onClose={handleClose}
-  theme="dark"
->;
+context
diff --git a/src/jsx_new.tsx b/src/jsx_new.tsx
new file mode 100644
--- /dev/null
+++ b/src/jsx_new.tsx
@@ -0,0 +1,6 @@
+export const popup = <ModalDialog title="test"
+  isOpen={true}
+  onClose={handleClose}
+  theme="dark"
+>;
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.source.startLine, 1);
  assert.equal(move.source.startColumn, 16);
  assert.equal(move.target.startLine, 1);
  assert.equal(move.target.startColumn, 22);

  const delLine = 'const dialog = <ModalDialog title="test"';
  const addLine = 'export const popup = <ModalDialog title="test"';
  assert.equal(delLine.slice(move.source.startColumn - 1), '<ModalDialog title="test"');
  assert.equal(addLine.slice(move.target.startColumn - 1), '<ModalDialog title="test"');
});

void test("detectMoves absorbs trailing boundary on re-indented moves tolerating leading whitespace differences", () => {
  const diff = `diff --git a/src/reindent_old.ts b/src/reindent_old.ts
--- a/src/reindent_old.ts
+++ b/src/reindent_old.ts
@@ -1,5 +1,1 @@
-  const step1 = computeA();
-  const step2 = computeB();
-  const step3 = computeC();
-  finalizeProcess(step3).then(done);
+context
diff --git a/src/reindent_new.ts b/src/reindent_new.ts
new file mode 100644
--- /dev/null
+++ b/src/reindent_new.ts
@@ -0,0 +1,5 @@
+    const step1 = computeA();
+    const step2 = computeB();
+    const step3 = computeC();
+    finalizeProcess(step3).catch(err);
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "edited");
  assert.equal(move.source.endLine, 4);
  assert.equal(move.source.endColumn, 24);
  assert.equal(move.target.endLine, 4);
  assert.equal(move.target.endColumn, 26);

  const delLine = "  finalizeProcess(step3).then(done);";
  const addLine = "    finalizeProcess(step3).catch(err);";
  assert.equal(delLine.slice(0, move.source.endColumn), "  finalizeProcess(step3)");
  assert.equal(addLine.slice(0, move.target.endColumn), "    finalizeProcess(step3)");
  assert.equal(delLine[move.source.endColumn - 1], ")");
  assert.equal(addLine[move.target.endColumn - 1], ")");
});

void test("detectMoves refuses boundary absorption when neither side has a remainder", () => {
  // If adjacent lines are identical and completely consumed by the affix (no remainder on either side),
  // boundary absorption refuses to absorb them (identical lines must be handled as whole lines)
  assert.equal(qualifiesBoundaryAffix("const identical = 1;", 20, 20, 20, 20), false);
  // But if at least one side has a non-empty remainder, it qualifies
  assert.equal(qualifiesBoundaryAffix("const identical = 1;", 30, 20, 20, 20), true);
  assert.equal(qualifiesBoundaryAffix("const identical = 1;", 20, 30, 20, 20), true);
});

void test("detectMoves ignores binary files while detecting moves in normal files", () => {
  const diff = `diff --git a/image.png b/image.png
index 1111111..2222222 100644
Binary files a/image.png and b/image.png differ
diff --git a/src/old.ts b/src/old.ts
--- a/src/old.ts
+++ b/src/old.ts
@@ -10,5 +10,1 @@
-function movedFunction(): number {
-  const val = 123;
-  return val;
-}
 context
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,4 @@
+function movedFunction(): number {
+  const val = 123;
+  return val;
+}
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  assert.equal(result.skippedFiles, 0);
  assert.deepEqual(result.skippedPaths, []);
  assert.equal(result.curtailed, false);
});

void test("detectMoves reports only oversized files in skippedPaths and skippedFiles when binary files are also present", () => {
  const diff = `diff --git a/screenshot.png b/screenshot.png
index 1111111..2222222 100644
Binary files a/screenshot.png and b/screenshot.png differ
diff --git a/src/huge.ts b/src/huge.ts
--- a/src/huge.ts
+++ b/src/huge.ts
@@ -1,10 +1,1 @@
-line1
-line2
-line3
-line4
-line5
-line6
-line7
-line8
-line9
-line10
 context
`;
  const files = parseDiff(diff);
  const result = detectMoves(files, { maxDiffLinesPerFile: 5 });

  assert.equal(result.skippedFiles, 1);
  assert.deepEqual(result.skippedPaths, ["src/huge.ts"]);
  assert.equal(result.curtailed, true);
  assert.equal(result.skippedFiles, result.skippedPaths.length);
});

void test("detectMoves caps skippedPaths at MAX_SKIPPED_PATHS while reporting true skippedFiles total", () => {
  // Construct a diff with 12 oversized files (cap is 10)
  const diffParts: string[] = [];
  for (let i = 1; i <= 12; i++) {
    diffParts.push(`diff --git a/file${i}.ts b/file${i}.ts
--- a/file${i}.ts
+++ b/file${i}.ts
@@ -1,10 +1,1 @@
-l1
-l2
-l3
-l4
-l5
-l6
-l7
-l8
-l9
-l10
 context
`);
  }
  const files = parseDiff(diffParts.join(""));
  const result = detectMoves(files, { maxDiffLinesPerFile: 5 });

  assert.equal(result.skippedFiles, 12);
  assert.equal(result.skippedPaths.length, MAX_SKIPPED_PATHS);
  assert.equal(result.skippedPaths.length, 10);
  assert.deepEqual(result.skippedPaths, [
    "file1.ts",
    "file2.ts",
    "file3.ts",
    "file4.ts",
    "file5.ts",
    "file6.ts",
    "file7.ts",
    "file8.ts",
    "file9.ts",
    "file10.ts",
  ]);
  assert.equal(result.curtailed, true);
});

void test("detectMoves pure rename with no hunks does not count toward skippedFiles or skippedPaths", () => {
  const diff = `diff --git a/old-name.ts b/new-name.ts
similarity index 100%
rename from old-name.ts
rename to new-name.ts
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.skippedFiles, 0);
  assert.deepEqual(result.skippedPaths, []);
  assert.equal(result.curtailed, false);
});

/* ------------------------------------------------------------- progressive phases and ceilings */

function makeDiffFile(
  path: string,
  hunks: Array<{
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: Array<{
      type: "del" | "add" | "context";
      oldNumber?: number;
      newNumber?: number;
      text: string;
    }>;
  }>,
): DiffFile {
  let additions = 0;
  let deletions = 0;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.type === "add") additions++;
      else if (l.type === "del") deletions++;
    }
  }
  return {
    path,
    oldPath: path,
    oldBlob: null,
    newBlob: null,
    status: "modified",
    binary: false,
    displayPath: path,
    additions,
    deletions,
    hunks: hunks.map((h) => ({
      oldStart: h.oldStart,
      oldLines: h.oldLines,
      newStart: h.newStart,
      newLines: h.newLines,
      header: `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`,
      lines: h.lines.map((l) => ({
        type: l.type,
        oldNumber: l.oldNumber ?? null,
        newNumber: l.newNumber ?? null,
        text: l.text,
      })),
    })),
  };
}

void test("phase A with a large scope returns within its wall clock and reports itself curtailed", () => {
  // Construct a large scope with 600 moved functions
  const delLines = [];
  const addLines = [];
  for (let f = 0; f < 600; f++) {
    delLines.push({
      type: "del" as const,
      oldNumber: f * 5 + 1,
      text: `function largeScopeHelper_${f}(val: number): number {`,
    });
    delLines.push({
      type: "del" as const,
      oldNumber: f * 5 + 2,
      text: `  const multiplied = val * 3;`,
    });
    delLines.push({
      type: "del" as const,
      oldNumber: f * 5 + 3,
      text: `  return multiplied + ${f};`,
    });
    delLines.push({ type: "del" as const, oldNumber: f * 5 + 4, text: `}` });
    delLines.push({
      type: "context" as const,
      oldNumber: f * 5 + 5,
      newNumber: f * 5 + 5,
      text: `// separator`,
    });

    addLines.push({
      type: "add" as const,
      newNumber: f * 5 + 1,
      text: `function largeScopeHelper_${f}(val: number): number {`,
    });
    addLines.push({
      type: "add" as const,
      newNumber: f * 5 + 2,
      text: `  const multiplied = val * 3;`,
    });
    addLines.push({
      type: "add" as const,
      newNumber: f * 5 + 3,
      text: `  return multiplied + ${f};`,
    });
    addLines.push({ type: "add" as const, newNumber: f * 5 + 4, text: `}` });
    addLines.push({
      type: "context" as const,
      oldNumber: f * 5 + 5,
      newNumber: f * 5 + 5,
      text: `// separator`,
    });
  }

  const fileA = makeDiffFile("source.ts", [
    { oldStart: 1, oldLines: delLines.length, newStart: 1, newLines: 0, lines: delLines },
  ]);
  const fileB = makeDiffFile("target.ts", [
    { oldStart: 1, oldLines: 0, newStart: 1, newLines: addLines.length, lines: addLines },
  ]);

  const start = Date.now();
  const resultA = detectMoves([fileA, fileB], PHASE_A_OPTIONS);
  const elapsed = Date.now() - start;

  // Phase A has a 300 ms wall clock budget; ensure it returns promptly within budget
  assert.ok(elapsed <= 450, `Phase A took ${elapsed}ms, expected <= 450ms`);
  assert.equal(resultA.curtailed, true);
  assert.equal(resultA.curtailed, true);
});

void test("phase B on the same input finds at least as many moves as phase A, never fewer", () => {
  // Use the same 600-function input where Phase A was curtailed by maxMoves (500)
  const delLines = [];
  const addLines = [];
  for (let f = 0; f < 600; f++) {
    delLines.push({
      type: "del" as const,
      oldNumber: f * 5 + 1,
      text: `function largeScopeHelper_${f}(val: number): number {`,
    });
    delLines.push({
      type: "del" as const,
      oldNumber: f * 5 + 2,
      text: `  const multiplied = val * 3;`,
    });
    delLines.push({
      type: "del" as const,
      oldNumber: f * 5 + 3,
      text: `  return multiplied + ${f};`,
    });
    delLines.push({ type: "del" as const, oldNumber: f * 5 + 4, text: `}` });
    delLines.push({
      type: "context" as const,
      oldNumber: f * 5 + 5,
      newNumber: f * 5 + 5,
      text: `// separator`,
    });

    addLines.push({
      type: "add" as const,
      newNumber: f * 5 + 1,
      text: `function largeScopeHelper_${f}(val: number): number {`,
    });
    addLines.push({
      type: "add" as const,
      newNumber: f * 5 + 2,
      text: `  const multiplied = val * 3;`,
    });
    addLines.push({
      type: "add" as const,
      newNumber: f * 5 + 3,
      text: `  return multiplied + ${f};`,
    });
    addLines.push({ type: "add" as const, newNumber: f * 5 + 4, text: `}` });
    addLines.push({
      type: "context" as const,
      oldNumber: f * 5 + 5,
      newNumber: f * 5 + 5,
      text: `// separator`,
    });
  }

  const fileA = makeDiffFile("source.ts", [
    { oldStart: 1, oldLines: delLines.length, newStart: 1, newLines: 0, lines: delLines },
  ]);
  const fileB = makeDiffFile("target.ts", [
    { oldStart: 1, oldLines: 0, newStart: 1, newLines: addLines.length, lines: addLines },
  ]);

  const resultA = detectMoves([fileA, fileB], PHASE_A_OPTIONS);
  const resultB = detectMoves([fileA, fileB], PHASE_B_OPTIONS);

  assert.equal(resultA.moves.length, 500);
  assert.equal(resultB.moves.length, 600);
  assert.ok(
    resultB.moves.length >= resultA.moves.length,
    `Phase B found ${resultB.moves.length} moves, less than Phase A (${resultA.moves.length})`,
  );
});

void test("a file just under the per-file cap is analysed; just over is excluded, in BOTH phases identically", () => {
  // Cap is 25,000 diff lines in both phases
  // Just under: exactly 25,000 lines
  const linesUnder = [];
  for (let i = 0; i < 25000; i++) {
    linesUnder.push({ type: "del" as const, oldNumber: i + 1, text: `const line_${i} = ${i};` });
  }
  const fileUnder = makeDiffFile("underCap.ts", [
    { oldStart: 1, oldLines: 25000, newStart: 1, newLines: 0, lines: linesUnder },
  ]);

  // Just over: exactly 25,001 lines
  const linesOver = [];
  for (let i = 0; i < 25001; i++) {
    linesOver.push({ type: "del" as const, oldNumber: i + 1, text: `const line_${i} = ${i};` });
  }
  const fileOver = makeDiffFile("overCap.ts", [
    { oldStart: 1, oldLines: 25001, newStart: 1, newLines: 0, lines: linesOver },
  ]);

  // Run Phase A
  const resAUnder = detectMoves([fileUnder], PHASE_A_OPTIONS);
  assert.equal(resAUnder.skippedFiles, 0);
  assert.deepEqual(resAUnder.skippedPaths, []);

  const resAOver = detectMoves([fileOver], PHASE_A_OPTIONS);
  assert.equal(resAOver.skippedFiles, 1);
  assert.deepEqual(resAOver.skippedPaths, ["overCap.ts"]);
  assert.equal(resAOver.curtailed, true);
  assert.equal(resAOver.curtailed, true);

  // Run Phase B
  const resBUnder = detectMoves([fileUnder], PHASE_B_OPTIONS);
  assert.equal(resBUnder.skippedFiles, 0);
  assert.deepEqual(resBUnder.skippedPaths, []);

  const resBOver = detectMoves([fileOver], PHASE_B_OPTIONS);
  assert.equal(resBOver.skippedFiles, 1);
  assert.deepEqual(resBOver.skippedPaths, ["overCap.ts"]);
  assert.equal(resBOver.curtailed, true);
  assert.equal(resBOver.curtailed, true);

  // Inclusion decisions must be IDENTICAL across phases
  assert.equal(resAUnder.skippedFiles, resBUnder.skippedFiles);
  assert.deepEqual(resAUnder.skippedPaths, resBUnder.skippedPaths);
  assert.equal(resAOver.skippedFiles, resBOver.skippedFiles);
  assert.deepEqual(resAOver.skippedPaths, resBOver.skippedPaths);
});

void test("budget exhaustion by candidate count and by wall clock each report correctly", () => {
  const diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,5 +1,1 @@
-function funcTiming(): string {
-  const t = "test";
-  return t;
-}
context
diff --git a/b.ts b/b.ts
--- /dev/null
+++ b/b.ts
@@ -0,0 +1,4 @@
+function funcTiming(): string {
+  const t = "test";
+  return t;
+}
`;
  const files = parseDiff(diff);

  // Wall clock budget exhaustion
  const timeCurtailed = detectMoves(files, { maxTimeMs: 0 });
  assert.equal(timeCurtailed.curtailed, true);
  assert.equal(timeCurtailed.curtailed, true);

  // Candidate count budget exhaustion
  const candidateCurtailed = detectMoves(files, { maxCandidates: 0 });
  assert.equal(candidateCurtailed.curtailed, true);
  assert.equal(candidateCurtailed.curtailed, true);
});

void test("DETECTOR_VERSION is a non-empty stable constant", () => {
  // The exact value is pinned in test/detectorVersion.test.ts, which owns the policy.
  // Asserting it here too would mean two places to update and one to forget.
  assert.equal(typeof DETECTOR_VERSION, "string");
  assert.match(DETECTOR_VERSION, /^v\d+$/);
});

/* ------------------------------------------------------------- progress streaming & retraction */

void test("progress fires once per completed pass with cumulative, never-shrinking moves", () => {
  // Diff containing Pass 1 (exact), Pass 2 (re-indented), and Pass 3 (lightly edited) moves
  const diff = `diff --git a/source.ts b/source.ts
--- a/source.ts
+++ b/source.ts
@@ -1,25 +1,1 @@
-function exactAlpha(x: number): number {
-  const factor = 10;
-  return x * factor;
-}
-function indentBeta(y: number): number {
-  const step = 20;
-  return y + step;
-}
-function buildSqlQuery(table: string, id: number): string {
-  const selectClause = "SELECT id, count FROM " + table;
-  const whereClause = "WHERE id = " + id;
-  const orderClause = "ORDER BY id ASC";
-  return selectClause + " " + whereClause + " " + orderClause;
-}
context
diff --git a/target.ts b/target.ts
--- /dev/null
+++ b/target.ts
@@ -0,0 +1,24 @@
+function exactAlpha(x: number): number {
+  const factor = 10;
+  return x * factor;
+}
+class ServiceContainer {
+  function indentBeta(y: number): number {
+    const step = 20;
+    return y + step;
+  }
+}
+function buildSqlQuery(table: string, id: string): string {
+  const selectClause = "SELECT id, title FROM " + table;
+  const whereClause = "WHERE id = " + id;
+  const orderClause = "ORDER BY id DESC";
+  return selectClause + " " + whereClause + " " + orderClause;
+}
+`;
  const files = parseDiff(diff);
  const progressList: MoveDetectionProgress[] = [];

  const result = detectMoves(files, undefined, (p) => {
    progressList.push(p);
  });

  // Exactly 3 passes executed and fired
  assert.equal(progressList.length, 3);
  assert.equal(progressList[0]!.pass, 1);
  assert.equal(progressList[1]!.pass, 2);
  assert.equal(progressList[2]!.pass, 3);

  // Cumulative and never-shrinking
  const count1 = progressList[0]!.moves.length;
  const count2 = progressList[1]!.moves.length;
  const count3 = progressList[2]!.moves.length;

  assert.ok(count1 >= 1, "Pass 1 should have exact moves");
  assert.ok(count2 > count1, "Pass 2 should append indentation moves");
  assert.ok(count3 > count2, "Pass 3 should append lightly edited moves");

  // Every move in pass 1 appears in pass 2 in identical order
  for (let i = 0; i < count1; i++) {
    assert.equal(progressList[0]!.moves[i]!.id, progressList[1]!.moves[i]!.id);
  }
  // Every move in pass 2 appears in pass 3 in identical order
  for (let i = 0; i < count2; i++) {
    assert.equal(progressList[1]!.moves[i]!.id, progressList[2]!.moves[i]!.id);
  }

  // Final result contains all moves
  assert.equal(result.moves.length, count3);
});

void test("every move seen in any progress callback appears in the final result (retraction prevention on maxMoves)", () => {
  // Construct a diff with moves across z.ts, b.ts, a.ts
  // z.ts is evaluated first in discovery order; alphabetical sorting would place it last!
  const diff = `diff --git a/z.ts b/z.ts
--- a/z.ts
+++ b/z.ts
@@ -1,5 +1,1 @@
-function zFunction(n: number): number {
-  const zVal = n * 26;
-  return zVal;
-}
context
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,5 +1,1 @@
-function bFunction(n: number): number {
-  const bVal = n * 2;
-  return bVal;
-}
context
diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,5 +1,1 @@
-function aFunction(n: number): number {
-  const aVal = n * 1;
-  return aVal;
-}
context
diff --git a/out.ts b/out.ts
--- /dev/null
+++ b/out.ts
@@ -0,0 +1,15 @@
+function zFunction(n: number): number {
+  const zVal = n * 26;
+  return zVal;
+}
+function bFunction(n: number): number {
+  const bVal = n * 2;
+  return bVal;
+}
+function aFunction(n: number): number {
+  const aVal = n * 1;
+  return aVal;
+}
+`;
  const files = parseDiff(diff);
  const progressList: MoveDetectionProgress[] = [];

  // Set maxMoves to 1. The first move discovered (z.ts) must be emitted and preserved.
  // Truncation after sorting would drop z.ts and keep a.ts instead, retracting z.ts!
  const result = detectMoves(files, { maxMoves: 1 }, (p) => {
    progressList.push(p);
  });

  assert.equal(result.moves.length, 1);
  assert.equal(result.curtailed, true);

  const finalIds = new Set(result.moves.map((m) => m.id));
  assert.ok(progressList.length > 0, "Expected at least one progress callback");

  for (const progress of progressList) {
    for (const move of progress.moves) {
      assert.ok(
        finalIds.has(move.id),
        `Emitted move ${move.id} (${move.source.path}) was retracted from final result!`,
      );
    }
  }
});

void test("detection with no callback behaves exactly as before", () => {
  const diff = `diff --git a/src/old.ts b/src/old.ts
--- a/src/old.ts
+++ b/src/old.ts
@@ -1,5 +1,1 @@
-function computeTotal(items: number[]): number {
-  let sum = 0;
-  for (const x of items) sum += x;
-  return sum;
-}
context
diff --git a/src/new.ts b/src/new.ts
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,5 @@
+function computeTotal(items: number[]): number {
+  let sum = 0;
+  for (const x of items) sum += x;
+  return sum;
+}
+`;
  const files = parseDiff(diff);

  const resWithout = detectMoves(files);
  const resWithNoop = detectMoves(files, undefined, () => {});

  assert.deepEqual(resWithout, resWithNoop);
});

void test("a throwing callback does not abort detection", () => {
  const diff = `diff --git a/src/old.ts b/src/old.ts
--- a/src/old.ts
+++ b/src/old.ts
@@ -1,5 +1,1 @@
-function computeTotal(items: number[]): number {
-  let sum = 0;
-  for (const x of items) sum += x;
-  return sum;
-}
context
diff --git a/src/new.ts b/src/new.ts
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,5 @@
+function computeTotal(items: number[]): number {
+  let sum = 0;
+  for (const x of items) sum += x;
+  return sum;
+}
+`;
  const files = parseDiff(diff);

  let thrownCount = 0;
  const throwingCallback = () => {
    thrownCount++;
    throw new Error("Simulated consumer callback crash");
  };

  // Must complete normally and return results without propagating the throw
  const result = detectMoves(files, undefined, throwingCallback);

  assert.ok(thrownCount > 0, "Expected throwing callback to have been invoked");
  assert.equal(result.moves.length, 1);
  assert.equal(result.moves[0]!.kind, "exact");
});

void test("a run curtailed mid-way still emits the passes that completed", () => {
  // Construct a diff with both exact and indentation moves
  const diff = `diff --git a/src/old.ts b/src/old.ts
--- a/src/old.ts
+++ b/src/old.ts
@@ -1,10 +1,1 @@
-function exactSnippet(x: number): number {
-  const step = 100;
-  return x + step;
-}
-function indentSnippet(y: number): number {
-  const val = 200;
-  return y + val;
-}
context
diff --git a/src/new.ts b/src/new.ts
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,10 @@
+function exactSnippet(x: number): number {
+  const step = 100;
+  return x + step;
+}
+class SubService {
+  function indentSnippet(y: number): number {
+    const val = 200;
+    return y + val;
+  }
+}
+`;
  const files = parseDiff(diff);
  const progressList: MoveDetectionProgress[] = [];

  // Setting maxMoves = 1 means Pass 1 (exact) finds 1 move and hits maxMoves.
  // Pass 2 and Pass 3 are skipped due to moves.length >= maxMoves.
  const result = detectMoves(files, { maxMoves: 1 }, (p) => {
    progressList.push(p);
  });

  assert.equal(result.curtailed, true);
  // Pass 1 completed and emitted its result before the run stopped
  assert.equal(progressList.length, 1);
  assert.equal(progressList[0]!.pass, 1);
  assert.equal(progressList[0]!.moves.length, 1);
  assert.equal(progressList[0]!.moves[0]!.kind, "exact");
});

/* ------------------------------------------------------------- duplicated code (1 -> N copy groups) */

void test("1 source -> 2 destinations emits two pairs sharing a groupId, each with groupSize: 2", () => {
  const diff = `diff --git a/source.ts b/source.ts
--- a/source.ts
+++ b/source.ts
@@ -10,6 +10,1 @@
-function calculateSubtotal(items: CartItem[]): number {
-  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
-  logAnalyticsEvent("calc_subtotal", subtotal);
-  return subtotal;
-}
context
diff --git a/dest1.ts b/dest1.ts
--- /dev/null
+++ b/dest1.ts
@@ -0,0 +1,5 @@
+function calculateSubtotal(items: CartItem[]): number {
+  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
+  logAnalyticsEvent("calc_subtotal", subtotal);
+  return subtotal;
+}
diff --git a/dest2.ts b/dest2.ts
--- /dev/null
+++ b/dest2.ts
@@ -0,0 +1,5 @@
+function calculateSubtotal(items: CartItem[]): number {
+  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
+  logAnalyticsEvent("calc_subtotal", subtotal);
+  return subtotal;
+}
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 2);
  const [m1, m2] = result.moves;

  // Both moves must share the same groupId
  assert.ok(typeof m1!.groupId === "string" && m1!.groupId.length > 0);
  assert.equal(m1!.groupId, m2!.groupId);

  // Both moves must report groupSize: 2
  assert.equal(m1!.groupSize, 2);
  assert.equal(m2!.groupSize, 2);

  // Shared source location
  assert.deepEqual(m1!.source, {
    path: "source.ts",
    startLine: 10,
    endLine: 14,
  });
  assert.deepEqual(m2!.source, m1!.source);

  // Targets point to dest1.ts and dest2.ts
  const targetPaths = [m1!.target.path, m2!.target.path].toSorted();
  assert.deepEqual(targetPaths, ["dest1.ts", "dest2.ts"]);
});

void test("1 -> 1 emits neither field and is byte-identical to the previous output", () => {
  const diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -10,6 +10,1 @@
-function calculateSubtotal(items: CartItem[]): number {
-  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
-  logAnalyticsEvent("calc_subtotal", subtotal);
-  return subtotal;
-}
context
diff --git a/b.ts b/b.ts
--- /dev/null
+++ b/b.ts
@@ -0,0 +1,5 @@
+function calculateSubtotal(items: CartItem[]): number {
+  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
+  logAnalyticsEvent("calc_subtotal", subtotal);
+  return subtotal;
+}
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;

  assert.equal(move.groupId, undefined);
  assert.equal(move.groupSize, undefined);
  assert.equal("groupId" in move, false);
  assert.equal("groupSize" in move, false);
});

void test("1 -> N above the cap emits nothing", () => {
  // Cap is 3. Emit to 4 destinations: dest1, dest2, dest3, dest4.
  const diff = `diff --git a/source.ts b/source.ts
--- a/source.ts
+++ b/source.ts
@@ -10,6 +10,1 @@
-function calculateSubtotal(items: CartItem[]): number {
-  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
-  logAnalyticsEvent("calc_subtotal", subtotal);
-  return subtotal;
-}
context
diff --git a/dest1.ts b/dest1.ts
--- /dev/null
+++ b/dest1.ts
@@ -0,0 +1,5 @@
+function calculateSubtotal(items: CartItem[]): number {
+  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
+  logAnalyticsEvent("calc_subtotal", subtotal);
+  return subtotal;
+}
diff --git a/dest2.ts b/dest2.ts
--- /dev/null
+++ b/dest2.ts
@@ -0,0 +1,5 @@
+function calculateSubtotal(items: CartItem[]): number {
+  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
+  logAnalyticsEvent("calc_subtotal", subtotal);
+  return subtotal;
+}
diff --git a/dest3.ts b/dest3.ts
--- /dev/null
+++ b/dest3.ts
@@ -0,0 +1,5 @@
+function calculateSubtotal(items: CartItem[]): number {
+  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
+  logAnalyticsEvent("calc_subtotal", subtotal);
+  return subtotal;
+}
diff --git a/dest4.ts b/dest4.ts
--- /dev/null
+++ b/dest4.ts
@@ -0,0 +1,5 @@
+function calculateSubtotal(items: CartItem[]): number {
+  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
+  logAnalyticsEvent("calc_subtotal", subtotal);
+  return subtotal;
+}
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  // Suppressed entirely above cap (0 moves, not truncated to 3)
  assert.equal(result.moves.length, 0);
});

void test("a repeated boilerplate block whose text also appears in unchanged context is rejected, while a substantive block with the same line count is accepted", () => {
  // 1. Repeated boilerplate block (4 lines): high identifier diversity, but appears in unchanged context in source.ts
  const boilerplateDiff = `diff --git a/source.ts b/source.ts
--- a/source.ts
+++ b/source.ts
@@ -1,15 +1,11 @@
-function handleActionError(payload: ActionPayload, code: number) {
-  logger.error("action_failure", payload, code);
-  throw new ProcessingError(code);
-}
 contextLine1
 contextLine2
 contextLine3
+somethingElse
@@ -30,6 +26,6 @@
 contextAlpha
 function handleActionError(payload: ActionPayload, code: number) {
   logger.error("action_failure", payload, code);
   throw new ProcessingError(code);
 }
 contextBeta
diff --git a/b.ts b/b.ts
--- /dev/null
+++ b/b.ts
@@ -0,0 +1,4 @@
+function handleActionError(payload: ActionPayload, code: number) {
+  logger.error("action_failure", payload, code);
+  throw new ProcessingError(code);
+}
diff --git a/c.ts b/c.ts
--- /dev/null
+++ b/c.ts
@@ -0,0 +1,4 @@
+function handleActionError(payload: ActionPayload, code: number) {
+  logger.error("action_failure", payload, code);
+  throw new ProcessingError(code);
+}
+`;
  const filesBoilerplate = parseDiff(boilerplateDiff);
  const resultBoilerplate = detectMoves(filesBoilerplate);
  assert.equal(resultBoilerplate.moves.length, 0);

  // 2. Substantive block with the exact same line count (4 lines): does NOT appear in context
  const substantiveDiff = `diff --git a/source.ts b/source.ts
--- a/source.ts
+++ b/source.ts
@@ -1,15 +1,11 @@
-function computeInvoiceTotal(price: number, tax: number): number {
-  const adjusted = price * 1.05;
-  return adjusted + tax;
-}
 contextLine1
 contextLine2
 contextLine3
+somethingElse
diff --git a/b.ts b/b.ts
--- /dev/null
+++ b/b.ts
@@ -0,0 +1,4 @@
+function computeInvoiceTotal(price: number, tax: number): number {
+  const adjusted = price * 1.05;
+  return adjusted + tax;
+}
diff --git a/c.ts b/c.ts
--- /dev/null
+++ b/c.ts
@@ -0,0 +1,4 @@
+function computeInvoiceTotal(price: number, tax: number): number {
+  const adjusted = price * 1.05;
+  return adjusted + tax;
+}
+`;
  const filesSubstantive = parseDiff(substantiveDiff);
  const resultSubstantive = detectMoves(filesSubstantive);
  assert.equal(resultSubstantive.moves.length, 2);
  assert.equal(resultSubstantive.moves[0]!.groupSize, 2);
  assert.equal(resultSubstantive.moves[1]!.groupSize, 2);
  assert.equal(resultSubstantive.moves[0]!.groupId, resultSubstantive.moves[1]!.groupId);
});

void test("fan-out in the edited pass is not emitted", () => {
  // A source deleted from source.ts matches with light edits in both target1.ts and target2.ts.
  // In Pass 3, fan-out must stay strictly 1 -> 1 and reject ambiguous multiplicity.
  const diff = `diff --git a/source.ts b/source.ts
--- a/source.ts
+++ b/source.ts
@@ -10,6 +10,1 @@
-function buildSqlQuery(table: string, id: number): string {
-  const selectClause = "SELECT id, count FROM " + table;
-  const whereClause = "WHERE id = " + id;
-  const orderClause = "ORDER BY id ASC";
-  return selectClause + " " + whereClause + " " + orderClause;
-}
context
diff --git a/target1.ts b/target1.ts
--- /dev/null
+++ b/target1.ts
@@ -0,0 +1,6 @@
+function buildSqlQuery(table: string, id: string): string {
+  const selectClause = "SELECT id, title FROM " + table;
+  const whereClause = "WHERE id = " + id;
  const orderClause = "ORDER BY id DESC";
  return selectClause + " " + whereClause + " " + orderClause;
}
diff --git a/target2.ts b/target2.ts
--- /dev/null
+++ b/target2.ts
@@ -0,0 +1,6 @@
+function buildSqlQuery(table: string, id: boolean): string {
+  const selectClause = "SELECT id, active FROM " + table;
+  const whereClause = "WHERE id = " + id;
  const orderClause = "ORDER BY id DESC";
  return selectClause + " " + whereClause + " " + orderClause;
}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  // In the edited pass, multiple destinations are ambiguous and suppressed (0 moves)
  assert.equal(result.moves.length, 0);
});

void test("the source lines of a copy group are claimed once, and no destination is silently dropped", () => {
  const diff = `diff --git a/source.ts b/source.ts
--- a/source.ts
+++ b/source.ts
@@ -10,6 +10,1 @@
-function calculateSubtotal(items: CartItem[]): number {
-  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
-  logAnalyticsEvent("calc_subtotal", subtotal);
-  return subtotal;
-}
context
diff --git a/dest1.ts b/dest1.ts
--- /dev/null
+++ b/dest1.ts
@@ -0,0 +1,5 @@
+function calculateSubtotal(items: CartItem[]): number {
+  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
+  logAnalyticsEvent("calc_subtotal", subtotal);
+  return subtotal;
+}
diff --git a/dest2.ts b/dest2.ts
--- /dev/null
+++ b/dest2.ts
@@ -0,0 +1,5 @@
+function calculateSubtotal(items: CartItem[]): number {
+  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
+  logAnalyticsEvent("calc_subtotal", subtotal);
+  return subtotal;
+}
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  // Both destinations must be present; destination 2 cannot be dropped because source lines were claimed
  assert.equal(result.moves.length, 2);
  const targetPaths = result.moves.map((m) => m.target.path).toSorted();
  assert.deepEqual(targetPaths, ["dest1.ts", "dest2.ts"]);
});

/* ------------------------------------------------------------- atomic group emission & generalised model */

void test("a group that would straddle maxMoves is emitted entirely or not at all (assert groupSize equals pairs actually emitted)", () => {
  // Construct 1 single move plus 1 3-destination copy group
  const diff = `diff --git a/single_source.ts b/single_source.ts
--- a/single_source.ts
+++ b/single_source.ts
@@ -10,6 +10,1 @@
-function computeSingleRatio(x: number): number {
-  const r = x * 100;
-  trackSingle(r);
-  return r;
-}
context
diff --git a/single_target.ts b/single_target.ts
--- /dev/null
+++ b/single_target.ts
@@ -0,0 +1,5 @@
+function computeSingleRatio(x: number): number {
+  const r = x * 100;
+  trackSingle(r);
+  return r;
+}
diff --git a/group_source.ts b/group_source.ts
--- a/group_source.ts
+++ b/group_source.ts
@@ -10,6 +10,1 @@
-function computeGroupFactor(base: number, multiplier: number): number {
-  const product = base * multiplier;
-  recordFactorMetric("factor_calc", product);
-  return product;
-}
context
diff --git a/dest1.ts b/dest1.ts
--- /dev/null
+++ b/dest1.ts
@@ -0,0 +1,5 @@
+function computeGroupFactor(base: number, multiplier: number): number {
+  const product = base * multiplier;
+  recordFactorMetric("factor_calc", product);
+  return product;
+}
diff --git a/dest2.ts b/dest2.ts
--- /dev/null
+++ b/dest2.ts
@@ -0,0 +1,5 @@
+function computeGroupFactor(base: number, multiplier: number): number {
+  const product = base * multiplier;
+  recordFactorMetric("factor_calc", product);
+  return product;
+}
diff --git a/dest3.ts b/dest3.ts
--- /dev/null
+++ b/dest3.ts
@@ -0,0 +1,5 @@
+function computeGroupFactor(base: number, multiplier: number): number {
+  const product = base * multiplier;
+  recordFactorMetric("factor_calc", product);
+  return product;
+}
+`;
  const files = parseDiff(diff);

  // Test across several caps:
  for (const cap of [1, 2, 3, 4, 5]) {
    const result = detectMoves(files, { maxMoves: cap });

    // Build actual pair counts per groupId
    const pairsByGroup = new Map<string, number>();
    for (const m of result.moves) {
      if (m.groupId) {
        pairsByGroup.set(m.groupId, (pairsByGroup.get(m.groupId) ?? 0) + 1);
      }
    }

    // Invariant: groupSize MUST equal the number of pairs ACTUALLY emitted in that group
    for (const m of result.moves) {
      if (m.groupId) {
        const actualCount = pairsByGroup.get(m.groupId)!;
        assert.equal(
          m.groupSize,
          actualCount,
          `At maxMoves=${cap}, move ${m.id} claims groupSize=${m.groupSize} but only ${actualCount} pairs were emitted!`,
        );
        assert.equal(
          m.groupSize,
          actualCount,
          `At maxMoves=${cap}, move ${m.id} claims groupSize=${m.groupSize} but only ${actualCount} pairs were emitted!`,
        );
      }
    }

    if (cap >= 4) {
      // Both the single move (1) and the copy group (3) fit (1 + 3 = 4 <= cap)
      assert.equal(result.moves.length, 4);
      assert.equal(pairsByGroup.size, 1);
      const groupCount = Array.from(pairsByGroup.values())[0]!;
      assert.equal(groupCount, 3);
    } else {
      // At cap <= 3: the copy group (3) would straddle maxMoves after the single move (1 + 3 > cap).
      // It must be emitted entirely or not at all (0 pairs from the group emitted).
      assert.equal(result.moves.length, 1);
      assert.equal(pairsByGroup.size, 0);
      assert.equal(result.moves[0]!.source.path, "single_source.ts");
      assert.equal(result.curtailed, true);
    }
  }
});

void test("two sources at different scores matching one target emit nothing", () => {
  // a.ts and b.ts both match shared.ts in the edited pass, but a.ts has fewer edits (higher score)
  // while b.ts has more edits (lower score).
  // In the edited pass, neither should be chosen — emit nothing!
  const diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,7 +1,1 @@
-function processInvoiceRecord(recordId: string, totalAmount: number): number {
-  validateInvoiceRecord(recordId);
-  const tax = totalAmount * 0.15;
-  auditInvoiceProcess(recordId);
-  const fee = totalAmount * 0.02;
-  return totalAmount + tax + fee;
-}
context
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,7 +1,1 @@
-function processInvoiceRecord(recordId: string, grossAmount: number): number {
-  checkInvoiceRecord(recordId);
-  const tax = grossAmount * 0.15;
-  auditInvoiceProcess(recordId);
-  const fee = grossAmount * 0.05;
-  return grossAmount + tax + fee;
-}
context
diff --git a/shared.ts b/shared.ts
--- /dev/null
+++ b/shared.ts
@@ -0,0 +1,7 @@
+function processInvoiceRecord(recordId: string, amount: number): number {
+  validateInvoiceRecord(recordId);
+  const tax = amount * 0.15;
+  auditInvoiceProcess(recordId);
+  const fee = amount * 0.02;
+  return amount + tax + fee;
+}
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  // Both sources match shared.ts at different scores in the edited pass. Must emit nothing!
  assert.equal(result.moves.length, 0);
});

void test("sibling function deleted elsewhere does not suppress genuine move", () => {
  // Scenario: computeShipping moves a.ts -> moved.ts
  // computeHandling (sibling: same shape, different name and field) is deleted in legacy.ts and moved nowhere
  // The genuine move of computeShipping must NOT be suppressed by the unrelated sibling deletion elsewhere.
  const diff = `diff --git a/a.ts b/a.ts
--- a.ts
+++ b.ts
@@ -1,7 +1,1 @@
-function computeShipping(items: CartItem[]): number {
-  let total = 0;
-  for (const item of items) {
-    total += item.shippingCost;
-  }
-  return total;
-}
context
diff --git a/legacy.ts b/legacy.ts
--- a.ts
+++ b.ts
@@ -1,7 +1,1 @@
-function computeHandling(extras: CartExtra[]): number {
-  let total = 0;
-  for (const extra of extras) {
-    total += extra.handlingFee;
-  }
-  return total;
-}
context
diff --git a/moved.ts b/moved.ts
--- /dev/null
+++ b/moved.ts
@@ -0,0 +1,7 @@
+function computeShipping(items: CartItem[]): number {
+  let total = 0;
+  for (const item of items) {
+    total += item.shippingCost;
+  }
+  return total;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  assert.equal(result.moves[0]!.source.path, "a.ts");
  assert.equal(result.moves[0]!.target.path, "moved.ts");
  assert.equal(result.moves[0]!.kind, "exact");
});

void test("cross-pass consolidation: exact match claimed in Pass 1 stands until fan-in replaces it", () => {
  // a.ts matches shared.ts exactly (Pass 1 candidate)
  // b.ts matches shared.ts with 1 line edit (near-match)
  // Cross-pass suppression was backed out because suppressing moves based on unclaimed deletions
  // falsely suppressed genuine moves when sibling functions (like computeShipping vs computeHandling)
  // were deleted elsewhere in scope.
  // Until fan-in replaces this with a multi-origin consolidation record ("Consolidated from a.ts, b.ts"),
  // Pass 1 claims the exact move (a.ts -> shared.ts) and b.ts is shown as a deletion.
  const diff = `diff --git a/a.ts b/a.ts
--- a.ts
+++ b.ts
@@ -1,7 +1,1 @@
-function calculateTotal(items: number[]): number {
-  let sum = 0;
-  for (const n of items) {
-    sum += n;
-  }
-  return sum;
-}
context
diff --git a/b.ts b/b.ts
--- a.ts
+++ b.ts
@@ -1,7 +1,1 @@
-function calculateTotal(items: number[]): number {
-  let sum = 0;
-  for (const n of items) {
-    sum += n * 1;
-  }
-  return sum;
-}
context
diff --git a/shared.ts b/shared.ts
--- /dev/null
+++ b/shared.ts
@@ -0,0 +1,7 @@
+function calculateTotal(items: number[]): number {
+  let sum = 0;
+  for (const n of items) {
+    sum += n;
+  }
+  return sum;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  // Exactly 1 move is emitted (a.ts -> shared.ts) rather than falsely dropping it
  assert.equal(result.moves.length, 1);
  assert.equal(result.moves[0]!.source.path, "a.ts");
  assert.equal(result.moves[0]!.target.path, "shared.ts");
  assert.equal(result.moves[0]!.kind, "exact");
});

void test("one source only near-match must still emit as edited kind (no over-suppression)", () => {
  // When only one source exists with near-match, it must NOT be suppressed
  const diff = `diff --git a/src/builder.ts b/src/builder.ts
--- a/src/builder.ts
+++ b/src/builder.ts
@@ -10,6 +10,1 @@
-function buildSqlQuery(table: string, id: number): string {
-  const selectClause = "SELECT id, count FROM " + table;
-  const whereClause = "WHERE id = " + id;
-  const orderClause = "ORDER BY id ASC";
-  return selectClause + " " + whereClause + " " + orderClause;
-}
context
diff --git a/src/queries.ts b/src/queries.ts
--- /dev/null
+++ b/src/queries.ts
@@ -0,0 +1,6 @@
+function buildSqlQuery(table: string, id: string): string {
+  const selectClause = "SELECT id, title FROM " + table;
+  const whereClause = "WHERE id = " + id;
+  const orderClause = "ORDER BY id DESC";
+  return selectClause + " " + whereClause + " " + orderClause;
+}
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  assert.equal(result.moves[0]!.kind, "edited");
  assert.equal(result.moves[0]!.source.path, "src/builder.ts");
  assert.equal(result.moves[0]!.target.path, "src/queries.ts");
});

void test("2 sources -> 1 target emits two pairs sharing a groupId with groupRole target and groupSize 2", () => {
  const diff = `diff --git a/priority-a.ts b/priority-a.ts
--- a/priority-a.ts
+++ b/priority-a.ts
@@ -1,8 +1,1 @@
-function evaluatePriority(task: TaskItem): number {
-  const score = task.urgency * 2;
-  if (task.blocked) {
-    return 0;
-  }
-  return score + task.importance;
-}
context
diff --git a/priority-b.ts b/priority-b.ts
--- a/priority-b.ts
+++ b/priority-b.ts
@@ -1,8 +1,1 @@
-function evaluatePriority(task: TaskItem): number {
-  const score = task.urgency * 2;
-  if (task.blocked) {
-    return 0;
-  }
-  return score + task.importance;
-}
context
diff --git a/priority-shared.ts b/priority-shared.ts
--- /dev/null
+++ b/priority-shared.ts
@@ -0,0 +1,7 @@
+function evaluatePriority(task: TaskItem): number {
+  const score = task.urgency * 2;
+  if (task.blocked) {
+    return 0;
+  }
+  return score + task.importance;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 2);
  const [m1, m2] = result.moves;
  assert.ok(m1 && m2);
  assert.equal(m1.groupId, m2.groupId);
  assert.equal(m1.groupRole, "target");
  assert.equal(m2.groupRole, "target");
  assert.equal(m1.groupSize, 2);
  assert.equal(m2.groupSize, 2);
  assert.equal(m1.target.path, "priority-shared.ts");
  assert.equal(m2.target.path, "priority-shared.ts");
  assert.ok(
    (m1.source.path === "priority-a.ts" && m2.source.path === "priority-b.ts") ||
      (m1.source.path === "priority-b.ts" && m2.source.path === "priority-a.ts"),
  );
  assert.ok(isGroupMove(m1));
  assert.ok(isGroupMove(m2));
  assert.deepEqual(getMoveGroup(m1), {
    groupId: m1.groupId!,
    groupRole: "target",
    groupSize: 2,
  });
});

void test("3 sources -> 1 target emits three pairs sharing a groupId, while above cap (4) emits nothing", () => {
  const threeDiff = `diff --git a/s1.ts b/s1.ts
--- a/s1.ts
+++ b/s1.ts
@@ -1,8 +1,1 @@
-function evaluatePriority(task: TaskItem): number {
-  const score = task.urgency * 2;
-  if (task.blocked) {
-    return 0;
-  }
-  return score + task.importance;
-}
context
diff --git a/s2.ts b/s2.ts
--- a/s2.ts
+++ b/s2.ts
@@ -1,8 +1,1 @@
-function evaluatePriority(task: TaskItem): number {
-  const score = task.urgency * 2;
-  if (task.blocked) {
-    return 0;
-  }
-  return score + task.importance;
-}
context
diff --git a/s3.ts b/s3.ts
--- a/s3.ts
+++ b/s3.ts
@@ -1,8 +1,1 @@
-function evaluatePriority(task: TaskItem): number {
-  const score = task.urgency * 2;
-  if (task.blocked) {
-    return 0;
-  }
-  return score + task.importance;
-}
context
diff --git a/shared.ts b/shared.ts
--- /dev/null
+++ b/shared.ts
@@ -0,0 +1,7 @@
+function evaluatePriority(task: TaskItem): number {
+  const score = task.urgency * 2;
+  if (task.blocked) {
+    return 0;
+  }
+  return score + task.importance;
+}
`;
  const res3 = detectMoves(parseDiff(threeDiff));
  assert.equal(res3.moves.length, 3);
  const gid = res3.moves[0]!.groupId;
  for (const m of res3.moves) {
    assert.equal(m.groupId, gid);
    assert.equal(m.groupRole, "target");
    assert.equal(m.groupSize, 3);
    assert.equal(m.target.path, "shared.ts");
  }

  // 4 sources -> 1 target: above cap (3), emits nothing
  const fourDiff =
    threeDiff +
    `diff --git a/s4.ts b/s4.ts
--- a/s4.ts
+++ b/s4.ts
@@ -1,8 +1,1 @@
-function evaluatePriority(task: TaskItem): number {
-  const score = task.urgency * 2;
-  if (task.blocked) {
-    return 0;
-  }
-  return score + task.importance;
-}
context
`;
  const res4 = detectMoves(parseDiff(fourDiff));
  assert.equal(res4.moves.length, 0);
});

void test("a fan-in group that would straddle maxMoves is emitted entirely or not at all", () => {
  const diff = `diff --git a/single-old.ts b/single-old.ts
--- a/single-old.ts
+++ b/single-old.ts
@@ -1,11 +1,1 @@
-function standaloneTask(alpha: number, beta: number): number {
-  const step1 = alpha * 2;
-  const step2 = beta * 3;
-  const step3 = step1 + step2;
-  const step4 = step3 * 4;
-  const step5 = step4 + 5;
-  const step6 = step5 * 6;
-  return step6;
-}
context
diff --git a/single-new.ts b/single-new.ts
--- /dev/null
+++ b/single-new.ts
@@ -0,0 +1,10 @@
+function standaloneTask(alpha: number, beta: number): number {
+  const step1 = alpha * 2;
+  const step2 = beta * 3;
+  const step3 = step1 + step2;
+  const step4 = step3 * 4;
+  const step5 = step4 + 5;
+  const step6 = step5 * 6;
+  return step6;
+}
diff --git a/s1.ts b/s1.ts
--- a/s1.ts
+++ b/s1.ts
@@ -1,8 +1,1 @@
-function evaluatePriority(task: TaskItem): number {
-  const score = task.urgency * 2;
-  if (task.blocked) {
-    return 0;
-  }
-  return score + task.importance;
-}
context
diff --git a/s2.ts b/s2.ts
--- a/s2.ts
+++ b/s2.ts
@@ -1,8 +1,1 @@
-function evaluatePriority(task: TaskItem): number {
-  const score = task.urgency * 2;
-  if (task.blocked) {
-    return 0;
-  }
-  return score + task.importance;
-}
context
diff --git a/s3.ts b/s3.ts
--- a/s3.ts
+++ b/s3.ts
@@ -1,8 +1,1 @@
-function evaluatePriority(task: TaskItem): number {
-  const score = task.urgency * 2;
-  if (task.blocked) {
-    return 0;
-  }
-  return score + task.importance;
-}
context
diff --git a/shared.ts b/shared.ts
--- /dev/null
+++ b/shared.ts
@@ -0,0 +1,7 @@
+function evaluatePriority(task: TaskItem): number {
+  const score = task.urgency * 2;
+  if (task.blocked) {
+    return 0;
+  }
+  return score + task.importance;
+}
`;
  const files = parseDiff(diff);

  // At cap = 1, 2, 3: single move fits, but 3-source fan-in group cannot fit.
  // Exactly 1 move is emitted (the single move); no partial fan-in pairs.
  for (const cap of [1, 2, 3]) {
    const res = detectMoves(files, { maxMoves: cap });
    assert.equal(res.moves.length, 1);
    assert.equal(res.moves[0]!.source.path, "single-old.ts");
    assert.equal(res.curtailed, true);
  }

  // At cap = 4: all 4 moves fit (1 single + 3 fan-in pairs)
  const res4 = detectMoves(files, { maxMoves: 4 });
  assert.equal(res4.moves.length, 4);
  const fanInMoves = res4.moves.filter((m) => m.groupRole === "target");
  assert.equal(fanInMoves.length, 3);
  for (const m of fanInMoves) {
    assert.equal(m.groupSize, 3);
  }
});

void test("boilerplate consolidated into one place is rejected by discriminators", () => {
  const boilerplateDiff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,6 +1,4 @@
-    if (!options) {
-      return;
-    }
     if (!options) {
       return;
     }
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,6 +1,4 @@
-    if (!options) {
-      return;
-    }
     if (!options) {
       return;
     }
diff --git a/shared.ts b/shared.ts
--- /dev/null
+++ b/shared.ts
@@ -0,0 +1,3 @@
+    if (!options) {
+      return;
+    }
`;
  const res = detectMoves(parseDiff(boilerplateDiff));
  assert.equal(res.moves.length, 0);
});

void test("single-pair moves still emit no group fields", () => {
  const diff = `diff --git a/src/old.ts b/src/old.ts
--- a/src/old.ts
+++ b/src/old.ts
@@ -1,5 +1,1 @@
-function runWorkerTask(): number {
-  const initial = 100;
-  return initial * 2;
-}
context
diff --git a/src/new.ts b/src/new.ts
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,4 @@
+function runWorkerTask(): number {
+  const initial = 100;
+  return initial * 2;
+}
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const m = result.moves[0]!;

  assert.equal(m.groupId, undefined);
  assert.equal(m.groupRole, undefined);
  assert.equal(m.groupSize, undefined);
  assert.equal(m.groupId, undefined);
  assert.equal(m.groupSize, undefined);

  assert.equal("groupId" in m, false);
  assert.equal("groupRole" in m, false);
  assert.equal("groupSize" in m, false);
  assert.equal("groupId" in m, false);
  assert.equal("groupSize" in m, false);

  assert.equal(isGroupMove(m), false);
  assert.equal(getMoveGroup(m), null);
});

void test("the group model round-trips through the worker message unchanged", () => {
  const diff = `diff --git a/source.ts b/source.ts
--- a/source.ts
+++ b/source.ts
@@ -10,6 +10,1 @@
-function calculateSubtotal(items: CartItem[]): number {
-  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
-  logAnalyticsEvent("calc_subtotal", subtotal);
-  return subtotal;
-}
context
diff --git a/dest1.ts b/dest1.ts
--- /dev/null
+++ b/dest1.ts
@@ -0,0 +1,5 @@
+function calculateSubtotal(items: CartItem[]): number {
+  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
+  logAnalyticsEvent("calc_subtotal", subtotal);
+  return subtotal;
+}
diff --git a/dest2.ts b/dest2.ts
--- /dev/null
+++ b/dest2.ts
@@ -0,0 +1,5 @@
+function calculateSubtotal(items: CartItem[]): number {
+  const subtotal = items.reduce((acc, it) => acc + it.price, 0);
+  logAnalyticsEvent("calc_subtotal", subtotal);
+  return subtotal;
+}
+`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 2);

  // Worker threads transfer objects via structuredClone
  const clonedMoves: CodeMove[] = structuredClone(result.moves);

  assert.deepEqual(clonedMoves, result.moves);

  for (const m of clonedMoves) {
    assert.equal(isGroupMove(m), true);
    const group = getMoveGroup(m);
    assert.ok(group !== null);
    assert.equal(group.groupId, m.groupId);
    assert.equal(group.groupRole, "source");
    assert.equal(group.groupSize, 2);
    assert.equal(m.groupId, m.groupId);
    assert.equal(m.groupRole, "source");
    assert.equal(m.groupSize, 2);
    assert.equal(m.groupSize, 2);
  }
});

/* ------------------------------------------------------------- re-indented internal-gap & replacement bridging */

void test("detectMoves expands re-indented extracted method body across parameterized 1-line edits as a single whole-line move", () => {
  // Regression for PR #419 src/diffSearch.ts (`blobsAtRight` lifted out of `searchSourcesFor`
  // into curried `blobsAtRightOf`, dedented by 2 spaces with 3 parameterized internal lines).
  const diff = `diff --git a/src/diffSearch.ts b/src/diffSearch.ts
index 6be37efa..f22fd427 100644
--- a/src/diffSearch.ts
+++ b/src/diffSearch.ts
@@ -255,4 +255,26 @@ export interface SearchSources {
   blobsAtRight?: (paths: readonly string[]) => Promise<Record<string, string>>;
 }
 
+/**
+ * Right-side blob oids for \`paths\`: the shown diff's new blobs first (no git
+ * call for a changed file), then \`git.blobsAt\` for the rest. A failed lookup
+ * leaves its paths out rather than failing the search.
+ */
+const blobsAtRightOf =
+  (shown: () => Promise<DiffFile[]>, right: string, dir: string) =>
+  async (paths: readonly string[]): Promise<Record<string, string>> => {
+    if (paths.length === 0) return {};
+    const files = await shown().catch((): DiffFile[] => []);
+    const known: Record<string, string> = {};
+    for (const file of files) {
+      if (file.path && file.newBlob) known[file.path] = file.newBlob;
+    }
+    const missing = paths.filter((p) => !known[p]);
+    if (missing.length === 0) return known;
+    const fromGit = await git
+      .blobsAt(right, missing, dir)
+      .catch((): Record<string, string> => ({}));
+    return { ...known, ...fromGit };
+  };
+
 export const searchSourcesFor = (
@@ -289,17 +311,4 @@ export const searchSourcesFor = (
     scopePaths: async () => scopePathsOf(await load("shown")),
-    blobsAtRight: async (paths) => {
-      if (paths.length === 0) return {};
-      const shown = await load("shown").catch(() => []);
-      const known: Record<string, string> = {};
-      for (const file of shown) {
-        if (file.path && file.newBlob) known[file.path] = file.newBlob;
-      }
-      const missing = paths.filter((p) => !known[p]);
-      if (missing.length === 0) return known;
-      const fromGit = await git
-        .blobsAt(resolved.right, missing, session.dir)
-        .catch((): Record<string, string> => ({}));
-      return { ...known, ...fromGit };
-    },
+    blobsAtRight: blobsAtRightOf(() => load("shown"), resolved.right, session.dir),
   };
 };
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "edited");
  assert.deepEqual(move.source, {
    path: "src/diffSearch.ts",
    startLine: 291,
    endLine: 302,
  });
  assert.deepEqual(move.target, {
    path: "src/diffSearch.ts",
    startLine: 266,
    endLine: 277,
  });
});

void test("detectMoves handles re-indented moved functions with an internal line insertion as a single edited range", () => {
  const diff = `diff --git a/src/oldService.ts b/src/oldService.ts
--- a/src/oldService.ts
+++ b/src/oldService.ts
@@ -1,7 +1,1 @@
-function processOrder(orderId: string, amount: number) {
-  validateOrder(orderId);
-  chargeCard(amount);
-  sendReceipt(orderId);
-  return { status: "completed" };
-}
 context
diff --git a/src/newService.ts b/src/newService.ts
new file mode 100644
--- /dev/null
+++ b/src/newService.ts
@@ -0,0 +1,9 @@
+export function createOrderProcessor() {
+  function processOrder(orderId: string, amount: number) {
+    validateOrder(orderId);
+    auditLog("process_order", orderId);
+    chargeCard(amount);
+    sendReceipt(orderId);
+    return { status: "completed" };
+  }
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "edited");
  assert.deepEqual(move.source, {
    path: "src/oldService.ts",
    startLine: 1,
    endLine: 6,
  });
  assert.deepEqual(move.target, {
    path: "src/newService.ts",
    startLine: 2,
    endLine: 8,
  });
});

void test("detectMoves Pass 3 lookahead steps across a 1-line replacement onto a substantive matching outer line", () => {
  const diff = `diff --git a/src/old_loader.ts b/src/old_loader.ts
--- a/src/old_loader.ts
+++ b/src/old_loader.ts
@@ -10,8 +10,1 @@
-  if (paths.length === 0) return {};
-  const shown = await load("shown").catch(() => []);
-  const known: Record<string, string> = {};
-  for (const file of shown) {
-    if (file.path && file.oldBlob) known[file.path] = file.oldBlob;
-  }
-  return known;
 context
diff --git a/src/new_loader.ts b/src/new_loader.ts
new file mode 100644
--- /dev/null
+++ b/src/new_loader.ts
@@ -0,0 +1,7 @@
+if (targetPaths.length === 0) return {};
+const files = await fetchEntries().catch((): Entry[] => []);
+const known: Record<string, string> = {};
+for (const file of files) {
+  if (file.path && file.newBlob) known[file.path] = file.newBlob;
+}
+return known;
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.equal(move.kind, "edited");
  assert.deepEqual(move.source, {
    path: "src/old_loader.ts",
    startLine: 10,
    endLine: 16,
  });
  assert.deepEqual(move.target, {
    path: "src/new_loader.ts",
    startLine: 1,
    endLine: 7,
  });
});

void test("detectMoves does not bridge across a rewritten function header onto an adjacent function's lone closing brace", () => {
  const diff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,8 +1,1 @@
-  finishUnrelatedOldWork();
-}
-function oldHelperName(raw: string) {
-  const normalized = raw.trim();
-  validateInput(normalized);
-  return formatOutput(normalized);
-}
 context
diff --git a/src/b.ts b/src/b.ts
new file mode 100644
--- /dev/null
+++ b/src/b.ts
@@ -0,0 +1,7 @@
+  completeDifferentTask();
+}
+function renamedHelperFn(raw: string, strict: boolean) {
+  const normalized = raw.trim();
+  validateInput(normalized);
+  return formatOutput(normalized);
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  // Must NOT jump over line 3 (`function ...`) onto line 2 (`}` of the preceding unrelated function)
  assert.equal(move.source.startLine, 4);
  assert.equal(move.target.startLine, 4);
});

void test("detectMoves suppresses in-place JSX wrapper re-indentation and duplicate sibling cross-matches while preserving cross-file extractions", () => {
  // Regression for PR #419 CommitViewer.tsx: wrapping a large JSX subtree containing two
  // repeated <colgroup> blocks in <div data-find-document> (+2 spaces indent) with extra
  // attributes inserted at the top of the hunk must NOT emit bogus same-hunk moves, while
  // still detecting a block genuinely extracted from that hunk into another file.
  const diff = `diff --git a/web/src/CommitViewer.tsx b/web/src/CommitViewer.tsx
--- a/web/src/CommitViewer.tsx
+++ b/web/src/CommitViewer.tsx
@@ -100,28 +100,32 @@ export function CommitViewer() {
   return (
-    <div className={styles.diffScroll} ref={scrollRef}>
-      {isPending && (
-        <div className={styles.emptyState}>
-          <LoadingLine text="Loading diff" />
-        </div>
-      )}
-      <div className={styles.extractedBanner}>
-        <span>Shared status notice</span>
-        <button onClick={onReset}>Reset view</button>
-      </div>
-      {view === "split" && (
-        <table className={styles.diffTable}>
-          <colgroup>
-            <col className={styles.linenoCol} />
-            <col />
-          </colgroup>
-        </table>
-      )}
-      {view === "unified" && (
-        <table className={styles.diffTable}>
-          <colgroup>
-            <col className={styles.linenoCol} />
-            <col />
-          </colgroup>
-        </table>
-      )}
-    </div>
+    <div
+      className={styles.diffScroll}
+      ref={scrollRef}
+      data-find-root
+      data-panel-id={pane}
+      data-find-open={findOpen || undefined}
+    >
+      <div data-find-document>
+        {isPending && (
+          <div className={styles.emptyState}>
+            <LoadingLine text="Loading diff" />
+          </div>
+        )}
+        {view === "split" && (
+          <table className={styles.diffTable} data-owner={owner} data-repo={repo}>
+            <colgroup>
+              <col className={styles.linenoCol} />
+              <col />
+            </colgroup>
+          </table>
+        )}
+        {view === "unified" && (
+          <table className={styles.diffTable} data-owner={owner} data-repo={repo}>
+            <colgroup>
+              <col className={styles.linenoCol} />
+              <col />
+            </colgroup>
+          </table>
+        )}
+      </div>
+    </div>
   );
diff --git a/web/src/BlobPane.tsx b/web/src/BlobPane.tsx
--- /dev/null
+++ b/web/src/BlobPane.tsx
@@ -0,0 +1,6 @@
+export function ExtractedBanner({ onReset }: { onReset: () => void }) {
+  return (
+    <div className={styles.extractedBanner}>
+      <span>Shared status notice</span>
+      <button onClick={onReset}>Reset view</button>
+    </div>
+  );
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  // Only the genuine cross-file extraction to BlobPane.tsx may be emitted;
  // zero bogus same-hunk moves inside CommitViewer.tsx.
  assert.equal(result.moves.length, 1);
  assert.equal(result.moves[0]!.source.path, "web/src/CommitViewer.tsx");
  assert.equal(result.moves[0]!.target.path, "web/src/BlobPane.tsx");
});

void test("detectMoves suppresses in-place ternary wrapping of an existing expression", () => {
  // Regression for PR #419 web/src/queries/keys.ts (`commitDiffKey`).
  const diff = `diff --git a/web/src/queries/keys.ts b/web/src/queries/keys.ts
--- a/web/src/queries/keys.ts
+++ b/web/src/queries/keys.ts
@@ -1124,12 +1124,25 @@ export const commitDiffKey = (
 ) =>
-  [
-    "pr",
-    typeof pr === "string" ? pr : prKey(pr),
-    "commitDiff",
-    snapshotId,
-    oid,
-    path ?? "",
-    hideWhitespace ?? false,
-    parent,
-  ] as const;
+  context !== undefined && context !== 3
+    ? ([
+        "pr",
+        typeof pr === "string" ? pr : prKey(pr),
+        "commitDiff",
+        snapshotId,
+        oid,
+        path ?? "",
+        hideWhitespace ?? false,
+        parent,
+        context,
+      ] as const)
+    : ([
+        "pr",
+        typeof pr === "string" ? pr : prKey(pr),
+        "commitDiff",
+        snapshotId,
+        oid,
+        path ?? "",
+        hideWhitespace ?? false,
+        parent,
+      ] as const);
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 0);
});

void test("detectMoves detects a sub-block genuinely reordered across an in-place re-indented body without marking the stationary body moved", () => {
  const diff = `diff --git a/src/panel.ts b/src/panel.ts
--- a/src/panel.ts
+++ b/src/panel.ts
@@ -1,15 +1,17 @@
-function movedHelper(x: number): number {
-  const scaled = x * 100;
-  recordHelperCall(scaled);
-  return scaled;
-}
-const stepOne = initializePanelState();
-const stepTwo = computeLayoutBounds(stepOne);
-const stepThree = attachResizeListener(stepTwo);
-const stepFour = hydrateInitialSelection(stepThree);
-const stepFive = scheduleFirstPaint(stepFour);
-const stepSix = finalizePanelMount(stepFive);
+export function setupPanelScope() {
+  const stepOne = initializePanelState();
+  const stepTwo = computeLayoutBounds(stepOne);
+  const stepThree = attachResizeListener(stepTwo);
+  const stepFour = hydrateInitialSelection(stepThree);
+  const stepFive = scheduleFirstPaint(stepFour);
+  const stepSix = finalizePanelMount(stepFive);
+  function movedHelper(x: number): number {
+    const scaled = x * 100;
+    recordHelperCall(scaled);
+    return scaled;
+  }
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  assert.deepEqual(result.moves[0]!.source, {
    path: "src/panel.ts",
    startLine: 1,
    endLine: 5,
  });
  assert.deepEqual(result.moves[0]!.target, {
    path: "src/panel.ts",
    startLine: 8,
    endLine: 12,
  });
});

void test("detectMoves does not suppress a cross-file move when a similar-shaped sibling function replaces it in-place", () => {
  // Adversarial regression: `computeShipping` moves verbatim to `src/shipping.ts` while
  // a sibling function `computeDiscount` (sharing identical control-flow lines and >=0.60
  // line similarity on edited lines) is added in `src/cart.ts` in the same hunk.
  const diff = `diff --git a/src/cart.ts b/src/cart.ts
--- a/src/cart.ts
+++ b/src/cart.ts
@@ -1,7 +1,7 @@
-function computeShipping(items: CartItem[]) {
-  let total = 0;
-  for (const x of items) {
-    total += x.shippingCost;
-  }
-  return total;
-}
+function computeHandling(items: CartItem[]) {
+  let total = 0;
+  for (const x of items) {
+    total += x.handlingCost;
+  }
+  return total;
+}
diff --git a/src/shipping.ts b/src/shipping.ts
new file mode 100644
--- /dev/null
+++ b/src/shipping.ts
@@ -0,0 +1,7 @@
+function computeShipping(items: CartItem[]) {
+  let total = 0;
+  for (const x of items) {
+    total += x.shippingCost;
+  }
+  return total;
+}
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  assert.equal(result.moves[0]!.kind, "exact");
  assert.deepEqual(result.moves[0]!.source, {
    path: "src/cart.ts",
    startLine: 1,
    endLine: 7,
  });
  assert.deepEqual(result.moves[0]!.target, {
    path: "src/shipping.ts",
    startLine: 1,
    endLine: 7,
  });
});

void test("detectMoves chains 3 consecutive fragments separated by 2-line edits into one move", () => {
  const diff = `diff --git a/src/old_pipeline.ts b/src/old_pipeline.ts
--- a/src/old_pipeline.ts
+++ b/src/old_pipeline.ts
@@ -1,20 +1,1 @@
-  const stage1A = normalizeRecords(rawRecords);
-  const stage1B = filterInvalidRecords(stage1A);
-  const stage1C = indexRecordsByKey(stage1B);
-  const stage1D = freezeIndexSnapshot(stage1C);
-  const stage1E = verifySnapshotIntegrity(stage1D);
-  const oldMetricOne = reportLegacyCounter("s1", stage1E.size);
-  const oldMetricTwo = flushLegacyCounter(oldMetricOne);
-  const stage2A = resolveDependencies(stage1E);
-  const stage2B = topologicallySortGraph(stage2A);
-  const stage2C = detectCycleViolations(stage2B);
-  const stage2D = partitionExecutionBatches(stage2C);
-  const stage2E = validateBatchQuotas(stage2D);
-  const oldTraceOne = beginLegacySpan("s2");
-  const oldTraceTwo = closeLegacySpan(oldTraceOne);
-  const stage3A = executeBatchPlan(stage2E);
-  const stage3B = collectBatchOutcomes(stage3A);
-  const stage3C = summarizePipelineRun(stage3B);
-  const stage3D = persistPipelineSummary(stage3C);
-  return stage3D;
 context
diff --git a/src/new_pipeline.ts b/src/new_pipeline.ts
new file mode 100644
--- /dev/null
+++ b/src/new_pipeline.ts
@@ -0,0 +1,19 @@
+    const stage1A = normalizeRecords(rawRecords);
+    const stage1B = filterInvalidRecords(stage1A);
+    const stage1C = indexRecordsByKey(stage1B);
+    const stage1D = freezeIndexSnapshot(stage1C);
+    const stage1E = verifySnapshotIntegrity(stage1D);
+    const telemetryA = emitPipelineGauge("stage_one", stage1E.size);
+    const telemetryB = recordStageCheckpoint(telemetryA);
+    const stage2A = resolveDependencies(stage1E);
+    const stage2B = topologicallySortGraph(stage2A);
+    const stage2C = detectCycleViolations(stage2B);
+    const stage2D = partitionExecutionBatches(stage2C);
+    const stage2E = validateBatchQuotas(stage2D);
+    const spanHandle = startStructuredTrace("stage_two");
+    const spanClosed = finishStructuredTrace(spanHandle);
+    const stage3A = executeBatchPlan(stage2E);
+    const stage3B = collectBatchOutcomes(stage3A);
+    const stage3C = summarizePipelineRun(stage3B);
+    const stage3D = persistPipelineSummary(stage3C);
+    return stage3D;
`;
  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  assert.deepEqual(result.moves[0]!.source, {
    path: "src/old_pipeline.ts",
    startLine: 1,
    endLine: 19,
  });
  assert.deepEqual(result.moves[0]!.target, {
    path: "src/new_pipeline.ts",
    startLine: 1,
    endLine: 19,
  });
});

void test("detectMoves expands >50-line re-indented functions across an internal edit without hitting MAX_LCS_CELLS cliff", () => {
  const beforeLines: string[] = [];
  const afterLines: string[] = [];
  for (let i = 1; i <= 60; i++) {
    if (i === 30) {
      beforeLines.push(`  const computed30 = legacyTransform(step29, session.config);`);
      afterLines.push(`    const computed30 = modernTransform(step29, activeOptions);`);
    } else {
      beforeLines.push(`  const step${i} = advanceComputation(${i}, inputPayload);`);
      afterLines.push(`    const step${i} = advanceComputation(${i}, inputPayload);`);
    }
  }

  const diff = [
    "diff --git a/src/large_old.ts b/src/large_old.ts",
    "--- a/src/large_old.ts",
    "+++ b/src/large_old.ts",
    "@@ -1,61 +1,1 @@",
    ...beforeLines.map((l) => `-${l}`),
    " context",
    "diff --git a/src/large_new.ts b/src/large_new.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/large_new.ts",
    "@@ -0,0 +1,60 @@",
    ...afterLines.map((l) => `+${l}`),
    "",
  ].join("\n");

  const files = parseDiff(diff);
  const result = detectMoves(files);

  assert.equal(result.moves.length, 1);
  assert.deepEqual(result.moves[0]!.source, {
    path: "src/large_old.ts",
    startLine: 1,
    endLine: 60,
  });
  assert.deepEqual(result.moves[0]!.target, {
    path: "src/large_new.ts",
    startLine: 1,
    endLine: 60,
  });
});

function deletedHunk(path: string, oldStart: number, lines: string[]): string[] {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${oldStart},${lines.length + 1} +${oldStart},1 @@`,
    ...lines.map((l) => `-${l}`),
    " context",
  ];
}

function newFile(path: string, lines: string[]): string[] {
  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ];
}

for (const blockLine of [
  "} else {",
  "} catch {",
  "} finally {",
  "try {",
  "do {",
  "return (",
  "return [",
  "default: {",
  "return null;",
  ") : null}",
]) {
  void test(`detectMoves does not match two blocks on a shared \`${blockLine}\` alone`, () => {
    // a.ts deletes a `switch` case and b.ts adds an unrelated helper. The only lines they share
    // are a closing `});`, a line of block keywords and the opening of a call to the same
    // function, which alone does not make b.ts's code a.ts's code moved.
    const diff = [
      ...deletedHunk("src/a.ts", 40, [
        "    switch (kind) {",
        '      case "LOAD_SELLER_ORDER":',
        '      case "LOAD_BUYER_ORDER": {',
        "        if (useCompactLayout) {",
        '          router.openScreen("Orders", {',
        '            selling: kind === "LOAD_SELLER_ORDER",',
        "          });",
        `        ${blockLine}`,
        '          router.openScreen("Account", {',
        '            screen: "MyOrders",',
        '            params: { selling: kind === "LOAD_SELLER_ORDER" },',
        "          });",
        "        }",
        "        break;",
        "      }",
        "    }",
      ]),
      ...newFile("src/b.ts", [
        "export const openInbox = (",
        "  router: Router,",
        "  params: InboxParams,",
        ") => {",
        "  if (useCompactInbox) {",
        '    router.openScreen("Shell", {',
        '      screen: "Inbox",',
        "      params,",
        "    });",
        `  ${blockLine}`,
        '    router.openScreen("Account", params);',
        "  }",
        "};",
      ]),
      "",
    ].join("\n");

    const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

    assert.deepEqual(
      result.moves.map((m) => ({ source: m.source, target: m.target })),
      [],
    );
  });
}

// A block moved whole with an edit every few lines, as islands of `step` lines between edited
// pairs. `edit(i)` gives island i's edited pair as [source lines, target lines].
function editedIslands(
  islands: number,
  stepLines: (i: number) => string[],
  edit: (i: number) => [string[], string[]],
): [string[], string[]] {
  const source: string[] = [];
  const target: string[] = [];
  for (let i = 0; i < islands; i++) {
    const [from, to] = edit(i);
    source.push(...stepLines(i), ...from);
    target.push(...stepLines(i), ...to);
  }
  return [source, target];
}

void test("detectMoves reports a block git shows on both sides of an unchanged row as moved", () => {
  // The rules query stays where it was, re-indented, but git anchors the hunk on a bare `);` that
  // closes a different call: the query's tail is shown removed above that row and added below it,
  // with nothing pairing the two. It is a move, so the added copy does not read as new code.
  const diff = [
    "diff --git a/src/access.ts b/src/access.ts",
    "index 540d458..ac44a4b 100644",
    "--- a/src/access.ts",
    "+++ b/src/access.ts",
    "@@ -1,26 +1,32 @@",
    "-export async function loadAccess({ tenant, permission, includeRules }) {",
    "+export async function loadAccess({ tenant, permission, includeRules }, options = {}) {",
    "   const roles = await Role.find(scope(tenant)).lean().exec();",
    "   const roleIds = roles.filter((role) => role.permissions.includes(permission)).map((role) => role._id);",
    "-  const [grants, rules] = await Promise.all(",
    "-    [",
    "-      roleIds.length",
    "-        ? Grant.find({ ...scope(tenant), role: { $in: roleIds } })",
    "-            .select(grantFields)",
    "-            .lean<GrantRow[]>()",
    "-            .exec()",
    "-        : Promise.resolve<GrantRow[]>([]),",
    "-      includeRules",
    "-        ? Rule.find({ ...scope(tenant), deletedAt: null })",
    "-            .select(ruleFields)",
    "-            .lean<",
    "-              Pick<",
    "-                IRule,",
    "-                '_id' | (typeof ruleFields)[number]",
    "-              >[]",
    "-            >()",
    "-            .exec()",
    "-        : [],",
    "-    ]",
    "+  const grants = roleIds.length",
    "+    ? await Grant.find({ ...scope(tenant), role: { $in: roleIds } })",
    "+        .select(grantFields)",
    "+        .session(options.session ?? null)",
    "+        .lean<GrantRow[]>()",
    "+        .exec()",
    "+    : [];",
    "+  const everyoneHolds = grants.some(",
    "+    ({ subject }) => 'allUsers' in subject",
    "   );",
    "+  const rules =",
    "+    includeRules && roleIds.length",
    "+      ? await Rule.find({",
    "+          ...scope(tenant),",
    "+          deletedAt: null,",
    "+          ...(!everyoneHolds && { role: { $in: roleIds } }),",
    "+        })",
    "+          .select(ruleFields)",
    "+          .session(options.session ?? null)",
    "+          .lean<",
    "+            Pick<",
    "+              IRule,",
    "+              '_id' | (typeof ruleFields)[number]",
    "+            >[]",
    "+          >()",
    "+          .exec()",
    "+      : [];",
    "   return { roles, grants, rules };",
    " }",
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.kind,
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [["edited", 14, 21, 21, 29]],
  );
});

// One hunk of src/a.ts, as git shows it: `-`, `+` and ` ` rows.
function singleHunk(rows: string[]): string {
  const oldCount = rows.filter((r) => !r.startsWith("+")).length;
  const newCount = rows.filter((r) => !r.startsWith("-")).length;
  return [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    `@@ -1,${oldCount} +1,${newCount} @@`,
    ...rows,
    "",
  ].join("\n");
}

const placedMoves = (diff: string) =>
  detectMoves(parseDiff(diff), PHASE_B_OPTIONS).moves.map((m) => [
    m.kind,
    m.source.startLine,
    m.source.endLine,
    m.target.startLine,
    m.target.endLine,
  ]);

void test("detectMoves reports a lightly edited block shown on both sides of an unchanged row as moved", () => {
  // Only the middle line is identical; it seeds the match even though the hunk keeps the block
  // in place, since the unchanged `);` shows the two copies apart.
  const diff = singleHunk([
    "-  report(order, legacy);",
    "-  stableLine();",
    "-  finish(order, legacy);",
    " );",
    "+    report(order, modern);",
    "+    stableLine();",
    "+    finish(order, modern);",
  ]);

  assert.deepEqual(placedMoves(diff), [["edited", 1, 3, 2, 4]]);
});

void test("detectMoves prefers a verbatim copy across unchanged rows to a similar block in place", () => {
  // The hunk pairs the removed `order` calls with the `backup` calls beside them, but the block
  // shown below the anchors is the removed one, re-indented.
  const diff = singleHunk([
    "-  reserveSlot(order);",
    "-  recordAudit(order);",
    "-  publishEvent(order);",
    "+  reserveSlot(backup);",
    "+  recordAudit(backup);",
    "+  publishEvent(backup);",
    " firstAnchor();",
    " secondAnchor();",
    " thirdAnchor();",
    " fourthAnchor();",
    "+    reserveSlot(order);",
    "+    recordAudit(order);",
    "+    publishEvent(order);",
  ]);

  assert.deepEqual(placedMoves(diff), [["edited", 1, 3, 8, 10]]);
});

void test("detectMoves does not let lines scattered over other change blocks hide a copy", () => {
  // The removed block's own change block holds only its deletions. Its lines reappear split under
  // two comments, but only the intact copy below the anchors shows the block whole.
  const diff = singleHunk([
    "-  reserveSlot(order);",
    "-  recordAudit(order);",
    "-  publishEvent(order);",
    " // stage 0",
    "+    reserveSlot(order);",
    "+    recordAudit(order);",
    " // stage 2",
    "+    publishEvent(order);",
    " firstAnchor();",
    " secondAnchor();",
    " thirdAnchor();",
    " fourthAnchor();",
    "+    reserveSlot(order);",
    "+    recordAudit(order);",
    "+    publishEvent(order);",
  ]);

  assert.deepEqual(placedMoves(diff), [["edited", 1, 3, 10, 12]]);
});

void test("detectMoves moves a block whose copy in place keeps less of it than the one shown below", () => {
  // Only the block's first and last lines survive where it stood; all four reappear below the
  // anchors, so the middle calls are not new there.
  const diff = singleHunk([
    "-  beginBatch();",
    "-  debitAccount(order);",
    "-  shipOrder(order);",
    "-  endBatch();",
    "+    beginBatch();",
    "+    refreshCatalog();",
    "+    updateInventory();",
    "+    endBatch();",
    " firstAnchor();",
    " secondAnchor();",
    " thirdAnchor();",
    " fourthAnchor();",
    "+    beginBatch();",
    "+    debitAccount(order);",
    "+    shipOrder(order);",
    "+    endBatch();",
  ]);

  assert.deepEqual(placedMoves(diff), [["edited", 1, 4, 9, 12]]);
});

void test("detectMoves does not move a block re-indented in place to a copy across unchanged rows", () => {
  // The first block is only re-indented where it stands. Below the anchors, a similar `item`
  // block is replaced by a copy of it: that copy is an edit of the `item` block, and the first
  // block, kept verbatim in place, did not move there.
  const block = ["reserveSlot(order);", "recordAudit(order);", "publishEvent(order);"];
  const diff = singleHunk([
    ...block.map((l) => `-  ${l}`),
    ...block.map((l) => `+    ${l}`),
    " firstAnchor();",
    " secondAnchor();",
    " thirdAnchor();",
    " fourthAnchor();",
    ...block.map((l) => `-  ${l.replace("order", "item")}`),
    ...block.map((l) => `+    ${l}`),
  ]);

  assert.deepEqual(placedMoves(diff), []);
});

void test("detectMoves bridges a moved block whose edit reuses a line far away as one move", () => {
  // `crossAnchor();` replaces island 1's edit in a.ts and island 6's in b.ts. The bridge scores a
  // chain by its parts, so the far-apart pair of that one line does not misalign the block.
  const [source, target] = editedIslands(
    9,
    (i) => [0, 1, 2, 0, 1, 2].map((j) => `  step${i}_${j}(value);`),
    (i) => [
      [i === 1 ? "  crossAnchor();" : `  old${i}();`, `  oldTail${i}();`],
      [i === 6 ? "  crossAnchor();" : `  new${i}();`, `  newTail${i}();`],
    ],
  );
  const diff = [...deletedHunk("src/a.ts", 1, source), ...newFile("src/b.ts", target), ""].join(
    "\n",
  );

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.kind,
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [["edited", 1, 70, 1, 70]],
  );
});

void test("detectMoves bridges a moved block of repeated lines as one move", () => {
  // Every `step` line appears twice in its island, so no line of the block is unique in it.
  const [source, target] = editedIslands(
    12,
    (i) => [0, 1, 1, 0].map((j) => `  step${i}_${j}(value);`),
    (i) => [
      [`  report${i}(order, legacy);`, `  finish${i}(order, legacy);`],
      [`  report${i}(order, modern);`, `  finish${i}(order, modern);`],
    ],
  );
  const diff = [
    ...deletedHunk("src/a.ts", 1, source.slice(0, 70)),
    ...newFile("src/b.ts", target.slice(0, 70)),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.kind,
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [["edited", 1, 70, 1, 70]],
  );
});

void test("detectMoves does not bridge into a target block that repeats an earlier one", () => {
  // b.ts repeats `keep0`..`keep5` before the rest of the move, so a chain pairing a.ts 1-8 with
  // b.ts 6-12 competes with the match of a.ts 1-4 on b.ts 1-4: it stays two moves.
  const diff = [
    ...deletedHunk("src/a.ts", 1, [
      "  keep0(arg);",
      "  call2(item);",
      "  keep5(arg);",
      "  keep6(arg);",
      "  keep11(arg);",
      "  keep12(arg);",
      "  keep13(arg);",
      "  handle14(order, legacy);",
      "  keep6(arg);",
      "  keep11(arg);",
      "  keep12(arg);",
      "  handle15(order, legacy);",
    ]),
    ...newFile("src/b.ts", [
      "  keep0(arg);",
      "  call2(item);",
      "  keep5(arg);",
      "  keep6(arg);",
      "  } else {",
      "  keep0(arg);",
      "  call2(item);",
      "  keep5(arg);",
      "  keep11(arg);",
      "  keep12(arg);",
      "  keep13(arg);",
      "  handle14(order, modern);",
      "  handle15(order, modern);",
    ]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [
      [1, 4, 1, 4],
      [5, 8, 9, 12],
    ],
  );
});

void test("detectMoves does not bridge across a source block that repeats later", () => {
  // a.ts deletes `keep9`..`keep11` twice, and b.ts gains it twice. A chain over a.ts 1-9 ends in
  // the block's first copy, which also matches b.ts 12-14 from a.ts 11-13, so it is not taken
  // whole.
  const diff = [
    ...deletedHunk("src/a.ts", 1, [
      "  keep0(arg);",
      "  keep1(arg);",
      "  keep2(arg);",
      "  handle3(order, legacy);",
      "  keep4(arg);",
      "  return result;",
      "  keep9(arg);",
      "  keep10(arg);",
      "  keep11(arg);",
      "  return result;",
      "  keep9(arg);",
      "  keep10(arg);",
      "  keep11(arg);",
      '  log("x27");',
    ]),
    ...newFile("src/b.ts", [
      "  keep0(arg);",
      "  keep1(arg);",
      "  keep2(arg);",
      "  handle3(order, modern);",
      "  keep4(arg);",
      "  return result;",
      "  keep9(arg);",
      "  keep10(arg);",
      "  keep11(arg);",
      "  call17(item);",
      '  log("x23");',
      "  keep9(arg);",
      "  keep10(arg);",
      "  keep11(arg);",
      "  const v28 = step28(ctx);",
      "  } else {",
    ]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [
      [1, 4, 1, 4],
      [5, 9, 5, 9],
      [11, 13, 12, 14],
    ],
  );
});

void test("detectMoves finds an exact move whose block keywords stand alone on their lines", () => {
  // Braces on their own lines leave `try` and `catch` alone too. The run is identical, so it is
  // a move even though only one of its lines names anything.
  const block = ["try", "{", "    FlushPendingReceipts();", "}", "catch", "{", "}"];
  const diff = [...deletedHunk("src/A.cs", 10, block), ...newFile("src/B.cs", block), ""].join(
    "\n",
  );

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => ({ source: m.source, target: m.target })),
    [
      {
        source: { path: "src/A.cs", startLine: 10, endLine: 16 },
        target: { path: "src/B.cs", startLine: 1, endLine: 7 },
      },
    ],
  );
});

for (const seedLine of ["$try();", '"catch";', "dodo()", "trycatch()"]) {
  void test(`detectMoves seeds a lightly edited move from \`${seedLine}\`, which only contains a block keyword`, () => {
    // Both call lines change their argument, so the middle line is the move's only exact line.
    // It names something, so it may seed the move even though a block keyword appears in it.
    const diff = [
      ...deletedHunk("src/a.ts", 10, [
        "    sendReceipt(order, legacyClient);",
        `    ${seedLine}`,
        "    queueReceipt(order, legacyClient);",
      ]),
      ...newFile("src/b.ts", [
        "    sendReceipt(order, mailClient);",
        `    ${seedLine}`,
        "    queueReceipt(order, mailClient);",
      ]),
      "",
    ].join("\n");

    const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

    assert.deepEqual(
      result.moves.map((m) => ({ source: m.source, target: m.target })),
      [
        {
          source: { path: "src/a.ts", startLine: 10, endLine: 12 },
          target: { path: "src/b.ts", startLine: 1, endLine: 3 },
        },
      ],
    );
  });
}

void test("detectMoves keeps an edited 1 -> 1 move whole when a second file deleted only a fragment of it", () => {
  // a.ts's branch moves into a helper with `archived: true` → `archived` on two lines. c.ts
  // deletes a different branch that shares only its 4-line `} else {` middle with the helper.
  // That fragment alone looks like a consolidation (a.ts + c.ts → b.ts), but a.ts matches the
  // whole helper, so the move must not be split around the fragment.
  const diff = [
    ...deletedHunk("src/a.ts", 20, [
      "      if (useCompactLayout) {",
      '        router.openScreen("Shell", {',
      '          screen: "Orders",',
      "          params: { archived: true },",
      "        });",
      "      } else {",
      '        router.openScreen("Account", {',
      '          screen: "MyOrders",',
      "          params: { archived: true },",
      "        });",
      "      }",
    ]),
    ...deletedHunk("src/c.ts", 40, [
      "          if (compact) {",
      '            router.openScreen("Orders", {',
      '              archived: kind === "ARCHIVED",',
      "            });",
      "          } else {",
      '            router.openScreen("Account", {',
      '              screen: "MyOrders",',
      '              params: { archived: kind === "ARCHIVED" },',
      "            });",
      "          }",
    ]),
    ...newFile("src/b.ts", [
      "const openOrders = (archived: boolean) => {",
      "  if (useCompactLayout) {",
      '    router.openScreen("Shell", {',
      '      screen: "Orders",',
      "      params: { archived },",
      "    });",
      "  } else {",
      '    router.openScreen("Account", {',
      '      screen: "MyOrders",',
      "      params: { archived },",
      "    });",
      "  }",
      "};",
    ]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => ({
      source: m.source,
      target: m.target,
      groupId: m.groupId,
    })),
    [
      {
        // Both ranges end after `params: { archived`, where the two last lines differ
        source: { path: "src/a.ts", startLine: 20, endLine: 28, endColumn: 28 },
        target: { path: "src/b.ts", startLine: 2, endLine: 10, endColumn: 24 },
        groupId: undefined,
      },
    ],
  );
});

void test("detectMoves keeps an edited 1 -> 1 move whole when a second file gained only a fragment of it", () => {
  // The mirror of the fan-in case: c.ts gains a copy of the helper's 4-line `} else {` middle,
  // which on its own looks like one deleted block copied to b.ts and c.ts.
  const diff = [
    ...deletedHunk("src/a.ts", 20, [
      "      if (useCompactLayout) {",
      '        router.openScreen("Shell", {',
      '          screen: "Orders",',
      "          params: { archived: true },",
      "        });",
      "      } else {",
      '        router.openScreen("Account", {',
      '          screen: "MyOrders",',
      "          params: { archived: true },",
      "        });",
      "      }",
    ]),
    ...newFile("src/b.ts", [
      "const openOrders = (archived: boolean) => {",
      "  if (useCompactLayout) {",
      '    router.openScreen("Shell", {',
      '      screen: "Orders",',
      "      params: { archived },",
      "    });",
      "  } else {",
      '    router.openScreen("Account", {',
      '      screen: "MyOrders",',
      "      params: { archived },",
      "    });",
      "  }",
      "};",
    ]),
    ...newFile("src/c.ts", [
      "    closeDrawer();",
      "  });",
      "} else {",
      '  router.openScreen("Account", {',
      '    screen: "MyOrders",',
      '    params: { tab: "history" },',
      "  });",
      "}",
    ]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => ({ source: m.source, target: m.target, groupId: m.groupId })),
    [
      {
        source: { path: "src/a.ts", startLine: 20, endLine: 28, endColumn: 28 },
        target: { path: "src/b.ts", startLine: 2, endLine: 10, endColumn: 24 },
        groupId: undefined,
      },
    ],
  );
});

void test("detectMoves keeps a move whole when the fragment another file deleted is boilerplate too generic to group", () => {
  // The shared `} else { return { ok: false,` fragment fails the consolidation diversity check,
  // so no fan-in group forms; c.ts's match must still not split a.ts's move.
  const diff = [
    ...deletedHunk("src/a.ts", 30, [
      "      if (shouldRetry) {",
      "        scheduler.enqueue(task, {",
      '          priority: "low",',
      "          delayMs: backoff,",
      "        });",
      "      } else {",
      "        return {",
      "          ok: false,",
      '          reason: "exhausted",',
      "        };",
      "      }",
    ]),
    ...deletedHunk("src/c.ts", 50, [
      "            notifyAll(listeners, {",
      "              stale: true,",
      "            });",
      "          } else {",
      "            return {",
      "              ok: false,",
      "              value: cached,",
      "            };",
    ]),
    ...newFile("src/b.ts", [
      "function retryOrFail(task: Task, backoff: number, reason: string) {",
      "  if (shouldRetry) {",
      "    scheduler.enqueue(task, {",
      '      priority: "low",',
      "      delayMs: backoff * 2,",
      "    });",
      "  } else {",
      "    return {",
      "      ok: false,",
      "      reason,",
      "    };",
      "  }",
      "}",
    ]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => ({ source: m.source, target: m.target, groupId: m.groupId })),
    [
      {
        source: { path: "src/a.ts", startLine: 30, endLine: 38, endColumn: 16 },
        target: { path: "src/b.ts", startLine: 2, endLine: 10, endColumn: 12 },
        groupId: undefined,
      },
    ],
  );
});

void test("detectMoves keeps a consolidation whose shared block is most of a longer edited match", () => {
  // a.ts and c.ts both delete the 35 dispatch lines; b.ts gains them once, after a.ts's prepare
  // lines and an edited assignment. The shared block dominates a.ts's match, so it stays a
  // consolidation of both sources rather than one a.ts move that drops c.ts.
  const prepare = [1, 2, 3].map((n) => `  prepare${n}(item${n});`);
  const dispatch = Array.from({ length: 35 }, (_, i) => `  dispatch${i + 1}(item${i + 1});`);
  const diff = [
    ...deletedHunk("src/a.ts", 1, [...prepare, "  settings.mode = 'legacy';", ...dispatch]),
    ...deletedHunk("src/c.ts", 1, dispatch),
    ...newFile("src/b.ts", [...prepare, "  settings.mode = 'modern';", ...dispatch]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [m.source.path, m.source.startLine, m.source.endLine, m.groupRole]),
    [
      ["src/a.ts", 1, 4, undefined],
      ["src/a.ts", 5, 39, "target"],
      ["src/c.ts", 1, 35, "target"],
    ],
  );
});

void test("detectMoves keeps two consolidations whose shared blocks are together most of a longer match", () => {
  // c.ts shares a.ts's dispatch block and d.ts its audit block: each is under half of a.ts's
  // 25-line match, but together they are 20 of its 25 lines.
  const dispatch = Array.from({ length: 10 }, (_, i) => `  dispatch${i + 1}(item${i + 1});`);
  const audit = Array.from({ length: 10 }, (_, i) => `  audit${i + 1}(entry${i + 1});`);
  const prepare = [1, 2, 3].map((n) => `  prepare${n}(item${n});`);
  const diff = [
    ...deletedHunk("src/a.ts", 1, [
      ...dispatch,
      "  mode = 'old';",
      ...prepare,
      "  level = 1;",
      ...audit,
    ]),
    ...deletedHunk("src/c.ts", 1, dispatch),
    ...deletedHunk("src/d.ts", 1, audit),
    ...newFile("src/b.ts", [...dispatch, "  mode = 'new';", ...prepare, "  level = 2;", ...audit]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [m.source.path, m.source.startLine, m.source.endLine, m.groupRole]),
    [
      ["src/a.ts", 1, 10, "target"],
      ["src/a.ts", 12, 15, undefined],
      ["src/a.ts", 16, 25, "target"],
      ["src/c.ts", 1, 10, "target"],
      ["src/d.ts", 1, 10, "target"],
    ],
  );
});

void test("detectMoves keeps a consolidation and a copy whose shared blocks are together most of a longer match", () => {
  // c.ts also deleted a.ts's dispatch block, and d.ts also gained its audit block: each is
  // under half of a.ts's 25-line match on its side, but together they are 20 of its 25 lines.
  const dispatch = Array.from({ length: 10 }, (_, i) => `  dispatch${i + 1}(item${i + 1});`);
  const audit = Array.from({ length: 10 }, (_, i) => `  audit${i + 1}(entry${i + 1});`);
  const prepare = [1, 2, 3].map((n) => `  prepare${n}(item${n});`);
  const diff = [
    ...deletedHunk("src/a.ts", 1, [
      ...dispatch,
      "  mode = 'old';",
      ...prepare,
      "  level = 1;",
      ...audit,
    ]),
    ...deletedHunk("src/c.ts", 1, dispatch),
    ...newFile("src/d.ts", audit),
    ...newFile("src/b.ts", [...dispatch, "  mode = 'new';", ...prepare, "  level = 2;", ...audit]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.source.path,
      m.source.startLine,
      m.source.endLine,
      m.target.path,
      m.target.startLine,
      m.target.endLine,
    ]),
    [
      ["src/a.ts", 1, 10, "src/b.ts", 1, 10],
      ["src/a.ts", 12, 15, "src/b.ts", 12, 15],
      ["src/a.ts", 16, 25, "src/b.ts", 16, 25],
      ["src/a.ts", 16, 25, "src/d.ts", 1, 10],
      ["src/c.ts", 1, 10, "src/b.ts", 1, 10],
    ],
  );
});

const DISCARD_DRAFT_BEFORE = [
  "        void Overlay.dismissAll();",
  '        Dialog.confirm("Unsaved draft", "Discard your changes?", [',
  "          {",
  '            text: "Discard",',
  "            onPress: () => {",
  "              Storage.removeDraftAsync(",
  "                event.payload.request.draft?.id as string,",
  "              ).catch(reportFailure);",
  "            },",
  "          },",
  "          {",
  '            text: "Cancel",',
  '            style: "cancel",',
  "          },",
  "        ]);",
];

const DISCARD_DRAFT_AFTER = [
  "  void Overlay.dismissAll();",
  '  Dialog.confirm("Unsaved draft", "Discard your changes?", [',
  "    {",
  '      text: "Discard",',
  "      onPress: () => {",
  "        Storage.removeDraftAsync(id).catch(reportFailure);",
  "      },",
  "    },",
  "    {",
  '      text: "Cancel",',
  '      style: "cancel",',
  "    },",
  "  ]);",
];

void test("detectMoves joins a call joined from three lines onto one into a single move", () => {
  const diff = [
    ...deletedHunk("src/root.ts", 100, DISCARD_DRAFT_BEFORE),
    ...newFile("src/taps.ts", DISCARD_DRAFT_AFTER),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => ({ source: m.source, target: m.target, kind: m.kind })),
    [
      {
        source: { path: "src/root.ts", startLine: 100, endLine: 114 },
        target: { path: "src/taps.ts", startLine: 1, endLine: 13 },
        kind: "edited",
      },
    ],
  );
});

void test("detectMoves does not join across a multi-line gap whose two sides share no identifiers", () => {
  // Same shape as the reflowed call, but the three deleted lines and the one added line are
  // unrelated code: a gap that is not a reflow stays a break between two moves.
  const before = DISCARD_DRAFT_BEFORE.slice();
  before.splice(
    5,
    3,
    "              legacyMetrics.increment(",
    "                counterName,",
    "              ).finally(flushLegacyQueue);",
  );
  const after = DISCARD_DRAFT_AFTER.slice();
  after.splice(5, 1, "        telemetryClient.track(activationEvent).then(ignoreResult);");

  const diff = [
    ...deletedHunk("src/root.ts", 100, before),
    ...newFile("src/taps.ts", after),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.equal(result.moves.length, 2);
  assert.deepEqual(
    result.moves.map((m) => [m.source.startLine, m.target.startLine]),
    [
      [100, 1],
      [108, 7],
    ],
  );
});

void test("detectMoves extends a move across a reflowed call onto a short trailing island", () => {
  // The island after the reflow is two lines, below minLines, so it is not a move of its own:
  // only a join can reach it.
  const diff = [
    ...deletedHunk("src/old.ts", 10, [
      "    const resolved = resolveWorkspacePath(root, relative);",
      "    const stats = readFileStatistics(resolved);",
      "    const size = computeDiskUsage(stats, options);",
      "    const owner = lookupFileOwner(stats.uid);",
      "    const label = formatOwnerLabel(owner, size);",
      "    reportUsageSample(",
      "      label,",
      "    );",
      "    recordAuditTrail(resolved, owner);",
      "    return finalizeUsage(label, size);",
    ]),
    ...newFile("src/new.ts", [
      "  const resolved = resolveWorkspacePath(root, relative);",
      "  const stats = readFileStatistics(resolved);",
      "  const size = computeDiskUsage(stats, options);",
      "  const owner = lookupFileOwner(stats.uid);",
      "  const label = formatOwnerLabel(owner, size);",
      "  reportUsageSample(label);",
      "  recordAuditTrail(resolved, owner);",
      "  return finalizeUsage(label, size);",
    ]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => ({ source: m.source, target: m.target })),
    [
      {
        source: { path: "src/old.ts", startLine: 10, endLine: 19 },
        target: { path: "src/new.ts", startLine: 1, endLine: 8 },
      },
    ],
  );
});

void test("detectMoves does not join across reflows that would dilute a move", () => {
  // Past the replaced line, three 4-line calls each collapse onto one line. Joining across them
  // would leave the move below the similarity floor, so it stands as the passes found it.
  const calls = (n: number, from: number) =>
    Array.from({ length: n }, (_, i) => `  callStep${i + from}(state);`);
  const before = [...calls(5, 1), "  legacyWrite(root);", ...calls(2, 6)];
  const after = [...calls(5, 1), "  newCall(item);", ...calls(2, 6)];
  for (let r = 1; r <= 3; r++) {
    before.push(`  flush${r}(`, `    bufferA${r},`, `    bufferB${r},`, "  );", `  audit${r}();`);
    after.push(`  flush${r}(bufferA${r}, bufferB${r});`, `  audit${r}();`);
  }
  const diff = [...deletedHunk("src/old.ts", 1, before), ...newFile("src/new.ts", after), ""].join(
    "\n",
  );

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => ({ source: m.source, target: m.target })),
    [
      {
        // Through the unchanged calls, plus the `  flush1` both line 9s start with
        source: { path: "src/old.ts", startLine: 1, endLine: 9, endColumn: 8 },
        target: { path: "src/new.ts", startLine: 1, endLine: 9, endColumn: 8 },
      },
    ],
  );
});

void test("detectMoves does not take deleted statements for a reflow because of a comment's words", () => {
  // The added comment's words all appear in the deleted comment, but the deleted calls have no
  // counterpart: the gap is not a reflow, so the move ends before it.
  const setup = Array.from({ length: 9 }, (_, i) => `  setupStep${i + 1}(config);`);
  const diff = [
    ...deletedHunk("src/old.ts", 1, [
      ...setup,
      "  // remove legacy",
      "  purge(accounts);",
      "  expire(tokens);",
      "  return result;",
    ]),
    ...newFile("src/new.ts", [...setup, "  // legacy remove", "  return result;"]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [[1, 9, 1, 9]],
  );
});

void test("detectMoves does not take a gap for a reflow when only a comment supplies the shared identifiers", () => {
  // Two statements on each side, but the added ones share no identifiers with the deleted ones:
  // only the added comment names them, and comments do not count.
  const setup = Array.from({ length: 9 }, (_, i) => `  setupStep${i + 1}(config);`);
  const diff = [
    ...deletedHunk("src/old.ts", 1, [
      ...setup,
      "  purge(accounts);",
      "  expire(tokens);",
      "  return result;",
    ]),
    ...newFile("src/new.ts", [
      ...setup,
      "  // purge accounts and expire tokens elsewhere",
      "  audit(log);",
      "  flush(queue);",
      "  return result;",
    ]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [[1, 9, 1, 9]],
  );
});

void test("detectMoves does not take a reflowed call with a deleted statement beside it for a reflow", () => {
  // `cleanup(accounts)` was joined onto one line, but `purge(tokens)` was deleted outright:
  // the gap ends two statements on one side and one on the other, so the move ends before it.
  const setup = Array.from({ length: 9 }, (_, i) => `  setupStep${i + 1}(config);`);
  const diff = [
    ...deletedHunk("src/old.ts", 1, [
      ...setup,
      "  cleanup(",
      "    accounts,",
      "  );",
      "  purge(tokens);",
      "  return result;",
    ]),
    ...newFile("src/new.ts", [...setup, "  cleanup(accounts);", "  return result;"]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [[1, 10, 1, 10]], // through the `  cleanup` both line 10s start with
  );
});

void test("detectMoves keeps a reflowed move's passing part when later edits dilute the whole walk", () => {
  // After the reflowed `apply(item)`, six replaced lines each sit between unchanged audits: the
  // whole walk falls short, so the join takes the farthest extent that does not.
  const calls = (n: number, from: number) =>
    Array.from({ length: n }, (_, i) => `  callStep${i + from}(state);`);
  const before = [
    ...calls(6, 1),
    "  legacyWrite(root);",
    ...calls(2, 7),
    "  apply(",
    "    item,",
    "  );",
    "  finish();",
  ];
  const after = [
    ...calls(6, 1),
    "  newCall(item);",
    ...calls(2, 7),
    "  apply(item);",
    "  finish();",
  ];
  for (let r = 1; r <= 6; r++) {
    before.push(`  oldThing${r}(x);`, `  audit${r}();`);
    after.push(`  newThing${r}(y, z);`, `  audit${r}();`);
  }
  const diff = [...deletedHunk("src/old.ts", 1, before), ...newFile("src/new.ts", after), ""].join(
    "\n",
  );

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [[1, 13, 1, 11]],
  );
});

void test("detectMoves does not let a trailing comment hide a deleted statement from the reflow check", () => {
  const setup = Array.from({ length: 9 }, (_, i) => `  setupStep${i + 1}(config);`);
  // With and without whitespace before the comment, two block comments, and a `//` inside a
  // string or made by a regex's escaped slash, which are no comments
  for (const purge of [
    "  purge(tokens); // obsolete",
    "  purge(tokens);// obsolete",
    '  purge("tags,// active");',
    "  purge(/route\\//);",
    "  purge(tokens); /* old */ /* unused */",
  ]) {
    const diff = [
      ...deletedHunk("src/old.ts", 1, [
        ...setup,
        "  cleanup(",
        "    accounts,",
        "  );",
        purge,
        "  return result;",
      ]),
      ...newFile("src/new.ts", [...setup, "  cleanup(accounts);", "  return result;"]),
      "",
    ].join("\n");

    const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

    assert.deepEqual(
      result.moves.map((m) => [
        m.source.startLine,
        m.source.endLine,
        m.target.startLine,
        m.target.endLine,
      ]),
      [[1, 10, 1, 10]], // through the `  cleanup` both line 10s start with
      purge,
    );
  }
});

void test("detectMoves joins each pair of islands when a reflowed chain falls short as a whole", () => {
  // Islands of 3, 3, 4 and 4 lines with a call joined onto one line between each pair. The whole
  // chain falls short of the similarity floor, and the passing extents the islands' moves find
  // overlap; taking the one that starts last first joins the chain in two.
  const before: string[] = [];
  const after: string[] = [];
  [3, 3, 4, 4].forEach((size, i) => {
    for (let k = 0; k < size; k++) {
      const line = `  const r${i}_${k} = compute${i}_${k}(state);`;
      before.push(line);
      after.push(line);
    }
    if (i < 3) {
      before.push(`  apply${i}(`, `    item${i},`, "  );");
      after.push(`  apply${i}(item${i});`);
    }
  });
  const diff = [...deletedHunk("src/a.ts", 1, before), ...newFile("src/b.ts", after), ""].join(
    "\n",
  );

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [
      [1, 10, 1, 8],
      [13, 23, 9, 17],
    ],
  );
});

void test("detectMoves does not join a consolidation into a move across a reflowed call", () => {
  // c.ts also deleted the 30 finish calls, so they are a consolidation of a.ts's and c.ts's.
  // Across the reflowed `apply` call they meet a.ts's move through both audit calls, but a join
  // takes only plain 1 -> 1 moves: the consolidation stays whole.
  const prepare = Array.from({ length: 5 }, (_, i) => `  prepare${i}();`);
  const audit = Array.from({ length: 2 }, (_, i) => `  audit${i}();`);
  const finish = Array.from({ length: 30 }, (_, i) => `  finish${i}();`);
  const diff = [
    ...deletedHunk("src/a.ts", 1, [
      ...prepare,
      "  purge(old);",
      ...audit,
      "  apply(",
      "    item,",
      "  );",
      ...finish,
    ]),
    ...newFile("src/b.ts", [...prepare, "  renew(fresh);", ...audit, "  apply(item);", ...finish]),
    ...deletedHunk("src/c.ts", 1, finish),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.source.path,
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [
      ["src/a.ts", 1, 9, 1, 9],
      ["src/a.ts", 12, 41, 10, 39],
      ["src/c.ts", 1, 30, 10, 39],
    ],
  );
});

void test("detectMoves extends an edited move across a reflowed call", () => {
  // The passes find head-through-tail as one edited move, its middle calls renamed and
  // reordered. Across the reflowed `report` call, it extends onto `audit`.
  const head = Array.from({ length: 8 }, (_, i) => `  const h${i} = head${i}(ctx);`);
  const tail = Array.from({ length: 5 }, (_, i) => `  const t${i} = tail${i}(ctx);`);
  const source = ["delta", "delta", "charlie", "delta", "bravo"].map((n) => `  ${n}();`);
  const target = ["alpha", "delta", "alpha", "delta", "charlie"].map((n) => `  ${n}();`);
  const diff = [
    ...deletedHunk("src/a.ts", 1, [
      ...head,
      ...source,
      ...tail,
      "  report(",
      "    value,",
      "  );",
      "  audit();",
    ]),
    ...newFile("src/b.ts", [...head, ...target, ...tail, "  report(value);", "  audit();"]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [[1, 22, 1, 20]],
  );
});

void test("detectMoves does not join code that stayed in its file onto a move across a reflowed call", () => {
  // The audit calls after the reflowed `apply` call stayed in a.ts, re-indented; b.ts gained a
  // copy of them. They match within a.ts too, so a join from the init move does not take them.
  const seq = (name: string, n: number, indent = "") =>
    Array.from({ length: n }, (_, i) => `${indent}${name}${i}(item${i});`);
  const oldA = [...seq("init", 8), "apply(", "item,", ");", ...seq("audit", 5)];
  const newA = seq("audit", 5, "  ");
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    `@@ -1,${oldA.length} +1,${newA.length} @@`,
    ...oldA.map((l) => `-${l}`),
    ...newA.map((l) => `+${l}`),
    ...newFile("src/b.ts", [...seq("init", 8), "apply(item);", ...seq("audit", 5)]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [m.source, m.target]),
    [
      [
        { path: "src/a.ts", startLine: 1, endLine: 9, endColumn: 5 },
        { path: "src/b.ts", startLine: 1, endLine: 9, endColumn: 5 },
      ],
    ],
  );
});

void test("detectMoves does not join code that stayed in its file in a run too short to be a move", () => {
  // As above, but only two audit calls stayed in a.ts: a run below minLines still counts as a
  // place they match.
  const init = Array.from({ length: 8 }, (_, i) => `init${i}(item${i});`);
  const audit = ["audit0(item0);", "audit1(item1);"];
  const oldA = [...init, "apply(", "item,", ");", ...audit];
  const newA = audit.map((l) => `  ${l}`);
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    `@@ -1,${oldA.length} +1,${newA.length} @@`,
    ...oldA.map((l) => `-${l}`),
    ...newA.map((l) => `+${l}`),
    ...newFile("src/b.ts", [...init, "apply(item);", ...audit]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [m.source, m.target]),
    [
      [
        { path: "src/a.ts", startLine: 1, endLine: 9, endColumn: 5 },
        { path: "src/b.ts", startLine: 1, endLine: 9, endColumn: 5 },
      ],
    ],
  );
});

void test("detectMoves does not take a line that matches elsewhere into a reflowed gap", () => {
  // `auditState()` stayed in a.ts, so it cannot be an island; nor can a wider gap through it,
  // the reflowed `apply` call plus `auditState()` on both sides, reach `finalizeExtract()`.
  const init = Array.from({ length: 8 }, (_, i) => `init${i}(item${i});`);
  const oldA = [...init, "apply(", "item,", ");", "auditState();", "finalizeExtract();"];
  const newA = ["openFile();", "  auditState();", "closeFile();"];
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    `@@ -1,${oldA.length} +1,${newA.length} @@`,
    ...oldA.map((l) => `-${l}`),
    ...newA.map((l) => `+${l}`),
    ...newFile("src/b.ts", [...init, "apply(item);", "auditState();", "finalizeExtract();"]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [m.source, m.target]),
    [
      [
        { path: "src/a.ts", startLine: 1, endLine: 9, endColumn: 5 },
        { path: "src/b.ts", startLine: 1, endLine: 9, endColumn: 5 },
      ],
    ],
  );
});

void test("detectMoves does not take a line that stayed in its file as a replaced line in a join", () => {
  // Past the reflowed `apply` call and `afterApply()`, `auditState()` is replaced by
  // `emitTelemetry()`; but `auditState()` stayed in a.ts, so the join stops before it.
  const init = Array.from({ length: 8 }, (_, i) => `init${i}(item${i});`);
  const oldA = [
    ...init,
    "apply(",
    "item,",
    ");",
    "afterApply();",
    "auditState();",
    "finalizeExtract();",
  ];
  const newA = ["  auditState();"];
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    `@@ -1,${oldA.length} +1,${newA.length} @@`,
    ...oldA.map((l) => `-${l}`),
    ...newA.map((l) => `+${l}`),
    ...newFile("src/b.ts", [
      ...init,
      "apply(item);",
      "afterApply();",
      "emitTelemetry();",
      "finalizeExtract();",
    ]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [m.source, m.target]),
    [
      [
        { path: "src/a.ts", startLine: 1, endLine: 12 },
        { path: "src/b.ts", startLine: 1, endLine: 10 },
      ],
    ],
  );
});

void test("detectMoves does not absorb a boundary line that stayed in its file into a join", () => {
  // The join reaches `afterApply()`. The next lines share an `auditState();` prefix, but
  // `auditState()` stayed in a.ts, so the join does not absorb it.
  const init = Array.from({ length: 8 }, (_, i) => `init${i}(item${i});`);
  const oldA = [...init, "apply(", "item,", ");", "afterApply();", "auditState();"];
  const newA = ["  auditState();"];
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    `@@ -1,${oldA.length} +1,${newA.length} @@`,
    ...oldA.map((l) => `-${l}`),
    ...newA.map((l) => `+${l}`),
    ...newFile("src/b.ts", [...init, "apply(item);", "afterApply();", "auditState(); notify();"]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [m.source, m.target]),
    [
      [
        { path: "src/a.ts", startLine: 1, endLine: 12 },
        { path: "src/b.ts", startLine: 1, endLine: 10 },
      ],
    ],
  );
});

void test("detectMoves keeps a boundary line the joined moves already held", () => {
  // The passes' move already takes `auditState();` onto the end of `if (ready) auditState();`,
  // though `auditState()` also stayed in a.ts. Joining across the reflowed `apply` call keeps
  // that boundary as it was found rather than dropping the join.
  const init = Array.from({ length: 8 }, (_, i) => `init${i}(item${i});`);
  const oldA = ["auditState();", ...init, "apply(", "item,", ");", "afterApply();"];
  const newA = ["  auditState();"];
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    `@@ -1,${oldA.length} +1,${newA.length} @@`,
    ...oldA.map((l) => `-${l}`),
    ...newA.map((l) => `+${l}`),
    ...newFile("src/b.ts", ["if (ready) auditState();", ...init, "apply(item);", "afterApply();"]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [m.source, m.target]),
    [
      [
        { path: "src/a.ts", startLine: 1, endLine: 13 },
        { path: "src/b.ts", startLine: 1, endLine: 11, startColumn: 12 },
      ],
    ],
  );
});

void test("detectMoves joins across a reflow whose first line matches on both sides", () => {
  // `wrap(` opens the call on both sides; only its arguments were re-wrapped. Nothing else
  // matches it, so the join takes the whole call and `notify()`.
  const init = Array.from({ length: 8 }, (_, i) => `init${i}(item${i});`);
  const diff = [
    ...deletedHunk("src/a.ts", 1, [...init, "  wrap(", "    alpha,", "    beta);", "notify();"]),
    ...newFile("src/b.ts", [...init, "wrap(", "  alpha, beta);", "notify();"]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [m.source, m.target]),
    [
      [
        { path: "src/a.ts", startLine: 1, endLine: 12 },
        { path: "src/b.ts", startLine: 1, endLine: 11 },
      ],
    ],
  );
});

void test("detectMoves does not join a block two files deleted onto either, whatever the file order", () => {
  // a.ts and b.ts both deleted the dispatch calls, and c.ts gained them between a.ts's init calls
  // and b.ts's finish calls, each across a reflowed call. Which file they came from is ambiguous,
  // so neither join takes them, in either file order.
  const seq = (name: string, n: number) =>
    Array.from({ length: n }, (_, i) => `${name}${i}(item${i});`);
  const a = deletedHunk("src/a.ts", 1, [
    ...seq("init", 8),
    "apply(",
    "item,",
    ");",
    ...seq("dispatch", 4),
  ]);
  const b = deletedHunk("src/b.ts", 1, [
    ...seq("dispatch", 4),
    "flush(",
    "queue,",
    ");",
    ...seq("finish", 8),
  ]);
  const c = newFile("src/c.ts", [
    ...seq("init", 8),
    "apply(item);",
    ...seq("dispatch", 4),
    "flush(queue);",
    ...seq("finish", 8),
  ]);
  const d = newFile("src/d.ts", seq("dispatch", 4));
  const expected = [
    [
      { path: "src/a.ts", startLine: 1, endLine: 9, endColumn: 5 },
      { path: "src/c.ts", startLine: 1, endLine: 9, endColumn: 5 },
    ],
    [
      { path: "src/b.ts", startLine: 8, endLine: 15 },
      { path: "src/c.ts", startLine: 15, endLine: 22 },
    ],
  ];

  for (const files of [
    [a, b, c, d],
    [b, a, c, d],
  ]) {
    const result = detectMoves(parseDiff([...files.flat(), ""].join("\n")), PHASE_B_OPTIONS);
    assert.deepEqual(
      result.moves.map((m) => [m.source, m.target]),
      expected,
    );
  }
});

void test("detectMoves joins across a reflowed call after a move whose first line is partial on one side", () => {
  // The move takes all of `setup(ctx);` but only the end of `if (enabled) setup(ctx);`. Its
  // boundary line counts as partial on both sides, so the join through `audit` keeps the target's
  // column.
  const init = Array.from({ length: 7 }, (_, i) => `init${i}(item${i});`);
  const diff = [
    ...deletedHunk("src/a.ts", 1, ["setup(ctx);", ...init, "apply(", "item,", ");", "audit(ctx);"]),
    ...newFile("src/b.ts", ["if (enabled) setup(ctx);", ...init, "apply(item);", "audit(ctx);"]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [m.source, m.target]),
    [
      [
        { path: "src/a.ts", startLine: 1, endLine: 12 },
        { path: "src/b.ts", startLine: 1, endLine: 10, startColumn: 14 },
      ],
    ],
  );
});

void test("detectMoves does not join a copy into a move across a reflowed call", () => {
  // The audit calls were copied to b.ts and c.ts, a group of two. Across the reflowed `report`
  // call they meet the prepare move, but a join takes only plain 1 -> 1 moves: the group stays
  // whole, the copy in c.ts included.
  const calls = (tag: string, n: number) =>
    Array.from({ length: n }, (_, i) => `  ${tag}${i}(ctx);`);
  const diff = [
    ...deletedHunk("src/a.ts", 1, [
      ...calls("prepare", 6),
      "  report(",
      "    value,",
      "  );",
      ...calls("audit", 5),
    ]),
    ...newFile("src/b.ts", [...calls("prepare", 6), "  report(value);", ...calls("audit", 5)]),
    ...newFile("src/c.ts", calls("audit", 5)),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [m.source, m.target, m.groupId !== undefined]),
    [
      [
        { path: "src/a.ts", startLine: 1, endLine: 7, endColumn: 8 },
        { path: "src/b.ts", startLine: 1, endLine: 7, endColumn: 8 },
        false,
      ],
      [
        { path: "src/a.ts", startLine: 10, endLine: 14 },
        { path: "src/b.ts", startLine: 8, endLine: 12 },
        true,
      ],
      [
        { path: "src/a.ts", startLine: 10, endLine: 14 },
        { path: "src/c.ts", startLine: 1, endLine: 5 },
        true,
      ],
    ],
  );
});

void test("detectMoves joins whole moves across a reflowed call, edits inside them included", () => {
  // The passes find prepare-through-dispatch (bridged across two replaced lines) and the finish
  // calls, split by the reflowed `apply` call. The join takes both moves whole, replaced lines
  // and all.
  const calls = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `  ${tag}${i}();`);
  const diff = [
    ...deletedHunk("src/a.ts", 1, [
      ...calls("prepare", 4),
      "  legacyOne(old);",
      "  legacyTwo(old);",
      ...calls("dispatch", 4),
      "  apply(",
      "    item,",
      "  );",
      ...calls("finish", 10),
    ]),
    ...newFile("src/b.ts", [
      ...calls("prepare", 4),
      "  modernOne.run(fresh);",
      "  modernTwo.run(fresh);",
      ...calls("dispatch", 4),
      "  apply(item);",
      ...calls("finish", 10),
    ]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [[1, 23, 1, 21]],
  );
});

void test("detectMoves extends a move across a reflowed call and leaves the next move as found", () => {
  // Across the reflowed `apply` call, the first move extends onto `work` and `read(beta)`, too
  // short to be a move of their own. The two lines added before the second move (`step` and a
  // `read`) are not a reflow, so the second move, which ends in the `read` of the last target
  // line, stands as found.
  const prefix = Array.from({ length: 6 }, (_, i) => `init${i}(item${i});`);
  const diff = [
    ...deletedHunk("src/a.ts", 1, [
      ...prefix,
      "apply(",
      "item,",
      ");",
      "work(log);",
      "read(beta);",
      "flush(log);",
      "read(alpha);",
      "read(alpha);",
      "read(alpha);",
    ]),
    ...newFile("src/b.ts", [
      ...prefix,
      "apply(item);",
      "work(log);",
      "read(beta);",
      "step(state);",
      "read(alpha);",
      "flush(log);",
      "read(alpha);",
      "read(alpha);",
      "read(beta);",
    ]),
    "",
  ].join("\n");

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [m.source, m.target]),
    [
      [
        { path: "src/a.ts", startLine: 1, endLine: 11 },
        { path: "src/b.ts", startLine: 1, endLine: 9 },
      ],
      [
        { path: "src/a.ts", startLine: 12, endLine: 15, endColumn: 4 },
        { path: "src/b.ts", startLine: 12, endLine: 15, endColumn: 4 },
      ],
    ],
  );
});

void test("detectMoves applies the overlapping join that starts last first", () => {
  // Islands of 3, 5, 2, 5 and 5 lines with a call joined onto one line between each pair. The
  // passing extents overlap; the one starting last is applied first and leaves the earlier
  // islands their own join.
  const before: string[] = [];
  const after: string[] = [];
  [3, 5, 2, 5, 5].forEach((size, i) => {
    for (let k = 0; k < size; k++) {
      const line = `  const r${i}_${k} = compute${i}_${k}(state);`;
      before.push(line);
      after.push(line);
    }
    if (i < 4) {
      before.push(`  apply${i}(`, `    item${i},`, "  );");
      after.push(`  apply${i}(item${i});`);
    }
  });
  const diff = [...deletedHunk("src/a.ts", 1, before), ...newFile("src/b.ts", after), ""].join(
    "\n",
  );

  const result = detectMoves(parseDiff(diff), PHASE_B_OPTIONS);

  assert.deepEqual(
    result.moves.map((m) => [
      m.source.startLine,
      m.source.endLine,
      m.target.startLine,
      m.target.endLine,
    ]),
    [
      [1, 12, 1, 10],
      [15, 32, 11, 24],
    ],
  );
});

/* ------------------------------------------------- hidden-mode collection */

/** Every row with both numbers and its marker, and each hunk's starts and counts. */
const hunkRows = (hunk: DiffHunk) => ({
  header: hunk.header,
  oldStart: hunk.oldStart,
  newStart: hunk.newStart,
  rows: hunk.lines.map((l) => [l.type, l.oldNumber, l.newNumber, l.text]),
});
const fileRows = (files: readonly DiffFile[]) =>
  files.map((f) => ({
    path: f.path,
    oldPath: f.oldPath,
    additions: f.additions,
    deletions: f.deletions,
    hunks: f.hunks.map(hunkRows),
  }));

const reindentFixture = (t: TestContext) => {
  const block = Array.from({ length: 6 }, (_, i) => `const v${i} = compute(${i});`);
  const filler = Array.from({ length: 8 }, (_, i) => `// filler ${i}`);
  return scenario(t, [
    {
      "moved.ts": [...filler, ...block, "", ...filler].join("\n") + "\n",
      "reindent.ts": "function f() {\nif (x) {\nrun();\n}\nreturn 1;\n}\n",
      "a.py": "def f():\n    if x:\n        y()\n    z()\n",
      "eof.ts": "one\ntwo",
    },
    {
      "moved.ts":
        [
          "export const init = () => {",
          ...block.map((l) => `  ${l}`),
          "};",
          ...filler,
          "",
          ...filler,
        ].join("\n") + "\n",
      "reindent.ts": "function f() {\n  if (x) {\n    run();\n  }\n  return 2;\n}\n",
      "a.py": "def f():\n    if x:\n    y()\n    z()   \n",
      "eof.ts": "one\ntwo\nthree\n",
    },
  ]);
};

void test("the move worker's hidden-mode files are the hidden pane's at context 3", async (t) => {
  const s = await reindentFixture(t);
  const session = sessionFor(s.root, s.oids, { collapsed: [], notes: [], marks: [], acks: [] });
  const scope = await resolvedScope(session, "head");
  const pane = await diffFor(session, { scope, context: 3, ignoreWhitespace: true });
  const worker = await collectDiffFiles(
    {
      id: 1,
      type: "detect",
      repoDir: s.root,
      baseRev: scope.left,
      headRev: scope.right,
      whitespaceMode: "hidden",
    },
    15_000,
  );
  assert.deepEqual(fileRows(worker), fileRows(pane.files));
  assert.deepEqual(
    pane.files.map((f) => f.path),
    ["a.py", "eof.ts", "moved.ts", "reindent.ts"],
  );
});
