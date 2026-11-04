import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";

import { MAX_HIGHLIGHT_SNIPPET_CHARS } from "@purr/api-types";
import { highlightLines } from "@purr/highlight";

import { tmpDir } from "./helpers/tmp.ts";
import { CRASH_MARKER } from "./helpers/crashingHighlightWorker.ts";
import { defaultDiskCacheDeps } from "../src/diskCache.ts";
import { HighlightService, MAX_SNIPPET_QUEUE_CHARS } from "../src/highlightService.ts";
import type { HighlightJob, HighlightResult } from "../src/highlightWorker.ts";

void test("highlights in a worker, caches in memory and on disk, and survives a restart", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-");
  const first = new HighlightService({ cacheDir, poolSize: 1 });
  const lines = await first.highlight("abc123", "typescript", async () => "const a = 1;\n");
  assert.match(lines?.[0] ?? "", /hljs-keyword/);
  assert.equal(readdirSync(join(cacheDir, "highlight")).length, 1);
  await first.stop();
  const second = new HighlightService({ cacheDir, poolSize: 1 });
  t.after(() => second.stop());
  // The text differs, but the blob id is the same: the disk cache answers.
  const cached = await second.highlight("abc123", "typescript", async () => "SOMETHING ELSE\n");
  assert.deepEqual(cached, lines);
});

// A blob's highlighting is keyed by its oid, so a cache hit needs nothing of
// the blob: reading it (a git spawn and the whole file) is for a miss only.
void test("a cache hit, in memory or on disk, never reads the blob", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-");
  const first = new HighlightService({ cacheDir, poolSize: 1 });
  let reads = 0;
  const load = (): Promise<string> => {
    reads++;
    return Promise.resolve("const a = 1;\n");
  };
  await first.highlight("hit", "typescript", load);
  assert.equal(reads, 1);
  await first.highlight("hit", "typescript", load);
  assert.equal(reads, 1, "memory hit");
  await first.stop();
  const second = new HighlightService({ cacheDir, poolSize: 1 });
  t.after(() => second.stop());
  await second.highlight("hit", "typescript", load);
  assert.equal(reads, 1, "disk hit");
});

void test("concurrent requests for one blob share one job", async (t) => {
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-highlight-"),
    poolSize: 1,
  });
  t.after(() => service.stop());
  const [a, b] = await Promise.all([
    service.highlight("dup", "typescript", async () => "let x = 1;\n"),
    service.highlight("dup", "typescript", async () => "let x = 1;\n"),
  ]);
  assert.equal(a, b);
});

void test("a cache directory that cannot be written still answers", async (t) => {
  const dir = tmpDir(t, "purr-highlight-file-");
  const file = join(dir, "not-a-dir");
  writeFileSync(file, "not a directory");
  const service = new HighlightService({ cacheDir: file, poolSize: 1 });
  t.after(() => service.stop());
  const lines = await service.highlight("x", "typescript", async () => "const a = 1;\n");
  assert.equal(lines?.length, 1);
});

void test("recovers from a crashed worker without hanging", { timeout: 5000 }, async (t) => {
  rmSync(CRASH_MARKER, { force: true });
  t.after(() => rmSync(CRASH_MARKER, { force: true }));
  const cacheDir = tmpDir(t, "purr-highlight-crash-");
  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    workerUrl: new URL("./helpers/crashingHighlightWorker.ts", import.meta.url),
  });
  t.after(() => service.stop());
  const res1 = await service.highlight("k1", "typescript", async () => "const a = 1;\n");
  assert.equal(res1, null);
  assert.equal(await service.highlight("k1", "typescript", async () => "const a = 1;\n"), null);
  assert.equal(
    existsSync(join(cacheDir, "highlight"))
      ? readdirSync(join(cacheDir, "highlight")).filter((f) => f.startsWith("k1")).length
      : 0,
    0,
  );
  const res2 = await service.highlight("k2", "typescript", async () => "const a = 1;\n");
  assert.ok(Array.isArray(res2));
});

void test(
  "a snippet whose worker crashes answers busy and is not cached",
  { timeout: 5000 },
  async (t) => {
    rmSync(CRASH_MARKER, { force: true });
    t.after(() => rmSync(CRASH_MARKER, { force: true }));
    const service = new HighlightService({
      cacheDir: tmpDir(t, "purr-highlight-snippet-crash-"),
      poolSize: 1,
      workerUrl: new URL("./helpers/crashingHighlightWorker.ts", import.meta.url),
    });
    t.after(() => service.stop());
    // The first job crashes its worker: transient, so `busy` (the client retries).
    assert.deepEqual(await service.highlightSnippet("ts", "const a = 1;\n"), { status: "busy" });
    // Not cached: the same snippet runs again on the replacement worker.
    const again = await service.highlightSnippet("ts", "const a = 1;\n");
    assert.equal(again.status, "ok");
  },
);

void test(
  "settles in-flight and queued jobs when the service stops",
  { timeout: 5000 },
  async (t) => {
    const cacheDir = tmpDir(t, "purr-highlight-stop-");
    const service = new HighlightService({ cacheDir, poolSize: 1 });
    const big = "const a = 1;\n".repeat(50_000);
    const p1 = service.highlight("in-flight", "typescript", async () => big);
    const p2 = service.highlight("queued", "typescript", async () => "const b = 2;\n");
    // Give fromDisk microtasks time to settle so p1 is in flight on the worker and p2 is queued
    await new Promise((resolve) => setTimeout(resolve, 10));
    await service.stop();
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.ok(res1 === null || Array.isArray(res1));
    assert.ok(res2 === null || Array.isArray(res2));
  },
);

const dirBytes = (dir: string): number =>
  readdirSync(dir).reduce((total, name) => total + statSync(join(dir, name)).size, 0);

const text = (n: number): string => `const value${n} = ${n};\n`.repeat(40);
const big = (name: string): string => `const ${name} = 1;\n`.repeat(40);

void test("the disk cache stays under its byte cap, evicting the least recently used entries", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-cap-");
  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    maxDiskBytes: 6_000,
    sweepIntervalMs: 0,
  });
  t.after(() => service.stop());
  for (let n = 0; n < 8; n++) {
    await service.highlight(`blob${n}`, "typescript", async () => text(n));
    // Distinct mtimes, so "least recently used" is well defined.
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  const dir = join(cacheDir, "highlight");
  assert.ok(dirBytes(dir) <= 6_000, `disk cache is ${dirBytes(dir)} bytes, over its 6000-byte cap`);
  const kept = readdirSync(dir);
  assert.ok(
    kept.some((name) => name.startsWith("blob7-")),
    "the newest entry is kept",
  );
  assert.ok(!kept.some((name) => name.startsWith("blob0-")), "the oldest entry is evicted");
});

void test("a disk entry is written atomically: to a temporary file, then renamed into place", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-atomic-");
  const writes: string[] = [];
  const renames: [string, string][] = [];
  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    diskDeps: {
      ...defaultDiskCacheDeps,
      writeFileSync: (path, content) => {
        writes.push(path);
        defaultDiskCacheDeps.writeFileSync(path, content);
      },
      renameSync: (from, to) => {
        renames.push([from, to]);
        defaultDiskCacheDeps.renameSync(from, to);
      },
    },
  });
  t.after(() => service.stop());
  await service.highlight("atomic", "typescript", async () => "const a = 1;\n");
  const final = readdirSync(join(cacheDir, "highlight")).filter((name) => name.endsWith(".json"));
  assert.equal(final.length, 1);
  const target = join(cacheDir, "highlight", final[0]!);
  assert.ok(!writes.includes(target), "never written in place");
  assert.deepEqual(
    renames.map(([, to]) => to),
    [target],
  );
  assert.ok(renames[0]![0].endsWith(".tmp"));
});

void test("the memory cache is capped by bytes as well as entries", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-membytes-");
  const service = new HighlightService({ cacheDir, poolSize: 1, maxMemoryBytes: 3_000 });
  t.after(() => service.stop());
  await service.highlight("first", "typescript", async () => big("alpha"));
  await service.highlight("second", "typescript", async () => big("beta"));
  // Both entries together are over the memory cap, so "first" left memory; with
  // its disk entry gone too, asking again computes it afresh from the new text.
  rmSync(join(cacheDir, "highlight"), { recursive: true, force: true });
  const again = await service.highlight("first", "typescript", async () => big("gamma"));
  assert.match(again?.[0] ?? "", /gamma/);
});

void test("rejection in load does not trigger unhandled rejection from the detached finally guard", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-boom-");
  const service = new HighlightService({ cacheDir, poolSize: 1 });
  t.after(() => service.stop());

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  await assert.rejects(
    service.highlight("boom-key", "typescript", () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);

  const resGood = await service.highlight("good-job", "typescript", async () => "const a = 1;\n");
  assert.ok(Array.isArray(resGood));
  assert.match(resGood?.[0] ?? "", /hljs-keyword/);
});

// Every test server builds a HighlightService, and most never highlight: its
// workers start on the first job, or when the app warms them at launch.
void test("starts its workers on warm() or the first job, once", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-lazy-");
  const built: URL[] = [];
  const createWorker = (url: URL) => {
    built.push(url);
    return new Worker(url);
  };

  const idle = new HighlightService({ cacheDir, poolSize: 2, createWorker });
  assert.equal(built.length, 0);
  await idle.stop();
  idle.warm();
  assert.equal(built.length, 0, "a stopped service starts nothing");

  const warmed = new HighlightService({ cacheDir, poolSize: 2, createWorker });
  t.after(() => warmed.stop());
  warmed.warm();
  assert.equal(built.length, 2);
  warmed.warm();
  assert.equal(built.length, 2, "warming twice starts no more");

  const lazy = new HighlightService({ cacheDir, poolSize: 2, createWorker });
  t.after(() => lazy.stop());
  assert.equal(built.length, 2);
  const lines = await lazy.highlight("lazy1", "typescript", async () => "const a = 1;\n");
  assert.match(lines?.[0] ?? "", /hljs-keyword/);
  assert.equal(built.length, 4, "the first job starts the pool");
  await lazy.highlight("lazy2", "typescript", async () => "let b = 2;\n");
  assert.equal(built.length, 4);
});

const fakeWorkerHarness = (
  compute: (job: HighlightJob) => string[] | null = (job) => highlightLines(job.text, job.language),
) => {
  const dispatched: HighlightJob[] = [];
  const pending: { job: HighlightJob; flush: () => void }[] = [];
  let autoFlush = true;

  const createWorker = (): Worker => {
    const emitter = new EventEmitter();
    const worker = Object.assign(emitter, {
      ref: () => worker,
      unref: () => worker,
      terminate: () => Promise.resolve(0),
      postMessage: (job: HighlightJob) => {
        dispatched.push(job);
        const flush = () => {
          const result: HighlightResult = { id: job.id, lines: compute(job) };
          emitter.emit("message", result);
        };
        if (autoFlush) {
          queueMicrotask(flush);
        } else {
          pending.push({ job, flush });
        }
      },
    });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake Worker double for HighlightService DI
    return worker as unknown as Worker;
  };

  return {
    dispatched,
    pending,
    createWorker,
    hold: () => {
      autoFlush = false;
    },
    releaseAll: () => {
      autoFlush = true;
      while (pending.length > 0) {
        pending.shift()?.flush();
      }
    },
    step: () => {
      pending.shift()?.flush();
    },
  };
};

void test("snippets: highlights known languages as ok, unknown/oversized/worker-null as plain", async (t) => {
  const cacheDir = tmpDir(t, "purr-snippet-basic-");
  const harness = fakeWorkerHarness((job) =>
    job.text === "NULL_FROM_WORKER" ? null : highlightLines(job.text, job.language),
  );
  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    createWorker: harness.createWorker,
  });
  t.after(() => service.stop());

  const oversized = "x".repeat(MAX_HIGHLIGHT_SNIPPET_CHARS + 1);
  const results = await service.highlightSnippets([
    { language: "ts", text: "const x = 1;\n" },
    { language: "python", text: "def f():\n  return 1\n" },
    { language: "unknown-lang", text: "const y = 2;\n" },
    { language: "", text: "plain fence\n" },
    { language: "ts", text: oversized },
    { language: "ts", text: "NULL_FROM_WORKER" },
  ]);

  assert.equal(results[0]?.status, "ok");
  if (results[0]?.status === "ok") {
    assert.equal(results[0].lines.length, 1);
    assert.match(results[0].lines[0] ?? "", /hljs-keyword/);
  }
  assert.equal(results[1]?.status, "ok");
  if (results[1]?.status === "ok") {
    assert.equal(results[1].lines.length, 2);
    assert.match(results[1].lines[0] ?? "", /hljs-keyword/);
  }
  assert.deepEqual(results[2], { status: "plain" });
  assert.deepEqual(results[3], { status: "plain" });
  assert.deepEqual(results[4], { status: "plain" });
  assert.deepEqual(results[5], { status: "plain" });
  // Only the 3 valid <=64KB snippets with known languages ran on the worker.
  assert.equal(harness.dispatched.length, 3);
});

void test("snippets: cache hit avoids a second worker job for both ok and plain", async (t) => {
  const cacheDir = tmpDir(t, "purr-snippet-cache-");
  const harness = fakeWorkerHarness((job) =>
    job.text === "WORKER_PLAIN" ? null : highlightLines(job.text, job.language),
  );
  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    createWorker: harness.createWorker,
  });
  t.after(() => service.stop());

  const first = await service.highlightSnippets([
    { language: "ts", text: "const cached = true;\n" },
    { language: "ts", text: "WORKER_PLAIN" },
  ]);
  assert.equal(first[0]?.status, "ok");
  assert.deepEqual(first[1], { status: "plain" });
  assert.equal(harness.dispatched.length, 2);

  // Repeat using both "ts" and its alias "typescript" (resolves to the same language key)
  const second = await service.highlightSnippets([
    { language: "typescript", text: "const cached = true;\n" },
    { language: "ts", text: "WORKER_PLAIN" },
  ]);
  assert.deepEqual(second, first);
  assert.equal(harness.dispatched.length, 2, "cached ok and plain results dispatch no new job");
});

void test("snippets: identical concurrent snippets share one worker job", async (t) => {
  const cacheDir = tmpDir(t, "purr-snippet-dedup-");
  const harness = fakeWorkerHarness();
  harness.hold();
  const service = new HighlightService({
    cacheDir,
    poolSize: 2,
    createWorker: harness.createWorker,
  });
  t.after(() => service.stop());

  const p1 = service.highlightSnippets([
    { language: "ts", text: "const shared = 42;\n" },
    { language: "typescript", text: "const shared = 42;\n" },
  ]);
  const p2 = service.highlightSnippets([{ language: "ts", text: "const shared = 42;\n" }]);

  assert.equal(
    harness.dispatched.length,
    1,
    "only one worker job dispatched for identical snippets",
  );
  harness.releaseAll();

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1[0]?.status, "ok");
  assert.deepEqual(r1[0], r1[1]);
  assert.deepEqual(r1[0], r2[0]);
});

void test("snippets: answers busy when snippet queue would exceed 2 MB, and never caches busy", async (t) => {
  const cacheDir = tmpDir(t, "purr-snippet-busy-");
  const harness = fakeWorkerHarness();
  harness.hold();
  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    createWorker: harness.createWorker,
  });
  t.after(() => service.stop());

  // Occupy the single worker with an initial snippet job.
  const inFlight = service.highlightSnippets([{ language: "ts", text: "const running = 0;\n" }]);
  assert.equal(harness.dispatched.length, 1);

  // Queue 32 distinct snippets of 64 KB each = 2,048 KB (exact 2 MB cap).
  const chunkSize = MAX_HIGHLIGHT_SNIPPET_CHARS;
  const countAtCap = MAX_SNIPPET_QUEUE_CHARS / chunkSize;
  assert.equal(countAtCap, 32);

  const queuedPromises = Array.from({ length: countAtCap }, (_, i) => {
    const prefix = `const v${i} = 1;`;
    const padded = prefix + " ".repeat(chunkSize - prefix.length);
    return service.highlightSnippets([{ language: "ts", text: padded }]);
  });

  // The snippet queue now holds exactly 2 MB. Even a 1-char new snippet overflows and answers busy immediately.
  const overflowSnippet = { language: "ts", text: "const retryMe = 99;\n" };
  const busyPromise = service.highlightSnippets([overflowSnippet]);

  // Release the worker so the queue drains.
  harness.releaseAll();
  const busyRes = await busyPromise;
  assert.deepEqual(busyRes, [{ status: "busy" }]);
  await inFlight;
  const settledQueued = await Promise.all(queuedPromises);
  for (const res of settledQueued) {
    assert.equal(res[0]?.status, "ok");
  }

  // Asking for `overflowSnippet` again now succeeds with `ok` because `busy` was not cached.
  const retryRes = await service.highlightSnippets([overflowSnippet]);
  assert.equal(retryRes[0]?.status, "ok");
  if (retryRes[0]?.status === "ok") {
    assert.match(retryRes[0].lines[0] ?? "", /hljs-keyword/);
  }
});

void test("priority: a queued blob job dispatches before earlier-queued snippets", async (t) => {
  const cacheDir = tmpDir(t, "purr-snippet-priority-");
  const harness = fakeWorkerHarness();
  harness.hold();
  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    createWorker: harness.createWorker,
  });
  t.after(() => service.stop());

  // 1. Occupy the worker with an initial job.
  const firstSnip = service.highlightSnippets([{ language: "ts", text: "const first = 0;\n" }]);
  assert.equal(harness.dispatched.length, 1);
  assert.equal(harness.dispatched[0]?.text, "const first = 0;\n");

  // 2. Queue two snippet jobs while the worker is busy.
  const queuedSnips = service.highlightSnippets([
    { language: "ts", text: "const snip1 = 1;\n" },
    { language: "ts", text: "const snip2 = 2;\n" },
  ]);

  // 3. Queue a blob job AFTER the snippet jobs, and wait until its `load()` has resolved so it is in `this.queue`.
  const loaded = Promise.withResolvers<void>();
  const queuedBlob = service.highlight("blob-prio", "typescript", async () => {
    queueMicrotask(() => loaded.resolve());
    return "const blobFirst = 99;\n";
  });
  await loaded.promise;
  await new Promise((r) => setImmediate(r));

  // Still only the initial job has been dispatched.
  assert.equal(harness.dispatched.length, 1);

  // 4. Finish the initial job: the blob job must dispatch NEXT, before snip1 and snip2.
  harness.step();
  await firstSnip;
  assert.equal(harness.dispatched.length, 2);
  assert.equal(
    harness.dispatched[1]?.text,
    "const blobFirst = 99;\n",
    "queued blob job dispatches before earlier-queued snippets",
  );

  // 5. Finish the rest and verify all complete in expected order.
  harness.releaseAll();
  const [blobLines, snipResults] = await Promise.all([queuedBlob, queuedSnips]);
  assert.match(blobLines?.[0] ?? "", /blobFirst/);
  assert.equal(snipResults[0]?.status, "ok");
  assert.equal(snipResults[1]?.status, "ok");
  assert.deepEqual(
    harness.dispatched.map((j) => j.text),
    ["const first = 0;\n", "const blobFirst = 99;\n", "const snip1 = 1;\n", "const snip2 = 2;\n"],
  );
});

void test("cancellation: aborting a request drops its still-queued snippet jobs and discards running ones", async (t) => {
  const cacheDir = tmpDir(t, "purr-snippet-abort-");
  const harness = fakeWorkerHarness();
  harness.hold();
  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    createWorker: harness.createWorker,
  });
  t.after(() => service.stop());

  const controller = new AbortController();
  // Snippet 1 starts running on the worker immediately; snippets 2 and 3 sit in snippetQueue.
  const abortedBatch = service.highlightSnippets(
    [
      { language: "ts", text: "const runningAborted = 1;\n" },
      { language: "ts", text: "const queuedAbortedA = 2;\n" },
      { language: "ts", text: "const queuedAbortedB = 3;\n" },
    ],
    controller.signal,
  );

  assert.equal(harness.dispatched.length, 1);
  assert.equal(harness.dispatched[0]?.text, "const runningAborted = 1;\n");

  // Also queue a shared snippet from a second non-aborted caller alongside the aborted caller.
  const sharedController = new AbortController();
  const sharedAborted = service.highlightSnippets(
    [{ language: "ts", text: "const sharedSurvives = 4;\n" }],
    sharedController.signal,
  );
  const sharedKept = service.highlightSnippets([
    { language: "ts", text: "const sharedSurvives = 4;\n" },
  ]);

  // Abort the first batch and the first caller of the shared snippet.
  controller.abort();
  sharedController.abort();
  await abortedBatch;
  await sharedAborted;

  // Release the worker: runningAborted finishes, queuedAbortedA and queuedAbortedB must NEVER dispatch,
  // and sharedSurvives must dispatch because `sharedKept` is still waiting on it.
  harness.releaseAll();
  const keptResult = await sharedKept;
  assert.equal(keptResult[0]?.status, "ok");
  assert.deepEqual(
    harness.dispatched.map((j) => j.text),
    ["const runningAborted = 1;\n", "const sharedSurvives = 4;\n"],
    "still-queued aborted snippet jobs were dropped from the queue",
  );

  // And `runningAborted`'s result was discarded (not cached): asking for it now dispatches a fresh job.
  const afterDiscard = await service.highlightSnippets([
    { language: "ts", text: "const runningAborted = 1;\n" },
  ]);
  assert.equal(afterDiscard[0]?.status, "ok");
  assert.equal(harness.dispatched.length, 3, "discarded running job was not cached");
});

void test("sustained stream of distinct snippets alongside blob highlights keeps queue and cache bounded and blob highlights completing", async (t) => {
  const cacheDir = tmpDir(t, "purr-snippet-stream-");
  const harness = fakeWorkerHarness();
  const maxCache = 500;
  const service = new HighlightService({
    cacheDir,
    poolSize: 2,
    createWorker: harness.createWorker,
    maxSnippetCacheEntries: maxCache,
    // Cap queue to 4 KB in this test so concurrent bursts also exercise `busy` shedding.
    maxSnippetQueueChars: 4 * 1024,
  });
  t.after(() => service.stop());

  const totalWaves = 55;
  const perWave = 12; // 660 snippets total across waves; each wave fits under 4 KB so > 500 settle into the cache
  const blobResults: (string[] | null)[] = [];
  let busySeen = 0;

  for (let wave = 0; wave < totalWaves; wave++) {
    const waveTasks = Array.from({ length: perWave }, (_, j) => {
      const idx = wave * perWave + j;
      const code = `const snippetVar${idx} = ${idx}; // ${"x".repeat(200)}\n`;
      return service.highlightSnippets([{ language: "ts", text: code }]);
    });
    if (wave === 0) {
      // Also fire an overload burst during wave 0 to verify `busy` shedding alongside blob highlights.
      const burst = Array.from({ length: 30 }, (_, b) =>
        service.highlightSnippets([
          { language: "ts", text: `const burst${b} = ${b}; // ${"y".repeat(200)}\n` },
        ]),
      );
      const burstRes = await Promise.all(burst);
      busySeen += burstRes.filter((r) => r[0]?.status === "busy").length;
    }
    if (wave % 5 === 0) {
      const blobPromise = service.highlight(
        `stream-blob-${wave}`,
        "typescript",
        async () => `export const blob${wave} = ${wave};\n`,
      );
      const [waveSettled, blobLines] = await Promise.all([Promise.all(waveTasks), blobPromise]);
      assert.equal(waveSettled.length, perWave);
      blobResults.push(blobLines);
    } else {
      await Promise.all(waveTasks);
    }
  }

  assert.ok(busySeen > 0, "overload burst shed excess snippets with busy");

  // Every blob highlight completed with highlighted HTML.
  assert.equal(blobResults.length, totalWaves / 5);
  for (const lines of blobResults) {
    assert.ok(Array.isArray(lines) && lines.length === 1);
    assert.match(lines[0] ?? "", /hljs-keyword/);
  }

  // Queue drained back to 0 chars.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- inspecting internal queue char counter in test
  const queueChars = (service as unknown as { snippetQueueChars: number }).snippetQueueChars;
  assert.equal(queueChars, 0);

  // The snippet cache evicted older entries to stay at or under 500 entries:
  // the newest settled snippet is a cache hit (0 new dispatches), while the earliest is evicted (1 new dispatch).
  const beforeNewest = harness.dispatched.length;
  const lastIdx = totalWaves * perWave - 1;
  const lastCode = `const snippetVar${lastIdx} = ${lastIdx}; // ${"x".repeat(200)}\n`;
  await service.highlightSnippets([{ language: "ts", text: lastCode }]);
  assert.equal(harness.dispatched.length, beforeNewest, "newest entry stays cached");

  const firstCode = `const snippetVar0 = 0; // ${"x".repeat(200)}\n`;
  await service.highlightSnippets([{ language: "ts", text: firstCode }]);
  assert.equal(
    harness.dispatched.length,
    beforeNewest + 1,
    "oldest entry beyond 500 cap was evicted",
  );
});
