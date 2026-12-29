// Storage lifecycle: what to reclaim from the bare auto-clone cache, and
// what never to touch.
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
  existsSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join, dirname, basename, relative } from "node:path";

import type {
  ClonePayload,
  GcFailure,
  GcPlanItem,
  GcResult,
  HistoryPolicy,
  StorageLastRun,
  StoragePayload,
  StoragePolicy,
  StorageRepoStatus,
} from "@purr/api-types";

import {
  cloneIdAt,
  containsOtherClone,
  isCloneSlot,
  isInReadersClone,
  isReadersClone,
  isWhereItsPathSays,
  placesOnDisk,
  type CloneId,
  type ClonePlace,
} from "./cloneLayout.ts";
import { canonicalPath } from "./canonicalPath.ts";
import { RepoMissingError } from "./git.ts";
import { cacheDir, isEmptyDir } from "./sessions.ts";
import { stateDir, listAllSessions } from "./state.ts";
import type { SessionSummary } from "./state.ts";
import { isDefaultHost, isInsideCloneRoot, isPurrBareClone } from "./hostStorage.ts";
import { createCache, type Classified, type DisposerScope } from "./cache.ts";
import { tryLock } from "./prLock.ts";
import { isStateFileName, OUTBOX_SUFFIX, siblingsOfViewedFile } from "./prFiles.ts";
import { PROVIDERS_DIR } from "./providers/local/namespace.ts";

/** The wire shape (see `@purr/api-types`) IS the policy shape — no server-only fields to add. */
export type { StoragePolicy };

/**
 * The only part of the policy eviction reads. `history` is a policy about
 * DOWNLOADING, not about reclaiming, and no eviction rule may ever consult it
 * — spelling that out in the type is what keeps the two from creeping into
 * each other, and it keeps every caller that only has thresholds (a `purr gc`
 * override, the cap-only sweep) from having to invent a `history` value.
 */
export type EvictionPolicy = Pick<StoragePolicy, "idleDays" | "maxBytes">;

/* --------------------------------------------------------------- policy */

export const DEFAULT_POLICY: StoragePolicy = {
  idleDays: 30,
  maxBytes: 2 * 1024 * 1024 * 1024,
  // The ask, literally: shallow first, then fetch the full depth in the
  // background. The size cap already bounds disk (a deepen that crosses it
  // triggers the cap-only sweep of OTHER clones), so disk is not a reason to
  // default lazier; and `on-demand` would make the first Blame click on every
  // new repo start a multi-minute download the user then waits on.
  history: "after-open",
};

export const HISTORY_POLICIES: readonly HistoryPolicy[] = [
  "eager",
  "after-open",
  "on-demand",
  "never",
];

// oxlint-disable-next-line purr/no-adhoc-state -- constant: history policy names set
const HISTORY_POLICY_NAMES: ReadonlySet<string> = new Set(HISTORY_POLICIES);

export const isHistoryPolicy = (value: unknown): value is HistoryPolicy =>
  typeof value === "string" && HISTORY_POLICY_NAMES.has(value);

/**
 * Nothing used inside this window is ever evicted (§2.2's grace floor),
 * which doubles as the cross-process protection (§2.4): a clone another
 * purr instance opened in the last 24h always has a fresh `FETCH_HEAD`.
 */
export const GRACE_FLOOR_MS = 24 * 60 * 60 * 1000;

/** Directories renamed here mid-eviction are skipped by every scan (§2.4) and reaped by `reapEvicting`. */
export const EVICTING_PREFIX = ".evicting-";

/**
 * Exact shape of directories created by `applyPlan` during eviction:
 * `.evicting-<repo>-<uuid v4>`. Reaping matches this exact shape rather than
 * any `.evicting-*` prefix, protecting repos legitimately named `.evicting-x`.
 */
export const EVICTING_LEFTOVER_PATTERN =
  /^\.evicting-.+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The on-disk shape of `$XDG_STATE_HOME/purr/storage.json` (§2.3). */
export type LastRun = StorageLastRun;

interface StorageFile {
  version: 1;
  policy: StoragePolicy;
  lastRun: LastRun | null;
  /**
   * ISO timestamp of the most recent COMPLETED sweep attempt, evicted or
   * not — distinct from `lastRun`, which only updates when something was
   * actually freed (a no-op sweep must never overwrite a meaningful "freed
   * 83 MB two days ago" with "freed nothing just now").
   */
  lastSweepAt: string | null;
}

const storageFilePath = (): string => join(stateDir(), "storage.json");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const asPolicy = (value: unknown): StoragePolicy => {
  if (!isRecord(value)) return { ...DEFAULT_POLICY };
  const { idleDays, maxBytes, history } = value;
  return {
    idleDays:
      typeof idleDays === "number" && Number.isFinite(idleDays)
        ? idleDays
        : DEFAULT_POLICY.idleDays,
    maxBytes:
      typeof maxBytes === "number" && Number.isFinite(maxBytes)
        ? maxBytes
        : DEFAULT_POLICY.maxBytes,
    // A `storage.json` written before this feature has no `history` key at
    // all; `version` stays 1 because the file has always been read
    // forward-tolerantly, key by key.
    history: isHistoryPolicy(history) ? history : DEFAULT_POLICY.history,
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

const asLastSweepAt = (value: unknown): string | null => (typeof value === "string" ? value : null);

const loadStorageFile = (): StorageFile => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(storageFilePath(), "utf8"));
    if (isRecord(parsed)) {
      return {
        version: 1,
        policy: asPolicy(parsed.policy),
        lastRun: asLastRun(parsed.lastRun),
        lastSweepAt: asLastSweepAt(parsed.lastSweepAt),
      };
    }
  } catch {
    // No file yet, or corrupt — defaults, same discipline as `state.ts#load`.
  }
  return { version: 1, policy: { ...DEFAULT_POLICY }, lastRun: null, lastSweepAt: null };
};

const writeStorageFile = (file: StorageFile): void => {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(storageFilePath(), JSON.stringify(file, null, 2));
};

/** The current policy, or the defaults when `storage.json` doesn't exist yet or is unreadable. */
export const loadPolicy = (): StoragePolicy => loadStorageFile().policy;

/** One stderr line per bad `PURR_HISTORY`, not one per read. */
let warnedAboutHistoryEnv = false;

/**
 * The history policy in force for this run: `PURR_HISTORY` (what
 * `purr --history <mode>` sets) beats `storage.json`, which beats the default.
 * ONE predicate, read at call time, so the flag and the variable can never
 * disagree and a user who exports the variable in a wrapper script keeps
 * working — the same shape `--no-merge`/`PURR_NO_MERGE` already uses.
 *
 * An unrecognised value is ignored with one stderr line rather than being an
 * error: a typo in an environment variable must not stop purr from opening a
 * PR.
 */
export const effectiveHistoryPolicy = (): HistoryPolicy => {
  const override = process.env.PURR_HISTORY;
  if (override) {
    if (isHistoryPolicy(override)) return override;
    if (!warnedAboutHistoryEnv) {
      warnedAboutHistoryEnv = true;
      console.error(
        `purr: ignoring PURR_HISTORY=${override} — expected one of ${HISTORY_POLICIES.join(", ")}`,
      );
    }
  }
  return loadPolicy().history;
};

/** The outcome of the most recently applied plan that actually freed something, or `null` before the first one. */
export const loadLastRun = (): LastRun | null => loadStorageFile().lastRun;

/** When the janitor most recently completed a (non-dry-run) sweep attempt, evicted or not — `null` before the first one. */
export const loadLastSweepAt = (): string | null => loadStorageFile().lastSweepAt;

/** Writes a new policy, preserving whatever `lastRun`/`lastSweepAt` is already recorded. */
export const savePolicy = (policy: StoragePolicy): void => {
  const current = loadStorageFile();
  writeStorageFile({ ...current, policy });
};

/** Writes a new `lastRun` (something was actually freed), preserving policy/`lastSweepAt`. */
export const saveLastRun = (lastRun: LastRun): void => {
  const current = loadStorageFile();
  writeStorageFile({ ...current, lastRun });
};

/** Writes a new `lastSweepAt`, preserving policy/`lastRun`. Called after every completed sweep, evicted or not. */
export const saveLastSweepAt = (lastSweepAt: string): void => {
  const current = loadStorageFile();
  writeStorageFile({ ...current, lastSweepAt });
};

/* ------------------------------------------------------------- inventory */

/** What tells a file or directory from another that had, or gets, its name. Null: there is none. */
const markOf = (path: string): string | null => {
  try {
    const { ino, birthtimeNs } = lstatSync(path, { bigint: true });
    return `${ino}:${birthtimeNs}`;
  } catch {
    return null;
  }
};

/**
 * The id of the clone in `dir`, by which a reader's choice of it is known again. It stays the same
 * for as long as that clone is there, and another clone put in its place has another: a removed
 * directory's inode is given out again, so its time of creation counts too, and `objects`, which
 * git makes once, tells a clone made anew in the same directory. It is a digest, so it can't be
 * read as a path, and it must never be made into one: it is only looked for among the clones that
 * are on disk now. Null when nothing is there.
 */
const folderId = (dir: string): string | null => {
  const own = markOf(dir);
  if (own === null) return null;
  return createHash("sha256")
    .update(JSON.stringify([relative(cacheDir(), dir), own, markOf(join(dir, "objects"))]))
    .digest("base64url");
};

/** One bare clone in the cache. */
export interface RepoEntry {
  /** `folderId`. Two clones can have one name; no two have one id. */
  id: string;
  owner: string;
  repo: string;
  /** The server it is a clone of; absent for github.com. */
  host?: string;
  dir: string;
  /** `StorageRepoStatus.place`: there exactly when another clone here has the same name. */
  place?: string;
  /** Without the bytes of a clone nested in it, which are that clone's own. */
  bytes: number;
  /** Another clone may be inside it (`containsOtherClone`), so it cannot be evicted. */
  holdsClone?: true;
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
  listSessions: () => SessionSummary[];
  /** A path's mtime in epoch ms, or `null` if it doesn't exist. */
  statMtimeMs: (path: string) => number | null;
  /** `st_blocks * 512` (allocated bytes — what `du` reports), summed recursively, without what is in `except`. */
  sizeOfDir: (dir: string, except: ReadonlySet<string>) => number;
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
 * Recursive allocated-byte size (`st_blocks * 512`, what `du` reports).
 * Exported for the deepen job, which reports a clone'"'"'s size on the clone
 * payload and must measure it exactly the way the inventory does.
 * Symlinked entries count their own directory
 * entry only (never followed) — a slot the user linked to a real clone owns
 * that clone, and following the link would double-count or read outside the
 * cache entirely. What is inside a directory of `except` is not counted.
 */
/**
 * Partial pack/index files a KILLED fetch left behind. They are not cache
 * usage in any meaningful sense — the deepen job deletes them at the start of
 * its next step (`deepen.ts#reapTempPacks`) and git's own prune would after
 * two weeks — but counting them made a SIGKILLed download look like permanent
 * disk consumption, which then drove the size cap to evict OTHER repos.
 */
const TEMP_PACK_PATTERN = /^tmp_(?:pack|idx)_/;

export const sizeOfDir = (dir: string, except?: ReadonlySet<string>): number => {
  let total = 0;
  for (const entry of readdirSafe(dir)) {
    if (TEMP_PACK_PATTERN.test(entry.name)) continue;
    const path = join(dir, entry.name);
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      continue;
    }
    total += stat.blocks * 512;
    if (entry.isDirectory() && !entry.isSymbolicLink() && !except?.has(path)) {
      total += sizeOfDir(path, except);
    }
  }
  return total;
};

export const defaultScanDeps: ScanDeps = {
  listSessions: listAllSessions,
  statMtimeMs: statMtimeMsSafe,
  sizeOfDir,
};

/**
 * `dir -> latest lastInteractionAt` across every state file whose `repoPath` names it (§2.2),
 * by the directory's real path: a link can give a clone more than one name.
 */
const lastInteractionByDir = (sessions: SessionSummary[]): Map<string, number> => {
  const byDir = new Map<string, number>();
  for (const session of sessions) {
    if (!session.repoPath || !session.lastInteractionAt) continue;
    const at = Date.parse(session.lastInteractionAt);
    if (Number.isNaN(at)) continue;
    const current = byDir.get(session.repoPath);
    if (current === undefined || at > current) byDir.set(session.repoPath, at);
  }
  const byRealDir = new Map<string, number>();
  for (const [dir, at] of byDir) {
    const real = canonicalPath(dir);
    byRealDir.set(real, Math.max(at, byRealDir.get(real) ?? at));
  }
  return byRealDir;
};

/** A repository's names as an inventory row has them. */
const entryNames = ({
  host,
  owner,
  repo,
}: CloneId): Pick<RepoEntry, "host" | "owner" | "repo"> => ({
  owner,
  repo,
  ...(isDefaultHost(host) ? {} : { host }),
});

/**
 * Whether a place holds what is left of an eviction that was cut short. Something of that name
 * among the files of the reader's own clone is the reader's.
 */
const isLeftover = ({ dir, id }: ClonePlace): boolean =>
  EVICTING_LEFTOVER_PATTERN.test(id.repo) && !isInReadersClone(dir);

/** A directory inside such a leftover, which goes with it. */
const isInsideLeftover = ({ id }: ClonePlace): boolean => EVICTING_LEFTOVER_PATTERN.test(id.owner);

const isListedClone = (place: ClonePlace): boolean =>
  !isLeftover(place) && !isInsideLeftover(place) && isCloneSlot(place);

/** `repos`, with the `place` of each whose name another one has too. */
const withPlaces = (repos: RepoEntry[]): RepoEntry[] => {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const name of repos.map(repoNameOf)) {
    if (seen.has(name)) shared.add(name);
    seen.add(name);
  }
  return repos.map((entry) =>
    shared.has(repoNameOf(entry)) ? { ...entry, place: relative(cacheDir(), entry.dir) } : entry,
  );
};

/**
 * Every clone in the cache (`cloneLayout.ts` says which directory is one, and whose). Skips
 * symlinked slots (owned by the user's own clone, never purr's to reclaim) and `.evicting-*`
 * leftovers (mid-deletion or crash debris — never a candidate). A leftover's
 * bytes ARE counted into `totalBytes`, though: until `reapEvicting` catches
 * up with it, it's still real disk usage, and silently excluding it would
 * under-report the cache's actual size to the user.
 */
export const scanCache = (deps: ScanDeps = defaultScanDeps): Inventory => {
  const interactions = lastInteractionByDir(deps.listSessions());
  const places = placesOnDisk();
  const leftovers = places.filter(isLeftover);
  const slots = places.filter(isListedClone);
  // Each of these is measured by itself, so one that is inside another is not counted twice.
  const measured = new Set([...leftovers, ...slots].map(({ real }) => real));
  const repos = slots.flatMap(({ dir, id: names, real }): RepoEntry[] => {
    // Read first: what is measured below is then of this clone, or of a later one its id is not of.
    const id = folderId(dir);
    if (id === null) return [];
    const signals = [
      deps.statMtimeMs(join(dir, "FETCH_HEAD")),
      interactions.get(real) ?? null,
    ].filter((v): v is number => v !== null);
    return [
      {
        id,
        ...entryNames(names),
        dir,
        bytes: deps.sizeOfDir(real, measured),
        ...(containsOtherClone(dir) ? { holdsClone: true } : {}),
        lastUsedAt:
          signals.length > 0 ? Math.max(...signals) : (deps.statMtimeMs(dir) ?? Date.now()),
      },
    ];
  });
  const totalBytes =
    repos.reduce((sum, entry) => sum + entry.bytes, 0) +
    leftovers.reduce((sum, { real }) => sum + deps.sizeOfDir(real, measured), 0);
  return { repos: withPlaces(repos), totalBytes };
};

/**
 * The first clone on disk now whose id is one of `ids`. Null when no clone has one: they are made
 * up, or of clones that are gone or replaced. Measures nothing, and looks through the cache once.
 */
const cloneAmong = (ids: ReadonlySet<string>): { dir: string; clone: CloneId } | null => {
  const place = placesOnDisk().find((each) => {
    const id = isListedClone(each) ? folderId(each.dir) : null;
    return id !== null && ids.has(id);
  });
  return place ? { dir: place.dir, clone: place.id } : null;
};

/* ------------------------------------------------------------------ plan */

export type EvictReason = "idle" | "over-cap" | "all";
/**
 * `holds-clone`: another clone may be inside this one. It reaches the client only as text in
 * `GcPlanItem.reason`; its row in Settings says `evictable: "no"`, as for any other kept clone.
 */
export type KeepReason = "protected" | "grace" | "holds-clone" | "under-cap";

/** Whether a path is one that must not be deleted now. */
type Protection = (path: string) => boolean;

/**
 * Whether a path is one of `protectedDirs`, by any name. On a case-preserving-
 * but-insensitive filesystem (macOS's default APFS, Windows), two
 * differently-cased spellings of the same on-disk path are the SAME
 * directory, and a link can give a directory a second name anywhere. So both
 * the paths as given and where they really lead are compared, without case.
 * That can only make a candidate MORE protected than a naive check would,
 * never less — the safe direction for anything upstream of a deletion. Each of `protectedDirs` is
 * looked up on disk here, once, and the path when it is asked about: a run builds this once.
 */
const protectionBy = (protectedDirs: ReadonlySet<string>): Protection => {
  const namesOf = (path: string): string[] =>
    [path, canonicalPath(path)].map((name) => name.toLowerCase());
  const names = new Set([...protectedDirs].flatMap(namesOf));
  return (path) => names.size > 0 && namesOf(path).some((name) => names.has(name));
};

interface PlannedClone {
  /** `RepoEntry.id`. */
  id: string;
  dir: string;
  repo: string;
  /** `RepoEntry.place`. */
  place?: string;
  bytes: number;
}

export interface EvictionItem extends PlannedClone {
  reason: EvictReason;
}

export interface KeepItem extends PlannedClone {
  reason: KeepReason;
}

export interface Plan {
  evict: EvictionItem[];
  keep: KeepItem[];
}

const repoNameOf = (entry: Pick<RepoEntry, "host" | "owner" | "repo">): string =>
  entry.host ? `${entry.host}/${entry.owner}/${entry.repo}` : `${entry.owner}/${entry.repo}`;

/** The `place` of a clone that has one, and no such field for any other. */
const placeOf = ({ place }: { place?: string }): { place?: string } =>
  place === undefined ? {} : { place };

const plannedClone = (entry: RepoEntry): PlannedClone => ({
  id: entry.id,
  dir: entry.dir,
  repo: repoNameOf(entry),
  ...placeOf(entry),
  bytes: entry.bytes,
});

/**
 * Applies grace floor → idle TTL → size cap, in that order (§2.2). A
 * protected clone (a live or opening session holds it) is never a
 * candidate for either rule, nor is one that may hold another clone; a clone
 * inside the grace floor survives both rules regardless of policy.
 * `graceFloorMs` is a parameter (not always `GRACE_FLOOR_MS`) so
 * `purr gc --all` can bypass it explicitly (§3) while still consulting
 * `protectedDirs`.
 */
export const planEviction = (
  inventory: Inventory,
  policy: EvictionPolicy,
  protectedDirs: ReadonlySet<string>,
  now: number = Date.now(),
  graceFloorMs: number = GRACE_FLOOR_MS,
): Plan => {
  const isProtected = protectionBy(protectedDirs);
  const evict: EvictionItem[] = [];
  const decided = new Map<string, KeepReason>();
  const idleMs = policy.idleDays > 0 ? policy.idleDays * 24 * 60 * 60 * 1000 : Infinity;
  const eligible: RepoEntry[] = [];

  for (const entry of inventory.repos) {
    if (isProtected(entry.dir)) {
      decided.set(entry.dir, "protected");
    } else if (entry.holdsClone) {
      decided.set(entry.dir, "holds-clone");
    } else if (now - entry.lastUsedAt < graceFloorMs) {
      decided.set(entry.dir, "grace");
    } else {
      eligible.push(entry);
    }
  }

  const stillEligible: RepoEntry[] = [];
  for (const entry of eligible) {
    if (now - entry.lastUsedAt > idleMs) {
      evict.push({ ...plannedClone(entry), reason: "idle" });
    } else {
      stillEligible.push(entry);
    }
  }

  // Size cap: LRU among what idle TTL left, against the cache's ACTUAL
  // total disk usage (`inventory.totalBytes` — protected/grace entries
  // count toward it, they occupy real bytes, but can never be the ones
  // evicted to shrink it) minus whatever idle TTL already evicted above.
  // Deliberately `inventory.totalBytes`, NOT a re-sum of `inventory.repos`:
  // `scanCache` folds any `.evicting-*` crash leftover's bytes into
  // `totalBytes` too (it's real disk usage, `reapEvicting`'s own doc), and
  // a cap that ignored those could report "under the cap" while the cache
  // on disk actually isn't — a leftover `reapEvicting` keeps failing to
  // remove would otherwise let the cache grow past its nominal cap forever.
  const evictedDirs = new Set(evict.map((e) => e.dir));
  const idleEvictedBytes = evict.reduce((sum, e) => sum + e.bytes, 0);
  let totalBytes = inventory.totalBytes - idleEvictedBytes;
  const maxBytes = policy.maxBytes > 0 ? policy.maxBytes : Infinity;
  const capEvicted = new Set<string>();
  for (const entry of stillEligible.toSorted((a, b) => a.lastUsedAt - b.lastUsedAt)) {
    if (totalBytes <= maxBytes) break;
    evict.push({ ...plannedClone(entry), reason: "over-cap" });
    capEvicted.add(entry.dir);
    totalBytes -= entry.bytes;
  }

  const keep: KeepItem[] = [];
  for (const entry of inventory.repos) {
    if (evictedDirs.has(entry.dir) || capEvicted.has(entry.dir)) continue;
    keep.push({ ...plannedClone(entry), reason: decided.get(entry.dir) ?? "under-cap" });
  }

  return { evict, keep };
};

/**
 * `purr gc --all`: every clone neither protected nor holding another, regardless of idle time,
 * size cap, or the grace floor — the explicit escape hatch from the
 * recency-based cross-instance protection (§2.4/§3). A live/opening
 * session is still never a candidate. Labelled `"all"`, not `"idle"`: an
 * `--all` eviction isn't a verdict about idleness, and the report/UI must
 * not claim it was.
 */
export const planEvictionAll = (inventory: Inventory, protectedDirs: ReadonlySet<string>): Plan => {
  const isProtected = protectionBy(protectedDirs);
  const evict: EvictionItem[] = [];
  const keep: KeepItem[] = [];
  for (const entry of inventory.repos) {
    if (isProtected(entry.dir)) {
      keep.push({ ...plannedClone(entry), reason: "protected" });
    } else if (entry.holdsClone) {
      keep.push({ ...plannedClone(entry), reason: "holds-clone" });
    } else {
      evict.push({ ...plannedClone(entry), reason: "all" });
    }
  }
  return { evict, keep };
};

/* --------------------------------------------------------------- apply */

/** Thrown by `assertEvictable` — the one reason ANY deletion in this module is refused. */
export class NotEvictableError extends Error {}

/** The storage routes 503 with this when no janitor was wired in (see `StartServerOptions.storage`). */
export class StorageDisabledError extends Error {
  constructor() {
    super("storage lifecycle management is disabled for this server");
  }
}

/** Everything `assertEvictable` touches, injectable for the guard tests below. */
export interface AssertDeps {
  realpath: (path: string) => string;
  lstat: (path: string) => { isSymbolicLink(): boolean };
  isPurrBareClone?: (path: string) => boolean;
  isEmptyDir?: (path: string) => boolean;
}

const defaultAssertDeps: AssertDeps = {
  realpath: realpathSync,
  lstat: lstatSync,
  isPurrBareClone,
  isEmptyDir,
};

/** Everything `assertEvictable`'s state-dir containment check touches, injectable for tests. */
export interface AssertStateDeps {
  stateDir: () => string;
}

const defaultAssertStateDeps: AssertStateDeps = { stateDir };

/**
 * Whether `real` (already resolved) overlaps `stateDir()` in a way that
 * MUST always be refused, regardless of where the cache happens to live:
 * `real` equals the state dir, or `real` CONTAINS the state dir (deleting
 * `real` would delete the state dir with it — the pathological config
 * `PURR_STATE_DIR=$CACHE/repos/a/b/nested` pins this). This is deliberately
 * unconditional — unlike the "target is INSIDE the state dir" leg below,
 * there is no cache layout that makes deleting the state dir itself safe.
 */
const alwaysOverlapsStateDir = (real: string, stateReal: string): boolean => {
  if (real === stateReal) return true;
  const intoReal = relative(real, stateReal);
  return intoReal !== "" && !intoReal.startsWith("..");
};

/**
 * The full guard C6 pins, refined by N2: `real` equals or contains the
 * state dir (`alwaysOverlapsStateDir`, always refused — see its own doc),
 * OR `real` sits inside the state dir AND is NOT also inside one of the
 * clone roots (`hostStorage.ts#cloneRoots`).
 * The second leg needs that carve-out because `PURR_CACHE_DIR` nested
 * inside `PURR_STATE_DIR` (`PURR_CACHE_DIR=$STATE/cache`) is a supported,
 * if unusual, config: every real clone then lives INSIDE the state dir by
 * construction, and refusing all of them — the naive "inside stateDir ⇒
 * refuse" rule this replaces — would silently block eviction forever. The
 * actual invariant is narrower and still exactly what §2.5 needs: never
 * delete the state dir, and never delete anything under it that ISN'T
 * under a clone root.
 */
const overlapsStateDir = (
  real: string,
  stateDeps: AssertStateDeps,
  realpath: (path: string) => string,
): boolean => {
  let stateReal: string;
  try {
    stateReal = realpath(stateDeps.stateDir());
  } catch {
    return false; // the state dir doesn't exist yet — nothing to overlap
  }
  if (alwaysOverlapsStateDir(real, stateReal)) return true;
  const intoState = relative(stateReal, real);
  const insideState = intoState !== "" && !intoState.startsWith("..");
  return insideState && !isInsideCloneRoot(real);
};

/**
 * The ONE gate every eviction in this module goes through (§2.5): `path` must be a real,
 * non-symlink directory that is a repository's slot in the cache (`cloneLayout.ts` decides which
 * is, and no link may lead to it: a clone's users know it by its own path), holding purr's bare
 * clone or nothing. It must not be in `protectedDirs`, not be or hold the state dir, not be under
 * it outside the clone roots (`overlapsStateDir`), and not hold another clone. Throws
 * otherwise, BEFORE any rename: this is the invariant the "never touches a
 * precious file" test (test/storage.test.ts) pins. The answer is about this moment, so nothing
 * may be awaited between it and the rename. A run over many clones passes the `protectionBy` it
 * built once.
 */
export const assertEvictable = (
  path: string,
  protectedDirs: ReadonlySet<string> | Protection,
  deps: AssertDeps = defaultAssertDeps,
  stateDeps: AssertStateDeps = defaultAssertStateDeps,
): void => {
  const isProtected =
    typeof protectedDirs === "function" ? protectedDirs : protectionBy(protectedDirs);
  if (isProtected(path)) {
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
  try {
    real = deps.realpath(path);
  } catch {
    throw new NotEvictableError(`not evictable — does not exist: ${path}`);
  }
  if (overlapsStateDir(real, stateDeps, deps.realpath)) {
    throw new NotEvictableError(`not evictable — overlaps the state dir: ${path}`);
  }
  const id = cloneIdAt(path);
  if (!id || !isWhereItsPathSays(path) || !isCloneSlot({ dir: path, id })) {
    throw new NotEvictableError(`not evictable — not a repository's slot in the cache: ${path}`);
  }
  const checkBare = deps.isPurrBareClone ?? isPurrBareClone;
  const checkEmpty = deps.isEmptyDir ?? isEmptyDir;
  if (!checkBare(real) && !checkEmpty(real)) {
    throw new NotEvictableError(`not evictable — not a bare clone purr created: ${path}`);
  }
  if (containsOtherClone(path)) {
    throw new NotEvictableError(`not evictable — it may contain another clone: ${path}`);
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
  assertEvictable: (path: string, isProtected: Protection) => void;
  /** Whether the clone in `item.dir` is still the one that was planned. */
  isSameClone: (item: EvictionItem) => boolean;
  saveLastRun: (run: LastRun) => void;
  saveLastSweepAt: (at: string) => void;
}

const rmRecursive = (dir: string): void => {
  rmSync(dir, { recursive: true, force: true });
};

const defaultApplyDeps: ApplyDeps = {
  rename: renameSync,
  rm: rmRecursive,
  now: Date.now,
  assertEvictable,
  isSameClone: (item) => folderId(item.dir) === item.id,
  saveLastRun,
  saveLastSweepAt,
};

export interface ApplyResult {
  evicted: EvictionItem[];
  /** Items `assertEvictable`, the rename, or something else refused — the eviction attempt as a whole failed for THIS one. */
  failed: GcFailure[];
  freedBytes: number;
  dryRun: boolean;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Applies `plan.evict`, one item at a time, each fully isolated from the
 * others: a failing `assertEvictable` (a hand-built plan containing a
 * state-dir path, or a protected/vanished dir — the throw happens BEFORE
 * any rename), another clone in the planned one's place, or a failing rename
 * (permissions, a busy handle) lands that ONE item in `failed` and moves on
 * — it does not abort the rest of the plan, strand `lastRun` unwritten, or
 * propagate out of this function. A failing `rm` AFTER a successful rename is different: the item still
 * counts as evicted (its bytes are freed from purr's own accounting and
 * the directory is already gone from its old, live name — the `.evicting-*`
 * leftover is exactly the crash-recovery case `reapEvicting` exists for, not
 * a reportable failure).
 *
 * Renames to `<owner>/.evicting-<repo>-<uuid>` before removing (§2.4) —
 * never `rm`s the original name directly, so a racing `resolveRepoDir` sees
 * a missing directory (clone fresh) rather than a half-deleted one.
 *
 * `lastRun` in `storage.json` is written ONLY when something was actually
 * freed (never for an all-failed or empty plan — see `loadLastRun`'s own
 * doc for why); `lastSweepAt` is written on every completed (non-dry-run)
 * call regardless. `dryRun` returns the plan's own evict list untouched —
 * no rename, no `rm`, no write to `storage.json` at all — so the
 * filesystem stays byte-identical.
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
      failed: [],
      freedBytes: plan.evict.reduce((sum, item) => sum + item.bytes, 0),
      dryRun: true,
    };
  }
  const evicted: EvictionItem[] = [];
  const failed: GcFailure[] = [];
  let freedBytes = 0;
  const isProtected = protectionBy(protectedDirs);
  for (const item of plan.evict) {
    try {
      deps.assertEvictable(item.dir, isProtected);
      if (!deps.isSameClone(item)) {
        throw new NotEvictableError(`not evictable — another clone is there now: ${item.dir}`);
      }
      const staging = join(
        dirname(item.dir),
        `${EVICTING_PREFIX}${basename(item.dir)}-${randomUUID()}`,
      );
      deps.rename(item.dir, staging);
      // The rename committed: this item is evicted regardless of what
      // happens to `rm` next (see the doc above).
      evicted.push(item);
      freedBytes += item.bytes;
      try {
        deps.rm(staging);
      } catch {
        // Left for `reapEvicting` — not a reportable failure.
      }
    } catch (error) {
      failed.push({
        id: item.id,
        repo: item.repo,
        error: errorMessage(error),
        reason: "apply",
      });
    }
  }
  deps.saveLastSweepAt(new Date(deps.now()).toISOString());
  if (evicted.length > 0) {
    deps.saveLastRun({
      at: new Date(deps.now()).toISOString(),
      freedBytes,
      evicted: evicted.map((item) => item.repo),
    });
  }
  return { evicted, failed, freedBytes, dryRun: false };
};

/** Everything `reapEvicting` touches, injectable for tests. */
export interface ReapDeps {
  rm: (dir: string) => void;
}

const defaultReapDeps: ReapDeps = {
  rm: rmRecursive,
};

/**
 * Throws unless the leftover `dir` may be removed, by what `assertEvictable` asks of a clone. Only
 * its shape is not asked: the removal that was cut short may have begun with that. Its name alone
 * proves little, for an older purr renamed a clone without asking what was inside it, and a
 * repository can be named like one.
 */
const assertReapable = (dir: string, isProtected: Protection): void => {
  if (isProtected(dir)) throw new Error(`a live or opening session holds it: ${dir}`);
  if (overlapsStateDir(realpathSync(dir), defaultAssertStateDeps, realpathSync)) {
    throw new Error(`it overlaps the state dir: ${dir}`);
  }
  if (isReadersClone(dir)) throw new Error(`it is the reader's: ${dir}`);
  if (containsOtherClone(dir)) throw new Error(`it may contain another clone: ${dir}`);
};

/**
 * Removes any `.evicting-*` directory left behind by a crash mid-eviction
 * (§2.4) — `applyPlan` itself never leaves one under normal operation
 * (rename then `rm`, synchronously in sequence), but a process killed
 * between those two steps does. Best-effort: a directory another process
 * is concurrently reaping is simply skipped on the next call.
 *
 * Each leftover is isolated in its own try/catch, exactly like
 * `applyPlan`'s eviction items (N1): a `.evicting-*` dir this call can't
 * remove (permissions, still busy) is collected into the returned
 * `GcFailure[]` (`reason: "reap"`) and skipped, rather than throwing out of
 * the whole call and — since `gc()` calls this FIRST, before it plans
 * anything — blocking every OTHER repo's cleanup for as long as that one
 * leftover exists. `reason: "reap"` distinguishes it from an `"apply"`
 * failure: a leftover is already-evicted debris, not a live repo still
 * occupying its slot.
 *
 * A leftover `assertReapable` refuses is reported the same way and stays.
 */
export const reapEvicting = (
  protectedDirs: ReadonlySet<string>,
  deps: ReapDeps = defaultReapDeps,
): GcFailure[] => {
  const failed: GcFailure[] = [];
  const isProtected = protectionBy(protectedDirs);
  for (const { dir, id } of placesOnDisk().filter(isLeftover)) {
    try {
      assertReapable(dir, isProtected);
      deps.rm(dir);
    } catch (error) {
      failed.push({ repo: repoNameOf(entryNames(id)), error: errorMessage(error), reason: "reap" });
    }
  }
  return failed;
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

/**
 * Byte/file counts under the state dir, for Settings → Storage's "Review
 * state: N PRs · X KB — kept forever" line (design §5). Read-only, and
 * NEVER a decision input for a deletion — the janitor's one state-dir
 * deletion is `sweepOrphanViewedRecords`'s; this is display only. Local providers'
 * changes (`<stateDir>/@providers`) are not counted.
 */
export const scanState = (deps: ScanStateDeps = defaultScanStateDeps): StateStats => {
  let files = 0;
  let bytes = 0;
  let outboxFiles = 0;
  const root = deps.stateDir();
  const walk = (dir: string): void => {
    for (const entry of deps.readdir(dir)) {
      const path = join(dir, entry.name);
      // Local providers' changes are no GitHub PR's review state.
      if (dir === root && entry.name === PROVIDERS_DIR) continue;
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      bytes += deps.fileSize(path);
      if (entry.name.endsWith(OUTBOX_SUFFIX)) outboxFiles += 1;
      else if (isStateFileName(entry.name)) files += 1;
    }
  };
  walk(root);
  return { files, bytes, outboxFiles };
};

/**
 * Removes owed-Viewed records (`<pr>.viewed.json`, `viewedSync.ts`) whose PR state file is
 * gone: the user cleared that PR's progress, so there is no local decision left for the record
 * to protect. The janitor's only deletion under the state dir. A record is never removed for its
 * age: it keeps a local unmark from being re-imported from GitHub. Each removal holds the PR's
 * ownership lock (`prLock.ts`), the rule every record write follows; a PR another process owns
 * is left to it. Looks at the state dir and its per-host subdirectories only. Answers how many
 * records were removed.
 */
export const sweepOrphanViewedRecords = async (): Promise<number> => {
  const root = stateDir();
  const dirs = [
    root,
    ...readdirSafe(root)
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      // Local providers' changes keep no owed-Viewed records: Viewed sync is GitHub's alone.
      .filter((entry) => entry.name !== PROVIDERS_DIR)
      .map((entry) => join(root, entry.name)),
  ];
  let removed = 0;
  for (const dir of dirs) {
    for (const entry of readdirSafe(dir)) {
      const siblings = entry.isFile() ? siblingsOfViewedFile(dir, entry.name) : null;
      if (!siblings) continue;
      if (existsSync(siblings.state)) continue;
      try {
        const lock = await tryLock(siblings.lock);
        if (!lock) continue;
        try {
          // Checked again under the lock: an owner acquiring the PR writes its state file first.
          if (existsSync(siblings.state)) continue;
          rmSync(join(dir, entry.name), { force: true });
          removed += 1;
        } finally {
          lock.close();
        }
      } catch (error) {
        console.error(`purr: could not remove ${entry.name}: ${errorMessage(error)}`);
      }
    }
  }
  return removed;
};

/* ---------------------------------------------------------------- janitor */

export interface GcOptions {
  /** Report the plan without applying it. */
  dryRun?: boolean;
  idleDays?: number;
  maxBytes?: number;
  /** Bypasses idle/cap thresholds AND the grace floor entirely — `purr gc --all`. */
  all?: boolean;
  /**
   * The confirmed subset (`owner/repo` strings) from an earlier `dryRun`
   * call — Settings' "Clean up now" flow passes back exactly what it
   * showed the user. When present, ONLY these repos (intersected with
   * whatever the FRESH plan computed just now actually contains — never a
   * superset of it) are evicted; every other repo the fresh plan would
   * have evicted is kept instead. This is what stops "confirmed plan ≠
   * applied plan" drift between the dry-run round-trip and the real one:
   * a repo that newly became evictable in the gap is never swept in just
   * because the user confirmed a DIFFERENT list a moment earlier.
   *
   * OMITTED means the full plan: `purr gc`, the deferred at-start sweep,
   * and the post-clone cap-only hook all call `gc()`/`sweep()` with no
   * `repos` at all, and every repo the fresh plan finds evictable is
   * evicted — there is no confirmation step for any of those callers, by
   * design (§3: "no separate confirm step outside the UI").
   *
   * Two clones can have one name. A name doesn't say which of them was confirmed, so neither
   * goes; `cleanUp` takes ids.
   */
  repos?: string[];
}

/** A cleanup by the policy. One that removes says which clones may go. */
export type CleanUpOptions = { dryRun: true; ids?: string[] } | { dryRun: false; ids: string[] };

const toPlanItem = (item: PlannedClone & { reason: string }): GcPlanItem => ({
  id: item.id,
  repo: item.repo,
  ...placeOf(item),
  bytes: item.bytes,
  reason: item.reason,
});

const toGcResult = (
  evicted: EvictionItem[],
  kept: KeepItem[],
  failed: GcFailure[],
  freedBytes: number,
  dryRun: boolean,
): GcResult => ({
  dryRun,
  evicted: evicted.map(toPlanItem),
  kept: kept.map(toPlanItem),
  failed,
  freedBytes,
});

/**
 * Narrows `plan.evict` to the confirmed subset (C7's "confirmed ∩ fresh
 * plan"), moving every excluded-but-still-evictable item into `keep`
 * instead of silently dropping it — Settings' "N repos, M kept" reporting
 * (and a human re-reading the response) should be able to account for
 * every repo the fresh plan itself found evictable, confirmed or not.
 * `isConfirmed` is never used to ADD anything: an item the fresh plan does not
 * list is never evicted no matter what was confirmed.
 */
const restrictTo = (plan: Plan, isConfirmed: (item: EvictionItem) => boolean): Plan => {
  const evict: EvictionItem[] = [];
  const keep: KeepItem[] = [...plan.keep];
  for (const item of plan.evict) {
    if (isConfirmed(item)) evict.push(item);
    else keep.push({ ...item, reason: "under-cap" });
  }
  return { evict, keep };
};

/** `restrictTo` the clones named in `repos`, without one whose name another clone has too. */
const restrictToNames = (plan: Plan, repos: string[]): Plan => {
  const confirmed = new Set(repos);
  return restrictTo(plan, ({ repo, place }) => place === undefined && confirmed.has(repo));
};

/** `StoragePayload`, without what only the top layer knows: which servers purr serves. */
export type StoredClones = Omit<StoragePayload, "repos"> & {
  repos: Omit<StorageRepoStatus, "canDownload">[];
};

/**
 * Someone in this process who uses clones: a host's engine, by its open sessions and downloads, or
 * the AI conversations, by what they read.
 */
export interface StorageUser {
  /** The host, or "AI", by which a failure of this user is logged. */
  readonly host: string;
  /** Directories that must not be deleted now. Asked at plan time and again at delete time. */
  protectedDirs(): ReadonlySet<string>;
  /** The history state of a clone of this host; undefined when the clone is not this host's. */
  cloneState?(dir: string, id: CloneId): Promise<ClonePayload> | undefined;
}

/**
 * Composes `scanCache`/`planEviction`/`applyPlan` against what every `StorageUser` protects
 * (design §2.4) and `storage.json`'s policy — the one stateful object
 * `src/launch.ts#launchWeb` holds onto, constructs BEFORE anything that uses clones, and hands
 * to `startServer({ storage })`.
 *
 * That ordering is why the users aren't a constructor argument: each is added (`addUser`) once
 * it exists, before it can open or download its first clone. What they protect is read at CALL
 * time, never kept. With no user nothing is protected: exactly correct for a `purr gc` CLI
 * invocation, which never has a `SessionManager` at all (§6, "cannot see a running server's
 * open sessions"). A user that throws stops the run, and no clone is deleted: what it uses is
 * then unknown. `payload()` only shows, so it answers all the same, with no clone to delete,
 * and that answer is not cached.
 *
 * `payload()` is a 60s single-flight cache so a Settings-modal open and a
 * poll tick a moment later don't each re-`scanCache` the whole tree — of the
 * INVENTORY, which is what costs a tree walk. Every row's `history`/
 * `deepenPercent` is read from the `Deepener` on the way out instead (see
 * `withCloneState`): those change on a step boundary, a Download now, a Stop and
 * a completion, and serving them out of a time-based cache meant the Settings
 * row kept its `shallow` + Download button (and never armed its 2 s poll) for up
 * to a minute after the user clicked it.
 */
export interface StorageJanitor {
  /** Adds someone whose clones must be left alone; the answer removes that user again. */
  addUser: (user: StorageUser) => () => void;
  payload: () => Promise<StoredClones>;
  /**
   * Drops the cached inventory, so the next `payload()` re-walks the tree. The
   * `Deepener`'s `onTransition` hook: a completed download has just landed
   * hundreds of megabytes that `scanCache` measured before they existed, and a
   * started one has changed what its row's buttons should say.
   */
  invalidatePayload: () => void;
  setPolicy: (policy: StoragePolicy) => StoragePolicy;
  gc: (options?: GcOptions) => Promise<GcResult>;
  /**
   * Settings' "Clean up now": `gc` by the policy alone, of the clones with these ids. An id no
   * clone has removes nothing, and costs the others nothing.
   */
  cleanUp: (options: CleanUpOptions) => Promise<GcResult>;
  /**
   * Where the clone with this id is and whose it is, by a look at the disk now. The answer is about
   * this moment: act on it before anything is awaited. Null when no clone has it.
   */
  cloneById: (id: string) => { dir: string; clone: CloneId } | null;
  /** Fired by `resolveRepoDir`'s clone branch (design §3) — cap-only, fire-and-forget from the caller's perspective. */
  onCloneComplete: (dir: string) => Promise<void>;
  /** The full idle+cap sweep, for the deferred at-start `setTimeout` and a bare `purr gc`. */
  sweep: () => Promise<GcResult>;
  dispose: () => void;
}

export interface StorageJanitorOptions {
  now?: () => number;
  /** How long `payload()` may serve an already-computed inventory, ms. */
  payloadTtlMs?: number;
  scope: DisposerScope;
}

/**
 * How much history a clone seems to hold, by its own `shallow` file. Only for display, so unlike
 * everything that decides by it (`git.ts#isShallowRepository`) it starts no git, which would
 * cost a process per row and, in an empty slot, answer for a repository around the cache. A clone
 * that cannot be looked at counts as full: there is nothing to download into it.
 */
const historyLooksLike = (dir: string): StorageRepoStatus["history"] => {
  try {
    return statSync(join(dir, "shallow")).size > 0 ? "shallow" : "full";
  } catch {
    return "full";
  }
};

/**
 * The cached part of `StorageJanitor.payload()`: everything that needs a tree
 * walk or a file read. Rows carry their `dir` so the live pass
 * (`withCloneState`) can ask the `Deepener` about them on every read.
 */
interface CachedPayload {
  base: Omit<StoragePayload, "repos">;
  rows: {
    dir: string;
    clone: CloneId;
    row: Omit<StorageRepoStatus, "history" | "deepenPercent" | "canDownload">;
  }[];
}

export const createStorageJanitor = (options: StorageJanitorOptions): StorageJanitor => {
  const now = options.now ?? Date.now;
  const ttlMs = options.payloadTtlMs ?? 60_000;
  const scope = options.scope;
  const cache = createCache<string, CachedPayload>(
    {
      name: "storage-inventory",
      invalidation: {
        on: "never",
        why: "disk cache inventory scan",
      },
      okTtlMs: ttlMs,
      failureTtlMs: 0,
      maxEntries: 1,
    },
    { scope, now },
    (k) => k,
  );
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: who uses clones in this process
  const users = new Set<StorageUser>();

  const getProtectedDirs = (): ReadonlySet<string> =>
    new Set([...users].flatMap((user) => [...user.protectedDirs()]));

  /**
   * `getProtectedDirs` for showing what could go, never for deleting. Null when a user cannot say
   * what it uses: each that can't is logged.
   */
  const shownProtectedDirs = (): ReadonlySet<string> | null => {
    let known = true;
    const dirs = [...users].flatMap((user) => {
      try {
        return [...user.protectedDirs()];
      } catch (error) {
        known = false;
        console.error(`purr: which clones ${user.host} uses is not known: ${errorMessage(error)}`);
        return [];
      }
    });
    return known ? new Set(dirs) : null;
  };

  /**
   * The first user that knows this clone's host answers. One that fails is passed over, so it costs
   * the others nothing. With no others to ask the failure is the answer: a row can't say that its
   * history is unknown, and must not pass for a whole one. Null when none knows, or when the clone
   * is gone: a row is up to a minute old, and one that vanished must not cost the others.
   */
  const cloneStateOf = async (dir: string, id: CloneId): Promise<ClonePayload | null> => {
    const asked = [...users].filter((user) => user.cloneState !== undefined);
    for (const user of asked) {
      try {
        const state = user.cloneState?.(dir, id);
        if (state) return await state;
      } catch (error) {
        if (error instanceof RepoMissingError) return null;
        if (asked.length === 1) throw error;
        console.error(
          `purr: ${user.host} does not know the history of ${dir}: ${errorMessage(error)}`,
        );
      }
    }
    return null;
  };

  /**
   * The inventory as it is shown. While which clones are in use is not known, every one counts as
   * in use, and the answer is a failure's: given, and not kept.
   */
  const buildPayload = (): Classified<CachedPayload> => {
    const inventory = scanCache();
    const policy = loadPolicy();
    const known = shownProtectedDirs();
    const inUse = known ?? new Set(inventory.repos.map(({ dir }) => dir));
    const plan = planEviction(inventory, policy, inUse, now());
    const evictReason = new Map(plan.evict.map((item) => [item.dir, item.reason]));
    const keepReason = new Map(plan.keep.map((item) => [item.dir, item.reason]));
    const rows = inventory.repos.map((entry): CachedPayload["rows"][number] => {
      const host = entry.host ?? "github.com";
      return {
        dir: entry.dir,
        clone: { host, owner: entry.owner, repo: entry.repo },
        row: {
          id: entry.id,
          host,
          repo: repoNameOf(entry),
          ...placeOf(entry),
          bytes: entry.bytes,
          lastUsedAt: new Date(entry.lastUsedAt).toISOString(),
          protected: keepReason.get(entry.dir) === "protected",
          evictable: evictReason.get(entry.dir) ?? "no",
        },
      };
    });
    const value: CachedPayload = {
      base: {
        cacheDir: cacheDir(),
        stateDir: stateDir(),
        totalBytes: inventory.totalBytes,
        state: scanState(),
        policy,
        lastRun: loadLastRun(),
        lastSweepAt: loadLastSweepAt(),
      },
      rows,
    };
    return { kind: known === null ? "failure" : "ok", value };
  };

  /**
   * The live pass: the one part of this payload that a 60 s cache must not
   * flatten. Reading it here — rather than invalidating the cache from the job —
   * keeps the expensive `scanCache` cached while making every transition
   * (`ensure`, a step boundary, `cancel`, `finish`, `large`, a failure) visible
   * on the very next request, with no wiring between the two objects.
   *
   * Not free, but bounded: each row's answer comes from the `Deepener`'s own
   * short-lived (2 s) read cache — the same one that makes the clone route's 1 Hz
   * poll cheap — so a burst of reads costs one `is-shallow-repository` per clone,
   * not one per request. The tree walk stays on the cached side. A clone no user
   * answers for has no download, and its row says what a look at it does (`historyLooksLike`).
   */
  const withCloneState = async ({ base, rows }: CachedPayload): Promise<StoredClones> => {
    const repos: StoredClones["repos"] = [];
    for (const { dir, clone, row } of rows) {
      const state = await cloneStateOf(dir, clone);
      repos.push({
        ...row,
        history: state?.state ?? historyLooksLike(dir),
        deepenPercent: state?.progress?.percent ?? null,
      });
    }
    return { ...base, repos };
  };

  const invalidate = (): void => {
    cache.clear();
  };

  const payload = async (): Promise<StoredClones> => {
    const answer = await cache.get("", async () => buildPayload());
    return withCloneState(answer.value);
  };

  /**
   * Recomputes the protected set HERE, at apply time — never reuses the
   * one `gc()`/`onCloneComplete` snapshotted while building the plan a
   * moment earlier. A session can open (or close) in the gap between
   * "plan" and "apply", however short; this is what makes THAT window
   * safe, and it's also half of C7's "confirmed ∩ fresh plan, re-checking
   * protection at apply time" contract.
   */
  const runPlan = (plan: Plan, dryRun: boolean): GcResult => {
    const protectedDirs = getProtectedDirs();
    const result = applyPlan(plan, protectedDirs, { dryRun });
    if (!dryRun) invalidate();
    return toGcResult(result.evicted, plan.keep, result.failed, result.freedBytes, dryRun);
  };

  /** One run: `planOf` says what could go, by the inventory of this run. */
  const run = async (
    { dryRun, leavesLeftovers }: { dryRun: boolean; leavesLeftovers: boolean },
    planOf: (inventory: Inventory, protectedDirs: ReadonlySet<string>) => Plan,
  ): Promise<GcResult> => {
    // Asked first, so that a user that cannot answer now stops the run before it deletes anything.
    // One that answers here and throws below still saves every clone, but the leftovers of earlier
    // evictions, and Viewed records with no review state, may be gone by then.
    const inUse = getProtectedDirs();
    // Crash debris from a previous run, cleaned up before anything else so
    // a stray leftover never lingers just because nobody happened to call
    // this directly; a run that removes nothing leaves it. `reapEvicting`
    // isolates each leftover itself (N1) — an unreapable one (permissions, still busy) is reported in `failed`
    // below, not thrown, so it can never block planning/evicting every
    // OTHER repo in the cache.
    const reapFailed = leavesLeftovers ? [] : reapEvicting(inUse);
    if (!leavesLeftovers) await sweepOrphanViewedRecords();
    const inventory = scanCache();
    const result = runPlan(planOf(inventory, getProtectedDirs()), dryRun);
    return { ...result, failed: [...reapFailed, ...result.failed] };
  };

  const gc = (gcOptions: GcOptions = {}): Promise<GcResult> => {
    const dryRun = gcOptions.dryRun ?? false;
    return run({ dryRun, leavesLeftovers: dryRun }, (inventory, protectedDirs) => {
      const plan = gcOptions.all
        ? planEvictionAll(inventory, protectedDirs)
        : planEviction(
            inventory,
            {
              idleDays: gcOptions.idleDays ?? loadPolicy().idleDays,
              maxBytes: gcOptions.maxBytes ?? loadPolicy().maxBytes,
            },
            protectedDirs,
            now(),
          );
      return gcOptions.repos ? restrictToNames(plan, gcOptions.repos) : plan;
    });
  };

  const cleanUp = async ({ dryRun, ids }: CleanUpOptions): Promise<GcResult> => {
    // A selection that is no clone's removes nothing at all, so no leftovers either.
    const confirmed = ids && new Set(ids);
    const leavesLeftovers = dryRun || !confirmed || cloneAmong(confirmed) === null;
    return await run({ dryRun, leavesLeftovers }, (inventory, protectedDirs) => {
      const plan = planEviction(inventory, loadPolicy(), protectedDirs, now());
      return confirmed ? restrictTo(plan, ({ id }) => confirmed.has(id)) : plan;
    });
  };

  /**
   * `sweep()` must never reject (it is invoked from an unref'd `setTimeout`
   * with no `.catch` at the call site — `src/launch.ts#launchWeb`'s deferred
   * at-start sweep — and an unhandled rejection there takes the whole process down
   * with it, tens of milliseconds after the timer fires, with no chance for
   * the user to see why). Anything unexpected — a permissions error
   * `applyPlan` itself didn't already isolate per-item, a corrupt
   * `storage.json` write, `scanCache` hitting something `readdirSafe`
   * didn't — is caught, logged once to stderr, and reported as a fully
   * empty/failed sweep rather than propagating.
   */
  const sweep = async (): Promise<GcResult> => {
    try {
      return await gc();
    } catch (error) {
      console.error(`purr: storage sweep failed: ${errorMessage(error)}`);
      return { dryRun: false, evicted: [], kept: [], failed: [], freedBytes: 0 };
    }
  };

  return {
    addUser: (user) => {
      users.add(user);
      return () => void users.delete(user);
    },
    payload,
    invalidatePayload: invalidate,
    setPolicy: (policy) => {
      savePolicy(policy);
      invalidate();
      return policy;
    },
    gc,
    cleanUp,
    cloneById: (id) => {
      const found = cloneAmong(new Set([id]));
      // A listed row that is no longer there: the next listing must not show it again.
      if (!found) invalidate();
      return found;
    },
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
      const result = runPlan(plan, false);
      // Fire-and-forget from the CALLER's side (sessions.ts's own try/catch
      // around this hook — a failing sweep must never fail the open), but
      // NOT silent: each failed item is worth a line, same shape `sweep`'s
      // own top-level catch uses, so a `.evicting-*`/eviction failure here
      // is at least visible in the server's own log.
      for (const failure of result.failed) {
        console.error(`purr: storage cap sweep failed to remove ${failure.repo}: ${failure.error}`);
      }
    },
    sweep,
    dispose: () => {
      cache.dispose();
      scope.dispose();
    },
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
  const lines = result.evicted.map(
    (item) => `  ${verb} ${item.repo}  ${formatBytes(item.bytes)}  (${item.reason})`,
  );
  for (const failure of result.failed) {
    const what = failure.reason === "reap" ? "reap leftover" : "remove";
    lines.push(`  failed to ${what} ${failure.repo}: ${failure.error}`);
  }
  if (lines.length === 0) {
    return result.dryRun ? "Nothing would be removed." : "Nothing removed.";
  }
  if (!result.dryRun) {
    lines.push(`${result.evicted.length} removed, ${result.failed.length} failed.`);
  }
  lines.push(`${result.dryRun ? "Would free" : "Freed"} ${formatBytes(result.freedBytes)}.`);
  return lines.join("\n");
};
