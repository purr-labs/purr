import type { CacheEntry, TtlStore, TtlStoreOptions } from "./types.ts";

export const MAX_TTL_MS = 15 * 60 * 1000;

export function parseTtlMs(rawTtlMs: number | undefined, fallbackMs: number): number {
  const candidate = rawTtlMs ?? fallbackMs;
  if (!Number.isFinite(candidate) || candidate <= 0) {
    return 0;
  }
  return Math.min(candidate, MAX_TTL_MS);
}

export function createTtlStore<T>(options: TtlStoreOptions): TtlStore<T> {
  return {
    defaultTtlMs: options.defaultTtlMs,
    maxEntries: Math.max(1, options.maxEntries),
    entries: new Map<string, CacheEntry<T>>(),
  };
}

export function readCached<T>(store: TtlStore<T>, key: string, nowMs: number): T | null {
  const hit = store.entries.get(key);
  if (!hit) return null;
  if (nowMs >= hit.expiresAtMs) {
    store.entries.delete(key);
    return null;
  }
  return hit.value;
}

export function writeCached<T>(
  store: TtlStore<T>,
  key: string,
  value: T,
  ttlMs: number,
  nowMs: number,
): void {
  if (ttlMs <= 0) return;
  if (store.entries.size >= store.maxEntries && !store.entries.has(key)) {
    const oldestKey = store.entries.keys().next().value;
    if (oldestKey !== undefined) store.entries.delete(oldestKey);
  }
  store.entries.set(key, { value, expiresAtMs: nowMs + ttlMs });
}
