// Per-blob syntax highlighting for the diff: whole files, off the event loop,
// computed once per (blob, language, highlighter version) and kept in memory
// and on disk. A blob's content never changes, so neither does its output.
// Both caches are bounded: memory by entries and bytes, disk by bytes (written
// atomically and swept least-recently-used first, see src/diskCache.ts).
// See docs/superpowers/specs/2026-09-25-diff-row-recycling-design.md §3.
import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { HIGHLIGHTER_VERSION } from "@purr/highlight";

import {
  defaultDiskCacheDeps,
  sweepCacheDir,
  touchEntry,
  writeFileAtomic,
  type DiskCacheDeps,
} from "./diskCache.ts";
import { cacheDir as defaultCacheDir } from "./sessions.ts";
import type { HighlightJob, HighlightResult } from "./highlightWorker.ts";
import type { DisposerScope } from "./cache.ts";

/** Entries kept in memory (blobs, not lines). */
const MEMORY_ENTRIES = 200;
/** Memory kept for highlighting, measured as its JSON's length. */
const DEFAULT_MEMORY_BYTES = 32 * 1024 * 1024;
/** The disk cache's cap (`cacheDir()/highlight/`). */
const DEFAULT_DISK_BYTES = 100 * 1024 * 1024;
/** At most one disk sweep per this long, run after a write. */
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

interface Slot {
  worker: Worker;
  busy: boolean;
  jobId?: number;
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
  private readonly inFlight = new Map<string, Promise<string[] | null>>();
  private readonly slots: Slot[] = [];
  private readonly queue: { job: HighlightJob; resolve: (lines: string[] | null) => void }[] = [];
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: waiting syntax highlight requests
  private readonly waiting = new Map<number, (lines: string[] | null) => void>();
  private nextId = 1;
  private stopping = false;
  private readonly poolSize: number;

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
    } = {},
  ) {
    this.dir = join(options.cacheDir ?? defaultCacheDir(), "highlight");
    this.maxMemoryBytes = options.maxMemoryBytes ?? DEFAULT_MEMORY_BYTES;
    this.maxDiskBytes = options.maxDiskBytes ?? DEFAULT_DISK_BYTES;
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    this.diskDeps = options.diskDeps ?? defaultDiskCacheDeps;
    this.poolSize = options.poolSize ?? Math.max(1, Math.min(2, availableParallelism() - 1));
    this.workerUrl = options.workerUrl ?? new URL("./highlightWorker.ts", import.meta.url);
    this.createWorker = options.createWorker ?? ((url) => new Worker(url));
    if (options.scope) {
      options.scope.add(() => {
        this.memory.clear();
      });
    }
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
      const slot: Slot = { worker, busy: false };
      this.wireWorker(slot, worker);
      this.slots.push(slot);
    }
  }

  private wireWorker(slot: Slot, worker: Worker): void {
    worker.unref();

    let handled = false;
    const onCrash = () => {
      if (handled) return;
      handled = true;

      if (slot.jobId !== undefined) {
        const resolve = this.waiting.get(slot.jobId);
        if (resolve) {
          this.waiting.delete(slot.jobId);
          resolve(null);
        }
        slot.jobId = undefined;
      }
      slot.busy = false;

      if (!this.stopping) {
        const nextWorker = this.createWorker(this.workerUrl);
        slot.worker = nextWorker;
        this.wireWorker(slot, nextWorker);
        this.pump();
      }
    };

    worker.on("message", (result: HighlightResult) => {
      slot.busy = false;
      slot.jobId = undefined;
      worker.unref();
      const resolve = this.waiting.get(result.id);
      if (resolve) {
        this.waiting.delete(result.id);
        resolve(result.lines);
      }
      this.pump();
    });

    worker.on("error", onCrash);
    worker.on("exit", onCrash);
  }

  /**
   * `blob`'s highlighting as `language`. `load` reads the blob's text (null
   * for a binary blob) and is called only when neither cache has it: a cache
   * hit costs no git and no read of the blob.
   */
  highlight(
    blob: string,
    language: string,
    load: () => Promise<string | null>,
  ): Promise<string[] | null> {
    if (this.stopping) return Promise.resolve(null);
    const key = `${blob}-${language}-${HIGHLIGHTER_VERSION}`;
    const remembered = this.memory.get(key);
    if (remembered) {
      this.remember(key, remembered.lines, remembered.bytes);
      return Promise.resolve(remembered.lines);
    }
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const job = this.fromDisk(key).then(async (cached) => {
      if (cached !== undefined) return cached;
      const text = await load().catch(() => null);
      return text === null
        ? this.store(key, null)
        : this.store(key, await this.compute(text, language));
    });
    this.inFlight.set(key, job);
    // The caller handles the job's own rejection; this derived promise must not
    // become an unhandled rejection that takes the server down.
    void job.finally(() => this.inFlight.delete(key)).catch(() => undefined);
    return job;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      item?.resolve(null);
    }
    this.memory.clear();
    await Promise.all(this.slots.map((slot) => slot.worker.terminate()));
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

  private compute(text: string, language: string): Promise<string[] | null> {
    if (this.stopping) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.queue.push({ job: { id: this.nextId++, text, language }, resolve });
      this.pump();
    });
  }

  private pump(): void {
    if (this.stopping) return;
    this.warm();
    for (const slot of this.slots) {
      if (slot.busy) continue;
      const next = this.queue.shift();
      if (!next) return;
      slot.busy = true;
      slot.jobId = next.job.id;
      slot.worker.ref();
      this.waiting.set(next.job.id, next.resolve);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads postMessage does not take targetOrigin
      slot.worker.postMessage(next.job);
    }
  }
}
