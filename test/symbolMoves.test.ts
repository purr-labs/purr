import { test } from "node:test";
import { githubChangeRef, type ChangeRef } from "../src/providers/dispatch.ts";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseDiff } from "../src/git.ts";
import { DETECTOR_VERSION, PHASE_B_OPTIONS, detectMoves } from "../src/movedCode.ts";
import {
  SYMBOL_MOVE_CANDIDATE_KINDS,
  SYMBOL_MOVE_MIN_LINES,
  SYMBOL_MOVE_MIN_TOKENS,
  computeTokenSimilarity,
  formatQualifiedSymbolName,
  isEligibleSymbolMoveCandidate,
  lexSymbolTokens,
  type FileOutlinePair,
} from "../src/symbolMoves.ts";
import { createDisposerScope } from "../src/cache.ts";
import { MoveService } from "../src/moveService.ts";
import { MoveCache, defaultMoveCacheDeps, getMoveCacheFilePath } from "../src/moveCache.ts";
import { loadCandidateBlobLines, parseCatFileBatchOutput } from "../src/moveWorker.ts";
import { createOutlinesForMoves, MOVE_CANDIDATE_GRAMMARS } from "../src/outlinesForMoves.ts";
import { OutlineUnavailableError } from "../src/highlightService.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";
import { blobAt, initRepo, sessionFor } from "./helpers/prServer.ts";
import { createEngine } from "../src/highlight/engine.ts";
import { movedSinceReview } from "../src/movedSinceReview.ts";
import type {
  OutlineModifierRange,
  ServerBlobOutline,
  ServerOutlineSymbol,
} from "../src/symbols/extract.ts";
import type { DiffFile, MovesResponse } from "@purr/api-types";
import { changeDisplay, type ChangeEventBody, type PurrEventPayloadMap } from "../src/events.ts";

/** A move-index event as the service publishes it (the PR's ref; the broker adds the locator). */
type MoveIndexUpdatedEvent = PurrEventPayloadMap["move-index-updated"];

/** A published move-index body with its change's owner, repo and number beside it. */
const withDisplay = (
  body: ChangeEventBody<"move-index-updated">,
  change: ChangeRef,
): MoveIndexUpdatedEvent => ({ ...body, ...changeDisplay(change) });

/** Phase B starts synchronously inside getMoves; wait (bounded) until it has finished. */
const waitForPhaseBIdle = async (service: MoveService, timeoutMs = 10_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (service.hasActivePhaseB) {
    if (Date.now() > deadline) throw new Error("Phase B did not finish in time");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

const makeSym = (
  name: string,
  startLine: number,
  endLine: number,
  kind: ServerOutlineSymbol["kind"] = "function",
  children: ServerOutlineSymbol[] = [],
  headerEndLine = startLine,
  modifiers?: OutlineModifierRange[],
): ServerOutlineSymbol => ({
  id: `${startLine}:${kind}:${name}`,
  kind,
  name,
  startLine,
  endLine,
  headerEndLine,
  ...(modifiers ? { modifiers } : {}),
  children,
});

const makeOutline = (symbols: ServerOutlineSymbol[], blob = "blob"): ServerBlobOutline => ({
  blob,
  language: "typescript",
  symbols,
});

const makeClassOutline = (blob: string): ServerBlobOutline => ({
  blob,
  language: "typescript",
  symbols: [
    {
      id: "1:class:TaskRunner",
      kind: "class",
      name: "TaskRunner",
      startLine: 1,
      endLine: 10,
      headerEndLine: 1,
      children: [
        {
          id: "2:method:runFirst",
          kind: "method",
          name: "runFirst",
          startLine: 2,
          endLine: 5,
          headerEndLine: 2,
          children: [],
        },
        {
          id: "6:method:runSecond",
          kind: "method",
          name: "runSecond",
          startLine: 6,
          endLine: 9,
          headerEndLine: 6,
          children: [],
        },
      ],
    },
  ],
});

void test("split-move regression: a function moved to another file, edited in the middle, and interleaved with an unrelated replacement function becomes ONE CodeMove", () => {
  const diff = `diff --git a/src/scheduler.ts b/src/scheduler.ts
index 1111111..2222222 100644
--- a/src/scheduler.ts
+++ b/src/scheduler.ts
@@ -10,12 +10,9 @@
-export function dispatchBatch(queue: string[], limit: number): number {
-  const batch = queue.slice(0, limit);
-  let dispatched = 0;
-  for (const item of batch) {
+export function pruneExpiredLocks(locks: Map<string, number>, now: number): number {
+  let removed = 0;
+  for (const [key, expiry] of locks.entries()) {
-    const normalized = item.trim();
-    if (normalized.length === 0) {
-      continue;
-    }
+    if (expiry <= now) {
+      locks.delete(key);
+      removed += 1;
+    }
-    sendToWorker(normalized);
-    dispatched += 1;
-  }
-  return dispatched;
-}
+  }
+  return removed;
+}
diff --git a/src/dispatcher.ts b/src/dispatcher.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/dispatcher.ts
@@ -0,0 +1,12 @@
+export function dispatchBatch(queue: string[], limit: number): number {
+  const batch = queue.slice(0, limit);
+  let dispatched = 0;
+  for (const item of batch) {
+    const normalized = item.trim().toLowerCase();
+    if (!normalized || normalized.startsWith("#")) {
+      recordSkippedItem(item);
+      continue;
+    }
+    sendToWorker(normalized);
+    dispatched += 1;
+  }
+  return dispatched;
+}
`;

  const files = parseDiff(diff);

  const lineOnlyResult = detectMoves(files);
  assert.equal(
    lineOnlyResult.moves.length,
    2,
    "Line-only detector splits the interleaved + middle-edited function into 2 partial moves",
  );

  const outlines = new Map([
    [
      "src/scheduler.ts",
      {
        oldOutline: makeOutline([makeSym("dispatchBatch", 10, 21)], "1111111"),
        newOutline: makeOutline([makeSym("pruneExpiredLocks", 10, 18)], "2222222"),
      },
    ],
    [
      "src/dispatcher.ts",
      {
        oldOutline: null,
        newOutline: makeOutline([makeSym("dispatchBatch", 1, 12)], "3333333"),
      },
    ],
  ]);

  const withSymbolsResult = detectMoves(files, undefined, undefined, outlines);
  assert.equal(withSymbolsResult.moves.length, 1);
  const move = withSymbolsResult.moves[0]!;
  assert.deepEqual(move.source, {
    path: "src/scheduler.ts",
    startLine: 10,
    endLine: 21,
  });
  assert.deepEqual(move.target, {
    path: "src/dispatcher.ts",
    startLine: 1,
    endLine: 12,
  });
  assert.equal(move.kind, "edited");
  assert.deepEqual(move.symbol, {
    kind: "function",
    oldName: "dispatchBatch",
    newName: "dispatchBatch",
    changes: ["body"],
  });
});

const mkFn = (tag: string, k: number): string[] => [
  `export function ${tag}Fn${k}(arg${k}: number): number {`,
  `  const ${tag}v${k} = arg${k} * ${k + 3} + ${tag.length};`,
  `  return ${tag}Helper${k}(${tag}v${k}, "${tag}-${k}");`,
  `}`,
];

void test("budget regression: N=320 unrelated removed and added symbols do not exhaust Pass 1 budget; .toml move is found with curtailed=false", () => {
  const N = 320;
  const oldLines: string[] = [];
  const oldSyms: ServerOutlineSymbol[] = [];
  const newLines: string[] = [];
  const newSyms: ServerOutlineSymbol[] = [];

  for (let k = 0; k < N; k++) {
    oldSyms.push(makeSym(`gone${k}`, oldLines.length + 1, oldLines.length + 4));
    oldLines.push(...mkFn("gone", k));
    newSyms.push(makeSym(`fresh${k}`, newLines.length + 1, newLines.length + 4));
    newLines.push(...mkFn("fresh", k));
  }

  const cfg = [
    `[server]`,
    `listen_address = "0.0.0.0:8080"`,
    `request_timeout_seconds = 30`,
    `max_body_bytes = 1048576`,
    `tls_certificate = "/etc/app/cert.pem"`,
  ];

  const diff = `diff --git a/src/old.ts b/src/old.ts
deleted file mode 100644
index 1111111..0000000
--- a/src/old.ts
+++ /dev/null
@@ -1,${oldLines.length} +0,0 @@
${oldLines.map((l) => "-" + l).join("\n")}
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,${newLines.length} @@
${newLines.map((l) => "+" + l).join("\n")}
diff --git a/conf/a.toml b/conf/a.toml
index 1111111..2222222 100644
--- a/conf/a.toml
+++ b/conf/a.toml
@@ -1,7 +1,2 @@
 # top
${cfg.map((l) => "-" + l).join("\n")}
 # end
diff --git a/conf/b.toml b/conf/b.toml
index 1111111..2222222 100644
--- a/conf/b.toml
+++ b/conf/b.toml
@@ -1,2 +1,7 @@
 # top
${cfg.map((l) => "+" + l).join("\n")}
 # end
`;

  const files = parseDiff(diff);
  const outlines = new Map([
    ["src/old.ts", { oldOutline: makeOutline(oldSyms), newOutline: null }],
    ["src/new.ts", { oldOutline: null, newOutline: makeOutline(newSyms) }],
  ]);

  const result = detectMoves(files, PHASE_B_OPTIONS, undefined, outlines);
  assert.equal(result.curtailed, false);
  assert.equal(result.moves.length, 1);
  assert.deepEqual(result.moves[0]!.source, { path: "conf/a.toml", startLine: 2, endLine: 6 });
  assert.deepEqual(result.moves[0]!.target, { path: "conf/b.toml", startLine: 2, endLine: 6 });
});

void test("block moves: four adjacent documented functions moved unchanged stay ONE whole-block move equal to line-only result", () => {
  const oldSyms: ServerOutlineSymbol[] = [];
  const newSyms: ServerOutlineSymbol[] = [];
  let line = 1;
  const body: string[] = [];

  for (let k = 0; k < 4; k++) {
    const chunk = [
      `/** Computes thing ${k} from the queue. */`,
      `export function compute${k}(queue: string[], limit: number): number {`,
      `  const batch${k} = queue.slice(0, limit + ${k});`,
      `  const total${k} = batch${k}.reduce((acc, v) => acc + v.length, ${k});`,
      `  return total${k} * ${k + 2};`,
      `}`,
      ``,
    ];
    oldSyms.push(makeSym(`compute${k}`, 10 + line, 10 + line + 4));
    newSyms.push(makeSym(`compute${k}`, line + 1, line + 5));
    line += chunk.length;
    body.push(...chunk);
  }

  const n = body.length;
  const diff = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -9,${n + 2} +9,2 @@
 const keep = 1;
${body.map((l) => "-" + l).join("\n")}
 const tail = 2;
diff --git a/src/b.ts b/src/b.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/b.ts
@@ -0,0 +1,${n} @@
${body.map((l) => "+" + l).join("\n")}
`;

  const files = parseDiff(diff);
  const lineOnly = detectMoves(files, PHASE_B_OPTIONS);
  const outlines = new Map([
    ["src/a.ts", { oldOutline: makeOutline(oldSyms), newOutline: makeOutline([]) }],
    ["src/b.ts", { oldOutline: null, newOutline: makeOutline(newSyms) }],
  ]);
  const withOutlines = detectMoves(files, PHASE_B_OPTIONS, undefined, outlines);

  assert.equal(withOutlines.moves.length, 1);
  assert.deepEqual(withOutlines, lineOnly);
});

void test("fan-out copy groups and fan-in consolidations of identical functions equal the line-only result", () => {
  const fn = [
    `export function normalizeKey(input: string, prefix: string): string {`,
    `  const clean = input.trim().toLowerCase();`,
    `  const squashed = clean.replace(/\\s+/g, "-");`,
    `  return prefix + ":" + squashed;`,
    `}`,
  ];

  // 1 -> 3 fan-out copy group
  let fanOutDiff = `diff --git a/src/util.ts b/src/util.ts
index 1111111..2222222 100644
--- a/src/util.ts
+++ b/src/util.ts
@@ -4,7 +4,2 @@
 const keep = 1;
${fn.map((l) => "-" + l).join("\n")}
 const tail = 2;
`;
  for (const f of ["x", "y", "z"]) {
    fanOutDiff += `diff --git a/src/${f}.ts b/src/${f}.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/${f}.ts
@@ -0,0 +1,5 @@
${fn.map((l) => "+" + l).join("\n")}
`;
  }
  const fanOutFiles = parseDiff(fanOutDiff);
  const fanOutLineOnly = detectMoves(fanOutFiles, PHASE_B_OPTIONS);
  const fanOutOutlines = new Map<string, FileOutlinePair>([
    [
      "src/util.ts",
      { oldOutline: makeOutline([makeSym("normalizeKey", 5, 9)]), newOutline: makeOutline([]) },
    ],
    ...(["x", "y", "z"] as const).map((f): [string, FileOutlinePair] => [
      `src/${f}.ts`,
      { oldOutline: null, newOutline: makeOutline([makeSym("normalizeKey", 1, 5)]) },
    ]),
  ]);
  const fanOutWithOutlines = detectMoves(fanOutFiles, PHASE_B_OPTIONS, undefined, fanOutOutlines);
  assert.equal(fanOutWithOutlines.moves.length, 3);
  assert.deepEqual(fanOutWithOutlines, fanOutLineOnly);

  // 3 -> 1 fan-in consolidation group
  let fanInDiff = `diff --git a/src/util.ts b/src/util.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/util.ts
@@ -0,0 +1,5 @@
${fn.map((l) => "+" + l).join("\n")}
`;
  for (const f of ["x", "y", "z"]) {
    fanInDiff += `diff --git a/src/${f}.ts b/src/${f}.ts
index 1111111..2222222 100644
--- a/src/${f}.ts
+++ b/src/${f}.ts
@@ -4,7 +4,2 @@
 const keep = 1;
${fn.map((l) => "-" + l).join("\n")}
 const tail = 2;
`;
  }
  const fanInFiles = parseDiff(fanInDiff);
  const fanInLineOnly = detectMoves(fanInFiles, PHASE_B_OPTIONS);
  const fanInOutlines = new Map<string, FileOutlinePair>([
    ["src/util.ts", { oldOutline: null, newOutline: makeOutline([makeSym("normalizeKey", 1, 5)]) }],
    ...(["x", "y", "z"] as const).map((f): [string, FileOutlinePair] => [
      `src/${f}.ts`,
      { oldOutline: makeOutline([makeSym("normalizeKey", 5, 9)]), newOutline: makeOutline([]) },
    ]),
  ]);
  const fanInWithOutlines = detectMoves(fanInFiles, PHASE_B_OPTIONS, undefined, fanInOutlines);
  assert.equal(fanInWithOutlines.moves.length, 3);
  assert.deepEqual(fanInWithOutlines, fanInLineOnly);
});

void test("lexSymbolTokens drops whitespace, keeps comments, and tokenizes identifiers, numbers, strings, and punctuation", () => {
  const src = `
    // It's a comment with 20% jitter
    export function backoffDelay(attempt: number): number {
      const msg = "hello /* not a comment */ world";
      /* multi-line
         comment */
      return 250 * 2 ** (attempt - 1);
    }
  `;
  const tokens = lexSymbolTokens(src);
  assert.ok(tokens.includes("//"));
  assert.ok(tokens.includes("jitter"));
  assert.ok(tokens.includes("/*"));
  assert.ok(tokens.includes("*/"));
  assert.ok(tokens.includes('"hello /* not a comment */ world"'));
  assert.ok(tokens.includes("**"));
  assert.ok(tokens.includes("backoffDelay"));
  assert.ok(!tokens.some((t) => /^\s+$/.test(t)));

  const formatted = `// It's a comment with 20% jitter\nexport function backoffDelay(attempt:number):number{const msg="hello /* not a comment */ world";/* multi-line comment */return 250*2**(attempt-1);}`;
  assert.deepEqual(tokens, lexSymbolTokens(formatted));
});

void test("F7: formatQualifiedSymbolName joins describe/it test segments with ' › ' and code containers with '.'", () => {
  assert.equal(
    formatQualifiedSymbolName([{ kind: "class", name: "ReviewScheduler" }], {
      kind: "method",
      name: "backoff",
    }),
    "ReviewScheduler.backoff",
  );
  assert.equal(
    formatQualifiedSymbolName(
      [
        { kind: "test", name: "MoveService" },
        { kind: "test", name: "Phase B" },
      ],
      { kind: "test", name: "awaits outlines" },
    ),
    "MoveService › Phase B › awaits outlines",
  );
});

void test("spec example: method ReviewScheduler.backoff extracted and renamed to function backoffDelay", () => {
  const diff = `diff --git a/src/review/scheduler.ts b/src/review/scheduler.ts
index 1111111..2222222 100644
--- a/src/review/scheduler.ts
+++ b/src/review/scheduler.ts
@@ -58,7 +58,2 @@
   }
-  private backoff(attempt: number): number {
-    const base = 250 * 2 ** (attempt - 1);
-    const jitter = Math.random() * base * 0.2;
-    return Math.min(base + jitter, 10_000);
-  }
 }
diff --git a/src/review/retry.ts b/src/review/retry.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/review/retry.ts
@@ -0,0 +1,6 @@
+/** Exponential backoff with 20% jitter, capped at ten seconds. */
+export function backoffDelay(attempt: number): number {
+  const base = 250 * 2 ** (attempt - 1);
+  const jitter = Math.random() * base * 0.2;
+  return Math.min(base + jitter, 10_000);
+}
`;

  const files = parseDiff(diff);
  const outlines = new Map([
    [
      "src/review/scheduler.ts",
      {
        oldOutline: makeOutline(
          [makeSym("ReviewScheduler", 1, 64, "class", [makeSym("backoff", 59, 63, "method")])],
          "1111111",
        ),
        newOutline: makeOutline([makeSym("ReviewScheduler", 1, 59, "class")], "2222222"),
      },
    ],
    [
      "src/review/retry.ts",
      {
        oldOutline: null,
        newOutline: makeOutline([makeSym("backoffDelay", 2, 6, "function")], "3333333"),
      },
    ],
  ]);

  const result = detectMoves(files, undefined, undefined, outlines);
  assert.equal(result.moves.length, 1);
  const move = result.moves[0]!;
  assert.deepEqual(move.source, {
    path: "src/review/scheduler.ts",
    startLine: 59,
    endLine: 63,
  });
  assert.deepEqual(move.target, {
    path: "src/review/retry.ts",
    startLine: 2,
    endLine: 6,
  });
  assert.equal(move.kind, "edited");
  assert.deepEqual(move.symbol, {
    kind: "function",
    oldName: "ReviewScheduler.backoff",
    newName: "backoffDelay",
    changes: ["renamed", "signature"],
  });
});

void test("interleaved-context repro: processBatch moved to src/b.ts with middle edits while summarise replaces it in src/a.ts with shared context lines becomes ONE symbol move a.ts:7-20 -> b.ts:3-17", () => {
  // Real git diff output for /tmp/purr-mock/split/{base,head}:
  // git aligns `const out...`, `for...`, `if...`, `  }`, and `}` between
  // removed `processBatch` and added `summarise` as CONTEXT rows.
  const diff = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -4,17 +4,12 @@ export function keepMe(): number {
   return 1;
 }
 
-export function processBatch(items: string[], limit: number): string[] {
+export function summarise(items: string[]): string {
   const out: string[] = [];
   for (const item of items) {
     if (item.length === 0) continue;
-    const trimmed = item.trim();
-    if (out.length >= limit) {
-      log("limit reached", limit);
-      break;
-    }
-    out.push(trimmed.toLowerCase());
+    out.push(item);
   }
-  log("processed", out.length);
-  return out;
+  log("summarised", out.length);
+  return out.join(", ");
 }
 
 export function alsoKeep(): number {
diff --git a/src/b.ts b/src/b.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/b.ts
@@ -0,0 +1,17 @@
+import { log } from "./log.ts";
+
+export function processBatch(items: string[], limit: number): string[] {
+  const out: string[] = [];
+  for (const item of items) {
+    if (item.length === 0) continue;
+    const trimmed = item.normalize("NFC").trim();
+    if (trimmed.startsWith("#")) continue;
+    if (out.length >= limit) {
+      log("limit reached", limit);
+      break;
+    }
+    out.push(trimmed.toLowerCase());
+  }
+  log("processed", out.length);
+  return out;
+}
`;

  const files = parseDiff(diff);

  // Without outlines, line detector only finds the 5-line exact fragment a.ts:12-16 -> b.ts:9-13
  const lineOnly = detectMoves(files);
  assert.equal(lineOnly.moves.length, 1);
  assert.deepEqual(lineOnly.moves[0]!.source, { path: "src/a.ts", startLine: 12, endLine: 16 });
  assert.deepEqual(lineOnly.moves[0]!.target, { path: "src/b.ts", startLine: 9, endLine: 13 });

  const outlines = new Map<string, FileOutlinePair>([
    [
      "src/a.ts",
      {
        oldOutline: makeOutline(
          [makeSym("keepMe", 3, 5), makeSym("processBatch", 7, 20), makeSym("alsoKeep", 22, 24)],
          "1111111",
        ),
        newOutline: makeOutline(
          [makeSym("keepMe", 3, 5), makeSym("summarise", 7, 15), makeSym("alsoKeep", 17, 19)],
          "2222222",
        ),
      },
    ],
    [
      "src/b.ts",
      {
        oldOutline: null,
        newOutline: makeOutline([makeSym("processBatch", 3, 17)], "3333333"),
      },
    ],
  ]);

  const result = detectMoves(files, undefined, undefined, outlines);
  assert.equal(result.moves.length, 1);
  assert.deepEqual(result.moves[0]!.source, { path: "src/a.ts", startLine: 7, endLine: 20 });
  assert.deepEqual(result.moves[0]!.target, { path: "src/b.ts", startLine: 3, endLine: 17 });
  assert.equal(result.moves[0]!.kind, "edited");
  assert.deepEqual(result.moves[0]!.symbol, {
    kind: "function",
    oldName: "processBatch",
    newName: "processBatch",
    changes: ["body"],
  });
});

void test("candidate filtering: symbol whose name still exists in the same file is not a candidate, and rename in place in the same hunk is not matched", () => {
  // 1. Symbol whose name still exists in the same file (matched by correspond()) is NOT a candidate,
  // even if another file adds a nearly identical function.
  const sameNameDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,6 +1,6 @@
 export function computeScore(items: number[], weight: number): number {
   let total = 0;
   for (const item of items) {
-    total += item * weight;
+    total += item * (weight + 1);
   }
   return total;
 }
diff --git a/src/b.ts b/src/b.ts
new file mode 100644
--- /dev/null
+++ b/src/b.ts
@@ -0,0 +1,7 @@
+export function computeScore(items: number[], weight: number): number {
+  let total = 0;
+  for (const item of items) {
+    total += item * weight;
+  }
+  return total;
+}
`;
  const sameNameFiles = parseDiff(sameNameDiff);
  const symScore = makeSym("computeScore", 1, 7);
  const resSameName = detectMoves(sameNameFiles, undefined, undefined, {
    "src/a.ts": {
      oldOutline: makeOutline([symScore], "b1"),
      newOutline: makeOutline([symScore], "b2"),
    },
    "src/b.ts": {
      oldOutline: null,
      newOutline: makeOutline([symScore], "b3"),
    },
  });
  assert.equal(resSameName.moves.length, 0);

  // 2. Rename in place in the same hunk is NOT matched as a move
  const renameInPlaceDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,6 +1,6 @@
-export function oldCompute(x: number, y: number): number {
+export function newCompute(x: number, y: number): number {
   const sum = x + y;
   const prod = x * y;
   return sum + prod;
 }
`;
  const renameInPlaceFiles = parseDiff(renameInPlaceDiff);
  const resRenameInPlace = detectMoves(renameInPlaceFiles, undefined, undefined, {
    "src/a.ts": {
      oldOutline: makeOutline([makeSym("oldCompute", 1, 5)], "b1"),
      newOutline: makeOutline([makeSym("newCompute", 1, 5)], "b2"),
    },
  });
  assert.equal(resRenameInPlace.moves.length, 0);
});

void test("similarity threshold >= 0.85, name equality tie-break, and one partner per symbol", () => {
  const diff = `diff --git a/src/old.ts b/src/old.ts
--- a/src/old.ts
+++ b/src/old.ts
@@ -1,6 +1,1 @@
-export function formatValue(input: string, prefix: string): string {
-  const clean = input.trim();
-  const normalized = clean.toLowerCase();
-  return prefix + ":" + normalized;
-}
 context
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,15 @@
+export function formatOther(input: string, prefix: string): string {
+  const clean = input.trim();
+  const normalized = clean.toUpperCase();
+  return prefix + ":" + normalized;
+}
+export function formatValue(input: string, prefix: string): string {
+  const clean = input.trim();
+  const normalized = clean.toUpperCase();
+  return prefix + ":" + normalized;
+}
+export function completelyDifferent(a: number, b: number): number {
+  const list = [a, b, a + b, a - b];
+  return list.reduce((acc, v) => acc * v, 1);
+}
`;

  const files = parseDiff(diff);
  const outlines = new Map([
    [
      "src/old.ts",
      {
        oldOutline: makeOutline([makeSym("formatValue", 1, 5)], "111"),
        newOutline: null,
      },
    ],
    [
      "src/new.ts",
      {
        oldOutline: null,
        newOutline: makeOutline(
          [
            makeSym("formatOther", 1, 5),
            makeSym("formatValue", 6, 10),
            makeSym("completelyDifferent", 11, 15),
          ],
          "222",
        ),
      },
    ],
  ]);

  const oldTokens = lexSymbolTokens(
    `export function formatValue(input: string, prefix: string): string { const clean = input.trim(); const normalized = clean.toLowerCase(); return prefix + ":" + normalized; }`,
  );
  const diffTokens = lexSymbolTokens(
    `export function completelyDifferent(a: number, b: number): number { const list = [a, b, a + b, a - b]; return list.reduce((acc, v) => acc * v, 1); }`,
  );
  assert.equal(computeTokenSimilarity(oldTokens, diffTokens), 0);

  const result = detectMoves(files, undefined, undefined, outlines);
  const symbolMoves = result.moves.filter((m) => m.symbol !== undefined);
  assert.equal(symbolMoves.length, 1);
  assert.equal(symbolMoves[0]!.target.startLine, 6);
  assert.equal(symbolMoves[0]!.target.endLine, 10);
  assert.deepEqual(symbolMoves[0]!.symbol, {
    kind: "function",
    oldName: "formatValue",
    newName: "formatValue",
    changes: ["body"],
  });
});

void test("nested symbols moved with their parent are not reported separately", () => {
  const diff = `diff --git a/src/old.ts b/src/old.ts
--- a/src/old.ts
+++ b/src/old.ts
@@ -1,11 +1,1 @@
-export class TaskRunner {
-  runFirst(id: string): string {
-    const tag = "first:" + id;
-    return tag.trim();
-  }
-  runSecond(id: string): string {
-    const tag = "second:" + id;
-    return tag.toLowerCase();
-  }
-}
 context
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,10 @@
+export class TaskRunner {
+  runFirst(id: string): string {
+    const tag = "first:" + id;
+    return tag.trim();
+  }
+  runSecond(id: string): string {
+    const tag = "second-updated:" + id;
+    return tag.toLowerCase();
+  }
+}
`;

  const files = parseDiff(diff);
  const outlines = new Map([
    ["src/old.ts", { oldOutline: makeClassOutline("111"), newOutline: null }],
    ["src/new.ts", { oldOutline: null, newOutline: makeClassOutline("222") }],
  ]);

  const result = detectMoves(files, undefined, undefined, outlines);
  assert.equal(result.moves.length, 1);
  assert.deepEqual(result.moves[0]!.source, { path: "src/old.ts", startLine: 1, endLine: 10 });
  assert.deepEqual(result.moves[0]!.target, { path: "src/new.ts", startLine: 1, endLine: 10 });
  assert.deepEqual(result.moves[0]!.symbol, {
    kind: "class",
    oldName: "TaskRunner",
    newName: "TaskRunner",
    changes: ["body"],
  });
});

void test("reindented symbol move reports changes: ['reindented'] and lone identical symbol move gets symbol attached with changes: []", () => {
  const diff = `diff --git a/src/old.ts b/src/old.ts
--- a/src/old.ts
+++ b/src/old.ts
@@ -1,9 +1,1 @@
-function exactHelper(a: number): number {
-  const b = a + 10;
-  return b * 2;
-}
-function reindentedHelper(x: number): number {
-  const y = x + 20;
-  return y * 3;
-}
 context
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,8 @@
+function exactHelper(a: number): number {
+  const b = a + 10;
+  return b * 2;
+}
+  function reindentedHelper(x: number): number {
+    const y = x + 20;
+    return y * 3;
+  }
`;

  const files = parseDiff(diff);
  const outlines = new Map([
    [
      "src/old.ts",
      {
        oldOutline: makeOutline(
          [makeSym("exactHelper", 1, 4), makeSym("reindentedHelper", 5, 8)],
          "111",
        ),
        newOutline: null,
      },
    ],
    [
      "src/new.ts",
      {
        oldOutline: null,
        newOutline: makeOutline(
          [makeSym("exactHelper", 1, 4), makeSym("reindentedHelper", 5, 8)],
          "222",
        ),
      },
    ],
  ]);

  const result = detectMoves(files, undefined, undefined, outlines);
  assert.equal(result.moves.length, 2);
  assert.equal(result.moves[0]!.kind, "exact");
  assert.deepEqual(result.moves[0]!.symbol, {
    kind: "function",
    oldName: "exactHelper",
    newName: "exactHelper",
    changes: [],
  });
  assert.equal(result.moves[1]!.kind, "edited");
  assert.deepEqual(result.moves[1]!.symbol, {
    kind: "function",
    oldName: "reindentedHelper",
    newName: "reindentedHelper",
    changes: ["reindented"],
  });
});

void test("MoveService: Phase A sends no outlines, Phase B and historical runs await outlinesFor, outlineVersion participates in cache key, and outlinesFor failure caches nothing", async (t: TestContext) => {
  const cacheRoot = tmpDir(t, "purr-sym-moves-cache-");
  const repoDir = tmpDir(t, "purr-sym-moves-repo-");

  shell(repoDir, "git init -q -b main");
  writeFileSync(
    join(repoDir, "scheduler.ts"),
    `export function dispatchBatch(queue: string[], limit: number): number {
  const batch = queue.slice(0, limit);
  let dispatched = 0;
  for (const item of batch) {
    const normalized = item.trim();
    if (normalized.length === 0) {
      continue;
    }
    sendToWorker(normalized);
    dispatched += 1;
  }
  return dispatched;
}

export const SCHEDULER_READY = true;
`,
  );
  writeFileSync(join(repoDir, "dispatcher.ts"), `export const ready = true;\n`);
  shell(repoDir, "git add -A && git -c user.email=t@t -c user.name=t commit -qm 'base'");
  const baseRev = shell(repoDir, "git rev-parse HEAD").trim();

  writeFileSync(join(repoDir, "scheduler.ts"), `export const SCHEDULER_READY = true;\n`);
  writeFileSync(
    join(repoDir, "dispatcher.ts"),
    `export const ready = true;

export function dispatchBatch(queue: string[], limit: number): number {
  const batch = queue.slice(0, limit);
  let dispatched = 0;
  for (const item of batch) {
    const normalized = item.trim().toLowerCase();
    if (!normalized || normalized.startsWith("#")) {
      recordSkippedItem(item);
      continue;
    }
    sendToWorker(normalized);
    dispatched += 1;
  }
  return dispatched;
}
`,
  );
  shell(repoDir, "git add -A && git -c user.email=t@t -c user.name=t commit -qm 'head'");
  const headRev = shell(repoDir, "git rev-parse HEAD").trim();

  const outlinesMap = new Map([
    [
      "scheduler.ts",
      {
        oldOutline: makeOutline([makeSym("dispatchBatch", 1, 13)], "b1"),
        newOutline: null,
      },
    ],
    [
      "dispatcher.ts",
      {
        oldOutline: null,
        newOutline: makeOutline([makeSym("dispatchBatch", 3, 16)], "b2"),
      },
    ],
  ]);

  const prRef = { owner: "octo", repo: basename(repoDir), number: 1 };

  // F1: When outlinesFor rejects, Phase B must fail and NOT cache a complete result
  const failingCache = new MoveCache({
    skipStartupSweep: true,
    outlineVersion: "ov-fail",
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });
  const failingService = new MoveService({
    scope: createDisposerScope(),
    moveCache: failingCache,
    outlineVersion: "ov-fail",
    outlinesFor: createOutlinesForMoves({
      outline: async () => {
        throw new OutlineUnavailableError("outline service failure");
      },
    }),
  });
  t.after(() => failingService.terminate());

  const failPhaseA = await failingService.getMoves({
    repoDir,
    baseRev,
    headRev,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(failPhaseA.complete, false);
  await waitForPhaseBIdle(failingService);
  const diskAfterFailure = failingCache.read(
    `${prRef.owner}/${prRef.repo}`,
    baseRev,
    headRev,
    DETECTOR_VERSION,
  );
  assert.equal(
    diskAfterFailure?.complete ?? false,
    false,
    "F1: Phase B must not cache complete: true when outlinesFor rejects",
  );

  // Phase B outline acquisition inactivity timeout: a stalled outlinesFor times out without caching
  // complete: true, and the next trigger retries. Also verify that while outlines keep completing
  // (resetting the inactivity timer via onProgress), the deadline does not fire even across multiple
  // steps, and that historical outline acquisition timeouts are retryable (not failedHistorical).
  const timeoutCache = new MoveCache({
    skipStartupSweep: true,
    outlineVersion: "ov-timeout",
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });
  let stallSecondFile = true;
  let retryPhaseBDone!: () => void;
  const retryPhaseBPromise = new Promise<void>((r) => {
    retryPhaseBDone = r;
  });
  const pendingInactivityTimers = new Map<object, () => void>();
  let inactivityTimerRearms = 0;
  const fakeInactivitySetTimeout = (fn: () => void): { unref?: () => unknown } => {
    inactivityTimerRearms += 1;
    const handle = {};
    pendingInactivityTimers.set(handle, fn);
    return handle;
  };
  const fakeInactivityClearTimeout = (handle: { unref?: () => unknown } | undefined): void => {
    if (handle !== undefined) {
      pendingInactivityTimers.delete(handle);
    }
  };

  let firstFileGate = Promise.withResolvers<void>();
  let firstFileStarted = Promise.withResolvers<void>();
  let secondFileStarted = Promise.withResolvers<void>();
  let schedulerOutlineCalls = 0;
  const cachedSchedulerOutline = makeOutline([makeSym("dispatchBatch", 1, 13)], "b1");
  const cachedDispatcherOutline = makeOutline([makeSym("dispatchBatch", 3, 16)], "b2");
  const outlineCacheByPath = new Map<string, (ServerBlobOutline | null)[]>();

  const timeoutService = new MoveService({
    scope: createDisposerScope(),
    moveCache: timeoutCache,
    outlineVersion: "ov-timeout",
    outlineTimeoutMs: 30_000,
    setTimeout: fakeInactivitySetTimeout,
    clearTimeout: fakeInactivityClearTimeout,
    outlinesFor: createOutlinesForMoves({
      concurrency: 1,
      nameStatus: async () => [
        { status: "modified", oldPath: "scheduler.ts", path: "scheduler.ts" },
        { status: "modified", oldPath: "dispatcher.ts", path: "dispatcher.ts" },
      ],
      outline: async (_dir, sides) => {
        const path = sides[0]?.path ?? "";
        const alreadyCached = outlineCacheByPath.get(path);
        if (alreadyCached) return alreadyCached;
        if (path === "scheduler.ts") {
          schedulerOutlineCalls += 1;
          firstFileStarted.resolve();
          await firstFileGate.promise;
          const res = [cachedSchedulerOutline, null];
          outlineCacheByPath.set(path, res);
          return res;
        }
        secondFileStarted.resolve();
        if (stallSecondFile) {
          return new Promise<(ServerBlobOutline | null)[]>(() => {});
        }
        const res = [null, cachedDispatcherOutline];
        outlineCacheByPath.set(path, res);
        return res;
      },
    }),
    publish: () => {
      if (
        timeoutCache.read(`${prRef.owner}/${prRef.repo}`, baseRev, headRev, DETECTOR_VERSION)
          ?.complete
      ) {
        retryPhaseBDone();
      }
    },
  });
  t.after(() => timeoutService.terminate());

  const timeoutPhaseA = await timeoutService.getMoves({
    repoDir,
    baseRev,
    headRev,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(timeoutPhaseA.complete, false);
  await firstFileStarted.promise;

  // Capture the initial timer ID armed before scheduler.ts finishes.
  const initialTimerIds = Array.from(pendingInactivityTimers.keys());
  assert.equal(initialTimerIds.length, 1, "one inactivity timer is armed while waiting for file 1");

  // Completing scheduler.ts triggers onProgress(), which must cancel the old timer and re-arm a fresh one.
  firstFileGate.resolve();
  await secondFileStarted.promise;
  assert.equal(
    pendingInactivityTimers.has(initialTimerIds[0]!),
    false,
    "completing a file outline must reset (replace) the previous inactivity timer",
  );
  assert.equal(pendingInactivityTimers.size, 1, "fresh inactivity timer armed for file 2");
  assert.ok(inactivityTimerRearms >= 3, "timer re-armed on start, nameStatus, and file 1 progress");

  // Now simulate 30s of inactivity on stalled file 2 by firing the active inactivity timer.
  for (const [id, cb] of Array.from(pendingInactivityTimers.entries())) {
    pendingInactivityTimers.delete(id);
    cb();
  }
  await waitForPhaseBIdle(timeoutService);
  const diskAfterTimeout = timeoutCache.read(
    `${prRef.owner}/${prRef.repo}`,
    baseRev,
    headRev,
    DETECTOR_VERSION,
  );
  assert.equal(
    diskAfterTimeout?.complete ?? false,
    false,
    "Phase B must not cache complete: true when outlinesFor times out",
  );
  assert.equal(await timeoutService.peek({ repoDir, baseRev, headRev }), null);

  // Next trigger retries Phase B, reuses scheduler.ts's already-cached outline, and succeeds
  // while outlines keep completing across multiple steps without firing the inactivity timer.
  stallSecondFile = false;
  const retryTriggerRes = await timeoutService.getMoves({
    repoDir,
    baseRev,
    headRev,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(retryTriggerRes.complete, false);
  await retryPhaseBPromise;
  assert.equal(
    schedulerOutlineCalls,
    1,
    "scheduler.ts outline obtained before timeout was kept and reused on retry",
  );
  const diskAfterRetry = timeoutCache.read(
    `${prRef.owner}/${prRef.repo}`,
    baseRev,
    headRev,
    DETECTOR_VERSION,
  );
  assert.equal(diskAfterRetry?.complete, true);
  assert.equal(diskAfterRetry?.moves.length, 1);
  assert.equal(diskAfterRetry?.moves[0]!.symbol?.oldName, "dispatchBatch");

  // Historical outline acquisition timeout: must NOT mark failedHistorical, must not cache
  // incomplete as complete, and a later trigger for the same generation must retry and complete.
  const histTimeoutCache = new MoveCache({
    skipStartupSweep: true,
    outlineVersion: "ov-hist-timeout",
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });
  let stallHistOutlines = true;
  const histPendingTimers = new Map<object, () => void>();
  let histStalledStarted = Promise.withResolvers<void>();
  const histTimeoutService = new MoveService({
    scope: createDisposerScope(),
    moveCache: histTimeoutCache,
    outlineVersion: "ov-hist-timeout",
    outlineTimeoutMs: 30_000,
    setTimeout: (fn) => {
      const handle = {};
      histPendingTimers.set(handle, fn);
      return handle;
    },
    clearTimeout: (handle) => {
      if (handle !== undefined) {
        histPendingTimers.delete(handle);
      }
    },
    outlinesFor: () => {
      if (stallHistOutlines) {
        histStalledStarted.resolve();
        return new Promise<Map<string, FileOutlinePair>>(() => {});
      }
      return Promise.resolve(outlinesMap);
    },
  });
  t.after(() => histTimeoutService.terminate());

  await histTimeoutService.enqueueHistorical({
    repoDir,
    baseRev,
    headRev,
    prRef: githubChangeRef("github.com", prRef),
    generation: 7,
  });
  await histStalledStarted.promise;
  for (const [id, cb] of Array.from(histPendingTimers.entries())) {
    histPendingTimers.delete(id);
    cb();
  }
  await histTimeoutService.historicalIdle();

  assert.equal(
    await histTimeoutService.peek({ repoDir, baseRev, headRev }),
    null,
    "Historical timeout must not cache incomplete result as complete",
  );
  assert.equal(
    await histTimeoutService.historicalStatus({ repoDir, baseRev, headRev }, 7),
    "queued",
    "Historical outline acquisition timeout must be retryable (not failedHistorical)",
  );

  // Retry on the SAME generation (7) succeeds once outlines resolve
  stallHistOutlines = false;
  await histTimeoutService.enqueueHistorical({
    repoDir,
    baseRev,
    headRev,
    prRef: githubChangeRef("github.com", prRef),
    generation: 7,
  });
  await histTimeoutService.historicalIdle();
  const histAfterRetry = await histTimeoutService.peek({ repoDir, baseRev, headRev });
  assert.ok(histAfterRetry !== null, "Historical retry for the same generation must complete");
  assert.equal(histAfterRetry.complete, true);
  assert.equal(histAfterRetry.moves.length, 1);
  assert.equal(histAfterRetry.moves[0]!.symbol?.oldName, "dispatchBatch");

  // Regression (1): nameStatus returning null (git failure) must reject and NOT cache complete: true
  // Phase B path:
  const nameStatusFailCache = new MoveCache({
    skipStartupSweep: true,
    outlineVersion: "ov-ns-fail",
    deps: { ...defaultMoveCacheDeps, cacheDir: () => cacheRoot },
  });
  const nameStatusFailService = new MoveService({
    scope: createDisposerScope(),
    moveCache: nameStatusFailCache,
    outlineVersion: "ov-ns-fail",
    outlinesFor: createOutlinesForMoves({
      nameStatus: async () => null,
      outline: async () => [],
    }),
  });
  t.after(() => nameStatusFailService.terminate());

  const nsFailPhaseA = await nameStatusFailService.getMoves({
    repoDir,
    baseRev,
    headRev,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(nsFailPhaseA.complete, false);
  await waitForPhaseBIdle(nameStatusFailService);
  const diskAfterNsFailure = nameStatusFailCache.read(
    `${prRef.owner}/${prRef.repo}`,
    baseRev,
    headRev,
    DETECTOR_VERSION,
  );
  assert.equal(
    diskAfterNsFailure?.complete ?? false,
    false,
    "Phase B must not cache complete: true when nameStatus returns null",
  );

  // Historical path for nameStatus returning null:
  await nameStatusFailService.enqueueHistorical({
    repoDir,
    baseRev,
    headRev,
    prRef: githubChangeRef("github.com", prRef),
  });
  await nameStatusFailService.historicalIdle();
  const diskAfterHistNsFailure = nameStatusFailCache.read(
    `${prRef.owner}/${prRef.repo}`,
    baseRev,
    headRev,
    DETECTOR_VERSION,
  );
  assert.equal(
    diskAfterHistNsFailure?.complete ?? false,
    false,
    "Historical run must not cache complete: true when nameStatus returns null",
  );

  // Regression (2): cat-file failure in worker must reject and NOT cache complete: true
  // Phase B path:
  const catFileFailCache = new MoveCache({
    skipStartupSweep: true,
    outlineVersion: "ov-catfile-fail",
    deps: { ...defaultMoveCacheDeps, cacheDir: () => cacheRoot },
  });
  const catFileFailService = new MoveService({
    scope: createDisposerScope(),
    moveCache: catFileFailCache,
    outlineVersion: "ov-catfile-fail",
    workerUrl: new URL("./helpers/failingCatFileMoveWorker.ts", import.meta.url),
    outlinesFor: async () => outlinesMap,
  });
  t.after(() => catFileFailService.terminate());

  const catFileFailPhaseA = await catFileFailService.getMoves({
    repoDir,
    baseRev,
    headRev,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(catFileFailPhaseA.complete, false);
  await waitForPhaseBIdle(catFileFailService);
  const diskAfterCatFileFailure = catFileFailCache.read(
    `${prRef.owner}/${prRef.repo}`,
    baseRev,
    headRev,
    DETECTOR_VERSION,
  );
  assert.equal(
    diskAfterCatFileFailure?.complete ?? false,
    false,
    "Phase B must not cache complete: true when cat-file / worker fails",
  );

  // Historical path for cat-file failure:
  await catFileFailService.enqueueHistorical({
    repoDir,
    baseRev,
    headRev,
    prRef: githubChangeRef("github.com", prRef),
  });
  await catFileFailService.historicalIdle();
  const diskAfterHistCatFileFailure = catFileFailCache.read(
    `${prRef.owner}/${prRef.repo}`,
    baseRev,
    headRev,
    DETECTOR_VERSION,
  );
  assert.equal(
    diskAfterHistCatFileFailure?.complete ?? false,
    false,
    "Historical run must not cache complete: true when cat-file / worker fails",
  );

  // Cache-upgrade: an old-version entry (e.g. v4) is ignored and recomputed under the current DETECTOR_VERSION
  const upgradeCache = new MoveCache({
    skipStartupSweep: true,
    outlineVersion: "ov-upgrade",
    deps: { ...defaultMoveCacheDeps, cacheDir: () => cacheRoot },
  });
  const staleOldEntry: MovesResponse = {
    base: baseRev,
    head: headRev,
    moves: [],
    limited: false,
    complete: true,
    skippedFiles: 0,
    skippedPaths: [],
  };
  upgradeCache.write(`${prRef.owner}/${prRef.repo}`, baseRev, headRev, "v4", staleOldEntry);

  let upgradePhaseBDone!: () => void;
  const upgradePhaseBPromise = new Promise<void>((r) => {
    upgradePhaseBDone = r;
  });

  const upgradeService = new MoveService({
    scope: createDisposerScope(),
    moveCache: upgradeCache,
    outlineVersion: "ov-upgrade",
    outlinesFor: async () => outlinesMap,
    publish: () => {
      if (
        upgradeCache.read(`${prRef.owner}/${prRef.repo}`, baseRev, headRev, DETECTOR_VERSION)
          ?.complete
      ) {
        upgradePhaseBDone();
      }
    },
  });
  t.after(() => upgradeService.terminate());

  const upgradePhaseA = await upgradeService.getMoves({
    repoDir,
    baseRev,
    headRev,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(upgradePhaseA.complete, false, "Phase A ignores stale v4 cache entry");
  await upgradePhaseBPromise;

  const upgradedDiskEntry = upgradeCache.read(
    `${prRef.owner}/${prRef.repo}`,
    baseRev,
    headRev,
    DETECTOR_VERSION,
  );
  assert.ok(upgradedDiskEntry !== null);
  assert.equal(upgradedDiskEntry.complete, true);
  assert.equal(upgradedDiskEntry.moves.length, 1);
  assert.equal(upgradedDiskEntry.moves[0]!.symbol?.oldName, "dispatchBatch");

  // F6 & normal Phase B: outlinesFor delay does not eat into worker timeoutMs
  let outlinesCalls = 0;
  const events: MoveIndexUpdatedEvent[] = [];
  let phaseBDone!: () => void;
  const phaseBPromise = new Promise<void>((r) => {
    phaseBDone = r;
  });

  const moveCache = new MoveCache({
    skipStartupSweep: true,
    outlineVersion: "ov1",
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });

  const service = new MoveService({
    scope: createDisposerScope(),
    moveCache,
    outlineVersion: "ov1",
    outlinesFor: async (dir, base, head) => {
      outlinesCalls++;
      assert.equal(dir, repoDir);
      assert.equal(base, baseRev);
      assert.equal(head, headRev);
      return outlinesMap;
    },
    publish: (body, change) => {
      const ev = withDisplay(body, change);
      events.push(ev);
      if (
        moveCache.read(`${prRef.owner}/${prRef.repo}`, baseRev, headRev, DETECTOR_VERSION)?.complete
      ) {
        phaseBDone();
      }
    },
  });
  t.after(() => service.terminate());

  const phaseARes = await service.getMoves({
    repoDir,
    baseRev,
    headRev,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(phaseARes.complete, false);
  assert.equal(
    phaseARes.moves.every((m) => m.symbol === undefined),
    true,
    "Phase A must not attach symbol move metadata",
  );

  await phaseBPromise;
  assert.equal(outlinesCalls, 1);

  const phaseBRes = await service.getMoves({
    repoDir,
    baseRev,
    headRev,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(phaseBRes.complete, true);
  assert.equal(phaseBRes.moves.length, 1);
  assert.deepEqual(phaseBRes.moves[0]!.source, {
    path: "scheduler.ts",
    startLine: 1,
    endLine: 13,
  });
  assert.deepEqual(phaseBRes.moves[0]!.target, {
    path: "dispatcher.ts",
    startLine: 3,
    endLine: 16,
  });
  assert.deepEqual(phaseBRes.moves[0]!.symbol, {
    kind: "function",
    oldName: "dispatchBatch",
    newName: "dispatchBatch",
    changes: ["body"],
  });

  const expectedCacheFile = getMoveCacheFilePath(
    `${prRef.owner}/${prRef.repo}`,
    baseRev,
    headRev,
    DETECTOR_VERSION,
    { ...defaultMoveCacheDeps, cacheDir: () => cacheRoot },
    "ov1",
  );
  assert.ok(expectedCacheFile.endsWith(`${baseRev}-${headRev}-${DETECTOR_VERSION}-ov1.json`));
  assert.ok(moveCache.read(`${prRef.owner}/${prRef.repo}`, baseRev, headRev, DETECTOR_VERSION));

  const moveCacheOv2 = new MoveCache({
    skipStartupSweep: true,
    outlineVersion: "ov2",
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });
  assert.equal(
    moveCacheOv2.read(`${prRef.owner}/${prRef.repo}`, baseRev, headRev, DETECTOR_VERSION),
    null,
    "Different outlineVersion must miss on disk cache",
  );

  const serviceHistorical = new MoveService({
    scope: createDisposerScope(),
    moveCache: moveCacheOv2,
    outlineVersion: "ov2",
    outlinesFor: async () => {
      outlinesCalls++;
      return outlinesMap;
    },
  });
  t.after(() => serviceHistorical.terminate());

  await serviceHistorical.enqueueHistorical({
    repoDir,
    baseRev,
    headRev,
    prRef: githubChangeRef("github.com", prRef),
  });
  await serviceHistorical.historicalIdle();

  assert.equal(outlinesCalls, 2);
  const histPeek = await serviceHistorical.peek({ repoDir, baseRev, headRev });
  assert.ok(histPeek !== null);
  assert.equal(histPeek.complete, true);
  assert.equal(histPeek.moves.length, 1);
  assert.equal(histPeek.moves[0]!.symbol?.oldName, "dispatchBatch");
});

void test("tie-break among token-identical partners prefers the byte-identical partner over a reindented partner", () => {
  const diff = `diff --git a/src/old.ts b/src/old.ts
--- a/src/old.ts
+++ b/src/old.ts
@@ -1,5 +1,1 @@
-function formatSlug(raw: string): string {
-  const clean = raw.trim().toLowerCase();
-  return clean.replace(/\\s+/g, "-");
-}
 context
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,8 @@
+  function formatSlug(raw: string): string {
+    const clean = raw.trim().toLowerCase();
+    return clean.replace(/\\s+/g, "-");
+  }
+function formatSlug(raw: string): string {
+  const clean = raw.trim().toLowerCase();
+  return clean.replace(/\\s+/g, "-");
+}
`;

  const files = parseDiff(diff);
  const outlines = new Map<string, FileOutlinePair>([
    ["src/old.ts", { oldOutline: makeOutline([makeSym("formatSlug", 1, 4)]), newOutline: null }],
    [
      "src/new.ts",
      {
        oldOutline: null,
        newOutline: makeOutline([makeSym("formatSlug", 1, 4), makeSym("formatSlug", 5, 8)]),
      },
    ],
  ]);

  const result = detectMoves(files, undefined, undefined, outlines);
  assert.equal(result.moves.length, 1);
  // Byte-identical partner at 5..8 wins over the reindented partner at 1..4
  assert.equal(result.moves[0]!.kind, "exact");
  assert.deepEqual(result.moves[0]!.target, { path: "src/new.ts", startLine: 5, endLine: 8 });
  assert.deepEqual(result.moves[0]!.symbol, {
    kind: "function",
    oldName: "formatSlug",
    newName: "formatSlug",
    changes: [],
  });
});

void test("pre-pass wall-clock share (40% of maxTimeMs) stops pre-pass early and leaves time for line passes to run", () => {
  // Build enough near-similar candidate pairs (passing the multiset bound so LCS DP runs)
  // that the pre-pass exceeds 40% of a tiny maxTimeMs (10ms -> 4ms pre-pass cap), while
  // Pass 1 still has the remaining 6ms to find the exact .toml move.
  const count = 80;
  const oldLines: string[] = [];
  const oldSyms: ServerOutlineSymbol[] = [];
  const newLines: string[] = [];
  const newSyms: ServerOutlineSymbol[] = [];

  for (let k = 0; k < count; k++) {
    const sharedBody = Array.from(
      { length: 20 },
      (_, i) => `  const step${i} = computeSharedValue(input, ${i});`,
    );
    const oldChunk = [
      `export function heavyCandidate${k}(input: string): number {`,
      ...sharedBody,
      `  return finalizeOld${k}(step0, step19);`,
      `}`,
    ];
    const newChunk = [
      `export function heavyTarget${k}(input: string): number {`,
      ...sharedBody.toReversed(),
      `  return finalizeNew${k}(step0, step19);`,
      `}`,
    ];
    oldSyms.push(
      makeSym(`heavyCandidate${k}`, oldLines.length + 1, oldLines.length + oldChunk.length),
    );
    oldLines.push(...oldChunk);
    newSyms.push(
      makeSym(`heavyTarget${k}`, newLines.length + 1, newLines.length + newChunk.length),
    );
    newLines.push(...newChunk);
  }

  const cfg = [
    `[server]`,
    `listen_address = "0.0.0.0:8080"`,
    `request_timeout_seconds = 30`,
    `max_body_bytes = 1048576`,
    `tls_certificate = "/etc/app/cert.pem"`,
  ];

  const diff = `diff --git a/src/old.ts b/src/old.ts
deleted file mode 100644
--- a/src/old.ts
+++ /dev/null
@@ -1,${oldLines.length} +0,0 @@
${oldLines.map((l) => "-" + l).join("\n")}
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,${newLines.length} @@
${newLines.map((l) => "+" + l).join("\n")}
diff --git a/conf/a.toml b/conf/a.toml
--- a/conf/a.toml
+++ b/conf/a.toml
@@ -1,7 +1,2 @@
 # top
${cfg.map((l) => "-" + l).join("\n")}
 # end
diff --git a/conf/b.toml b/conf/b.toml
--- a/conf/b.toml
+++ b/conf/b.toml
@@ -1,2 +1,7 @@
 # top
${cfg.map((l) => "+" + l).join("\n")}
 # end
`;

  const files = parseDiff(diff);
  const outlines = new Map<string, FileOutlinePair>([
    ["src/old.ts", { oldOutline: makeOutline(oldSyms), newOutline: null }],
    ["src/new.ts", { oldOutline: null, newOutline: makeOutline(newSyms) }],
  ]);

  // Advance a fake clock: symbol candidate comparisons are heavy (~10ms each)
  // so the 40ms pre-pass cap (40% of 100ms) is hit after 4 comparisons, while
  // line pass checks advance at 0.1ms so Pass 1 can find the .toml move and
  // subsequent passes curtail without burning CPU.
  let clock = 0;
  const result = detectMoves(
    files,
    {
      ...PHASE_B_OPTIONS,
      maxTimeMs: 100,
      now: () => {
        if (clock < 45) {
          clock += 10;
        } else {
          clock += 0.1;
        }
        return clock;
      },
    },
    undefined,
    outlines,
  );
  assert.equal(result.curtailed, true);
  assert.ok(
    result.moves.some((m) => m.source.path === "conf/a.toml" && m.target.path === "conf/b.toml"),
    "Line Pass 1 still runs after pre-pass hits its 40% wall-clock cap",
  );
});

void test("parallel in-place method renames and test title rewordings across two similar files produce 0 moves", () => {
  // 1. fetchUser -> loadUser renamed in place in both src/httpUsers.ts and src/cachedUsers.ts
  const methodDiff = `diff --git a/src/httpUsers.ts b/src/httpUsers.ts
--- a/src/httpUsers.ts
+++ b/src/httpUsers.ts
@@ -8,7 +8,7 @@ export class HttpUsers {
   constructor(private readonly http: Store) {}
 
-  async fetchUser(id: string): Promise<User> {
+  async loadUser(id: string): Promise<User> {
     const key = \`/users/\${id}\`;
     const raw = await this.http.get(key);
     return parseUser(raw);
   }
diff --git a/src/cachedUsers.ts b/src/cachedUsers.ts
--- a/src/cachedUsers.ts
+++ b/src/cachedUsers.ts
@@ -8,7 +8,7 @@ export class CachedUsers {
   constructor(private readonly cache: Store) {}
 
-  async fetchUser(id: string): Promise<User> {
+  async loadUser(id: string): Promise<User> {
     const key = \`/users/\${id}\`;
     const raw = await this.cache.get(key);
     return parseUser(raw);
   }
`;
  const methodFiles = parseDiff(methodDiff);
  const makeUserClassOutline = (clsName: string, methodName: string): ServerBlobOutline =>
    makeOutline([
      makeSym(clsName, 7, 19, "class", [
        makeSym("constructor", 8, 8, "method"),
        makeSym(methodName, 10, 14, "method"),
        makeSym("saveUser", 16, 18, "method"),
      ]),
    ]);

  const methodOutlines = new Map<string, FileOutlinePair>([
    [
      "src/httpUsers.ts",
      {
        oldOutline: makeUserClassOutline("HttpUsers", "fetchUser"),
        newOutline: makeUserClassOutline("HttpUsers", "loadUser"),
      },
    ],
    [
      "src/cachedUsers.ts",
      {
        oldOutline: makeUserClassOutline("CachedUsers", "fetchUser"),
        newOutline: makeUserClassOutline("CachedUsers", "loadUser"),
      },
    ],
  ]);

  const methodResult = detectMoves(methodFiles, PHASE_B_OPTIONS, undefined, methodOutlines);
  assert.equal(methodResult.moves.length, 0);

  // 2. it(...) title reworded in place in two similar test files
  const testDiff = `diff --git a/test/validateUser.test.ts b/test/validateUser.test.ts
--- a/test/validateUser.test.ts
+++ b/test/validateUser.test.ts
@@ -1,8 +1,8 @@
 describe("validateUser", () => {
-  it("rejects an empty name", () => {
+  it("rejects a blank name", () => {
     const result = validateUser({ name: "", age: 30 });
     expect(result.ok).toBe(false);
     expect(result.errors).toHaveLength(1);
   });
 });
diff --git a/test/validateAdmin.test.ts b/test/validateAdmin.test.ts
--- a/test/validateAdmin.test.ts
+++ b/test/validateAdmin.test.ts
@@ -1,8 +1,8 @@
 describe("validateAdmin", () => {
-  it("rejects an empty name", () => {
+  it("rejects a blank name", () => {
     const result = validateAdmin({ name: "", age: 30 });
     expect(result.ok).toBe(false);
     expect(result.errors).toHaveLength(1);
   });
 });
`;
  const testFiles = parseDiff(testDiff);
  const makeTestOutline = (suite: string, title: string): ServerBlobOutline =>
    makeOutline([makeSym(suite, 1, 7, "test", [makeSym(title, 2, 6, "test")])]);

  const testOutlines = new Map<string, FileOutlinePair>([
    [
      "test/validateUser.test.ts",
      {
        oldOutline: makeTestOutline("validateUser", "rejects an empty name"),
        newOutline: makeTestOutline("validateUser", "rejects a blank name"),
      },
    ],
    [
      "test/validateAdmin.test.ts",
      {
        oldOutline: makeTestOutline("validateAdmin", "rejects an empty name"),
        newOutline: makeTestOutline("validateAdmin", "rejects a blank name"),
      },
    ],
  ]);

  const testResult = detectMoves(testFiles, PHASE_B_OPTIONS, undefined, testOutlines);
  assert.equal(testResult.moves.length, 0);
});

void test("false-move guard rejects pairs where renamed, signature, and body all change with similarity < 0.95", () => {
  const diff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,7 +1,1 @@
 export const keepA = 1;
-export function formatUserLabel(user: User, locale: string): string {
-  const name = user.displayName.trim();
-  const tag = user.role.toUpperCase();
-  return translate(locale, "label.user", { name, tag });
-}
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,1 +1,7 @@
 export const keepB = 2;
+export function formatTeamLabel(team: Team, locale: string): string {
+  const name = team.displayName.trim();
+  const tag = team.plan.toUpperCase();
+  return translate(locale, "label.team", { name, tag });
+}
`;
  const files = parseDiff(diff);
  const outlines = new Map<string, FileOutlinePair>([
    [
      "src/a.ts",
      {
        oldOutline: makeOutline([makeSym("formatUserLabel", 2, 6)]),
        newOutline: makeOutline([]),
      },
    ],
    [
      "src/b.ts",
      {
        oldOutline: makeOutline([]),
        newOutline: makeOutline([makeSym("formatTeamLabel", 2, 6)]),
      },
    ],
  ]);

  const result = detectMoves(files, PHASE_B_OPTIONS, undefined, outlines);
  assert.equal(result.moves.length, 0);
});

void test("createOutlinesForMoves bounds concurrency to 8 across 1,000 files, derives MOVE_CANDIDATE_GRAMMARS from OUTLINE_QUERIES + SYMBOL_MOVE_CANDIDATE_KINDS, keeps deterministic nulls, and rejects on transient failures", async () => {
  assert.equal(MOVE_CANDIDATE_GRAMMARS.has("scss"), true);
  assert.equal(MOVE_CANDIDATE_GRAMMARS.has("make"), true);
  assert.equal(MOVE_CANDIDATE_GRAMMARS.has("dockerfile"), true);
  for (const g of [
    "css",
    "html",
    "ini",
    "json",
    "markdown",
    "markdown_inline",
    "toml",
    "xml",
    "yaml",
  ] as const) {
    assert.equal(MOVE_CANDIDATE_GRAMMARS.has(g), false, `expected ${g} to have no move candidates`);
  }
  const N = 1_000;
  const changes = [
    ...Array.from({ length: N }, (_, i) => ({
      status: "modified" as const,
      oldPath: `src/mod${i % 20}/file${i}.ts`,
      path: `src/mod${i % 20}/file${i}.ts`,
    })),
    {
      status: "modified" as const,
      oldPath: "conf/settings.toml",
      path: "conf/settings.toml",
    },
    {
      status: "modified" as const,
      oldPath: "pnpm-lock.yaml",
      path: "pnpm-lock.yaml",
    },
  ];

  let active = 0;
  let peak = 0;
  let totalCalls = 0;
  const queriedPaths: string[] = [];

  const outlinesForMoves = createOutlinesForMoves({
    nameStatus: async () => changes,
    outline: async (_dir, sides) => {
      active++;
      totalCalls++;
      if (active > peak) peak = active;
      for (const s of sides) queriedPaths.push(s.path);
      await new Promise((r) => setTimeout(r, 1));
      try {
        if (sides.some((s) => s.path.endsWith("file42.ts"))) {
          // Deterministic no-outline (e.g. parse failure or unsupported syntax).
          return sides.map(() => null);
        }
        return sides.map(() => makeOutline([makeSym("fn", 1, 4)]));
      } finally {
        active--;
      }
    },
  });

  const map = await outlinesForMoves("/repo", "base", "head");
  assert.ok(peak <= 8, `Expected peak concurrency <= 8, got ${peak}`);
  assert.equal(totalCalls, N);
  assert.ok(
    !queriedPaths.includes("conf/settings.toml"),
    "Unsupported language skipped before outline call",
  );
  assert.ok(
    !queriedPaths.includes("pnpm-lock.yaml"),
    "Generated lockfile skipped before outline call",
  );
  assert.equal(map.size, N);
  assert.deepEqual(map.get("src/mod2/file42.ts"), { oldOutline: null, newOutline: null });
  assert.ok(map.get("src/mod0/file0.ts")?.oldOutline !== null);
  assert.ok(map.get("src/mod0/file0.ts")?.newOutline !== null);

  // A transient outline failure must reject the whole map. If it were swallowed
  // into a null pair, MoveService would cache a move result computed without
  // outlines as complete (see F1 for the service-level cache assertion).
  const transient = createOutlinesForMoves({
    nameStatus: async () => changes.slice(0, 12),
    outline: async () => {
      throw new OutlineUnavailableError("simulated transient outline failure");
    },
  });
  await assert.rejects(
    () => transient("/repo", "base", "head"),
    /simulated transient outline failure/,
  );

  // When nameStatus returns null (git failure), createOutlinesForMoves must reject
  // rather than treating null as an empty diff.
  const nameStatusNull = createOutlinesForMoves({
    nameStatus: async () => null,
    outline: async () => [],
  });
  await assert.rejects(
    () => nameStatusNull("/repo", "base", "head"),
    /Failed to read git name-status/,
  );

  // A successful empty diff returns an empty outline map without error.
  const nameStatusEmpty = createOutlinesForMoves({
    nameStatus: async () => [],
    outline: async () => [],
  });
  const emptyMap = await nameStatusEmpty("/repo", "base", "head");
  assert.equal(emptyMap.size, 0);
});

void test("parseCatFileBatchOutput and loadCandidateBlobLines enforce size caps, handle missing/ambiguous headers without dropping later entries, and respect timeout", async () => {
  const sha1 = "1111111111111111111111111111111111111111";
  const sha2 = "2222222222222222222222222222222222222222";
  const sha4 = "4444444444444444444444444444444444444444";

  const body1 = "line1\nline2\n";
  const body2 = "x".repeat(200) + "\n";
  const body4 = "keptA\nkeptB\n";

  const rawBatch = Buffer.concat([
    Buffer.from(`${sha1} blob ${Buffer.byteLength(body1)}\n${body1}\n`),
    Buffer.from(`base:missing.ts missing\n`),
    Buffer.from(`shortsha ambiguous\n`),
    Buffer.from(`${sha2} blob ${Buffer.byteLength(body2)}\n${body2}\n`),
    Buffer.from(`${sha4} blob ${Buffer.byteLength(body4)}\n${body4}\n`),
  ]);

  const parsed = parseCatFileBatchOutput(
    rawBatch,
    [
      { key: "k1" },
      { key: "k-missing" },
      { key: "k-ambiguous" },
      { key: "k-oversize" },
      { key: "k4" },
    ],
    { maxBlobBytes: 100, maxTotalBytes: 500 },
  );

  assert.deepEqual(parsed.get("k1"), ["line1", "line2"]);
  assert.equal(parsed.has("k-missing"), false);
  assert.equal(parsed.has("k-ambiguous"), false);
  assert.equal(parsed.has("k-oversize"), false, "Oversize blob skipped");
  assert.deepEqual(
    parsed.get("k4"),
    ["keptA", "keptB"],
    "Entry after missing/ambiguous/oversize still parsed",
  );

  // Timeout / error resilience in loadCandidateBlobLines
  const diffFiles = parseDiff(`diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,1 @@
-function foo() {}
-function bar() {}
 context
`);
  const inputOutlines = new Map<string, FileOutlinePair>([
    ["src/a.ts", { oldOutline: makeOutline([makeSym("foo", 1, 2)]), newOutline: null }],
  ]);
  // A timed-out cat-file read must reject: the worker's error response keeps
  // MoveService from caching a result whose blob lines were never loaded.
  await assert.rejects(
    () =>
      loadCandidateBlobLines("/repo", "base", "head", diffFiles, inputOutlines, {
        timeoutMs: 10,
        gitRaw: async (_args, opts) =>
          new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => reject(opts.signal?.reason));
          }),
      }),
    /cat-file timed out/i,
  );

  // Non-zero exit status from git cat-file must reject so MoveService does not cache
  // an incomplete result as complete.
  await assert.rejects(
    () =>
      loadCandidateBlobLines("/repo", "base", "head", diffFiles, inputOutlines, {
        timeoutMs: 10,
        gitRaw: async () => ({
          status: 1,
          stdout: Buffer.alloc(0),
          stderr: "fatal: git cat-file failed",
        }),
      }),
    /git cat-file failed with status 1/i,
  );

  // A non-timeout git exception (e.g. EAGAIN or spawn failure) must reject as well.
  await assert.rejects(
    () =>
      loadCandidateBlobLines("/repo", "base", "head", diffFiles, inputOutlines, {
        timeoutMs: 10,
        gitRaw: async () => {
          throw new Error("EAGAIN: resource temporarily unavailable");
        },
      }),
    /EAGAIN/i,
  );
});

void test("MoveService without outlinesFor does not share cache keys with a service that has outlinesFor", async (t: TestContext) => {
  const cacheRoot = tmpDir(t, "purr-f3-cache-");
  const repoDir = tmpDir(t, "purr-f3-repo-");

  shell(repoDir, "git init -q -b main");
  writeFileSync(
    join(repoDir, "a.ts"),
    `export function fnA(x: number): number {\n  const y = x + 1;\n  return y * 2;\n}\n`,
  );
  shell(repoDir, "git add -A && git -c user.email=t@t -c user.name=t commit -qm 'base'");
  const baseRev = shell(repoDir, "git rev-parse HEAD").trim();

  writeFileSync(
    join(repoDir, "b.ts"),
    `export function fnA(x: number): number {\n  const y = x + 1;\n  return y * 2;\n}\n`,
  );
  writeFileSync(join(repoDir, "a.ts"), `export const keep = 1;\n`);
  shell(repoDir, "git add -A && git -c user.email=t@t -c user.name=t commit -qm 'head'");
  const headRev = shell(repoDir, "git rev-parse HEAD").trim();

  const prevCache = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = cacheRoot;
  t.after(() => {
    if (prevCache === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = prevCache;
  });

  const svcNoOutlines = new MoveService({ scope: createDisposerScope() });
  t.after(() => svcNoOutlines.terminate());

  await svcNoOutlines.enqueueHistorical({ repoDir, baseRev, headRev });
  await svcNoOutlines.historicalIdle();

  assert.ok((await svcNoOutlines.peek({ repoDir, baseRev, headRev })) !== null);

  // A service WITH outlinesFor must NOT hit the cache entry written by svcNoOutlines
  const svcWithOutlines = new MoveService({
    scope: createDisposerScope(),
    outlinesFor: async () => new Map(),
  });
  t.after(() => svcWithOutlines.terminate());

  assert.equal(await svcWithOutlines.peek({ repoDir, baseRev, headRev }), null);
});

void test("parseDiff always numbers context rows, and unnumbered or one-sided context rows in hand-built DiffFiles advance safely", () => {
  const parsed = parseDiff(`diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,4 +20,4 @@
 context one
-del line
+add line
 context two
`);
  const hunk = parsed[0]!.hunks[0]!;
  assert.equal(hunk.lines[0]!.type, "context");
  assert.equal(hunk.lines[0]!.oldNumber, 10);
  assert.equal(hunk.lines[0]!.newNumber, 20);
  assert.equal(hunk.lines[3]!.type, "context");
  assert.equal(hunk.lines[3]!.oldNumber, 12);
  assert.equal(hunk.lines[3]!.newNumber, 22);

  // Hand-built DiffFile with null line numbers on context/del/add rows
  const manualFiles: DiffFile[] = [
    {
      oldPath: "src/old.ts",
      path: "src/old.ts",
      oldBlob: null,
      newBlob: null,
      status: "modified",
      binary: false,
      displayPath: "src/old.ts",
      additions: 0,
      deletions: 3,
      hunks: [
        {
          header: "@@ -5,5 +5,2 @@",
          oldStart: 5,
          newStart: 5,
          lines: [
            { type: "context", oldNumber: null, newNumber: null, text: "const keep = 1;" },
            {
              type: "del",
              oldNumber: null,
              newNumber: null,
              text: "export function movedFn(x: number): number {",
            },
            { type: "context", oldNumber: null, newNumber: null, text: "  const step = x * 2;" },
            { type: "del", oldNumber: null, newNumber: null, text: "  return step + 1;" },
            { type: "del", oldNumber: null, newNumber: null, text: "}" },
          ],
        },
      ],
    },
    {
      oldPath: null,
      path: "src/new.ts",
      oldBlob: null,
      newBlob: null,
      status: "added",
      binary: false,
      displayPath: "src/new.ts",
      additions: 4,
      deletions: 0,
      hunks: [
        {
          header: "@@ -0,0 +1,4 @@",
          oldStart: 0,
          newStart: 1,
          lines: [
            {
              type: "add",
              oldNumber: null,
              newNumber: null,
              text: "export function movedFn(x: number): number {",
            },
            { type: "add", oldNumber: null, newNumber: null, text: "  const step = x * 2;" },
            { type: "add", oldNumber: null, newNumber: null, text: "  return step + 1;" },
            { type: "add", oldNumber: null, newNumber: null, text: "}" },
          ],
        },
      ],
    },
  ];

  const outlines = new Map<string, FileOutlinePair>([
    [
      "src/old.ts",
      { oldOutline: makeOutline([makeSym("movedFn", 6, 9)]), newOutline: makeOutline([]) },
    ],
    ["src/new.ts", { oldOutline: null, newOutline: makeOutline([makeSym("movedFn", 1, 4)]) }],
  ]);

  const res = detectMoves(manualFiles, undefined, undefined, outlines);
  assert.equal(res.moves.length, 1);
  assert.deepEqual(res.moves[0]!.source, { path: "src/old.ts", startLine: 6, endLine: 9 });
  assert.deepEqual(res.moves[0]!.target, { path: "src/new.ts", startLine: 1, endLine: 4 });
});

void test("removed one-line field in a.ts and added similar one-line field in b.ts produce 0 symbol moves", () => {
  const diff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,5 +1,4 @@
 export class HttpClient {
-  private readonly retries: number = 3;
   private readonly baseUrl: string = "https://api.example.com";
 }
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,4 +1,5 @@
 export class RpcClient {
+  private readonly limit: number = 3;
   private readonly endpoint: string = "https://rpc.example.com";
 }
`;
  const files = parseDiff(diff);
  const outlines = new Map<string, FileOutlinePair>([
    [
      "src/a.ts",
      {
        oldOutline: makeOutline([
          makeSym("HttpClient", 1, 4, "class", [
            makeSym("retries", 2, 2, "field"),
            makeSym("baseUrl", 3, 3, "field"),
          ]),
        ]),
        newOutline: makeOutline([
          makeSym("HttpClient", 1, 3, "class", [makeSym("baseUrl", 2, 2, "field")]),
        ]),
      },
    ],
    [
      "src/b.ts",
      {
        oldOutline: makeOutline([
          makeSym("RpcClient", 1, 3, "class", [makeSym("endpoint", 2, 2, "field")]),
        ]),
        newOutline: makeOutline([
          makeSym("RpcClient", 1, 4, "class", [
            makeSym("limit", 2, 2, "field"),
            makeSym("endpoint", 3, 3, "field"),
          ]),
        ]),
      },
    ],
  ]);

  const result = detectMoves(files, PHASE_B_OPTIONS, undefined, outlines);
  assert.equal(result.moves.length, 0);

  // Even a multi-line field with >= 12 tokens is never a symbol-move candidate on its own
  assert.equal(isEligibleSymbolMoveCandidate(makeSym("defaults", 2, 6, "field")), false);
  assert.equal(
    SYMBOL_MOVE_CANDIDATE_KINDS.includes("field"),
    false,
    "field must not be a standalone symbol-move candidate kind",
  );
});

void test("removed enum member and added enum member across files produce 0 symbol moves", () => {
  const diff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,5 +1,4 @@
 export enum JobStatus {
-  Idle = "pending", // initial state before scheduling
   Running = "running",
   Done = "done",
 }
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,4 +1,5 @@
 export enum WorkerPhase {
+  Ready = "pending", // initial state before scheduling
   Active = "active",
   Stopped = "stopped",
 }
`;
  const files = parseDiff(diff);
  const outlines = new Map<string, FileOutlinePair>([
    [
      "src/a.ts",
      {
        oldOutline: makeOutline([
          makeSym("JobStatus", 1, 5, "enum", [
            makeSym("Idle", 2, 2, "enumMember"),
            makeSym("Running", 3, 3, "enumMember"),
            makeSym("Done", 4, 4, "enumMember"),
          ]),
        ]),
        newOutline: makeOutline([
          makeSym("JobStatus", 1, 4, "enum", [
            makeSym("Running", 2, 2, "enumMember"),
            makeSym("Done", 3, 3, "enumMember"),
          ]),
        ]),
      },
    ],
    [
      "src/b.ts",
      {
        oldOutline: makeOutline([
          makeSym("WorkerPhase", 1, 4, "enum", [
            makeSym("Active", 2, 2, "enumMember"),
            makeSym("Stopped", 3, 3, "enumMember"),
          ]),
        ]),
        newOutline: makeOutline([
          makeSym("WorkerPhase", 1, 5, "enum", [
            makeSym("Ready", 2, 2, "enumMember"),
            makeSym("Active", 3, 3, "enumMember"),
            makeSym("Stopped", 4, 4, "enumMember"),
          ]),
        ]),
      },
    ],
  ]);

  const result = detectMoves(files, PHASE_B_OPTIONS, undefined, outlines);
  assert.equal(result.moves.length, 0);
  assert.equal(isEligibleSymbolMoveCandidate(makeSym("Idle", 2, 4, "enumMember")), false);
  assert.equal(
    SYMBOL_MOVE_CANDIDATE_KINDS.includes("enumMember"),
    false,
    "enumMember must not be a standalone symbol-move candidate kind",
  );
});

void test("a moved class with fields and constructor parameter properties emits one move for the class and none for fields", () => {
  const diff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,14 +1,1 @@
-export class RetryClient {
-  private readonly retries: number = 3;
-  private readonly timeoutMs: number = 5_000;
-  private readonly jitterRatio: number = 0.2;
-
-  constructor(private readonly endpoint: string) {}
-
-  execute(payload: string): string {
-    const trimmed = payload.trim();
-    return \`\${this.endpoint}:\${trimmed}:\${this.retries}\`;
-  }
-}
-
 export const keepInA = true;
diff --git a/src/b.ts b/src/b.ts
new file mode 100644
--- /dev/null
+++ b/src/b.ts
@@ -0,0 +1,12 @@
+export class RetryClient {
+  private readonly retries: number = 5;
+  private readonly timeoutMs: number = 5_000;
+  private readonly jitterRatio: number = 0.2;
+
+  constructor(private readonly endpoint: string) {}
+
+  execute(payload: string): string {
+    const trimmed = payload.trim();
+    return \`\${this.endpoint}:\${trimmed}:\${this.retries}\`;
+  }
+}
`;
  const files = parseDiff(diff);
  const classOutline = (blob: string): ServerBlobOutline =>
    makeOutline(
      [
        makeSym("RetryClient", 1, 12, "class", [
          makeSym("retries", 2, 2, "field"),
          makeSym("timeoutMs", 3, 3, "field"),
          makeSym("jitterRatio", 4, 4, "field"),
          makeSym("constructor", 6, 6, "method", [makeSym("endpoint", 6, 6, "field")]),
          makeSym("execute", 8, 11, "method"),
        ]),
      ],
      blob,
    );

  const outlines = new Map<string, FileOutlinePair>([
    [
      "src/a.ts",
      {
        oldOutline: classOutline("old-a"),
        newOutline: makeOutline([makeSym("keepInA", 1, 1, "constant")], "new-a"),
      },
    ],
    [
      "src/b.ts",
      {
        oldOutline: null,
        newOutline: classOutline("new-b"),
      },
    ],
  ]);

  const result = detectMoves(files, PHASE_B_OPTIONS, undefined, outlines);
  assert.equal(result.moves.length, 1);
  assert.deepEqual(result.moves[0]!.source, { path: "src/a.ts", startLine: 1, endLine: 12 });
  assert.deepEqual(result.moves[0]!.target, { path: "src/b.ts", startLine: 1, endLine: 12 });
  assert.equal(result.moves[0]!.kind, "edited");
  assert.deepEqual(result.moves[0]!.symbol, {
    kind: "class",
    oldName: "RetryClient",
    newName: "RetryClient",
    changes: ["body"],
  });
  assert.equal(
    result.moves.some((m) => m.symbol?.kind === "field"),
    false,
    "No move may be emitted for any class field or parameter property",
  );
});

void test("a moved multi-line config const emits one move while short constants and tiny one-liners do not become symbol moves", () => {
  // 1. Multi-line config constant (>= 3 lines and >= 12 tokens) moved across files -> 1 symbol move
  const configDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,8 +1,1 @@
-export const DEFAULT_RETRY_CONFIG = {
-  maxAttempts: 3,
-  baseDelayMs: 250,
-  maxDelayMs: 10_000,
-  jitterRatio: 0.2,
-};
-
 export const keepA = 1;
diff --git a/src/b.ts b/src/b.ts
new file mode 100644
--- /dev/null
+++ b/src/b.ts
@@ -0,0 +1,6 @@
+export const DEFAULT_RETRY_CONFIG = {
+  maxAttempts: 5,
+  baseDelayMs: 250,
+  maxDelayMs: 10_000,
+  jitterRatio: 0.2,
+};
`;
  const configFiles = parseDiff(configDiff);
  const configOutlines = new Map<string, FileOutlinePair>([
    [
      "src/a.ts",
      {
        oldOutline: makeOutline([
          makeSym("DEFAULT_RETRY_CONFIG", 1, 6, "constant"),
          makeSym("keepA", 8, 8, "constant"),
        ]),
        newOutline: makeOutline([makeSym("keepA", 1, 1, "constant")]),
      },
    ],
    [
      "src/b.ts",
      {
        oldOutline: null,
        newOutline: makeOutline([makeSym("DEFAULT_RETRY_CONFIG", 1, 6, "constant")]),
      },
    ],
  ]);

  const configResult = detectMoves(configFiles, PHASE_B_OPTIONS, undefined, configOutlines);
  assert.equal(configResult.moves.length, 1);
  assert.deepEqual(configResult.moves[0]!.source, { path: "src/a.ts", startLine: 1, endLine: 6 });
  assert.deepEqual(configResult.moves[0]!.target, { path: "src/b.ts", startLine: 1, endLine: 6 });
  assert.equal(configResult.moves[0]!.kind, "edited");
  assert.deepEqual(configResult.moves[0]!.symbol, {
    kind: "constant",
    oldName: "DEFAULT_RETRY_CONFIG",
    newName: "DEFAULT_RETRY_CONFIG",
    changes: ["body"],
  });

  // 2. 2-line constants with >= 12 tokens sit above the floor and pair on rename, while
  // 1-line declarations (< SYMBOL_MOVE_MIN_LINES) or multi-line symbols with < SYMBOL_MOVE_MIN_TOKENS do not
  assert.equal(SYMBOL_MOVE_MIN_LINES, 2);
  assert.equal(SYMBOL_MOVE_MIN_TOKENS, 12);

  const shortDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,2 +10,1 @@
-export const MAX_RETRIES: number = 3;
 export const anchor1 = true;
@@ -20,3 +19,1 @@
-export const TWO_LINE_LIMITS: Record<string, number> =
-  { retries: 3, timeoutMs: 5_000, backoffMs: 250 };
 export const anchor2 = true;
@@ -30,2 +27,1 @@
-export const toKey = (ns: string, id: string): string => \`\${ns}:\${id.trim()}\`;
 export const anchor3 = true;
@@ -40,3 +36,1 @@
-export type UserId =
-  string;
 export const anchor4 = true;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -10,1 +10,2 @@
 export const other1 = true;
+export const MAX_LIMIT: number = 3;
@@ -20,1 +21,3 @@
 export const other2 = true;
+export const TWO_LINE_BOUNDS: Record<string, number> =
+  { retries: 3, timeoutMs: 5_000, backoffMs: 250 };
@@ -30,1 +33,2 @@
 export const other3 = true;
+export const makeKey = (ns: string, id: string): string => \`\${ns}:\${id.trim()}\`;
@@ -40,1 +44,3 @@
 export const other4 = true;
+export type TeamId =
+  string;
`;
  const shortFiles = parseDiff(shortDiff);
  const shortOutlines = new Map<string, FileOutlinePair>([
    [
      "src/a.ts",
      {
        oldOutline: makeOutline([
          makeSym("MAX_RETRIES", 10, 10, "constant"),
          makeSym("TWO_LINE_LIMITS", 20, 21, "constant"),
          makeSym("toKey", 30, 30, "function"),
          makeSym("UserId", 40, 41, "type"),
        ]),
        newOutline: makeOutline([]),
      },
    ],
    [
      "src/b.ts",
      {
        oldOutline: makeOutline([]),
        newOutline: makeOutline([
          makeSym("MAX_LIMIT", 11, 11, "constant"),
          makeSym("TWO_LINE_BOUNDS", 22, 23, "constant"),
          makeSym("makeKey", 34, 34, "function"),
          makeSym("TeamId", 45, 46, "type"),
        ]),
      },
    ],
  ]);

  const shortResult = detectMoves(shortFiles, PHASE_B_OPTIONS, undefined, shortOutlines);
  assert.equal(shortResult.moves.length, 1);
  assert.deepEqual(shortResult.moves[0]!.source, { path: "src/a.ts", startLine: 20, endLine: 21 });
  assert.deepEqual(shortResult.moves[0]!.target, { path: "src/b.ts", startLine: 22, endLine: 23 });
  assert.equal(shortResult.moves[0]!.kind, "edited");
  assert.deepEqual(shortResult.moves[0]!.symbol, {
    kind: "constant",
    oldName: "TWO_LINE_LIMITS",
    newName: "TWO_LINE_BOUNDS",
    changes: ["renamed"],
  });
});

void test("below-floor identity moves: SOME_THRESHOLD moved alone, export prefix dropped, value-changed rejection, ambiguity rejection, different-name rejection, and non-candidate Status.Active enumMember rejection", () => {
  // 1. SOME_THRESHOLD moved alone from a.ts to b.ts -> 1 exact symbol move
  const soloConstDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,2 @@
 export const KEEP_A = true;
-export const SOME_THRESHOLD = 1_000;
 export const TAIL_A = false;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,2 +1,3 @@
 export const KEEP_B = true;
+export const SOME_THRESHOLD = 1_000;
 export const TAIL_B = false;
`;
  const soloConstOutlines = new Map<string, FileOutlinePair>([
    [
      "src/a.ts",
      {
        oldOutline: makeOutline([
          makeSym("KEEP_A", 1, 1, "constant"),
          makeSym("SOME_THRESHOLD", 2, 2, "constant"),
          makeSym("TAIL_A", 3, 3, "constant"),
        ]),
        newOutline: makeOutline([
          makeSym("KEEP_A", 1, 1, "constant"),
          makeSym("TAIL_A", 2, 2, "constant"),
        ]),
      },
    ],
    [
      "src/b.ts",
      {
        oldOutline: makeOutline([
          makeSym("KEEP_B", 1, 1, "constant"),
          makeSym("TAIL_B", 2, 2, "constant"),
        ]),
        newOutline: makeOutline([
          makeSym("KEEP_B", 1, 1, "constant"),
          makeSym("SOME_THRESHOLD", 2, 2, "constant"),
          makeSym("TAIL_B", 3, 3, "constant"),
        ]),
      },
    ],
  ]);

  const soloConstRes = detectMoves(
    parseDiff(soloConstDiff),
    PHASE_B_OPTIONS,
    undefined,
    soloConstOutlines,
  );
  assert.equal(soloConstRes.moves.length, 1);
  assert.deepEqual(soloConstRes.moves[0]!.source, { path: "src/a.ts", startLine: 2, endLine: 2 });
  assert.deepEqual(soloConstRes.moves[0]!.target, { path: "src/b.ts", startLine: 2, endLine: 2 });
  assert.equal(soloConstRes.moves[0]!.kind, "exact");
  assert.deepEqual(soloConstRes.moves[0]!.symbol, {
    kind: "constant",
    oldName: "SOME_THRESHOLD",
    newName: "SOME_THRESHOLD",
    changes: [],
  });

  // 2. Same name (SOME_THRESHOLD), but value changed (1_000 -> 2_000) -> 0 moves
  const valueChangedDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = true;
-export const SOME_THRESHOLD = 1_000;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = true;
+export const SOME_THRESHOLD = 2_000;
`;
  const valueChangedRes = detectMoves(
    parseDiff(valueChangedDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("SOME_THRESHOLD", 2, 2, "constant"),
          ]),
          newOutline: makeOutline([makeSym("KEEP_A", 1, 1, "constant")]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([makeSym("KEEP_B", 1, 1, "constant")]),
          newOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("SOME_THRESHOLD", 2, 2, "constant"),
          ]),
        },
      ],
    ]),
  );
  assert.equal(valueChangedRes.moves.length, 0);

  // 3. Same name removed from two files (ambiguous) -> 0 moves
  const ambiguousDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = true;
-export const SOME_THRESHOLD = 1_000;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,2 +1,1 @@
 export const KEEP_B = true;
-export const SOME_THRESHOLD = 1_000;
diff --git a/src/c.ts b/src/c.ts
--- a/src/c.ts
+++ b/src/c.ts
@@ -1,1 +1,2 @@
 export const KEEP_C = true;
+export const SOME_THRESHOLD = 1_000;
`;
  const ambiguousRes = detectMoves(
    parseDiff(ambiguousDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("SOME_THRESHOLD", 2, 2, "constant"),
          ]),
          newOutline: makeOutline([makeSym("KEEP_A", 1, 1, "constant")]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("SOME_THRESHOLD", 2, 2, "constant"),
          ]),
          newOutline: makeOutline([makeSym("KEEP_B", 1, 1, "constant")]),
        },
      ],
      [
        "src/c.ts",
        {
          oldOutline: makeOutline([makeSym("KEEP_C", 1, 1, "constant")]),
          newOutline: makeOutline([
            makeSym("KEEP_C", 1, 1, "constant"),
            makeSym("SOME_THRESHOLD", 2, 2, "constant"),
          ]),
        },
      ],
    ]),
  );
  assert.equal(ambiguousRes.moves.length, 0);

  // 4. Two different one-line constants with identical text but different names -> 0 moves
  const diffNamesSameTextDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = true;
-export const { ALPHA, BETA } = SHARED_DEFAULTS;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = true;
+export const { ALPHA, BETA } = SHARED_DEFAULTS;
`;
  const diffNamesSameTextRes = detectMoves(
    parseDiff(diffNamesSameTextDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("ALPHA", 2, 2, "constant"),
          ]),
          newOutline: makeOutline([makeSym("KEEP_A", 1, 1, "constant")]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([makeSym("KEEP_B", 1, 1, "constant")]),
          newOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("BETA", 2, 2, "constant"),
          ]),
        },
      ],
    ]),
  );
  assert.equal(diffNamesSameTextRes.moves.length, 0);

  // 5. Enum member `Status.Active` moved to a same-named enum in another file -> 0 moves
  // (members below the floor are not module-scope and never pair by identity)
  const enumMemberMoveDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,3 @@
 export enum Status {
-  Active = "active",
   Idle = "idle",
 }
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,3 +1,4 @@
 export enum Status {
+  Active = "active",
   Stopped = "stopped",
 }
`;
  const enumMemberMoveRes = detectMoves(
    parseDiff(enumMemberMoveDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("Status", 1, 4, "enum", [
              makeSym("Active", 2, 2, "enumMember"),
              makeSym("Idle", 3, 3, "enumMember"),
            ]),
          ]),
          newOutline: makeOutline([
            makeSym("Status", 1, 3, "enum", [makeSym("Idle", 2, 2, "enumMember")]),
          ]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([
            makeSym("Status", 1, 3, "enum", [makeSym("Stopped", 2, 2, "enumMember")]),
          ]),
          newOutline: makeOutline([
            makeSym("Status", 1, 4, "enum", [
              makeSym("Active", 2, 2, "enumMember"),
              makeSym("Stopped", 3, 3, "enumMember"),
            ]),
          ]),
        },
      ],
    ]),
  );
  assert.equal(enumMemberMoveRes.moves.length, 0);

  // 6. `export const X` -> `const X` (export dropped) pairs with kind "edited" (never "exact")
  const exportDroppedDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = true;
-export const SOME_THRESHOLD = 1_000;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = true;
+const SOME_THRESHOLD = 1_000;
`;
  const exportDroppedRes = detectMoves(
    parseDiff(exportDroppedDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("SOME_THRESHOLD", 2, 2, "constant", [], 2, [
              { startLine: 2, startColumn: 0, endLine: 2, endColumn: 6 },
            ]),
          ]),
          newOutline: makeOutline([makeSym("KEEP_A", 1, 1, "constant")]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([makeSym("KEEP_B", 1, 1, "constant")]),
          newOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("SOME_THRESHOLD", 2, 2, "constant"),
          ]),
        },
      ],
    ]),
  );
  assert.equal(exportDroppedRes.moves.length, 1);
  assert.equal(exportDroppedRes.moves[0]!.kind, "edited");
  assert.deepEqual(exportDroppedRes.moves[0]!.symbol, {
    kind: "constant",
    oldName: "SOME_THRESHOLD",
    newName: "SOME_THRESHOLD",
    changes: ["signature"],
  });

  // 7. Lines with multiple outline bindings (`export const A = 1000, B = 2000;`) are rejected by
  // the single-binding-per-range check (both when all bindings move and when only part of the line's
  // bindings move while `B` stays matched in both files)
  const multiBindingDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = true;
-export const A = 1000, B = 2000;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = true;
+export const A = 1000, B = 2000;
`;
  const multiBindingRes = detectMoves(
    parseDiff(multiBindingDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("A", 2, 2, "constant"),
            makeSym("B", 2, 2, "constant"),
          ]),
          newOutline: makeOutline([makeSym("KEEP_A", 1, 1, "constant")]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([makeSym("KEEP_B", 1, 1, "constant")]),
          newOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("A", 2, 2, "constant"),
            makeSym("B", 2, 2, "constant"),
          ]),
        },
      ],
    ]),
  );
  assert.equal(multiBindingRes.moves.length, 0);

  // Partial multi-binding line repro: `export const A = 1000, B = 2000;` -> `export const B = 2000;`
  // in a.ts and `export const B = 2000;` -> `export const A = 1000, B = 2000;` in b.ts (B stays in
  // both files so correspond() matches B; only A is unmatched, but the line holds two bindings) -> 0 moves
  const partialLineBindingDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,2 @@
 export const KEEP_A = true;
-export const A = 1000, B = 2000;
+export const B = 2000;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,2 +1,2 @@
 export const KEEP_B = true;
-export const B = 2000;
+export const A = 1000, B = 2000;
`;
  const partialLineBindingRes = detectMoves(
    parseDiff(partialLineBindingDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("A", 2, 2, "constant"),
            makeSym("B", 2, 2, "constant"),
          ]),
          newOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("B", 2, 2, "constant"),
          ]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("B", 2, 2, "constant"),
          ]),
          newOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("A", 2, 2, "constant"),
            makeSym("B", 2, 2, "constant"),
          ]),
        },
      ],
    ]),
  );
  assert.equal(partialLineBindingRes.moves.length, 0);

  // Ambiguous source across a multi-binding line and a single-binding line:
  // a.ts removes `A` from `export const A = 1000, B = 2000;`, c.ts removes `export const A = 1000;`,
  // and b.ts adds `export const A = 1000;`. Two removed `A` bindings make the source ambiguous -> 0 moves.
  const multiBindingAmbiguousDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,2 @@
 export const KEEP_A = true;
-export const A = 1000, B = 2000;
+export const B = 2000;
diff --git a/src/c.ts b/src/c.ts
--- a/src/c.ts
+++ b/src/c.ts
@@ -1,2 +1,1 @@
 export const KEEP_C = true;
-export const A = 1000;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = true;
+export const A = 1000;
`;
  const multiBindingAmbiguousRes = detectMoves(
    parseDiff(multiBindingAmbiguousDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("A", 2, 2, "constant"),
            makeSym("B", 2, 2, "constant"),
          ]),
          newOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("B", 2, 2, "constant"),
          ]),
        },
      ],
      [
        "src/c.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_C", 1, 1, "constant"),
            makeSym("A", 2, 2, "constant"),
          ]),
          newOutline: makeOutline([makeSym("KEEP_C", 1, 1, "constant")]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([makeSym("KEEP_B", 1, 1, "constant")]),
          newOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("A", 2, 2, "constant"),
          ]),
        },
      ],
    ]),
  );
  assert.equal(multiBindingAmbiguousRes.moves.length, 0);

  // 8. Three adjacent one-line constants moved together stay ONE 3-line block move as on main
  const threeAdjacentDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,5 +1,2 @@
 export const KEEP_A = true;
-export const CONST_ONE = 100;
-export const CONST_TWO = 200;
-export const CONST_THREE = 300;
 export const TAIL_A = false;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,2 +1,5 @@
 export const KEEP_B = true;
+export const CONST_ONE = 100;
+export const CONST_TWO = 200;
+export const CONST_THREE = 300;
 export const TAIL_B = false;
`;
  const threeAdjacentFiles = parseDiff(threeAdjacentDiff);
  const threeAdjacentLineOnly = detectMoves(threeAdjacentFiles, PHASE_B_OPTIONS);
  const threeAdjacentWithOutlines = detectMoves(
    threeAdjacentFiles,
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("CONST_ONE", 2, 2, "constant"),
            makeSym("CONST_TWO", 3, 3, "constant"),
            makeSym("CONST_THREE", 4, 4, "constant"),
            makeSym("TAIL_A", 5, 5, "constant"),
          ]),
          newOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("TAIL_A", 2, 2, "constant"),
          ]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("TAIL_B", 2, 2, "constant"),
          ]),
          newOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("CONST_ONE", 2, 2, "constant"),
            makeSym("CONST_TWO", 3, 3, "constant"),
            makeSym("CONST_THREE", 4, 4, "constant"),
            makeSym("TAIL_B", 5, 5, "constant"),
          ]),
        },
      ],
    ]),
  );
  assert.equal(threeAdjacentWithOutlines.moves.length, 1);
  assert.deepEqual(threeAdjacentWithOutlines, threeAdjacentLineOnly);
});

void test("since-review ignores a below-floor constant move when `export` was dropped (`kind: edited`), while reporting an exact one", async (t: TestContext) => {
  const prevCache = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = tmpDir(t, "purr-small-const-since-cache-");
  t.after(() => {
    if (prevCache === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = prevCache;
  });

  const repo = initRepo(t, "repo-small-since-");
  writeFileSync(join(repo, "a.ts"), "export const KEEP_A = true;\n");
  writeFileSync(join(repo, "b.ts"), "export const KEEP_B = true;\n");
  shell(repo, "git add -A && git commit -qm 'base'");
  const baseOid = shell(repo, "git rev-parse HEAD").trim();

  writeFileSync(
    join(repo, "a.ts"),
    "export const KEEP_A = true;\nexport const DROPPED_EXPORT = 1_000;\n",
  );
  shell(repo, "git add -A && git commit -qm 'c1'");
  const c1Oid = shell(repo, "git rev-parse HEAD").trim();
  const c1BlobA = blobAt(repo, c1Oid, "a.ts");

  writeFileSync(join(repo, "a.ts"), "export const KEEP_A = true;\n");
  writeFileSync(join(repo, "b.ts"), "export const KEEP_B = true;\nconst DROPPED_EXPORT = 1_000;\n");
  shell(repo, "git add -A && git commit -qm 'c2'");
  const c2Oid = shell(repo, "git rev-parse HEAD").trim();

  const moveService = new MoveService({
    scope: createDisposerScope(),
    outlinesFor: async () =>
      new Map<string, FileOutlinePair>([
        [
          "a.ts",
          {
            oldOutline: makeOutline([
              makeSym("KEEP_A", 1, 1, "constant"),
              makeSym("DROPPED_EXPORT", 2, 2, "constant", [], 2, [
                { startLine: 2, startColumn: 0, endLine: 2, endColumn: 6 },
              ]),
            ]),
            newOutline: makeOutline([makeSym("KEEP_A", 1, 1, "constant")]),
          },
        ],
        [
          "b.ts",
          {
            oldOutline: makeOutline([makeSym("KEEP_B", 1, 1, "constant")]),
            newOutline: makeOutline([
              makeSym("KEEP_B", 1, 1, "constant"),
              makeSym("DROPPED_EXPORT", 2, 2, "constant"),
            ]),
          },
        ],
      ]),
  });
  t.after(() => moveService.terminate());

  const session = sessionFor(repo, [baseOid, c1Oid, c2Oid], {
    collapsed: [],
    notes: [],
    marks: [
      {
        id: "m-dropped-export",
        path: "a.ts",
        markedAt: c1Oid,
        identityAt: c1Oid,
        oldBlob: "absent",
        newBlob: c1BlobA,
        newRange: [2, 2],
        oldRange: null,
      },
    ],
    acks: [],
    names: [],
  });

  await movedSinceReview(session, moveService);
  await moveService.historicalIdle();
  const finalPayload = await movedSinceReview(session, moveService);
  assert.equal(finalPayload.pending, false);
  assert.equal(
    finalPayload.moves.length,
    0,
    "Changed declaration (export dropped) must not become a moved-unchanged since-review witness",
  );
});

void test("equal-span parent/child depth tie-break prefers the outer container over an inner child", () => {
  // Outer namespace (OldGroup -> NewGroup, 1..5) and inner function (recordSample, 1..5)
  // have the exact same line span (1..5 on both sides) and equal token similarity.
  // Because recordSample keeps its name (nameEqual: true) while OldGroup -> NewGroup is renamed
  // (nameEqual: false), fuzzyMatches pushes recordSample into `paired` before the namespace.
  // Without the depth tie-break in paired.sort, stable sort keeps recordSample first, which
  // claims lines 1..5 in acceptedOldRanges and suppresses the outer namespace move.
  const diff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,6 +1,1 @@
-export namespace OldGroup { export function recordSample(bucket: string, value: number): string {
-  const normalized = bucket.trim().toLowerCase();
-  const tagged = \`sample:\${normalized}:\${value}\`;
-  return tagged;
-} }
 export const keepA = true;
diff --git a/src/b.ts b/src/b.ts
new file mode 100644
--- /dev/null
+++ b/src/b.ts
@@ -0,0 +1,5 @@
+export namespace NewGroup { export function recordSample(bucket: string, value: number): string {
+  const normalized = bucket.trim().toLowerCase();
+  const tagged = \`sample:\${normalized}:\${value}\`;
+  return tagged;
+} }
`;
  const files = parseDiff(diff);
  const outlines = new Map<string, FileOutlinePair>([
    [
      "src/a.ts",
      {
        oldOutline: makeOutline([
          makeSym("OldGroup", 1, 5, "namespace", [makeSym("recordSample", 1, 5, "function")]),
        ]),
        newOutline: makeOutline([makeSym("keepA", 1, 1, "constant")]),
      },
    ],
    [
      "src/b.ts",
      {
        oldOutline: null,
        newOutline: makeOutline([
          makeSym("NewGroup", 1, 5, "namespace", [makeSym("recordSample", 1, 5, "function")]),
        ]),
      },
    ],
  ]);

  const result = detectMoves(files, PHASE_B_OPTIONS, undefined, outlines);
  assert.equal(result.moves.length, 1);
  assert.deepEqual(result.moves[0]!.symbol, {
    kind: "namespace",
    oldName: "OldGroup",
    newName: "NewGroup",
    changes: ["renamed"],
  });
});

void test("evidence floor & grammar modifier normalization: TS/Python 1-line & 2-line functions, Go func, Rust pub const losing pub, re-indented 3-constant block, and negative guards (renamed small fn, value-changed const, inverted 1-line fn, Go init(), Props.disabled, overloads, anonymous default)", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });
  const extractBlobOutline = async (
    code: string,
    language: string,
    blob = "b",
  ): Promise<ServerBlobOutline> => {
    const syms = await engine.extractOutline(code, language);
    assert.ok(syms, `expected outline for ${language}`);
    return { blob, language, symbols: syms };
  };

  // 1. Lone one-line function moved between files in TypeScript
  const tsOldA =
    "export const KEEP_A = 1;\nexport function clampZero(x: number): number { return Math.max(0, x); }\n";
  const tsNewA = "export const KEEP_A = 1;\n";
  const tsOldB = "export const KEEP_B = 2;\n";
  const tsNewB =
    "export const KEEP_B = 2;\nexport function clampZero(x: number): number { return Math.max(0, x); }\n";
  const tsOneLineDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = 1;
-export function clampZero(x: number): number { return Math.max(0, x); }
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = 2;
+export function clampZero(x: number): number { return Math.max(0, x); }
`;
  const tsOneLineRes = detectMoves(
    parseDiff(tsOneLineDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: await extractBlobOutline(tsOldA, "typescript", "tsa1"),
          newOutline: await extractBlobOutline(tsNewA, "typescript", "tsa2"),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: await extractBlobOutline(tsOldB, "typescript", "tsb1"),
          newOutline: await extractBlobOutline(tsNewB, "typescript", "tsb2"),
        },
      ],
    ]),
  );
  assert.equal(tsOneLineRes.moves.length, 1);
  assert.equal(tsOneLineRes.moves[0]!.kind, "exact");
  assert.deepEqual(tsOneLineRes.moves[0]!.source, { path: "src/a.ts", startLine: 2, endLine: 2 });
  assert.deepEqual(tsOneLineRes.moves[0]!.target, { path: "src/b.ts", startLine: 2, endLine: 2 });
  assert.deepEqual(tsOneLineRes.moves[0]!.symbol, {
    kind: "function",
    oldName: "clampZero",
    newName: "clampZero",
    changes: [],
  });

  // 2. Lone one-line function moved between files in Python
  const py1OldA = "KEEP_A = 1\ndef clamp_zero(x: int) -> int: return max(0, x)\n";
  const py1NewA = "KEEP_A = 1\n";
  const py1OldB = "KEEP_B = 2\n";
  const py1NewB = "KEEP_B = 2\ndef clamp_zero(x: int) -> int: return max(0, x)\n";
  const pyOneLineDiff = `diff --git a/a.py b/a.py
--- a/a.py
+++ b/a.py
@@ -1,2 +1,1 @@
 KEEP_A = 1
-def clamp_zero(x: int) -> int: return max(0, x)
diff --git a/b.py b/b.py
--- a/b.py
+++ b/b.py
@@ -1,1 +1,2 @@
 KEEP_B = 2
+def clamp_zero(x: int) -> int: return max(0, x)
`;
  const pyOneLineRes = detectMoves(
    parseDiff(pyOneLineDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.py",
        {
          oldOutline: await extractBlobOutline(py1OldA, "python", "pya1"),
          newOutline: await extractBlobOutline(py1NewA, "python", "pya2"),
        },
      ],
      [
        "b.py",
        {
          oldOutline: await extractBlobOutline(py1OldB, "python", "pyb1"),
          newOutline: await extractBlobOutline(py1NewB, "python", "pyb2"),
        },
      ],
    ]),
  );
  assert.equal(pyOneLineRes.moves.length, 1);
  assert.equal(pyOneLineRes.moves[0]!.kind, "exact");
  assert.deepEqual(pyOneLineRes.moves[0]!.symbol, {
    kind: "function",
    oldName: "clamp_zero",
    newName: "clamp_zero",
    changes: [],
  });

  // 3. Two-line Python def (< 12 tokens) moved between files
  const py2OldA = "KEEP_A = 1\ndef double(x):\n    return x * 2\n";
  const py2NewA = "KEEP_A = 1\n";
  const py2OldB = "KEEP_B = 2\n";
  const py2NewB = "KEEP_B = 2\ndef double(x):\n    return x * 2\n";
  const pyTwoLineDiff = `diff --git a/a.py b/a.py
--- a/a.py
+++ b/a.py
@@ -1,3 +1,1 @@
 KEEP_A = 1
-def double(x):
-    return x * 2
diff --git a/b.py b/b.py
--- a/b.py
+++ b/b.py
@@ -1,1 +1,3 @@
 KEEP_B = 2
+def double(x):
+    return x * 2
`;
  const pyTwoLineRes = detectMoves(
    parseDiff(pyTwoLineDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.py",
        {
          oldOutline: await extractBlobOutline(py2OldA, "python", "py2a1"),
          newOutline: await extractBlobOutline(py2NewA, "python", "py2a2"),
        },
      ],
      [
        "b.py",
        {
          oldOutline: await extractBlobOutline(py2OldB, "python", "py2b1"),
          newOutline: await extractBlobOutline(py2NewB, "python", "py2b2"),
        },
      ],
    ]),
  );
  assert.equal(pyTwoLineRes.moves.length, 1);
  assert.equal(pyTwoLineRes.moves[0]!.kind, "exact");
  assert.deepEqual(pyTwoLineRes.moves[0]!.source, { path: "a.py", startLine: 2, endLine: 3 });
  assert.deepEqual(pyTwoLineRes.moves[0]!.target, { path: "b.py", startLine: 2, endLine: 3 });
  assert.deepEqual(pyTwoLineRes.moves[0]!.symbol, {
    kind: "function",
    oldName: "double",
    newName: "double",
    changes: [],
  });

  // 4. Lone Go func (< 12 tokens) moved between files
  const goOldA = 'package a\nfunc Ping() string { return "ok" }\n';
  const goNewA = "package a\n";
  const goOldB = "package b\n";
  const goNewB = 'package b\nfunc Ping() string { return "ok" }\n';
  const goDiff = `diff --git a/a.go b/a.go
--- a/a.go
+++ b/a.go
@@ -1,2 +1,1 @@
 package a
-func Ping() string { return "ok" }
diff --git a/b.go b/b.go
--- a/b.go
+++ b/b.go
@@ -1,1 +1,2 @@
 package b
+func Ping() string { return "ok" }
`;
  const goRes = detectMoves(
    parseDiff(goDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.go",
        {
          oldOutline: await extractBlobOutline(goOldA, "go", "goa1"),
          newOutline: await extractBlobOutline(goNewA, "go", "goa2"),
        },
      ],
      [
        "b.go",
        {
          oldOutline: await extractBlobOutline(goOldB, "go", "gob1"),
          newOutline: await extractBlobOutline(goNewB, "go", "gob2"),
        },
      ],
    ]),
  );
  assert.equal(goRes.moves.length, 1);
  assert.equal(goRes.moves[0]!.kind, "exact");
  assert.deepEqual(goRes.moves[0]!.symbol, {
    kind: "function",
    oldName: "Ping",
    newName: "Ping",
    changes: [],
  });

  // 5. Rust `pub const` that lost `pub` -> kind "edited", changes ["signature"] via @modifier range capture
  const rsOldA = "pub const KEEP_A: usize = 1;\npub const MAX_POOL: usize = 8;\n";
  const rsNewA = "pub const KEEP_A: usize = 1;\n";
  const rsOldB = "pub const KEEP_B: usize = 2;\n";
  const rsNewB = "pub const KEEP_B: usize = 2;\nconst MAX_POOL: usize = 8;\n";
  const rsDiff = `diff --git a/src/a.rs b/src/a.rs
--- a/src/a.rs
+++ b/src/a.rs
@@ -1,2 +1,1 @@
 pub const KEEP_A: usize = 1;
-pub const MAX_POOL: usize = 8;
diff --git a/src/b.rs b/src/b.rs
--- a/src/b.rs
+++ b/src/b.rs
@@ -1,1 +1,2 @@
 pub const KEEP_B: usize = 2;
+const MAX_POOL: usize = 8;
`;
  const rsRes = detectMoves(
    parseDiff(rsDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.rs",
        {
          oldOutline: await extractBlobOutline(rsOldA, "rust", "rsa1"),
          newOutline: await extractBlobOutline(rsNewA, "rust", "rsa2"),
        },
      ],
      [
        "src/b.rs",
        {
          oldOutline: await extractBlobOutline(rsOldB, "rust", "rsb1"),
          newOutline: await extractBlobOutline(rsNewB, "rust", "rsb2"),
        },
      ],
    ]),
  );
  assert.equal(rsRes.moves.length, 1);
  assert.equal(rsRes.moves[0]!.kind, "edited");
  assert.deepEqual(rsRes.moves[0]!.symbol, {
    kind: "constant",
    oldName: "MAX_POOL",
    newName: "MAX_POOL",
    changes: ["signature"],
  });

  // 5b. A small Blood function moved whole is a move; the same function with another body is not
  const moveBlood = async (movedBody: string) => {
    const keepA = "pub const KEEP_A: u64 = 1\n";
    const keepB = "pub const KEEP_B: u64 = 2\n";
    const before = "pub fn Pool.key(id: str) -> str { id.trim() }";
    const after = `pub fn Pool.key(id: str) -> str { ${movedBody} }`;
    return detectMoves(
      parseDiff(`diff --git a/src/a.blood b/src/a.blood
--- a/src/a.blood
+++ b/src/a.blood
@@ -1,2 +1,1 @@
 pub const KEEP_A: u64 = 1
-${before}
diff --git a/src/b.blood b/src/b.blood
--- a/src/b.blood
+++ b/src/b.blood
@@ -1,1 +1,2 @@
 pub const KEEP_B: u64 = 2
+${after}
`),
      PHASE_B_OPTIONS,
      undefined,
      new Map<string, FileOutlinePair>([
        [
          "src/a.blood",
          {
            oldOutline: await extractBlobOutline(`${keepA}${before}\n`, "blood", "blooda1"),
            newOutline: await extractBlobOutline(keepA, "blood", "blooda2"),
          },
        ],
        [
          "src/b.blood",
          {
            oldOutline: await extractBlobOutline(keepB, "blood", "bloodb1"),
            newOutline: await extractBlobOutline(`${keepB}${after}\n`, "blood", "bloodb2"),
          },
        ],
      ]),
    ).moves;
  };
  const bloodMoves = await moveBlood("id.trim()");
  assert.equal(bloodMoves.length, 1);
  assert.equal(bloodMoves[0]!.kind, "exact");
  assert.equal(bloodMoves[0]!.symbol?.newName, "(Pool) key");
  assert.equal((await moveBlood("other(id, 7)")).length, 0);

  // 6. Renamed small function below the floor -> 0 moves
  const renamedSmallDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = 1;
-export function toKey(id: string): string { return id.trim(); }
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = 2;
+export function makeKey(id: string): string { return id.trim(); }
`;
  const renamedSmallRes = detectMoves(
    parseDiff(renamedSmallDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("toKey", 2, 2, "function"),
          ]),
          newOutline: makeOutline([makeSym("KEEP_A", 1, 1, "constant")]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([makeSym("KEEP_B", 1, 1, "constant")]),
          newOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("makeKey", 2, 2, "function"),
          ]),
        },
      ],
    ]),
  );
  assert.equal(renamedSmallRes.moves.length, 0);

  // 7. Ambiguous function identity across three files -> 0 moves
  const ambiguousFnDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = 1;
-export function resetState(): void { state = null; }
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,2 +1,1 @@
 export const KEEP_B = 2;
-export function resetState(): void { state = null; }
diff --git a/src/c.ts b/src/c.ts
--- a/src/c.ts
+++ b/src/c.ts
@@ -1,1 +1,2 @@
 export const KEEP_C = 3;
+export function resetState(): void { state = null; }
`;
  const ambiguousFnRes = detectMoves(
    parseDiff(ambiguousFnDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("resetState", 2, 2, "function"),
          ]),
          newOutline: makeOutline([makeSym("KEEP_A", 1, 1, "constant")]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("resetState", 2, 2, "function"),
          ]),
          newOutline: makeOutline([makeSym("KEEP_B", 1, 1, "constant")]),
        },
      ],
      [
        "src/c.ts",
        {
          oldOutline: makeOutline([makeSym("KEEP_C", 1, 1, "constant")]),
          newOutline: makeOutline([
            makeSym("KEEP_C", 1, 1, "constant"),
            makeSym("resetState", 2, 2, "function"),
          ]),
        },
      ],
    ]),
  );
  assert.equal(ambiguousFnRes.moves.length, 0);
});

void test("negative guard: one-line function with an inverted body below the 2-line floor produces 0 moves", () => {
  const invertedFnDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = 1;
-export function isSupportedVersion(v: number): boolean { return v >= 2 && v <= 5 ? true : false; }
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = 2;
+export function isSupportedVersion(v: number): boolean { return v >= 2 && v <= 5 ? false : true; }
`;
  const invertedFnRes = detectMoves(
    parseDiff(invertedFnDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("isSupportedVersion", 2, 2, "function"),
          ]),
          newOutline: makeOutline([makeSym("KEEP_A", 1, 1, "constant")]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([makeSym("KEEP_B", 1, 1, "constant")]),
          newOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("isSupportedVersion", 2, 2, "function"),
          ]),
        },
      ],
    ]),
  );
  assert.equal(invertedFnRes.moves.length, 0);
});

void test("negative guard: Go func init() with different bodies in two packages below the 12-token floor produces 0 moves", () => {
  // 8 of 9 tokens match = 0.889 >= 0.85, but 9 tokens < SYMBOL_MOVE_MIN_TOKENS = 12 sits below the floor
  const goInitDiff = `diff --git a/pkg/a/init.go b/pkg/a/init.go
--- a/pkg/a/init.go
+++ b/pkg/a/init.go
@@ -1,4 +1,1 @@
 package a
-func init() {
-\tregisterMetrics()
-}
diff --git a/pkg/b/init.go b/pkg/b/init.go
--- a/pkg/b/init.go
+++ b/pkg/b/init.go
@@ -1,1 +1,4 @@
 package b
+func init() {
+\tsetupFlags()
+}
`;
  const goInitRes = detectMoves(
    parseDiff(goInitDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "pkg/a/init.go",
        {
          oldOutline: makeOutline([makeSym("init", 2, 4, "function")]),
          newOutline: makeOutline([]),
        },
      ],
      [
        "pkg/b/init.go",
        {
          oldOutline: makeOutline([]),
          newOutline: makeOutline([makeSym("init", 2, 4, "function")]),
        },
      ],
    ]),
  );
  assert.equal(goInitRes.moves.length, 0);
});

void test("negative guard: Props.disabled member between two components produces 0 moves", () => {
  const propsDisabledDiff = `diff --git a/src/Button.tsx b/src/Button.tsx
--- a/src/Button.tsx
+++ b/src/Button.tsx
@@ -1,4 +1,3 @@
 export interface Props {
-  disabled: () => boolean;
   label: string;
 }
diff --git a/src/Input.tsx b/src/Input.tsx
--- a/src/Input.tsx
+++ b/src/Input.tsx
@@ -1,3 +1,4 @@
 export interface Props {
+  disabled: () => boolean;
   value: string;
 }
`;
  const propsDisabledRes = detectMoves(
    parseDiff(propsDisabledDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/Button.tsx",
        {
          oldOutline: makeOutline([
            makeSym("Props", 1, 4, "interface", [makeSym("disabled", 2, 2, "property")]),
          ]),
          newOutline: makeOutline([makeSym("Props", 1, 3, "interface")]),
        },
      ],
      [
        "src/Input.tsx",
        {
          oldOutline: makeOutline([makeSym("Props", 1, 3, "interface")]),
          newOutline: makeOutline([
            makeSym("Props", 1, 4, "interface", [makeSym("disabled", 2, 2, "property")]),
          ]),
        },
      ],
    ]),
  );
  assert.equal(propsDisabledRes.moves.length, 0);
});

void test("negative guard: overload deleted while another overload is added elsewhere produces 0 moves", () => {
  const overloadDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,1 @@
 export function parse(input: number): string;
-export function parse(input: string): string;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,1 +1,2 @@
 export function parse(input: boolean): string;
+export function parse(input: string): string;
`;
  const overloadRes = detectMoves(
    parseDiff(overloadDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("parse", 1, 1, "function"),
            makeSym("parse", 2, 2, "function"),
          ]),
          newOutline: makeOutline([makeSym("parse", 1, 1, "function")]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([makeSym("parse", 1, 1, "function")]),
          newOutline: makeOutline([
            makeSym("parse", 1, 1, "function"),
            makeSym("parse", 2, 2, "function"),
          ]),
        },
      ],
    ]),
  );
  assert.equal(overloadRes.moves.length, 0);
});

void test("re-indented three-constant block stays ONE block move (edited/reindented)", () => {
  const reindentedThreeConstDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,5 +1,2 @@
 export const KEEP_A = true;
-export const CONST_ONE = 100;
-export const CONST_TWO = 200;
-export const CONST_THREE = 300;
 export const TAIL_A = false;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,2 +1,5 @@
 export const KEEP_B = true;
+  export const CONST_ONE = 100;
+  export const CONST_TWO = 200;
+  export const CONST_THREE = 300;
 export const TAIL_B = false;
`;
  const reindentedThreeFiles = parseDiff(reindentedThreeConstDiff);
  const reindentedThreeLineOnly = detectMoves(reindentedThreeFiles, PHASE_B_OPTIONS);
  const reindentedThreeWithOutlines = detectMoves(
    reindentedThreeFiles,
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("CONST_ONE", 2, 2, "constant"),
            makeSym("CONST_TWO", 3, 3, "constant"),
            makeSym("CONST_THREE", 4, 4, "constant"),
            makeSym("TAIL_A", 5, 5, "constant"),
          ]),
          newOutline: makeOutline([
            makeSym("KEEP_A", 1, 1, "constant"),
            makeSym("TAIL_A", 2, 2, "constant"),
          ]),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("TAIL_B", 2, 2, "constant"),
          ]),
          newOutline: makeOutline([
            makeSym("KEEP_B", 1, 1, "constant"),
            makeSym("CONST_ONE", 2, 2, "constant"),
            makeSym("CONST_TWO", 3, 3, "constant"),
            makeSym("CONST_THREE", 4, 4, "constant"),
            makeSym("TAIL_B", 5, 5, "constant"),
          ]),
        },
      ],
    ]),
  );
  assert.equal(reindentedThreeWithOutlines.moves.length, 1);
  assert.equal(reindentedThreeWithOutlines.moves[0]!.kind, "edited");
  assert.deepEqual(reindentedThreeWithOutlines, reindentedThreeLineOnly);
});

void test("negative guard: anonymous export default () => null removed from one file and added to another produces 0 moves", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });
  const extractBlobOutline = async (
    code: string,
    language: string,
    blob = "b",
  ): Promise<ServerBlobOutline> => {
    const syms = await engine.extractOutline(code, language);
    assert.ok(syms, `expected outline for ${language}`);
    return { blob, language, symbols: syms };
  };
  const anonDefaultOldA = "export const KEEP_A = 1;\nexport default () => null;\n";
  const anonDefaultNewA = "export const KEEP_A = 1;\n";
  const anonDefaultOldB = "export const KEEP_B = 2;\n";
  const anonDefaultNewB = "export const KEEP_B = 2;\nexport default () => null;\n";
  const anonDefaultDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = 1;
-export default () => null;
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = 2;
+export default () => null;
`;
  const anonDefaultRes = detectMoves(
    parseDiff(anonDefaultDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: await extractBlobOutline(anonDefaultOldA, "typescript", "ada1"),
          newOutline: await extractBlobOutline(anonDefaultNewA, "typescript", "ada2"),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: await extractBlobOutline(anonDefaultOldB, "typescript", "adb1"),
          newOutline: await extractBlobOutline(anonDefaultNewB, "typescript", "adb2"),
        },
      ],
    ]),
  );
  assert.equal(anonDefaultRes.moves.length, 0);
});

void test("partial-declaration spans (destructuring elements, multi-declarator statements, Go grouped const/var specs) do not emit below-floor moves, and multi-line declare unwraps into the span", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });
  const out = async (code: string, lang: string): Promise<ServerBlobOutline> => ({
    blob: "b",
    language: lang,
    symbols: (await engine.extractOutline(code, lang))!,
  });

  // 1) Multi-line destructuring from SERVER_DEFAULTS (export const) -> CLIENT_OVERRIDES (let)
  const dOldA = "export const {\n  KEEP_A,\n  MAX_RETRIES = 3,\n} = SERVER_DEFAULTS;\n";
  const dNewA = "export const {\n  KEEP_A,\n} = SERVER_DEFAULTS;\n";
  const dOldB = "let {\n  KEEP_B,\n} = CLIENT_OVERRIDES;\n";
  const dNewB = "let {\n  KEEP_B,\n  MAX_RETRIES = 3,\n} = CLIENT_OVERRIDES;\n";
  const dDiff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,4 +1,3 @@
 export const {
   KEEP_A,
-  MAX_RETRIES = 3,
 } = SERVER_DEFAULTS;
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,3 +1,4 @@
 let {
   KEEP_B,
+  MAX_RETRIES = 3,
 } = CLIENT_OVERRIDES;
`;
  const dRes = detectMoves(
    parseDiff(dDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.ts",
        { oldOutline: await out(dOldA, "typescript"), newOutline: await out(dNewA, "typescript") },
      ],
      [
        "b.ts",
        { oldOutline: await out(dOldB, "typescript"), newOutline: await out(dNewB, "typescript") },
      ],
    ]),
  );
  assert.equal(dRes.moves.length, 0);

  // 2) Multi-declarator `export const` -> mutable unexported `let`
  const mOldA = "export const KEEP_A = 1,\n  MAX_RETRIES = 3;\n";
  const mNewA = "export const KEEP_A = 1;\n";
  const mOldB = "let KEEP_B = 2;\n";
  const mNewB = "let KEEP_B = 2,\n  MAX_RETRIES = 3;\n";
  const mDiff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,2 +1,1 @@
-export const KEEP_A = 1,
-  MAX_RETRIES = 3;
+export const KEEP_A = 1;
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,1 +1,2 @@
-let KEEP_B = 2;
+let KEEP_B = 2,
+  MAX_RETRIES = 3;
`;
  const mRes = detectMoves(
    parseDiff(mDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.ts",
        { oldOutline: await out(mOldA, "typescript"), newOutline: await out(mNewA, "typescript") },
      ],
      [
        "b.ts",
        { oldOutline: await out(mOldB, "typescript"), newOutline: await out(mNewB, "typescript") },
      ],
    ]),
  );
  assert.equal(mRes.moves.length, 0);

  // 3) Go grouped `var ( MaxPool = 8 )` -> `const ( MaxPool = 8 )`
  const gOldA = "package a\nvar (\n\tKeepA = 1\n\tMaxPool = 8\n)\n";
  const gNewA = "package a\nvar (\n\tKeepA = 1\n)\n";
  const gOldB = "package b\nconst (\n\tKeepB = 2\n)\n";
  const gNewB = "package b\nconst (\n\tKeepB = 2\n\tMaxPool = 8\n)\n";
  const gDiff = `diff --git a/a.go b/a.go
--- a/a.go
+++ b/a.go
@@ -1,5 +1,4 @@
 package a
 var (
 \tKeepA = 1
-\tMaxPool = 8
 )
diff --git a/b.go b/b.go
--- a/b.go
+++ b/b.go
@@ -1,4 +1,5 @@
 package b
 const (
 \tKeepB = 2
+\tMaxPool = 8
 )
`;
  const gRes = detectMoves(
    parseDiff(gDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      ["a.go", { oldOutline: await out(gOldA, "go"), newOutline: await out(gNewA, "go") }],
      ["b.go", { oldOutline: await out(gOldB, "go"), newOutline: await out(gNewB, "go") }],
    ]),
  );
  assert.equal(gRes.moves.length, 0);

  // 4) Multi-line `declare /*\n*/ type UserId = string;` -> `type UserId = string;` is never misclassified as `exact`
  const ambOldA = "export const KEEP_A = 1;\ndeclare /*\n*/ type UserId = string;\n";
  const ambNewA = "export const KEEP_A = 1;\n";
  const ambOldB = "export const KEEP_B = 2;\n";
  const ambNewB = "export const KEEP_B = 2;\ntype UserId = string;\n";
  const ambDiff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,3 +1,1 @@
 export const KEEP_A = 1;
-declare /*
-*/ type UserId = string;
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = 2;
+type UserId = string;
`;
  const ambRes = detectMoves(
    parseDiff(ambDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.ts",
        {
          oldOutline: await out(ambOldA, "typescript"),
          newOutline: await out(ambNewA, "typescript"),
        },
      ],
      [
        "b.ts",
        {
          oldOutline: await out(ambOldB, "typescript"),
          newOutline: await out(ambNewB, "typescript"),
        },
      ],
    ]),
  );
  assert.equal(
    ambRes.moves.every((m) => m.kind !== "exact"),
    true,
  );
});

void test("AST moduleScope rejects callback-local helpers below the floor while accepting top-level Ruby def", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });
  const out = async (code: string, lang: string): Promise<ServerBlobOutline> => ({
    blob: "b",
    language: lang,
    symbols: (await engine.extractOutline(code, lang))!,
  });

  // 1) Local helper inside Express route callbacks (not module-scope) -> 0 moves
  const tsOldA = `router.get("/users", (req, res) => {\n  const sendEmpty = () => res.status(204).end();\n  return sendEmpty();\n});\n`;
  const tsNewA = `router.get("/users", (req, res) => {\n  return res.status(200).end();\n});\n`;
  const tsOldB = `router.post("/teams", (req, res) => {\n  return res.status(200).end();\n});\n`;
  const tsNewB = `router.post("/teams", (req, res) => {\n  const sendEmpty = () => res.status(204).end();\n  return sendEmpty();\n});\n`;
  const tsDiff = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,3 @@
 router.get("/users", (req, res) => {
-  const sendEmpty = () => res.status(204).end();
-  return sendEmpty();
+  return res.status(200).end();
 });
diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,3 +1,4 @@
 router.post("/teams", (req, res) => {
-  return res.status(200).end();
+  const sendEmpty = () => res.status(204).end();
+  return sendEmpty();
 });
`;
  const tsRes = detectMoves(
    parseDiff(tsDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/a.ts",
        {
          oldOutline: await out(tsOldA, "typescript"),
          newOutline: await out(tsNewA, "typescript"),
        },
      ],
      [
        "src/b.ts",
        {
          oldOutline: await out(tsOldB, "typescript"),
          newOutline: await out(tsNewB, "typescript"),
        },
      ],
    ]),
  );
  assert.equal(tsRes.moves.length, 0);

  // 2) Top-level module-scope Ruby `def` -> 1 exact move
  const rbOldA = "KEEP_A = 1\ndef clamp_zero(x); [0, x].max; end\n";
  const rbNewA = "KEEP_A = 1\n";
  const rbOldB = "KEEP_B = 2\n";
  const rbNewB = "KEEP_B = 2\ndef clamp_zero(x); [0, x].max; end\n";
  const rbDiff = `diff --git a/a.rb b/a.rb
--- a/a.rb
+++ b/a.rb
@@ -1,2 +1,1 @@
 KEEP_A = 1
-def clamp_zero(x); [0, x].max; end
diff --git a/b.rb b/b.rb
--- a/b.rb
+++ b/b.rb
@@ -1,1 +1,2 @@
 KEEP_B = 2
+def clamp_zero(x); [0, x].max; end
`;
  const rbRes = detectMoves(
    parseDiff(rbDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      ["a.rb", { oldOutline: await out(rbOldA, "ruby"), newOutline: await out(rbNewA, "ruby") }],
      ["b.rb", { oldOutline: await out(rbOldB, "ruby"), newOutline: await out(rbNewB, "ruby") }],
    ]),
  );
  assert.equal(rbRes.moves.length, 1);
  assert.equal(rbRes.moves[0]!.kind, "exact");
  assert.deepEqual(rbRes.moves[0]!.symbol, {
    kind: "method",
    oldName: "clamp_zero",
    newName: "clamp_zero",
    changes: [],
  });
});

void test("semantic modifiers (Kotlin suspend/annotation, C#/Java/TS abstract/sealed/final) do not strip below the floor, while export default, TS declare, Bash export, and C static do", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });
  const out = async (code: string, lang: string): Promise<ServerBlobOutline> => ({
    blob: "b",
    language: lang,
    symbols: (await engine.extractOutline(code, lang))!,
  });

  // B3.1: Kotlin `suspend fun ping()` -> `fun ping()` -> 0 moves
  const kt1OldA = 'val KEEP_A = 1\nsuspend fun ping(): String = "ok"\n';
  const kt1NewA = "val KEEP_A = 1\n";
  const kt1OldB = "val KEEP_B = 2\n";
  const kt1NewB = 'val KEEP_B = 2\nfun ping(): String = "ok"\n';
  const kt1Diff = `diff --git a/a.kt b/a.kt
--- a/a.kt
+++ b/a.kt
@@ -1,2 +1,1 @@
 val KEEP_A = 1
-suspend fun ping(): String = "ok"
diff --git a/b.kt b/b.kt
--- a/b.kt
+++ b/b.kt
@@ -1,1 +1,2 @@
 val KEEP_B = 2
+fun ping(): String = "ok"
`;
  const kt1Res = detectMoves(
    parseDiff(kt1Diff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.kt",
        { oldOutline: await out(kt1OldA, "kotlin"), newOutline: await out(kt1NewA, "kotlin") },
      ],
      [
        "b.kt",
        { oldOutline: await out(kt1OldB, "kotlin"), newOutline: await out(kt1NewB, "kotlin") },
      ],
    ]),
  );
  assert.equal(kt1Res.moves.length, 0);

  // B3.2: Kotlin `annotation class Marker` -> `class Marker` -> 0 moves
  const kt2OldA = "val KEEP_A = 1\nannotation class Marker\n";
  const kt2NewA = "val KEEP_A = 1\n";
  const kt2OldB = "val KEEP_B = 2\n";
  const kt2NewB = "val KEEP_B = 2\nclass Marker\n";
  const kt2Diff = `diff --git a/a.kt b/a.kt
--- a/a.kt
+++ b/a.kt
@@ -1,2 +1,1 @@
 val KEEP_A = 1
-annotation class Marker
diff --git a/b.kt b/b.kt
--- a/b.kt
+++ b/b.kt
@@ -1,1 +1,2 @@
 val KEEP_B = 2
+class Marker
`;
  const kt2Res = detectMoves(
    parseDiff(kt2Diff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.kt",
        { oldOutline: await out(kt2OldA, "kotlin"), newOutline: await out(kt2NewA, "kotlin") },
      ],
      [
        "b.kt",
        { oldOutline: await out(kt2OldB, "kotlin"), newOutline: await out(kt2NewB, "kotlin") },
      ],
    ]),
  );
  assert.equal(kt2Res.moves.length, 0);

  // B3.3: C# `public abstract class Base {}` -> `public sealed class Base {}` -> 0 moves
  const csOldA = "public class KeepA {}\npublic abstract class Base {}\n";
  const csNewA = "public class KeepA {}\n";
  const csOldB = "public class KeepB {}\n";
  const csNewB = "public class KeepB {}\npublic sealed class Base {}\n";
  const csDiff = `diff --git a/A.cs b/A.cs
--- a/A.cs
+++ b/A.cs
@@ -1,2 +1,1 @@
 public class KeepA {}
-public abstract class Base {}
diff --git a/B.cs b/B.cs
--- a/B.cs
+++ b/B.cs
@@ -1,1 +1,2 @@
 public class KeepB {}
+public sealed class Base {}
`;
  const csRes = detectMoves(
    parseDiff(csDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "A.cs",
        { oldOutline: await out(csOldA, "csharp"), newOutline: await out(csNewA, "csharp") },
      ],
      [
        "B.cs",
        { oldOutline: await out(csOldB, "csharp"), newOutline: await out(csNewB, "csharp") },
      ],
    ]),
  );
  assert.equal(csRes.moves.length, 0);

  // S1.1: TS `export default function clampZero` -> `export function clampZero` -> 1 edited move
  const tsdOldA =
    "export const KEEP_A = 1;\nexport default function clampZero(x: number) { return x; }\n";
  const tsdNewA = "export const KEEP_A = 1;\n";
  const tsdOldB = "export const KEEP_B = 2;\n";
  const tsdNewB = "export const KEEP_B = 2;\nexport function clampZero(x: number) { return x; }\n";
  const tsdDiff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = 1;
-export default function clampZero(x: number) { return x; }
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = 2;
+export function clampZero(x: number) { return x; }
`;
  const tsdRes = detectMoves(
    parseDiff(tsdDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.ts",
        {
          oldOutline: await out(tsdOldA, "typescript"),
          newOutline: await out(tsdNewA, "typescript"),
        },
      ],
      [
        "b.ts",
        {
          oldOutline: await out(tsdOldB, "typescript"),
          newOutline: await out(tsdNewB, "typescript"),
        },
      ],
    ]),
  );
  assert.equal(tsdRes.moves.length, 1);
  assert.equal(tsdRes.moves[0]!.kind, "edited");
  assert.deepEqual(tsdRes.moves[0]!.symbol?.changes, ["signature"]);

  // S1.2: TS `export declare type UserId = string;` -> `export type UserId = string;` -> 1 edited move
  const tsDeclOldA = "export const KEEP_A = 1;\nexport declare type UserId = string;\n";
  const tsDeclNewA = "export const KEEP_A = 1;\n";
  const tsDeclOldB = "export const KEEP_B = 2;\n";
  const tsDeclNewB = "export const KEEP_B = 2;\nexport type UserId = string;\n";
  const tsDeclDiff = `diff --git a/a.d.ts b/a.d.ts
--- a/a.d.ts
+++ b/a.d.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = 1;
-export declare type UserId = string;
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = 2;
+export type UserId = string;
`;
  const tsDeclRes = detectMoves(
    parseDiff(tsDeclDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.d.ts",
        {
          oldOutline: await out(tsDeclOldA, "typescript"),
          newOutline: await out(tsDeclNewA, "typescript"),
        },
      ],
      [
        "b.ts",
        {
          oldOutline: await out(tsDeclOldB, "typescript"),
          newOutline: await out(tsDeclNewB, "typescript"),
        },
      ],
    ]),
  );
  assert.equal(tsDeclRes.moves.length, 1);
  assert.equal(tsDeclRes.moves[0]!.kind, "edited");
  assert.deepEqual(tsDeclRes.moves[0]!.symbol?.changes, ["signature"]);

  // S1.3: Bash `export MAX_POOL=8` -> `MAX_POOL=8` -> 1 edited move
  const shOldA = "KEEP_A=1\nexport MAX_POOL=8\n";
  const shNewA = "KEEP_A=1\n";
  const shOldB = "KEEP_B=2\n";
  const shNewB = "KEEP_B=2\nMAX_POOL=8\n";
  const shDiff = `diff --git a/a.sh b/a.sh
--- a/a.sh
+++ b/a.sh
@@ -1,2 +1,1 @@
 KEEP_A=1
-export MAX_POOL=8
diff --git a/b.sh b/b.sh
--- a/b.sh
+++ b/b.sh
@@ -1,1 +1,2 @@
 KEEP_B=2
+MAX_POOL=8
`;
  const shRes = detectMoves(
    parseDiff(shDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      ["a.sh", { oldOutline: await out(shOldA, "bash"), newOutline: await out(shNewA, "bash") }],
      ["b.sh", { oldOutline: await out(shOldB, "bash"), newOutline: await out(shNewB, "bash") }],
    ]),
  );
  assert.equal(shRes.moves.length, 1);
  assert.equal(shRes.moves[0]!.kind, "edited");
  assert.deepEqual(shRes.moves[0]!.symbol?.changes, ["signature"]);

  // S1.4: C `static int clamp_zero(int x) { return x > 0 ? x : 0; }` -> `int clamp_zero(int x) { return x > 0 ? x : 0; }` -> 1 edited move
  const cOldA = "int keep_a = 1;\nstatic int clamp_zero(int x) { return x > 0 ? x : 0; }\n";
  const cNewA = "int keep_a = 1;\n";
  const cOldB = "int keep_b = 2;\n";
  const cNewB = "int keep_b = 2;\nint clamp_zero(int x) { return x > 0 ? x : 0; }\n";
  const cDiff = `diff --git a/a.c b/a.c
--- a/a.c
+++ b/a.c
@@ -1,2 +1,1 @@
 int keep_a = 1;
-static int clamp_zero(int x) { return x > 0 ? x : 0; }
diff --git a/b.c b/b.c
--- a/b.c
+++ b/b.c
@@ -1,1 +1,2 @@
 int keep_b = 2;
+int clamp_zero(int x) { return x > 0 ? x : 0; }
`;
  const cRes = detectMoves(
    parseDiff(cDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      ["a.c", { oldOutline: await out(cOldA, "c"), newOutline: await out(cNewA, "c") }],
      ["b.c", { oldOutline: await out(cOldB, "c"), newOutline: await out(cNewB, "c") }],
    ]),
  );
  assert.equal(cRes.moves.length, 1);
  assert.equal(cRes.moves[0]!.kind, "edited");
  assert.deepEqual(cRes.moves[0]!.symbol?.changes, ["signature"]);
});

void test("above-floor similarity path (Python last method, 2-line method across classes, overloaded TS function, anonymous default function, Java 12-token method, raw-token tie-break) and 1-line multi-symbol namespace rejection", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });
  const out = async (code: string, lang: string): Promise<ServerBlobOutline> => ({
    blob: "b",
    language: lang,
    symbols: (await engine.extractOutline(code, lang))!,
  });

  // B4.1: Last method of a Python class moved & edited across files -> 1 whole-symbol move
  const pyOldA = `class Service:\n    def keep(self) -> int:\n        return 1\n\n    def compute_value(self, alpha: int, beta: int, gamma: int, delta: int) -> int:\n        first_step = alpha + beta\n        second_step = gamma + delta\n        combined = first_step * second_step\n        adjusted = combined - alpha\n        return adjusted * 2\n`;
  const pyNewA = `class Service:\n    def keep(self) -> int:\n        return 1\n`;
  const pyOldB = `class Service:\n    def other(self) -> int:\n        return 2\n`;
  const pyNewB = `class Service:\n    def other(self) -> int:\n        return 2\n\n    def compute_value(self, alpha: int, beta: int, gamma: int, delta: int, scale: int) -> int:\n        first_step = alpha + beta\n        second_step = gamma + delta\n        combined = first_step * second_step\n        adjusted = combined - beta\n        return adjusted * scale\n`;
  const pyDiff = `diff --git a/a.py b/a.py
--- a/a.py
+++ b/a.py
@@ -2,9 +2,2 @@ class Service:
     def keep(self) -> int:
         return 1
-
-    def compute_value(self, alpha: int, beta: int, gamma: int, delta: int) -> int:
-        first_step = alpha + beta
-        second_step = gamma + delta
-        combined = first_step * second_step
-        adjusted = combined - alpha
-        return adjusted * 2
diff --git a/b.py b/b.py
--- a/b.py
+++ b/b.py
@@ -2,2 +2,9 @@ class Service:
     def other(self) -> int:
         return 2
+
+    def compute_value(self, alpha: int, beta: int, gamma: int, delta: int, scale: int) -> int:
+        first_step = alpha + beta
+        second_step = gamma + delta
+        combined = first_step * second_step
+        adjusted = combined - beta
+        return adjusted * scale
`;
  const pyRes = detectMoves(
    parseDiff(pyDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.py",
        { oldOutline: await out(pyOldA, "python"), newOutline: await out(pyNewA, "python") },
      ],
      [
        "b.py",
        { oldOutline: await out(pyOldB, "python"), newOutline: await out(pyNewB, "python") },
      ],
    ]),
  );
  assert.equal(pyRes.moves.length, 1);
  assert.deepEqual(pyRes.moves[0]!.source, { path: "a.py", startLine: 5, endLine: 10 });
  assert.deepEqual(pyRes.moves[0]!.target, { path: "b.py", startLine: 5, endLine: 10 });
  assert.deepEqual(pyRes.moves[0]!.symbol, {
    kind: "method",
    oldName: "Service.compute_value",
    newName: "Service.compute_value",
    changes: ["signature", "body"],
  });

  // B4.2: 2-line, 21-token byte-identical Python method moved between Alpha classes -> 1 exact symbol move
  const py2OldA =
    "class Alpha:\n    def keep(self) -> int:\n        return 1\n    def calc(self, a: int, b: int, c: int) -> int:\n        return (a + b) * c\n";
  const py2NewA = "class Alpha:\n    def keep(self) -> int:\n        return 1\n";
  const py2OldB = "class Alpha:\n    def other(self) -> int:\n        return 2\n";
  const py2NewB =
    "class Alpha:\n    def other(self) -> int:\n        return 2\n    def calc(self, a: int, b: int, c: int) -> int:\n        return (a + b) * c\n";
  const py2Diff = `diff --git a/a.py b/a.py
--- a/a.py
+++ b/a.py
@@ -2,4 +2,2 @@ class Alpha:
     def keep(self) -> int:
         return 1
-    def calc(self, a: int, b: int, c: int) -> int:
-        return (a + b) * c
diff --git a/b.py b/b.py
--- a/b.py
+++ b/b.py
@@ -2,2 +2,4 @@ class Alpha:
     def other(self) -> int:
         return 2
+    def calc(self, a: int, b: int, c: int) -> int:
+        return (a + b) * c
`;
  const py2Res = detectMoves(
    parseDiff(py2Diff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.py",
        { oldOutline: await out(py2OldA, "python"), newOutline: await out(py2NewA, "python") },
      ],
      [
        "b.py",
        { oldOutline: await out(py2OldB, "python"), newOutline: await out(py2NewB, "python") },
      ],
    ]),
  );
  assert.equal(py2Res.moves.length, 1);
  assert.equal(py2Res.moves[0]!.kind, "exact");
  assert.deepEqual(py2Res.moves[0]!.symbol, {
    kind: "method",
    oldName: "Alpha.calc",
    newName: "Alpha.calc",
    changes: [],
  });

  // B4.3: Overloaded TS function (2 signatures + 6-line implementation) moved & 1-line edited -> 1 symbol move
  const ovOldA = [
    "export const KEEP_A = 1;",
    "export function formatItem(item: string): string;",
    "export function formatItem(item: number): string;",
    "export function formatItem(item: string | number): string {",
    "  const raw = String(item).trim();",
    "  const normalized = raw.toLowerCase();",
    '  const prefix = "item:";',
    "  return prefix + normalized;",
    "}",
    "",
  ].join("\n");
  const ovNewA = "export const KEEP_A = 1;\n";
  const ovOldB = "export const KEEP_B = 2;\n";
  const ovNewB = [
    "export const KEEP_B = 2;",
    "export function formatItem(item: string): string;",
    "export function formatItem(item: number): string;",
    "export function formatItem(item: string | number): string {",
    "  const raw = String(item).trim();",
    "  const normalized = raw.toUpperCase();",
    '  const prefix = "item:";',
    "  return prefix + normalized;",
    "}",
    "",
  ].join("\n");
  const ovDiff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,9 +1,1 @@
 export const KEEP_A = 1;
-export function formatItem(item: string): string;
-export function formatItem(item: number): string;
-export function formatItem(item: string | number): string {
-  const raw = String(item).trim();
-  const normalized = raw.toLowerCase();
-  const prefix = "item:";
-  return prefix + normalized;
-}
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,1 +1,9 @@
 export const KEEP_B = 2;
+export function formatItem(item: string): string;
+export function formatItem(item: number): string;
+export function formatItem(item: string | number): string {
+  const raw = String(item).trim();
+  const normalized = raw.toUpperCase();
+  const prefix = "item:";
+  return prefix + normalized;
+}
`;
  const ovRes = detectMoves(
    parseDiff(ovDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.ts",
        {
          oldOutline: await out(ovOldA, "typescript"),
          newOutline: await out(ovNewA, "typescript"),
        },
      ],
      [
        "b.ts",
        {
          oldOutline: await out(ovOldB, "typescript"),
          newOutline: await out(ovNewB, "typescript"),
        },
      ],
    ]),
  );
  assert.ok(ovRes.moves.some((m) => m.symbol?.oldName === "formatItem"));

  // B4.4: 7-line anonymous `export default (queue: string[], limit: number) => { ... }` moved & 1-line edited -> keeps symbol move
  const defOldA = [
    "export const KEEP_A = 1;",
    "export default (queue: string[], limit: number): string[] => {",
    "  const slice = queue.slice(0, limit);",
    "  const cleaned = slice.map((item) => item.trim());",
    "  const nonEmpty = cleaned.filter((item) => item.length > 0);",
    "  return nonEmpty;",
    "};",
    "",
  ].join("\n");
  const defNewA = "export const KEEP_A = 1;\n";
  const defOldB = "export const KEEP_B = 2;\n";
  const defNewB = [
    "export const KEEP_B = 2;",
    "export default (queue: string[], limit: number): string[] => {",
    "  const slice = queue.slice(0, limit);",
    "  const cleaned = slice.map((item) => item.trim().toLowerCase());",
    "  const nonEmpty = cleaned.filter((item) => item.length > 0);",
    "  return nonEmpty;",
    "};",
    "",
  ].join("\n");
  const defDiff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,7 +1,1 @@
 export const KEEP_A = 1;
-export default (queue: string[], limit: number): string[] => {
-  const slice = queue.slice(0, limit);
-  const cleaned = slice.map((item) => item.trim());
-  const nonEmpty = cleaned.filter((item) => item.length > 0);
-  return nonEmpty;
-};
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,1 +1,7 @@
 export const KEEP_B = 2;
+export default (queue: string[], limit: number): string[] => {
+  const slice = queue.slice(0, limit);
+  const cleaned = slice.map((item) => item.trim().toLowerCase());
+  const nonEmpty = cleaned.filter((item) => item.length > 0);
+  return nonEmpty;
+};
`;
  const defRes = detectMoves(
    parseDiff(defDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.ts",
        {
          oldOutline: await out(defOldA, "typescript"),
          newOutline: await out(defNewA, "typescript"),
        },
      ],
      [
        "b.ts",
        {
          oldOutline: await out(defOldB, "typescript"),
          newOutline: await out(defNewB, "typescript"),
        },
      ],
    ]),
  );
  assert.equal(defRes.moves.length, 1);
  assert.equal(defRes.moves[0]!.symbol?.oldName, "default");

  // B4.5: 1-line `export namespace Util { export function a() { return 1; } }` holds 2 candidate-kind symbols on line 2 -> 0 moves
  const nsOldA =
    "export const KEEP_A = 1;\nexport namespace Util { export function a() { return 1; } }\n";
  const nsNewA = "export const KEEP_A = 1;\n";
  const nsOldB = "export const KEEP_B = 2;\n";
  const nsNewB =
    "export const KEEP_B = 2;\nexport namespace Util { export function a() { return 1; } }\n";
  const nsDiff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = 1;
-export namespace Util { export function a() { return 1; } }
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = 2;
+export namespace Util { export function a() { return 1; } }
`;
  const nsRes = detectMoves(
    parseDiff(nsDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.ts",
        {
          oldOutline: await out(nsOldA, "typescript"),
          newOutline: await out(nsNewA, "typescript"),
        },
      ],
      [
        "b.ts",
        {
          oldOutline: await out(nsOldB, "typescript"),
          newOutline: await out(nsNewB, "typescript"),
        },
      ],
    ]),
  );
  assert.equal(nsRes.moves.length, 0);

  // B5.1: Byte-identical 2-line, 12-raw-token Java method moved between classes -> 1 exact symbol move
  const jvOldA =
    "public class Box {\n  public int keep() { return 1; }\n  public static final int get() {\n    return value; }\n}\n";
  const jvNewA = "public class Box {\n  public int keep() { return 1; }\n}\n";
  const jvOldB = "public class Box {\n  public int other() { return 2; }\n}\n";
  const jvNewB =
    "public class Box {\n  public int other() { return 2; }\n  public static final int get() {\n    return value; }\n}\n";
  const jvDiff = `diff --git a/A.java b/A.java
--- a/A.java
+++ b/A.java
@@ -1,5 +1,3 @@
 public class Box {
   public int keep() { return 1; }
-  public static final int get() {
-    return value; }
 }
diff --git a/B.java b/B.java
--- a/B.java
+++ b/B.java
@@ -1,3 +1,5 @@
 public class Box {
   public int other() { return 2; }
+  public static final int get() {
+    return value; }
 }
`;
  const jvRes = detectMoves(
    parseDiff(jvDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      ["A.java", { oldOutline: await out(jvOldA, "java"), newOutline: await out(jvNewA, "java") }],
      ["B.java", { oldOutline: await out(jvOldB, "java"), newOutline: await out(jvNewB, "java") }],
    ]),
  );
  assert.equal(jvRes.moves.length, 1);
  assert.equal(jvRes.moves[0]!.kind, "exact");
  assert.deepEqual(jvRes.moves[0]!.symbol, {
    kind: "method",
    oldName: "Box.get",
    newName: "Box.get",
    changes: [],
  });

  // B5.2: Raw-token tie-break prefers re-indented partner (all raw tokens preserved) over signature-changed partner (`export` dropped)
  const tbOldA =
    'export function formatSlug(raw: string): string {\n  const clean = raw.trim().toLowerCase();\n  return clean.replace(/\\s+/g, "-");\n}\nconst keep = 1;\n';
  const tbNewA = "const keep = 1;\n";
  const tbNewB = [
    "function formatSlug(raw: string): string {",
    "  const clean = raw.trim().toLowerCase();",
    '  return clean.replace(/\\s+/g, "-");',
    "}",
    "  export function formatSlug(raw: string): string {",
    "    const clean = raw.trim().toLowerCase();",
    '    return clean.replace(/\\s+/g, "-");',
    "  }",
    "",
  ].join("\n");
  const tbDiff = `diff --git a/src/old.ts b/src/old.ts
--- a/src/old.ts
+++ b/src/old.ts
@@ -1,5 +1,1 @@
-export function formatSlug(raw: string): string {
-  const clean = raw.trim().toLowerCase();
-  return clean.replace(/\\s+/g, "-");
-}
 const keep = 1;
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,8 @@
+function formatSlug(raw: string): string {
+  const clean = raw.trim().toLowerCase();
+  return clean.replace(/\\s+/g, "-");
+}
+  export function formatSlug(raw: string): string {
+    const clean = raw.trim().toLowerCase();
+    return clean.replace(/\\s+/g, "-");
+  }
`;
  const tbRes = detectMoves(
    parseDiff(tbDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "src/old.ts",
        {
          oldOutline: await out(tbOldA, "typescript"),
          newOutline: await out(tbNewA, "typescript"),
        },
      ],
      ["src/new.ts", { oldOutline: null, newOutline: await out(tbNewB, "typescript") }],
    ]),
  );
  assert.equal(tbRes.moves.length, 1);
  assert.deepEqual(tbRes.moves[0]!.target, { path: "src/new.ts", startLine: 5, endLine: 8 });
  assert.deepEqual(tbRes.moves[0]!.symbol?.changes, ["reindented"]);
});

void test("above-floor partial declarations, 2-line 1->N & N->1 copies/consolidations, and C++ templates / SQL / GraphQL / TS top-level tests", async () => {
  const engine = createEngine({ grammarsDir: testGrammarsDir() });
  const out = async (code: string, lang: string): Promise<ServerBlobOutline> => ({
    blob: "b",
    language: lang,
    symbols: (await engine.extractOutline(code, lang))!,
  });

  // 1) Round-2 B1: 2-line (>= 12-token) destructured binding (`standalone: false`) from SERVER_DEFAULTS -> CLIENT_OVERRIDES -> 0 moves
  const b1OldA = [
    "export const {",
    "  KEEP_A,",
    "  retryPolicy = {",
    "    retries: 3, timeoutMs: 5_000, jitter: 0.2 },",
    "} = SERVER_DEFAULTS;",
    "",
  ].join("\n");
  const b1NewA = "export const {\n  KEEP_A,\n} = SERVER_DEFAULTS;\n";
  const b1OldB = "let {\n  KEEP_B,\n} = CLIENT_OVERRIDES;\n";
  const b1NewB = [
    "let {",
    "  KEEP_B,",
    "  retryPolicy = {",
    "    retries: 3, timeoutMs: 5_000, jitter: 0.2 },",
    "} = CLIENT_OVERRIDES;",
    "",
  ].join("\n");
  const b1Diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,5 +1,3 @@
 export const {
   KEEP_A,
-  retryPolicy = {
-    retries: 3, timeoutMs: 5_000, jitter: 0.2 },
 } = SERVER_DEFAULTS;
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,3 +1,5 @@
 let {
   KEEP_B,
+  retryPolicy = {
+    retries: 3, timeoutMs: 5_000, jitter: 0.2 },
 } = CLIENT_OVERRIDES;
`;
  const b1Res = detectMoves(
    parseDiff(b1Diff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.ts",
        {
          oldOutline: await out(b1OldA, "typescript"),
          newOutline: await out(b1NewA, "typescript"),
        },
      ],
      [
        "b.ts",
        {
          oldOutline: await out(b1OldB, "typescript"),
          newOutline: await out(b1NewB, "typescript"),
        },
      ],
    ]),
  );
  assert.equal(b1Res.moves.length, 0);

  // Also 2-line (>= 12-token) multi-declarator (`standalone: false`) `export const KEEP_A = 1,\n  RETRY_DELAYS = ...` -> `let KEEP_B = 2,\n  RETRY_DELAYS = ...` -> 0 moves
  const b1MultiOldA =
    "export const KEEP_A = 1,\n  RETRY_DELAYS = [\n    100, 200, 400, 800, 1600, 3200 ];\n";
  const b1MultiNewA = "export const KEEP_A = 1;\n";
  const b1MultiOldB = "let KEEP_B = 2;\n";
  const b1MultiNewB =
    "let KEEP_B = 2,\n  RETRY_DELAYS = [\n    100, 200, 400, 800, 1600, 3200 ];\n";
  const b1MultiDiff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,3 +1,1 @@
-export const KEEP_A = 1,
-  RETRY_DELAYS = [
-    100, 200, 400, 800, 1600, 3200 ];
+export const KEEP_A = 1;
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,1 +1,3 @@
-let KEEP_B = 2;
+let KEEP_B = 2,
+  RETRY_DELAYS = [
+    100, 200, 400, 800, 1600, 3200 ];
`;
  const b1MultiRes = detectMoves(
    parseDiff(b1MultiDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.ts",
        {
          oldOutline: await out(b1MultiOldA, "typescript"),
          newOutline: await out(b1MultiNewA, "typescript"),
        },
      ],
      [
        "b.ts",
        {
          oldOutline: await out(b1MultiOldB, "typescript"),
          newOutline: await out(b1MultiNewB, "typescript"),
        },
      ],
    ]),
  );
  assert.equal(b1MultiRes.moves.length, 0);

  // Meanwhile, an above-floor object-literal method (`standalone: true, moduleScope: false`) still pairs above the floor
  const objMethodOldA = [
    "export const HANDLERS_A = {",
    "  keep() { return 1; },",
    "  dispatch(queue: string[], limit: number): string[] {",
    "    const slice = queue.slice(0, limit);",
    "    return slice.map((x) => x.trim());",
    "  },",
    "};",
    "",
  ].join("\n");
  const objMethodNewA = "export const HANDLERS_A = {\n  keep() { return 1; },\n};\n";
  const objMethodOldB = "export const HANDLERS_B = {\n  other() { return 2; },\n};\n";
  const objMethodNewB = [
    "export const HANDLERS_B = {",
    "  other() { return 2; },",
    "  dispatch(queue: string[], limit: number): string[] {",
    "    const slice = queue.slice(0, limit);",
    "    return slice.map((x) => x.trim().toLowerCase());",
    "  },",
    "};",
    "",
  ].join("\n");
  const objMethodDiff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,7 +1,3 @@
 export const HANDLERS_A = {
   keep() { return 1; },
-  dispatch(queue: string[], limit: number): string[] {
-    const slice = queue.slice(0, limit);
-    return slice.map((x) => x.trim());
-  },
 };
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,3 +1,7 @@
 export const HANDLERS_B = {
   other() { return 2; },
+  dispatch(queue: string[], limit: number): string[] {
+    const slice = queue.slice(0, limit);
+    return slice.map((x) => x.trim().toLowerCase());
+  },
 };
`;
  const objMethodRes = detectMoves(
    parseDiff(objMethodDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.ts",
        {
          oldOutline: await out(objMethodOldA, "typescript"),
          newOutline: await out(objMethodNewA, "typescript"),
        },
      ],
      [
        "b.ts",
        {
          oldOutline: await out(objMethodOldB, "typescript"),
          newOutline: await out(objMethodNewB, "typescript"),
        },
      ],
    ]),
  );
  assert.equal(objMethodRes.moves.length, 1);
  assert.equal(objMethodRes.moves[0]!.symbol?.oldName, "HANDLERS_A.dispatch");
  assert.equal(objMethodRes.moves[0]!.symbol?.newName, "HANDLERS_B.dispatch");

  // 2) Round-2 B2: 2-line (>= 12-token) 1->2 copy and 2->1 consolidation produce 0 moves
  const fn2 =
    "export const clampRange = (val: number, lo: number, hi: number): number =>\n  Math.min(hi, Math.max(lo, val));\n";
  const copy1to2Diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,3 +1,1 @@
 export const KEEP_A = 1;
-export const clampRange = (val: number, lo: number, hi: number): number =>
-  Math.min(hi, Math.max(lo, val));
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,1 +1,3 @@
 export const KEEP_B = 2;
+export const clampRange = (val: number, lo: number, hi: number): number =>
+  Math.min(hi, Math.max(lo, val));
diff --git a/c.ts b/c.ts
--- a/c.ts
+++ b/c.ts
@@ -1,1 +1,3 @@
 export const KEEP_C = 3;
+export const clampRange = (val: number, lo: number, hi: number): number =>
+  Math.min(hi, Math.max(lo, val));
`;
  const copy1to2Res = detectMoves(
    parseDiff(copy1to2Diff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.ts",
        {
          oldOutline: await out("export const KEEP_A = 1;\n" + fn2, "typescript"),
          newOutline: await out("export const KEEP_A = 1;\n", "typescript"),
        },
      ],
      [
        "b.ts",
        {
          oldOutline: await out("export const KEEP_B = 2;\n", "typescript"),
          newOutline: await out("export const KEEP_B = 2;\n" + fn2, "typescript"),
        },
      ],
      [
        "c.ts",
        {
          oldOutline: await out("export const KEEP_C = 3;\n", "typescript"),
          newOutline: await out("export const KEEP_C = 3;\n" + fn2, "typescript"),
        },
      ],
    ]),
  );
  assert.equal(copy1to2Res.moves.length, 0);

  const fanIn2to1Diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,3 +1,1 @@
 export const KEEP_A = 1;
-export const clampRange = (val: number, lo: number, hi: number): number =>
-  Math.min(hi, Math.max(lo, val));
diff --git a/c.ts b/c.ts
--- a/c.ts
+++ b/c.ts
@@ -1,3 +1,1 @@
 export const KEEP_C = 3;
-export const clampRange = (val: number, lo: number, hi: number): number =>
-  Math.min(hi, Math.max(lo, val));
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,1 +1,3 @@
 export const KEEP_B = 2;
+export const clampRange = (val: number, lo: number, hi: number): number =>
+  Math.min(hi, Math.max(lo, val));
`;
  const fanIn2to1Res = detectMoves(
    parseDiff(fanIn2to1Diff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.ts",
        {
          oldOutline: await out("export const KEEP_A = 1;\n" + fn2, "typescript"),
          newOutline: await out("export const KEEP_A = 1;\n", "typescript"),
        },
      ],
      [
        "c.ts",
        {
          oldOutline: await out("export const KEEP_C = 3;\n" + fn2, "typescript"),
          newOutline: await out("export const KEEP_C = 3;\n", "typescript"),
        },
      ],
      [
        "b.ts",
        {
          oldOutline: await out("export const KEEP_B = 2;\n", "typescript"),
          newOutline: await out("export const KEEP_B = 2;\n" + fn2, "typescript"),
        },
      ],
    ]),
  );
  assert.equal(fanIn2to1Res.moves.length, 0);

  // 3) Round-2 B3.1: C++ template constraint change gives `edited` / `["signature"]` spanning the full template_declaration (never `exact`)
  const cppTplOldA =
    "int keep_a = 1;\ntemplate <typename T>\nT compute_value(T alpha, T beta, T gamma) {\n  return (alpha + beta) * gamma; }\n";
  const cppTplNewA = "int keep_a = 1;\n";
  const cppTplOldB = "int keep_b = 2;\n";
  const cppTplNewB =
    "int keep_b = 2;\ntemplate <std::integral T>\nT compute_value(T alpha, T beta, T gamma) {\n  return (alpha + beta) * gamma; }\n";
  const cppTplDiff = `diff --git a/a.hpp b/a.hpp
--- a/a.hpp
+++ b/a.hpp
@@ -1,4 +1,1 @@
 int keep_a = 1;
-template <typename T>
-T compute_value(T alpha, T beta, T gamma) {
-  return (alpha + beta) * gamma; }
diff --git a/b.hpp b/b.hpp
--- a/b.hpp
+++ b/b.hpp
@@ -1,1 +1,4 @@
 int keep_b = 2;
+template <std::integral T>
+T compute_value(T alpha, T beta, T gamma) {
+  return (alpha + beta) * gamma; }
`;
  const cppTplRes = detectMoves(
    parseDiff(cppTplDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.hpp",
        { oldOutline: await out(cppTplOldA, "cpp"), newOutline: await out(cppTplNewA, "cpp") },
      ],
      [
        "b.hpp",
        { oldOutline: await out(cppTplOldB, "cpp"), newOutline: await out(cppTplNewB, "cpp") },
      ],
    ]),
  );
  assert.equal(cppTplRes.moves.length, 1);
  assert.equal(cppTplRes.moves[0]!.kind, "edited");
  assert.deepEqual(cppTplRes.moves[0]!.source, { path: "a.hpp", startLine: 2, endLine: 4 });
  assert.deepEqual(cppTplRes.moves[0]!.target, { path: "b.hpp", startLine: 2, endLine: 4 });
  assert.deepEqual(cppTplRes.moves[0]!.symbol?.changes, ["signature"]);

  // 4) Round-2 B3.2: Below-floor unchanged moves for C++ 1-line template, SQL CREATE INDEX, GraphQL scalar, and TS top-level test(...)
  const cpp1OldA = "int keep_a = 1;\ntemplate <typename T> T clamp_zero(T x) { return x; }\n";
  const cpp1NewA = "int keep_a = 1;\n";
  const cpp1OldB = "int keep_b = 2;\n";
  const cpp1NewB = "int keep_b = 2;\ntemplate <typename T> T clamp_zero(T x) { return x; }\n";
  const cpp1Diff = `diff --git a/a.hpp b/a.hpp
--- a/a.hpp
+++ b/a.hpp
@@ -1,2 +1,1 @@
 int keep_a = 1;
-template <typename T> T clamp_zero(T x) { return x; }
diff --git a/b.hpp b/b.hpp
--- a/b.hpp
+++ b/b.hpp
@@ -1,1 +1,2 @@
 int keep_b = 2;
+template <typename T> T clamp_zero(T x) { return x; }
`;
  const cpp1Res = detectMoves(
    parseDiff(cpp1Diff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      ["a.hpp", { oldOutline: await out(cpp1OldA, "cpp"), newOutline: await out(cpp1NewA, "cpp") }],
      ["b.hpp", { oldOutline: await out(cpp1OldB, "cpp"), newOutline: await out(cpp1NewB, "cpp") }],
    ]),
  );
  assert.equal(cpp1Res.moves.length, 1);
  assert.equal(cpp1Res.moves[0]!.kind, "exact");
  assert.equal(cpp1Res.moves[0]!.symbol?.oldName, "clamp_zero");

  const sqlOldA = "CREATE TABLE keep_a (id INT);\nCREATE INDEX idx_users_email ON users (email);\n";
  const sqlNewA = "CREATE TABLE keep_a (id INT);\n";
  const sqlOldB = "CREATE TABLE keep_b (id INT);\n";
  const sqlNewB = "CREATE TABLE keep_b (id INT);\nCREATE INDEX idx_users_email ON users (email);\n";
  const sqlDiff = `diff --git a/a.sql b/a.sql
--- a/a.sql
+++ b/a.sql
@@ -1,2 +1,1 @@
 CREATE TABLE keep_a (id INT);
-CREATE INDEX idx_users_email ON users (email);
diff --git a/b.sql b/b.sql
--- a/b.sql
+++ b/b.sql
@@ -1,1 +1,2 @@
 CREATE TABLE keep_b (id INT);
+CREATE INDEX idx_users_email ON users (email);
`;
  const sqlRes = detectMoves(
    parseDiff(sqlDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      ["a.sql", { oldOutline: await out(sqlOldA, "sql"), newOutline: await out(sqlNewA, "sql") }],
      ["b.sql", { oldOutline: await out(sqlOldB, "sql"), newOutline: await out(sqlNewB, "sql") }],
    ]),
  );
  assert.equal(sqlRes.moves.length, 1);
  assert.equal(sqlRes.moves[0]!.kind, "exact");
  assert.equal(sqlRes.moves[0]!.symbol?.oldName, "idx_users_email");

  const gqlOldA = "scalar KeepA\nscalar DateTime\n";
  const gqlNewA = "scalar KeepA\n";
  const gqlOldB = "scalar KeepB\n";
  const gqlNewB = "scalar KeepB\nscalar DateTime\n";
  const gqlDiff = `diff --git a/a.graphql b/a.graphql
--- a/a.graphql
+++ b/a.graphql
@@ -1,2 +1,1 @@
 scalar KeepA
-scalar DateTime
diff --git a/b.graphql b/b.graphql
--- a/b.graphql
+++ b/b.graphql
@@ -1,1 +1,2 @@
 scalar KeepB
+scalar DateTime
`;
  const gqlRes = detectMoves(
    parseDiff(gqlDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.graphql",
        { oldOutline: await out(gqlOldA, "graphql"), newOutline: await out(gqlNewA, "graphql") },
      ],
      [
        "b.graphql",
        { oldOutline: await out(gqlOldB, "graphql"), newOutline: await out(gqlNewB, "graphql") },
      ],
    ]),
  );
  assert.equal(gqlRes.moves.length, 1);
  assert.equal(gqlRes.moves[0]!.kind, "exact");
  assert.equal(gqlRes.moves[0]!.symbol?.oldName, "DateTime");

  const testOldA = 'export const KEEP_A = 1;\ntest("rejects empty", () => expect(1).toBe(1));\n';
  const testNewA = "export const KEEP_A = 1;\n";
  const testOldB = "export const KEEP_B = 2;\n";
  const testNewB = 'export const KEEP_B = 2;\ntest("rejects empty", () => expect(1).toBe(1));\n';
  const testDiff = `diff --git a/a.test.ts b/a.test.ts
--- a/a.test.ts
+++ b/a.test.ts
@@ -1,2 +1,1 @@
 export const KEEP_A = 1;
-test("rejects empty", () => expect(1).toBe(1));
diff --git a/b.test.ts b/b.test.ts
--- a/b.test.ts
+++ b/b.test.ts
@@ -1,1 +1,2 @@
 export const KEEP_B = 2;
+test("rejects empty", () => expect(1).toBe(1));
`;
  const testRes = detectMoves(
    parseDiff(testDiff),
    PHASE_B_OPTIONS,
    undefined,
    new Map<string, FileOutlinePair>([
      [
        "a.test.ts",
        {
          oldOutline: await out(testOldA, "typescript"),
          newOutline: await out(testNewA, "typescript"),
        },
      ],
      [
        "b.test.ts",
        {
          oldOutline: await out(testOldB, "typescript"),
          newOutline: await out(testNewB, "typescript"),
        },
      ],
    ]),
  );
  assert.equal(testRes.moves.length, 1);
  assert.equal(testRes.moves[0]!.kind, "exact");
  assert.equal(testRes.moves[0]!.symbol?.oldName, "rejects empty");
});
