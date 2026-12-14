// The demo's one change, as files and commits: an auth gateway whose change adds a token cache in
// three commits (a new store, a function moved to its own file, the store wired in), and the
// author's later push that rebases it onto an updated main and lands a fix. Plain data: the
// repository is built from it (`repository.ts`), and the provider names places in it.

/** Where the demo's changes are stored, and what its locators name: `demo:local:sandbox#1`. */
export const DEMO_NAME = "sandbox";
export const DEMO_NUMBER = 1;

/** The people of the demo: who wrote the change, who reviewed it, and the viewer. */
export const VIEWER = "you";
export const AUTHOR = "alex-chen";
export const REVIEWER_MAYA = "maya-lin";
export const REVIEWER_SAMIR = "samir-k";

export const TITLE = "Cache verified session tokens with bounded TTL";
export const BASE_BRANCH = "main";
export const HEAD_BRANCH = "feat/ttl-token-cache";

export const DESCRIPTION = `## Summary

Adds an in-memory TTL token cache in front of session signature verification so repeated bearer requests within the validity window avoid redundant claim parsing.

### What changed
- **Commit 1:** Introduce \`createTtlStore\` and \`parseTtlMs\` in \`src/cache/ttlStore.ts\` + shared types in \`src/cache/types.ts\`.
- **Commit 2:** Extract \`verifySessionClaims\` out of \`src/auth/middleware.ts\` into \`src/auth/validator.ts\` (notice the **[MOVED]** badge).
- **Commit 3:** Wire \`authenticateRequest\` through \`readCached\` and \`writeCached\`.

> Everything here runs against a git repository on your machine: mark lines, step commits, simulate the author's push, resolve threads or merge, without touching GitHub.`;

/* ------------------------------------------------------------------ files */

const README_BASE = `# Auth Gateway

Lightweight request authentication and session claim validation for internal edge services.

## Modules
- \`src/auth/middleware.ts\` — HTTP \`Authorization\` header parsing and session guard.
- \`src/cache/types.ts\` — Canonical session claim and clock-skew contracts.
`;

const README_PUSHED_MAIN = `${README_BASE}
## Rate-limit response headers
All edge routes attach \`X-RateLimit-Remaining\` and \`X-RateLimit-Reset\` before forwarding upstream.
`;

const TYPES_BASE = `export interface SessionClaims {
  readonly userId: string;
  readonly orgId: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly scopes: readonly string[];
}

export interface ClockSkewPolicy {
  readonly maxSkewMs: number;
}
`;

const TYPES_COMMIT_1 = `export interface SessionClaims {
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
`;

const TTL_STORE_INITIAL = `import type { CacheEntry, TtlStore, TtlStoreOptions } from "./types.ts";

export const MAX_TTL_MS = 15 * 60 * 1000;

export function parseTtlMs(rawTtlMs: number | undefined, fallbackMs: number): number {
  const candidate = rawTtlMs ?? fallbackMs;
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
`;

const TTL_STORE_PUSHED = `import type { CacheEntry, TtlStore, TtlStoreOptions } from "./types.ts";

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
`;

const MIDDLEWARE_BASE_B1 = `import type { SessionClaims } from "../cache/types.ts";

const MAX_CLOCK_SKEW_MS = 60_000;

export function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed.toLowerCase().startsWith("bearer ")) return null;
  const raw = trimmed.slice(7).trim();
  return raw.length > 0 ? raw : null;
}

export function verifySessionClaims(rawToken: string, nowMs: number): SessionClaims | null {
  const segments = rawToken.split(".");
  if (segments.length !== 3) return null;
  let decoded: Record<string, unknown>;
  try {
    decoded = JSON.parse(Buffer.from(segments[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const userId = typeof decoded.sub === "string" ? decoded.sub : "";
  const orgId = typeof decoded.org === "string" ? decoded.org : "";
  const issuedAtMs = typeof decoded.iat === "number" ? decoded.iat * 1000 : Number.NaN;
  const expiresAtMs = typeof decoded.exp === "number" ? decoded.exp * 1000 : Number.NaN;
  if (!userId || !orgId || !Number.isFinite(issuedAtMs) || !Number.isFinite(expiresAtMs)) {
    return null;
  }
  if (issuedAtMs > nowMs + MAX_CLOCK_SKEW_MS) return null;
  if (nowMs >= expiresAtMs) return null;
  const scopes = Array.isArray(decoded.scopes)
    ? decoded.scopes.filter((item): item is string => typeof item === "string")
    : [];
  return { userId, orgId, issuedAtMs, expiresAtMs, scopes };
}

export function authenticateRequest(
  headerValue: string | undefined,
  nowMs: number,
): SessionClaims | null {
  const rawToken = extractBearerToken(headerValue);
  if (!rawToken) return null;
  return verifySessionClaims(rawToken, nowMs);
}
`;

const MIDDLEWARE_BASE_B2 = MIDDLEWARE_BASE_B1.replace(
  "const MAX_CLOCK_SKEW_MS = 60_000;",
  "const MAX_CLOCK_SKEW_MS = 15_000;",
);

const VALIDATOR_COMMIT_2 = `import type { SessionClaims } from "../cache/types.ts";

const CLOCK_SKEW_BUDGET_MS = 15_000;

export function verifySessionClaims(rawToken: string, nowMs: number): SessionClaims | null {
  const segments = rawToken.split(".");
  if (segments.length !== 3) return null;
  let decoded: Record<string, unknown>;
  try {
    decoded = JSON.parse(Buffer.from(segments[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const userId = typeof decoded.sub === "string" ? decoded.sub : "";
  const orgId = typeof decoded.org === "string" ? decoded.org : "";
  const issuedAtMs = typeof decoded.iat === "number" ? decoded.iat * 1000 : Number.NaN;
  const expiresAtMs = typeof decoded.exp === "number" ? decoded.exp * 1000 : Number.NaN;
  if (!userId || !orgId || !Number.isFinite(issuedAtMs) || !Number.isFinite(expiresAtMs)) {
    return null;
  }
  if (issuedAtMs > nowMs + CLOCK_SKEW_BUDGET_MS) return null;
  if (nowMs >= expiresAtMs) return null;
  const scopes = Array.isArray(decoded.scopes)
    ? decoded.scopes.filter((item): item is string => typeof item === "string")
    : [];
  return {
    userId,
    orgId,
    issuedAtMs,
    expiresAtMs,
    scopes,
    tokenFingerprint: rawToken.slice(0, 8),
  };
}
`;

const MIDDLEWARE_COMMIT_2 = `import type { SessionClaims } from "../cache/types.ts";
import { verifySessionClaims } from "./validator.ts";

export function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed.toLowerCase().startsWith("bearer ")) return null;
  const raw = trimmed.slice(7).trim();
  return raw.length > 0 ? raw : null;
}

export function authenticateRequest(
  headerValue: string | undefined,
  nowMs: number,
): SessionClaims | null {
  const rawToken = extractBearerToken(headerValue);
  if (!rawToken) return null;
  return verifySessionClaims(rawToken, nowMs);
}
`;

const MIDDLEWARE_COMMIT_3 = `import { parseTtlMs, readCached, writeCached } from "../cache/ttlStore.ts";
import type { SessionClaims, TtlStore } from "../cache/types.ts";
import { verifySessionClaims } from "./validator.ts";

export function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed.toLowerCase().startsWith("bearer ")) return null;
  const raw = trimmed.slice(7).trim();
  return raw.length > 0 ? raw : null;
}

export function authenticateRequest(
  headerValue: string | undefined,
  cache: TtlStore<SessionClaims>,
  nowMs: number,
): SessionClaims | null {
  const rawToken = extractBearerToken(headerValue);
  if (!rawToken) return null;

  const cached = readCached(cache, rawToken, nowMs);
  if (cached) return cached;

  const verified = verifySessionClaims(rawToken, nowMs);
  if (!verified) return null;

  const ttlMs = parseTtlMs(verified.expiresAtMs - nowMs, cache.defaultTtlMs);
  writeCached(cache, rawToken, verified, ttlMs, nowMs);
  return verified;
}
`;

/* ---------------------------------------------------------------- commits */

/** One file tree: repository path → content. */
export type DemoTree = Readonly<Record<string, string>>;

/** One commit of the demo, by the person and at the moment it was made. */
export interface DemoCommit {
  readonly author: string;
  readonly at: string;
  readonly message: string;
  readonly tree: DemoTree;
}

const BASE_B1: DemoTree = {
  "README.md": README_BASE,
  "src/cache/types.ts": TYPES_BASE,
  "src/auth/middleware.ts": MIDDLEWARE_BASE_B1,
};
const BASE_B2: DemoTree = { ...BASE_B1, "src/auth/middleware.ts": MIDDLEWARE_BASE_B2 };
const BASE_MAIN: DemoTree = { ...BASE_B2, "README.md": README_PUSHED_MAIN };

/** The change's three commits, applied to `base`. */
const changeCommits = (base: DemoTree, at: readonly string[]): DemoCommit[] => {
  const first = {
    ...base,
    "src/cache/types.ts": TYPES_COMMIT_1,
    "src/cache/ttlStore.ts": TTL_STORE_INITIAL,
  };
  const second = {
    ...first,
    "src/auth/validator.ts": VALIDATOR_COMMIT_2,
    "src/auth/middleware.ts": MIDDLEWARE_COMMIT_2,
  };
  const third = { ...second, "src/auth/middleware.ts": MIDDLEWARE_COMMIT_3 };
  return [
    {
      author: AUTHOR,
      at: at[0] ?? "",
      message: "feat(cache): add bounded TTL cache store",
      tree: first,
    },
    {
      author: AUTHOR,
      at: at[1] ?? "",
      message: "refactor(auth): extract session claim validator",
      tree: second,
    },
    {
      author: AUTHOR,
      at: at[2] ?? "",
      message: "feat(auth): resolve bearer tokens through TTL cache",
      tree: third,
    },
  ];
};

/** `main` before the change: two commits, so blame has more than one author to show. */
export const BASE_HISTORY: readonly DemoCommit[] = [
  {
    author: REVIEWER_MAYA,
    at: "2026-11-04T09:15:00Z",
    message: "feat(auth): bootstrap bearer token guard and claim schema",
    tree: BASE_B1,
  },
  {
    author: REVIEWER_SAMIR,
    at: "2026-11-12T14:30:00Z",
    message: "fix(auth): tighten clock skew window to 15 seconds",
    tree: BASE_B2,
  },
];

/** `main` as the change finds it: one commit past where the change started. */
export const MAIN_UPDATE: DemoCommit = {
  author: REVIEWER_SAMIR,
  at: "2026-11-19T09:00:00Z",
  message: "docs: document rate-limit response headers",
  tree: BASE_MAIN,
};

/** The change as first opened: three commits on `main`'s older tip. */
export const INITIAL_COMMITS: readonly DemoCommit[] = changeCommits(BASE_B2, [
  "2026-11-18T10:05:00Z",
  "2026-11-18T10:22:00Z",
  "2026-11-18T10:40:00Z",
]);

/** The author's push: the same three commits on `main`'s tip, and a fix for a review comment. */
export const PUSHED_COMMITS: readonly DemoCommit[] = [
  ...changeCommits(BASE_MAIN, [
    "2026-11-19T11:10:00Z",
    "2026-11-19T11:11:00Z",
    "2026-11-19T11:12:00Z",
  ]),
  {
    author: AUTHOR,
    at: "2026-11-19T11:18:00Z",
    message: "fix(cache): clamp negative TTL values to zero",
    tree: {
      ...changeCommits(BASE_MAIN, ["", "", ""])[2]!.tree,
      "src/cache/ttlStore.ts": TTL_STORE_PUSHED,
    },
  },
];

/** When the author pushed, and when the viewer's review of the first version was submitted. */
export const PUSHED_AT = "2026-11-19T11:18:00Z";
export const VIEWER_REVIEWED_AT = "2026-11-18T11:30:00Z";

/* ----------------------------------------------------------------- places */

/** Line `needle` is on in `content` (1-based), and the column `symbol` starts at there. */
const placeOf = (
  content: string,
  needle: string,
  symbol?: string,
): { line: number; column: number } => {
  const lines = content.split("\n");
  const index = lines.findIndex((row) => row.includes(needle));
  if (index < 0) throw new Error(`the demo's content has no line with ${needle}`);
  const row = lines[index] ?? "";
  return { line: index + 1, column: symbol === undefined ? 0 : Math.max(0, row.indexOf(symbol)) };
};

/** The seeded review threads' ids. */
export const THREAD_IDS = {
  ttlClamp: "demo-thread-ttl-clamp",
  cacheHit: "demo-thread-cache-hit",
  skew: "demo-thread-skew",
} as const;

/** The places the tour points at, found in the content above. */
export const DEMO_TARGETS = {
  movedSource: {
    path: "src/auth/middleware.ts",
    line: placeOf(MIDDLEWARE_BASE_B2, "export function verifySessionClaims").line,
  },
  movedTarget: {
    path: "src/auth/validator.ts",
    line: placeOf(VALIDATOR_COMMIT_2, "export function verifySessionClaims").line,
  },
  valueFlow: {
    path: "src/auth/middleware.ts",
    ...placeOf(
      MIDDLEWARE_COMMIT_3,
      "const rawToken = extractBearerToken(headerValue);",
      "rawToken",
    ),
    symbol: "rawToken",
  },
  // The open threads the tour asks the reviewer to work through.
  inboxThreads: [THREAD_IDS.ttlClamp, THREAD_IDS.cacheHit],
} as const;

/** The seeded threads' lines, found in the content above. */
export const THREAD_LINES = {
  ttlClamp: placeOf(TTL_STORE_INITIAL, "return Math.min(candidate, MAX_TTL_MS);").line,
  cacheHit: placeOf(MIDDLEWARE_COMMIT_3, "const cached = readCached(cache, rawToken, nowMs);").line,
  skew: placeOf(VALIDATOR_COMMIT_2, "if (issuedAtMs > nowMs + CLOCK_SKEW_BUDGET_MS) return null;")
    .line,
} as const;
