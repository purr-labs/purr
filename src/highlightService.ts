// Per-blob syntax highlighting for the diff: whole files, off the event loop,
// computed once per (blob, language, highlighter version) and kept in memory
// and on disk. A blob's content never changes, so neither does its output.
// Both caches are bounded: memory by entries and bytes, disk by bytes (written
// atomically and swept least-recently-used first, see src/diskCache.ts).
// See docs/superpowers/specs/2026-09-25-diff-row-recycling-design.md §3 and
// docs/superpowers/specs/2026-11-03-tree-sitter-highlighting-design.md §4.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { MAX_HIGHLIGHT_SNIPPET_CHARS, type HighlightSnippetResult } from "@purr/api-types";
import { languageForFence } from "@purr/highlight";

import {
  defaultDiskCacheDeps,
  sweepCacheDir,
  touchEntry,
  writeFileAtomic,
  type DiskCacheDeps,
} from "./diskCache.ts";
import { HIGHLIGHTER_VERSION, type GrammarId } from "./highlight/policy.ts";
import { cacheDir as defaultCacheDir } from "./sessions.ts";
import type {
  HighlightJob,
  HighlightResult,
  HighlightWarmMessage,
  HighlightWorkerReply,
} from "./highlightWorker.ts";
import { createCache, createDisposerScope, type Cache, type DisposerScope } from "./cache.ts";

/** Entries kept in memory (blobs, not lines). */
const MEMORY_ENTRIES = 200;
/** Memory kept for highlighting, measured as its JSON's length. */
const DEFAULT_MEMORY_BYTES = 32 * 1024 * 1024;
/** The disk cache's cap (`cacheDir()/highlight/`). */
const DEFAULT_DISK_BYTES = 100 * 1024 * 1024;
/** At most one disk sweep per this long, run after a write. */
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
/** Settled snippet results kept in memory. */
const SNIPPET_CACHE_ENTRIES = 500;
/**
 * How long the pool must be idle before a worker due for recycling is
 * replaced. A file the reader opens right after a large one is then
 * highlighted by warm workers rather than freshly started ones.
 */
const RECYCLE_IDLE_MS = 250;
/** Maximum queued snippet text, in UTF-16 units, before new snippet jobs answer `busy`. */
export const MAX_SNIPPET_QUEUE_CHARS = 2 * 1024 * 1024;

export type HighlightPriority = "foreground" | "background";

type SettledSnippetResult = { status: "ok"; lines: string[] } | { status: "plain" };

interface SnippetWaiter {
  resolve: (result: HighlightSnippetResult) => void;
  cleanup: () => void;
}

interface QueuedSnippetJob {
  key: string;
  job: HighlightJob;
  dispatched: boolean;
  waiters: Set<SnippetWaiter>;
}

interface WorkerJobOutcome {
  lines: string[] | null;
  failed: boolean;
}

interface QueuedBlobJob {
  job: HighlightJob;
  resolve: (outcome: WorkerJobOutcome) => void;
}

interface InFlightBlobJob {
  priority: HighlightPriority;
  promise: Promise<string[] | null>;
  queued?: QueuedBlobJob;
}

const snippetKey = (language: string, text: string): string =>
  createHash("sha256")
    .update(language)
    .update("\0")
    .update(text)
    .update("\0")
    .update(HIGHLIGHTER_VERSION)
    .digest("hex");

interface Slot {
  worker: Worker;
  generation: number;
  busy: boolean;
  /** Highlighted a file over the retire threshold; replaced once the pool is idle (§4.5). */
  retireDue: boolean;
  retiring: boolean;
  /** A replacement loading its predecessor's grammars: not free until it reports `warmed`. */
  warming: boolean;
  recycling?: Promise<void>;
  jobId?: number;
  loadedGrammars: GrammarId[];
}

export class HighlightService {
  private readonly dir: string;
  private readonly workerUrl: URL;
  private readonly createWorker: (url: URL) => Worker;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: byte-budgeted LRU syntax highlighting memory
  private readonly memory = new Map<string, { lines: string[] | null; bytes: number }>();
  private memoryBytes = 0;
  private readonly maxMemoryBytes: number;
  private readonly maxDiskBytes: number;
  private readonly sweepIntervalMs: number;
  private readonly diskDeps: DiskCacheDeps;
  private lastSweep = Number.NEGATIVE_INFINITY;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight syntax highlight jobs
  private readonly inFlight = new Map<string, InFlightBlobJob>();
  private readonly snippetCache: Cache<string, SettledSnippetResult>;
  private readonly ownScope: DisposerScope | undefined;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight snippet highlight jobs
  private readonly snippetInFlight = new Map<string, QueuedSnippetJob>();
  private readonly snippetQueue: QueuedSnippetJob[] = [];
  private snippetQueueChars = 0;
  private readonly maxSnippetQueueChars: number;
  private readonly slots: Slot[] = [];
  private readonly queue: QueuedBlobJob[] = [];
  private readonly backgroundQueue: QueuedBlobJob[] = [];
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: waiting syntax highlight requests
  private readonly waiting = new Map<number, (outcome: WorkerJobOutcome) => void>();
  private nextId = 1;
  private stopping = false;
  private readonly poolSize: number;
  private readonly recycleIdleMs: number;
  private recycleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    options: {
      cacheDir?: string;
      poolSize?: number;
      workerUrl?: URL;
      /** Builds each pool worker; tests count them. */
      createWorker?: (url: URL) => Worker;
      maxMemoryBytes?: number;
      maxDiskBytes?: number;
      sweepIntervalMs?: number;
      diskDeps?: DiskCacheDeps;
      scope?: DisposerScope;
      maxSnippetQueueChars?: number;
      maxSnippetCacheEntries?: number;
      /** Idle time before a worker due for recycling is replaced. */
      recycleIdleMs?: number;
    } = {},
  ) {
    this.dir = join(options.cacheDir ?? defaultCacheDir(), "highlight");
    this.maxMemoryBytes = options.maxMemoryBytes ?? DEFAULT_MEMORY_BYTES;
    this.maxDiskBytes = options.maxDiskBytes ?? DEFAULT_DISK_BYTES;
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    this.diskDeps = options.diskDeps ?? defaultDiskCacheDeps;
    this.maxSnippetQueueChars = options.maxSnippetQueueChars ?? MAX_SNIPPET_QUEUE_CHARS;
    this.recycleIdleMs = options.recycleIdleMs ?? RECYCLE_IDLE_MS;
    this.poolSize = options.poolSize ?? Math.max(1, Math.min(2, availableParallelism() - 1));
    this.workerUrl = options.workerUrl ?? new URL("./highlightWorker.ts", import.meta.url);
    this.createWorker = options.createWorker ?? ((url) => new Worker(url));
    const scope = options.scope ?? createDisposerScope();
    this.ownScope = options.scope ? undefined : scope;
    this.snippetCache = createCache<string, SettledSnippetResult>(
      {
        name: "highlight-snippets",
        invalidation: {
          on: "never",
          why: "snippet highlighting is keyed by language, text, and highlighter version",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: options.maxSnippetCacheEntries ?? SNIPPET_CACHE_ENTRIES,
      },
      { scope },
      (k) => k,
    );
    if (options.scope) {
      options.scope.add(() => {
        this.memory.clear();
      });
    }
  }

  private makeJob(text: string, language: string): HighlightJob {
    return { id: this.nextId++, text, language };
  }

  /**
   * Boots the workers now rather than on the first highlight. The app calls
   * this at launch so the first diff does not wait for a worker to start; a
   * service nobody warms (most test servers) never pays for one.
   */
  warm(): void {
    if (this.stopping || this.slots.length > 0) return;
    for (let index = 0; index < this.poolSize; index++) {
      const worker = this.createWorker(this.workerUrl);
      const slot: Slot = {
        worker,
        generation: 1,
        busy: false,
        retireDue: false,
        retiring: false,
        warming: false,
        loadedGrammars: [],
      };
      this.wireWorker(slot, worker, slot.generation);
      this.slots.push(slot);
    }
  }

  private wireWorker(slot: Slot, worker: Worker, generation: number): void {
    worker.unref();

    const onCrash = () => {
      if (slot.generation !== generation) return;
      slot.generation += 1;

      if (slot.jobId !== undefined) {
        const resolve = this.waiting.get(slot.jobId);
        if (resolve) {
          this.waiting.delete(slot.jobId);
          resolve({ lines: null, failed: true });
        }
        slot.jobId = undefined;
      }
      slot.busy = false;
      slot.retireDue = false;
      slot.retiring = false;
      slot.warming = false;

      if (!this.stopping) {
        const nextWorker = this.createWorker(this.workerUrl);
        slot.worker = nextWorker;
        this.wireWorker(slot, nextWorker, slot.generation);
        this.pump();
        this.scheduleRecycle();
      }
    };

    worker.on("message", (message: HighlightWorkerReply) => {
      if (slot.generation !== generation) return;
      if ("type" in message) {
        slot.warming = false;
        this.pump();
        this.scheduleRecycle();
        return;
      }
      const result: HighlightResult = message;
      slot.jobId = undefined;
      if (result.loadedGrammars) {
        slot.loadedGrammars = result.loadedGrammars;
      }
      const failed = typeof result.error === "string";
      const outcome: WorkerJobOutcome = {
        lines: failed ? null : (result.lines ?? null),
        failed,
      };

      // §4.5: a worker that has highlighted a file over the threshold is due
      // for replacement. It keeps serving work until the pool is idle; a due
      // worker that crosses the threshold again is replaced at once.
      if (result.retire && slot.retireDue) {
        const resolve = this.waiting.get(result.id);
        this.retireSlot(slot, worker);
        if (resolve) {
          this.waiting.delete(result.id);
          resolve(outcome);
        }
        return;
      }
      if (result.retire) slot.retireDue = true;

      slot.busy = false;
      worker.unref();
      const resolve = this.waiting.get(result.id);
      if (resolve) {
        this.waiting.delete(result.id);
        resolve(outcome);
      }
      this.pump();
      this.scheduleRecycle();
    });

    worker.on("error", onCrash);
    worker.on("exit", onCrash);
  }

  /**
   * Replaces `worker`: the slot is retiring (not free) until its successor
   * starts under a new generation, so late events from `worker` are ignored.
   */
  private retireSlot(slot: Slot, worker: Worker): void {
    const grammarsToWarm = slot.loadedGrammars;
    slot.loadedGrammars = [];
    slot.retireDue = false;
    slot.retiring = true;
    slot.busy = false;
    slot.generation += 1;
    const recycling = this.recycleSlot(slot, worker, grammarsToWarm).finally(() => {
      if (slot.recycling === recycling) {
        slot.recycling = undefined;
      }
    });
    slot.recycling = recycling;
  }

  private cancelRecycle(): void {
    clearTimeout(this.recycleTimer);
    this.recycleTimer = undefined;
  }

  /** True while any worker is running a job. */
  private get working(): boolean {
    return this.slots.some((slot) => slot.busy);
  }

  /**
   * (Re)starts the countdown after which one due worker is replaced. It runs
   * only while the whole pool is idle: dispatching a job cancels it, and the
   * job's completion starts it again.
   */
  private scheduleRecycle(): void {
    this.cancelRecycle();
    if (this.stopping || this.working || !this.slots.some((slot) => slot.retireDue)) return;
    this.recycleTimer = setTimeout(() => {
      this.recycleTimer = undefined;
      this.recycleOneIdleSlot();
    }, this.recycleIdleMs);
    this.recycleTimer.unref?.();
  }

  /**
   * Replaces one due worker after the pool has been idle (no job running, so
   * none queued) for the countdown, and never two at once: the next waits
   * until the replacement has warmed up (so a pool of two keeps a warm
   * worker) and for another idle spell counted from that warm-up's end.
   */
  private recycleOneIdleSlot(): void {
    if (this.stopping || this.working) return;
    if (this.slots.some((slot) => slot.retiring || slot.warming)) return;
    const slot = this.slots.find((candidate) => candidate.retireDue);
    if (slot) this.retireSlot(slot, slot.worker);
  }

  private async recycleSlot(
    slot: Slot,
    oldWorker: Worker,
    grammarsToWarm: readonly GrammarId[],
  ): Promise<void> {
    await oldWorker.terminate().catch(() => undefined);
    if (this.stopping) {
      slot.retiring = false;
      return;
    }
    const nextWorker = this.createWorker(this.workerUrl);
    slot.worker = nextWorker;
    slot.retiring = false;
    this.wireWorker(slot, nextWorker, slot.generation);
    if (grammarsToWarm.length > 0) {
      slot.warming = true;
      const warmMessage: HighlightWarmMessage = {
        type: "warm",
        grammars: [...grammarsToWarm],
      };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
      nextWorker.postMessage(warmMessage);
    }
    this.pump();
    this.scheduleRecycle();
  }

  /**
   * `blob`'s highlighting as `language`. `load` reads the blob's text (null
   * for a binary blob) and is called only when neither cache has it: a cache
   * hit costs no git and no read of the blob. Foreground requests jump ahead
   * of queued background jobs; if a background job for the same blob is
   * already in flight, it is promoted rather than queued twice.
   */
  highlight(
    blob: string,
    language: string,
    load: () => Promise<string | null>,
    priority: HighlightPriority = "foreground",
  ): Promise<string[] | null> {
    if (this.stopping) return Promise.resolve(null);
    const key = `${blob}-${language}-${HIGHLIGHTER_VERSION}`;
    const remembered = this.memory.get(key);
    if (remembered) {
      this.remember(key, remembered.lines, remembered.bytes);
      return Promise.resolve(remembered.lines);
    }
    const pending = this.inFlight.get(key);
    if (pending) {
      if (priority === "foreground" && pending.priority === "background") {
        pending.priority = "foreground";
        if (pending.queued) {
          const idx = this.backgroundQueue.indexOf(pending.queued);
          if (idx !== -1) {
            this.backgroundQueue.splice(idx, 1);
            this.queue.push(pending.queued);
          }
        }
      }
      return pending.promise;
    }
    const entry: InFlightBlobJob = {
      priority,
      promise: Promise.resolve(null),
    };
    const job = this.fromDisk(key).then(async (cached) => {
      if (cached !== undefined) return cached;
      const text = await load().catch(() => null);
      if (text === null) return this.store(key, null);
      const outcome = await this.compute(text, language, entry);
      if (outcome.failed) return null;
      return this.store(key, outcome.lines);
    });
    entry.promise = job;
    this.inFlight.set(key, entry);
    // The caller handles the job's own rejection; this derived promise must not
    // become an unhandled rejection that takes the server down.
    void job.finally(() => this.inFlight.delete(key)).catch(() => undefined);
    return job;
  }

  /**
   * Highlights Markdown code fences in order. Snippet jobs queue behind blob
   * jobs; a snippet that would push the snippet queue past `maxSnippetQueueChars`
   * answers `busy` without queuing. Aborting `signal` removes any of this
   * request's still-queued snippet jobs.
   */
  highlightSnippets(
    snippets: readonly { language: string; text: string }[],
    signal?: AbortSignal,
  ): Promise<HighlightSnippetResult[]> {
    return Promise.all(
      snippets.map((snippet) => this.highlightSnippet(snippet.language, snippet.text, signal)),
    );
  }

  highlightSnippet(
    rawLanguage: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<HighlightSnippetResult> {
    if (this.stopping) return Promise.resolve({ status: "plain" });
    if (text.length > MAX_HIGHLIGHT_SNIPPET_CHARS) return Promise.resolve({ status: "plain" });
    const language = languageForFence(rawLanguage);
    if (!language) return Promise.resolve({ status: "plain" });
    const key = snippetKey(language, text);
    const cached = this.snippetCache.peek(key);
    if (cached !== undefined) return Promise.resolve(cached.value);
    if (signal?.aborted) return Promise.resolve({ status: "plain" });

    let entry = this.snippetInFlight.get(key);
    if (!entry) {
      if (this.snippetQueueChars + text.length > this.maxSnippetQueueChars) {
        return Promise.resolve({ status: "busy" });
      }
      entry = {
        key,
        job: this.makeJob(text, language),
        dispatched: false,
        waiters: new Set(),
      };
      this.snippetInFlight.set(key, entry);
      this.snippetQueue.push(entry);
      this.snippetQueueChars += text.length;
    }

    const shared = entry;
    return new Promise<HighlightSnippetResult>((resolve) => {
      const onAbort = () => {
        waiter.cleanup();
        shared.waiters.delete(waiter);
        if (shared.waiters.size === 0 && !shared.dispatched) {
          const idx = this.snippetQueue.indexOf(shared);
          if (idx !== -1) {
            this.snippetQueue.splice(idx, 1);
            this.snippetQueueChars -= shared.job.text.length;
          }
          this.snippetInFlight.delete(shared.key);
        }
        resolve({ status: "plain" });
      };
      const waiter: SnippetWaiter = {
        resolve,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      shared.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (!shared.dispatched) {
        this.pump();
      }
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.cancelRecycle();
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      item?.resolve({ lines: null, failed: true });
    }
    while (this.backgroundQueue.length > 0) {
      const item = this.backgroundQueue.shift();
      item?.resolve({ lines: null, failed: true });
    }
    while (this.snippetQueue.length > 0) {
      const entry = this.snippetQueue.shift();
      if (!entry) continue;
      this.snippetQueueChars -= entry.job.text.length;
      this.snippetInFlight.delete(entry.key);
      for (const waiter of entry.waiters) {
        waiter.cleanup();
        waiter.resolve({ status: "plain" });
      }
      entry.waiters.clear();
    }
    for (const [id, resolve] of this.waiting) {
      this.waiting.delete(id);
      resolve({ lines: null, failed: true });
    }
    this.snippetQueueChars = 0;
    this.memory.clear();
    this.snippetCache.clear();
    this.ownScope?.dispose();
    await Promise.all(
      this.slots.map((slot) => {
        slot.generation += 1;
        return slot.recycling ?? slot.worker.terminate();
      }),
    );
  }

  private async fromDisk(key: string): Promise<string[] | null | undefined> {
    try {
      const file = join(this.dir, `${key}.json`);
      const raw = await readFile(file, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed === null ||
        (Array.isArray(parsed) && parsed.every((line) => typeof line === "string"))
      ) {
        touchEntry(file, this.diskDeps);
        this.remember(key, parsed, raw.length);
        return parsed;
      }
    } catch {
      /* not cached yet, or unreadable: compute */
    }
    return undefined;
  }

  private store(key: string, lines: string[] | null): string[] | null {
    const json = JSON.stringify(lines);
    this.remember(key, lines, json.length);
    if (lines !== null) {
      try {
        writeFileAtomic(join(this.dir, `${key}.json`), json, this.diskDeps);
      } catch {
        /* an unwritable cache directory: the memory cache still serves this process */
      }
      this.sweepSoon();
    }
    return lines;
  }

  /** Keeps the disk cache under its cap: after a write, at most once per interval. */
  private sweepSoon(): void {
    const now = Date.now();
    if (now - this.lastSweep < this.sweepIntervalMs) return;
    this.lastSweep = now;
    sweepCacheDir(this.dir, this.maxDiskBytes, this.diskDeps);
  }

  /** Stores result into memory cache front, evicting oldest if exceeding entry or byte cap. */
  private remember(key: string, lines: string[] | null, bytes: number): void {
    const previous = this.memory.get(key);
    if (previous) {
      this.memory.delete(key);
      this.memoryBytes -= previous.bytes;
    }
    this.memory.set(key, { lines, bytes });
    this.memoryBytes += bytes;

    while (
      this.memory.size > 1 &&
      (this.memory.size > MEMORY_ENTRIES || this.memoryBytes > this.maxMemoryBytes)
    ) {
      const oldest = this.memory.keys().next();
      if (oldest.done) break;
      this.memoryBytes -= this.memory.get(oldest.value)?.bytes ?? 0;
      this.memory.delete(oldest.value);
    }
  }

  private compute(
    text: string,
    language: string,
    entry: InFlightBlobJob,
  ): Promise<WorkerJobOutcome> {
    if (this.stopping) return Promise.resolve({ lines: null, failed: true });
    return new Promise((resolve) => {
      const queued: QueuedBlobJob = {
        job: this.makeJob(text, language),
        resolve: (outcome) => {
          entry.queued = undefined;
          resolve(outcome);
        },
      };
      entry.queued = queued;
      if (entry.priority === "foreground") {
        this.queue.push(queued);
      } else {
        this.backgroundQueue.push(queued);
      }
      this.pump();
    });
  }

  private pump(): void {
    if (this.stopping) return;
    this.warm();
    for (const slot of this.slots) {
      if (slot.busy || slot.retiring || slot.warming) continue;
      const nextBlob = this.queue.shift() ?? this.backgroundQueue.shift();
      if (nextBlob) {
        slot.busy = true;
        this.cancelRecycle();
        slot.jobId = nextBlob.job.id;
        slot.worker.ref();
        this.waiting.set(nextBlob.job.id, (outcome) => nextBlob.resolve(outcome));
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
        slot.worker.postMessage(nextBlob.job);
        continue;
      }
      const nextSnippet = this.snippetQueue.shift();
      if (!nextSnippet) return;
      this.snippetQueueChars -= nextSnippet.job.text.length;
      nextSnippet.dispatched = true;
      slot.busy = true;
      this.cancelRecycle();
      slot.jobId = nextSnippet.job.id;
      slot.worker.ref();
      this.waiting.set(nextSnippet.job.id, ({ lines, failed }) => {
        this.snippetInFlight.delete(nextSnippet.key);
        if (this.stopping || nextSnippet.waiters.size === 0) {
          for (const waiter of nextSnippet.waiters) {
            waiter.cleanup();
            waiter.resolve({ status: "plain" });
          }
          nextSnippet.waiters.clear();
          return;
        }
        // A crashed worker or engine failure is transient: answer `busy` (retried,
        // never cached), not `plain`, which the client would keep for good.
        const result: HighlightSnippetResult = failed
          ? { status: "busy" }
          : lines === null
            ? { status: "plain" }
            : { status: "ok", lines };
        if (result.status !== "busy") {
          this.snippetCache.put(nextSnippet.key, { kind: "ok", value: result });
        }
        for (const waiter of nextSnippet.waiters) {
          waiter.cleanup();
          waiter.resolve(result);
        }
        nextSnippet.waiters.clear();
      });
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
      slot.worker.postMessage(nextSnippet.job);
    }
  }
}
