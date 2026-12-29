// Answers about a blob that never change, kept in memory (bounded by entries and
// bytes) and on disk (bounded by bytes, swept least recently used first).
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { sweepCacheDir, touchEntry, writeFileAtomic, type DiskCacheDeps } from "./diskCache.ts";

export interface BlobStoreOptions<T> {
  dir: string;
  maxEntries: number;
  /** Measured as the answers' JSON length. */
  maxMemoryBytes: number;
  maxDiskBytes: number;
  sweepIntervalMs: number;
  diskDeps: DiskCacheDeps;
  /** What a parsed disk entry holds, or undefined when it is not one of ours. */
  decode: (parsed: unknown) => T | null | undefined;
  /** What is written for an answer, when not the answer itself. */
  encode?: (value: T | null) => unknown;
}

export class BlobStore<T> {
  private readonly options: BlobStoreOptions<T>;
  // Bounded by bytes, which createCache does not do.
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: byte-capped LRU over the disk entries
  private readonly memory = new Map<string, { value: T | null; bytes: number }>();
  private memoryBytes = 0;
  private lastSweep = Number.NEGATIVE_INFINITY;

  constructor(options: BlobStoreOptions<T>) {
    this.options = options;
  }

  has(key: string): boolean {
    return this.memory.has(key);
  }

  /** The answer in memory, without counting as a use of it. */
  peek(key: string): { value: T | null } | undefined {
    return this.memory.get(key);
  }

  /** The answer in memory, now the most recently used. */
  recall(key: string): { value: T | null } | undefined {
    const entry = this.memory.get(key);
    if (entry) this.remember(key, entry.value, entry.bytes);
    return entry;
  }

  /** Keeps an answer in memory only, evicting the oldest past the entry or byte cap. */
  remember(key: string, value: T | null, bytes: number): void {
    const previous = this.memory.get(key);
    if (previous) {
      this.memory.delete(key);
      this.memoryBytes -= previous.bytes;
    }
    this.memory.set(key, { value, bytes });
    this.memoryBytes += bytes;

    while (
      this.memory.size > 1 &&
      (this.memory.size > this.options.maxEntries || this.memoryBytes > this.options.maxMemoryBytes)
    ) {
      const oldest = this.memory.keys().next();
      if (oldest.done) break;
      this.memoryBytes -= this.memory.get(oldest.value)?.bytes ?? 0;
      this.memory.delete(oldest.value);
    }
  }

  /** The answer on disk, remembered; undefined when there is none that can be trusted. */
  async read(key: string): Promise<T | null | undefined> {
    try {
      const file = this.fileOf(key);
      const raw = await readFile(file, "utf8");
      const value = this.options.decode(JSON.parse(raw));
      if (value === undefined) return undefined;
      touchEntry(file, this.options.diskDeps);
      this.remember(key, value, raw.length);
      return value;
    } catch {
      /* missing, unreadable or corrupt: recompute */
      return undefined;
    }
  }

  /** Keeps an answer in memory, and on disk too when `persist`. */
  store(key: string, value: T | null, persist: boolean): T | null {
    const json = JSON.stringify(this.options.encode ? this.options.encode(value) : value);
    this.remember(key, value, json.length);
    if (persist) {
      try {
        writeFileAtomic(this.fileOf(key), json, this.options.diskDeps);
      } catch {
        /* an unwritable cache directory: the memory cache still serves this process */
      }
      this.sweepSoon();
    }
    return value;
  }

  clear(): void {
    this.memory.clear();
    this.memoryBytes = 0;
  }

  private fileOf(key: string): string {
    return join(this.options.dir, `${key}.json`);
  }

  /** Keeps the directory under its cap: after a write, at most once per interval. */
  private sweepSoon(): void {
    const now = Date.now();
    if (now - this.lastSweep < this.options.sweepIntervalMs) return;
    this.lastSweep = now;
    sweepCacheDir(this.options.dir, this.options.maxDiskBytes, this.options.diskDeps);
  }
}
