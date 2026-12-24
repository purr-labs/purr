import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DETECTOR_VERSION, DETECTOR_SOURCE_HASH, detectMoves } from "../src/movedCode.ts";
import { parseDiff, rawDiffArgs } from "../src/git.ts";
import { MoveCache, defaultMoveCacheDeps } from "../src/moveCache.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** The shown diff's repair and the hidden view derived from it: detection's input. */
const DERIVATION_FILES = [
  "src/diffHunks.ts",
  "src/blockPairs.ts",
  "src/hideWhitespace.ts",
  "src/whitespace.ts",
  "src/shownDiff.ts",
  "src/realign.ts",
  "packages/diff/src/match.ts",
] as const;

/**
 * Computes the canonical SHA-256 hash of the detector source files.
 * Normalizes CRLF to LF and strips the self-referential `DETECTOR_SOURCE_HASH` line.
 */
export function computeCurrentDetectorSourceHash(root = process.cwd()): string {
  const movedCodePath = join(root, "src", "movedCode.ts");
  const moveWorkerPath = join(root, "src", "moveWorker.ts");
  const symbolMovesPath = join(root, "src", "symbolMoves.ts");
  const outlinesForMovesPath = join(root, "src", "outlinesForMoves.ts");
  const gitPinsPath = join(root, "src", "gitPins.ts");

  const movedCodeRaw = readFileSync(movedCodePath, "utf8").replace(/\r\n/g, "\n");
  const moveWorkerRaw = readFileSync(moveWorkerPath, "utf8").replace(/\r\n/g, "\n");
  const symbolMovesRaw = readFileSync(symbolMovesPath, "utf8").replace(/\r\n/g, "\n");
  const outlinesForMovesRaw = readFileSync(outlinesForMovesPath, "utf8").replace(/\r\n/g, "\n");
  const gitPinsRaw = readFileSync(gitPinsPath, "utf8").replace(/\r\n/g, "\n");

  const normalizedMovedCode = movedCodeRaw.replace(
    /export const DETECTOR_SOURCE_HASH\s*=\s*(?:\r?\n\s*)?"[^"]*";\r?\n?/,
    "",
  );

  const hasher = createHash("sha256");
  hasher.update("src/movedCode.ts:\n");
  hasher.update(normalizedMovedCode);
  hasher.update("\nsrc/moveWorker.ts:\n");
  hasher.update(moveWorkerRaw);
  hasher.update("\nsrc/symbolMoves.ts:\n");
  hasher.update(symbolMovesRaw);
  hasher.update("\nsrc/outlinesForMoves.ts:\n");
  hasher.update(outlinesForMovesRaw);
  // The git configuration the worker's diffs run under decides its input.
  hasher.update("\nsrc/gitPins.ts:\n");
  hasher.update(gitPinsRaw);
  // So do its arguments, which the pane's diff shares.
  hasher.update(`\ngit ${rawDiffArgs({ base: "base", head: "head" }).args.join(" ")}\n`);
  // Detection reads the files these derive (design 2026-12-09 §4.3).
  for (const derivation of DERIVATION_FILES) {
    hasher.update(`\n${derivation}:\n`);
    hasher.update(readFileSync(join(root, derivation), "utf8").replace(/\r\n/g, "\n"));
  }
  return hasher.digest("hex");
}

void test("detector source hash matches DETECTOR_SOURCE_HASH (version bump guard)", () => {
  const actualHash = computeCurrentDetectorSourceHash();

  if (actualHash !== DETECTOR_SOURCE_HASH) {
    const message = `
======================================================================
DETECTOR SOURCE CODE HAS CHANGED WITHOUT UPDATING VERSION / HASH
======================================================================
The cryptographic hash of src/movedCode.ts, src/moveWorker.ts,
src/symbolMoves.ts, src/outlinesForMoves.ts, src/gitPins.ts,
${DERIVATION_FILES.join(", ")}
and/or the arguments of git diff (rawDiffArgs)
does not match DETECTOR_SOURCE_HASH in src/movedCode.ts.

Expected: "${DETECTOR_SOURCE_HASH}"
Actual:   "${actualHash}"

This guard ensures that any change that could alter moved code detection
forces an explicit decision to bump DETECTOR_VERSION, retiring stale
on-disk cache entries (<base>-<head>-<detectorVersion>.json).

DECISION REQUIRED:
Could your change alter detection output for identical input?
  - Matching algorithm changes (token snapping, affixes, similarity)
  - Ceilings / caps / budgets (maxMoves, maxCandidates, maxFiles)
  - Copy group detection (1 -> N fan-out) or claiming rules
  - Move ID or copy group ID computation

ACTION TO FIX:
1. If detection output CAN change:
   - In src/movedCode.ts, bump DETECTOR_VERSION (e.g. from "${DETECTOR_VERSION}" to "v${Number.parseInt(DETECTOR_VERSION.replace(/^v/, ""), 10) + 1 || 4}")
   - In src/movedCode.ts, update:
     export const DETECTOR_SOURCE_HASH = "${actualHash}";

2. If your change is purely cosmetic (comments, internal non-behavioral refactoring):
   - Keep DETECTOR_VERSION = "${DETECTOR_VERSION}";
   - In src/movedCode.ts, update:
     export const DETECTOR_SOURCE_HASH = "${actualHash}";
======================================================================
`;
    assert.fail(message);
  }

  assert.equal(actualHash, DETECTOR_SOURCE_HASH);
});

void test("a version change retires cache entries written under the old one", () => {
  const base = "1111111111111111111111111111111111111111";
  const head = "2222222222222222222222222222222222222222";

  // The property that matters is that the version participates in the key at all, so
  // changing it cannot reuse an older entry. Comparing against a hardcoded literal
  // would silently become vacuous the moment the constant equals that literal — which
  // is exactly what happened when the version was pinned back to "v1".
  const pathFor = (version: string): string => `moves/octo/repo/${base}-${head}-${version}.json`;
  const memoryKeyFor = (version: string): string => `dir::${base}::${head}::${version}::options`;

  assert.notEqual(pathFor(DETECTOR_VERSION), pathFor(`${DETECTOR_VERSION}-next`));
  assert.notEqual(memoryKeyFor(DETECTOR_VERSION), memoryKeyFor(`${DETECTOR_VERSION}-next`));
  assert.ok(
    pathFor(DETECTOR_VERSION).includes(DETECTOR_VERSION),
    "the version must appear in the on-disk key, or stale entries are served as current",
  );
});

/**
 * Versions whose cached moves the current detector may not produce (design
 * 2026-12-09 §4.2–4.3): v19 and v20 read git output under the user's own
 * configuration; v21 and v22 detected hidden-mode moves on `git diff -w`, not
 * on the view derived from the shown diff; v25 read git's own alignment of
 * re-indented code.
 */
const RETIRED_VERSIONS = ["v19", "v20", "v21", "v22", "v25"];

void test("entries cached by a retired detector version are not served", (t) => {
  const dir = tmpDir(t, "purr-move-cache-");
  const cache = new MoveCache({
    deps: { ...defaultMoveCacheDeps, cacheDir: () => dir },
    skipStartupSweep: true,
  });
  const base = "1".repeat(40);
  const head = "2".repeat(40);
  for (const version of RETIRED_VERSIONS) {
    cache.write("octo/repo", base, head, version, {
      base,
      head,
      moves: [],
      limited: false,
      complete: true,
      skippedFiles: 0,
      skippedPaths: [],
    });
    assert.notEqual(cache.read("octo/repo", base, head, version), null, "the seed is readable");
  }
  assert.equal(cache.read("octo/repo", base, head), null);
});

void test("DETECTOR_VERSION is a well-formed constant", () => {
  // The value itself is not pinned here. The guard that matters is the source hash
  // above: it fails when the detector changes, forcing an explicit decision about
  // whether output changed. Asserting an exact version here would just be a second
  // place to update and a first place to forget.
  assert.equal(typeof DETECTOR_VERSION, "string");
  assert.match(DETECTOR_VERSION, /^v\d+$/);
});

void test("canonical fixture behavioural fingerprint verifies output stability", () => {
  const fixtureDiff = `diff --git a/source.ts b/source.ts
--- a/source.ts
+++ b/source.ts
@@ -10,6 +10,1 @@
-function calculateTax(subtotal: number, rate: number): number {
-  const taxAmount = subtotal * rate;
-  trackTaxCalculation(taxAmount);
-  return taxAmount;
-}
context
diff --git a/dest1.ts b/dest1.ts
--- /dev/null
+++ b/dest1.ts
@@ -0,0 +1,5 @@
+function calculateTax(subtotal: number, rate: number): number {
+  const taxAmount = subtotal * rate;
+  trackTaxCalculation(taxAmount);
+  return taxAmount;
+}
diff --git a/dest2.ts b/dest2.ts
--- /dev/null
+++ b/dest2.ts
@@ -0,0 +1,5 @@
+function calculateTax(subtotal: number, rate: number): number {
+  const taxAmount = subtotal * rate;
+  trackTaxCalculation(taxAmount);
+  return taxAmount;
+}
+`;
  const files = parseDiff(fixtureDiff);
  const result = detectMoves(files);

  // Verifies that 1 -> 2 copy group is detected and emits groupId + groupSize
  assert.equal(result.moves.length, 2);
  assert.equal(result.moves[0]!.groupSize, 2);
  assert.equal(result.moves[1]!.groupSize, 2);
  assert.equal(result.moves[0]!.groupId, result.moves[1]!.groupId);
  assert.ok(typeof result.moves[0]!.groupId === "string");
});
