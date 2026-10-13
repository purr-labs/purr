import { strict as assert } from "node:assert";
import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";

import { tmpDir } from "./helpers/tmp.ts";
import { CRASH_MARKER } from "./helpers/crashingHighlightWorker.ts";
import { defaultDiskCacheDeps } from "../src/diskCache.ts";
import { HighlightService } from "../src/highlightService.ts";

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
