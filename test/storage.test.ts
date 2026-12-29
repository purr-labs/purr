// src/storage.ts: inventory of the bare auto-clone cache and the eviction
// plan applied against it. Everything here runs against a THROWAWAY
// PURR_CACHE_DIR/PURR_STATE_DIR — never the real cache — using the real
// filesystem so `utimesSync` can backdate a fake clone's `FETCH_HEAD`
// exactly like `test/core.test.ts` backdates a state file.

import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import type { ClonePayload } from "@purr/api-types";
import * as fs from "node:fs";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  utimesSync,
  symlinkSync,
  existsSync,
  statSync,
  chmodSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, join, relative } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { makeBareSlot } from "./helpers/bareSlot.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";

import {
  scanCache,
  sizeOfDir,
  planEviction,
  planEvictionAll,
  applyPlan,
  assertEvictable,
  reapEvicting,
  createStorageJanitor,
  formatBytes,
  formatGcReport,
  parseSize,
  NotEvictableError,
  loadPolicy,
  savePolicy,
  saveLastRun,
  loadLastRun,
  loadLastSweepAt,
  saveLastSweepAt,
  DEFAULT_POLICY,
  EVICTING_PREFIX,
  GRACE_FLOOR_MS,
  type StoragePolicy,
  type Plan,
  type StorageJanitorOptions,
  type StorageUser,
} from "../src/storage.ts";
import { clonePlaces, type CloneId } from "../src/cloneLayout.ts";
import { createDisposerScope } from "../src/cache.ts";
import { RepoMissingError } from "../src/git.ts";
import { builderGit } from "./helpers/fixtureGit.ts";

const createStorageJanitorScoped = (options: Partial<StorageJanitorOptions> = {}) =>
  createStorageJanitor({ scope: options.scope ?? createDisposerScope(), ...options });
import { save } from "../src/state.ts";
import type { ReviewState } from "../src/state.ts";
import { createSessionManager as createManager, protectedCacheDirs } from "../src/sessions.ts";
import type { GitHubSession } from "../src/review.ts";
import type { HostOwners } from "../src/prOwners.ts";
import { withLedger, testOwners } from "./helpers/ledger.ts";

/** A Bun spy: the only one that can stand in for a module namespace's function. */
interface Spy {
  mock: { calls: unknown[][] };
  mockClear: () => void;
  mockRestore: () => void;
}
// The repo carries no Bun type declarations, so its test module is imported by name.
const bunTest = "bun:test";
// oxlint-disable-next-line no-unsafe-type-assertion -- Bun's own test module, typed here
const { spyOn } = (await import(bunTest)) as { spyOn: (object: object, method: string) => Spy };

/** The manager under test, on its own owner registry (a temp state directory, no file locks). */
const createSessionManager = (
  openFn: Parameters<typeof createManager>[0],
  cache?: Parameters<typeof createManager>[1],
  owners: HostOwners = testOwners().forHost("github.com"),
): ReturnType<typeof createManager> =>
  createManager(
    async (ref, ledger, previous) => {
      // These doubles build their sessions up front: move each onto the
      // ledger the manager acquired, as a real build would have used it.
      const session = await openFn(ref, ledger, previous);
      if (session.ledger !== ledger) {
        Object.assign(ledger.state, session.state);
        session.state = ledger.state;
        session.ledger = ledger;
      }
      return session;
    },
    cache,
    owners,
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      scope: createDisposerScope(),
    },
  );

/** Not root: `chmod 555` actually restricts, so the permission-failure tests are meaningful. */
const isRoot = process.getuid?.() === 0;

const withEnv = (t: TestContext, values: Record<string, string | undefined>): void => {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
};

/** A throwaway PURR_CACHE_DIR + PURR_STATE_DIR, restored after the test. */
const useTempDirs = (t: TestContext): { cache: string; state: string } => {
  const cache = tmpDir(t, "purr-cache-");
  const state = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_CACHE_DIR: cache, PURR_STATE_DIR: state });
  return { cache, state };
};

/** A fake bare-clone slot: `repos/<owner>/<repo>/FETCH_HEAD`, backdated, with bare repo shape. */
const makeClone = (cache: string, owner: string, repo: string, fetchHeadAt: Date): string => {
  const dir = makeBareSlot(join(cache, "repos", owner, repo));
  const fetchHead = join(dir, "FETCH_HEAD");
  writeFileSync(fetchHead, "deadbeef\t\tbranch 'main' of https://github.com/x/y\n");
  utimesSync(fetchHead, fetchHeadAt, fetchHeadAt);
  return dir;
};

const daysAgo = (n: number): Date => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

/** The id the clone in `dir` has now. */
const idOf = (dir: string): string => {
  const found = scanCache().repos.find((each) => each.dir === dir);
  assert.ok(found, `no clone in ${dir}`);
  return found.id;
};

/** A fake leftover from a crash mid-eviction: `.evicting-<repo>-<uuid>` with purr bare clone shape. */
const makeEvictingLeftover = (cache: string, owner: string, repo: string): string => {
  const dir = makeBareSlot(
    join(cache, "repos", owner, `${EVICTING_PREFIX}${repo}-${randomUUID()}`),
  );
  writeFileSync(join(dir, "FETCH_HEAD"), "deadbeef\t\tbranch 'main' of https://github.com/x/y\n");
  return dir;
};

/* ------------------------------------------------------------- scanCache */

void test("scanCache finds every repo two levels under repos/, sized and dated", (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeClone(cache, "o", "r", daysAgo(5));

  const inventory = scanCache();
  assert.equal(inventory.repos.length, 1);
  const [entry] = inventory.repos;
  assert.equal(entry?.owner, "o");
  assert.equal(entry?.repo, "r");
  assert.equal(entry?.dir, dir);
  assert.ok(entry && entry.bytes > 0, "a real file on disk has nonzero allocated bytes");
  assert.equal(inventory.totalBytes, entry?.bytes);
});

void test("scanCache never treats an .evicting-* leftover as a candidate", (t) => {
  const { cache } = useTempDirs(t);
  makeClone(cache, "o", "r", daysAgo(1));
  makeEvictingLeftover(cache, "o", "stale");

  const inventory = scanCache();
  assert.deepEqual(
    inventory.repos.map((e) => e.repo),
    ["r"],
  );
});

void test("scanCache counts a leftover's bytes into totalBytes, even though it's never a repo candidate", (t) => {
  const { cache } = useTempDirs(t);
  makeClone(cache, "o", "r", daysAgo(1));
  const stray = makeEvictingLeftover(cache, "o", "stale");
  writeFileSync(join(stray, "junk"), "x".repeat(4096));

  const inventory = scanCache();
  assert.deepEqual(
    inventory.repos.map((e) => e.repo),
    ["r"],
  );
  const [entry] = inventory.repos;
  assert.ok(
    entry && inventory.totalBytes > entry.bytes,
    "the leftover's real disk usage must not be silently excluded from the total",
  );
});

void test("scanCache never follows a symlinked slot — the user owns that clone", (t) => {
  const { cache } = useTempDirs(t);
  const real = tmpDir(t, "purr-real-clone-");
  writeFileSync(join(real, "FETCH_HEAD"), "deadbeef\n");
  mkdirSync(join(cache, "repos", "o"), { recursive: true });
  symlinkSync(real, join(cache, "repos", "o", "linked"));
  makeClone(cache, "o", "r", daysAgo(1));

  const inventory = scanCache();
  assert.deepEqual(
    inventory.repos.map((e) => e.repo),
    ["r"],
  );
});

void test("scanCache's lastUsedAt is the LATER of FETCH_HEAD's mtime and a pointing state file's lastInteractionAt", (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeClone(cache, "o", "r", daysAgo(40)); // FETCH_HEAD says stale

  const state: ReviewState = {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
    repoPath: dir,
  };
  save("o/r", 1, state, "github.com"); // lastInteractionAt defaults to "now" for a brand-new file

  const [entry] = scanCache().repos;
  const ageMs = Date.now() - (entry?.lastUsedAt ?? 0);
  assert.ok(ageMs < 60_000, "a fresh state file's interaction wins over a 40-day-old FETCH_HEAD");
});

void test("scanCache falls back to the directory's own mtime when neither signal exists", (t) => {
  const { cache } = useTempDirs(t);
  const dir = join(cache, "repos", "o", "r");
  mkdirSync(dir, { recursive: true }); // no FETCH_HEAD, no state file pointing here

  const [entry] = scanCache().repos;
  assert.ok(entry && Date.now() - entry.lastUsedAt < 60_000);
});

/* ----------------------------------------------------------- planEviction */

const entry = (dir: string, owner: string, repo: string, bytes: number, lastUsedAt: number) => ({
  id: `id of ${dir}`,
  owner,
  repo,
  dir,
  bytes,
  lastUsedAt,
});

void test("planEviction: idle TTL evicts a clone past idleDays, keeps a fresher one", () => {
  const now = Date.now();
  const inventory = {
    repos: [
      entry("/cache/repos/o/idle", "o", "idle", 100, now - 40 * 24 * 60 * 60 * 1000),
      entry("/cache/repos/o/fresh", "o", "fresh", 100, now - 5 * 24 * 60 * 60 * 1000),
    ],
    totalBytes: 200,
  };
  const plan = planEviction(inventory, { idleDays: 30, maxBytes: 0 }, new Set(), now);
  assert.deepEqual(
    plan.evict.map((e) => e.repo),
    ["o/idle"],
  );
  assert.equal(plan.evict[0]?.reason, "idle");
  assert.deepEqual(
    plan.keep.map((e) => e.repo),
    ["o/fresh"],
  );
  assert.equal(plan.keep[0]?.reason, "under-cap");
});

void test("planEviction: size cap evicts least-recently-used first once over maxBytes", () => {
  const now = Date.now();
  const grace = now - 2 * GRACE_FLOOR_MS;
  const inventory = {
    repos: [
      entry("/cache/repos/o/oldest", "o", "oldest", 100, grace - 3000),
      entry("/cache/repos/o/older", "o", "older", 100, grace - 2000),
      entry("/cache/repos/o/newer", "o", "newer", 100, grace - 1000),
    ],
    totalBytes: 300,
  };
  // idleDays huge: idle TTL never fires; only the cap does. 300 bytes over a
  // 250-byte cap needs exactly one 100-byte eviction to clear it.
  const plan = planEviction(inventory, { idleDays: 3650, maxBytes: 250 }, new Set(), now);
  assert.deepEqual(
    plan.evict.map((e) => e.repo),
    ["o/oldest"],
    "evicts exactly enough LRU entries to get back under the cap",
  );
  assert.equal(plan.evict[0]?.reason, "over-cap");
  assert.deepEqual(plan.keep.map((e) => e.repo).toSorted(), ["o/newer", "o/older"]);
});

void test("planEviction's size cap counts an inventory's totalBytes as given — a fixture where it exceeds the sum of repos (as scanCache's does when a .evicting-* leftover is present) is honored, not re-derived", () => {
  const now = Date.now();
  const grace = now - 2 * GRACE_FLOOR_MS;
  // Only one real repo (100 bytes), but `totalBytes` also carries a
  // leftover's bytes (150) that scanCache would have folded in — 250
  // total. A cap of 200 must still fire even though the ONE repo entry's
  // own bytes alone (100) would look comfortably under it.
  const inventory = {
    repos: [entry("/cache/repos/o/only", "o", "only", 100, grace - 1000)],
    totalBytes: 250,
  };
  const plan = planEviction(inventory, { idleDays: 3650, maxBytes: 200 }, new Set(), now);
  assert.deepEqual(
    plan.evict.map((e) => e.repo),
    ["o/only"],
    "a leftover's bytes count toward the cap — a cap that ignored them would report 'under the cap' at only 100/200 and evict nothing",
  );
});

void test("scanCache + planEviction, end to end: an unreaped leftover's real disk usage pushes the cache over its cap", (t) => {
  const { cache } = useTempDirs(t);
  // A single repo, comfortably small and fresh enough that idle TTL alone
  // would never touch it.
  makeClone(cache, "o", "small", daysAgo(1));
  // A large leftover the cap must still see, even though it's never a
  // repo candidate itself.
  const leftover = makeEvictingLeftover(cache, "o", "huge");
  writeFileSync(join(leftover, "blob"), "x".repeat(1024 * 1024)); // 1 MB

  const inventory = scanCache();
  assert.deepEqual(
    inventory.repos.map((e) => `${e.owner}/${e.repo}`),
    ["o/small"],
  );
  const [repoEntry] = inventory.repos;
  assert.ok(
    repoEntry && inventory.totalBytes > repoEntry.bytes * 5,
    "the leftover dominates totalBytes",
  );

  // A cap comfortably above the repo alone, but well below repo+leftover.
  const maxBytes = (repoEntry?.bytes ?? 0) * 2;
  const plan = planEviction(inventory, { idleDays: 3650, maxBytes }, new Set(), Date.now());
  assert.deepEqual(
    plan.evict.map((e) => e.repo),
    ["o/small"],
    "the ONLY repo gets evicted to try to clear the cap, even though it looks fine on its own — the leftover is what's actually over budget",
  );
});

void test("planEviction: the grace floor beats both rules — nothing used in the last 24h is ever evicted", () => {
  const now = Date.now();
  const inventory = {
    repos: [entry("/cache/repos/o/hot", "o", "hot", 100, now - 60_000)],
    totalBytes: 100,
  };
  // maxBytes: 1 is as aggressive a size cap as exists; the grace floor still wins.
  const plan = planEviction(inventory, { idleDays: 30, maxBytes: 1 }, new Set(), now);
  assert.deepEqual(plan.evict, []);
  assert.equal(plan.keep[0]?.reason, "grace");
});

void test("planEviction: a protected clone (live/opening session) is never evicted by either rule", () => {
  const now = Date.now();
  const dir = "/cache/repos/o/open";
  const inventory = {
    repos: [entry(dir, "o", "open", 100, now - 400 * 24 * 60 * 60 * 1000)],
    totalBytes: 100,
  };
  const plan = planEviction(inventory, { idleDays: 1, maxBytes: 1 }, new Set([dir]), now);
  assert.deepEqual(plan.evict, []);
  assert.equal(plan.keep[0]?.reason, "protected");
});

void test("planEviction: idleDays: 0 means never — only the size cap can still evict", () => {
  const now = Date.now();
  const inventory = {
    repos: [entry("/cache/repos/o/ancient", "o", "ancient", 100, now - 3650 * 24 * 60 * 60 * 1000)],
    totalBytes: 100,
  };
  const plan = planEviction(inventory, { idleDays: 0, maxBytes: 0 }, new Set(), now);
  assert.deepEqual(plan.evict, [], "idleDays 0 disables the TTL rule; maxBytes 0 disables the cap");
});

void test("planEvictionAll evicts everything not protected, ignoring idle time and the grace floor", () => {
  const now = Date.now();
  const openDir = "/cache/repos/o/open";
  const inventory = {
    repos: [
      entry(openDir, "o", "open", 100, now - 60_000),
      entry("/cache/repos/o/hot", "o", "hot", 100, now - 60_000), // inside grace floor
    ],
    totalBytes: 200,
  };
  const plan = planEvictionAll(inventory, new Set([openDir]));
  assert.deepEqual(
    plan.evict.map((e) => e.repo),
    ["o/hot"],
  );
  assert.deepEqual(
    plan.keep.map((e) => e.repo),
    ["o/open"],
  );
  assert.equal(
    plan.evict[0]?.reason,
    "all",
    "an --all eviction is not a verdict about idleness — it must never claim to be",
  );
});

void test("planEviction/planEvictionAll treat a protected dir as protected regardless of case — a case-insensitive filesystem's own on-disk spelling can differ", () => {
  const now = Date.now();
  const dir = "/cache/repos/o/open";
  const inventory = {
    repos: [entry(dir, "o", "open", 100, now - 400 * 24 * 60 * 60 * 1000)],
    totalBytes: 100,
  };
  const differentlyCasedProtected = new Set(["/CACHE/REPOS/O/OPEN"]);

  const plan = planEviction(
    inventory,
    { idleDays: 1, maxBytes: 1 },
    differentlyCasedProtected,
    now,
  );
  assert.deepEqual(plan.evict, []);
  assert.equal(plan.keep[0]?.reason, "protected");

  const planAll = planEvictionAll(inventory, differentlyCasedProtected);
  assert.deepEqual(planAll.evict, []);
  assert.equal(planAll.keep[0]?.reason, "protected");
});

/* -------------------------------------------------------------- policy */

void test("loadPolicy defaults when storage.json doesn't exist yet", (t) => {
  useTempDirs(t);
  assert.deepEqual(loadPolicy(), DEFAULT_POLICY);
  assert.equal(loadLastRun(), null);
});

void test("savePolicy round-trips and preserves a previously written lastRun", (t) => {
  useTempDirs(t);
  const policy: StoragePolicy = { idleDays: 7, maxBytes: 1024, history: "on-demand" };
  savePolicy(policy);
  assert.deepEqual(loadPolicy(), policy);

  saveLastRun({ at: "2026-09-02T00:00:00.000Z", freedBytes: 42, evicted: ["o/r"] });
  assert.deepEqual(loadLastRun(), {
    at: "2026-09-02T00:00:00.000Z",
    freedBytes: 42,
    evicted: ["o/r"],
  });
  // Writing lastRun must not clobber the policy already on disk.
  assert.deepEqual(loadPolicy(), policy);

  // And writing a new policy afterwards must not clobber that lastRun.
  savePolicy({ idleDays: 90, maxBytes: 2048, history: "never" });
  assert.deepEqual(loadLastRun(), {
    at: "2026-09-02T00:00:00.000Z",
    freedBytes: 42,
    evicted: ["o/r"],
  });
});

void test("loadPolicy falls back to defaults on a corrupt storage.json", (t) => {
  const { state } = useTempDirs(t);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "storage.json"), "{ not json");
  assert.deepEqual(loadPolicy(), DEFAULT_POLICY);
});

/* --------------------------------------------------------- assertEvictable */

void test("assertEvictable allows a real, unprotected repos/<owner>/<repo> dir", (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeClone(cache, "o", "r", daysAgo(1));
  assert.doesNotThrow(() => assertEvictable(dir, new Set()));
});

void test("assertEvictable throws for a path under the state dir", (t) => {
  const { state } = useTempDirs(t);
  mkdirSync(state, { recursive: true });
  const path = join(state, "owner__repo__1.json");
  writeFileSync(path, "{}");
  assert.throws(() => assertEvictable(path, new Set()), NotEvictableError);
});

void test("assertEvictable refuses lock files and owner files under the state dir", (t) => {
  const { state } = useTempDirs(t);
  mkdirSync(state, { recursive: true });
  const lock = join(state, "owner__repo__1.lock");
  const owner = join(state, "owner__repo__1.owner.json");
  writeFileSync(lock, "");
  writeFileSync(owner, "{}");
  assert.throws(() => assertEvictable(lock, new Set()), NotEvictableError);
  assert.throws(() => assertEvictable(owner, new Set()), NotEvictableError);
});

void test("assertEvictable throws for cacheDir() itself", (t) => {
  const { cache } = useTempDirs(t);
  mkdirSync(join(cache, "repos"), { recursive: true });
  assert.throws(() => assertEvictable(cache, new Set()), NotEvictableError);
});

void test("assertEvictable throws for repos/<owner> — a parent, not a direct grandchild", (t) => {
  const { cache } = useTempDirs(t);
  makeClone(cache, "o", "r", daysAgo(1));
  assert.throws(() => assertEvictable(join(cache, "repos", "o"), new Set()), NotEvictableError);
});

void test("assertEvictable refuses a non-bare clone (with .git dir)", (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeBareSlot(join(cache, "repos", "o", "nonbare"));
  mkdirSync(join(dir, ".git"), { recursive: true });
  assert.throws(() => assertEvictable(dir, new Set()), NotEvictableError);
});

void test("assertEvictable refuses a dir containing a .git file (worktree/submodule)", (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeBareSlot(join(cache, "repos", "o", "worktree"));
  writeFileSync(join(dir, ".git"), "gitdir: /path/to/main/.git/worktrees/x\n");
  assert.throws(() => assertEvictable(dir, new Set()), NotEvictableError);
});

void test("assertEvictable allows an empty directory slot", (t) => {
  const { cache } = useTempDirs(t);
  const dir = join(cache, "repos", "o", "empty");
  mkdirSync(dir, { recursive: true });
  assert.doesNotThrow(() => assertEvictable(dir, new Set()));
});

void test("assertEvictable throws for a symlink", (t) => {
  const { cache } = useTempDirs(t);
  const real = tmpDir(t, "purr-real-clone-");
  mkdirSync(join(cache, "repos", "o"), { recursive: true });
  const link = join(cache, "repos", "o", "linked");
  symlinkSync(real, link);
  assert.throws(() => assertEvictable(link, new Set()), NotEvictableError);
});

void test("assertEvictable throws for a protected dir", (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeClone(cache, "o", "r", daysAgo(1));
  assert.throws(() => assertEvictable(dir, new Set([dir])), NotEvictableError);
});

void test("assertEvictable throws for a protected dir even when the sets disagree on case", (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeClone(cache, "o", "r", daysAgo(1));
  assert.throws(() => assertEvictable(dir, new Set([dir.toUpperCase()])), NotEvictableError);
});

void test("assertEvictable throws for a path three levels deep — repos/<owner>/<repo>/<subdir> is not a direct grandchild", (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeClone(cache, "o", "r", daysAgo(1));
  const nested = join(dir, "objects");
  mkdirSync(nested, { recursive: true });
  assert.throws(() => assertEvictable(nested, new Set()), NotEvictableError);
});

void test("assertEvictable throws when the target IS the state dir, even though it also has the repos/<owner>/<repo> shape", (t) => {
  const { cache } = useTempDirs(t);
  // A pathological config: PURR_STATE_DIR pointed AT a cache-shaped path.
  const overlap = join(cache, "repos", "a", "b");
  mkdirSync(overlap, { recursive: true });
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = overlap;
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
  });
  assert.throws(() => assertEvictable(overlap, new Set()), NotEvictableError);
});

void test("assertEvictable throws when the target CONTAINS the state dir", (t) => {
  const { cache } = useTempDirs(t);
  const dir = join(cache, "repos", "a", "b");
  const nestedState = join(dir, "nested", "state");
  mkdirSync(nestedState, { recursive: true });
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = nestedState;
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
  });
  assert.throws(() => assertEvictable(dir, new Set()), NotEvictableError);
});

void test("N2: PURR_CACHE_DIR nested INSIDE PURR_STATE_DIR — a real clone under cacheDir()/repos is still evictable", (t) => {
  const stateRoot = tmpDir(t, "purr-state-");
  const cacheRoot = join(stateRoot, "cache"); // the cache lives INSIDE the state dir
  withEnv(t, { PURR_STATE_DIR: stateRoot, PURR_CACHE_DIR: cacheRoot });
  const dir = makeClone(cacheRoot, "o", "r", daysAgo(1));

  // The naive "anything inside stateDir is refused" rule (pre-N2) would
  // throw here even though `dir` is exactly `cacheDir()/repos/o/r` — a
  // perfectly normal eviction target under this (unusual but supported)
  // layout.
  assert.doesNotThrow(() => assertEvictable(dir, new Set()));
});

void test("N2: with the cache nested inside the state dir, a precious file OUTSIDE cacheDir()/repos is still refused", (t) => {
  const stateRoot = tmpDir(t, "purr-state-");
  const cacheRoot = join(stateRoot, "cache");
  withEnv(t, { PURR_STATE_DIR: stateRoot, PURR_CACHE_DIR: cacheRoot });
  // `repos/` must exist so assertEvictable's shape check reaches the
  // state-dir overlap logic at all, rather than failing earlier on a
  // missing cache root (a different, uninteresting reason to throw).
  mkdirSync(join(cacheRoot, "repos"), { recursive: true });
  const preciousFile = join(stateRoot, "owner__repo__1.json");
  writeFileSync(preciousFile, "{}");

  assert.throws(() => assertEvictable(preciousFile, new Set()), NotEvictableError);
});

void test("N2: the DEFAULT (non-nested) config is unaffected — a precious file in its own separate state dir is still refused", (t) => {
  const { cache, state } = useTempDirs(t);
  mkdirSync(state, { recursive: true });
  const preciousFile = join(state, "owner__repo__1.json");
  writeFileSync(preciousFile, "{}");
  const dir = makeClone(cache, "o", "r", daysAgo(1));

  assert.throws(() => assertEvictable(preciousFile, new Set()), NotEvictableError);
  assert.doesNotThrow(() => assertEvictable(dir, new Set()));
});

/* -------------------------------------------------------------- applyPlan */

void test("applyPlan with a hand-built plan containing a state-dir path deletes nothing — the item fails, it doesn't abort the call", (t) => {
  const { state } = useTempDirs(t);
  mkdirSync(state, { recursive: true });
  const path = join(state, "owner__repo__1.json");
  writeFileSync(path, '{"collapsed":[]}');

  const plan: Plan = {
    evict: [{ id: "state", dir: path, repo: "owner/repo", bytes: 10, reason: "idle" }],
    keep: [],
  };
  const result = applyPlan(plan, new Set());
  assert.deepEqual(result.evicted, []);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0]?.repo, "owner/repo");
  assert.match(result.failed[0]?.error ?? "", /not evictable/);
  assert.ok(
    existsSync(path),
    "the guard's own throw happens before any rename — nothing was touched",
  );
  assert.equal(readFileSync(path, "utf8"), '{"collapsed":[]}');
});

void test("applyPlan dry-run reports the plan and touches nothing on disk", (t) => {
  const { cache, state } = useTempDirs(t);
  const dir = makeClone(cache, "o", "idle", daysAgo(40));
  mkdirSync(state, { recursive: true });
  writeFileSync(
    join(state, "storage.json"),
    JSON.stringify({ version: 1, policy: DEFAULT_POLICY, lastRun: null }),
  );
  const before = readFileSync(join(state, "storage.json"), "utf8");
  const beforeMtime = statSync(dir).mtimeMs;

  const plan: Plan = {
    evict: [{ id: idOf(dir), dir, repo: "o/idle", bytes: 123, reason: "idle" }],
    keep: [],
  };
  const result = applyPlan(plan, new Set(), { dryRun: true });

  assert.deepEqual(result, { evicted: plan.evict, failed: [], freedBytes: 123, dryRun: true });
  assert.ok(existsSync(dir), "dry-run must not delete anything");
  assert.equal(statSync(dir).mtimeMs, beforeMtime, "dry-run must not even rename anything");
  assert.equal(
    readFileSync(join(state, "storage.json"), "utf8"),
    before,
    "dry-run never writes lastRun",
  );
});

void test("applyPlan leaves another clone that took the planned one's place since", (t) => {
  const { cache } = useTempDirs(t);
  const [replaced, same] = ["replaced", "same"].map((repo) =>
    makeClone(cache, "o", repo, daysAgo(40)),
  );
  assert.ok(replaced && same);
  const plan = planEvictionAll(scanCache(), new Set());
  rmSync(replaced, { recursive: true });
  makeClone(cache, "o", "replaced", daysAgo(40));

  const result = applyPlan(plan, new Set());
  assert.deepEqual(
    [result.evicted, result.failed].map((items) => items.map(({ repo }) => repo)),
    [["o/same"], ["o/replaced"]],
  );
  assert.match(result.failed[0]?.error ?? "", /another clone is there now/);
  assert.deepEqual([existsSync(replaced), existsSync(same)], [true, false]);
});

/* -------------------------------------------------------------- clone ids */

void test("a clone keeps its id while it is there, and no two have one", (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeClone(cache, "o", "r", daysAgo(5));
  const { usual, separate } = clonePlaces({ host: "ghe.example", owner: "o", repo: "r" });
  for (const each of [usual, separate]) makeBareSlot(each);
  const id = idOf(dir);
  assert.equal(new Set([id, idOf(usual), idOf(separate)]).size, 3);

  // What git and purr do to a clone in use.
  mkdirSync(join(dir, "objects", "pack"), { recursive: true });
  writeFileSync(join(dir, "objects", "pack", "pack-1.pack"), "x");
  writeFileSync(join(dir, "FETCH_HEAD"), "cafe\n");
  writeFileSync(join(dir, "config.new"), "[core]\n\tbare = true\n");
  renameSync(join(dir, "config.new"), join(dir, "config"));
  utimesSync(dir, daysAgo(1), daysAgo(1));
  assert.equal(idOf(dir), id);
  // In another repository's place it is that one's.
  const moved = join(cache, "repos", "o", "moved");
  renameSync(dir, moved);
  assert.notEqual(idOf(moved), id);
});

void test("a clone's id says nothing of where it is, and fits in a path as it is", (t) => {
  const { cache } = useTempDirs(t);
  const id = idOf(makeClone(cache, "some-owner", "some-repo", daysAgo(5)));
  assert.match(id, /^[\w-]{43}$/);
  assert.equal(encodeURIComponent(id), id);
  const read = Buffer.from(id, "base64url").toString("latin1");
  for (const part of ["some-owner", "some-repo", cache]) {
    assert.ok(!id.includes(part) && !read.includes(part), part);
  }
});

void test("cloneById finds a clone as it is on disk now, and drops the listing it isn't in", async (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeClone(cache, "o", "r", daysAgo(5));
  const janitor = createStorageJanitorScoped();
  assert.equal((await janitor.payload()).repos.length, 1);
  const later = makeClone(cache, "o", "later", daysAgo(5));
  assert.deepEqual(janitor.cloneById(idOf(later)), {
    dir: later,
    clone: { host: "github.com", owner: "o", repo: "later" },
  });
  assert.equal((await janitor.payload()).repos.length, 1, "still the listing of a moment ago");

  const id = idOf(dir);
  rmSync(dir, { recursive: true });
  assert.equal(janitor.cloneById(id), null);
  assert.deepEqual(reposOf((await janitor.payload()).repos), ["o/later"]);
  for (const other of ["", ".", "o/r", dir, later]) assert.equal(janitor.cloneById(other), null);
  // Neither the reader's own clone nor what is left of a removal is one.
  const own = tmpDir(t, "purr-own-");
  symlinkSync(own, dir);
  const leftover = makeEvictingLeftover(cache, "o", "gone");
  assert.deepEqual(
    scanCache().repos.map((each) => each.dir),
    [later],
  );
  assert.ok(existsSync(leftover));
});

void test("a cleanup asks what is in use before it removes anything, and again for each clone", async (t) => {
  const { cache } = useTempDirs(t);
  const dirs = ["a", "b"].map((repo) => makeClone(cache, "o", repo, daysAgo(90)));
  const leftover = makeEvictingLeftover(cache, "o", "gone");
  const ids = dirs.map(idOf);
  const janitor = createStorageJanitorScoped();
  let fails = true;
  janitor.addUser({
    host: "github.com",
    protectedDirs: () => {
      if (fails) throw new Error("not known");
      return new Set([dirs[0]!]);
    },
  });
  await assert.rejects(janitor.cleanUp({ dryRun: false, ids }), /not known/);
  assert.ok([...dirs, leftover].every((dir) => existsSync(dir)));
  fails = false;
  const result = await janitor.cleanUp({ dryRun: false, ids });
  assert.deepEqual([reposOf(result.evicted), reposOf(result.kept)], [["o/b"], ["o/a"]]);
  assert.deepEqual(
    [...dirs, leftover].map((dir) => existsSync(dir)),
    [true, false, false],
  );
});

void test("a cleanup looks through the cache no more often for many ids than for one", async (t) => {
  const { cache } = useTempDirs(t);
  const dirs = ["a", "b", "c"].map((repo) => makeClone(cache, "o", repo, daysAgo(90)));
  const janitor = createStorageJanitorScoped();
  const stale = Array.from({ length: 50 }, (_, n) => `stale-${n}`);

  // node:test can't replace a module namespace's binding; Bun's spy can, and the named imports
  // of the modules under test see it.
  const spies = [spyOn(fs, "readdirSync"), spyOn(fs, "lstatSync")];
  t.after(() => {
    for (const spy of spies) spy.mockRestore();
  });
  const costOf = async (ids: string[]): Promise<number[]> => {
    for (const spy of spies) spy.mockClear();
    const result = await janitor.cleanUp({ dryRun: false, ids });
    assert.deepEqual(result.evicted, []);
    return spies.map((spy) => spy.mock.calls.length);
  };
  const forOne = await costOf(stale.slice(0, 1));
  assert.ok(
    forOne.every((count) => count > 0),
    "the calls are counted",
  );
  assert.deepEqual(await costOf(stale), forOne);
  assert.ok(dirs.every((dir) => existsSync(dir)));
});

/* ------------------------------------------------- the precious-file test */

/** Every regular file under `dir`, as `relativePath -> sha256`. */
const hashTree = (dir: string): Map<string, string> => {
  const hashes = new Map<string, string>();
  const walk = (current: string): void => {
    for (const dirent of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, dirent.name);
      if (dirent.isDirectory()) walk(path);
      else
        hashes.set(
          relative(dir, path),
          createHash("sha256").update(readFileSync(path)).digest("hex"),
        );
    }
  };
  walk(dir);
  return hashes;
};

void test("applyPlan never touches a precious file — only the idle clone under repos/ is ever gone", (t) => {
  const { cache, state } = useTempDirs(t);

  // Precious: everything under the state dir.
  const reviewStatePath = join(state, "owner__repo__1.json");
  writeFileSync(reviewStatePath, JSON.stringify({ collapsed: ["a.ts"], notes: [] }));
  const outboxPath = join(state, "owner__repo__1.outbox.json");
  writeFileSync(outboxPath, JSON.stringify([{ id: "x" }]));
  mkdirSync(join(state, "ui"), { recursive: true });
  const uiStatePath = join(state, "ui", "ui-state.json");
  writeFileSync(uiStatePath, JSON.stringify({ version: 1, global: {}, prs: {} }));

  // Reclaimable: an idle clone, a fresh clone, and one held by an open session.
  const idleDir = makeClone(cache, "o", "idle", daysAgo(40));
  const freshDir = makeClone(cache, "o", "fresh", daysAgo(1));
  const protectedDir = makeClone(cache, "o", "openpr", daysAgo(400));

  const before = hashTree(state);

  const inventory = scanCache();
  const policy: StoragePolicy = { idleDays: 30, maxBytes: 0, history: "after-open" };
  const protectedDirs = new Set([protectedDir]);
  const plan = planEviction(inventory, policy, protectedDirs);
  assert.deepEqual(
    plan.evict.map((e) => e.repo),
    ["o/idle"],
  );

  const result = applyPlan(plan, protectedDirs);
  assert.deepEqual(
    result.evicted.map((e) => e.repo),
    ["o/idle"],
  );

  assert.ok(!existsSync(idleDir), "the idle clone is gone");
  assert.ok(existsSync(freshDir), "the fresh clone remains");
  assert.ok(existsSync(protectedDir), "the protected (open-session) clone remains");

  // The precious files themselves — review state, outbox, ui-state — are
  // byte-identical: same content, and none was added or removed.
  const after = hashTree(state);
  const preciousKeys = [...before.keys()].filter((key) => key !== "storage.json");
  assert.deepEqual(
    [...after.keys()].filter((key) => key !== "storage.json").toSorted(),
    preciousKeys.toSorted(),
    "no file was added or removed under the state dir (storage.json's own bookkeeping write aside)",
  );
  for (const key of preciousKeys) {
    assert.equal(after.get(key), before.get(key), `${key} must be byte-identical`);
  }

  // storage.json itself is the janitor's OWN bookkeeping file (§2.3) — it
  // legitimately gains a lastRun record. That is the one deliberate
  // exception to "nothing under the state dir changes".
  assert.deepEqual(loadLastRun()?.evicted, ["o/idle"]);
});

void test("applyPlan continues past one failing item, evicting the rest and recording lastRun for what succeeded", (t) => {
  const { cache } = useTempDirs(t);
  const good = makeClone(cache, "o", "good", daysAgo(40));
  // A plan item whose dir doesn't exist on disk at all — assertEvictable's
  // own "does not exist" branch, standing in for "a concurrent process
  // removed it between scan and apply" (C1's repro).
  const vanished = join(cache, "repos", "o", "vanished");

  const plan: Plan = {
    evict: [
      { id: "vanished", dir: vanished, repo: "o/vanished", bytes: 50, reason: "idle" },
      { id: idOf(good), dir: good, repo: "o/good", bytes: 100, reason: "idle" },
    ],
    keep: [],
  };
  const result = applyPlan(plan, new Set());

  assert.deepEqual(
    result.evicted.map((e) => e.repo),
    ["o/good"],
  );
  assert.deepEqual(
    result.failed.map((f) => f.repo),
    ["o/vanished"],
  );
  assert.equal(result.freedBytes, 100, "only the successful item's bytes are credited");
  assert.ok(!existsSync(good), "the item AFTER the failing one still got evicted");
  assert.deepEqual(
    loadLastRun()?.evicted,
    ["o/good"],
    "lastRun records only what actually freed something",
  );
});

void test("applyPlan's rename-then-rm is two phase: a failing rm still leaves the item evicted, staged under .evicting-*", (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeClone(cache, "o", "r", daysAgo(40));
  const inventory = scanCache();
  const plan = planEviction(inventory, { idleDays: 30, maxBytes: 0 }, new Set());
  assert.deepEqual(
    plan.evict.map((e) => e.repo),
    ["o/r"],
  );

  let renamedTo: string | undefined;
  const deps = {
    rename: (from: string, to: string) => {
      renamedTo = to;
      renameSync(from, to); // the real rename, so the on-disk assertions below are real
    },
    rm: (): void => {
      throw new Error("EBUSY: simulated");
    },
    now: Date.now,
    assertEvictable,
    isSameClone: () => true,
    saveLastRun,
    saveLastSweepAt,
  };
  const result = applyPlan(plan, new Set(), {}, deps);

  assert.deepEqual(
    result.evicted.map((e) => e.repo),
    ["o/r"],
    "a failing rm does not fail the item",
  );
  assert.deepEqual(result.failed, []);
  assert.ok(renamedTo?.includes(".evicting-"), "the rename to the staging name happened");
  assert.ok(
    !existsSync(dir),
    "the ORIGINAL name is gone — a racing resolveRepoDir sees it as missing",
  );
  assert.ok(renamedTo && existsSync(renamedTo), "the staged copy is left behind for reapEvicting");
});

void test("applyPlan writes lastSweepAt on every real run, but lastRun only when something was actually freed", (t) => {
  useTempDirs(t);
  const plan: Plan = { evict: [], keep: [] };
  assert.equal(loadLastRun(), null);
  assert.equal(loadLastSweepAt(), null);

  const result = applyPlan(plan, new Set());
  assert.deepEqual(result.evicted, []);
  assert.equal(loadLastRun(), null, "an empty plan must never fabricate a lastRun");
  assert.ok(loadLastSweepAt(), "but the sweep DID complete, and that must be recorded");
});

void test("applyPlan resolves the protected dirs once for the whole run, and still refuses each", (t) => {
  const { cache } = useTempDirs(t);
  const dirs = ["a", "b", "c", "d"].map((repo) => makeClone(cache, "o", repo, daysAgo(40)));
  const alias = join(cache, "alias");
  symlinkSync(dirs[2]!, alias);
  let resolved = 0;
  // Resolving the set is what goes through it.
  class CountedSet extends Set<string> {
    override [Symbol.iterator]() {
      resolved += 1;
      return super[Symbol.iterator]();
    }
  }
  const plan = planEvictionAll(scanCache(), new Set());
  const result = applyPlan(plan, new CountedSet([alias]));
  assert.deepEqual(result.evicted.map((item) => item.repo).toSorted(), ["o/a", "o/b", "o/d"]);
  assert.deepEqual(
    result.failed.map((item) => item.repo),
    ["o/c"],
  );
  assert.equal(resolved, 1);
});

/* ------------------------------------------------------------- reapEvicting */

void test("reapEvicting removes a stray .evicting-* leftover from a crash", (t) => {
  const { cache } = useTempDirs(t);
  const stray = makeEvictingLeftover(cache, "o", "stale");
  makeClone(cache, "o", "keep", daysAgo(1));

  const failed = reapEvicting(new Set());

  assert.deepEqual(failed, []);
  assert.ok(!existsSync(stray));
  assert.ok(existsSync(join(cache, "repos", "o", "keep")));
});

void test("reapEvicting isolates an unreapable leftover — reports it failed, never throws, still reaps the rest", (t) => {
  if (isRoot) return; // chmod 555 doesn't restrict root
  const { cache } = useTempDirs(t);
  const brokenOwnerDir = join(cache, "repos", "broken");
  const stray = makeEvictingLeftover(cache, "broken", "stale");
  chmodSync(brokenOwnerDir, 0o555); // rm inside it fails (EACCES)
  t.after(() => {
    // `useTempDirs`'s own tmpDir cleanup may already have removed this tree
    // by the time this hook runs — `t.after` hooks run in REGISTRATION
    // order, and `useTempDirs` registers its cleanup first — so restoring
    // permissions on an already-gone path would otherwise throw ENOENT here.
    if (existsSync(brokenOwnerDir)) chmodSync(brokenOwnerDir, 0o755);
  });

  const okStray = makeEvictingLeftover(cache, "ok", "fine");

  const failed = reapEvicting(new Set());

  assert.equal(failed.length, 1);
  assert.match(failed[0]?.repo ?? "", /broken\/\.evicting-stale-/);
  assert.equal(failed[0]?.reason, "reap");
  assert.ok(existsSync(stray), "the unreapable leftover is still there");
  assert.ok(!existsSync(okStray), "a leftover in a DIFFERENT, healthy owner dir is still reaped");
});

void test("createStorageJanitor.gc reports an unreapable leftover as failed (reason: reap) but still evicts an idle clone elsewhere", async (t) => {
  if (isRoot) return;
  const { cache } = useTempDirs(t);
  const brokenOwnerDir = join(cache, "repos", "broken");
  makeEvictingLeftover(cache, "broken", "stale");
  chmodSync(brokenOwnerDir, 0o555);
  t.after(() => {
    // `useTempDirs`'s own tmpDir cleanup may already have removed this tree
    // by the time this hook runs — `t.after` hooks run in REGISTRATION
    // order, and `useTempDirs` registers its cleanup first — so restoring
    // permissions on an already-gone path would otherwise throw ENOENT here.
    if (existsSync(brokenOwnerDir)) chmodSync(brokenOwnerDir, 0o755);
  });

  const idleDir = makeClone(cache, "ok", "idle", daysAgo(40));

  const storage = createStorageJanitorScoped();
  const result = await storage.gc({ dryRun: false });

  assert.deepEqual(
    result.evicted.map((e) => e.repo),
    ["ok/idle"],
  );
  assert.ok(
    !existsSync(idleDir),
    "the healthy repo's cleanup is NOT blocked by the broken leftover",
  );
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0]?.reason, "reap");
  assert.match(result.failed[0]?.repo ?? "", /broken\/\.evicting-stale-/);
});

void test("a repo dir literally named .evicting-x is not reaped; a real eviction leftover is", (t) => {
  const { cache } = useTempDirs(t);
  // A repo literally named .evicting-x with bare clone shape
  const repoDir = makeBareSlot(join(cache, "repos", "o", ".evicting-x"));
  writeFileSync(join(repoDir, "FETCH_HEAD"), "deadbeef\n");

  // A real eviction leftover: .evicting-<repo>-<uuid>
  const leftoverDir = makeEvictingLeftover(cache, "o", "target");

  const failed = reapEvicting(new Set());
  assert.deepEqual(failed, []);
  assert.ok(existsSync(repoDir), "repo dir literally named .evicting-x must NOT be reaped");
  assert.ok(!existsSync(leftoverDir), "real eviction leftover MUST be reaped");
});

void test("reapEvicting reaps an eviction leftover that lost HEAD mid-eviction", (t) => {
  const { cache } = useTempDirs(t);
  const leftoverDir = join(cache, "repos", "o", `${EVICTING_PREFIX}target-${randomUUID()}`);
  mkdirSync(join(leftoverDir, "objects"), { recursive: true });

  const failed = reapEvicting(new Set());
  assert.deepEqual(failed, []);
  assert.ok(!existsSync(leftoverDir), "leftover that lost HEAD must be reaped");
});

/* -------------------------------------------------------- createStorageJanitor */

void test("createStorageJanitor: payload/setPolicy/gc all work with no SessionManager attached", async (t) => {
  const { cache } = useTempDirs(t);
  const idleDir = makeClone(cache, "o", "idle", daysAgo(40));

  const storage = createStorageJanitorScoped();
  const before = await storage.payload();
  assert.deepEqual(before.policy, DEFAULT_POLICY);
  assert.equal(before.repos.find((r) => r.repo === "o/idle")?.evictable, "idle");

  const updated = storage.setPolicy({ idleDays: 7, maxBytes: 999, history: "after-open" });
  assert.deepEqual(updated, { idleDays: 7, maxBytes: 999, history: "after-open" });
  assert.deepEqual(loadPolicy(), { idleDays: 7, maxBytes: 999, history: "after-open" });

  const dry = await storage.gc({ dryRun: true });
  assert.deepEqual(
    dry.evicted.map((e) => e.repo),
    ["o/idle"],
  );
  assert.ok(existsSync(idleDir));

  const real = await storage.gc({});
  assert.deepEqual(
    real.evicted.map((e) => e.repo),
    ["o/idle"],
  );
  assert.ok(!existsSync(idleDir));
});

void test("createStorageJanitor.onCloneComplete is cap-only — idle time alone never evicts through it", async (t) => {
  const { cache } = useTempDirs(t);
  // Idle by TIME, but under any reasonable size cap — onCloneComplete must
  // leave it alone; only planEviction's cap rule may fire through this hook.
  const idleButSmallDir = makeClone(cache, "o", "idle", daysAgo(400));
  savePolicy({ idleDays: 30, maxBytes: 1_000_000_000, history: "after-open" });

  const storage = createStorageJanitorScoped();
  await storage.onCloneComplete(idleButSmallDir);
  assert.ok(
    existsSync(idleButSmallDir),
    "well under the size cap — the idle rule must not apply here",
  );
});

void test("N3: onCloneComplete logs one stderr line per failed eviction — its runPlan result's failed[] used to be silently dropped", async (t) => {
  if (isRoot) return;
  const { cache } = useTempDirs(t);
  const brokenOwnerDir = join(cache, "repos", "broken");
  const stuckDir = makeClone(cache, "broken", "stuck", daysAgo(40));
  chmodSync(brokenOwnerDir, 0o555); // rename inside it fails (EACCES)
  t.after(() => {
    // `useTempDirs`'s own tmpDir cleanup may already have removed this tree
    // by the time this hook runs — `t.after` hooks run in REGISTRATION
    // order, and `useTempDirs` registers its cleanup first — so restoring
    // permissions on an already-gone path would otherwise throw ENOENT here.
    if (existsSync(brokenOwnerDir)) chmodSync(brokenOwnerDir, 0o755);
  });
  // tiny cap: the cap rule must try to evict it
  savePolicy({ idleDays: 30, maxBytes: 1, history: "after-open" });

  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalError;
  });

  const storage = createStorageJanitorScoped();
  await storage.onCloneComplete(stuckDir);

  assert.ok(existsSync(stuckDir), "the cap eviction failed — the dir is still there");
  assert.ok(
    errors.some((line) => line.includes("broken/stuck")),
    "the failure is at least visible in the server's own log, not silently dropped",
  );
});

const fakeSession = (dir: string, gh?: FakeGitHub): GitHubSession => {
  const scope = createDisposerScope();
  const account = gh?.account ?? fakeAccount();
  return {
    repo: "o/r",
    // Only identity matters to the manager here; the PR body is never read.
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ number: 1 } as unknown as Parameters<typeof sessionChangeOf>[0]),
    head: "head",
    base: "base",
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }, { repo: "o/r", number: 1 }),
    dir,
    owner: { scope, account },
    account,
    ...(gh
      ? {
          deps: {
            github: gh.github,
            connectivity: gh.connectivity,
            youLogins: () => undefined,
            capabilities: PROVIDER_COLUMNS.github,
          },
        }
      : {}),
  };
};

void test("createStorageJanitor.cleanUp re-checks protection FRESH at apply time — never trusts an earlier plan's snapshot", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondAlways("viewerViewedState", "!error");
  const { cache } = useTempDirs(t);
  const dir = makeClone(cache, "o", "r", daysAgo(40));
  const sessions = createSessionManager(() => fakeSession(dir, gh));

  const storage = createStorageJanitorScoped();
  storage.addUser({
    host: "github.com",
    protectedDirs: () => protectedCacheDirs(sessions, "github.com"),
  });

  // Nobody has this open yet: the dry-run plan legitimately includes it.
  const dry = await storage.gc({ dryRun: true });
  assert.deepEqual(
    dry.evicted.map((e) => e.repo),
    ["o/r"],
  );

  // A session opens in the gap between the dry-run and the confirmed apply
  // — exactly the window C7/this test exist to cover.
  await sessions.open({ owner: "o", repo: "r", number: 1 });

  const applied = await storage.cleanUp({ dryRun: false, ids: dry.evicted.map(({ id }) => id) });
  assert.deepEqual(
    applied.evicted,
    [],
    "protected NOW — the confirmed list from before must not force it",
  );
  assert.ok(existsSync(dir), "never actually touched");
});

void test("createStorageJanitor protects GHES mid-clone sessions via account host", async (t) => {
  const ghesHost = "ghe.corp.internal";
  const { cache } = useTempDirs(t);
  const dir = makeBareSlot(join(cache, "repos", ghesHost, "o", "ghes-repo"));
  const fetchHead = join(dir, "FETCH_HEAD");
  writeFileSync(fetchHead, "deadbeef\t\tbranch 'main' of https://ghe.corp.internal/o/ghes-repo\n");
  const stale = daysAgo(40);
  utimesSync(fetchHead, stale, stale);

  const ref = { owner: "o", repo: "ghes-repo", number: 1 };

  let resolveOpen!: (s: GitHubSession) => void;
  const openPromise = new Promise<GitHubSession>((resolve) => {
    resolveOpen = resolve;
  });

  const gh = fakeGitHub(t);
  const sessions = createSessionManager(() => openPromise);

  const storage = createStorageJanitorScoped();
  storage.addUser({ host: ghesHost, protectedDirs: () => protectedCacheDirs(sessions, ghesHost) });

  const inFlightOpen = sessions.open(ref);

  const plan = await storage.gc({ dryRun: true });
  assert.equal(
    plan.evicted.some((e) => e.repo === "o/ghes-repo"),
    false,
    "GHES clone is protected while open is in flight",
  );

  resolveOpen(fakeSession(dir, gh));
  await inFlightOpen;
});

void test("createStorageJanitor.cleanUp restricts eviction to the confirmed ids — a fresh-plan repo outside it is kept, not evicted", async (t) => {
  const { cache } = useTempDirs(t);
  const idleA = makeClone(cache, "o", "a", daysAgo(40));
  const idleB = makeClone(cache, "o", "b", daysAgo(40));

  const storage = createStorageJanitorScoped();
  const dry = await storage.gc({ dryRun: true });
  assert.deepEqual(dry.evicted.map((e) => e.repo).toSorted(), ["o/a", "o/b"]);

  // Only "o/a" was confirmed — "o/b" must survive even though the fresh
  // plan computed just now would otherwise evict it too.
  const confirmed = dry.evicted.filter(({ repo }) => repo === "o/a").map(({ id }) => id);
  const applied = await storage.cleanUp({ dryRun: false, ids: confirmed });
  assert.deepEqual(
    applied.evicted.map((e) => e.repo),
    ["o/a"],
  );
  assert.ok(!existsSync(idleA));
  assert.ok(existsSync(idleB), "not in the confirmed list — never evicted");
  assert.ok(
    applied.kept.some((k) => k.repo === "o/b"),
    "accounted for in kept, not silently dropped",
  );
});

void test("createStorageJanitor.gc reaps .evicting-* leftovers, a dry run nothing", async (t) => {
  const { cache } = useTempDirs(t);
  const stray = makeEvictingLeftover(cache, "o", "stale");

  const storage = createStorageJanitorScoped();
  await storage.gc({ dryRun: true });
  assert.ok(existsSync(stray), "a dry run deletes nothing");
  await storage.gc({ dryRun: false });
  assert.ok(!existsSync(stray));
});

void test("createStorageJanitor.sweep never rejects, even when the filesystem refuses the eviction", async (t) => {
  if (isRoot) return; // chmod 555 doesn't restrict root
  const { cache } = useTempDirs(t);
  const ownerDir = join(cache, "repos", "o");
  makeClone(cache, "o", "idle", daysAgo(40));
  chmodSync(ownerDir, 0o555); // no write permission: rename inside it fails (EACCES)
  t.after(() => {
    // See the comment on the identical pattern above: tmpDir's own cleanup
    // (registered first, by useTempDirs) may already have removed this tree.
    if (existsSync(ownerDir)) chmodSync(ownerDir, 0o755);
  });

  const storage = createStorageJanitorScoped();
  const result = await storage.sweep();
  // Whether the underlying rename failure was caught inside applyPlan
  // (per-item, landing in `failed`) or by sweep's own outer catch, the one
  // thing that must be true either way is: it resolved.
  assert.ok(result, "sweep() resolved instead of rejecting");
  assert.equal(result.dryRun, false);
});

void test("Survivor pin: sweep() still resolves and logs when gc() ITSELF throws — not just a per-item failure applyPlan's own isolation already absorbs", async (t) => {
  if (isRoot) return;
  const { state } = useTempDirs(t);
  // No clones needed: applyPlan's own `saveLastSweepAt` write is
  // UNCONDITIONAL (every completed, non-dry-run call, evicted or not — see
  // its own doc). Denying write access to the state dir itself makes THAT
  // write throw — a genuine top-level `gc()` failure with no eviction item
  // involved at all, so reverting sweep()'s own try/catch (while leaving
  // applyPlan's per-item isolation intact) would make this test fail where
  // the rename-failure version above would not.
  chmodSync(state, 0o555);
  t.after(() => {
    if (existsSync(state)) chmodSync(state, 0o755);
  });

  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalError;
  });

  const storage = createStorageJanitorScoped();
  const result = await storage.sweep();

  assert.deepEqual(result, { dryRun: false, evicted: [], kept: [], failed: [], freedBytes: 0 });
  assert.ok(
    errors.some((line) => line.includes("storage sweep failed")),
    "sweep's own top-level catch logged the failure",
  );
});

/* ------------------------------------------- the clone layout, and every user */

/** purr's clone at `dir`, last fetched 40 days ago. */
const makeIdleAt = (dir: string): string => {
  const fetchHead = join(makeBareSlot(dir), "FETCH_HEAD");
  writeFileSync(fetchHead, "deadbeef\n");
  utimesSync(fetchHead, daysAgo(40), daysAgo(40));
  return dir;
};

/** An eviction of `dir` that was cut short after its rename. */
const makeLeftoverOf = (dir: string): string =>
  join(dir, "..", `${EVICTING_PREFIX}${basename(dir)}-${randomUUID()}`);

/** The pair whose usual places nest: `repos/corp/tools` and `repos/corp/tools/cli`. */
const OUTER: CloneId = { host: "github.com", owner: "corp", repo: "tools" };
const INNER: CloneId = { host: "corp", owner: "tools", repo: "cli" };

const protecting = (...dirs: string[]): StorageUser => ({
  host: "github.com",
  protectedDirs: () => new Set(dirs),
});
const reposOf = (items: { repo: string }[]): string[] => items.map((item) => item.repo);

/** A clone whose download waits for the reader's word, as its user describes it. */
const LARGE: Omit<ClonePayload, "repo"> = {
  state: "large",
  progress: null,
  error: null,
  failure: null,
  bytes: 0,
  remoteBytes: null,
  finishing: false,
  updatedAt: null,
};

/** Collects what is written to stderr until the test ends. */
const captureErrors = (t: TestContext): string[] => {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void errors.push(args.map(String).join(" "));
  t.after(() => {
    console.error = original;
  });
  return errors;
};

void test("a clone any user protects is kept, at plan time and at delete time", async (t) => {
  const { cache } = useTempDirs(t);
  const [a, b, free] = ["a", "b", "free"].map((repo) => makeClone(cache, "o", repo, daysAgo(40)));
  const storage = createStorageJanitorScoped();
  storage.addUser(protecting(a!));
  let asked = 0;
  let protectFrom = 0;
  const removeSecond = storage.addUser({
    host: "github.com",
    protectedDirs: () => {
      asked += 1;
      return new Set(asked >= protectFrom ? [b!] : []);
    },
  });

  const plan = await storage.gc({ dryRun: true, all: true });
  assert.deepEqual(reposOf(plan.evicted), ["o/free"], "each user's clone is kept by the plan");
  assert.deepEqual(
    plan.kept.map((item) => item.reason),
    ["protected", "protected"],
  );

  // The second user takes its clone only when the run asks for the last time, before deleting.
  protectFrom = asked;
  asked = 0;
  const applied = await storage.gc({ all: true });
  assert.equal(asked, protectFrom, "asked again right before deleting");
  assert.deepEqual(reposOf(applied.evicted), ["o/free"]);
  assert.deepEqual(reposOf(applied.failed), ["o/b"]);
  assert.match(applied.failed[0]?.error ?? "", /live or opening session/);
  assert.deepEqual(
    [a, b, free].map((dir) => existsSync(dir!)),
    [true, true, false],
  );

  removeSecond();
  assert.deepEqual(reposOf((await storage.gc({ all: true })).evicted), ["o/b"]);
  assert.ok(existsSync(a!), "the other user still protects its own");
});

void test("nothing is deleted when a user cannot say what it uses", async (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeClone(cache, "o", "idle", daysAgo(40));
  const leftover = makeEvictingLeftover(cache, "o", "stale");
  savePolicy({ idleDays: 30, maxBytes: 1, history: "after-open" });
  const storage = createStorageJanitorScoped();
  storage.addUser(protecting());
  let answers = 0;
  storage.addUser({
    host: "github.com",
    protectedDirs: () => {
      if (answers === 0) throw new Error("engine unavailable");
      answers -= 1;
      return new Set();
    },
  });
  const errors = captureErrors(t);

  await assert.rejects(() => storage.gc({ all: true }), /engine unavailable/);
  await assert.rejects(() => storage.onCloneComplete(dir), /engine unavailable/);
  assert.deepEqual((await storage.sweep()).evicted, []);
  assert.match(errors.join("\n"), /storage sweep failed: engine unavailable/);
  assert.ok(existsSync(dir) && existsSync(leftover));

  // It answered for the plan, and fails when asked again before the deletion.
  answers = 1;
  await assert.rejects(() => storage.onCloneComplete(dir), /engine unavailable/);
  assert.equal(answers, 0);
  assert.ok(existsSync(dir));
});

void test("the inventory is shown when a user cannot say what it uses, and offers no clone for deletion", async (t) => {
  const { cache } = useTempDirs(t);
  for (const repo of ["a", "b"]) makeClone(cache, "o", repo, daysAgo(40));
  savePolicy({ idleDays: 30, maxBytes: 0, history: "after-open" });
  const storage = createStorageJanitorScoped();
  const remove = storage.addUser({
    host: "github.com",
    protectedDirs: () => {
      throw new Error("engine unavailable");
    },
  });
  const errors = captureErrors(t);
  // The scan lists clones in the order the disk returns them, so the test sorts by name.
  const shown = async () =>
    (await storage.payload()).repos
      .toSorted((x, y) => x.repo.localeCompare(y.repo))
      .map((row) => [row.repo, row.evictable, row.protected]);

  assert.deepEqual(await shown(), [
    ["o/a", "no", true],
    ["o/b", "no", true],
  ]);
  assert.match(errors.join("\n"), /engine unavailable/);

  remove();
  storage.invalidatePayload();
  assert.deepEqual(await shown(), [
    ["o/a", "idle", false],
    ["o/b", "idle", false],
  ]);
});

void test("an inventory shown on a failure names whose it was, and is not kept", async (t) => {
  const { cache } = useTempDirs(t);
  makeClone(cache, "o", "a", daysAgo(40));
  savePolicy({ idleDays: 30, maxBytes: 0, history: "after-open" });
  const storage = createStorageJanitorScoped();
  let asked = 0;
  let failing = true;
  storage.addUser({
    host: "ghe.example",
    protectedDirs: () => {
      asked += 1;
      if (failing) throw new Error("engine unavailable");
      return new Set();
    },
  });
  const errors = captureErrors(t);
  const evictable = async () => (await storage.payload()).repos.map((row) => row.evictable);

  assert.deepEqual(await evictable(), ["no"]);
  assert.match(errors.join("\n"), /ghe\.example.*engine unavailable/);
  failing = false;
  assert.deepEqual(await evictable(), ["idle"], "the next answer is a new one");
  const answered = asked;
  assert.deepEqual(await evictable(), ["idle"]);
  assert.equal(asked, answered, "a whole answer is kept");
});

void test("a user that fails to describe a clone costs the others nothing", async (t) => {
  useTempDirs(t);
  const smoke: CloneId = { host: "github.com", owner: "octo", repo: "smoke" };
  const enterprise: CloneId = { host: "ghe.example", owner: "octo", repo: "smoke" };
  for (const id of [smoke, enterprise]) makeIdleAt(clonePlaces(id).usual);
  const storage = createStorageJanitorScoped();
  storage.addUser({
    host: "corp.example",
    protectedDirs: () => new Set(),
    cloneState: () => {
      throw new Error("engine unavailable");
    },
  });
  storage.addUser({
    host: "ghe.example",
    protectedDirs: () => new Set(),
    cloneState: (_dir, { host, owner, repo }) =>
      host === "ghe.example"
        ? Promise.resolve({ ...LARGE, repo: `${owner}/${repo}` })
        : host === "github.com"
          ? Promise.reject(new Error("no answer"))
          : undefined,
  });
  const errors = captureErrors(t);

  const { repos } = await storage.payload();
  assert.deepEqual(
    new Map(repos.map((row) => [row.repo, row.history])),
    new Map([
      ["octo/smoke", "full"],
      ["ghe.example/octo/smoke", "large"],
    ]),
  );
  assert.match(errors.join("\n"), /corp\.example.*engine unavailable/);
  assert.match(errors.join("\n"), /ghe\.example.*no answer/);
});

void test("with one user to ask, a clone whose history it cannot tell fails the answer", async (t) => {
  useTempDirs(t);
  makeIdleAt(clonePlaces({ host: "github.com", owner: "octo", repo: "smoke" }).usual);
  const storage = createStorageJanitorScoped();
  let broken = true;
  storage.addUser({
    host: "github.com",
    protectedDirs: () => new Set(),
    cloneState: (_dir, { owner, repo }) =>
      broken
        ? Promise.reject(new Error("git is broken"))
        : Promise.resolve({ ...LARGE, repo: `${owner}/${repo}` }),
  });
  // One that only protects clones has no history to tell in its place.
  storage.addUser({ host: "AI", protectedDirs: () => new Set() });
  await assert.rejects(storage.payload(), /git is broken/, "not shown as whole");
  broken = false;
  const { repos } = await storage.payload();
  assert.deepEqual(
    repos.map((row) => row.history),
    ["large"],
    "the next answer is a new one",
  );
});

void test("the first user that knows a clone's host answers for its history", async (t) => {
  useTempDirs(t);
  const smoke: CloneId = { host: "github.com", owner: "octo", repo: "smoke" };
  const enterprise: CloneId = { host: "ghe.example", owner: "octo", repo: "smoke" };
  for (const id of [smoke, enterprise, INNER]) makeIdleAt(clonePlaces(id).usual);
  const storage = createStorageJanitorScoped();
  const asked: string[] = [];
  const answering = (host: string, percent: number): StorageUser => ({
    host,
    protectedDirs: () => new Set(),
    cloneState: (dir, id) => {
      if (id.host !== host) return undefined;
      assert.equal(dir, clonePlaces(id).usual);
      asked.push(`${host} ${id.owner}/${id.repo}`);
      return Promise.resolve({
        repo: `${id.owner}/${id.repo}`,
        state: "deepening",
        progress: {
          phase: "receiving",
          percent,
          commitsLocal: 1,
          commitsTotal: null,
          objectsDone: 0,
          objectsTotal: 0,
          bytesReceived: 0,
          step: 1,
          startedAt: "2026-12-27T00:00:00.000Z",
        },
        error: null,
        failure: null,
        bytes: 0,
        remoteBytes: null,
        finishing: false,
        updatedAt: null,
      });
    },
  });
  storage.addUser(protecting());
  storage.addUser(answering("github.com", 10));
  storage.addUser(answering("ghe.example", 20));
  storage.addUser(answering("ghe.example", 30));

  const rows = new Map((await storage.payload()).repos.map((row) => [row.repo, row]));
  const seen = ["octo/smoke", "ghe.example/octo/smoke", "corp/tools/cli"].map((repo) => {
    const row = rows.get(repo);
    return [row?.history, row?.deepenPercent, row?.evictable];
  });
  assert.deepEqual(seen, [
    ["deepening", 10, "idle"],
    ["deepening", 20, "idle"],
    // No user knows this host: its clone is listed and evicted by the same rules.
    ["full", null, "idle"],
  ]);
  assert.deepEqual(asked.toSorted(), ["ghe.example octo/smoke", "github.com octo/smoke"]);
});

void test("a clone that contains another is never deleted; the inner one can be", async (t) => {
  const { cache } = useTempDirs(t);
  const outer = makeIdleAt(clonePlaces(OUTER).usual);
  const inner = makeIdleAt(clonePlaces(INNER).usual);
  const other = makeClone(cache, "octo", "smoke", daysAgo(35));

  // Even a plan that names it is refused, right before the rename.
  assert.throws(() => assertEvictable(outer, new Set()), /may contain another clone/);
  const named: Plan = {
    evict: [{ id: idOf(outer), dir: outer, repo: "corp/tools", bytes: 0, reason: "all" }],
    keep: [],
  };
  assert.deepEqual(reposOf(applyPlan(named, new Set()).failed), ["corp/tools"]);

  // No rule offers it, and the size cap looks for its bytes elsewhere.
  const inventory = scanCache();
  const holds = { dir: outer, repo: "corp/tools", reason: "holds-clone" };
  const overCap = { idleDays: 0, maxBytes: inventory.totalBytes - 1 };
  for (const [plan, evicted] of [
    [planEvictionAll(inventory, new Set([inner])), ["octo/smoke"]],
    [planEviction(inventory, { idleDays: 30, maxBytes: 0 }, new Set([inner])), ["octo/smoke"]],
    [planEviction(inventory, overCap, new Set([inner])), ["octo/smoke"]],
  ] as const) {
    assert.deepEqual(reposOf(plan.evict), evicted);
    const kept = plan.keep.find((item) => item.dir === outer);
    assert.deepEqual(kept && { dir: kept.dir, repo: kept.repo, reason: kept.reason }, holds);
  }

  const storage = createStorageJanitorScoped();
  const row = (await storage.payload()).repos.find((each) => each.repo === "corp/tools");
  assert.deepEqual([row?.protected, row?.evictable], [false, "no"]);
  const first = await storage.gc({ all: true });
  assert.deepEqual(
    [reposOf(first.evicted).toSorted(), first.failed],
    [["corp/tools/cli", "octo/smoke"], []],
  );
  assert.deepEqual(
    [outer, inner, other].map((dir) => existsSync(dir)),
    [true, false, false],
  );
  // Nothing is inside it any more.
  assert.deepEqual(reposOf((await storage.gc({ all: true })).evicted), ["corp/tools"]);
});

void test("a nested clone's bytes are counted once", (t) => {
  useTempDirs(t);
  const outer = makeIdleAt(clonePlaces(OUTER).usual);
  const inner = makeIdleAt(clonePlaces(INNER).usual);
  const leftover = makeBareSlot(makeLeftoverOf(inner));
  writeFileSync(join(inner, "pack"), "x".repeat(200_000));
  writeFileSync(join(leftover, "pack"), "x".repeat(100_000));

  const { repos, totalBytes } = scanCache();
  const bytes = new Map(repos.map((each) => [each.dir, each.bytes]));
  assert.deepEqual([...bytes.keys()].toSorted(), [outer, inner].toSorted());
  assert.equal(bytes.get(inner), sizeOfDir(inner));
  assert.equal(bytes.get(outer), sizeOfDir(outer) - sizeOfDir(inner) - sizeOfDir(leftover));
  assert.equal(totalBytes, sizeOfDir(outer), "everything on disk, once");
});

void test("a clone of a server without a dot in its name is listed under that server", (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeIdleAt(clonePlaces(INNER).usual);
  const listed = scanCache().repos.map(({ host, owner, repo, dir: at }) => [host, owner, repo, at]);
  assert.deepEqual(listed, [["corp", "tools", "cli", dir]], "its owner's directory is no clone");
  assert.doesNotThrow(() => assertEvictable(dir, new Set()));
  assert.throws(() => assertEvictable(join(dir, ".."), new Set()), NotEvictableError);
  assert.deepEqual(reposOf(planEvictionAll(scanCache(), new Set()).evict), ["corp/tools/cli"]);

  // An empty directory inside a clone has the shape of a place too, and is no slot of its own.
  const branches = join(makeClone(cache, "octo", "smoke", daysAgo(1)), "branches");
  mkdirSync(branches);
  // Nor is an empty one at the place of a server with a dot: only a clone there is that server's.
  const empty = clonePlaces({ host: "ghe.example", owner: "o", repo: "empty" }).usual;
  mkdirSync(empty, { recursive: true });
  for (const at of [branches, empty]) {
    assert.throws(() => assertEvictable(at, new Set()), NotEvictableError);
  }
  assert.equal(scanCache().repos.length, 2);
});

void test("clones in the separate place are listed, sized and evicted like the rest", async (t) => {
  useTempDirs(t);
  const apart = makeIdleAt(clonePlaces(INNER).separate);
  const githubApart = makeIdleAt(clonePlaces(OUTER).separate);
  const leftover = makeLeftoverOf(apart);
  // It lost its HEAD already, so it no longer looks like a clone.
  mkdirSync(join(leftover, "objects"), { recursive: true });
  writeFileSync(join(leftover, "objects", "pack"), "x".repeat(100_000));

  const { repos, totalBytes } = scanCache();
  assert.deepEqual(
    new Map(repos.map((each) => [each.dir, each.bytes])),
    new Map([apart, githubApart].map((dir) => [dir, sizeOfDir(dir)])),
  );
  assert.equal(totalBytes, sizeOfDir(apart) + sizeOfDir(githubApart) + sizeOfDir(leftover));

  const storage = createStorageJanitorScoped();
  const result = await storage.gc({ idleDays: 30 });
  assert.deepEqual(result.evicted.map((item) => `${item.repo} ${item.reason}`).toSorted(), [
    "corp/tools idle",
    "corp/tools/cli idle",
  ]);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(
    [apart, githubApart, leftover].map((dir) => existsSync(dir)),
    [false, false, false],
  );
});

void test("a leftover that holds another clone is reported, not reaped", (t) => {
  useTempDirs(t);
  const leftover = makeBareSlot(makeLeftoverOf(clonePlaces(OUTER).usual));
  const inside = makeBareSlot(join(leftover, "cli"));
  const failed = reapEvicting(new Set());
  assert.deepEqual(
    failed.map((item) => [item.repo, item.reason]),
    [[`corp/${basename(leftover)}`, "reap"]],
  );
  assert.match(failed[0]?.error ?? "", /may contain another clone/);
  assert.ok(existsSync(join(inside, "HEAD")));
  const { repos, totalBytes } = scanCache();
  assert.deepEqual([repos, totalBytes], [[], sizeOfDir(leftover)]);
});

void test("a leftover is reaped only when its clone could be evicted", async (t) => {
  const { cache } = useTempDirs(t);
  const inUse = makeEvictingLeftover(cache, "octo", "used");
  const own = makeEvictingLeftover(cache, "octo", "own");
  mkdirSync(join(own, ".git"));
  const holding = makeLeftoverOf(clonePlaces(INNER).separate);
  mkdirSync(join(holding, "work", ".git"), { recursive: true });
  const aroundState = makeEvictingLeftover(cache, "octo", "state");
  withEnv(t, { PURR_STATE_DIR: join(aroundState, "state") });
  mkdirSync(join(aroundState, "state"));
  const stray = makeEvictingLeftover(cache, "octo", "stray");
  // Known to its user by another name.
  const alias = join(cache, "alias");
  symlinkSync(inUse, alias);

  const storage = createStorageJanitorScoped();
  storage.addUser({ host: "github.com", protectedDirs: () => new Set([alias]) });
  const { evicted, failed } = await storage.gc();
  assert.deepEqual(evicted, []);
  const why = new Map(failed.map(({ repo, error, reason }) => [basename(repo), { error, reason }]));
  for (const [dir, expected] of [
    [inUse, /live or opening session/],
    [own, /reader's/],
    [holding, /may contain another clone/],
    [aroundState, /overlaps the state dir/],
  ] as const) {
    assert.match(why.get(basename(dir))?.error ?? "", expected);
    assert.equal(why.get(basename(dir))?.reason, "reap");
    assert.ok(existsSync(dir), dir);
  }
  assert.equal(failed.length, 4);
  assert.ok(!existsSync(stray));
});

void test("a clone with the reader's working clone right inside it is never evicted", async (t) => {
  useTempDirs(t);
  const enterprise: CloneId = { host: "ghe.example", owner: "octo", repo: "smoke" };
  const dirs = [makeIdleAt(clonePlaces(enterprise).usual), makeIdleAt(clonePlaces(INNER).separate)];
  for (const dir of dirs) {
    mkdirSync(join(dir, "work", ".git"), { recursive: true });
    assert.throws(() => assertEvictable(dir, new Set()), /may contain another clone/);
  }
  const { evicted, kept } = await createStorageJanitorScoped().gc({ all: true });
  assert.deepEqual(
    [evicted, kept.map(({ reason }) => reason)],
    [[], ["holds-clone", "holds-clone"]],
  );
  assert.ok(dirs.every((dir) => existsSync(join(dir, "work", ".git"))));
});

void test("the .git of a repository the reader made in the cache is nobody's clone", async (t) => {
  const { cache } = useTempDirs(t);
  // At an owner's directory `.git` is where a repository would be: it has a bare clone's shape.
  const readers = [
    join(cache, "repos", "octo"),
    join(cache, "repos", "corp.example", "tools"),
    join(cache, "_clones", "github.com", "octo"),
    join(cache, "_clones", "corp", "tools"),
  ].map((dir) => makeIdleAt(join(dir, ".git")));
  const idle = makeIdleAt(clonePlaces({ host: "github.com", owner: "acme", repo: "smoke" }).usual);
  assert.deepEqual(
    scanCache().repos.map(({ dir }) => dir),
    [idle],
  );
  for (const dir of readers) {
    assert.throws(() => assertEvictable(dir, new Set()), /not a repository's slot/);
  }
  const { evicted, failed } = await createStorageJanitorScoped().gc({ all: true });
  assert.deepEqual([reposOf(evicted), failed], [["acme/smoke"], []]);
  for (const dir of readers) assert.ok(existsSync(join(dir, "HEAD")), dir);
});

void test("with the cache inside the state dir, only clones under either root can be evicted", (t) => {
  const state = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_STATE_DIR: state, PURR_CACHE_DIR: join(state, "cache") });
  const apart = makeIdleAt(clonePlaces(INNER).separate);
  assert.doesNotThrow(() => assertEvictable(apart, new Set()));
  const elsewhere = makeBareSlot(join(state, "cache", "moves", "corp", "tools", "cli"));
  assert.throws(() => assertEvictable(elsewhere, new Set()), /overlaps the state dir/);
  withEnv(t, { PURR_STATE_DIR: join(apart, "nested") });
  mkdirSync(join(apart, "nested"));
  assert.throws(() => assertEvictable(apart, new Set()), /overlaps the state dir/);
});

void test("a cache whose repos directory is a link is listed, evicted and reaped like any other", async (t) => {
  const { cache } = useTempDirs(t);
  symlinkSync(tmpDir(t, "purr-disk-"), join(cache, "repos"));
  const idle = makeClone(cache, "octo", "smoke", daysAgo(40));
  const outer = makeIdleAt(clonePlaces(OUTER).usual);
  const inner = makeClone(cache, "corp", "tools/cli", daysAgo(1));
  const leftover = makeEvictingLeftover(cache, "octo", "stale");
  writeFileSync(join(leftover, "pack"), "x".repeat(100_000));

  const { repos, totalBytes } = scanCache();
  assert.deepEqual(reposOf(planEvictionAll({ repos, totalBytes }, new Set()).evict).toSorted(), [
    "corp/tools/cli",
    "octo/smoke",
  ]);
  assert.equal(
    totalBytes,
    [idle, outer, leftover].reduce((sum, dir) => sum + sizeOfDir(dir), 0),
  );
  assert.throws(() => assertEvictable(outer, new Set()), /may contain another clone/);

  const result = await createStorageJanitorScoped().gc({ idleDays: 30 });
  assert.deepEqual([reposOf(result.evicted), result.failed], [["octo/smoke"], []]);
  assert.deepEqual(
    [idle, leftover, outer, inner].map((dir) => existsSync(dir)),
    [false, false, true, true],
  );
});

void test("what looks like a leftover among the reader's files is not reaped", (t) => {
  const { cache } = useTempDirs(t);
  const own = join(cache, "repos", "octo", "own");
  mkdirSync(join(own, ".git"), { recursive: true });
  const kept = makeEvictingLeftover(cache, "octo/own", "x");
  assert.deepEqual(reapEvicting(new Set()), []);
  assert.ok(existsSync(join(kept, "HEAD")));
  assert.equal(scanCache().totalBytes, sizeOfDir(own), "its bytes are the reader's clone's");
});

void test("with the clone roots linked together, a clone is one row, and is protected by either name", async (t) => {
  // A server's clone reached under both roots, then one that only the inner root names.
  for (const [layout, link] of [
    ["one directory", (cache: string) => symlinkSync(join(cache, "repos"), join(cache, "_clones"))],
    [
      "_clones in repos",
      (cache: string) => {
        mkdirSync(join(cache, "repos", "inner"));
        symlinkSync(join(cache, "repos", "inner"), join(cache, "_clones"));
      },
    ],
    [
      "repos in _clones",
      (cache: string) => {
        renameSync(join(cache, "repos"), join(cache, "_clones"));
        mkdirSync(join(cache, "_clones", "inner"));
        symlinkSync(join(cache, "_clones", "inner"), join(cache, "repos"));
      },
    ],
  ] as const) {
    const { cache } = useTempDirs(t);
    mkdirSync(join(cache, "repos"));
    link(cache);
    const id: CloneId = { host: "corp", owner: "o", repo: "r" };
    // In the last layout a github.com clone has a second name, one of a server called `inner`.
    const names =
      layout === "repos in _clones"
        ? [
            clonePlaces({ host: "github.com", owner: "o", repo: "r" }).usual,
            clonePlaces({ host: "inner", owner: "o", repo: "r" }).separate,
          ]
        : [clonePlaces(id).separate, realpathSync(join(cache, "_clones"))].map((dir, i) =>
            i === 0 ? dir : join(dir, "corp", "o", "r"),
          );
    const clone = makeIdleAt(names[0]!);
    writeFileSync(join(clone, "pack"), "x".repeat(100_000));
    writeFileSync(join(makeBareSlot(makeLeftoverOf(clone)), "pack"), "x".repeat(50_000));

    const { repos, totalBytes } = scanCache();
    assert.deepEqual(
      repos.map((each) => [realpathSync(each.dir), each.bytes]),
      [[realpathSync(clone), sizeOfDir(clone)]],
      layout,
    );
    const siblings = readdirSync(join(clone, "..")).map((name) => join(clone, "..", name));
    assert.equal(siblings.length, 2);
    assert.equal(
      totalBytes,
      siblings.reduce((sum, dir) => sum + sizeOfDir(dir), 0),
      layout,
    );

    for (const name of names) {
      const label = `${layout}: ${name}`;
      for (const other of names) {
        assert.throws(() => assertEvictable(other, new Set([name])), /live or opening/, label);
      }
      const storage = createStorageJanitorScoped();
      storage.addUser(protecting(name));
      const result = await storage.gc({ all: true });
      assert.deepEqual([result.evicted, result.failed], [[], []], label);
      assert.deepEqual(
        result.kept.map((item) => item.reason),
        ["protected"],
        label,
      );
      assert.ok(existsSync(join(clone, "HEAD")), label);
    }
    const last = await createStorageJanitorScoped().gc({ all: true });
    assert.deepEqual([last.evicted.length, last.failed], [1, []], layout);
    assert.ok(!existsSync(clone), layout);
  }
});

void test("a clone that a clone root is linked into is never deleted", (t) => {
  const { cache } = useTempDirs(t);
  const outer = makeClone(cache, "octo", "smoke", daysAgo(40));
  symlinkSync(join(outer, "objects"), join(cache, "_clones"));
  const inner = makeIdleAt(clonePlaces(INNER).separate);
  assert.throws(() => assertEvictable(outer, new Set()), /may contain another clone/);
  const { repos, totalBytes } = scanCache();
  assert.deepEqual(
    repos.map((each) => [each.dir, each.holdsClone]),
    [
      [outer, true],
      [inner, undefined],
    ],
  );
  assert.equal(totalBytes, sizeOfDir(outer));
});

void test("a review state counts as use of its clone by whichever name it saved", (t) => {
  const { cache } = useTempDirs(t);
  mkdirSync(join(cache, "repos"));
  symlinkSync(join(cache, "repos"), join(cache, "_clones"));
  const id: CloneId = { host: "corp", owner: "o", repo: "r" };
  makeIdleAt(clonePlaces(id).separate);
  for (const repoPath of Object.values(clonePlaces(id))) {
    save("o/r", 1, { collapsed: [], notes: [], marks: [], acks: [], repoPath }, "corp");
    const [row] = scanCache().repos;
    assert.ok(row && Date.now() - row.lastUsedAt < 60_000, repoPath);
  }
});

void test("a clone that vanished after the inventory was read leaves the answer whole", async (t) => {
  const { cache } = useTempDirs(t);
  const own = makeClone(cache, "octo", "gone", daysAgo(1));
  const other = clonePlaces({ host: "ghe.example", owner: "o", repo: "gone" }).usual;
  makeIdleAt(other);
  const storage = createStorageJanitorScoped();
  storage.addUser({
    host: "github.com",
    protectedDirs: () => new Set(),
    // What a look at a clone that is gone ends in for the deepener.
    cloneState: (dir, { host }) => {
      if (host !== "github.com") return undefined;
      return existsSync(dir)
        ? Promise.reject(new Error("git is broken"))
        : Promise.reject(new RepoMissingError(`cannot change to '${dir}'`));
    },
  });
  const errors = captureErrors(t);
  await assert.rejects(storage.payload(), /git is broken/, "any other failure is reported");
  for (const dir of [own, other]) rmSync(dir, { recursive: true });
  assert.deepEqual(
    new Map((await storage.payload()).repos.map((row) => [row.repo, row.history])),
    new Map([
      ["octo/gone", "full"],
      ["ghe.example/o/gone", "full"],
    ]),
  );
  assert.deepEqual(errors, []);
});

void test("a clone's own shallow file says what it holds, not a repository around the cache", async (t) => {
  const around = tmpDir(t, "purr-around-");
  builderGit("init", "-q", around);
  writeFileSync(join(around, ".git", "shallow"), `${"1".repeat(40)}\n`);
  withEnv(t, { PURR_CACHE_DIR: join(around, "cache"), PURR_STATE_DIR: join(around, "state") });
  mkdirSync(join(around, "cache", "repos", "octo", "empty"), { recursive: true });
  for (const [repo, shallow] of [
    ["shallow", `${"1".repeat(40)}\n`],
    ["unshallowed", ""],
  ] as const) {
    writeFileSync(
      join(makeClone(join(around, "cache"), "octo", repo, daysAgo(1)), "shallow"),
      shallow,
    );
  }
  const { repos } = await createStorageJanitorScoped().payload();
  assert.deepEqual(
    new Map(repos.map((row) => [row.repo, row.history])),
    new Map([
      ["octo/empty", "full"],
      ["octo/shallow", "shallow"],
      ["octo/unshallowed", "full"],
    ]),
  );
});

void test("assertEvictable refuses a clone reached through a link in the cache", (t) => {
  const { cache } = useTempDirs(t);
  const dir = makeClone(cache, "octo", "smoke", daysAgo(40));
  symlinkSync(join(cache, "repos", "octo"), join(cache, "repos", "alias"));
  // Its users know it by its own name, so nothing would say that this one is in use.
  const alias = join(cache, "repos", "alias", "smoke");
  assert.throws(() => assertEvictable(alias, new Set([dir])), NotEvictableError);
  assert.deepEqual(
    scanCache().repos.map((each) => each.dir),
    [dir],
  );

  // The cache itself may be behind a link.
  const link = join(tmpDir(t, "purr-link-"), "cache");
  symlinkSync(cache, link);
  withEnv(t, { PURR_CACHE_DIR: link });
  assert.doesNotThrow(() => assertEvictable(join(link, "repos", "octo", "smoke"), new Set()));
});

void test("the reader's own clone in a slot is listed and refused, and nothing in it is a slot", async (t) => {
  const { cache } = useTempDirs(t);
  const own = join(cache, "repos", "octo", "own");
  mkdirSync(join(own, ".git"), { recursive: true });
  // This one has a bare repository of its own among its files.
  const holder = join(cache, "repos", "octo", "holder");
  mkdirSync(join(holder, ".git"), { recursive: true });
  const fixture = makeBareSlot(join(holder, "fixture"));

  assert.deepEqual(
    scanCache()
      .repos.map((each) => each.dir)
      .toSorted(),
    [holder, own],
  );
  const result = await createStorageJanitorScoped().gc({ all: true });
  assert.deepEqual([result.evicted, reposOf(result.failed)], [[], ["octo/own"]]);
  assert.match(result.failed[0]?.error ?? "", /not a bare clone purr created/);
  assert.throws(() => assertEvictable(fixture, new Set()), NotEvictableError);
  assert.ok(existsSync(join(own, ".git")) && existsSync(join(fixture, "HEAD")));
});

/* ------------------------------------------------------------- CLI formatting */

void test("formatBytes renders human sizes", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatBytes(2.7 * 1024 * 1024), "2.7 MB");
  assert.equal(formatBytes(2 * 1024 * 1024 * 1024), "2.0 GB");
});

void test("parseSize parses --max-size's human units", () => {
  assert.equal(parseSize("1024"), 1024);
  assert.equal(parseSize("5G"), 5 * 1024 ** 3);
  assert.equal(parseSize("5GB"), 5 * 1024 ** 3);
  assert.equal(parseSize("512M"), 512 * 1024 ** 2);
  assert.equal(parseSize("1.5k"), Math.round(1.5 * 1024));
  assert.equal(parseSize("not a size"), null);
  assert.equal(parseSize(""), null);
});

void test("formatGcReport reads the same whether dry-run or applied, differing only in tense", () => {
  const evicted = [{ id: "idle", repo: "o/idle", bytes: 100, reason: "idle" }];
  const dry = formatGcReport({ dryRun: true, evicted, kept: [], failed: [], freedBytes: 100 });
  assert.match(dry, /would remove o\/idle/);
  assert.match(dry, /Would free/);
  const real = formatGcReport({ dryRun: false, evicted, kept: [], failed: [], freedBytes: 100 });
  assert.match(real, /removed o\/idle/);
  assert.match(real, /Freed/);
  assert.equal(
    formatGcReport({ dryRun: false, evicted: [], kept: [], failed: [], freedBytes: 0 }),
    "Nothing removed.",
  );
});

void test("formatGcReport reports a partial outcome: some evicted, some failed", () => {
  const result = {
    dryRun: false,
    evicted: [{ id: "idle", repo: "o/idle", bytes: 100, reason: "idle" }],
    kept: [],
    failed: [{ repo: "o/busy", error: "EBUSY: resource busy", reason: "apply" as const }],
    freedBytes: 100,
  };
  const report = formatGcReport(result);
  assert.match(report, /removed o\/idle/);
  assert.match(report, /failed to remove o\/busy: EBUSY: resource busy/);
  assert.match(report, /1 removed, 1 failed/);
});

void test("formatGcReport distinguishes a reap failure from an apply failure", () => {
  const result = {
    dryRun: false,
    evicted: [],
    kept: [],
    failed: [{ repo: "o/.evicting-stale-1", error: "EACCES", reason: "reap" as const }],
    freedBytes: 0,
  };
  assert.match(formatGcReport(result), /failed to reap leftover o\/\.evicting-stale-1: EACCES/);
});
