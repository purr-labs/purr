import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { LineRun } from "@purr/api-types";
import { tmpDir } from "./helpers/tmp.ts";
import { createDisposerScope } from "../src/cache.ts";
import { HighlightService, formattingCacheKey } from "../src/highlightService.ts";
import { createHighlightSides } from "../src/highlightSides.ts";
import { MAX_HIGHLIGHT_CHARS } from "../src/highlight/policy.ts";

void test("HighlightService.formatting runs worker job, caches per-run verdicts on disk in formatting/, and serves memory/disk hits without reloading", async (t) => {
  const cacheDir = tmpDir(t, "purr-hl-formatting-");
  const first = new HighlightService({ cacheDir, poolSize: 1 });

  const oldCode = [
    "export class ReviewScheduler {",
    "  snapshot() {",
    "    return {",
    "      queued: this.queue.map((job) => job.pr),",
    "      running: this.running,",
    "    };",
    "  }",
    "  count() {",
    "    return 1;",
    "  }",
    "}",
    "",
  ].join("\n");

  const newCode = [
    "export class ReviewScheduler {",
    "  snapshot() {",
    "    return { queued: this.queue.map((job) => job.pr), running: this.running };",
    "  }",
    "  count() {",
    "    return 2;",
    "  }",
    "}",
    "",
  ].join("\n");

  const candidateRuns: LineRun[] = [
    { oldStart: 3, oldEnd: 6, newStart: 3, newEnd: 3 },
    { oldStart: 9, oldEnd: 9, newStart: 6, newEnd: 6 },
  ];

  let oldLoads = 0;
  let newLoads = 0;
  const res1 = await first.formatting(
    "old-blob-1",
    "new-blob-1",
    "typescript",
    candidateRuns,
    async () => {
      oldLoads++;
      return oldCode;
    },
    async () => {
      newLoads++;
      return newCode;
    },
  );

  assert.deepEqual(res1, [{ oldStart: 3, oldEnd: 6, newStart: 3, newEnd: 3 }]);
  assert.equal(oldLoads, 1);
  assert.equal(newLoads, 1);

  // Memory cache hit does not call loadOld / loadNew
  const res2 = await first.formatting(
    "old-blob-1",
    "new-blob-1",
    "typescript",
    candidateRuns,
    async () => {
      oldLoads++;
      throw new Error("should not reload old blob on memory hit");
    },
    async () => {
      newLoads++;
      throw new Error("should not reload new blob on memory hit");
    },
  );
  assert.deepEqual(res2, [{ oldStart: 3, oldEnd: 6, newStart: 3, newEnd: 3 }]);
  assert.equal(oldLoads, 1);
  assert.equal(newLoads, 1);

  // Separate directory on disk (`cacheDir/formatting/`) with its own key
  const fmtDir = join(cacheDir, "formatting");
  assert.equal(existsSync(fmtDir), true);
  const fmtFiles = readdirSync(fmtDir).filter((f) => f.endsWith(".json"));
  assert.equal(fmtFiles.length, 1);
  assert.equal(fmtFiles[0], `${formattingCacheKey("old-blob-1", "new-blob-1", "typescript")}.json`);
  assert.equal(existsSync(join(cacheDir, "highlight")), false);
  assert.equal(existsSync(join(cacheDir, "outline")), false);

  await first.stop();

  // Disk cache hit across service restart does not call loadOld / loadNew
  const second = new HighlightService({ cacheDir, poolSize: 1 });
  t.after(() => second.stop());

  const res3 = await second.formatting(
    "old-blob-1",
    "new-blob-1",
    "typescript",
    candidateRuns,
    async () => {
      oldLoads++;
      throw new Error("should not reload old blob on disk hit");
    },
    async () => {
      newLoads++;
      throw new Error("should not reload new blob on disk hit");
    },
  );
  assert.deepEqual(res3, [{ oldStart: 3, oldEnd: 6, newStart: 3, newEnd: 3 }]);
  assert.equal(oldLoads, 1);
  assert.equal(newLoads, 1);
});

void test("per-run verdicts on disk and in memory compute missing runs when asked for a larger run set, and transient load failures are not cached", async (t) => {
  const cacheDir = tmpDir(t, "purr-hl-fmt-verdicts-");
  const oldCode = ["a(b, c);", "keep();", "const x = [", "  1,", "  2,", "];", ""].join("\n");
  const newCode = ["a(", "  b,", "  c,", ");", "keep();", "const x = [1, 2];", ""].join("\n");

  const runsA: LineRun[] = [{ oldStart: 3, oldEnd: 6, newStart: 6, newEnd: 6 }];
  const runsB: LineRun[] = [
    { oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 4 },
    { oldStart: 3, oldEnd: 6, newStart: 6, newEnd: 6 },
  ];

  const s1 = new HighlightService({ cacheDir, poolSize: 1 });
  // 1. Transient load failure returns [] and is NOT cached as unclassifiable
  const failedAttempt = await s1.formatting(
    "old-b6",
    "new-b6",
    "typescript",
    runsA,
    async () => {
      throw new Error("transient git failure");
    },
    async () => newCode,
  );
  assert.deepEqual(failedAttempt, []);

  // 2. Subsequent call for runsA succeeds and caches verdict for runsA on disk
  const a = await s1.formatting(
    "old-b6",
    "new-b6",
    "typescript",
    runsA,
    async () => oldCode,
    async () => newCode,
  );
  assert.deepEqual(a, runsA);

  // 3. Same process asking for runsB (superset) computes the missing run and returns both
  const bSame = await s1.formatting(
    "old-b6",
    "new-b6",
    "typescript",
    runsB,
    async () => oldCode,
    async () => newCode,
  );
  assert.deepEqual(bSame, runsB);
  await s1.stop();

  // 4. Fresh cacheDir: classify runsA only, stop, restart, then ask for runsB -> must load once and return both runsB!
  const cacheDir2 = tmpDir(t, "purr-hl-fmt-verdicts-restart-");
  const s2 = new HighlightService({ cacheDir: cacheDir2, poolSize: 1 });
  await s2.formatting(
    "old-b6",
    "new-b6",
    "typescript",
    runsA,
    async () => oldCode,
    async () => newCode,
  );
  await s2.stop();

  const s3 = new HighlightService({ cacheDir: cacheDir2, poolSize: 1 });
  t.after(() => s3.stop());
  let loadsAfterRestart = 0;
  const bAfterRestart = await s3.formatting(
    "old-b6",
    "new-b6",
    "typescript",
    runsB,
    async () => {
      loadsAfterRestart++;
      return oldCode;
    },
    async () => newCode,
  );
  assert.equal(loadsAfterRestart, 1);
  assert.deepEqual(bAfterRestart, runsB);
});

void test("HighlightService.formatting runs at background priority and never delays foreground highlight jobs", async (t) => {
  const cacheDir = tmpDir(t, "purr-hl-formatting-prio-");
  const service = new HighlightService({ cacheDir, poolSize: 1 });
  t.after(() => service.stop());

  // Warm the worker so grammar loading is done before the priority race
  await service.highlight("blob-warm", "typescript", async () => "export const w = 0;\n");

  const order: string[] = [];

  // 1. Occupy the single worker slot with a foreground highlight job
  const firstLoaded = Promise.withResolvers<void>();
  const firstHighlight = service
    .highlight("blob-first", "typescript", async () => {
      firstLoaded.resolve();
      return "export const first = 1;\n";
    })
    .then((res) => {
      order.push("first-highlight");
      return res;
    });
  await firstLoaded.promise;
  await Promise.resolve();

  // 2. Start a background formatting job and wait until its loadOld/loadNew have resolved
  //    so it is guaranteed to be pushed into the queue BEFORE fgHighlight is even called.
  let notifyFormattingLoaded!: () => void;
  const formattingLoaded = new Promise<void>((resolve) => {
    notifyFormattingLoaded = resolve;
  });

  const bgFormatting = service
    .formatting(
      "old-bg",
      "new-bg",
      "typescript",
      [{ oldStart: 1, oldEnd: 2, newStart: 1, newEnd: 1 }],
      async () => "export const x =\n  1;\n",
      async () => {
        notifyFormattingLoaded();
        return "export const x = 1;\n";
      },
    )
    .then((res) => {
      order.push("bg-formatting");
      return res;
    });

  await formattingLoaded;
  // Yield one microtask so computeFormatting has pushed the job into backgroundQueue
  await Promise.resolve();

  // 3. Now enqueue a foreground highlight job: it MUST jump ahead of the already-queued bgFormatting job!
  const fgHighlight = service
    .highlight("blob-second", "typescript", async () => "export const second = 2;\n")
    .then((res) => {
      order.push("second-highlight");
      return res;
    });

  const [, fmtRuns, hlLines] = await Promise.all([firstHighlight, bgFormatting, fgHighlight]);
  assert.deepEqual(fmtRuns, [{ oldStart: 1, oldEnd: 2, newStart: 1, newEnd: 1 }]);
  assert.equal(hlLines?.length, 1);
  assert.deepEqual(order, ["first-highlight", "second-highlight", "bg-formatting"]);
});

void test("createHighlightSides.formatting enforces whitespaceSignificant and generated gates in one place", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let serviceCalls = 0;
  const sides = createHighlightSides(
    {
      highlight: async () => null,
      formatting: async (_oldBlob, _newBlob, _lang, runs) => {
        serviceCalls++;
        return [...runs];
      },
    },
    {
      resolveRev: async (rev) => rev,
      blobsAt: async (_rev, paths) => Object.fromEntries(paths.map((p) => [p, `oid-${p}`])),
      generatedAttrs: async (_rev, paths) =>
        Object.fromEntries(paths.map((p) => [p, p.includes("gen")])),
      blobContents: () => Promise.resolve(new Map()),
      blobContent: async () => "const a = 1;\n",
    },
    { scope },
  );

  const runs: LineRun[] = [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1 }];
  const rev1 = "1111111111111111111111111111111111111111";
  const rev2 = "2222222222222222222222222222222222222222";

  // 1. whitespaceSignificant side (even when paired with .ts so languageFor resolves "typescript") is rejected
  const wsRes = await sides.formatting(
    "/repo",
    { rev: rev1, path: "src/script.py" },
    { rev: rev2, path: "src/script.ts" },
    runs,
  );
  assert.deepEqual(wsRes, []);
  assert.equal(serviceCalls, 0);

  // 2. Generated file is rejected
  const genRes = await sides.formatting(
    "/repo",
    { rev: rev1, path: "src/gen.ts" },
    { rev: rev2, path: "src/gen.ts" },
    runs,
  );
  assert.deepEqual(genRes, []);
  assert.equal(serviceCalls, 0);

  // 3. Normal eligible TypeScript file delegates to service.formatting
  const okRes = await sides.formatting(
    "/repo",
    { rev: rev1, path: "src/ok.ts" },
    { rev: rev2, path: "src/ok.ts" },
    runs,
  );
  assert.deepEqual(okRes, runs);
  assert.equal(serviceCalls, 1);
});

void test("HighlightService.formatting caches null on disk for oversized files and returns []", async (t) => {
  const cacheDir = tmpDir(t, "purr-hl-formatting-huge-");
  const first = new HighlightService({ cacheDir, poolSize: 1 });

  const huge = "x".repeat(MAX_HIGHLIGHT_CHARS + 10);
  const runs: LineRun[] = [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1 }];
  let loads = 0;

  const res1 = await first.formatting(
    "old-huge",
    "new-huge",
    "typescript",
    runs,
    async () => {
      loads++;
      return huge;
    },
    async () => {
      loads++;
      return "const x = 1;\n";
    },
  );
  assert.deepEqual(res1, []);
  assert.equal(loads, 2);

  await first.stop();

  const second = new HighlightService({ cacheDir, poolSize: 1 });
  t.after(() => second.stop());

  const res2 = await second.formatting(
    "old-huge",
    "new-huge",
    "typescript",
    runs,
    async () => {
      loads++;
      return huge;
    },
    async () => {
      loads++;
      return "const x = 1;\n";
    },
  );
  assert.deepEqual(res2, []);
  assert.equal(loads, 2);
});

void test("HighlightService.formatting invokes onBackgroundComplete only when authoritative verdicts are newly stored, preventing transient-failure refetch loops", async (t) => {
  const cacheDir = tmpDir(t, "purr-hl-fmt-bg-complete-");
  const service = new HighlightService({ cacheDir, poolSize: 1 });
  t.after(() => service.stop());

  const runs: LineRun[] = [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1 }];
  let events = 0;
  let loads = 0;

  // 1. Transient load failures must NOT invoke onBackgroundComplete
  for (let i = 0; i < 3; i++) {
    const res = await service.formatting(
      "old-transient",
      "new-transient",
      "typescript",
      runs,
      async () => {
        loads++;
        throw new Error("transient git failure");
      },
      async () => "f(1);\n",
      "background",
      () => {
        events++;
      },
    );
    assert.deepEqual(res, []);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(loads, 3);
  assert.equal(events, 0);

  // 2. Successful background computation newly stores verdicts and invokes onBackgroundComplete once
  let notifyDone!: (settled: LineRun[]) => void;
  const settledPromise = new Promise<LineRun[]>((resolve) => {
    notifyDone = resolve;
  });
  const immediateRes = await service.formatting(
    "old-transient",
    "new-transient",
    "typescript",
    runs,
    async () => {
      loads++;
      return "f(1);\n";
    },
    async () => "  f(1);\n",
    "background",
    (settled) => {
      events++;
      notifyDone(settled);
    },
  );
  assert.deepEqual(immediateRes, []);
  const settledRuns = await settledPromise;
  assert.deepEqual(settledRuns, runs);
  assert.equal(events, 1);

  // 3. Subsequent cached call returns runs immediately without firing onBackgroundComplete again
  const cachedRes = await service.formatting(
    "old-transient",
    "new-transient",
    "typescript",
    runs,
    async () => {
      throw new Error("should not reload cached blob");
    },
    async () => {
      throw new Error("should not reload cached blob");
    },
    "background",
    () => {
      events++;
    },
  );
  assert.deepEqual(cachedRes, runs);
  assert.equal(events, 1);

  // 4. Concurrent callers sharing the same (oldBlob, newBlob, language) and runs both receive
  //    their completion callback when the shared in-flight job finishes storing verdicts.
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const sharedRuns: LineRun[] = [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 4 }];
  const notifiedPaths: string[] = [];
  let sharedLoads = 0;
  const loadSharedOld = async () => {
    sharedLoads++;
    await gate;
    return "f(a, b);\n";
  };
  const loadSharedNew = async () => {
    await gate;
    return "f(\n  a,\n  b,\n);\n";
  };

  const resA = await service.formatting(
    "same-old",
    "same-new",
    "typescript",
    sharedRuns,
    loadSharedOld,
    loadSharedNew,
    "background",
    () => {
      notifiedPaths.push("a.ts");
    },
  );
  const resB = await service.formatting(
    "same-old",
    "same-new",
    "typescript",
    sharedRuns,
    loadSharedOld,
    loadSharedNew,
    "background",
    () => {
      notifiedPaths.push("b.ts");
    },
  );
  assert.deepEqual(resA, []);
  assert.deepEqual(resB, []);

  releaseGate();
  const authoritative = await service.formatting(
    "same-old",
    "same-new",
    "typescript",
    sharedRuns,
    loadSharedOld,
    loadSharedNew,
  );
  assert.deepEqual(authoritative, sharedRuns);
  await Promise.resolve();
  assert.equal(sharedLoads, 1);
  assert.deepEqual(notifiedPaths, ["a.ts", "b.ts"]);
});
