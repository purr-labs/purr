import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { MAX_HIGHLIGHT_SNIPPET_CHARS } from "@purr/api-types";
import { escapeHtml } from "@purr/highlight";

import { withEnv } from "./helpers/env.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { CRASH_MARKER } from "./helpers/crashingHighlightWorker.ts";
import { defaultDiskCacheDeps } from "../src/diskCache.ts";
import { grammarForLanguage } from "../src/highlight/policy.ts";
import { HighlightService, MAX_SNIPPET_QUEUE_CHARS } from "../src/highlightService.ts";
import {
  resolveGrammarsDir,
  resolveRuntimeWasm,
  WORKER_RETIRE_THRESHOLD_CHARS,
  type HighlightJob,
  type HighlightResult,
  type HighlightWorkerData,
} from "../src/highlightWorker.ts";

const fakeHighlightLines = (text: string, language: string | null): string[] | null => {
  if (!language || !grammarForLanguage(language)) return null;
  const source = text.endsWith("\n") ? text.slice(0, -1) : text;
  return source.split("\n").map((line) => `<span class="hl-keyword">${escapeHtml(line)}</span>`);
};

void test("highlights in a worker, caches in memory and on disk, and survives a restart", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-");
  const first = new HighlightService({ cacheDir, poolSize: 1 });
  const lines = await first.highlight("abc123", "typescript", async () => "const a = 1;\n");
  assert.match(lines?.[0] ?? "", /hl-keyword/);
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

void test(
  "recovers from a crashed worker without hanging and does not cache the crash failure",
  { timeout: 5000 },
  async (t) => {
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
    assert.equal(
      existsSync(join(cacheDir, "highlight"))
        ? readdirSync(join(cacheDir, "highlight")).filter((f) => f.startsWith("k1")).length
        : 0,
      0,
    );
    // Not cached in memory or on disk: retrying the same blob `k1` succeeds on the replacement worker.
    const retry1 = await service.highlight("k1", "typescript", async () => "const a = 1;\n");
    assert.ok(Array.isArray(retry1));
    assert.match(retry1[0] ?? "", /hl-keyword/);
    const res2 = await service.highlight("k2", "typescript", async () => "const a = 1;\n");
    assert.ok(Array.isArray(res2));
  },
);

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
  assert.match(resGood?.[0] ?? "", /hl-keyword/);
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
  assert.match(lines?.[0] ?? "", /hl-keyword/);
  assert.equal(built.length, 4, "the first job starts the pool");
  await lazy.highlight("lazy2", "typescript", async () => "let b = 2;\n");
  assert.equal(built.length, 4);
});

const fakeWorkerHarness = (
  compute: (job: HighlightJob) => string[] | null = (job) =>
    fakeHighlightLines(job.text, job.language),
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
    job.text === "NULL_FROM_WORKER" ? null : fakeHighlightLines(job.text, job.language),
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
    assert.match(results[0].lines[0] ?? "", /hl-keyword/);
  }
  assert.equal(results[1]?.status, "ok");
  if (results[1]?.status === "ok") {
    assert.equal(results[1].lines.length, 2);
    assert.match(results[1].lines[0] ?? "", /hl-keyword/);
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
    job.text === "WORKER_PLAIN" ? null : fakeHighlightLines(job.text, job.language),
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
    assert.match(retryRes[0].lines[0] ?? "", /hl-keyword/);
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
    assert.match(lines[0] ?? "", /hl-keyword/);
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

const unresolvablePkg = (specifier: string): string => {
  throw new Error(`cannot resolve ${specifier}`);
};

void test("grammars and runtime wasm resolution order: PURR_GRAMMARS_DIR -> bundled ./grammars -> @purr-labs/purr-grammars -> ../grammars/dist -> clear error", (t) => {
  const root = tmpDir(t, "purr-grammars-resolve-");
  const envDir = join(root, "env-grammars");
  const bundleRoot = join(root, "bundle");
  const bundledGrammars = join(bundleRoot, "grammars");
  const pkgRoot = join(root, "pkg-grammars");
  const repoDistDir = join(root, "grammars", "dist");
  const fakeWorkerUrl = pathToFileURL(join(bundleRoot, "highlightWorker.mjs")).href;

  mkdirSync(envDir, { recursive: true });
  mkdirSync(bundledGrammars, { recursive: true });
  mkdirSync(pkgRoot, { recursive: true });
  mkdirSync(repoDistDir, { recursive: true });
  writeFileSync(join(pkgRoot, "package.json"), '{"name":"@purr-labs/purr-grammars"}');

  // 1. PURR_GRAMMARS_DIR wins over bundled ./grammars, package resolution, and ../grammars/dist
  withEnv(t, { PURR_GRAMMARS_DIR: envDir });
  assert.equal(
    resolveGrammarsDir(fakeWorkerUrl, () => pathToFileURL(join(pkgRoot, "package.json")).href),
    envDir,
  );

  // Non-existent PURR_GRAMMARS_DIR fails with a clear error naming the missing path
  withEnv(t, { PURR_GRAMMARS_DIR: join(root, "missing-env-dir") });
  assert.throws(() => resolveGrammarsDir(fakeWorkerUrl), /PURR_GRAMMARS_DIR does not exist/);

  // 2. Without PURR_GRAMMARS_DIR, bundled ./grammars next to worker module wins over package resolution and ../grammars/dist
  withEnv(t, { PURR_GRAMMARS_DIR: undefined });
  assert.equal(
    resolveGrammarsDir(fakeWorkerUrl, () => pathToFileURL(join(pkgRoot, "package.json")).href),
    bundledGrammars,
  );

  // 3. Without PURR_GRAMMARS_DIR or bundled ./grammars, @purr-labs/purr-grammars via import.meta.resolve wins over ../grammars/dist
  rmSync(bundledGrammars, { recursive: true, force: true });
  const resolvePkgStub = (specifier: string): string => {
    if (specifier === "@purr-labs/purr-grammars/package.json") {
      return pathToFileURL(join(pkgRoot, "package.json")).href;
    }
    throw new Error(`cannot resolve ${specifier}`);
  };
  assert.equal(resolveGrammarsDir(fakeWorkerUrl, resolvePkgStub), pkgRoot);
  assert.equal(testGrammarsDir(fakeWorkerUrl, resolvePkgStub), pkgRoot);

  // 4. Without the package, falls back to ../grammars/dist relative to the worker module (`bun grammars/build.ts` default output)
  assert.equal(resolveGrammarsDir(fakeWorkerUrl, unresolvablePkg), repoDistDir);
  assert.equal(testGrammarsDir(fakeWorkerUrl, unresolvablePkg), repoDistDir);

  // 5. When none is found, fails with a clear error naming how to fix it
  rmSync(repoDistDir, { recursive: true, force: true });
  assert.throws(
    () => resolveGrammarsDir(fakeWorkerUrl, unresolvablePkg),
    /install @purr-labs\/purr-grammars.*bun grammars\/build\.ts.*PURR_GRAMMARS_DIR/,
  );

  // 6. Runtime wasm: bundled ./grammars/web-tree-sitter.wasm if present, else web-tree-sitter/web-tree-sitter.wasm
  mkdirSync(bundledGrammars, { recursive: true });
  const bundledWasm = join(bundledGrammars, "web-tree-sitter.wasm");
  writeFileSync(bundledWasm, "wasm");
  assert.equal(resolveRuntimeWasm(fakeWorkerUrl), bundledWasm);

  rmSync(bundledWasm, { force: true });
  const resolvedWasm = resolveRuntimeWasm(fakeWorkerUrl);
  assert.ok(resolvedWasm.endsWith("web-tree-sitter.wasm") && existsSync(resolvedWasm));
});

void test("failure protocol: engine rejection posts { id, error }; blob resolves null without caching and snippet answers busy without caching", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-engine-fail-");
  const partialGrammars = tmpDir(t, "purr-partial-grammars-");
  const realGrammars = testGrammarsDir();

  // Provide typescript highlights.scm without its .wasm so engine.highlightLines rejects
  const tsDir = join(partialGrammars, "typescript");
  mkdirSync(tsDir, { recursive: true });
  cpSync(join(realGrammars, "typescript", "highlights.scm"), join(tsDir, "highlights.scm"));
  withEnv(t, { PURR_GRAMMARS_DIR: partialGrammars });

  const service = new HighlightService({ cacheDir, poolSize: 1 });
  t.after(() => service.stop());

  // 1. Blob highlight resolves null when engine rejects, and is NOT cached in memory or on disk
  let blobLoads = 0;
  const loadTs = async () => {
    blobLoads++;
    return "const a: number = 1;\n";
  };
  const failedBlob = await service.highlight("blob-fail-1", "typescript", loadTs);
  assert.equal(failedBlob, null);
  assert.equal(blobLoads, 1);
  assert.equal(
    existsSync(join(cacheDir, "highlight")) ? readdirSync(join(cacheDir, "highlight")).length : 0,
    0,
    "failed blob highlight must not be written to disk cache",
  );

  // 2. Snippet highlight answers `busy` (never `plain`) when engine rejects, and is NOT cached
  const failedSnippet = await service.highlightSnippet("ts", "const snip = 1;\n");
  assert.deepEqual(failedSnippet, { status: "busy" });

  // 3. Unsupported language (engine returns null without rejecting) stays cacheable null / plain
  let unknownLoads = 0;
  const unsupportedBlob1 = await service.highlight("blob-unknown", "not-a-lang", async () => {
    unknownLoads++;
    return "plain text\n";
  });
  assert.equal(unsupportedBlob1, null);
  assert.equal(unknownLoads, 1);
  const unsupportedBlob2 = await service.highlight("blob-unknown", "not-a-lang", async () => {
    unknownLoads++;
    return "plain text\n";
  });
  assert.equal(unsupportedBlob2, null);
  assert.equal(unknownLoads, 1, "unsupported language null result is cached in memory");

  // 4. Once the missing .wasm is linked in, both the blob and the snippet succeed on the same worker without restarting the service
  symlinkSync(join(realGrammars, "typescript", "typescript.wasm"), join(tsDir, "typescript.wasm"));

  const recoveredBlob = await service.highlight("blob-fail-1", "typescript", loadTs);
  assert.equal(blobLoads, 2, "failed blob was not cached in memory so load() ran again");
  assert.deepEqual(recoveredBlob, [
    '<span class="hl-keyword">const</span> a: <span class="hl-builtin">number</span> = <span class="hl-attr">1</span>;',
  ]);

  const recoveredSnippet = await service.highlightSnippet("ts", "const snip = 1;\n");
  assert.deepEqual(recoveredSnippet, {
    status: "ok",
    lines: ['<span class="hl-keyword">const</span> snip = <span class="hl-attr">1</span>;'],
  });
});

void test("recycling (§4.5): two queued jobs across a recycle each get their own result on real workers, and large failed jobs also recycle", async (t) => {
  assert.equal(WORKER_RETIRE_THRESHOLD_CHARS, 512 * 1024);
  const cacheDir = tmpDir(t, "purr-highlight-recycle-real-");
  const partialGrammars = tmpDir(t, "purr-recycle-fail-grammars-");
  const realGrammars = testGrammarsDir();
  symlinkSync(join(realGrammars, "markdown"), join(partialGrammars, "markdown"));
  symlinkSync(join(realGrammars, "markdown_inline"), join(partialGrammars, "markdown_inline"));
  symlinkSync(join(realGrammars, "typescript"), join(partialGrammars, "typescript"));
  withEnv(t, { PURR_GRAMMARS_DIR: partialGrammars });

  const createdWorkers: Worker[] = [];
  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    createWorker: (url) => {
      const w = new Worker(url, {
        workerData: { retireThresholdChars: 60 } satisfies HighlightWorkerData,
      });
      createdWorkers.push(w);
      return w;
    },
  });
  t.after(() => service.stop());

  const largeCode = `const largeValue = 100; // ${"x".repeat(80)}\n`;
  assert.ok(largeCode.length > 60);
  const smallCode = "const successorValue = 200;\n";
  assert.ok(smallCode.length <= 60);

  const [res1, res2] = await Promise.all([
    service.highlight("recycle-blob-1", "typescript", async () => largeCode),
    service.highlight("recycle-blob-2", "typescript", async () => smallCode),
  ]);

  // The service resolves the large job before it retires and replaces the
  // worker (§4.5), so the replacement may appear a moment after both results.
  for (let waited = 0; createdWorkers.length < 2 && waited < 2000; waited += 10) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(createdWorkers.length, 2, "large job retired worker 1 and started worker 2");
  assert.match(
    res1?.[0] ?? "",
    /<span class="hl-keyword">const<\/span> largeValue = <span class="hl-attr">100<\/span>;/,
  );
  assert.deepEqual(res2, [
    '<span class="hl-keyword">const</span> successorValue = <span class="hl-attr">200</span>;',
  ]);

  // A failed job whose input exceeds retireThresholdChars (e.g. a large Markdown doc that parsed
  // the host tree before failing on a missing injected grammar) also retires its worker.
  const largeFailingMd = `# Doc\n\n\`\`\`python\ndef f():\n    return 1\n\`\`\`\n${"filler\n".repeat(20)}`;
  assert.ok(largeFailingMd.length > 60);
  const failedLarge = await service.highlight(
    "recycle-fail-md",
    "markdown",
    async () => largeFailingMd,
  );
  assert.equal(failedLarge, null);
  const afterFail = await service.highlight(
    "recycle-after-fail",
    "typescript",
    async () => smallCode,
  );
  assert.deepEqual(afterFail, [
    '<span class="hl-keyword">const</span> successorValue = <span class="hl-attr">200</span>;',
  ]);
  assert.equal(createdWorkers.length, 3, "large failed job also retired its worker");
});

void test("recycling pre-warm: replacement worker loads retired worker's grammars before its first job, and warm-up with a missing grammar does not crash the worker", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-recycle-warm-");
  const scratchGrammars = tmpDir(t, "purr-warm-grammars-");
  const realGrammars = testGrammarsDir();
  for (const id of ["typescript", "markdown", "markdown_inline", "python", "json"] as const) {
    cpSync(join(realGrammars, id), join(scratchGrammars, id), { recursive: true });
  }
  withEnv(t, { PURR_GRAMMARS_DIR: scratchGrammars });

  const resultsByWorker: HighlightResult[][] = [];
  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    createWorker: (url) => {
      const w = new Worker(url, {
        workerData: { retireThresholdChars: 80 } satisfies HighlightWorkerData,
      });
      const bucket: HighlightResult[] = [];
      resultsByWorker.push(bucket);
      w.on("message", (msg: HighlightResult) => {
        bucket.push(msg);
      });
      return w;
    },
  });
  t.after(() => service.stop());

  // 1. On Worker 1, highlight a large Markdown file with a fenced Python block (> 80 chars),
  //    which loads markdown, markdown_inline, and python, and retires Worker 1.
  //    Concurrently queue a small JSON job so it is dispatched to replacement Worker 2 during warm-up.
  const largeMdWithPy = `# Title\n\nIntro **bold**.\n\n\`\`\`python\ndef compute():\n    return 42\n\`\`\`\n${"filler line\n".repeat(6)}`;
  assert.ok(largeMdWithPy.length > 80);

  const loaded1 = Promise.withResolvers<void>();
  const p1 = service.highlight("warm-md-1", "markdown", async () => {
    queueMicrotask(() => loaded1.resolve());
    return largeMdWithPy;
  });
  await loaded1.promise;
  await new Promise((r) => setImmediate(r));

  const p2 = service.highlight("warm-json-2", "json", async () => '{"ok": true}\n');
  const [mdLines, jsonLines] = await Promise.all([p1, p2]);

  assert.ok(mdLines);
  assert.match(
    mdLines[5] ?? "",
    /<span class="hl-keyword">def<\/span> <span class="hl-fn">compute<\/span>/,
  );
  assert.deepEqual(jsonLines, [
    '{<span class="hl-string">&quot;ok&quot;</span>: <span class="hl-builtin">true</span>}',
  ]);

  assert.equal(resultsByWorker.length, 2, "Worker 1 retired and Worker 2 started");
  const worker1Retire = resultsByWorker[0]?.[0];
  assert.equal(worker1Retire?.retire, true);
  assert.deepEqual(worker1Retire?.loadedGrammars?.toSorted(), [
    "markdown",
    "markdown_inline",
    "python",
  ]);

  // Worker 2 was only asked to highlight `json`, yet its first result already has Worker 1's
  // `markdown`, `markdown_inline`, and `python` grammars loaded from the warm-up message!
  const worker2First = resultsByWorker[1]?.[0];
  assert.ok(worker2First);
  assert.deepEqual(
    worker2First.loadedGrammars?.toSorted(),
    ["json", "markdown", "markdown_inline", "python"],
    "replacement worker pre-warmed all of the retired worker's grammars before/at its first job",
  );

  // 2. Now remove python's .wasm before triggering a second recycle on Worker 2:
  //    Worker 3's warm-up will fail on `python` (must not crash Worker 3), still warm `typescript`
  //    and `json`, succeed on a subsequent `typescript` job, and surface the failure on a `python` job.
  rmSync(join(scratchGrammars, "python", "python.wasm"), { force: true });

  const largeTs = `export const bigVal: number = 123; // ${"x".repeat(70)}\n`;
  assert.ok(largeTs.length > 80);
  const tsRes = await service.highlight("warm-ts-retire-2", "typescript", async () => largeTs);
  assert.ok(tsRes);

  // Next job runs on replacement Worker 3 after its warm-up encountered missing python.wasm:
  const afterBrokenWarm = await service.highlight(
    "warm-ts-on-w3",
    "typescript",
    async () => "const alive = 1;\n",
  );
  assert.deepEqual(afterBrokenWarm, [
    '<span class="hl-keyword">const</span> alive = <span class="hl-attr">1</span>;',
  ]);
  assert.equal(
    resultsByWorker.length,
    3,
    "Worker 3 handled the job without crashing on warm-up failure",
  );
  const worker3First = resultsByWorker[2]?.[0];
  assert.ok(
    worker3First?.loadedGrammars?.includes("json"),
    "valid grammars in the same warm-up still loaded",
  );
  assert.equal(
    worker3First?.loadedGrammars?.includes("python"),
    false,
    "missing grammar failed warm-up without crashing",
  );

  // And a subsequent job for the missing `python` grammar surfaces the load failure as today:
  const pyFailBlob = await service.highlight(
    "warm-py-fail-w3",
    "python",
    async () => "def broken():\n    return 0\n",
  );
  assert.equal(pyFailBlob, null);
  const pyFailSnip = await service.highlightSnippet("python", "def broken():\n    return 0\n");
  assert.deepEqual(pyFailSnip, { status: "busy" });
});

void test("recycling (§4.5): slot stays retiring (not free) while terminating, and retired worker exit/message/error cannot fail successor's job", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-recycle-gen-");
  interface FakeWorkerInstance extends EventEmitter {
    id: number;
    dispatched: HighlightJob[];
    terminateGate: PromiseWithResolvers<number>;
    terminateCalled: boolean;
  }
  const workers: FakeWorkerInstance[] = [];

  const createWorker = (): Worker => {
    const emitter = new EventEmitter();
    const id = workers.length + 1;
    const terminateGate = Promise.withResolvers<number>();
    const instance = Object.assign(emitter, {
      id,
      dispatched: [] as HighlightJob[],
      terminateGate,
      terminateCalled: false,
      ref: () => instance,
      unref: () => instance,
      terminate: () => {
        instance.terminateCalled = true;
        return terminateGate.promise;
      },
      postMessage: (job: HighlightJob) => {
        instance.dispatched.push(job);
      },
    });
    workers.push(instance);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- controlled Worker double for recycling lifecycle test
    return instance as unknown as Worker;
  };

  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    createWorker,
  });
  t.after(() => {
    for (const w of workers) w.terminateGate.resolve(0);
    return service.stop();
  });

  // Queue two blob jobs in deterministic order on a poolSize=1 service.
  const loaded1 = Promise.withResolvers<void>();
  const p1 = service.highlight("job1", "typescript", async () => {
    queueMicrotask(() => loaded1.resolve());
    return "const first = 1;\n";
  });
  await loaded1.promise;
  await new Promise((r) => setImmediate(r));

  const loaded2 = Promise.withResolvers<void>();
  const p2 = service.highlight("job2", "typescript", async () => {
    queueMicrotask(() => loaded2.resolve());
    return "const second = 2;\n";
  });
  await loaded2.promise;
  await new Promise((r) => setImmediate(r));

  assert.equal(workers.length, 1);
  const worker1 = workers[0]!;
  assert.equal(worker1.dispatched.length, 1);
  const job1 = worker1.dispatched[0]!;

  // Worker 1 finishes job 1 with `retire: true`.
  worker1.emit("message", {
    id: job1.id,
    lines: ['<span class="hl-keyword">const</span> first = 1;'],
    retire: true,
  } satisfies HighlightResult);

  // Step 1: job 1 resolves immediately with its result.
  const res1 = await p1;
  assert.deepEqual(res1, ['<span class="hl-keyword">const</span> first = 1;']);

  // Step 2 & 3: while worker 1's terminate() is still pending, the slot is retiring (not free):
  // job 2 must NOT have been dispatched to worker 1, and a newly queued job 3 must also wait.
  assert.equal(worker1.terminateCalled, true);
  assert.equal(worker1.dispatched.length, 1, "retiring worker must not receive queued job 2");
  assert.equal(workers.length, 1, "replacement worker waits until old worker terminates");

  // Emit late events from retired worker 1 while terminating: they must be ignored.
  worker1.emit("exit", 1);
  worker1.emit("error", new Error("late error from retired worker 1"));

  // Now complete worker 1's termination: replacement worker 2 starts and pumps job 2.
  worker1.terminateGate.resolve(0);
  await new Promise((r) => setImmediate(r));

  assert.equal(workers.length, 2, "replacement worker 2 started after terminate()");
  const worker2 = workers[1]!;
  assert.equal(worker2.dispatched.length, 1, "job 2 pumped onto replacement worker 2");
  const job2 = worker2.dispatched[0]!;

  // While job 2 is in flight on worker 2, retired worker 1 emits a late exit, error, and forged message for job 2:
  // all must be ignored because worker 1's generation is retired.
  worker1.emit("exit", 1);
  worker1.emit("error", new Error("retired crash"));
  worker1.emit("message", { id: job2.id, error: "forged failure from retired worker" });
  assert.equal(workers.length, 2, "retired worker exit did not spawn a 3rd worker");

  // Worker 2 finishes job 2 normally.
  worker2.emit("message", {
    id: job2.id,
    lines: ['<span class="hl-keyword">const</span> second = 2;'],
  } satisfies HighlightResult);

  const res2 = await p2;
  assert.deepEqual(res2, ['<span class="hl-keyword">const</span> second = 2;']);
});

void test("recycling (§4.5): stop() during a recycle settles queued jobs and does not spawn a replacement worker", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-recycle-stop-");
  const terminateGate = Promise.withResolvers<number>();
  let workerCount = 0;
  let worker1Emitter: EventEmitter | null = null;
  let firstJob: HighlightJob | null = null;

  const createWorker = (): Worker => {
    workerCount++;
    const emitter = new EventEmitter();
    worker1Emitter = emitter;
    const instance = Object.assign(emitter, {
      ref: () => instance,
      unref: () => instance,
      terminate: () => terminateGate.promise,
      postMessage: (job: HighlightJob) => {
        firstJob = job;
      },
    });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- controlled Worker double
    return instance as unknown as Worker;
  };

  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    createWorker,
  });

  const loaded1 = Promise.withResolvers<void>();
  const p1 = service.highlight("stop-job1", "typescript", async () => {
    queueMicrotask(() => loaded1.resolve());
    return "const a = 1;\n";
  });
  await loaded1.promise;
  await new Promise((r) => setImmediate(r));

  const loaded2 = Promise.withResolvers<void>();
  const p2 = service.highlight("stop-job2", "typescript", async () => {
    queueMicrotask(() => loaded2.resolve());
    return "const b = 2;\n";
  });
  const pSnip = service.highlightSnippet("ts", "const snip = 3;\n");
  await loaded2.promise;
  await new Promise((r) => setImmediate(r));

  assert.ok(firstJob && worker1Emitter);
  // Worker 1 completes job 1 with retire: true; recycle begins and awaits terminateGate.promise.
  (worker1Emitter as EventEmitter).emit("message", {
    id: (firstJob as HighlightJob).id,
    lines: ['<span class="hl-keyword">const</span> a = 1;'],
    retire: true,
  } satisfies HighlightResult);

  assert.deepEqual(await p1, ['<span class="hl-keyword">const</span> a = 1;']);

  // Call stop() while recycle is in flight (awaiting terminateGate.promise).
  const stopPromise = service.stop();
  terminateGate.resolve(0);
  await stopPromise;

  const [res2, snipRes] = await Promise.all([p2, pSnip]);
  assert.equal(res2, null);
  assert.deepEqual(snipRes, { status: "plain" });
  assert.equal(workerCount, 1, "no replacement worker was created after stop()");
});
