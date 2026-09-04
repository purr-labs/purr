// Storage lifecycle: what to reclaim from the bare auto-clone cache, and
// what never to touch. See
// docs/superpowers/specs/2026-09-02-storage-lifecycle-design.md.
//
// Pure by construction — every fs/clock access is behind a `deps` object
// defaulting to the real filesystem, so tests build a fake cache out of
// plain directories (a `config` file, a `FETCH_HEAD` whose mtime
// `utimesSync` sets) and never touch anything real. `scanCache` +
// `planEviction` are read-only; §2's deletion path lives in the next layer.

import {
  readdirSync,
  lstatSync,
  statSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  realpathSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, dirname, basename, relative, sep } from "node:path";

import type {
  GcPlanItem,
  GcResult,
  StorageLastRun,
  StoragePayload,
  StoragePolicy,
  StorageRepoStatus,
} from "@purr/api-types";

import { cacheDir, protectedCacheDirs } from "./sessions.ts";
import type { SessionManager } from "./sessions.ts";
import { stateDir, listSessions } from "./state.ts";
import type { SessionSummary } from "./state.ts";

/** The wire shape (see `@purr/api-types`) IS the policy shape — no server-only fields to add. */
export type { StoragePolicy };

/* --------------------------------------------------------------- policy */

export const DEFAULT_POLICY: StoragePolicy = {
  idleDays: 30,
  maxBytes: 2 * 1024 * 1024 * 1024,
};

/**
 * Nothing used inside this window is ever evicted (§2.2's grace floor),
 * which doubles as the cross-process protection (§2.4): a clone another
 * purr instance opened in the last 24h always has a fresh `FETCH_HEAD`.
 */
export const GRACE_FLOOR_MS = 24 * 60 * 60 * 1000;

/** Directories renamed here mid-eviction are skipped by every scan (§2.4) and reaped by `reapEvicting`. */
export const EVICTING_PREFIX = ".evicting-";

/** The on-disk shape of `$XDG_STATE_HOME/purr/storage.json` (§2.3). */
export type LastRun = StorageLastRun;

interface StorageFile {
  version: 1;
  policy: StoragePolicy;
  lastRun: LastRun | null;
}

const storageFilePath = (): string => join(stateDir(), "storage.json");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const asPolicy = (value: unknown): StoragePolicy => {
  if (!isRecord(value)) return { ...DEFAULT_POLICY };
  const { idleDays, maxBytes } = value;
  return {
    idleDays:
      typeof idleDays === "number" && Number.isFinite(idleDays)
        ? idleDays
        : DEFAULT_POLICY.idleDays,
    maxBytes:
      typeof maxBytes === "number" && Number.isFinite(maxBytes)
        ? maxBytes
        : DEFAULT_POLICY.maxBytes,
  };
};

const asLastRun = (value: unknown): LastRun | null => {
  if (!isRecord(value)) return null;
  const { at, freedBytes, evicted } = value;
  if (typeof at !== "string" || typeof freedBytes !== "number" || !Array.isArray(evicted)) {
    return null;
  }
  return { at, freedBytes, evicted: evicted.filter((e): e is string => typeof e === "string") };
};

const loadStorageFile = (): StorageFile => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(storageFilePath(), "utf8"));
    if (isRecord(parsed)) {
      return { version: 1, policy: asPolicy(parsed.policy), lastRun: asLastRun(parsed.lastRun) };
    }
  } catch {
    // No file yet, or corrupt — defaults, same discipline as `state.ts#load`.
  }
  return { version: 1, policy: { ...DEFAULT_POLICY }, lastRun: null };
};

/** The current policy, or the defaults when `storage.json` doesn't exist yet or is unreadable. */
export const loadPolicy = (): StoragePolicy => loadStorageFile().policy;

/** The outcome of the most recently applied plan, or `null` before the first one. */
export const loadLastRun = (): LastRun | null => loadStorageFile().lastRun;

/** Writes a new policy, preserving whatever `lastRun` is already recorded. */
export const savePolicy = (policy: StoragePolicy): void => {
  mkdirSync(stateDir(), { recursive: true });
  const current = loadStorageFile();
  writeFileSync(
    storageFilePath(),
    JSON.stringify({ version: 1, policy, lastRun: current.lastRun }, null, 2),
  );
};

/** Writes a new `lastRun`, preserving whatever policy is already recorded. */
export const saveLastRun = (lastRun: LastRun): void => {
  mkdirSync(stateDir(), { recursive: true });
  const current = loadStorageFile();
  writeFileSync(
    storageFilePath(),
    JSON.stringify({ version: 1, policy: current.policy, lastRun }, null, 2),
  );
};

/* ------------------------------------------------------------- inventory */

/** One bare clone in the cache. */
export interface RepoEntry {
  owner: string;
  repo: string;
  dir: string;
  bytes: number;
  /**
   * `max(mtime(FETCH_HEAD), max lastInteractionAt of state files whose
   * repoPath points here)`, epoch ms — design §2.2. Falls back to the
   * clone directory's own mtime when neither exists.
   */
  lastUsedAt: number;
}

export interface Inventory {
  repos: RepoEntry[];
  totalBytes: number;
}

/** Everything `scanCache` touches, injectable so tests never read the real cache or state dir. */
export interface ScanDeps {
  cacheDir: () => string;
  listSessions: () => SessionSummary[];
  /** `readdirSync(dir, { withFileTypes: true })`, empty on a missing/unreadable dir. */
  readdir: (dir: string) => Dirent[];
  /** A path's mtime in epoch ms, or `null` if it doesn't exist. */
  statMtimeMs: (path: string) => number | null;
  /** `st_blocks * 512` (allocated bytes — what `du` reports), summed recursively. */
  sizeOfDir: (dir: string) => number;
}

const readdirSafe = (dir: string): Dirent[] => {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

const statMtimeMsSafe = (path: string): number | null => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
};

/**
 * Recursive allocated-byte size. Symlinked entries count their own directory
 * entry only (never followed) — a slot the user linked to a real clone owns
 * that clone, and following the link would double-count or read outside the
 * cache entirely.
 */
const sizeOfDir = (dir: string): number => {
  let total = 0;
  for (const entry of readdirSafe(dir)) {
    const path = join(dir, entry.name);
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      continue;
    }
    total += stat.blocks * 512;
    if (entry.isDirectory() && !entry.isSymbolicLink()) total += sizeOfDir(path);
  }
  return total;
};

export const defaultScanDeps: ScanDeps = {
  cacheDir,
  listSessions,
  readdir: readdirSafe,
  statMtimeMs: statMtimeMsSafe,
  sizeOfDir,
};

/** `dir -> latest lastInteractionAt` across every state file whose `repoPath` names it (§2.2). */
const lastInteractionByDir = (sessions: SessionSummary[]): Map<string, number> => {
  const byDir = new Map<string, number>();
  for (const session of sessions) {
    if (!session.repoPath || !session.lastInteractionAt) continue;
    const at = Date.parse(session.lastInteractionAt);
    if (Number.isNaN(at)) continue;
    const current = byDir.get(session.repoPath);
    if (current === undefined || at > current) byDir.set(session.repoPath, at);
  }
  return byDir;
};

/**
 * Walks `cacheDir()/repos/<owner>/<repo>`. Skips symlinked slots (owned by
 * the user's own clone, never purr's to reclaim) and `.evicting-*`
 * leftovers (mid-deletion or crash debris — never a candidate, never
 * counted). Every real directory two levels under `repos/` is a repo, by
 * construction: it is the exact shape `sessions.ts#cloneCachePath` writes.
 */
export const scanCache = (deps: ScanDeps = defaultScanDeps): Inventory => {
  const root = join(deps.cacheDir(), "repos");
  const interactions = lastInteractionByDir(deps.listSessions());
  const repos: RepoEntry[] = [];
  let totalBytes = 0;
  for (const ownerEntry of deps.readdir(root)) {
    if (!ownerEntry.isDirectory() || ownerEntry.isSymbolicLink()) continue;
    const ownerDir = join(root, ownerEntry.name);
    for (const repoEntry of deps.readdir(ownerDir)) {
      if (!repoEntry.isDirectory() || repoEntry.isSymbolicLink()) continue;
      if (repoEntry.name.startsWith(EVICTING_PREFIX)) continue;
      const dir = join(ownerDir, repoEntry.name);
      const bytes = deps.sizeOfDir(dir);
      const fetchHeadAt = deps.statMtimeMs(join(dir, "FETCH_HEAD"));
      const interactionAt = interactions.get(dir) ?? null;
      const signals = [fetchHeadAt, interactionAt].filter((v): v is number => v !== null);
      const lastUsedAt =
        signals.length > 0 ? Math.max(...signals) : (deps.statMtimeMs(dir) ?? Date.now());
      repos.push({ owner: ownerEntry.name, repo: repoEntry.name, dir, bytes, lastUsedAt });
      totalBytes += bytes;
    }
  }
  return { repos, totalBytes };
};

/* ------------------------------------------------------------------ plan */

export type EvictReason = "idle" | "over-cap";
export type KeepReason = "protected" | "grace" | "under-cap";

export interface EvictionItem {
  dir: string;
  repo: string;
  bytes: number;
  reason: EvictReason;
}

export interface KeepItem {
  dir: string;
  repo: string;
  bytes: number;
  reason: KeepReason;
}

export interface Plan {
  evict: EvictionItem[];
  keep: KeepItem[];
}

const repoNameOf = (entry: RepoEntry): string => `${entry.owner}/${entry.repo}`;

/**
 * Applies grace floor → idle TTL → size cap, in that order (§2.2). A
 * protected clone (a live or opening session holds it) is never a
 * candidate for either rule; a clone inside the grace floor survives both
 * rules regardless of policy. `graceFloorMs` is a parameter (not always
 * `GRACE_FLOOR_MS`) so `purr gc --all` can bypass it explicitly (§3) while
 * still consulting `protectedDirs`.
 */
export const planEviction = (
  inventory: Inventory,
  policy: StoragePolicy,
  protectedDirs: ReadonlySet<string>,
  now: number = Date.now(),
  graceFloorMs: number = GRACE_FLOOR_MS,
): Plan => {
  const evict: EvictionItem[] = [];
  const decided = new Map<string, KeepReason>();
  const idleMs = policy.idleDays > 0 ? policy.idleDays * 24 * 60 * 60 * 1000 : Infinity;
  const eligible: RepoEntry[] = [];

  for (const entry of inventory.repos) {
    if (protectedDirs.has(entry.dir)) {
      decided.set(entry.dir, "protected");
    } else if (now - entry.lastUsedAt < graceFloorMs) {
      decided.set(entry.dir, "grace");
    } else {
      eligible.push(entry);
    }
  }

  const stillEligible: RepoEntry[] = [];
  for (const entry of eligible) {
    if (now - entry.lastUsedAt > idleMs) {
      evict.push({ dir: entry.dir, repo: repoNameOf(entry), bytes: entry.bytes, reason: "idle" });
    } else {
      stillEligible.push(entry);
    }
  }

  // Size cap: LRU among what idle TTL left, against the total of what idle
  // TTL left standing (protected/grace entries count toward the total —
  // they occupy real bytes — but can never be the ones evicted to shrink it).
  const evictedDirs = new Set(evict.map((e) => e.dir));
  let totalBytes = inventory.repos
    .filter((e) => !evictedDirs.has(e.dir))
    .reduce((sum, e) => sum + e.bytes, 0);
  const maxBytes = policy.maxBytes > 0 ? policy.maxBytes : Infinity;
  const capEvicted = new Set<string>();
  for (const entry of stillEligible.toSorted((a, b) => a.lastUsedAt - b.lastUsedAt)) {
    if (totalBytes <= maxBytes) break;
    evict.push({ dir: entry.dir, repo: repoNameOf(entry), bytes: entry.bytes, reason: "over-cap" });
    capEvicted.add(entry.dir);
    totalBytes -= entry.bytes;
  }

  const keep: KeepItem[] = [];
  for (const entry of inventory.repos) {
    if (evictedDirs.has(entry.dir) || capEvicted.has(entry.dir)) continue;
    keep.push({
      dir: entry.dir,
      repo: repoNameOf(entry),
      bytes: entry.bytes,
      reason: decided.get(entry.dir) ?? "under-cap",
    });
  }

  return { evict, keep };
};

/**
 * `purr gc --all`: every non-protected clone, regardless of idle time,
 * size cap, or the grace floor — the explicit escape hatch from the
 * recency-based cross-instance protection (§2.4/§3). A live/opening
 * session is still never a candidate.
 */
export const planEvictionAll = (inventory: Inventory, protectedDirs: ReadonlySet<string>): Plan => {
  const evict: EvictionItem[] = [];
  const keep: KeepItem[] = [];
  for (const entry of inventory.repos) {
    const repo = repoNameOf(entry);
    if (protectedDirs.has(entry.dir)) {
      keep.push({ dir: entry.dir, repo, bytes: entry.bytes, reason: "protected" });
    } else {
      evict.push({ dir: entry.dir, repo, bytes: entry.bytes, reason: "idle" });
    }
  }
  return { evict, keep };
};

/* --------------------------------------------------------------- apply */

/** Thrown by `assertEvictable` — the one reason ANY deletion in this module is refused. */
export class NotEvictableError extends Error {}

/** Everything `assertEvictable` touches, injectable for the guard tests below. */
export interface AssertDeps {
  cacheDir: () => string;
  realpath: (path: string) => string;
  lstat: (path: string) => { isSymbolicLink(): boolean };
}

const defaultAssertDeps: AssertDeps = {
  cacheDir,
  realpath: realpathSync,
  lstat: lstatSync,
};

/**
 * The ONE gate every deletion in this module goes through (§2.5): `path`
 * must resolve to a real, non-symlink, direct grandchild of
 * `cacheDir()/repos` — i.e. exactly the shape `repos/<owner>/<repo>`, never
 * `repos/<owner>` itself, never `cacheDir()` itself, and never anything
 * under the state dir (which isn't even a descendant of the cache root) —
 * and must not be a member of `protectedDirs`. Throws otherwise, BEFORE any
 * rename: this is the invariant the "never touches a precious file" test
 * (test/storage.test.ts) pins.
 */
export const assertEvictable = (
  path: string,
  protectedDirs: ReadonlySet<string>,
  deps: AssertDeps = defaultAssertDeps,
): void => {
  if (protectedDirs.has(path)) {
    throw new NotEvictableError(`not evictable — a live or opening session holds it: ${path}`);
  }
  let isSymlink: boolean;
  try {
    isSymlink = deps.lstat(path).isSymbolicLink();
  } catch {
    throw new NotEvictableError(`not evictable — does not exist: ${path}`);
  }
  if (isSymlink) throw new NotEvictableError(`not evictable — a symlink: ${path}`);

  let real: string;
  let root: string;
  try {
    real = deps.realpath(path);
    root = deps.realpath(join(deps.cacheDir(), "repos"));
  } catch {
    throw new NotEvictableError(`not evictable — does not exist: ${path}`);
  }
  const rel = relative(root, real);
  const parts = rel.split(sep);
  const isDirectGrandchild =
    rel !== "" &&
    !rel.startsWith("..") &&
    parts.length === 2 &&
    parts.every((part) => part !== "" && part !== ".");
  if (!isDirectGrandchild) {
    throw new NotEvictableError(
      `not evictable — not a direct grandchild of the clone cache root: ${path}`,
    );
  }
};

export interface ApplyOptions {
  /** Report the plan without touching the filesystem or `storage.json`. */
  dryRun?: boolean;
}

/** Everything `applyPlan` touches beyond `assertEvictable`, injectable for tests. */
export interface ApplyDeps {
  rename: (from: string, to: string) => void;
  rm: (dir: string) => void;
  now: () => number;
  assertEvictable: (path: string, protectedDirs: ReadonlySet<string>) => void;
  saveLastRun: (run: LastRun) => void;
}

const rmRecursive = (dir: string): void => {
  rmSync(dir, { recursive: true, force: true });
};

const defaultApplyDeps: ApplyDeps = {
  rename: renameSync,
  rm: rmRecursive,
  now: Date.now,
  assertEvictable,
  saveLastRun,
};

export interface ApplyResult {
  evicted: EvictionItem[];
  freedBytes: number;
  dryRun: boolean;
}

/**
 * Applies `plan.evict`: for each item, `assertEvictable` first (so a
 * hand-built plan containing a state-dir or otherwise disallowed path
 * deletes NOTHING for that item — the throw happens before any rename),
 * then rename to `<owner>/.evicting-<repo>-<uuid>` and remove the renamed
 * copy (§2.4) — never `rm` the original name directly, so a racing
 * `resolveRepoDir` sees a missing directory (clone fresh) rather than a
 * half-deleted one. Records `lastRun` in `storage.json` on success.
 * `dryRun` returns the plan's own evict list untouched — no rename, no
 * `rm`, no write to `storage.json` — so the filesystem stays byte-identical.
 */
export const applyPlan = (
  plan: Plan,
  protectedDirs: ReadonlySet<string>,
  options: ApplyOptions = {},
  deps: ApplyDeps = defaultApplyDeps,
): ApplyResult => {
  if (options.dryRun) {
    return {
      evicted: plan.evict,
      freedBytes: plan.evict.reduce((sum, item) => sum + item.bytes, 0),
      dryRun: true,
    };
  }
  const evicted: EvictionItem[] = [];
  let freedBytes = 0;
  for (const item of plan.evict) {
    deps.assertEvictable(item.dir, protectedDirs);
    const staging = join(
      dirname(item.dir),
      `${EVICTING_PREFIX}${basename(item.dir)}-${randomUUID()}`,
    );
    deps.rename(item.dir, staging);
    deps.rm(staging);
    evicted.push(item);
    freedBytes += item.bytes;
  }
  deps.saveLastRun({
    at: new Date(deps.now()).toISOString(),
    freedBytes,
    evicted: evicted.map((item) => item.repo),
  });
  return { evicted, freedBytes, dryRun: false };
};

/** Everything `reapEvicting` touches, injectable for tests. */
export interface ReapDeps {
  cacheDir: () => string;
  readdir: (dir: string) => Dirent[];
  rm: (dir: string) => void;
}

const defaultReapDeps: ReapDeps = {
  cacheDir,
  readdir: readdirSafe,
  rm: rmRecursive,
};

/**
 * Removes any `.evicting-*` directory left behind by a crash mid-eviction
 * (§2.4) — `applyPlan` itself never leaves one under normal operation
 * (rename then `rm`, synchronously in sequence), but a process killed
 * between those two steps does. Best-effort: a directory another process
 * is concurrently reaping is simply skipped on the next call.
 */
export const reapEvicting = (deps: ReapDeps = defaultReapDeps): void => {
  const root = join(deps.cacheDir(), "repos");
  for (const ownerEntry of deps.readdir(root)) {
    if (!ownerEntry.isDirectory()) continue;
    const ownerDir = join(root, ownerEntry.name);
    for (const entry of deps.readdir(ownerDir)) {
      if (entry.isDirectory() && entry.name.startsWith(EVICTING_PREFIX)) {
        deps.rm(join(ownerDir, entry.name));
      }
    }
  }
};

/* -------------------------------------------------------------- state scan */

export interface StateStats {
  files: number;
  bytes: number;
  outboxFiles: number;
}

/** Everything `scanState` touches, injectable for tests. */
export interface ScanStateDeps {
  stateDir: () => string;
  readdir: (dir: string) => Dirent[];
  fileSize: (path: string) => number;
}

const fileSizeSafe = (path: string): number => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

const defaultScanStateDeps: ScanStateDeps = {
  stateDir,
  readdir: readdirSafe,
  fileSize: fileSizeSafe,
};

/** `state.ts#fileFor`'s exact filename shape — the review-state file count, not the outbox's. */
const SESSION_FILE_PATTERN = /^[\w.-]+__[\w.-]+__\d+\.json$/;
const OUTBOX_SUFFIX = ".outbox.json";

/**
 * Byte/file counts under the state dir, for Settings → Storage's "Review
 * state: N PRs · X KB — kept forever" line (design §5). Read-only, and
 * NEVER a decision input for a deletion — the janitor has no code path
 * that enumerates the state dir for THAT (§2.1); this is display only.
 */
export const scanState = (deps: ScanStateDeps = defaultScanStateDeps): StateStats => {
  let files = 0;
  let bytes = 0;
  let outboxFiles = 0;
  const walk = (dir: string): void => {
    for (const entry of deps.readdir(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      bytes += deps.fileSize(path);
      if (entry.name.endsWith(OUTBOX_SUFFIX)) outboxFiles += 1;
      else if (SESSION_FILE_PATTERN.test(entry.name)) files += 1;
    }
  };
  walk(deps.stateDir());
  return { files, bytes, outboxFiles };
};

/* ---------------------------------------------------------------- janitor */

export interface GcOptions {
  /** Report the plan without applying it. */
  dryRun?: boolean;
  idleDays?: number;
  maxBytes?: number;
  /** Bypasses idle/cap thresholds AND the grace floor entirely — `purr gc --all`. */
  all?: boolean;
}

const toPlanItem = (item: { repo: string; bytes: number; reason: string }): GcPlanItem => ({
  repo: item.repo,
  bytes: item.bytes,
  reason: item.reason,
});

const toGcResult = (plan: Plan, freedBytes: number, dryRun: boolean): GcResult => ({
  dryRun,
  evicted: plan.evict.map(toPlanItem),
  kept: plan.keep.map(toPlanItem),
  freedBytes,
});

/**
 * Composes `scanCache`/`planEviction`/`applyPlan` against a `SessionManager`'s
 * protected set (design §2.4) and `storage.json`'s policy — the one stateful
 * object `bin/purr.ts` holds onto, constructs BEFORE any `SessionManager`
 * exists, and hands to `startServer({ storage })`.
 *
 * That ordering is why the `SessionManager` isn't a constructor argument:
 * `startServer` builds its own internal one (as it always has) and calls
 * `attachSessions` on whatever `storage` it was given, once, right after —
 * before that manager's `open` can run for the very first time. Every method
 * below that needs the protected set reads `sessions` (the attached
 * reference) at CALL time, so `bin/purr.ts`'s later `sweep()` — fired from a
 * timer scheduled only after `startServer` has already resolved and
 * attached — sees a real one. Before attachment, the protected set is empty:
 * exactly correct for a `purr gc` CLI invocation, which never has a
 * `SessionManager` at all (§6, "cannot see a running server's open sessions").
 *
 * `payload()` is a 60s single-flight cache so a Settings-modal open and a
 * poll tick a moment later don't each re-`scanCache` the whole tree.
 */
export interface StorageJanitor {
  /** Called once by `startServer`, right after it builds its own `SessionManager`. */
  attachSessions: (sessions: SessionManager) => void;
  payload: () => Promise<StoragePayload>;
  setPolicy: (policy: StoragePolicy) => StoragePolicy;
  gc: (options?: GcOptions) => Promise<GcResult>;
  /** Fired by `resolveRepoDir`'s clone branch (design §3) — cap-only, fire-and-forget from the caller's perspective. */
  onCloneComplete: (dir: string) => Promise<void>;
  /** The full idle+cap sweep, for the deferred at-start `setTimeout` and a bare `purr gc`. */
  sweep: () => Promise<GcResult>;
}

export interface StorageJanitorOptions {
  now?: () => number;
  /** How long `payload()` may serve an already-computed inventory, ms. */
  payloadTtlMs?: number;
}

export const createStorageJanitor = (options: StorageJanitorOptions = {}): StorageJanitor => {
  const now = options.now ?? Date.now;
  const ttlMs = options.payloadTtlMs ?? 60_000;
  let cached: { at: number; promise: Promise<StoragePayload> } | null = null;
  let sessions: SessionManager | null = null;

  const getProtectedDirs = (): ReadonlySet<string> =>
    sessions ? protectedCacheDirs(sessions) : new Set();

  const buildPayload = (): StoragePayload => {
    const inventory = scanCache();
    const policy = loadPolicy();
    const protectedDirs = getProtectedDirs();
    const plan = planEviction(inventory, policy, protectedDirs, now());
    const evictReason = new Map(plan.evict.map((item) => [item.dir, item.reason]));
    const keepReason = new Map(plan.keep.map((item) => [item.dir, item.reason]));
    const repos: StorageRepoStatus[] = inventory.repos.map((entry) => ({
      repo: `${entry.owner}/${entry.repo}`,
      bytes: entry.bytes,
      lastUsedAt: new Date(entry.lastUsedAt).toISOString(),
      protected: keepReason.get(entry.dir) === "protected",
      evictable: evictReason.get(entry.dir) ?? "no",
    }));
    return {
      cacheDir: cacheDir(),
      stateDir: stateDir(),
      repos,
      totalBytes: inventory.totalBytes,
      state: scanState(),
      policy,
      lastRun: loadLastRun(),
    };
  };

  const invalidate = (): void => {
    cached = null;
  };

  const payload = (): Promise<StoragePayload> => {
    if (cached && now() - cached.at < ttlMs) return cached.promise;
    const entry = { at: now(), promise: Promise.resolve().then(buildPayload) };
    cached = entry;
    entry.promise.catch(invalidate);
    return entry.promise;
  };

  const runPlan = (plan: Plan, dryRun: boolean): GcResult => {
    const protectedDirs = getProtectedDirs();
    const result = applyPlan(plan, protectedDirs, { dryRun });
    if (!dryRun) invalidate();
    return toGcResult(plan, result.freedBytes, dryRun);
  };

  const gc = async (gcOptions: GcOptions = {}): Promise<GcResult> => {
    const inventory = scanCache();
    const protectedDirs = getProtectedDirs();
    if (gcOptions.all) {
      return runPlan(planEvictionAll(inventory, protectedDirs), gcOptions.dryRun ?? false);
    }
    const base = loadPolicy();
    const policy: StoragePolicy = {
      idleDays: gcOptions.idleDays ?? base.idleDays,
      maxBytes: gcOptions.maxBytes ?? base.maxBytes,
    };
    return runPlan(
      planEviction(inventory, policy, protectedDirs, now()),
      gcOptions.dryRun ?? false,
    );
  };

  return {
    attachSessions: (manager) => {
      sessions = manager;
    },
    payload,
    setPolicy: (policy) => {
      savePolicy(policy);
      invalidate();
      return policy;
    },
    gc,
    onCloneComplete: async () => {
      // Cap-only (design §3): idleDays: 0 disables the idle-TTL rule
      // outright, so only `maxBytes` — the one thing a NEW clone landing
      // can have pushed over — can evict here.
      const policy = loadPolicy();
      const inventory = scanCache();
      const protectedDirs = getProtectedDirs();
      const plan = planEviction(
        inventory,
        { idleDays: 0, maxBytes: policy.maxBytes },
        protectedDirs,
        now(),
      );
      runPlan(plan, false);
    },
    sweep: () => gc(),
  };
};

/* ------------------------------------------------------------ CLI formatting
 *
 * Pure, deps-free, and tested directly — `bin/purr.ts#gc` is the only caller.
 */

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** Human-sized bytes, one decimal place past the first unit — `"2.7 MB"`, `"0 B"`. */
export const formatBytes = (bytes: number): string => {
  if (bytes <= 0) return "0 B";
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const unit = UNITS[unitIndex] ?? "TB";
  return `${unitIndex === 0 ? value : value.toFixed(1)} ${unit}`;
};

/**
 * Parses `--max-size`'s human size argument — `"5G"`, `"512M"`, `"2GB"`,
 * `"1024"` (bytes, no suffix) — into bytes. Returns `null` for anything
 * that doesn't parse, so the CLI can report ITS OWN "invalid --max-size"
 * error rather than a generic NaN falling all the way through to a
 * `storage.json` write.
 */
export const parseSize = (input: string): number | null => {
  const match = /^(\d+(?:\.\d+)?)\s*(b|k|kb|m|mb|g|gb|t|tb)?$/i.exec(input.trim());
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  const unit = (match[2] ?? "b").toLowerCase();
  const multiplier: Record<string, number> = {
    b: 1,
    k: 1024,
    kb: 1024,
    m: 1024 ** 2,
    mb: 1024 ** 2,
    g: 1024 ** 3,
    gb: 1024 ** 3,
    t: 1024 ** 4,
    tb: 1024 ** 4,
  };
  return Math.round(value * (multiplier[unit] ?? 1));
};

/**
 * `purr gc`'s console report — the same rows for a dry run and a real one,
 * differing only in tense ("would remove" vs "removed"), so running the
 * dry-run first and then the real thing reads as the same plan twice.
 */
export const formatGcReport = (result: GcResult): string => {
  const verb = result.dryRun ? "would remove" : "removed";
  if (result.evicted.length === 0) {
    return result.dryRun ? "Nothing would be removed." : "Nothing removed.";
  }
  const lines = result.evicted.map(
    (item) => `  ${verb} ${item.repo}  ${formatBytes(item.bytes)}  (${item.reason})`,
  );
  lines.push(`${result.dryRun ? "Would free" : "Freed"} ${formatBytes(result.freedBytes)}.`);
  return lines.join("\n");
};
