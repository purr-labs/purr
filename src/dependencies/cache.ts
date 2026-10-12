import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sweepCacheDir, touchEntry, writeFileAtomic } from "../diskCache.ts";
import type { Fetched } from "./fetch.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface TtlCache {
  /** The cached value when fresh; otherwise runs `load`, caching "ok"/"not-found" answers for `ttlMs`. One in-flight load per key. */
  get<T>(
    key: string,
    ttlMs: number | ((result: Fetched<T>) => number),
    load: () => Promise<Fetched<T>>,
  ): Promise<Fetched<T>>;
}

interface MemoryEntry<T> {
  fetchedAt: number;
  result: Fetched<T>;
}

const resolveTtl = <T>(
  ttlMs: number | ((result: Fetched<T>) => number),
  result: Fetched<T>,
): number => (typeof ttlMs === "function" ? ttlMs(result) : ttlMs);

export const createTtlCache = (deps: {
  now: () => number;
  dir: string | null;
  maxBytes?: number;
  maxEntries?: number;
}): TtlCache => {
  const now = deps.now;
  const dir = deps.dir;
  const maxBytes = deps.maxBytes ?? 32 * 1024 * 1024;
  const maxEntries = deps.maxEntries ?? 5000;

  const memCache = new Map<string, MemoryEntry<unknown>>();
  const inFlight = new Map<string, Promise<Fetched<unknown>>>();
  let lastSweepAt = -60_000;

  const setMem = (key: string, entry: MemoryEntry<unknown>): void => {
    memCache.delete(key);
    if (memCache.size >= maxEntries) {
      const oldest = memCache.keys().next().value;
      if (oldest !== undefined) memCache.delete(oldest);
    }
    memCache.set(key, entry);
  };

  const maybeSweep = (): void => {
    if (!dir) return;
    const current = now();
    if (current - lastSweepAt >= 60_000) {
      lastSweepAt = current;
      sweepCacheDir(dir, maxBytes);
    }
  };

  const filePathForKey = (key: string): string | null => {
    if (!dir) return null;
    const hash = createHash("sha1").update(key).digest("hex");
    return join(dir, `${hash}.json`);
  };

  return {
    async get<T>(
      key: string,
      ttlMs: number | ((result: Fetched<T>) => number),
      load: () => Promise<Fetched<T>>,
    ): Promise<Fetched<T>> {
      const mem = memCache.get(key);
      if (mem) {
        // oxlint-disable-next-line no-unsafe-type-assertion -- cached value for key
        const ttl = resolveTtl(ttlMs, mem.result as Fetched<T>);
        if (now() - mem.fetchedAt < ttl) {
          memCache.delete(key);
          memCache.set(key, mem);
          // oxlint-disable-next-line no-unsafe-type-assertion -- cached value for key
          return mem.result as Fetched<T>;
        }
        memCache.delete(key);
      }

      const filePath = filePathForKey(key);
      if (filePath) {
        try {
          if (existsSync(filePath)) {
            const raw = readFileSync(filePath, "utf8");
            const parsed: unknown = JSON.parse(raw);
            if (
              isRecord(parsed) &&
              parsed.key === key &&
              typeof parsed.fetchedAt === "number" &&
              isRecord(parsed.value) &&
              (parsed.value.kind === "ok" || parsed.value.kind === "not-found")
            ) {
              // oxlint-disable-next-line no-unsafe-type-assertion -- disk cached value for key
              const result = parsed.value as Fetched<T>;
              const ttl = resolveTtl(ttlMs, result);
              if (now() - parsed.fetchedAt < ttl) {
                touchEntry(filePath);
                setMem(key, { fetchedAt: parsed.fetchedAt, result });
                return result;
              }
            }
          }
        } catch {
          // ignore disk cache read error
        }
      }

      const pending = inFlight.get(key);
      if (pending) {
        // oxlint-disable-next-line no-unsafe-type-assertion -- in-flight promise for key
        return pending as Promise<Fetched<T>>;
      }

      const promise = (async (): Promise<Fetched<T>> => {
        try {
          const result = await load();
          if (result.kind === "ok" || result.kind === "not-found") {
            const fetchedAt = now();
            setMem(key, { fetchedAt, result });
            if (filePath) {
              try {
                const entry = {
                  key,
                  fetchedAt,
                  value: result,
                };
                writeFileAtomic(filePath, JSON.stringify(entry));
                maybeSweep();
              } catch {
                // best-effort disk cache write
              }
            }
          }
          return result;
        } finally {
          inFlight.delete(key);
        }
      })();

      inFlight.set(key, promise);
      return promise;
    },
  };
};
