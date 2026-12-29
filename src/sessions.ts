// Session-per-PR management: parsing PR refs, resolving which local clone to
// review from (cwd → saved session path → bare auto-clone cache), and caching
// one open Session per `owner/repo#number`.

import { existsSync, lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { currentProcessReview, processEpoch } from "./processStamps.ts";
import { publishCheckAnnotationsUpdated } from "./events.ts";
import { githubChangeRef } from "./providers/dispatch.ts";

import * as git from "./git.ts";
import type { GitHub } from "./github.ts";
import type { Connectivity } from "./connectivity.ts";
import type { ViewedSync } from "./viewedSync.ts";
import type { BaseChangeDeps } from "./baseChange.ts";
import { createScopeDeps, type ScopeDeps } from "./scopeResolver.ts";
import { canonicalPath } from "./canonicalPath.ts";
import { isInsideLocalNamespace } from "./providers/local/namespace.ts";
import {
  createPartitionedCache,
  createWeakOwnerMemo,
  ownerOf,
  type CacheAccount,
  type DisposerScope,
  type PartitionedCache,
} from "./cache.ts";
import * as review from "./review.ts";
import type { GitHubSession } from "./review.ts";
import * as store from "./state.ts";
import type { SessionSummary } from "./state.ts";
import { publishOn, type Ledger } from "./ledger.ts";
import type { HostOwners } from "./prOwners.ts";
import type {
  RestoredOutcome,
  UnrestorableReason,
  UnrestorableOutcome,
  NoFileOutcome,
  SessionLoadResult,
  SessionWriteContext,
} from "./sessionCache.ts";

export type {
  RestoredOutcome,
  UnrestorableReason,
  UnrestorableOutcome,
  NoFileOutcome,
  SessionLoadResult,
  SessionWriteContext,
};

export class LocalCopyGoneError extends Error {
  readonly code = "local-copy-gone" as const;
  readonly reason?: UnrestorableReason;

  constructor(reason?: UnrestorableReason, message = "purr's local copy of this PR is gone") {
    super(message);
    this.name = "LocalCopyGoneError";
    this.reason = reason;
  }
}

export interface GoneController {
  markGone(ref: PrRef): void;
  isGone(ref: PrRef): boolean;
  clear(ref: PrRef): void;
  clearAll(): void;
}

export const createGoneController = (): GoneController => {
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: deleted local copy references
  const gone = new Set<string>();
  return {
    markGone: (ref: PrRef) => {
      gone.add(legacyKey(ref));
    },
    isGone: (ref: PrRef) => {
      return gone.has(legacyKey(ref));
    },
    clear: (ref: PrRef) => {
      gone.delete(legacyKey(ref));
    },
    clearAll: () => {
      gone.clear();
    },
  };
};
import { purrGitConfig, gitAuth, normalizeCacheClone, verifyUrlUnchanged } from "./gitAuth.ts";
import {
  AccountChangedError,
  SignedOutError,
  isSamePrincipal,
  type Account,
  type Lease,
} from "./account/account.ts";
import { createReadCollector, recordReadIncomplete, withReadCollector } from "./readCollector.ts";
import type {
  CommitView,
  HistoryPolicy,
  ProviderCapabilities,
  RecentPr,
  ReviewPayload,
  WhitespaceMode,
} from "@purr/api-types";
import { isValidRepoSegment, parsePrRef, type PrRef as GithubPrRef } from "@purr/github-refs";

/** A PR ref inside the server: owner, repo and number (the wire's `PrRefPayload` is opaque). */
export type PrRef = GithubPrRef;

/**
 * GitHub names are case-insensitive, so refs canonicalize to lowercase; the
 * key (and the state filename derived from `owner/repo`) must never split by
 * case. `legacyKey` lowercases defensively in case a ref bypassed `makePrRef`.
 */
/** The review epoch is shared by all entries in this process. */
export const nextReviewEpoch = (): number => processEpoch;

/**
 * Re-exported from `@purr/github-refs`. Callers keep importing them from sessions.
 */
export { isValidRepoSegment, parsePrRef };

const makePrRef = (owner: string, repo: string, number: number): PrRef | null =>
  isValidRepoSegment(owner) && isValidRepoSegment(repo)
    ? { owner: owner.toLowerCase(), repo: repo.toLowerCase(), number }
    : null;

import {
  cloneDirFor,
  clonePlaces,
  containsOtherClone,
  isInReadersClone,
  isManagedCloneDir,
  repoGitDir,
  type CloneId,
} from "./cloneLayout.ts";
import { isPurrBareClone } from "./hostStorage.ts";
import { refuseDuringCooldown } from "./githubBudget.ts";
import { NO_CAPABILITIES } from "./providers/capabilities.ts";
import { githubRestoredChange } from "./providers/github/operations.ts";
import { withoutCursor } from "./providers/operations.ts";
import { narrowSavedReviewPayload } from "./providers/narrow.ts";
import { legacyKey } from "./providers/github/prKeys.ts";
export { cacheDir } from "./hostStorage.ts";

/**
 * Saved sessions count, not only open ones: the server restarts independently of
 * the browser, and pasting an image as the first action afterwards must not fail
 * merely because that PR's session hasn't been re-opened yet.
 */
export const isKnownAttachmentRepo = (
  repo: string,
  openRefs: readonly PrRef[],
  saved: readonly { repo: string }[],
): boolean => {
  const wanted = repo.toLowerCase();
  return (
    openRefs.some((ref) => `${ref.owner}/${ref.repo}`.toLowerCase() === wanted) ||
    saved.some((entry) => entry.repo.toLowerCase() === wanted)
  );
};

/** Whether `dir` is a real directory (not a symlink) that is empty. */
export const isEmptyDir = (dir: string): boolean => {
  try {
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    return readdirSync(dir).length === 0;
  } catch {
    return false;
  }
};

/**
 * Thrown when a cache slot exists but is not a bare clone purr owns, or its
 * remote origin is unknown. Mapped to HTTP 409 clone_unmanaged.
 */
export class UnmanagedCloneError extends Error {
  readonly code = "clone_unmanaged";
  constructor(dir: string, reason?: string) {
    super(reason ?? `${dir} is not a bare clone purr created`);
    this.name = "UnmanagedCloneError";
  }
}

/** Everything `resolveRepoDir` touches, injectable so tests need no git or gh. */
export interface ResolveDeps {
  cwd: () => string;
  remoteRepoOf: (dir: string, host: string) => string | null | Promise<string | null>;
  savedSessions: () => SessionSummary[];
  exists: (dir: string) => boolean;
  clone: (repo: string, dir: string) => void | Promise<void>;
  remove: (dir: string) => void;
  /**
   * Fires after `deps.clone` resolves, on the clone branch ONLY — never for
   * a cwd hit, a saved-session hit, or a healthy cache hit. This is the
   * storage janitor's cap-only sweep hook (design §3, "after a clone
   * completes"): the cache's total size can only grow at this one moment,
   * so this is the only place a size-cap sweep needs to fire from without
   * a timer. Fire-and-forget from the CALLER's point of view, per the
   * design: `resolveRepoDir` awaits it only so a test can assert ordering,
   * but wraps it in a try/catch that only logs (below) — a failing cap
   * sweep must never fail the open of the PR whose clone JUST landed
   * successfully. The clone is real; the sweep is best-effort housekeeping.
   */
  onCloneComplete?: (dir: string) => void | Promise<void>;
  isPurrBareClone?: (dir: string) => boolean;
  isEmptyDir?: (dir: string) => boolean;
  rmdir?: (dir: string) => void;
  github?: GitHub;
  /** The host `ref` is on: its cache clone lives under it. */
  host: string;
  account: CacheAccount;
  scope: DisposerScope;
}

const defaultResolveDeps: Omit<
  ResolveDeps,
  "clone" | "savedSessions" | "host" | "account" | "scope"
> = {
  cwd: () => process.cwd(),
  remoteRepoOf: git.remoteRepoOf,
  exists: existsSync,
  remove: (dir) => {
    rmSync(dir, { recursive: true, force: true });
  },
  rmdir: rmdirSync,
  isPurrBareClone,
  isEmptyDir,
};

/** GitHub owner/repo names are case-insensitive. */
const sameRepo = (a: string | null, b: string): boolean =>
  a !== null && a.toLowerCase() === b.toLowerCase();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * Picks the clone to review `ref` from, in priority order: the cwd when it is
 * a clone of that repo, a saved session's recorded clone that still checks
 * out, and finally the bare auto-clone cache (cloning on first use). Async
 * because that first clone can take minutes and must not block the server.
 */
export const resolveRepoDir = async (ref: PrRef, deps: ResolveDeps): Promise<string> => {
  const repo = `${ref.owner}/${ref.repo}`;
  const cwd = deps.cwd();
  if (sameRepo(await deps.remoteRepoOf(repoGitDir(cwd), deps.host), repo)) return cwd;
  for (const saved of deps.savedSessions()) {
    if (!sameRepo(saved.repo, repo) || !saved.repoPath) continue;
    if (
      deps.exists(saved.repoPath) &&
      sameRepo(await deps.remoteRepoOf(repoGitDir(saved.repoPath), deps.host), repo)
    ) {
      return saved.repoPath;
    }
  }
  const id: CloneId = { host: deps.host, owner: ref.owner, repo: ref.repo };
  return await cacheCloneAt(cloneDirFor(id), id, deps);
};

interface CacheCloneFlight {
  account: CacheAccount;
  generation: number;
  /** The directory the clone is in (`cacheCloneAt`). */
  promise: Promise<string>;
}

/**
 * The cache clones being checked or made, by directory. Two PRs of one repo
 * share a clone, and a clone being made has no remote yet: a second open
 * that looked then would take it for a broken one and delete it.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: directory-wide clone in-flight flights
const cacheClones = new Map<string, CacheCloneFlight>();

/**
 * Makes sure `id`'s clone is at `dir` (`cloneDirFor`'s answer) and answers the directory it is
 * in: `dir`, or the repository's separate place when `dir` holds an unusable clone with another
 * inside it, or when a new clone there could nest with another.
 */
export const cacheCloneAt = (dir: string, id: CloneId, deps: ResolveDeps): Promise<string> => {
  const repo = `${id.owner}/${id.repo}`;
  const account = deps.account;
  const curGen = account.generation();
  const running = cacheClones.get(dir);
  if (running) {
    if (running.account === account && running.generation === curGen) {
      return running.promise;
    }
    // A clone is currently running under a different account or an older generation:
    // wait for it to finish (ignoring its outcome), then re-check/clone exclusively under our own account/generation.
    return running.promise.catch(() => {}).then(() => cacheCloneAt(dir, id, deps));
  }
  // Where the slot really leads: refused before anything is removed or made there when a
  // link takes it into a local provider's storage. The clone is made at this canonical path.
  const destination = (): string => {
    const target = canonicalPath(dir);
    if (isInsideLocalNamespace(target)) {
      throw new UnmanagedCloneError(
        dir,
        `${dir} leads into a local provider's storage — refusing to remove or clone there`,
      );
    }
    return target;
  };
  const { separate } = clonePlaces(id);
  const work = (async () => {
    if (deps.exists(dir)) {
      const checkEmpty = deps.isEmptyDir ?? isEmptyDir;
      let slotIsEmpty = checkEmpty(dir);
      if (slotIsEmpty) {
        try {
          // Non-recursive: if another process started cloning into the slot
          // in between, rmdir fails with ENOTEMPTY instead of deleting its files.
          const doRmdir = deps.rmdir ?? rmdirSync;
          destination();
          doRmdir(dir);
        } catch (error) {
          if (isRecord(error) && error.code === "ENOENT") {
            // Another process removed the empty slot in between; treat
            // like a successful removal so slot stays empty/absent.
          } else if (isRecord(error) && error.code === "ENOTEMPTY") {
            slotIsEmpty = false;
          } else {
            throw error;
          }
        }
      }
      if (!slotIsEmpty) {
        const checkBare = deps.isPurrBareClone ?? isPurrBareClone;
        if (!checkBare(dir)) {
          throw new UnmanagedCloneError(
            dir,
            `${dir} is not a bare clone purr created — refusing to overwrite`,
          );
        }
        const remote = await deps.remoteRepoOf(repoGitDir(dir), id.host);
        if (sameRepo(remote, repo)) return dir;
        if (remote === null) {
          throw new UnmanagedCloneError(
            dir,
            `remote origin of ${dir} could not be determined — refusing to overwrite`,
          );
        }
        // A purr bare clone whose origin is definitely a different GitHub repo; replace it,
        // unless another clone is inside, or it is among the reader's files after all. Asked here,
        // with nothing awaited before the removal.
        destination();
        if (isInReadersClone(dir) || containsOtherClone(dir)) {
          // Only a link in the cache, or a clone the reader made in `_clones`, can bring the
          // separate place here; it has no other to go to.
          if (dir === separate) {
            throw new UnmanagedCloneError(
              dir,
              `${dir} may contain another clone — refusing to overwrite`,
            );
          }
          return await cacheCloneAt(separate, id, deps);
        }
        deps.remove(dir);
      }
    }
    // `dir` may have been chosen for the clone that was there, and nothing is there now. Where a
    // new one goes is asked again: made in a place that can nest, it could end up inside another.
    if (dir !== separate && cloneDirFor(id) === separate) {
      return await cacheCloneAt(separate, id, deps);
    }
    const clone = deps.clone;
    if (!clone) throw new Error("resolveRepoDir requires a clone function");
    await clone(repo, destination());
    try {
      await deps.onCloneComplete?.(dir);
    } catch (error) {
      // The open must succeed regardless (see the field's own doc): a
      // failing cap-only sweep is never allowed to fail the PR whose clone
      // just landed. Best-effort logging only.
      console.error(
        `purr: post-clone sweep failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return dir;
  })().finally(() => {
    if (cacheClones.get(dir)?.promise === work) {
      cacheClones.delete(dir);
    }
  });
  cacheClones.set(dir, { account, generation: curGen, promise: work });
  return work;
};

export type ViewerRefreshOutcome = "published" | "stale" | "failed";

/** One open PR: the session plus its memoized (git-spawn-heavy) commit views. */
export interface SessionEntry {
  session: GitHubSession;
  commitViews: (mode: WhitespaceMode) => Promise<CommitView[]>;
  reviewPayload?: ReviewPayload;
  reviewPayloadStale?: boolean;
  viewerStale?: boolean;
  reviewStaleGen: number;
  /**
   * The epoch names the process. The per-PR sequence is allocated at read
   * or acknowledgement time; this entry tracks the last answer it adopted.
   */
  reviewEpoch: number;
  reviewAdoptedSeq: number;
  /**
   * The acknowledgement of the latest write queued to the PR's outbox. A review answer that
   * merges the outbox includes every write queued at or before it (`ReviewPayload.outboxStamp`).
   */
  outboxAck?: { epoch: number; revision: number };
  viewerRefresh?: {
    generation: number;
    entry: SessionEntry;
    promise: Promise<ViewerRefreshOutcome>;
  };
  lastViewerRefreshAttemptAt?: number;
  lastViewerRefreshGeneration?: number;
}

export interface RebuildOptions {
  /** The change to build from instead of reading it: the serving session's, extended. */
  located?: review.LocatedChange;
  /** Keep the serving session's snapshot id; honoured only together with `located`. */
  keepSnapshotId?: boolean;
}

export interface SessionManager {
  /**
   * Opens (or returns the cached) session for `ref`, built with `bound`: the deps of the
   * identity the caller resolved for `ref`, once. Required by a manager with `stillBound`
   * (the server's); a manager built without the server opens with its fixed deps.
   */
  open: (ref: PrRef, bound?: BoundDeps) => Promise<SessionEntry>;
  /**
   * Rebuilds `ref`'s session from scratch WITHOUT evicting the cached one
   * first: the new session is built entirely off to the side and only swaps
   * in on success. A failed rebuild (gh/git unreachable — the refresh-while-
   * offline case) rejects but leaves the previously cached session serving
   * every other route, instead of stranding the PR behind a session that can
   * no longer be built. Invalidate-then-open would race that exact window.
   */
  rebuild: (ref: PrRef, options?: RebuildOptions & { bound?: BoundDeps }) => Promise<SessionEntry>;
  /** Drops the cached session so the next `open` rebuilds it from scratch. */
  invalidate: (ref: PrRef) => void;
  /**
   * Forgets the in-memory session only (the PR was released: spec §2.5), so
   * the next `open` acquires the PR again; the disk session cache stays.
   */
  drop: (ref: PrRef) => void;
  /** Resets only the memoized commit views (after a reviewed-state change). */
  invalidateViews: (ref: PrRef) => void;
  /** Refs with a live or opening session, in insertion order. */
  openRefs: () => PrRef[];
  /** Real filesystem directories of all currently open sessions. */
  openDirs?: () => string[];
  /** Peek the currently open session for `ref`, if already loaded. */
  peek: (ref: PrRef) => GitHubSession | undefined;
  /** Peek the currently open session entry for `ref`, if already loaded. */
  peekEntry: (ref: PrRef) => SessionEntry | undefined;
  /** Mark that the local copy of this PR is gone */
  markGone: (ref: PrRef) => void;
  /** Check if the local copy of this PR has been marked gone */
  isGone: (ref: PrRef) => boolean;
  /** Retries draining remaining PR commit pages after a prior page failure. */
  retryCommitsDrain: (ref: PrRef) => Promise<void>;
  /** Retries draining remaining per-commit check pages after a prior page failure. */
  retryCommitChecksDrain: (ref: PrRef) => Promise<void>;
  /** Subscribes to session evictions (`drop`, `invalidate`, `markGone`); returns unsubscribe. */
  onDrop: (listener: (ref: PrRef) => void) => () => void;
}

/**
 * The cache directories that must never be evicted right now: both places the
 * clone of every ref `openRefs()` reports can be, which — per that method's
 * own contract — covers a session mid-`gh repo clone` too (single-flighted
 * in `SessionManager.open`), so a clone is protected from the moment its
 * open was REQUESTED, before any bytes land. `sessions.ts#storage.ts §2.4`.
 */
export const protectedCacheDirs = (
  manager: SessionManager,
  host: string,
  /**
   * Dirs with a deepen job in flight (`Deepener.activeDirs()`), unioned in.
   * A parameter rather than an import so this leaf never depends on the job:
   * every step rewrites `FETCH_HEAD` too, so the 24h grace floor already
   * protects a deepening clone from ANOTHER process's sweep — this covers
   * THIS process's own, which can see its jobs.
   */
  activeDeepenDirs: ReadonlySet<string> = new Set(),
): Set<string> =>
  new Set([
    ...manager
      .openRefs()
      .flatMap(({ owner, repo }) => Object.values(clonePlaces({ host, owner, repo }))),
    ...activeDeepenDirs,
  ]);

/** Everything `createOpenFn` needs beyond the defaults. */
export interface OpenFnOptions {
  /** The storage janitor's cap-only sweep, for the branch where bytes actually land. */
  onCloneComplete?: (dir: string) => void | Promise<void>;
  /**
   * Present ⇒ the shallow fast path exists at all. Structurally typed (rather
   * than `Deepener`) so this leaf never imports the job: `src/deepen.ts`
   * imports `src/storage.ts`, which imports this module.
   */
  deepen?: {
    /** `github`: the client the job fetches through, the session's identity's. */
    ensure: (
      dir: string,
      repo: string,
      options?: { consented?: boolean; github?: GitHub },
    ) => Promise<unknown>;
    /**
     * Whether that clone's job is in its finishing `--unshallow` — the one wait
     * a foreground fetch must not sit through unbounded (design §3.4.3, and
     * `review.LANE_WAIT_MS`'s own doc).
     */
    finishing: (dir: string) => boolean;
  };
  /**
   * Read at CALL time, once per open, so a policy change in Settings takes
   * effect on the very next open with nothing to invalidate.
   */
  historyPolicy?: () => HistoryPolicy;
  /**
   * The url `initCacheClone` writes into a new cache clone's
   * `remote.origin.url`. Defaults to `https://<host>/<repo>.git`; overridden
   * by route tests, which point it at a filesystem remote so the fast path can
   * be exercised end to end with no network.
   */
  cloneRemoteUrl?: (repo: string) => string;
  account?: Account;
  github?: GitHub;
  connectivity?: Connectivity;
  viewedSync?: ViewedSync;
  baseChangeDeps?: BaseChangeDeps;
  scopeDeps?: ScopeDeps;
  scope?: DisposerScope;
  reviewDeps?: Omit<review.ReviewDeps, "capabilities">;
  /** What the provider supports: every session is built with its host's column. */
  capabilities: ProviderCapabilities;
}

/** What a session's bound identity supplies to its build (spec §5). */
export interface BoundDeps {
  account: Account;
  github: GitHub;
  viewedSync: ViewedSync;
  baseChangeDeps: BaseChangeDeps;
  scopeDeps: ScopeDeps;
  /** The server's "you" set (`review.ReviewDeps.youLogins`), the same for every identity. */
  youLogins: review.ReviewDeps["youLogins"];
  /** `review.ReviewDeps.logPrefix`, the same for every identity. */
  logPrefix?: review.ReviewDeps["logPrefix"];
  /** Whether automatic local-draft migration may run for `ref` during open. */
  canMigrateLocalDrafts?: (ref: PrRef) => boolean;
  /**
   * Whether this identity still serves `ref` (`review.ReviewDeps.stillBound`). The session
   * manager sets it from its own `stillBound` on every build it runs.
   */
  stillBound?: (ref: PrRef) => boolean;
  /** GitHub's current head for `ref` (`review.ReviewDeps.currentHeadOid`). */
  currentHeadOid?: (ref: PrRef) => Promise<string>;
  /** What the provider supports (`review.ReviewDeps.capabilities`). */
  capabilities: ProviderCapabilities;
}

/**
 * Builds the `openFn` a `SessionManager` uses to build a session: which clone
 * to review from, how to CREATE that clone when it doesn't exist yet, and
 * whether to start downloading the rest of its history afterwards.
 *
 * `createOpenFn({ github, connectivity })` without deepen is the eager behaviour — a
 * full `git clone --bare`, no job, no policy read — which is what
 * every server started without a `Deepener` gets.
 */
export const createOpenFn =
  ({
    onCloneComplete,
    deepen,
    historyPolicy,
    cloneRemoteUrl,
    account: explicitAccount,
    github: explicitGithub,
    connectivity: explicitConnectivity,
    viewedSync: explicitViewedSync,
    baseChangeDeps: explicitBaseChangeDeps,
    scopeDeps: explicitScopeDeps,
    scope: explicitScope,
    reviewDeps: explicitReviewDeps,
    capabilities,
  }: OpenFnOptions) =>
  async (
    ref: PrRef,
    ledger: Ledger,
    previous?: GitHubSession,
    options?: RebuildOptions,
    /** The identity the caller resolved for `ref`: overrides the fixed deps above. */
    bound?: BoundDeps,
  ): Promise<GitHubSession> => {
    const github = bound?.github ?? explicitGithub;
    const viewedSync = bound?.viewedSync ?? explicitViewedSync;
    const baseChangeDeps = bound?.baseChangeDeps ?? explicitBaseChangeDeps;
    const givenScopeDeps = bound?.scopeDeps ?? explicitScopeDeps;
    const reviewDeps: review.ReviewDeps = {
      ...explicitReviewDeps,
      // A build with neither a bound identity nor explicit deps runs without the server: one
      // identity, so no "you" set. Every server open names its identity (`refuseUnbound`).
      youLogins: bound?.youLogins ?? explicitReviewDeps?.youLogins ?? (() => undefined),
      ...(github ? { github } : {}),
      ...(explicitConnectivity ? { connectivity: explicitConnectivity } : {}),
      ...(viewedSync ? { viewedSync } : {}),
      ...(baseChangeDeps ? { baseChangeDeps } : {}),
      ...(explicitScope ? { scope: explicitScope } : {}),
      ...(givenScopeDeps ? { scopeDeps: givenScopeDeps } : {}),
      ...(bound ? { account: bound.account } : {}),
      ...(bound?.logPrefix ? { logPrefix: bound.logPrefix } : {}),
      ...(bound?.canMigrateLocalDrafts
        ? { canMigrateLocalDrafts: () => bound.canMigrateLocalDrafts!(ref) }
        : {}),
      ...(bound?.stillBound ? { stillBound: () => bound.stillBound!(ref) } : {}),
      ...(bound?.currentHeadOid ? { currentHeadOid: () => bound.currentHeadOid!(ref) } : {}),
      capabilities,
    };
    // No `Deepener` ⇒ no shallow path at all, whatever `storage.json` says:
    // a shallow clone nothing can ever deepen would be a downgrade, not a
    // feature.
    const gh = reviewDeps.github ?? explicitGithub;
    const acct = bound?.account ?? explicitAccount ?? gh?.account;
    const ownerScope = explicitScope ?? reviewDeps.scope ?? gh?.scope;
    if (!ownerScope) throw new Error("openFn requires an owner scope");
    if (!acct) throw new Error("openFn requires an account in deps");
    const buildGeneration = acct.generation();
    const host = acct.host().host;
    if (!gh) throw new Error("openFn requires github in deps");

    // Where the change is now, read first: the clone, the fetch and every read and write below
    // follow this location, never the one `ref` asked for (a repository may have moved).
    const located =
      options?.located ??
      (await review.locateChange(gh, `${ref.owner}/${ref.repo}`, ref.number, {
        ...(previous ? { expectedPrId: previous.pr.id } : {}),
        capabilities,
      }));
    const repo = located.repo;
    const [owner = "", name = ""] = repo.split("/");
    const at: PrRef = { owner, repo: name, number: located.opened.pr.number };

    const policy: HistoryPolicy = deepen ? (historyPolicy?.() ?? "after-open") : "eager";
    const eager = policy === "eager";
    const cloneUrl = (cloneRepo: string): string =>
      cloneRemoteUrl?.(cloneRepo) ?? git.remoteUrlFor(cloneRepo, host);
    const eagerClone = async (cloneRepo: string, cloneDir: string): Promise<void> => {
      if (!gh) throw new Error("eager clone requires github");
      const canonicalUrl = cloneUrl(cloneRepo);
      let lease: Lease | null = null;
      try {
        lease = await gh.account.lease();
      } catch {
        lease = null;
      }
      const runner = git.defaultGitRunner;
      const configPath = await purrGitConfig({ git: runner, scope: ownerScope });
      const auth = gitAuth(lease, canonicalUrl, configPath);
      // The URL check and the clone both start in GitHub's own directory, and the clone's
      // destination is absolute: the launch's git policy follows the cache, never the
      // process's working directory.
      const root = git.githubGitDir();
      const unchanged = await verifyUrlUnchanged(canonicalUrl, {
        cwd: root,
        env: auth.env,
        args: auth.args,
      });
      const finalAuth = unchanged ? auth : gitAuth(null, canonicalUrl, configPath);
      const cloneArgs = [...finalAuth.args, "clone", "--bare", canonicalUrl, resolve(cloneDir)];
      const authRunner = git.createAuthGitRunner({
        account: gh.account,
        lease: unchanged ? lease : null,
        env: finalAuth.env,
        cwd: root,
      });
      await authRunner.run(cloneArgs);
    };

    const dir = await resolveRepoDir(at, {
      ...defaultResolveDeps,
      host,
      account: acct,
      scope: ownerScope,
      savedSessions: () => store.listSessions(host),
      // The fast phase: an empty bare repo (milliseconds) that
      // `fetchPullRequest` then fills with just this PR's commits, instead of
      // the whole repository up front.
      clone: eager
        ? eagerClone
        : (cloneRepo, cloneDir) => git.initCacheClone(cloneRepo, cloneDir, cloneUrl(cloneRepo)),
      // The cap-only sweep exists for the moment bytes land. Under the shallow
      // path that is when the DEEPEN JOB finishes, not here — an `init` writes
      // a config file and nothing else.
      ...(eager && onCloneComplete ? { onCloneComplete } : {}),
    });
    // Ownership is decided on the path as selected; git runs at `repoGitDir`'s.
    const managed = isManagedCloneDir(dir);
    if (managed) {
      await normalizeCacheClone(dir, host, repo);
    }
    const session = await review.openSessionFor({
      repo,
      number: at.number,
      dir: repoGitDir(dir),
      managed,
      ledger,
      deps: reviewDeps,
      capabilities,
      // Read at WAIT time, inside the queue: a step that is running when this
      // fetch arrives is waited out however long it takes, and only the
      // finishing `--unshallow` — which has no next step to wait for — turns
      // into `clone_busy`.
      ...(deepen ? { laneBusyWhen: () => deepen.finishing(dir) } : {}),
      located,
      ...(previous ? { previous } : {}),
      ...(options?.located && options.keepSnapshotId ? { keepSnapshotId: true } : {}),
    });
    // Drafts saved by a pre-native-reviews purr become a GitHub pending
    // review on first open; failure keeps them local and never fails the open.
    await review.migrateLocalDrafts(session, reviewDeps);
    // The "since my last review" anchor, per-commit checks rollup, and GitHub
    // Viewed states each ride their own GraphQL call, independent of each
    // other — run together rather than sequentially, so a session build/refresh
    // pays for the slower of the calls, not their sum.
    const { scope, account } = ownerOf(session);
    const scopeDeps =
      reviewDeps.scopeDeps ??
      createScopeDeps({
        connectivity: reviewDeps.connectivity,
        account,
        scope,
      });
    const genBeforeRead = session.account.generation();
    const curState = session.account.state();
    const curPrincipal = curState.kind === "signed-in" ? curState.principal : null;
    const samePrincipal =
      !!previous &&
      isSamePrincipal(previous.principal, curPrincipal) &&
      previous.accountGeneration === buildGeneration &&
      session.account.generation() === buildGeneration &&
      genBeforeRead === buildGeneration;
    // A rebuild for the same principal reuses the previous complete map unless the previous one was still paging, in which case it reads first page + background drain again.
    const reuseCommitChecks = samePrincipal && !previous.commitChecksPaging;
    const warmFn = reviewDeps.warmMergeCommits ?? review.warmMergeCommits;
    await Promise.all([
      warmFn(session, scopeDeps),
      review.attachLastReview(
        session,
        samePrincipal ? previous?.lastReview : undefined,
        samePrincipal ? previous?.viewerLogin : undefined,
        samePrincipal ? previous?.reviewCommits : undefined,
        samePrincipal ? previous?.reviewCommitsBefore : undefined,
        scopeDeps,
        { lookup: !samePrincipal, reviewDeps },
      ),
      ...(reuseCommitChecks
        ? []
        : [
            review.attachCommitChecks(
              session,
              previous?.commitChecks,
              reviewDeps,
              previous?.commitChecksGeneration,
            ),
          ]),
    ]);
    if (samePrincipal && session.account.generation() !== buildGeneration) {
      await Promise.all([
        review.attachLastReview(session, undefined, undefined, undefined, undefined, scopeDeps, {
          lookup: true,
          reviewDeps,
        }),
        ...(reuseCommitChecks ? [review.attachCommitChecks(session, undefined, reviewDeps)] : []),
      ]);
    } else if (reuseCommitChecks) {
      session.commitChecks = previous.commitChecks;
      session.commitChecksGeneration = previous.commitChecksGeneration;
    }
    session.sideReadsDeferred = samePrincipal && session.account.generation() === buildGeneration;
    session.accountGeneration = buildGeneration;
    // The `after-open` trigger, fired HERE — after every git spawn the build
    // needs has run and the session is about to be served — so the first
    // step's lock never delays the open and its network use starts only once
    // the first paint's data is out. `ensure` is idempotent: it returns the
    // already-running job on the second PR of the same repo. Not awaited — the
    // open never waits on the download — but a failure to start is logged,
    // never an unhandled rejection.
    if (
      deepen &&
      policy === "after-open" &&
      session.clone?.managed &&
      session.clone.history === "shallow"
    ) {
      // Fetched as the identity the session was built for (spec §8.3).
      deepen.ensure(session.dir, repo, gh ? { github: gh } : {}).catch((error: unknown) => {
        console.error(
          `purr: starting the history download failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    return session;
  };

interface ManagedEntry {
  entry: SessionEntry;
  resetViews: () => void;
}

interface OpenRecord {
  ref: PrRef;
  /** The identity the session is built as; absent for a manager's fixed deps. */
  bound?: BoundDeps;
  promise: Promise<ManagedEntry>;
  /** Set once `promise` resolves, for the synchronous invalidateViews. */
  managed?: ManagedEntry;
}

export type CommitViewsCache = PartitionedCache<
  GitHubSession,
  string,
  { views: CommitView[]; complete: boolean }
>;

const build = (
  session: GitHubSession,
  commitViewsCache: CommitViewsCache,
  reviewPayload?: ReviewPayload,
  reviewPayloadStale?: boolean,
  viewerStale?: boolean,
): ManagedEntry => {
  const adopted = reviewPayload && currentProcessReview(reviewPayload);
  return {
    entry: {
      session,
      commitViews: async (mode: WhitespaceMode): Promise<CommitView[]> => {
        const key = `${mode}:${session.ledger.revision}`;
        const answer = await commitViewsCache.get(session, key, async () => {
          const collector = createReadCollector();
          const views = await withReadCollector(collector, () => review.commitViews(session, mode));
          const complete = !collector.incomplete;
          if (!complete) {
            return { kind: "failure", value: { views, complete } };
          }
          return { kind: "ok", value: { views, complete } };
        });
        if (!answer.value.complete) recordReadIncomplete();
        return answer.value.views;
      },
      ...(adopted ? { reviewPayload: adopted } : {}),
      ...(reviewPayloadStale !== undefined ? { reviewPayloadStale } : {}),
      ...(viewerStale !== undefined ? { viewerStale } : {}),
      reviewStaleGen: reviewPayloadStale ? 1 : 0,
      reviewEpoch: nextReviewEpoch(),
      reviewAdoptedSeq: adopted?.stamp?.revision ?? 0,
    },
    resetViews: () => {
      commitViewsCache.delete(session);
    },
  };
};

export interface SessionCacheOps {
  /** Restores a session for `ref` on its acquired ledger, whose state it must serve. */
  load?: (
    ref: PrRef,
    ledger: Ledger,
    account?: Account,
  ) => SessionLoadResult | Promise<SessionLoadResult>;
  save?: (ref: PrRef, session: GitHubSession, context: SessionWriteContext) => unknown;
  delete?: (ref: PrRef) => void | Promise<void>;
}

/** A session must serve its ledger's state: anything else was loaded before the lock. */
const owned = (session: GitHubSession, ledger: Ledger): GitHubSession => {
  if (session.ledger !== ledger || session.state !== ledger.state) {
    throw new Error(`a session for ${ledger.name} was built on another ledger`);
  }
  return session;
};

const identityKey = (k: string): string => k;

const scopeOf = (deps: review.ReviewDeps | undefined): DisposerScope => {
  const scope = deps?.scope ?? deps?.github?.scope;
  if (!scope) {
    throw new Error(
      "createSessionManager requires an owner scope in reviewDeps (reviewDeps.scope or reviewDeps.github.scope)",
    );
  }
  return scope;
};

export interface SessionManagerOptions {
  /**
   * Whether `account` still serves `ref` (the server: its binding's account). Present, every
   * open and rebuild names the identity it builds as; a caller whose identity no longer
   * serves the PR is refused before it touches an entry, and a build that finishes after
   * the binding moved installs nothing.
   */
  stillBound?: (ref: PrRef, account: Account) => boolean;
  /**
   * A current open drops `session`, another account's settled session of `ref`, before it
   * builds: the server drops what that account kept for the PR (its viewer slice and the
   * PR's per-PR controllers), as an explicit rebind does.
   */
  onSuperseded?: (ref: PrRef, session: GitHubSession) => void;
  /** The PR as a log line names it (default: `legacyKey`). */
  prName?: (ref: PrRef) => string;
}

export const createSessionManager = (
  /**
   * `previous` is the session being replaced on a rebuild, so a build step
   * whose data survives a failed refetch (the last-review lookup) can carry
   * the old answer over instead of dropping it. `bound` is the identity the
   * caller resolved, passed through to the build.
   */
  openFn: (
    ref: PrRef,
    ledger: Ledger,
    previous?: GitHubSession,
    options?: RebuildOptions,
    bound?: BoundDeps,
  ) => GitHubSession | Promise<GitHubSession>,
  cache: SessionCacheOps | undefined,
  /** Who owns which of the host's PRs here: every open acquires its PR first (spec §2.5). */
  owners: HostOwners,
  /** Fixed, or per PR: the deps of the identity the PR's session is bound to. */
  reviewDeps?: review.ReviewDeps | ((ref: PrRef) => review.ReviewDeps),
  onBackgroundRebuild?: (
    ref: PrRef,
    session: GitHubSession,
    stillCurrent: () => boolean,
    refillChecks?: boolean,
  ) => void,
  { stillBound, onSuperseded, prName = legacyKey }: SessionManagerOptions = {},
): SessionManager => {
  /** The deps `ref` builds with: the caller's identity over the fixed deps. */
  const depsOf = (ref: PrRef, bound?: BoundDeps): review.ReviewDeps | undefined => {
    const fixed = typeof reviewDeps === "function" ? reviewDeps(ref) : reviewDeps;
    if (!bound) return fixed;
    const {
      canMigrateLocalDrafts,
      stillBound: boundStill,
      currentHeadOid,
      capabilities,
      ...rest
    } = bound;
    return {
      ...fixed,
      ...rest,
      capabilities,
      ...(canMigrateLocalDrafts ? { canMigrateLocalDrafts: () => canMigrateLocalDrafts(ref) } : {}),
      ...(boundStill ? { stillBound: () => boundStill(ref) } : {}),
      ...(currentHeadOid ? { currentHeadOid: () => currentHeadOid(ref) } : {}),
    };
  };
  /**
   * `bound` carrying this manager's binding check, so what a build does on its own (the
   * Viewed import, legacy draft migration) stops once its identity no longer serves the PR.
   */
  const fenced = (bound: BoundDeps | undefined): BoundDeps | undefined =>
    bound && stillBound
      ? { ...bound, stillBound: (ref: PrRef) => stillBound(ref, bound.account) }
      : bound;
  /**
   * Throws AccountChangedError unless `bound`'s account still serves `ref`. A manager
   * without `stillBound` (built without the server) has no binding to check.
   */
  const refuseUnbound = (ref: PrRef, bound: BoundDeps | undefined): void => {
    if (!stillBound) return;
    if (!bound) throw new Error(`an open of ${legacyKey(ref)} must name the identity it builds as`);
    if (!stillBound(ref, bound.account)) throw new AccountChangedError("binding moved");
  };
  // One commit-views cache per owner scope; fixed deps have one, checked here.
  const commitViewsFor = createWeakOwnerMemo((scope: DisposerScope): CommitViewsCache =>
    createPartitionedCache<GitHubSession, string, { views: CommitView[]; complete: boolean }>(
      {
        name: "session-commit-views",
        invalidation: {
          on: "never",
          why: "invalidated on ledger revision change or history generation advance",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: 10,
      },
      { scope },
      identityKey,
    ),
  );
  if (typeof reviewDeps !== "function") commitViewsFor(scopeOf(reviewDeps));
  const commitViewsOf = (deps: review.ReviewDeps | undefined): CommitViewsCache =>
    commitViewsFor(scopeOf(deps));
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: open PR session records
  const entries = new Map<string, OpenRecord>();
  const dropListeners: Array<(ref: PrRef) => void> = [];
  const goneController = createGoneController();
  const evict = (ref: PrRef): void => {
    entries.get(legacyKey(ref))?.managed?.resetViews();
    entries.delete(legacyKey(ref));
    for (const listener of dropListeners) listener(ref);
  };
  const runCommitChecksDrain = async (
    ref: PrRef,
    key: string,
    managed: ManagedEntry,
  ): Promise<void> => {
    const { session } = managed.entry;
    if (!session.commitChecksPaging) return;
    const stillCurrent = (): boolean =>
      entries.get(key)?.managed?.entry.session === session &&
      !entries.get(key)?.managed?.entry.viewerStale;
    await review.drainCommitChecks(session, {
      stillCurrent,
      label: prName(ref),
      onSettled: (updated) => {
        if (updated) {
          managed.resetViews();
        }
        publishCheckAnnotationsUpdated(githubChangeRef(session.account.host().host, ref), {
          commit: session.head,
        });
      },
    });
  };
  const runCommitsDrain = async (
    ref: PrRef,
    key: string,
    session: GitHubSession,
  ): Promise<void> => {
    if (session.commitsPaging !== "loading" || !session.pr.commitsCursor) return;
    const stillCurrent = (): boolean =>
      entries.get(key)?.managed?.entry.session === session &&
      !entries.get(key)?.managed?.entry.viewerStale;
    try {
      const drained = await review.drainSessionCommits(session, {
        stillCurrent,
        label: prName(ref),
      });
      if (!drained || !stillCurrent()) return;
      // As the identity the serving session was built as.
      const bound = entries.get(key)?.bound;
      await rebuild(ref, {
        located: {
          repo: session.repo,
          opened: {
            pr: { ...withoutCursor(session.pr), commits: drained },
            source: session.source,
          },
        },
        keepSnapshotId: true,
        ...(bound ? { bound } : {}),
      });
    } catch {
      // Rebuild failures leave the current session serving.
    }
  };
  /**
   * Background paging rule (shared by PR commits, per-commit checks, and check
   * annotations): the request path reads the first page and marks paging
   * `"loading"` when further pages remain; the background drain starts only
   * once the session is the one served; a drain drops its result if the
   * session, account generation, or head moved; a failed page logs once and
   * marks paging `"failed"` for the poller's `retry*` hook; a viewer-stale
   * session marks `"loading"` as `"failed"` so the poller retries after the
   * viewer refresh.
   */
  const startDrains = (ref: PrRef, key: string, managed: ManagedEntry): void => {
    if (entries.get(key)?.managed !== managed) return;
    const { session } = managed.entry;
    if (managed.entry.viewerStale) {
      if (session.commitsPaging === "loading") session.commitsPaging = "failed";
      if (session.commitChecksPaging === "loading") {
        session.commitChecksPaging = "failed";
        session.commitChecksCursor = undefined;
      }
      return;
    }
    void runCommitChecksDrain(ref, key, managed);
    void runCommitsDrain(ref, key, session);
  };
  const buildEntry = (
    ref: PrRef,
    deps: review.ReviewDeps | undefined,
    session: GitHubSession,
    reviewPayload?: ReviewPayload,
    reviewPayloadStale?: boolean,
    viewerStale?: boolean,
    bound?: BoundDeps,
  ): ManagedEntry => {
    const managed = build(
      session,
      commitViewsOf(deps),
      reviewPayload,
      reviewPayloadStale,
      viewerStale,
    );
    const key = legacyKey(ref);
    const existing = entries.get(key);
    // Adopted only by an open of the same account: one that took the slot as another
    // identity (a rebind and back) is never handed this session.
    if (existing && !existing.managed && existing.bound?.account === bound?.account) {
      existing.managed = managed;
    }
    // An open serves this entry from here on; a rebuild serves it only after
    // its swap, and starts the drains there.
    startDrains(ref, key, managed);
    return managed;
  };
  const acquire = (ref: PrRef): Promise<Ledger> =>
    owners.acquire(`${ref.owner}/${ref.repo}`, ref.number);
  /** Restores `ref`'s session from the disk cache, or builds it, on its acquired ledger. */
  const openOn = async (ref: PrRef, ledger: Ledger, given?: BoundDeps): Promise<ManagedEntry> => {
    const bound = fenced(given);
    const deps = depsOf(ref, bound);
    const initialAccount = deps?.account ?? deps?.github?.account;
    await initialAccount?.ready;
    const startGen = initialAccount?.generation();
    const initialAccountState = initialAccount?.state();
    const startPrincipal =
      initialAccountState?.kind === "signed-in" ? initialAccountState.principal : null;

    if (cache?.load) {
      const account = initialAccount;
      const cached = await cache.load(ref, ledger, account);
      if (cached.outcome === "unrestorable") {
        goneController.markGone(ref);
        throw new LocalCopyGoneError(cached.reason);
      }
      if (cached.outcome === "restored") {
        const session = owned(cached.session, ledger);
        // A saved PR is a provider answer like a live one: narrowed on load, before the
        // poller's baseline, the session payload or anything else reads it.
        if (session.source.provider === "github") {
          Object.assign(
            session,
            githubRestoredChange(session.source, deps?.capabilities ?? NO_CAPABILITIES),
          );
        }
        if (deps) {
          session.deps = { ...deps, ...session.deps };
        }
        if (account) {
          session.account = account;
          if (session.owner) {
            session.owner = { scope: session.owner.scope, account };
          }
        }
        const reviewPayload = cached.reviewPayload;
        const { scope, account: sessionAccount } = ownerOf(session);
        const scopeDeps =
          deps?.scopeDeps ??
          session.deps?.scopeDeps ??
          createScopeDeps({
            connectivity: session.deps?.connectivity ?? deps?.connectivity,
            account: sessionAccount,
            scope,
          });
        const warmFn = deps?.warmMergeCommits ?? review.warmMergeCommits;
        try {
          await warmFn(session, scopeDeps);
        } catch (error) {
          if (error instanceof AccountChangedError || error instanceof SignedOutError) {
            throw error;
          }
          goneController.markGone(ref);
          throw new LocalCopyGoneError("merge-commits");
        }
        // Installed only while its identity still serves the PR.
        refuseUnbound(ref, bound);
        ledger.attach(session);

        const curState = session.account.state();
        const curPrincipal = curState.kind === "signed-in" ? curState.principal : null;
        const principalChanged =
          startPrincipal !== null && !isSamePrincipal(startPrincipal, curPrincipal);
        // A saved review is a provider answer like a live one: narrowed before it is adopted.
        let effectiveReviewPayload =
          reviewPayload &&
          narrowSavedReviewPayload(reviewPayload, deps?.capabilities ?? NO_CAPABILITIES);
        if (principalChanged) {
          review.dropSessionViewerState(session);
          effectiveReviewPayload = undefined;
        }

        const isViewerStale = principalChanged || cached.viewerStale;
        if (!isViewerStale) {
          session.accountGeneration = session.account.generation();
          // Viewed import is one per same-principal restore, possibly paginated,
          // and NOT budget-admitted. A follow-up is needed.
          void review.importViewedStates(session, deps);
        }

        // No drains: a restored session carries no drain, and a commit list
        // saved mid-drain is restored as failed for the poller to retry.
        return build(
          session,
          commitViewsOf(deps),
          effectiveReviewPayload,
          effectiveReviewPayload !== undefined,
          isViewerStale ? true : undefined,
        );
      }
      // cached.outcome === "no-file": falls through to fresh build!
    }
    // A fresh build asks GitHub: during the identity's rate-limit cooldown it is refused at
    // once, naming the deadline (a joined or restored open asked nothing, so got this far).
    const github = bound?.github ?? deps?.github;
    if (github) refuseDuringCooldown(github.budget);
    const session = owned(await openFn(ref, ledger, undefined, undefined, bound), ledger);
    if (deps) {
      session.deps = { ...deps, ...session.deps };
    }
    // Installed only while its identity still serves the PR.
    refuseUnbound(ref, bound);
    ledger.attach(session);

    const curState = session.account.state();
    const curPrincipal = curState.kind === "signed-in" ? curState.principal : null;
    const principalChanged =
      startPrincipal !== null && !isSamePrincipal(startPrincipal, curPrincipal);
    if (principalChanged) {
      review.dropSessionViewerState(session);
    } else {
      // GitHub's Viewed checkboxes are imported once the session is the PR's
      // current one, so the import publishes like any review write.
      await review.importViewedStates(session, deps);
    }
    if (cache?.save) {
      try {
        // The build's start generation: a build that crossed a generation
        // fails the save's fence and stores nothing (publication gate).
        await cache.save(ref, session, {
          principal: curPrincipal,
          generation: startGen ?? session.account?.generation() ?? 0,
          viewerStale: principalChanged,
        });
      } catch {
        // Best-effort cache save
      }
    }
    // The binding may have moved during the Viewed import or the save.
    refuseUnbound(ref, bound);
    return buildEntry(
      ref,
      deps,
      session,
      undefined,
      undefined,
      principalChanged ? true : undefined,
      bound,
    );
  };
  /** Builds `ref`'s session aside on its ledger and swaps it in on success. */
  const rebuildOn = async (
    ref: PrRef,
    key: string,
    ledger: Ledger,
    options?: RebuildOptions,
    given?: BoundDeps,
  ): Promise<SessionEntry> => {
    const bound = fenced(given);
    const deps = depsOf(ref, bound);
    const initialAccount = deps?.account ?? deps?.github?.account;
    await initialAccount?.ready;
    const startGen = initialAccount?.generation();
    const initialAccountState = initialAccount?.state();
    const startPrincipal =
      initialAccountState?.kind === "signed-in" ? initialAccountState.principal : null;

    /** The session serving now, when it is this build's account's: another's is never carried over. */
    const servingOfThisAccount = (): GitHubSession | undefined => {
      const record = entries.get(key);
      return record?.bound?.account === bound?.account ? record?.managed?.entry.session : undefined;
    };
    const previousAtStart = servingOfThisAccount();

    const session = owned(await openFn(ref, ledger, previousAtStart, options, bound), ledger);
    if (deps) {
      session.deps = { ...deps, ...session.deps };
    }
    // A build whose identity no longer serves the PR touches no entry.
    refuseUnbound(ref, bound);
    // The serving session can learn of a newer last review while this one
    // builds: the swap keeps it rather than reinstating the build's older read.
    const serving = servingOfThisAccount();
    if (options?.located && serving !== previousAtStart) {
      return (entries.get(key)?.managed ?? build(session, commitViewsOf(deps))).entry;
    }
    entries.get(key)?.managed?.resetViews();
    const { scope, account: sessionAccount } = ownerOf(session);
    const scopeDeps =
      deps?.scopeDeps ??
      session.deps?.scopeDeps ??
      createScopeDeps({
        connectivity: session.deps?.connectivity ?? deps?.connectivity,
        account: sessionAccount,
        scope,
      });
    if (serving) await review.adoptLastReview(session, serving, scopeDeps, session.deps ?? deps);

    const curAccount = session.account ?? sessionAccount ?? initialAccount;
    const curGen = curAccount?.generation();
    const curState = curAccount?.state();
    const curPrincipal = curState?.kind === "signed-in" ? curState.principal : null;
    const accountChanged =
      (startGen !== undefined && curGen !== undefined && curGen !== startGen) ||
      (startPrincipal !== null && !isSamePrincipal(startPrincipal, curPrincipal));

    if (accountChanged) {
      review.dropSessionViewerState(session);
    }

    if (cache?.save) {
      try {
        // The build's start generation, as in `openOn`.
        await cache.save(ref, session, {
          principal: curPrincipal,
          generation: startGen ?? curGen ?? 0,
          viewerStale: accountChanged,
        });
      } catch {
        // Best-effort cache save
      }
    }
    refuseUnbound(ref, bound);
    const managed = buildEntry(
      ref,
      deps,
      session,
      undefined,
      undefined,
      accountChanged ? true : undefined,
      bound,
    );
    const record: OpenRecord = {
      ref,
      ...(bound ? { bound } : {}),
      promise: Promise.resolve(managed),
      managed,
    };
    // The swap is a publish (spec §2.1): the new session and the revision
    // move together, and the session it replaces is retired. It swaps in only
    // while the build's identity still serves the PR, checked with the install.
    const swapped = await ledger.publish({
      ...(options?.located && previousAtStart ? { expectCurrent: previousAtStart } : {}),
      ...(stillBound && bound ? { stillCurrent: () => stillBound(ref, bound.account) } : {}),
      install: () => {
        const swapAccount = session.account ?? sessionAccount ?? initialAccount;
        const swapGen = swapAccount?.generation();
        const swapState = swapAccount?.state();
        const swapPrincipal = swapState?.kind === "signed-in" ? swapState.principal : null;
        const swapChanged =
          (startGen !== undefined && swapGen !== undefined && swapGen !== startGen) ||
          (startPrincipal !== null && !isSamePrincipal(startPrincipal, swapPrincipal));
        if (swapChanged) {
          // No disk save here: a build that crossed a generation publishes
          // nothing to the session cache (spec §5.1 publication gate). The
          // next save in the current generation writes the file.
          review.dropSessionViewerState(session);
          managed.entry.viewerStale = true;
        }
        entries.set(key, record);
        ledger.replace(session);
      },
    });
    if (swapped.abandoned) throw new AccountChangedError("binding moved");
    startDrains(ref, key, managed);
    if (!managed.entry.viewerStale && !options?.located) {
      if (session.sideReadsDeferred) {
        const stillCurrent = () =>
          entries.get(key)?.managed?.entry.session === session &&
          session.account.generation() === startGen;
        void review.importViewedStates(session, deps, stillCurrent);
        onBackgroundRebuild?.(ref, session, stillCurrent, !serving?.commitChecksPaging);
      } else {
        await review.importViewedStates(session, deps);
      }
    }
    return managed.entry;
  };

  const rebuild = async (
    ref: PrRef,
    options?: RebuildOptions & { bound?: BoundDeps },
  ): Promise<SessionEntry> => {
    const { bound, ...buildOptions } = options ?? {};
    // A caller resolved before its PR's binding moved is refused before anything else.
    refuseUnbound(ref, bound);
    const key = legacyKey(ref);
    const ledger = await acquire(ref);
    const end = ledger.admit();
    try {
      const entry = await rebuildOn(ref, key, ledger, buildOptions, bound);
      goneController.clear(ref);
      return entry;
    } finally {
      end();
    }
  };

  return {
    // Single-flight per ref: the record is registered before the (possibly
    // minutes-long) open starts, so concurrent opens of the same PR share one
    // clone/fetch. A failed open evicts its record, so the next try is fresh.
    open: async (ref, bound) => {
      // A caller resolved before its PR's binding moved is refused before anything else.
      refuseUnbound(ref, bound);
      if (goneController.isGone(ref)) {
        throw new LocalCopyGoneError();
      }
      const key = legacyKey(ref);
      const existing = entries.get(key);
      if (existing) {
        if (existing.bound?.account === bound?.account) {
          return existing.promise.then(({ entry }) => entry);
        }
        // Another account's entry, met by a current caller: a settled one is dropped; one
        // still opening is left to finish, and its install is refused.
        if (existing.managed) {
          onSuperseded?.(ref, existing.managed.entry.session);
          evict(ref);
        }
      }
      const record: OpenRecord = {
        ref,
        ...(bound ? { bound } : {}),
        promise: Promise.resolve()
          .then(async () => {
            const ledger = await acquire(ref);
            // The PR is in use while it builds: never picked to make room.
            const end = ledger.admit();
            try {
              return await openOn(ref, ledger, bound);
            } finally {
              end();
            }
          })
          .then((managed) => {
            // The install: refused once its identity no longer serves the PR.
            refuseUnbound(ref, bound);
            return (record.managed = managed);
          }),
      };
      entries.set(key, record);
      record.promise.catch(() => {
        if (entries.get(key) === record) entries.delete(key);
      });
      return record.promise.then(({ entry }) => entry);
    },
    // Build-aside, swap-on-success (see the interface doc). Not single-
    // flighted with `open`: a rebuild is only ever user-initiated (the
    // Refresh button), and last-write-wins on the swap is exactly the
    // refresh semantics — the freshest successful build is the session.
    rebuild,
    retryCommitsDrain: async (ref) => {
      const key = legacyKey(ref);
      const managed = entries.get(key)?.managed;
      if (!managed || managed.entry.viewerStale) return;
      const session = managed.entry.session;
      if (session.commitsPaging !== "failed" || !session.pr.commitsCursor) return;
      let started = false;
      await publishOn(
        session,
        () => {
          session.commitsPaging = "loading";
          started = true;
        },
        { stillCurrent: () => session.commitsPaging === "failed" },
      );
      if (started) await runCommitsDrain(ref, key, session);
    },
    retryCommitChecksDrain: async (ref) => {
      const key = legacyKey(ref);
      const managed = entries.get(key)?.managed;
      if (!managed || managed.entry.viewerStale) return;
      const session = managed.entry.session;
      if (session.commitChecksPaging !== "failed") return;
      await runCommitChecksDrain(ref, key, managed);
    },
    invalidate: (ref) => {
      evict(ref);
      if (cache?.delete) {
        try {
          void cache.delete(ref);
        } catch {
          // Best-effort cache delete
        }
      }
    },
    drop: evict,
    markGone: (ref) => {
      goneController.markGone(ref);
      evict(ref);
    },
    isGone: (ref) => goneController.isGone(ref),
    onDrop: (listener) => {
      dropListeners.push(listener);
      return () => {
        const i = dropListeners.indexOf(listener);
        if (i >= 0) dropListeners.splice(i, 1);
      };
    },
    invalidateViews: (ref) => {
      entries.get(legacyKey(ref))?.managed?.resetViews();
    },
    peek: (ref) => entries.get(legacyKey(ref))?.managed?.entry.session,
    peekEntry: (ref) => entries.get(legacyKey(ref))?.managed?.entry,
    openRefs: () => [...entries.values()].map(({ ref }) => ref),
    openDirs: () => {
      const dirs: string[] = [];
      for (const record of entries.values()) {
        const dir = record.managed?.entry.session.dir;
        if (dir) dirs.push(dir);
      }
      return dirs;
    },
  };
};

/** The pull requests opened before on one server. */
export interface RecentPrs {
  /** The cwd repo's open PRs: they carry titles and freshness. */
  cwd: RecentPr<PrRef>[];
  /** Saved sessions for other PRs, deduplicated by ref, in the order given. */
  saved: { pr: RecentPr<PrRef>; lastInteractionAt: string }[];
}

/** Saved purr sessions beside the cwd repo's open PRs. */
export const splitRecentPrs = (
  sessions: SessionSummary[],
  cwdRepo: string | null,
  openPrs: { number: number; title: string; updatedAt: string; headRefName?: string }[],
): RecentPrs => {
  const cwd: RecentPr<PrRef>[] = [];
  const seen = new Set<string>();
  if (cwdRepo) {
    const [owner, repo] = cwdRepo.split("/");
    if (owner && repo) {
      for (const pr of openPrs) {
        const ref = makePrRef(owner, repo, pr.number);
        if (!ref) continue; // a malformed repo name never becomes an entry
        cwd.push({
          ...ref,
          title: pr.title,
          ...(pr.headRefName === undefined ? {} : { branch: pr.headRefName }),
          updatedAt: pr.updatedAt,
          source: "open",
        });
        seen.add(legacyKey(ref));
      }
    }
  }
  const saved: RecentPrs["saved"] = [];
  for (const session of sessions) {
    const [owner, repo] = session.repo.split("/");
    if (!owner || !repo) continue;
    const ref = makePrRef(owner, repo, session.pr);
    if (!ref || seen.has(legacyKey(ref))) continue;
    seen.add(legacyKey(ref));
    // The title as of this session's last build (see `review.ts#buildSession`,
    // which is the only place purr ever learns it for a repo that isn't the
    // cwd's) — omitted, not faked, when the session predates that or was
    // never successfully built.
    saved.push({
      pr: { ...ref, ...(session.title ? { title: session.title } : {}), source: "session" },
      lastInteractionAt: session.lastInteractionAt ?? "",
    });
  }
  return { cwd, saved };
};

/** `splitRecentPrs` as one list, the cwd repo's first. */
export const mergeRecentPrs = (...given: Parameters<typeof splitRecentPrs>): RecentPr<PrRef>[] => {
  const { cwd, saved } = splitRecentPrs(...given);
  return [...cwd, ...saved.map(({ pr }) => pr)];
};
