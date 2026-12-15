export interface SessionClaims {
  readonly userId: string;
  readonly orgId: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly scopes: readonly string[];
  readonly tokenFingerprint?: string;
}

export interface ClockSkewPolicy {
  readonly maxSkewMs: number;
}

export interface CacheEntry<T> {
  readonly value: T;
  readonly expiresAtMs: number;
}

export interface TtlStoreOptions {
  readonly maxEntries: number;
  readonly defaultTtlMs: number;
}

export interface TtlStore<T> {
  readonly defaultTtlMs: number;
  readonly maxEntries: number;
  readonly entries: Map<string, CacheEntry<T>>;
}
