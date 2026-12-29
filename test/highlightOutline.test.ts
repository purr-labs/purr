import { EventEmitter } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import {
  BACKGROUND_IDLE_MS,
  HighlightService,
  LAZY_OUTLINE_THRESHOLD_CHARS,
  MAX_BACKGROUND_SKIPS,
  OutlineUnavailableError,
  outlineCacheKey,
  type HighlightWorkerInstance,
} from "../src/highlightService.ts";
import { MAX_HIGHLIGHT_CHARS } from "../src/highlight/policy.ts";
import type { HighlightEngine } from "../src/highlight/engine.ts";
import { handleJob, type HighlightJob, type HighlightWorkerReply } from "../src/highlightWorker.ts";

class FakeWorker extends EventEmitter implements HighlightWorkerInstance {
  private readonly onPost: (job: HighlightJob, self: FakeWorker) => void;

  constructor(onPost: (job: HighlightJob, self: FakeWorker) => void) {
    super();
    this.onPost = onPost;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  terminate(): Promise<number> {
    return Promise.resolve(0);
  }

  postMessage(value: unknown): void {
    if (
      typeof value === "object" &&
      value !== null &&
      "id" in value &&
      typeof value.id === "number" &&
      "text" in value &&
      typeof value.text === "string" &&
      "language" in value &&
      typeof value.language === "string"
    ) {
      if (
        "kind" in value &&
        value.kind === "formatting" &&
        "newText" in value &&
        typeof value.newText === "string" &&
        "runs" in value &&
        Array.isArray(value.runs)
      ) {
        this.onPost(
          {
            id: value.id,
            kind: "formatting",
            text: value.text,
            newText: value.newText,
            language: value.language,
            runs: value.runs,
          },
          this,
        );
        return;
      }
      const kind =
        "kind" in value &&
        (value.kind === "highlight" || value.kind === "outline" || value.kind === "snippet")
          ? value.kind
          : "highlight";
      const skipOutline =
        kind === "highlight" && "skipOutline" in value && value.skipOutline === true
          ? true
          : undefined;
      this.onPost(
        kind === "highlight"
          ? {
              id: value.id,
              kind,
              text: value.text,
              language: value.language,
              ...(skipOutline ? { skipOutline } : {}),
            }
          : { id: value.id, kind, text: value.text, language: value.language },
        this,
      );
    }
  }

  sendReply(reply: HighlightWorkerReply): void {
    this.emit("message", reply);
  }
}

void test("HighlightService: highlight job populates outline cache from the same parse without blocking lines or touching highlight cache", async (t) => {
  const cacheDir = tmpDir(t, "purr-hl-outline-");
  const service = new HighlightService({ cacheDir, poolSize: 1 });
  t.after(() => service.stop());

  let loads = 0;
  const load = async () => {
    loads++;
    return "export class Foo {\n  bar(): number {\n    return 1;\n  }\n}\n";
  };

  const lines = await service.highlight("blob-same-parse", "typescript", load);
  assert.ok(Array.isArray(lines));
  assert.equal(lines.length, 5);
  assert.equal(loads, 1);

  // Immediately requesting the outline joins/reads the outline from that same parse without calling load() again.
  const outline = await service.outline("blob-same-parse", "typescript", async () => {
    loads++;
    throw new Error("should not reload blob when highlight already parsed it");
  });
  assert.equal(loads, 1);
  assert.ok(outline);
  assert.equal(outline.blob, "blob-same-parse");
  assert.equal(outline.language, "typescript");
  assert.equal(outline.symbols.length, 1);
  assert.equal(outline.symbols[0]?.name, "Foo");
  assert.equal(outline.symbols[0]?.children[0]?.name, "bar");

  // Highlight and outline live in separate disk directories with their own keys.
  const hlFiles = readdirSync(join(cacheDir, "highlight")).filter((f) => f.endsWith(".json"));
  const outFiles = readdirSync(join(cacheDir, "outline")).filter((f) => f.endsWith(".json"));
  assert.equal(hlFiles.length, 1);
  assert.equal(outFiles.length, 1);
  assert.equal(outFiles[0], `${outlineCacheKey("blob-same-parse", "typescript")}.json`);
});

void test("HighlightService: a blob whose highlight is cached on disk but outline is not runs an outline-only job", async (t) => {
  const cacheDir = tmpDir(t, "purr-hl-outline-only-");
  const first = new HighlightService({ cacheDir, poolSize: 1 });
  await first.highlight("blob-hl-cached", "typescript", async () => "export function solo() {}\n");
  // Wait for the background outline write from the first service, then remove only the outline dir
  await first.outline("blob-hl-cached", "typescript", async () => "export function solo() {}\n");
  await first.stop();

  rmSync(join(cacheDir, "outline"), { recursive: true, force: true });
  assert.equal(existsSync(join(cacheDir, "outline")), false);

  const second = new HighlightService({ cacheDir, poolSize: 1 });
  t.after(() => second.stop());

  // Highlight is served from disk without calling load()
  let hlLoads = 0;
  const cachedLines = await second.highlight("blob-hl-cached", "typescript", async () => {
    hlLoads++;
    return "export function solo() {}\n";
  });
  assert.equal(hlLoads, 0);
  assert.equal(cachedLines?.length, 1);

  // Outline is missing on disk, so outline() runs an outline-only job and caches it on disk
  let outlineLoads = 0;
  const outline = await second.outline(
    "blob-hl-cached",
    "typescript",
    async () => {
      outlineLoads++;
      return "export function solo() {}\n";
    },
    "background",
  );
  assert.equal(outlineLoads, 1);
  assert.equal(outline?.symbols[0]?.name, "solo");
  assert.equal(readdirSync(join(cacheDir, "outline")).length, 1);
});

void test("HighlightService: oversized files cache a null outline in memory and on disk", async (t) => {
  const cacheDir = tmpDir(t, "purr-hl-outline-oversized-");
  const first = new HighlightService({ cacheDir, poolSize: 1 });

  let loads = 0;
  const huge = "x".repeat(MAX_HIGHLIGHT_CHARS + 10);
  const res1 = await first.outline("blob-huge", "typescript", async () => {
    loads++;
    return huge;
  });
  assert.equal(res1, null);
  assert.equal(loads, 1);

  // Cached in memory
  const res2 = await first.outline("blob-huge", "typescript", async () => {
    loads++;
    return huge;
  });
  assert.equal(res2, null);
  assert.equal(loads, 1);
  await first.stop();

  // Cached on disk across restart
  const second = new HighlightService({ cacheDir, poolSize: 1 });
  t.after(() => second.stop());
  const res3 = await second.outline("blob-huge", "typescript", async () => {
    loads++;
    return huge;
  });
  assert.equal(res3, null);
  assert.equal(loads, 1);
});

void test("two-message protocol: fake worker resolves highlight lines on the first message and holds the slot busy until the outline message", async (t) => {
  const cacheDir = tmpDir(t, "purr-two-msg-proto-");
  const dispatched: HighlightJob[] = [];
  const fakeWorker = new FakeWorker((job) => {
    dispatched.push(job);
  });

  const service = new HighlightService({
    cacheDir,
    poolSize: 1,
    createWorker: () => fakeWorker,
  });
  t.after(() => service.stop());

  const pHl1 = service.highlight("b1", "typescript", async () => "export function f1() {}\n");
  const pOut1 = service.outline("b1", "typescript", async () => "export function f1() {}\n");
  while (dispatched.length < 1) {
    await new Promise((r) => setImmediate(r));
  }
  // Only now that b1 holds the slot: each request reads the disk cache first, so two started
  // together reach the worker in either order.
  const b2Queued = Promise.withResolvers<void>();
  const pHl2 = service.highlight("b2", "typescript", async () => {
    b2Queued.resolve();
    return "export function f2() {}\n";
  });
  await b2Queued.promise;
  assert.equal(dispatched.length, 1);
  const firstJob = dispatched[0];
  assert.ok(firstJob);
  assert.equal(firstJob.kind, "highlight");
  const job1Id = firstJob.id;

  // Emit ONLY the first message (lines + outlinePending: true)
  let hl1Settled = false;
  let out1Settled = false;
  void pHl1.then(() => {
    hl1Settled = true;
  });
  void pOut1.then(() => {
    out1Settled = true;
  });

  fakeWorker.sendReply({
    id: job1Id,
    lines: ["<span>f1</span>"],
    outlinePending: true,
  });

  const lines1 = await pHl1;
  assert.deepEqual(lines1, ["<span>f1</span>"]);
  assert.equal(hl1Settled, true, "highlight resolves on the first message");
  assert.equal(out1Settled, false, "outline is still waiting for the second message");
  assert.equal(
    dispatched.length,
    1,
    "no second job dispatches into the slot while outline is still pending",
  );

  // Now emit the second message (outline)
  fakeWorker.sendReply({
    id: job1Id,
    outline: [
      {
        id: "1:function:f1",
        kind: "function",
        name: "f1",
        startLine: 1,
        headerEndLine: 1,
        endLine: 1,
        children: [],
      },
    ],
  });

  const out1 = await pOut1;
  assert.equal(out1?.symbols[0]?.name, "f1");
  // Releasing the slot dispatches job 2 immediately
  assert.equal(dispatched.length, 2, "job 2 dispatches once the outline message releases the slot");

  const secondJob = dispatched[1];
  assert.ok(secondJob);
  const job2Id = secondJob.id;
  fakeWorker.sendReply({ id: job2Id, lines: ["<span>f2</span>"], outlinePending: true });
  fakeWorker.sendReply({ id: job2Id, outline: [] });
  assert.deepEqual(await pHl2, ["<span>f2</span>"]);
});

void test("two-message protocol: handleJob posts the lines reply inside onLines before outline extraction finishes", async () => {
  const replies: HighlightWorkerReply[] = [];
  let linesPostedBeforeOutlineReturn = false;

  const fakeEngine: HighlightEngine = {
    loadedGrammars: () => ["typescript"],
    warmGrammars: async () => undefined,
    highlightLines: async () => ["<span>plain</span>"],
    extractOutline: async () => [],
    extractBlocks: async () => null,
    resolve: async () => null,
    classifyFormatting: async () => null,
    highlightAndOutline: async (_text, _language, onLines) => {
      await onLines(["<span>first</span>"]);
      // At this exact point inside highlightAndOutline, onLines has completed
      // and outline extraction is about to run: the lines message MUST already be posted.
      const firstReply = replies[0];
      linesPostedBeforeOutlineReturn =
        replies.length === 1 &&
        firstReply !== undefined &&
        "lines" in firstReply &&
        Array.isArray(firstReply.lines) &&
        firstReply.outlinePending === true;
      return [
        {
          id: "1:function:alpha",
          kind: "function",
          name: "alpha",
          startLine: 1,
          headerEndLine: 1,
          endLine: 1,
          children: [],
        },
      ];
    },
  };

  await handleJob(
    { id: 77, kind: "highlight", language: "typescript", text: "export function alpha() {}\n" },
    fakeEngine,
    (reply) => {
      replies.push(reply);
    },
  );

  assert.equal(
    linesPostedBeforeOutlineReturn,
    true,
    "worker must post lines reply inside onLines before outline extraction runs",
  );
  assert.equal(replies.length, 2);
  const r0 = replies[0];
  const r1 = replies[1];
  assert.ok(r0 && "lines" in r0 && Array.isArray(r0.lines));
  assert.ok(r1 && "outline" in r1 && r1.outline?.[0]?.name === "alpha");
});

void test("reconciliation: outline(A) called before highlight(A) loads and parses the blob only once, and answers queued background outline(A) when highlight(A) runs", async (t) => {
  const cacheDir = tmpDir(t, "purr-reconcile-outline-hl-");
  const dispatched: HighlightJob[] = [];
  const pendingFlushes: Array<() => void> = [];
  let holdWorker = false;

  const createWorker = (): HighlightWorkerInstance =>
    new FakeWorker((job, fake) => {
      dispatched.push(job);
      const run = () => {
        if (job.kind === "highlight") {
          fake.sendReply({
            id: job.id,
            lines: ["<span>ok</span>"],
            outlinePending: true,
          });
          setImmediate(() => {
            fake.sendReply({
              id: job.id,
              outline: [
                {
                  id: "1:function:reconciled",
                  kind: "function",
                  name: "reconciled",
                  startLine: 1,
                  headerEndLine: 1,
                  endLine: 1,
                  children: [],
                },
              ],
            });
          });
        } else if (job.kind === "outline") {
          fake.sendReply({
            id: job.id,
            outline: [
              {
                id: "1:function:outlineOnly",
                kind: "function",
                name: "outlineOnly",
                startLine: 1,
                headerEndLine: 1,
                endLine: 1,
                children: [],
              },
            ],
          });
        } else {
          fake.sendReply({ id: job.id, lines: ["<span>snip</span>"] });
        }
      };
      if (holdWorker) pendingFlushes.push(run);
      else setImmediate(run);
    });

  const service = new HighlightService({ cacheDir, poolSize: 1, createWorker });
  t.after(() => service.stop());

  // Scenario 1: outline(A) called right before highlight(A)
  let loadsA = 0;
  const loadA = async () => {
    loadsA++;
    await new Promise((r) => setTimeout(r, 10));
    return "export function reconciled() {}\n";
  };

  const pOutA = service.outline("blob-A", "typescript", loadA);
  const pHlA = service.highlight("blob-A", "typescript", loadA);

  const [outA, hlA] = await Promise.all([pOutA, pHlA]);
  assert.equal(loadsA, 1, "blob-A was loaded only once");
  assert.equal(dispatched.length, 1, "only one worker job was dispatched for blob-A");
  assert.equal(dispatched[0]?.kind, "highlight");
  assert.deepEqual(hlA, ["<span>ok</span>"]);
  assert.equal(outA?.symbols[0]?.name, "reconciled");

  // Scenario 2: occupy the worker, queue a background outline(B), then call foreground highlight(B)
  holdWorker = true;
  const pBlocker = service.highlight("blocker", "typescript", async () => "const x = 1;\n");
  while (dispatched.length < 2) {
    await new Promise((r) => setImmediate(r));
  }

  let loadsB = 0;
  const bLoaded = Promise.withResolvers<void>();
  const loadB = async () => {
    loadsB++;
    bLoaded.resolve();
    return "export function reconciled() {}\n";
  };

  const pOutB = service.outline("blob-B", "typescript", loadB, "foreground");
  await bLoaded.promise;
  await new Promise((r) => setImmediate(r));

  // Now call foreground highlight(B) while foreground pOutB is already in this.queue:
  // insert-ahead ordering splices highlight(B) ahead of pOutB so highlight(B) runs first
  // and pOutB is answered from memory without dispatching an outline-only job!
  const pHlB = service.highlight("blob-B", "typescript", loadB, "foreground");
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Release the worker
  holdWorker = false;
  while (pendingFlushes.length > 0) {
    pendingFlushes.shift()?.();
  }

  const [, outB, hlB] = await Promise.all([pBlocker, pOutB, pHlB]);
  assert.equal(loadsB, 1, "blob-B text was loaded only once");
  assert.deepEqual(hlB, ["<span>ok</span>"]);
  assert.equal(outB?.symbols[0]?.name, "reconciled");
  assert.deepEqual(
    dispatched.map((j) => j.kind),
    ["highlight", "highlight", "highlight"],
  );
});

void test("an outline request that joins a highlight job between its two messages falls back to an outline-only job if the worker crashes", async (t) => {
  const cacheDir = tmpDir(t, "purr-crash-between-msgs-");
  const dispatched: HighlightJob[] = [];
  const workers: FakeWorker[] = [];

  const createWorker = (): HighlightWorkerInstance => {
    const fake = new FakeWorker((job, self) => {
      dispatched.push(job);
      if (job.kind === "highlight") {
        // Post only message 1 (lines + outlinePending: true); worker will crash before message 2
        setImmediate(() => {
          self.sendReply({
            id: job.id,
            lines: ["<span>lines-ok</span>"],
            outlinePending: true,
          });
        });
      } else if (job.kind === "outline") {
        setImmediate(() => {
          self.sendReply({
            id: job.id,
            outline: [
              {
                id: "1:function:retriedOnReplacement",
                kind: "function",
                name: "retriedOnReplacement",
                startLine: 1,
                headerEndLine: 1,
                endLine: 1,
                children: [],
              },
            ],
          });
        });
      }
    });
    workers.push(fake);
    return fake;
  };

  const service = new HighlightService({ cacheDir, poolSize: 1, createWorker });
  t.after(() => service.stop());

  // 1. highlight(A) resolves on message 1 while the worker is still waiting to post message 2
  const hlLines = await service.highlight(
    "blob-between",
    "typescript",
    async () => "export function retriedOnReplacement() {}\n",
  );
  assert.deepEqual(hlLines, ["<span>lines-ok</span>"]);
  assert.equal(dispatched.length, 1);

  // 2. Call outline(A) right now (between message 1 and message 2: joins pendingOutline.fromHighlight)
  const pOutline = service.outline(
    "blob-between",
    "typescript",
    async () => "export function retriedOnReplacement() {}\n",
  );

  // 3. Crash the worker before message 2 is ever sent
  workers[0]?.emit("exit", 1);

  // 4. pOutline must fall back to an outline-only job on the replacement worker and succeed!
  const out = await pOutline;
  assert.ok(out);
  assert.equal(out.symbols[0]?.name, "retriedOnReplacement");
  assert.deepEqual(
    dispatched.map((j) => j.kind),
    ["highlight", "outline"],
  );
});

void test("queued outline(A) still runs its outline-only job when a concurrent highlight(A) is served from the highlight disk cache", async (t) => {
  const cacheDir = tmpDir(t, "purr-disk-hit-");
  // Pre-seed the highlight disk cache for blob-disk-A (simulating an upgrade or OUTLINE_VERSION bump where highlight is on disk but outline is not).
  const seedService = new HighlightService({ cacheDir, poolSize: 1 });
  await seedService.highlight(
    "blob-disk-A",
    "typescript",
    async () => "export function fromDisk() {}\n",
  );
  await seedService.outline(
    "blob-disk-A",
    "typescript",
    async () => "export function fromDisk() {}\n",
  );
  await seedService.stop();
  rmSync(join(cacheDir, "outline"), { recursive: true, force: true });

  const dispatched: HighlightJob[] = [];
  const pendingFlushes: Array<() => void> = [];
  let holdWorker = true;

  const createWorker = (): HighlightWorkerInstance =>
    new FakeWorker((job, fake) => {
      dispatched.push(job);
      const run = () => {
        if (job.kind === "outline") {
          fake.sendReply({
            id: job.id,
            outline: [
              {
                id: "1:function:fromDisk",
                kind: "function",
                name: "fromDisk",
                startLine: 1,
                headerEndLine: 1,
                endLine: 1,
                children: [],
              },
            ],
          });
        } else {
          fake.sendReply({ id: job.id, lines: ["<span>blocker</span>"], outlinePending: true });
          setImmediate(() => fake.sendReply({ id: job.id, outline: [] }));
        }
      };
      if (holdWorker) pendingFlushes.push(run);
      else setImmediate(run);
    });

  const service = new HighlightService({ cacheDir, poolSize: 1, createWorker });
  t.after(() => service.stop());

  // 1. Occupy the worker with a blocker job
  const pBlocker = service.highlight("blocker", "typescript", async () => "const x = 1;\n");
  while (dispatched.length < 1) {
    await new Promise((r) => setImmediate(r));
  }

  // 2. Queue outline(blob-disk-A) behind the busy worker
  const outLoaded = Promise.withResolvers<void>();
  const pOutline = service.outline("blob-disk-A", "typescript", async () => {
    outLoaded.resolve();
    return "export function fromDisk() {}\n";
  });
  await outLoaded.promise;
  await new Promise((r) => setImmediate(r));

  // 3. Call highlight(blob-disk-A): hits the highlight disk cache without running a worker job
  const hlLines = await service.highlight("blob-disk-A", "typescript", async () => {
    throw new Error("highlight should hit disk cache");
  });
  assert.equal(hlLines?.length, 1);

  // 4. Release the worker: pOutline's queued outline-only job MUST still run and return the outline (not null!)
  holdWorker = false;
  while (pendingFlushes.length > 0) {
    pendingFlushes.shift()?.();
  }

  await pBlocker;
  const outline = await pOutline;
  assert.ok(outline, "queued outline request must not return null when highlight hits disk");
  assert.equal(outline.symbols[0]?.name, "fromDisk");
});

void test("queued outline waiter falls back to an outline-only job when a concurrent highlight job fails", async (t) => {
  const cacheDir = tmpDir(t, "purr-fallback-");
  const dispatched: HighlightJob[] = [];
  const pendingFlushes: Array<() => void> = [];
  let holdWorker = true;
  let failNextHighlight = true;

  const createWorker = (): HighlightWorkerInstance =>
    new FakeWorker((job, fake) => {
      dispatched.push(job);
      const run = () => {
        if (job.kind === "highlight" && job.text.includes("fallBackFn") && failNextHighlight) {
          failNextHighlight = false;
          fake.sendReply({ id: job.id, error: "simulated highlight failure" });
          return;
        }
        if (job.kind === "outline") {
          fake.sendReply({
            id: job.id,
            outline: [
              {
                id: "1:function:fallBackFn",
                kind: "function",
                name: "fallBackFn",
                startLine: 1,
                headerEndLine: 1,
                endLine: 1,
                children: [],
              },
            ],
          });
          return;
        }
        fake.sendReply({ id: job.id, lines: ["<span>ok</span>"], outlinePending: true });
        setImmediate(() => fake.sendReply({ id: job.id, outline: [] }));
      };
      if (holdWorker) pendingFlushes.push(run);
      else setImmediate(run);
    });

  const service = new HighlightService({ cacheDir, poolSize: 1, createWorker });
  t.after(() => service.stop());

  // Occupy worker so outline(blob-fb) queues first, then highlight(blob-fb) adopts it
  const pBlocker = service.highlight("blocker", "typescript", async () => "const x = 1;\n");
  while (dispatched.length < 1) {
    await new Promise((r) => setImmediate(r));
  }

  const fbLoaded = Promise.withResolvers<void>();
  const pOutline = service.outline("blob-fb", "typescript", async () => {
    fbLoaded.resolve();
    return "export function fallBackFn() {}\n";
  });
  await fbLoaded.promise;
  await new Promise((r) => setImmediate(r));

  const pHighlight = service.highlight(
    "blob-fb",
    "typescript",
    async () => "export function fallBackFn() {}\n",
  );
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Release worker: the highlight job for blob-fb fails, and the adopted outline waiter falls back to an outline-only job
  holdWorker = false;
  while (pendingFlushes.length > 0) {
    pendingFlushes.shift()?.();
  }

  await pBlocker;
  const [hlRes, outRes] = await Promise.all([pHighlight, pOutline]);
  assert.equal(hlRes, null, "failed highlight job returns null");
  assert.ok(outRes, "adopted outline waiter fell back to an outline-only job and succeeded");
  assert.equal(outRes.symbols[0]?.name, "fallBackFn");
});

void test("dispatch-time memory skip answers a queued outline-only job from memory without dispatching to the worker", async (t) => {
  const cacheDir = tmpDir(t, "purr-mem-skip-");
  const dispatched: HighlightJob[] = [];

  const createWorker = (): HighlightWorkerInstance =>
    new FakeWorker((job, fake) => {
      dispatched.push(job);
      fake.sendReply({ id: job.id, lines: ["<span>ok</span>"], outlinePending: true });
      setImmediate(() =>
        fake.sendReply({
          id: job.id,
          outline: [
            {
              id: "1:function:memHit",
              kind: "function",
              name: "memHit",
              startLine: 1,
              headerEndLine: 1,
              endLine: 1,
              children: [],
            },
          ],
        }),
      );
    });

  const service = new HighlightService({ cacheDir, poolSize: 1, createWorker });
  t.after(() => service.stop());

  // 1. Start outline("blob-mem") with a slow load() that waits on a gate before resolving.
  const loadStarted = Promise.withResolvers<void>();
  const loadGate = Promise.withResolvers<string>();
  const pOut = service.outline("blob-mem", "typescript", () => {
    loadStarted.resolve();
    return loadGate.promise;
  });
  await loadStarted.promise;

  // 2. While pOut is still waiting inside fromOutlineDisk (before entry.textPromise is set),
  // run highlight("blob-mem") to completion so outlineState.memory is populated and inFlight(hlKey) is gone.
  const hlLines = await service.highlight(
    "blob-mem",
    "typescript",
    async () => "export function memHit() {}\n",
  );
  assert.deepEqual(hlLines, ["<span>ok</span>"]);
  // Wait for the second message (outline) of highlight("blob-mem") to populate outlineState.memory
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(dispatched.length, 1);

  // 3. Now release pOut's loadGate: pOut calls computeOutline(), and pump()'s dispatch-time memory skip
  // answers it directly from outlineState.memory without dispatching a second worker job!
  loadGate.resolve("export function memHit() {}\n");
  const out = await pOut;
  assert.equal(out?.symbols[0]?.name, "memHit");
  assert.equal(dispatched.length, 1, "dispatch-time memory skip avoided a second worker job");
});

void test("a resolver that could not answer says so, and one with nothing to say answers null", async (t) => {
  const cacheDir = tmpDir(t, "purr-resolve-transient-");
  const createWorker = (): HighlightWorkerInstance =>
    new FakeWorker((job, fake) => fake.sendReply({ id: job.id, error: "worker crashed" }));
  const service = new HighlightService({ cacheDir, poolSize: 1, createWorker });
  t.after(() => service.stop());
  const resolve = (language: string, load: () => Promise<string | null>) =>
    service.resolve("b", language, load, 1, 0);

  assert.equal(await resolve("plaintext", async () => "hello"), null);
  assert.equal(await resolve("typescript", async () => null), null);
  await assert.rejects(
    resolve("typescript", async () => "f();\n"),
    OutlineUnavailableError,
  );
  await assert.rejects(
    resolve("typescript", () => Promise.reject(new Error("git read failed"))),
    OutlineUnavailableError,
  );
  await service.stop();
  await assert.rejects(
    resolve("typescript", async () => "f();\n"),
    OutlineUnavailableError,
  );
});

void test("only a large file that is about to be parsed is held", async (t) => {
  const cacheDir = tmpDir(t, "purr-resolve-large-");
  let parsed = 0;
  const createWorker = (): HighlightWorkerInstance =>
    new FakeWorker((job, fake) => {
      parsed++;
      fake.sendReply({ id: job.id, resolved: null });
    });
  const service = new HighlightService({ cacheDir, poolSize: 1, createWorker });
  t.after(() => service.stop());
  let held = 0;
  const resolve = (language: string, chars: number) =>
    service.resolve(
      "b",
      language,
      async () => "x".repeat(chars),
      1,
      0,
      undefined,
      async () => {
        assert.equal(parsed, 0, "held before the parse");
        held++;
        throw new Error("the reader left");
      },
    );
  const large = LAZY_OUTLINE_THRESHOLD_CHARS + 1;
  assert.equal(await resolve("plaintext", large), null);
  assert.equal(await resolve("typescript", MAX_HIGHLIGHT_CHARS + 1), null);
  assert.equal(held, 0);
  await assert.rejects(resolve("typescript", large), { message: "the reader left" });
  assert.equal(held, 1);
  await resolve("typescript", LAZY_OUTLINE_THRESHOLD_CHARS);
  assert.deepEqual([held, parsed], [1, 1]);
});

void test("transient outline failures reject with OutlineUnavailableError without caching, while deterministic cases return null", async (t) => {
  const cacheDir = tmpDir(t, "purr-outline-transient-");
  let failOnce = true;

  const createWorker = (): HighlightWorkerInstance =>
    new FakeWorker((job, fake) => {
      if (failOnce) {
        failOnce = false;
        fake.sendReply({ id: job.id, error: "worker crashed" });
        return;
      }
      fake.sendReply({
        id: job.id,
        outline: [
          {
            id: "1:function:recovered",
            kind: "function",
            name: "recovered",
            startLine: 1,
            headerEndLine: 1,
            endLine: 1,
            children: [],
          },
        ],
      });
    });

  const service = new HighlightService({ cacheDir, poolSize: 1, createWorker });
  t.after(() => service.stop());

  // 1. Unsupported language and binary blob return deterministic null
  assert.equal(await service.outline("b-plain", "plaintext", async () => "hello"), null);
  assert.equal(await service.outline("b-bin", "typescript", async () => null), null);

  // 2. Worker error rejects with OutlineUnavailableError and is NOT cached
  await assert.rejects(
    service.outline("b-crash", "typescript", async () => "export function recovered() {}\n"),
    OutlineUnavailableError,
  );
  const afterRecovery = await service.outline(
    "b-crash",
    "typescript",
    async () => "export function recovered() {}\n",
  );
  assert.equal(afterRecovery?.symbols[0]?.name, "recovered");

  // 3. Load rejection rejects with OutlineUnavailableError
  await assert.rejects(
    service.outline("b-load-err", "typescript", () => Promise.reject(new Error("git read failed"))),
    OutlineUnavailableError,
  );

  // 4. Stopped service rejects with OutlineUnavailableError
  await service.stop();
  await assert.rejects(
    service.outline("b-stopped", "typescript", async () => "export function f() {}\n"),
    OutlineUnavailableError,
  );
});

void test("handleJob catches an unresolvable grammars dir inside try and posts an error reply instead of throwing", async () => {
  const prev = process.env.PURR_GRAMMARS_DIR;
  process.env.PURR_GRAMMARS_DIR = "/nonexistent/purr-grammars-dir-xyz";
  try {
    const replies: HighlightWorkerReply[] = [];
    await handleJob(
      { id: 99, kind: "outline", language: "typescript", text: "export function f() {}\n" },
      undefined,
      (reply) => {
        replies.push(reply);
      },
    );
    assert.equal(replies.length, 1);
    const r = replies[0];
    assert.ok(r && !("type" in r) && typeof r.error === "string");
    assert.match(r.error, /PURR_GRAMMARS_DIR/);
  } finally {
    if (prev === undefined) delete process.env.PURR_GRAMMARS_DIR;
    else process.env.PURR_GRAMMARS_DIR = prev;
  }
});

void test("multi-worker pool: background outlines keep one slot free for foreground highlight, queued outlines are absorbed without duplicate dispatch, and large files use lazy outline extraction", async (t) => {
  const cacheDir = tmpDir(t, "purr-multiworker-outline-");
  const dispatched: Array<{ workerIdx: number; job: HighlightJob }> = [];
  const pendingFlushes: Array<() => void> = [];
  let workerCount = 0;

  const createWorker = (): HighlightWorkerInstance => {
    const workerIdx = workerCount++;
    return new FakeWorker((job, fake) => {
      dispatched.push({ workerIdx, job });
      pendingFlushes.push(() => {
        if (job.kind === "highlight" && job.skipOutline) {
          fake.sendReply({ id: job.id, lines: ["<span>large</span>"] });
          return;
        }
        if (job.kind === "highlight") {
          fake.sendReply({ id: job.id, lines: ["<span>hl</span>"], outlinePending: true });
          setImmediate(() => {
            fake.sendReply({
              id: job.id,
              outline: [
                {
                  id: "1:function:fn",
                  kind: "function",
                  name: "fn",
                  startLine: 1,
                  headerEndLine: 1,
                  endLine: 1,
                  children: [],
                },
              ],
            });
          });
          return;
        }
        fake.sendReply({
          id: job.id,
          outline: [
            {
              id: "1:function:outOnly",
              kind: "function",
              name: "outOnly",
              startLine: 1,
              headerEndLine: 1,
              endLine: 1,
              children: [],
            },
          ],
        });
      });
    });
  };

  const service = new HighlightService({
    cacheDir,
    poolSize: 2,
    backgroundIdleMs: 0,
    createWorker,
  });
  t.after(() => service.stop());

  // 1. Two background outline jobs queued on a 2-worker pool occupy at most 1 slot, keeping 1 slot free.
  const b1Loaded = Promise.withResolvers<void>();
  const b2Loaded = Promise.withResolvers<void>();
  const pBg1 = service.outline(
    "bg-1",
    "typescript",
    async () => {
      b1Loaded.resolve();
      return "export function a() {}\n";
    },
    "background",
  );
  await b1Loaded.promise;
  while (dispatched.length < 1) {
    await new Promise((r) => setImmediate(r));
  }
  const pBg2 = service.outline(
    "bg-2",
    "typescript",
    async () => {
      b2Loaded.resolve();
      return "export function b() {}\n";
    },
    "background",
  );
  await b2Loaded.promise;
  await new Promise((r) => setImmediate(r));

  assert.equal(dispatched.length, 1, "background outlines occupy at most 1 of the 2 worker slots");
  assert.equal(dispatched[0]?.job.kind, "outline");

  // 2. While bg-2 is queued in backgroundQueue, calling foreground highlight("bg-2") absorbs bg-2's
  //    outline job and dispatches highlight("bg-2") immediately on the kept-free second worker slot!
  const pHlBg2 = service.highlight(
    "bg-2",
    "typescript",
    async () => {
      throw new Error("should reuse bg-2's already-loaded text");
    },
    "foreground",
  );
  while (dispatched.length < 2) {
    await new Promise((r) => setImmediate(r));
  }

  assert.equal(
    dispatched.length,
    2,
    "foreground highlight dispatches immediately on the kept-free slot",
  );
  assert.equal(dispatched[1]?.job.kind, "highlight");

  while (pendingFlushes.length > 0) {
    pendingFlushes.shift()?.();
    await new Promise((r) => setImmediate(r));
  }
  const [outBg1, outBg2, hlBg2] = await Promise.all([pBg1, pBg2, pHlBg2]);
  assert.equal(outBg1?.symbols[0]?.name, "outOnly");
  assert.equal(outBg2?.symbols[0]?.name, "fn");
  assert.deepEqual(hlBg2, ["<span>hl</span>"]);
  assert.equal(
    dispatched.length,
    2,
    "bg-2 was parsed only once (no duplicate outline job dispatched)",
  );

  // 3. Large file (> LAZY_OUTLINE_THRESHOLD_CHARS) sets skipOutline: true on the highlight job
  //    and resolves outline() lazily without calling load() twice.
  let largeLoads = 0;
  const largeText = `export function big() {}\n${"// pad\n".repeat(Math.ceil(LAZY_OUTLINE_THRESHOLD_CHARS / 7) + 10)}`;
  assert.ok(largeText.length > LAZY_OUTLINE_THRESHOLD_CHARS);

  const pLargeHl = service.highlight("large-blob", "typescript", async () => {
    largeLoads++;
    return largeText;
  });
  const pLargeOut = service.outline(
    "large-blob",
    "typescript",
    async () => {
      largeLoads++;
      return largeText;
    },
    "background",
  );

  while (dispatched.length < 3) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(dispatched[2]?.job.kind, "highlight");
  assert.equal(
    dispatched[2]?.job.kind === "highlight" ? dispatched[2].job.skipOutline : undefined,
    true,
  );

  // Flush the single-message highlight job; that releases the slot and dispatches the lazy outline-only job.
  pendingFlushes.shift()?.();
  const largeLines = await pLargeHl;
  assert.deepEqual(largeLines, ["<span>large</span>"]);

  // Explicitly wait for the lazy outline-only job to dispatch (even if fromOutlineDisk takes multiple ticks).
  while (dispatched.length < 4) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(dispatched[3]?.job.kind, "outline");
  pendingFlushes.shift()?.();

  const largeOutline = await pLargeOut;
  assert.equal(largeOutline?.symbols[0]?.name, "outOnly");
  assert.equal(
    largeLoads,
    1,
    "large blob text was loaded only once across highlight and lazy outline",
  );
});

void test("count-based background fairness: 601 sustained foreground or background highlights with a never-empty queue dispatch outline and formatting jobs within K dispatches on 1- and 2-worker pools without timer spin", async (t) => {
  for (const poolSize of [1, 2] as const) {
    for (const hlPriority of ["foreground", "background"] as const) {
      const cacheDir = tmpDir(t, `purr-starve-${poolSize}-${hlPriority}-`);
      const dispatchedKinds: Array<{ kind: HighlightJob["kind"]; blob?: string }> = [];
      const pendingReplies: Array<() => void> = [];
      let timerArms = 0;
      let callbacksWithoutProgress = 0;
      const pendingTimers = new Map<object, () => void>();

      const fakeSetTimeout = (fn: () => void): { unref?: () => unknown } => {
        timerArms += 1;
        const handle = {};
        pendingTimers.set(handle, () => {
          const before = dispatchedKinds.length;
          fn();
          if (dispatchedKinds.length === before) {
            callbacksWithoutProgress += 1;
          }
        });
        return handle;
      };

      const fakeClearTimeout = (handle: { unref?: () => unknown } | undefined): void => {
        if (handle !== undefined) {
          pendingTimers.delete(handle);
        }
      };

      const createWorker = (): HighlightWorkerInstance =>
        new FakeWorker((job, fake) => {
          dispatchedKinds.push({ kind: job.kind, blob: job.text });
          pendingReplies.push(() => {
            if (job.kind === "highlight" && job.skipOutline) {
              fake.sendReply({ id: job.id, lines: ["<span>hl</span>"] });
              return;
            }
            if (job.kind === "highlight") {
              fake.sendReply({ id: job.id, lines: ["<span>hl</span>"], outlinePending: true });
              fake.sendReply({ id: job.id, outline: [] });
              return;
            }
            if (job.kind === "formatting") {
              fake.sendReply({ id: job.id, formattingOnlyRuns: job.runs });
              return;
            }
            fake.sendReply({
              id: job.id,
              outline: [
                {
                  id: "1:function:out",
                  kind: "function",
                  name: "out",
                  startLine: 1,
                  headerEndLine: 1,
                  endLine: 1,
                  children: [],
                },
              ],
            });
          });
        });

      const service = new HighlightService({
        cacheDir,
        poolSize,
        setTimeout: fakeSetTimeout,
        clearTimeout: fakeClearTimeout,
        createWorker,
      });
      t.after(() => service.stop());

      // Seed 15 highlights in the queue (both foreground and background) so the
      // highlight queue is continuously non-empty before and throughout the 601-job stream.
      const windowSize = 15;
      const pendingHighlights: Promise<string[] | null>[] = [];
      for (let i = 0; i < windowSize; i++) {
        const loaded = Promise.withResolvers<void>();
        pendingHighlights.push(
          service.highlight(
            `hl-${i}`,
            "typescript",
            async () => {
              loaded.resolve();
              return `hl-${i}`;
            },
            hlPriority,
          ),
        );
        await loaded.promise;
        await new Promise((r) => setImmediate(r));
      }

      assert.equal(
        dispatchedKinds.length,
        poolSize,
        `poolSize=${poolSize} hlPriority=${hlPriority}: workers should be busy with initial highlights`,
      );

      // Phase 1: Queue outline first, then formatting, while 15 - poolSize highlights remain queued.
      const dispatchesAtOutlineEnqueue = dispatchedKinds.length;
      const outLoaded = Promise.withResolvers<void>();
      const fmtLoaded = Promise.withResolvers<void>();
      const pOutline = service.outline(
        "bg-out-target",
        "typescript",
        async () => {
          outLoaded.resolve();
          return "outline-target";
        },
        "background",
      );
      await outLoaded.promise;
      await new Promise((r) => setImmediate(r));

      const pFormatting = service.formatting(
        "fmt-old",
        "fmt-new",
        "typescript",
        [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1 }],
        async () => "const a = 1;\n",
        async () => {
          fmtLoaded.resolve();
          return "  const a = 1;\n";
        },
        "background",
      );
      await fmtLoaded.promise;
      await new Promise((r) => setImmediate(r));

      // Stream highlights up to 300, enqueueing each new highlight BEFORE completing
      // one running worker job so the highlight queue never empties.
      let fmt2EnqueuedAt = -1;
      let pFormattingFirst: Promise<unknown> | undefined;
      for (let i = windowSize; i <= 600; i++) {
        if (i === 100) {
          // Phase 2: Queue a formatting job alone while the highlight queue is still non-empty
          // to verify formatting itself dispatches within K dispatches.
          fmt2EnqueuedAt = dispatchedKinds.length;
          const fmt2Loaded = Promise.withResolvers<void>();
          pFormattingFirst = service.formatting(
            "fmt2-old",
            "fmt2-new",
            "typescript",
            [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1 }],
            async () => "const b = 1;\n",
            async () => {
              fmt2Loaded.resolve();
              return "  const b = 1;\n";
            },
            "background",
          );
          await fmt2Loaded.promise;
          await new Promise((r) => setImmediate(r));
        }

        const loaded = Promise.withResolvers<void>();
        pendingHighlights.push(
          service.highlight(
            `hl-${i}`,
            "typescript",
            async () => {
              loaded.resolve();
              return `hl-${i}`;
            },
            hlPriority,
          ),
        );
        await loaded.promise;
        await new Promise((r) => setImmediate(r));

        // Complete exactly one running worker job so the queue remains non-empty
        pendingReplies.shift()?.();
      }

      assert.equal(
        timerArms,
        0,
        `poolSize=${poolSize} hlPriority=${hlPriority}: quiet-window timer must not arm while workers have pending dispatch events`,
      );

      while (pendingReplies.length > 0) {
        pendingReplies.shift()?.();
        for (const [id, cb] of Array.from(pendingTimers.entries())) {
          pendingTimers.delete(id);
          cb();
        }
      }
      await Promise.all(pendingHighlights);
      while (pendingReplies.length > 0) {
        pendingReplies.shift()?.();
      }

      const [outRes, fmtRes] = await Promise.all([pOutline, pFormatting, pFormattingFirst]);
      assert.equal(outRes?.symbols[0]?.name, "out");
      assert.equal(fmtRes.length, 1);

      const outlineIdx = dispatchedKinds.findIndex((d) => d.kind === "outline");
      const formattingIdx = dispatchedKinds.findIndex(
        (d) => d.kind === "formatting" && d.blob === "const a = 1;\n",
      );
      const formatting2Idx = dispatchedKinds.findIndex(
        (d) => d.kind === "formatting" && d.blob === "const b = 1;\n",
      );

      assert.ok(
        outlineIdx !== -1 && outlineIdx - dispatchesAtOutlineEnqueue <= MAX_BACKGROUND_SKIPS,
        `poolSize=${poolSize} hlPriority=${hlPriority}: expected outline within K=${MAX_BACKGROUND_SKIPS} dispatches, got ${outlineIdx - dispatchesAtOutlineEnqueue}`,
      );
      assert.ok(
        formattingIdx !== -1 && formattingIdx - outlineIdx <= poolSize,
        `poolSize=${poolSize} hlPriority=${hlPriority}: expected second due job (formatting) on next background slot after outline, got delta ${formattingIdx - outlineIdx}`,
      );
      assert.ok(
        formatting2Idx !== -1 && formatting2Idx - fmt2EnqueuedAt <= MAX_BACKGROUND_SKIPS,
        `poolSize=${poolSize} hlPriority=${hlPriority}: expected standalone formatting within K=${MAX_BACKGROUND_SKIPS} dispatches, got ${formatting2Idx - fmt2EnqueuedAt}`,
      );
      assert.equal(
        callbacksWithoutProgress,
        0,
        `poolSize=${poolSize} hlPriority=${hlPriority}: expected 0 timer callbacks without progress`,
      );
      assert.ok(
        timerArms <= 2,
        `poolSize=${poolSize} hlPriority=${hlPriority}: expected timer arms <= 2 over entire run, got ${timerArms}`,
      );
      await service.stop();
    }
  }
});

void test("idle delay, background-highlight overtake ordering/cap, cached-outline skip, direct async readFile, and stop() backgroundTimer cleanup", async (t) => {
  // 1. Idle delay: on a 2-worker pool, a background outline queued after foreground highlight waits for backgroundIdleMs
  const cacheDir1 = tmpDir(t, "purr-idle-delay-");
  const dispatched1: HighlightJob[] = [];
  let existsSyncCallsOnRead = 0;
  const idleTimers = new Map<object, { fn: () => void; ms: number }>();
  const service1 = new HighlightService({
    cacheDir: cacheDir1,
    poolSize: 2,
    backgroundIdleMs: 60,
    setTimeout: (fn, ms) => {
      const handle = {};
      idleTimers.set(handle, { fn, ms });
      return handle;
    },
    clearTimeout: (handle) => {
      if (handle !== undefined) {
        idleTimers.delete(handle);
      }
    },
    diskDeps: {
      existsSync: () => {
        existsSyncCallsOnRead += 1;
        return false;
      },
      writeFileSync: () => undefined,
      renameSync: () => undefined,
      unlinkSync: () => undefined,
      mkdirSync: () => undefined,
      readdirSync: () => [],
      statSync: () => ({ size: 0, mtimeMs: 0, isDirectory: () => false }),
    },
    createWorker: () =>
      new FakeWorker((job, fake) => {
        dispatched1.push(job);
        setImmediate(() => {
          if (job.kind === "highlight") {
            fake.sendReply({ id: job.id, lines: ["<span>fg</span>"], outlinePending: true });
            setImmediate(() => fake.sendReply({ id: job.id, outline: [] }));
          } else {
            fake.sendReply({ id: job.id, outline: [] });
          }
        });
      }),
  });
  t.after(() => service1.stop());

  await service1.highlight("fg-seed", "typescript", async () => "const a = 1;\n", "foreground");
  const outLoaded = Promise.withResolvers<void>();
  const pBgOut = service1.outline(
    "bg-delayed",
    "typescript",
    async () => {
      outLoaded.resolve();
      return "export function delayed() {}\n";
    },
    "background",
  );
  await outLoaded.promise;
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(
    dispatched1.filter((j) => j.kind === "outline").length,
    0,
    "background outline must wait for backgroundIdleMs quiet window after foreground highlight",
  );
  assert.equal(idleTimers.size, 1, "exactly one quiet-window timer armed");
  const [armedId, armedEntry] = Array.from(idleTimers.entries())[0]!;
  assert.equal(armedEntry.ms, 60);
  idleTimers.delete(armedId);
  armedEntry.fn();
  const bgOutRes = await pBgOut;
  assert.ok(bgOutRes);
  assert.equal(dispatched1.filter((j) => j.kind === "outline").length, 1);
  // Only sweepCacheDir calls diskDeps.existsSync(root) once per cache dir; fromDisk/fromOutlineDisk do not preflight with existsSync.
  assert.ok(
    existsSyncCallsOnRead <= 2,
    `expected no per-file existsSync preflight on disk reads, got ${existsSyncCallsOnRead}`,
  );

  // 2. Background-highlight-before-other-background ordering and skip-count cap
  const cacheDir2 = tmpDir(t, "purr-bg-overtake-");
  const dispatched2: HighlightJob[] = [];
  const pending2: Array<() => void> = [];
  const service2 = new HighlightService({
    cacheDir: cacheDir2,
    poolSize: 1,
    maxBackgroundSkips: 2,
    createWorker: () =>
      new FakeWorker((job, fake) => {
        dispatched2.push(job);
        pending2.push(() => {
          if (job.kind === "highlight") {
            fake.sendReply({ id: job.id, lines: [job.text], outlinePending: true });
            setImmediate(() => fake.sendReply({ id: job.id, outline: [] }));
          } else {
            fake.sendReply({ id: job.id, outline: [] });
          }
        });
      }),
  });
  t.after(() => service2.stop());

  // Occupy the single worker
  const pBlocker = service2.highlight("blocker", "typescript", async () => "blocker");
  while (dispatched2.length < 1) {
    await new Promise((r) => setImmediate(r));
  }

  // Queue a background outline first, then 3 background highlights
  const outQueued = Promise.withResolvers<void>();
  const pOut = service2.outline(
    "out-1",
    "typescript",
    async () => {
      outQueued.resolve();
      return "out-1";
    },
    "background",
  );
  await outQueued.promise;
  await new Promise((r) => setImmediate(r));

  const hl1Queued = Promise.withResolvers<void>();
  const pBgHl1 = service2.highlight(
    "bg-hl-1",
    "typescript",
    async () => {
      hl1Queued.resolve();
      return "bg-hl-1";
    },
    "background",
  );
  await hl1Queued.promise;
  await new Promise((r) => setImmediate(r));

  const hl2Queued = Promise.withResolvers<void>();
  const pBgHl2 = service2.highlight(
    "bg-hl-2",
    "typescript",
    async () => {
      hl2Queued.resolve();
      return "bg-hl-2";
    },
    "background",
  );
  await hl2Queued.promise;
  await new Promise((r) => setImmediate(r));

  const hl3Queued = Promise.withResolvers<void>();
  const pBgHl3 = service2.highlight(
    "bg-hl-3",
    "typescript",
    async () => {
      hl3Queued.resolve();
      return "bg-hl-3";
    },
    "background",
  );
  await hl3Queued.promise;
  await new Promise((r) => setImmediate(r));

  while (dispatched2.length < 5) {
    pending2.shift()?.();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  }
  pending2.shift()?.();
  await Promise.all([pBlocker, pOut, pBgHl1, pBgHl2, pBgHl3]);

  // bg-hl-1 and bg-hl-2 skipped out-1 (up to maxBackgroundSkips = 2), making out-1 due before bg-hl-3!
  assert.deepEqual(
    dispatched2.map((j) => `${j.kind}:${j.text}`),
    [
      "highlight:blocker",
      "highlight:bg-hl-1",
      "highlight:bg-hl-2",
      "outline:out-1",
      "highlight:bg-hl-3",
    ],
  );

  // 3. Cached-outline skip: when outline is already in memory, a subsequent highlight job sets skipOutline: true
  const cacheDir3 = tmpDir(t, "purr-cached-outline-skip-");
  const dispatched3: HighlightJob[] = [];
  const service3 = new HighlightService({
    cacheDir: cacheDir3,
    poolSize: 1,
    createWorker: () =>
      new FakeWorker((job, fake) => {
        dispatched3.push(job);
        setImmediate(() => {
          if (job.kind === "outline") {
            fake.sendReply({
              id: job.id,
              outline: [
                {
                  id: "1:function:cachedFn",
                  kind: "function",
                  name: "cachedFn",
                  startLine: 1,
                  headerEndLine: 1,
                  endLine: 1,
                  children: [],
                },
              ],
            });
          } else {
            fake.sendReply({ id: job.id, lines: ["<span>cached-skip</span>"] });
          }
        });
      }),
  });
  t.after(() => service3.stop());

  const firstOut = await service3.outline(
    "already-outlined",
    "typescript",
    async () => "export function cachedFn() {}\n",
  );
  assert.equal(firstOut?.symbols[0]?.name, "cachedFn");
  assert.equal(dispatched3.length, 1);
  assert.equal(dispatched3[0]?.kind, "outline");

  const hlAfterOut = await service3.highlight(
    "already-outlined",
    "typescript",
    async () => "export function cachedFn() {}\n",
  );
  assert.deepEqual(hlAfterOut, ["<span>cached-skip</span>"]);
  assert.equal(dispatched3.length, 2);
  assert.equal(dispatched3[1]?.kind, "highlight");
  assert.equal(
    dispatched3[1]?.kind === "highlight" ? dispatched3[1].skipOutline : undefined,
    true,
    "highlight job must set skipOutline: true when outline is already cached in memory",
  );

  // 4. stop() cleans up an armed backgroundTimer
  const cacheDir4 = tmpDir(t, "purr-stop-bgtimer-");
  const service4 = new HighlightService({
    cacheDir: cacheDir4,
    poolSize: 2,
    backgroundIdleMs: 60_000,
    createWorker: () =>
      new FakeWorker((job, fake) => {
        setImmediate(() => replyHighlightOrOutline(job, fake));
      }),
  });
  await service4.highlight("seed-stop", "json", async () => '{"a":1}\n', "foreground");
  const stopOutLoaded = Promise.withResolvers<void>();
  const pStopOut = service4
    .outline(
      "pending-stop-out",
      "typescript",
      async () => {
        stopOutLoaded.resolve();
        return "export function s() {}\n";
      },
      "background",
    )
    .catch(() => null);
  await stopOutLoaded.promise;
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Verify backgroundTimer is armed before stop() and cleared by stop()
  assert.ok(
    Reflect.get(service4, "backgroundTimer") !== undefined,
    "backgroundTimer is armed before stop()",
  );
  await service4.stop();
  assert.equal(
    Reflect.get(service4, "backgroundTimer"),
    undefined,
    "stop() must clear backgroundTimer",
  );
  await pStopOut;
  assert.equal(BACKGROUND_IDLE_MS, 150);
  assert.equal(MAX_BACKGROUND_SKIPS, 8);
});

const replyHighlightOrOutline = (job: HighlightJob, fake: FakeWorker): void => {
  if (job.kind === "highlight") {
    fake.sendReply({ id: job.id, lines: ["<span>hl</span>"], outlinePending: true });
    fake.sendReply({ id: job.id, outline: [] });
    return;
  }
  fake.sendReply({ id: job.id, outline: [] });
};

void test("disk-cache highlight hits don't reset the quiet window, so a waiting outline still dispatches", async (t) => {
  const cacheDir = tmpDir(t, "purr-diskhit-quiet-");
  // Warm the disk cache with highlights for 40 blobs.
  const warm = new HighlightService({
    cacheDir,
    poolSize: 2,
    createWorker: () => new FakeWorker((job, fake) => replyHighlightOrOutline(job, fake)),
  });
  for (let i = 0; i < 40; i++) {
    await warm.highlight(`cached-${i}`, "typescript", async () => `cached-${i}`, "foreground");
  }
  await warm.stop();

  // A clock-driven fake timer: callbacks run when simulated time reaches them.
  let now = 0;
  const timers = new Map<object, { at: number; fn: () => void }>();
  const advance = async (ms: number): Promise<void> => {
    now += ms;
    for (const [handle, timer] of timers) {
      if (timer.at <= now && timers.has(handle)) {
        timers.delete(handle);
        timer.fn();
      }
    }
    await new Promise((r) => setImmediate(r));
  };
  const dispatched: HighlightJob["kind"][] = [];
  const service = new HighlightService({
    cacheDir,
    poolSize: 2,
    setTimeout: (fn, ms) => {
      const handle = {};
      timers.set(handle, { at: now + ms, fn });
      return handle;
    },
    clearTimeout: (handle) => {
      if (handle !== undefined) timers.delete(handle);
    },
    createWorker: () =>
      new FakeWorker((job, fake) => {
        dispatched.push(job.kind);
        replyHighlightOrOutline(job, fake);
      }),
  });
  t.after(() => service.stop());

  const outline = service.outline("waiting-outline", "typescript", async () => "x", "background");
  // Cached highlights every 100 ms (shorter than the 150 ms quiet window), for 4 s.
  for (let i = 0; i < 40; i++) {
    const lines = await service.highlight(
      `cached-${i}`,
      "typescript",
      async () => `cached-${i}`,
      "foreground",
    );
    assert.ok(lines, "the highlight is served from the disk cache");
    await advance(100);
    if (dispatched.includes("outline")) break;
  }
  assert.ok(
    dispatched.includes("outline"),
    "the waiting outline dispatched while only disk-cache hits arrived",
  );
  assert.ok(!dispatched.includes("highlight"), "no cached highlight needed a worker");
  await outline;
});
