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
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { MAX_HIGHLIGHT_SNIPPET_CHARS } from "@purr/api-types";
import { escapeHtml } from "@purr/highlight";

import { withEnv } from "./helpers/env.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { CRASH_MARKER } from "./helpers/crashOnFirstJob.ts";
import { defaultDiskCacheDeps } from "../src/diskCache.ts";
import { createEngine } from "../src/highlight/engine.ts";
import { grammarForLanguage, type GrammarId } from "../src/highlight/policy.ts";
import {
  blocksCacheKey,
  BlocksUnavailableError,
  HighlightService,
  MAX_SNIPPET_QUEUE_CHARS,
} from "../src/highlightService.ts";
import {
  handleJob,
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

/** Polls `condition` until it holds, failing after `timeoutMs`. */
const waitFor = async (condition: () => boolean, timeoutMs = 2000): Promise<void> => {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor: condition never held");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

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

void test("grammars and runtime wasm resolution order: PURR_GRAMMARS_DIR -> bundled ./grammars -> ../grammars/dist -> clear error", (t) => {
  const root = tmpDir(t, "purr-grammars-resolve-");
  const envDir = join(root, "env-grammars");
  const bundleRoot = join(root, "bundle");
  const bundledGrammars = join(bundleRoot, "grammars");
  const repoDistDir = join(root, "grammars", "dist");
  const fakeWorkerUrl = pathToFileURL(join(bundleRoot, "highlightWorker.mjs")).href;

  mkdirSync(envDir, { recursive: true });
  mkdirSync(bundledGrammars, { recursive: true });
  mkdirSync(repoDistDir, { recursive: true });

  // 1. PURR_GRAMMARS_DIR wins over bundled ./grammars and ../grammars/dist
  withEnv(t, { PURR_GRAMMARS_DIR: envDir });
  assert.equal(resolveGrammarsDir(fakeWorkerUrl), envDir);

  // Non-existent PURR_GRAMMARS_DIR fails with a clear error naming the missing path
  withEnv(t, { PURR_GRAMMARS_DIR: join(root, "missing-env-dir") });
  assert.throws(() => resolveGrammarsDir(fakeWorkerUrl), /PURR_GRAMMARS_DIR does not exist/);

  // 2. Without PURR_GRAMMARS_DIR, bundled ./grammars next to worker module wins over ../grammars/dist
  withEnv(t, { PURR_GRAMMARS_DIR: undefined });
  assert.equal(resolveGrammarsDir(fakeWorkerUrl), bundledGrammars);

  // 3. Without PURR_GRAMMARS_DIR or bundled ./grammars, falls back to ../grammars/dist relative to the worker module (`bun run build:grammars` output)
  rmSync(bundledGrammars, { recursive: true, force: true });
  assert.equal(resolveGrammarsDir(fakeWorkerUrl), repoDistDir);
  assert.equal(testGrammarsDir(fakeWorkerUrl), repoDistDir);

  // 4. When none is found, fails with a clear error naming how to fix it
  rmSync(repoDistDir, { recursive: true, force: true });
  assert.throws(
    () => resolveGrammarsDir(fakeWorkerUrl),
    /bun run build:grammars.*PURR_GRAMMARS_DIR/,
  );

  // 5. Runtime wasm: bundled ./grammars/web-tree-sitter.wasm if present, else web-tree-sitter/web-tree-sitter.wasm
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

void test("recycling (§4.5): real workers serve queued work before idle replacement, and large failed jobs also recycle", async (t) => {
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
    recycleIdleMs: 0,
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

  // The large job's worker is due for replacement; it serves the queued small
  // job first and is replaced once the pool is idle (§4.5).
  await waitFor(() => createdWorkers.length === 2);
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
  await waitFor(() => createdWorkers.length === 3);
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
    recycleIdleMs: 0,
    createWorker: (url) => {
      const w = new Worker(url, {
        workerData: { retireThresholdChars: 80 } satisfies HighlightWorkerData,
      });
      const bucket: HighlightResult[] = [];
      resultsByWorker.push(bucket);
      w.on("message", (msg: HighlightResult | { type: "warmed" }) => {
        if ("id" in msg) bucket.push(msg);
      });
      return w;
    },
  });
  t.after(() => service.stop());

  // 1. On Worker 1, highlight a large Markdown file with a fenced Python block (> 80 chars),
  //    which loads markdown, markdown_inline, and python, and retires Worker 1 once the
  //    pool is idle. A small JSON job is then replacement Worker 2's first job.
  const largeMdWithPy = `# Title\n\nIntro **bold**.\n\n\`\`\`python\ndef compute():\n    return 42\n\`\`\`\n${"filler line\n".repeat(6)}`;
  assert.ok(largeMdWithPy.length > 80);

  const mdLines = await service.highlight("warm-md-1", "markdown", async () => largeMdWithPy);
  await waitFor(() => resultsByWorker.length === 2);
  const jsonLines = await service.highlight("warm-json-2", "json", async () => '{"ok": true}\n');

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
  await waitFor(() => resultsByWorker.length === 3);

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

/** Pool workers whose jobs the test finishes by hand, optionally with `retire: true`. */
const recyclingWorkers = () => {
  interface FakeWorker {
    jobs: HighlightJob[];
    warmUps: number;
    terminated: boolean;
    /** Finishes `job`; `retire` also reports `loadedGrammars` (defaulting to TypeScript). */
    finish: (job: HighlightJob, retire?: boolean, loadedGrammars?: GrammarId[]) => void;
    warmed: () => void;
    crash: () => void;
    emit: EventEmitter["emit"];
  }
  const workers: FakeWorker[] = [];
  const terminateGate = { promise: Promise.resolve(0) };
  const createWorker = (): Worker => {
    const emitter = new EventEmitter();
    const fake: FakeWorker = {
      jobs: [],
      warmUps: 0,
      terminated: false,
      finish: (job, retire = false, loadedGrammars = ["typescript"]) => {
        const result: HighlightResult = { id: job.id, lines: [job.text.trim()] };
        emitter.emit(
          "message",
          retire
            ? loadedGrammars.length > 0
              ? { ...result, retire: true, loadedGrammars }
              : { ...result, retire: true }
            : result,
        );
      },
      warmed: () => {
        emitter.emit("message", { type: "warmed" });
      },
      crash: () => {
        emitter.emit("exit", 1);
      },
      emit: emitter.emit.bind(emitter),
    };
    const worker = Object.assign(emitter, {
      ref: () => worker,
      unref: () => worker,
      terminate: () => {
        fake.terminated = true;
        return terminateGate.promise;
      },
      postMessage: (message: HighlightJob | { type: "warm" }) => {
        if ("type" in message) fake.warmUps++;
        else fake.jobs.push(message);
      },
    });
    workers.push(fake);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- controlled Worker double for recycling
    return worker as unknown as Worker;
  };
  return { workers, createWorker, terminateGate };
};

void test("recycling (§4.5): slot stays retiring (not free) while terminating, and retired worker exit/message/error cannot fail successor's job", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-recycle-gen-");
  const { workers, createWorker, terminateGate } = recyclingWorkers();
  const gate = Promise.withResolvers<number>();
  terminateGate.promise = gate.promise;

  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    recycleIdleMs: 0,
    createWorker,
  });
  t.after(() => {
    gate.resolve(0);
    return service.stop();
  });

  const p1 = service.highlight("job1", "typescript", async () => "const first = 1;\n");
  await waitFor(() => workers[0]?.jobs.length === 1);
  assert.equal(workers.length, 1);
  const worker1 = workers[0]!;
  const job1 = worker1.jobs[0]!;

  // Worker 1 finishes job 1 with `retire: true` (and no grammars to warm).
  worker1.finish(job1, true, []);

  // Job 1 resolves with its result; with nothing queued, the idle pool starts the recycle.
  const res1 = await p1;
  assert.deepEqual(res1, ["const first = 1;"]);
  await waitFor(() => worker1.terminated);

  // While worker 1's terminate() is still pending, the slot is retiring (not free):
  // a job queued now must wait for the replacement.
  const p2 = service.highlight("job2", "typescript", async () => "const second = 2;\n");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(worker1.jobs.length, 1, "retiring worker must not receive queued job 2");
  assert.equal(workers.length, 1, "replacement worker waits until old worker terminates");

  // Emit late events from retired worker 1 while terminating: they must be ignored.
  worker1.emit("exit", 1);
  worker1.emit("error", new Error("late error from retired worker 1"));

  // Now complete worker 1's termination: replacement worker 2 starts and pumps job 2.
  gate.resolve(0);
  await new Promise((r) => setImmediate(r));

  assert.equal(workers.length, 2, "replacement worker 2 started after terminate()");
  const worker2 = workers[1]!;
  assert.equal(worker2.jobs.length, 1, "job 2 pumped onto replacement worker 2");
  const job2 = worker2.jobs[0]!;

  // While job 2 is in flight on worker 2, retired worker 1 emits a late exit, error, and forged message for job 2:
  // all must be ignored because worker 1's generation is retired.
  worker1.emit("exit", 1);
  worker1.emit("error", new Error("retired crash"));
  worker1.emit("message", { id: job2.id, error: "forged failure from retired worker" });
  assert.equal(workers.length, 2, "retired worker exit did not spawn a 3rd worker");

  // Worker 2 finishes job 2 normally.
  worker2.finish(job2);

  const res2 = await p2;
  assert.deepEqual(res2, ["const second = 2;"]);
});

void test("recycling (§4.5): stop() during a recycle settles queued jobs and does not spawn a replacement worker", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-recycle-stop-");
  const { workers, createWorker, terminateGate } = recyclingWorkers();
  const gate = Promise.withResolvers<number>();
  terminateGate.promise = gate.promise;

  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    recycleIdleMs: 0,
    createWorker,
  });

  const p1 = service.highlight("stop-job1", "typescript", async () => "const a = 1;\n");
  await waitFor(() => workers[0]?.jobs.length === 1);
  const worker1 = workers[0]!;
  // Worker 1 completes job 1 with retire: true; the idle pool starts the recycle, which awaits gate.promise.
  worker1.finish(worker1.jobs[0]!, true, []);

  assert.deepEqual(await p1, ["const a = 1;"]);
  await waitFor(() => worker1.terminated);

  // Work queued during the recycle waits for the replacement.
  const p2 = service.highlight("stop-job2", "typescript", async () => "const b = 2;\n");
  const pSnip = service.highlightSnippet("ts", "const snip = 3;\n");
  await new Promise((r) => setTimeout(r, 10));

  // Call stop() while recycle is in flight (awaiting gate.promise).
  const stopPromise = service.stop();
  gate.resolve(0);
  await stopPromise;

  const [res2, snipRes] = await Promise.all([p2, pSnip]);
  assert.equal(res2, null);
  assert.deepEqual(snipRes, { status: "plain" });
  assert.equal(workers.length, 1, "no replacement worker was created after stop()");
});

void test("recycling (§4.5): a worker due for recycling serves queued work first and is replaced once the pool is idle", async (t) => {
  const { workers, createWorker } = recyclingWorkers();
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-highlight-recycle-idle-"),
    poolSize: 1,
    recycleIdleMs: 30,
    createWorker,
  });
  t.after(() => service.stop());

  const p1 = service.highlight("idle-1", "typescript", async () => "large\n");
  await waitFor(() => workers[0]?.jobs.length === 1);
  const worker1 = workers[0]!;
  // Queued behind the large job (the only worker is busy).
  const p2 = service.highlight("idle-2", "typescript", async () => "next\n");
  await new Promise((resolve) => setTimeout(resolve, 10));
  worker1.finish(worker1.jobs[0]!, true);
  assert.deepEqual(await p1, ["large"]);

  // The queued job runs on the warm worker rather than on a fresh one.
  await waitFor(() => worker1.jobs.length === 2);
  assert.equal(workers.length, 1);
  worker1.finish(worker1.jobs[1]!);
  assert.deepEqual(await p2, ["next"]);
  assert.equal(worker1.terminated, false, "replaced only after the pool has been idle");

  await waitFor(() => workers.length === 2);
  assert.equal(worker1.terminated, true);
});

void test("recycling (§4.5): a due worker waits while another worker is still busy", async (t) => {
  const { workers, createWorker } = recyclingWorkers();
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-highlight-recycle-busy-"),
    poolSize: 2,
    recycleIdleMs: 20,
    createWorker,
  });
  t.after(() => service.stop());

  const pA = service.highlight("busy-a", "typescript", async () => "still working\n");
  const pB = service.highlight("busy-b", "typescript", async () => "large\n");
  await waitFor(() => workers.length === 2 && workers.every((w) => w.jobs.length === 1));
  const [busy, due] = workers[0]!.jobs[0]!.text.startsWith("large")
    ? [workers[1]!, workers[0]!]
    : [workers[0]!, workers[1]!];
  due.finish(due.jobs[0]!, true);
  await pB;

  // Well past the countdown, but the other worker is still running a job.
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(due.terminated, false, "not replaced while the pool is working");
  assert.equal(workers.length, 2);

  busy.finish(busy.jobs[0]!);
  await pA;
  await waitFor(() => due.terminated && workers.length === 3);
  assert.equal(busy.terminated, false);
});

void test("recycling (§4.5): a due worker is replaced once a busy peer's crash leaves the pool idle", async (t) => {
  const { workers, createWorker } = recyclingWorkers();
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-highlight-recycle-crash-"),
    poolSize: 2,
    recycleIdleMs: 20,
    createWorker,
  });
  t.after(() => service.stop());

  const pA = service.highlight("crash-a", "typescript", async () => "doomed\n");
  const pB = service.highlight("crash-b", "typescript", async () => "large\n");
  await waitFor(() => workers.length === 2 && workers.every((w) => w.jobs.length === 1));
  const [busy, due] = workers[0]!.jobs[0]!.text.startsWith("large")
    ? [workers[1]!, workers[0]!]
    : [workers[0]!, workers[1]!];
  due.finish(due.jobs[0]!, true);
  await pB;

  busy.crash();
  assert.equal(await pA, null);
  await waitFor(() => due.terminated);
});

void test("recycling (§4.5): workers due for recycling are replaced one at a time", async (t) => {
  const { workers, createWorker, terminateGate } = recyclingWorkers();
  const gate = Promise.withResolvers<number>();
  terminateGate.promise = gate.promise;
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-highlight-recycle-one-"),
    poolSize: 2,
    recycleIdleMs: 0,
    createWorker,
  });
  t.after(() => {
    gate.resolve(0);
    return service.stop();
  });

  const p1 = service.highlight("one-1", "typescript", async () => "a\n");
  const p2 = service.highlight("one-2", "typescript", async () => "b\n");
  await waitFor(() => workers.length === 2 && workers.every((w) => w.jobs.length === 1));
  for (const worker of workers) worker.finish(worker.jobs[0]!, true);
  await Promise.all([p1, p2]);

  await waitFor(() => workers.some((w) => w.terminated));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    workers.slice(0, 2).filter((w) => w.terminated).length,
    1,
    "the other worker stays warm while the first is replaced",
  );

  gate.resolve(0);
  await waitFor(() => workers.length === 3);
  workers[2]!.warmed();
  await waitFor(() => workers.slice(0, 2).every((w) => w.terminated) && workers.length === 4);
});

void test("recycling (§4.5): a warming replacement takes no work while a warm worker exists", async (t) => {
  const { workers, createWorker } = recyclingWorkers();
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-highlight-recycle-warming-"),
    poolSize: 2,
    recycleIdleMs: 0,
    createWorker,
  });
  t.after(() => service.stop());

  const pLarge = service.highlight("warming-large", "typescript", async () => "large\n");
  await waitFor(() => workers[0]?.jobs.length === 1);
  const [retired, warm] = [workers[0]!, workers[1]!];
  retired.finish(retired.jobs[0]!, true);
  await pLarge;
  await waitFor(() => workers.length === 3 && workers[2]!.warmUps === 1);
  const replacement = workers[2]!;

  const p1 = service.highlight("warming-1", "typescript", async () => "one\n");
  await waitFor(() => warm.jobs.length === 1);
  const p2 = service.highlight("warming-2", "typescript", async () => "two\n");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(replacement.jobs.length, 0, "the warming replacement waits for its warm-up");

  warm.finish(warm.jobs[0]!);
  await waitFor(() => warm.jobs.length === 2);
  warm.finish(warm.jobs[1]!);
  assert.deepEqual(await Promise.all([p1, p2]), [["one"], ["two"]]);
  assert.equal(replacement.jobs.length, 0);

  replacement.warmed();
  const p3 = service.highlight("warming-3", "typescript", async () => "three\n");
  await waitFor(() => replacement.jobs.length + warm.jobs.length === 3);
  const third = replacement.jobs[0] ?? warm.jobs[2]!;
  (replacement.jobs[0] ? replacement : warm).finish(third);
  assert.deepEqual(await p3, ["three"]);
});

void test("recycling (§4.5): the next due worker is replaced only after the first replacement has warmed up", async (t) => {
  const { workers, createWorker } = recyclingWorkers();
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-highlight-recycle-after-warm-"),
    poolSize: 2,
    recycleIdleMs: 0,
    createWorker,
  });
  t.after(() => service.stop());

  const p1 = service.highlight("after-warm-1", "typescript", async () => "a\n");
  const p2 = service.highlight("after-warm-2", "typescript", async () => "b\n");
  await waitFor(() => workers.length === 2 && workers.every((w) => w.jobs.length === 1));
  for (const worker of workers) worker.finish(worker.jobs[0]!, true);
  await Promise.all([p1, p2]);

  await waitFor(() => workers.length === 3);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(workers.length, 3, "the other due worker waits for the replacement's warm-up");
  assert.equal(workers.slice(0, 2).filter((w) => w.terminated).length, 1);

  workers[2]!.warmed();
  await waitFor(() => workers.length === 4 && workers.slice(0, 2).every((w) => w.terminated));
});

void test("recycling (§4.5): a worker already due that crosses the threshold again is replaced at once", async (t) => {
  const { workers, createWorker } = recyclingWorkers();
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-highlight-recycle-again-"),
    poolSize: 1,
    recycleIdleMs: 60_000,
    createWorker,
  });
  t.after(() => service.stop());

  const p1 = service.highlight("again-1", "typescript", async () => "large one\n");
  await waitFor(() => workers[0]?.jobs.length === 1);
  const worker1 = workers[0]!;
  worker1.finish(worker1.jobs[0]!, true);
  // The due worker is free, so the next large job runs on it.
  const p2 = service.highlight("again-2", "typescript", async () => "large two\n");
  await waitFor(() => worker1.jobs.length === 2);
  // Queued behind it.
  const p3 = service.highlight("again-3", "typescript", async () => "small\n");
  await new Promise((resolve) => setTimeout(resolve, 10));
  worker1.finish(worker1.jobs[1]!, true);
  assert.deepEqual(await Promise.all([p1, p2]), [["large one"], ["large two"]]);

  // No idle wait (60 s): the replacement takes the queued job once warmed up.
  await waitFor(() => workers.length === 2);
  workers[1]!.warmed();
  await waitFor(() => workers[1]!.jobs.length === 1);
  assert.equal(worker1.terminated, true);
  assert.equal(worker1.jobs.length, 2);
  workers[1]!.finish(workers[1]!.jobs[0]!);
  assert.deepEqual(await p3, ["small"]);
});

void test("priority: foreground blob jobs dispatch ahead of queued background blob jobs, and background blob jobs stay ahead of snippets", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-fg-bg-prio-");
  const harness = fakeWorkerHarness();
  harness.hold();
  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    createWorker: harness.createWorker,
  });
  t.after(() => service.stop());

  // 1. Occupy the single worker slot with an initial job.
  const loadedRunning = Promise.withResolvers<void>();
  const runningPromise = service.highlight("running-blob", "typescript", async () => {
    queueMicrotask(() => loadedRunning.resolve());
    return "const running = 0;\n";
  });
  await loadedRunning.promise;
  await new Promise((r) => setImmediate(r));
  assert.equal(harness.dispatched.length, 1);
  assert.equal(harness.dispatched[0]?.text, "const running = 0;\n");

  // 2. Queue a snippet job while the worker is busy.
  const snipPromise = service.highlightSnippets([{ language: "ts", text: "const snip1 = 1;\n" }]);

  // 3. Queue two background blob jobs (as POST highlight/bulk does) and wait until both are in backgroundQueue.
  const loadedBg1 = Promise.withResolvers<void>();
  const bg1Promise = service.highlight(
    "bg-1",
    "typescript",
    async () => {
      queueMicrotask(() => loadedBg1.resolve());
      return "const bg1 = 1;\n";
    },
    "background",
  );
  await loadedBg1.promise;
  await new Promise((r) => setImmediate(r));

  const loadedBg2 = Promise.withResolvers<void>();
  const bg2Promise = service.highlight(
    "bg-2",
    "typescript",
    async () => {
      queueMicrotask(() => loadedBg2.resolve());
      return "const bg2 = 2;\n";
    },
    "background",
  );
  await loadedBg2.promise;
  await new Promise((r) => setImmediate(r));

  // 4. Queue two foreground blob jobs AFTER the background and snippet jobs.
  const loadedFg1 = Promise.withResolvers<void>();
  const fg1Promise = service.highlight(
    "fg-1",
    "typescript",
    async () => {
      queueMicrotask(() => loadedFg1.resolve());
      return "const fg1 = 3;\n";
    },
    "foreground",
  );
  await loadedFg1.promise;
  await new Promise((r) => setImmediate(r));

  const loadedFg2 = Promise.withResolvers<void>();
  const fg2Promise = service.highlight("fg-2", "typescript", async () => {
    queueMicrotask(() => loadedFg2.resolve());
    return "const fg2 = 4;\n";
  });
  await loadedFg2.promise;
  await new Promise((r) => setImmediate(r));

  assert.equal(harness.dispatched.length, 1, "still only the running job has dispatched");

  // 5. Release all jobs in steps and verify exact dispatch order:
  //    running -> fg-1 -> fg-2 -> bg-1 -> bg-2 -> snip1
  harness.releaseAll();
  const [runningRes, fg1Res, fg2Res, bg1Res, bg2Res, snipRes] = await Promise.all([
    runningPromise,
    fg1Promise,
    fg2Promise,
    bg1Promise,
    bg2Promise,
    snipPromise,
  ]);
  assert.match(runningRes?.[0] ?? "", /running/);
  assert.match(fg1Res?.[0] ?? "", /fg1/);
  assert.match(fg2Res?.[0] ?? "", /fg2/);
  assert.match(bg1Res?.[0] ?? "", /bg1/);
  assert.match(bg2Res?.[0] ?? "", /bg2/);
  assert.equal(snipRes[0]?.status, "ok");

  assert.deepEqual(
    harness.dispatched.map((j) => j.text),
    [
      "const running = 0;\n",
      "const fg1 = 3;\n",
      "const fg2 = 4;\n",
      "const bg1 = 1;\n",
      "const bg2 = 2;\n",
      "const snip1 = 1;\n",
    ],
  );
});

void test("priority promotion & dedup: a foreground request for an already-queued or loading background blob promotes it without duplicate work", async (t) => {
  const cacheDir = tmpDir(t, "purr-highlight-promote-");
  const harness = fakeWorkerHarness();
  harness.hold();
  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    createWorker: harness.createWorker,
  });
  t.after(() => service.stop());

  // 1. Occupy the single worker slot.
  const loadedRunning = Promise.withResolvers<void>();
  const runningPromise = service.highlight("running-blob", "typescript", async () => {
    queueMicrotask(() => loadedRunning.resolve());
    return "const running = 0;\n";
  });
  await loadedRunning.promise;
  await new Promise((r) => setImmediate(r));
  assert.equal(harness.dispatched.length, 1);

  // 2. Queue three background blob jobs: bg-1, bg-promote, bg-3.
  let promoteLoads = 0;
  const loadedBg1 = Promise.withResolvers<void>();
  const bg1Promise = service.highlight(
    "bg-1",
    "typescript",
    async () => {
      queueMicrotask(() => loadedBg1.resolve());
      return "const bg1 = 1;\n";
    },
    "background",
  );
  await loadedBg1.promise;
  await new Promise((r) => setImmediate(r));

  const loadedPromote = Promise.withResolvers<void>();
  const bgPromotePromise = service.highlight(
    "bg-promote",
    "typescript",
    async () => {
      promoteLoads++;
      queueMicrotask(() => loadedPromote.resolve());
      return "const promote = 2;\n";
    },
    "background",
  );
  await loadedPromote.promise;
  await new Promise((r) => setImmediate(r));

  const loadedBg3 = Promise.withResolvers<void>();
  const bg3Promise = service.highlight(
    "bg-3",
    "typescript",
    async () => {
      queueMicrotask(() => loadedBg3.resolve());
      return "const bg3 = 3;\n";
    },
    "background",
  );
  await loadedBg3.promise;
  await new Promise((r) => setImmediate(r));

  // 3. Also start a background job (`bg-loading`) whose `load()` is still pending when promoted.
  let loadingLoads = 0;
  const loadingStarted = Promise.withResolvers<void>();
  const loadingEnteredQueue = Promise.withResolvers<void>();
  const loadGate = Promise.withResolvers<string>();
  const bgLoadingPromise = service.highlight(
    "bg-loading",
    "typescript",
    async () => {
      loadingLoads++;
      loadingStarted.resolve();
      const source = await loadGate.promise;
      queueMicrotask(() => loadingEnteredQueue.resolve());
      return source;
    },
    "background",
  );
  await loadingStarted.promise;

  // 4. Request `bg-promote` and `bg-loading` as foreground:
  //    - `bg-promote` is already in `backgroundQueue` -> moves to foreground `queue`;
  //    - `bg-loading` is still awaiting `loadGate` -> upgrades its priority so it enters foreground `queue` once loaded.
  const fgPromotePromise = service.highlight(
    "bg-promote",
    "typescript",
    async () => {
      promoteLoads++;
      return "SHOULD_NOT_LOAD_TWICE\n";
    },
    "foreground",
  );
  const fgLoadingPromise = service.highlight(
    "bg-loading",
    "typescript",
    async () => {
      loadingLoads++;
      return "SHOULD_NOT_LOAD_TWICE\n";
    },
    "foreground",
  );

  // Resolve `bg-loading`'s load() and wait until it enters the queue.
  loadGate.resolve("const loading = 4;\n");
  await loadingEnteredQueue.promise;
  await new Promise((r) => setImmediate(r));

  // Asking for `bg-promote` again with "background" must NOT downgrade it back to background.
  const bgPromoteAgain = service.highlight(
    "bg-promote",
    "typescript",
    async () => {
      promoteLoads++;
      return "SHOULD_NOT_LOAD_THRICE\n";
    },
    "background",
  );

  // 5. Release all jobs and verify:
  //    - `bg-promote` and `bg-loading` dispatched before `bg-1` and `bg-3`;
  //    - each blob loaded and dispatched only once;
  //    - all callers received the same highlighted lines.
  harness.releaseAll();
  const [runningRes, bg1Res, bgPromRes, fgPromRes, bgPromAgainRes, bg3Res, bgLoadRes, fgLoadRes] =
    await Promise.all([
      runningPromise,
      bg1Promise,
      bgPromotePromise,
      fgPromotePromise,
      bgPromoteAgain,
      bg3Promise,
      bgLoadingPromise,
      fgLoadingPromise,
    ]);

  assert.equal(promoteLoads, 1, "promoted queued blob read once");
  assert.equal(loadingLoads, 1, "promoted loading blob read once");
  assert.equal(fgPromRes, bgPromRes);
  assert.equal(bgPromAgainRes, bgPromRes);
  assert.equal(fgLoadRes, bgLoadRes);
  assert.match(runningRes?.[0] ?? "", /running/);
  assert.match(fgPromRes?.[0] ?? "", /promote/);
  assert.match(fgLoadRes?.[0] ?? "", /loading/);
  assert.match(bg1Res?.[0] ?? "", /bg1/);
  assert.match(bg3Res?.[0] ?? "", /bg3/);

  assert.deepEqual(
    harness.dispatched.map((j) => j.text),
    [
      "const running = 0;\n",
      "const promote = 2;\n",
      "const loading = 4;\n",
      "const bg1 = 1;\n",
      "const bg3 = 3;\n",
    ],
  );
});

/** Starts a job that reads `source`, and waits until the service has read and queued it. */
const queued = async (start: (load: () => Promise<string>) => Promise<unknown>, source: string) => {
  const loaded = Promise.withResolvers<void>();
  start(() => {
    queueMicrotask(() => loaded.resolve());
    return Promise.resolve(source);
  }).catch(() => undefined);
  await loaded.promise;
  await new Promise((r) => setImmediate(r));
};

void test("priority: a foreground highlight goes ahead of foreground outlines already queued", async (t) => {
  const harness = fakeWorkerHarness();
  harness.hold();
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-highlight-over-outlines-"),
    poolSize: 1,
    createWorker: harness.createWorker,
  });
  t.after(() => service.stop());
  await queued((load) => service.highlight("running", "typescript", load), "running");
  await queued((load) => service.outline("o1", "typescript", load, "foreground"), "outline 1");
  await queued((load) => service.outline("o2", "typescript", load, "foreground"), "outline 2");
  await queued((load) => service.highlight("shown", "typescript", load), "shown");

  harness.step();
  harness.step();
  harness.step();
  assert.deepEqual(
    harness.dispatched.map((job) => job.text),
    ["running", "shown", "outline 1", "outline 2"],
  );
});

void test("priority: a foreground outline runs within a bounded number of the highlights that keep arriving", async (t) => {
  for (const poolSize of [1, 2]) {
    const harness = fakeWorkerHarness();
    harness.hold();
    const service = new HighlightService({
      cacheDir: tmpDir(t, `purr-outline-turn-${poolSize}-`),
      poolSize,
      maxBackgroundSkips: 3,
      createWorker: harness.createWorker,
    });
    t.after(() => service.stop());
    let shown = 0;
    const highlightAnother = (): Promise<void> => {
      const source = `shown ${shown++}`;
      return queued((load) => service.highlight(source, "typescript", load), source);
    };
    for (let i = 0; i < poolSize + 1; i++) await highlightAnother();
    await queued((load) => service.outline("o", "typescript", load, "foreground"), "outline");
    let steps = 0;
    while (!harness.dispatched.some((job) => job.kind === "outline") && steps < 20) {
      await highlightAnother();
      harness.step();
      steps++;
    }
    assert.equal(steps, 4, `three highlights go ahead, then the outline (pool of ${poolSize})`);
  }
});

void test("priority: outlines a click brings forward wait their turn afresh", async (t) => {
  const harness = fakeWorkerHarness();
  harness.hold();
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-promoted-outlines-"),
    poolSize: 1,
    maxBackgroundSkips: 2,
    createWorker: harness.createWorker,
  });
  t.after(() => service.stop());
  const highlight = (source: string): Promise<void> =>
    queued((load) => service.highlight(source, "typescript", load), source);
  await highlight("running");
  for (const o of ["o1", "o2", "o3"]) {
    await queued((load) => service.outline(o, "typescript", load, "background"), o);
  }
  // One background outline runs in between; the others have waited as long as it had.
  await highlight("first");
  await highlight("second");
  harness.step();
  harness.step();
  for (const o of ["o1", "o2", "o3"]) {
    service.outline(o, "typescript", () => Promise.resolve(o), "foreground").catch(() => undefined);
  }
  await highlight("shown");
  harness.step();
  harness.step();
  const order = harness.dispatched.map((job) => job.text);
  assert.ok(order.indexOf("shown") !== -1 && order.indexOf("shown") <= 4, order.join(", "));
});

const FUNCTION_SOURCE = "function f() {\n  return 1;\n}\n";

/** Real workers, with every job they are sent. */
const recordingWorkers = () => {
  const jobs: HighlightJob[] = [];
  const built: Worker[] = [];
  const createWorker = (url: URL): Worker => {
    const worker = new Worker(url);
    const post = worker.postMessage.bind(worker);
    worker.postMessage = (message: HighlightJob | { type: "warm" }) => {
      if (!("type" in message)) jobs.push(message);
      post(message);
    };
    built.push(worker);
    return worker;
  };
  const blockJobs = () => jobs.filter((job) => job.kind === "blocks");
  return { jobs, built, blockJobs, createWorker };
};

const blockService = (
  t: TestContext,
  options: ConstructorParameters<typeof HighlightService>[0] = {},
) => {
  const workers = recordingWorkers();
  const cacheDir = options.cacheDir ?? tmpDir(t, "purr-blocks-");
  const service = new HighlightService({
    poolSize: 1,
    createWorker: workers.createWorker,
    ...options,
    cacheDir,
  });
  t.after(() => service.stop());
  return { service, cacheDir, ...workers };
};

const loading = (source: string | null) => {
  const load = () => {
    load.calls++;
    return Promise.resolve(source);
  };
  load.calls = 0;
  return load;
};

void test("blocks: the first call runs one job and the next none", async (t) => {
  const { service, blockJobs } = blockService(t);
  const load = loading(FUNCTION_SOURCE);
  const first = await service.blocks("b1", "typescript", load);
  assert.equal(first?.[0]?.kind, "function");
  assert.deepEqual(await service.blocks("b1", "typescript", load), first);
  assert.equal(blockJobs().length, 1);
  assert.equal(load.calls, 1);
});

void test("blocks: two calls at once share one job", async (t) => {
  const { service, blockJobs } = blockService(t);
  const load = loading(FUNCTION_SOURCE);
  const [a, b] = await Promise.all([
    service.blocks("b1", "typescript", load),
    service.blocks("b1", "typescript", load),
  ]);
  assert.ok(a);
  assert.equal(a, b);
  assert.equal(blockJobs().length, 1);
  assert.equal(load.calls, 1);
});

void test("blocks: a new service reads the answer from disk", async (t) => {
  const first = blockService(t);
  const blocks = await first.service.blocks("b1", "typescript", loading(FUNCTION_SOURCE));
  assert.deepEqual(readdirSync(join(first.cacheDir, "blocks")), [
    `${blocksCacheKey("b1", "typescript")}.json`,
  ]);
  await first.service.stop();
  const second = blockService(t, { cacheDir: first.cacheDir });
  const load = loading("SOMETHING ELSE");
  assert.deepEqual(await second.service.blocks("b1", "typescript", load), blocks);
  assert.equal(load.calls, 0);
  assert.equal(second.jobs.length, 0);
});

void test("blocks: what an else follows is read back from disk", async (t) => {
  const source =
    "if (a) go();\nelse if (b) go();\nelse if (c) {\n  go();\n} else {\n  stop();\n}\n";
  const first = blockService(t);
  const blocks = await first.service.blocks("b1", "typescript", loading(source));
  assert.equal(blocks?.[0]?.elsePast?.length, 2);
  assert.equal(blocks[1]?.elseOf, 0);
  await first.service.stop();
  const second = blockService(t, { cacheDir: first.cacheDir });
  const load = loading("SOMETHING ELSE");
  assert.deepEqual(await second.service.blocks("b1", "typescript", load), blocks);
  assert.equal(load.calls, 0);
});

void test("blocks: how far an opener can be joined is read back from disk", async (t) => {
  const source = "if (a === `b\n  c`) go();\nelse if (b === `\n` ||\n  c) {\n  go();\n}\n";
  const first = blockService(t);
  const blocks = await first.service.blocks("b1", "typescript", loading(source));
  assert.deepEqual([blocks?.[0]?.joinTo, blocks?.[0]?.elsePast?.[0]?.joinTo], [3, 1]);
  await first.service.stop();
  const second = blockService(t, { cacheDir: first.cacheDir });
  const load = loading("SOMETHING ELSE");
  assert.deepEqual(await second.service.blocks("b1", "typescript", load), blocks);
  assert.equal(load.calls, 0);
});

void test("blocks: that an else is cut is read back from disk", async (t) => {
  const source = "if a: go()\nelif b: go(x y)\nelif c: go()\nelse:\n    stop()\n";
  const first = blockService(t);
  const blocks = await first.service.blocks("b1", "python", loading(source));
  assert.equal(blocks?.[0]?.elseCut, true);
  await first.service.stop();
  const second = blockService(t, { cacheDir: first.cacheDir });
  const load = loading("SOMETHING ELSE");
  assert.deepEqual(await second.service.blocks("b1", "python", load), blocks);
  assert.equal(load.calls, 0);
});

void test("blocks: an answer the first version left on disk is not served", async (t) => {
  const cacheDir = tmpDir(t, "purr-blocks-version-");
  mkdirSync(join(cacheDir, "blocks"), { recursive: true });
  const key = blocksCacheKey("b1", "typescript").replace(/-v\d+$/, "-v1");
  writeFileSync(join(cacheDir, "blocks", `${key}.json`), "[]");
  const { service } = blockService(t, { cacheDir });
  const blocks = await service.blocks("b1", "typescript", loading(FUNCTION_SOURCE));
  assert.equal(blocks?.length, 1);
});

void test("blocks: a corrupt, truncated or misshapen disk entry is a miss", async (t) => {
  const cacheDir = tmpDir(t, "purr-blocks-corrupt-");
  const at = { line: 1, column: 0 };
  const good = { kind: "function", start: at, openerEnd: at, close: 3, parent: null };
  const mark = { line: 1, column: 0, length: 1 };
  const later = { ...good, start: { line: 2, column: 0 }, openerEnd: { line: 2, column: 6 } };
  const past = { start: at, openerEnd: { line: 1, column: 6 } };
  const entries = [
    "",
    '[{"kind":"func',
    "{}",
    '"blocks"',
    ...[
      null,
      { ...good, kind: "nonsense" },
      { ...good, start: { line: "1", column: 0 } },
      { ...good, start: { line: 0, column: 0 } },
      { ...good, openerEnd: undefined },
      { ...good, close: 1.5 },
      { ...good, parent: 0 },
      { ...good, start: { line: 4, column: 0 }, openerEnd: { line: 4, column: 0 } },
      { ...good, start: { line: 2, column: 0 } },
      { ...good, start: { line: 1, column: 4 }, openerEnd: { line: 1, column: 3 } },
      { ...good, parent: undefined },
      { ...good, named: "yes" },
      { ...good, elseOf: 7 },
      { ...later, elseCut: false },
      { ...later, elseCut: 1 },
      { ...later, elsePast: [] },
      { ...later, elsePast: {} },
      { ...later, elsePast: [{ start: past.start }] },
      { ...later, elsePast: [{ ...past, start: { line: 0, column: 0 } }] },
      { ...later, elsePast: [{ ...past, openerEnd: { line: 1, column: -1 } }] },
      { ...later, elsePast: [{ start: past.openerEnd, openerEnd: past.start }] },
      { ...later, elsePast: [past, past] },
      { ...later, elsePast: [{ start: later.start, openerEnd: later.openerEnd }] },
      { ...good, joinTo: 1 },
      { ...good, openerEnd: { line: 3, column: 0 }, joinTo: 0 },
      { ...good, openerEnd: { line: 3, column: 0 }, joinTo: 1.5 },
      { ...later, elsePast: [{ ...past, joinTo: 1 }] },
      { ...good, marks: [mark] },
      { ...good, marks: [mark, { line: 1, column: -1, length: 1 }] },
    ].map((block) => JSON.stringify([block])),
  ];
  mkdirSync(join(cacheDir, "blocks"), { recursive: true });
  for (const [n, entry] of entries.entries()) {
    writeFileSync(join(cacheDir, "blocks", `${blocksCacheKey(`c${n}`, "typescript")}.json`), entry);
  }
  const { service } = blockService(t, { cacheDir });
  for (const [n, entry] of entries.entries()) {
    const blocks = await service.blocks(`c${n}`, "typescript", loading(FUNCTION_SOURCE));
    assert.equal(blocks?.[0]?.close, 3, entry);
    assert.equal(blocks?.[0]?.named, true, entry);
  }
});

void test("blocks: a null answer is remembered", async (t) => {
  const { service, cacheDir, blockJobs } = blockService(t);
  const binary = loading(null);
  assert.equal(await service.blocks("bin", "typescript", binary), null);
  assert.equal(await service.blocks("bin", "typescript", binary), null);
  assert.equal(binary.calls, 1);
  // A line too long to parse: the worker answers null, which is kept on disk too.
  const long = loading(`const a = "${"x".repeat(3_000)}";\n`);
  assert.equal(await service.blocks("long", "typescript", long), null);
  assert.equal(await service.blocks("long", "typescript", long), null);
  assert.equal(long.calls, 1);
  assert.equal(blockJobs().length, 1);
  assert.ok(existsSync(join(cacheDir, "blocks", `${blocksCacheKey("long", "typescript")}.json`)));
});

void test("blocks: an unsupported language never loads the text", async (t) => {
  const { service, jobs } = blockService(t);
  const load = loading("a\nb\n");
  assert.equal(await service.blocks("p", "plaintext", load), null);
  assert.equal(load.calls, 0);
  assert.equal(jobs.length, 0);
});

void test("blocks: the memory and disk caches stay under their byte caps", async (t) => {
  const { service, cacheDir, blockJobs } = blockService(t, {
    maxBlocksMemoryBytes: 200,
    maxBlocksDiskBytes: 500,
    sweepIntervalMs: 0,
  });
  for (let n = 0; n < 6; n++) {
    await service.blocks(`m${n}`, "typescript", loading(FUNCTION_SOURCE));
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  const dir = join(cacheDir, "blocks");
  assert.ok(dirBytes(dir) <= 500, `${dirBytes(dir)} bytes on disk`);
  rmSync(dir, { recursive: true, force: true });
  await service.blocks("m0", "typescript", loading(FUNCTION_SOURCE));
  assert.equal(blockJobs().length, 7, "the oldest entry left memory");
});

void test(
  "blocks: a worker crash rejects, and the next call works",
  { timeout: 5000 },
  async (t) => {
    rmSync(CRASH_MARKER, { force: true });
    t.after(() => rmSync(CRASH_MARKER, { force: true }));
    const { service } = blockService(t, {
      workerUrl: new URL("./helpers/crashingHighlightWorker.ts", import.meta.url),
    });
    const load = loading(FUNCTION_SOURCE);
    await assert.rejects(service.blocks("k", "typescript", load), BlocksUnavailableError);
    assert.equal((await service.blocks("k", "typescript", load))?.length, 1);
  },
);

void test("blocks: a failed load rejects and is not remembered", async (t) => {
  const { service } = blockService(t);
  await assert.rejects(
    service.blocks("l", "typescript", () => Promise.reject(new Error("git failed"))),
    BlocksUnavailableError,
  );
  assert.equal((await service.blocks("l", "typescript", loading(FUNCTION_SOURCE)))?.length, 1);
});

// The TypeScript grammar traps on this, which leaves the worker's whole WebAssembly runtime
// unusable: every later job in it fails.
void test("blocks: a parser trap replaces the worker, so the next job works", async (t) => {
  const { service, built } = blockService(t);
  const trap = 'x = f<typeof import("a")>();\n'.repeat(4_000);
  await assert.rejects(service.blocks("trap", "typescript", loading(trap)), BlocksUnavailableError);
  assert.equal((await service.blocks("ok", "typescript", loading(FUNCTION_SOURCE)))?.length, 1);
  assert.match((await service.highlight("h", "typescript", loading(FUNCTION_SOURCE)))![0]!, /hl-/);
  assert.equal(built.length, 2);
});

// A trap in another job leaves the worker just as unusable. A `null` from it would be kept for good.
void test("blocks: a worker broken by another job never answers null", async (t) => {
  const { service } = blockService(t);
  const trap = 'x = f<typeof import("a")>();\n'.repeat(4_000);
  await service.highlight("trap", "typescript", loading(trap));
  const load = loading(FUNCTION_SOURCE);
  const first = await service.blocks("ok", "typescript", load).catch(() => "failed");
  assert.notEqual(first, null);
  assert.equal((await service.blocks("ok", "typescript", load))?.length, 1);
});

void test("blocks: a foreground call promotes a waiting background one", async (t) => {
  const harness = fakeWorkerHarness();
  harness.hold();
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-blocks-promote-"),
    poolSize: 1,
    createWorker: harness.createWorker,
  });
  t.after(() => service.stop());
  const running = service.highlight("running", "typescript", loading("running\n"));
  await waitFor(() => harness.dispatched.length === 1);
  const one = loading("one\n");
  const two = loading("two\n");
  const first = service.blocks("one", "typescript", one, "background");
  const second = service.blocks("two", "typescript", two, "background");
  await allQueued(one, two);
  const promoted = service.blocks("two", "typescript", loading("unused\n"));
  harness.releaseAll();
  await Promise.all([running, first, second, promoted]);
  assert.deepEqual(
    harness.dispatched.map((job) => job.text),
    ["running\n", "two\n", "one\n"],
  );
});

void test("blocks: highlighting and outlines never start a blocks job", async (t) => {
  const { service, jobs, blockJobs, cacheDir } = blockService(t);
  await service.highlight("b", "typescript", loading(FUNCTION_SOURCE));
  await service.outline("b", "typescript", loading(FUNCTION_SOURCE));
  await service.outline("o", "typescript", loading(FUNCTION_SOURCE));
  assert.ok(jobs.length > 0);
  assert.equal(blockJobs().length, 0);
  assert.equal(existsSync(join(cacheDir, "blocks")), false);
});

void test("blocks: stopping rejects running, queued and later calls", async (t) => {
  const harness = fakeWorkerHarness();
  harness.hold();
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-blocks-stop-"),
    poolSize: 1,
    createWorker: harness.createWorker,
  });
  const running = service.blocks("one", "typescript", loading("one\n"));
  const waiting = service.blocks("two", "typescript", loading("two\n"));
  const rejected = Promise.all([
    assert.rejects(running, BlocksUnavailableError),
    assert.rejects(waiting, BlocksUnavailableError),
  ]);
  await waitFor(() => harness.dispatched.length === 1);
  await service.stop();
  await rejected;
  await assert.rejects(
    service.blocks("three", "typescript", loading("three\n")),
    BlocksUnavailableError,
  );
});

void test("blocks: a job over the retire threshold marks its worker for retiring", async () => {
  const replies: HighlightResult[] = [];
  const engine = createEngine({
    grammarsDir: testGrammarsDir(),
    runtimeWasm: resolveRuntimeWasm(),
  });
  const run = (id: number, source: string) =>
    handleJob({ id, kind: "blocks", text: source, language: "typescript" }, engine, (reply) => {
      if (!("type" in reply)) replies.push(reply);
    });
  await run(1, FUNCTION_SOURCE);
  await run(2, FUNCTION_SOURCE.repeat(WORKER_RETIRE_THRESHOLD_CHARS / FUNCTION_SOURCE.length + 1));
  // Too long a line: no blocks, but the file was still read into the worker's memory.
  await run(3, `const a = "${"x".repeat(WORKER_RETIRE_THRESHOLD_CHARS)}";\n`);
  assert.equal(replies[0]?.blocks?.length, 1);
  assert.equal(replies[0]?.retire, undefined);
  assert.equal(replies[1]?.retire, true);
  assert.equal(replies[2]?.blocks, null);
  assert.equal(replies[2]?.retire, true);
});

/** A one-worker service on a held fake worker, and the order its jobs are dispatched in. */
const heldService = (
  t: TestContext,
  options: ConstructorParameters<typeof HighlightService>[0] = {},
) => {
  const harness = fakeWorkerHarness();
  harness.hold();
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-blocks-order-"),
    poolSize: 1,
    createWorker: harness.createWorker,
    ...options,
  });
  t.after(() => service.stop());
  const order = () => harness.dispatched.map((job) => `${job.kind} ${job.text.trim()}`);
  return { service, harness, order };
};

/** Waits for each text to have been read, after which its job is queued at once. */
const allQueued = async (...loads: { calls: number }[]) => {
  await waitFor(() => loads.every((load) => load.calls > 0));
  await new Promise((resolve) => setImmediate(resolve));
};

/** `count` calls made with a loader each, returned once all their jobs are queued. */
const ask = async (
  count: number,
  call: (n: number, load: () => Promise<string | null>) => Promise<unknown>,
  name: string,
) => {
  const loads = Array.from({ length: count }, (_, n) => loading(`${name}${n}\n`));
  const calls = loads.map((load, n) => call(n, load));
  await allQueued(...loads);
  return calls;
};

void test("blocks: background blocks never run ahead of waiting foreground highlighting", async (t) => {
  const { service, harness, order } = heldService(t);
  const running = service.highlight("run", "typescript", loading("run\n"));
  await waitFor(() => harness.dispatched.length === 1);
  const blocks = await ask(
    3,
    (n, load) => service.blocks(`b${n}`, "typescript", load, "background"),
    "b",
  );
  const highlights = await ask(
    20,
    (n, load) => service.highlight(`h${n}`, "typescript", load),
    "h",
  );
  const calls = [running, ...blocks, ...highlights];
  harness.releaseAll();
  await Promise.all(calls);
  assert.deepEqual(
    order().map((job) => job.split(" ")[0]),
    [...Array<string>(21).fill("highlight"), "blocks", "blocks", "blocks"],
  );
});

void test("blocks: overdue blocks wait for a foreground highlight that is still loading", async (t) => {
  const { service, harness, order } = heldService(t, { maxBackgroundSkips: 0 });
  const running = service.highlight("run", "typescript", loading("run\n"));
  await waitFor(() => harness.dispatched.length === 1);
  const load = loading("b\n");
  const blocks = service.blocks("b", "typescript", load, "background");
  await allQueued(load);
  const gate = Promise.withResolvers<string>();
  const reading = { calls: 0 };
  const next = service.highlight("next", "typescript", () => {
    reading.calls++;
    return gate.promise;
  });
  await allQueued(reading);
  harness.step();
  await running;
  assert.equal(harness.dispatched.length, 1);
  gate.resolve("next\n");
  await new Promise((resolve) => setImmediate(resolve));
  harness.releaseAll();
  await Promise.all([blocks, next]);
  assert.deepEqual(order(), ["highlight run", "highlight next", "blocks b"]);
});

void test("blocks: background blocks still get a turn during a long prefetch", async (t) => {
  const { service, harness, order } = heldService(t);
  const running = service.highlight("run", "typescript", loading("run\n"));
  await waitFor(() => harness.dispatched.length === 1);
  const blocks = await ask(
    1,
    (_, load) => service.blocks("b", "typescript", load, "background"),
    "b",
  );
  const highlights = await ask(
    20,
    (n, load) => service.highlight(`h${n}`, "typescript", load, "background"),
    "h",
  );
  const calls = [running, ...blocks, ...highlights];
  harness.releaseAll();
  await Promise.all(calls);
  assert.equal(order().indexOf("blocks b0"), 9);
});

/** Fake workers for failing blocks jobs: each call is answered by `end`, or runs and succeeds. */
const failingBlocks = (t: TestContext) => {
  const { workers, createWorker } = recyclingWorkers();
  const service = new HighlightService({
    cacheDir: tmpDir(t, "purr-blocks-failures-"),
    poolSize: 1,
    createWorker,
  });
  t.after(() => service.stop());
  let sent = 0;
  const call = async (key: string, end: "error" | "crash" | "ok") => {
    const answer = service.blocks(key, "typescript", loading(FUNCTION_SOURCE)).then(
      (blocks) => (blocks === null ? "null" : "blocks"),
      () => "rejected",
    );
    let settled: string | undefined;
    void answer.then((value) => {
      settled = value;
    });
    const jobs = () => workers.reduce((total, worker) => total + worker.jobs.length, 0);
    await waitFor(() => settled !== undefined || jobs() > sent);
    if (jobs() === sent) return { answer: await answer, ran: false };
    sent++;
    const worker = workers.at(-1)!;
    const { id } = worker.jobs.at(-1)!;
    if (end === "crash") worker.crash();
    else worker.emit("message", end === "error" ? { id, error: "trap" } : { id, blocks: [] });
    return { answer: await answer, ran: true };
  };
  return { call };
};

// One error can be another file's doing: a worker it broke fails the next job too.
void test("blocks: a file that fails twice answers null without another job", async (t) => {
  const { call } = failingBlocks(t);
  assert.deepEqual(await call("bad", "error"), { answer: "rejected", ran: true });
  assert.deepEqual(await call("bad", "error"), { answer: "rejected", ran: true });
  assert.deepEqual(await call("bad", "ok"), { answer: "null", ran: false });
});

void test("blocks: crashes are not counted against a file", async (t) => {
  const { call } = failingBlocks(t);
  await call("k", "crash");
  await call("k", "crash");
  assert.deepEqual(await call("k", "ok"), { answer: "blocks", ran: true });
});

void test("blocks: only the latest failing files are remembered, and only in memory", async (t) => {
  const { call } = failingBlocks(t);
  for (let n = 0; n <= 200; n++) {
    await call(`f${n}`, "error");
    await call(`f${n}`, "error");
  }
  assert.equal((await call("f200", "ok")).ran, false);
  assert.equal((await call("f0", "ok")).ran, true);
});

void test("blocks: a second large job replaces its worker", async (t) => {
  const built: Worker[] = [];
  const { service } = blockService(t, {
    recycleIdleMs: 60_000,
    createWorker: (url) => {
      const worker = new Worker(url, {
        workerData: { retireThresholdChars: 10 } satisfies HighlightWorkerData,
      });
      built.push(worker);
      return worker;
    },
  });
  await service.blocks("one", "typescript", loading(FUNCTION_SOURCE));
  assert.equal(built.length, 1);
  await service.blocks("two", "typescript", loading(FUNCTION_SOURCE));
  await waitFor(() => built.length === 2);
});
