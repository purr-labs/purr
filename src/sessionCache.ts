// Disk persistence for PR review sessions and review payloads.
//
// In-memory sessions (SessionManager) and review payloads (lastReviewPayloads)
// are lost when the server process exits (e.g. closing the desktop app).
// Storing snapshots on disk allows reopening the desktop app (or running purr)
// to hydrate the session instantly from local cache and local git objects with
// zero network round-trips. Upstream drift is detected by the poller, and
// fresh data is fetched only when the user explicitly asks for a refresh.

import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { LastReviewPayload, ReviewPayload, SessionClonePayload } from "@purr/api-types";

import * as git from "./git.ts";
import type { PullRequest, StatusCheckRollupItem } from "./github.ts";
import type { Session } from "./review.ts";
import type { SessionOwner } from "./cache.ts";
import { AccountChangedError, SignedOutError, type Account } from "./account/account.ts";
import { cacheDir, isManagedCloneDir, type PrRef } from "./sessions.ts";
import type { Ledger } from "./ledger.ts";

export const CACHE_VERSION = 2;

export interface CachedSessionPayload {
  version: typeof CACHE_VERSION;
  cachedAt: string;
  snapshotId?: string;
  principal?: { host: string; userId: string };
  repo: string;
  pr: PullRequest;
  head: string;
  base: string;
  dir: string;
  clone?: SessionClonePayload;
  viewerLogin?: string | null;
  lastReview?: LastReviewPayload | null;
  reviewCommits?: string[];
  /** `undefined` (a cache file written before this field existed) reads as
   * "unknown, may page" — the same meaning `Session.reviewCommitsBefore`
   * gives it — never as "no more pages". */
  reviewCommitsBefore?: string | null;
  commitChecks?: [string, StatusCheckRollupItem[] | null][];
  reviewPayload?: ReviewPayload;
}

export interface RestoredSessionEntry {
  session: Session;
  reviewPayload?: ReviewPayload;
}

export type RestoredOutcome = {
  outcome: "restored";
  session: Session;
  reviewPayload?: ReviewPayload;
  viewerStale: boolean;
};

export type UnrestorableReason =
  | "malformed"
  | "origin"
  | "clone"
  | "base"
  | "head"
  | "merge-commits";

export type UnrestorableOutcome = {
  outcome: "unrestorable";
  reason: UnrestorableReason;
  detail?: string;
};

export type NoFileOutcome = {
  outcome: "no-file";
};

export type SessionLoadResult = RestoredOutcome | UnrestorableOutcome | NoFileOutcome;

export type SessionWriteResult =
  | { outcome: "written" }
  | { outcome: "stale-aborted" }
  | { outcome: "disk-failed"; error: unknown };

export interface SessionWriteContext {
  principal: { host: string; userId: string; login?: string } | null;
  generation: number;
  viewerStale: boolean;
}

export interface SessionFileOps {
  cacheDir: () => string;
  existsSync: (path: string) => boolean;
  readFileSync: (path: string, encoding: "utf8") => string;
  writeFileSync: (path: string, content: string) => void;
  renameSync: (oldPath: string, newPath: string) => void;
  unlinkSync: (path: string) => void;
  mkdirSync: (path: string, options: { recursive: boolean }) => void;
  remoteRepoOf: (dir: string) => string | null | Promise<string | null>;
  hasCommit: (oid: string, dir: string) => boolean | Promise<boolean>;
}

export interface SessionCacheDeps extends SessionFileOps {
  owner: SessionOwner;
}

export interface SessionWriterDeps extends SessionFileOps {
  account: Pick<Account, "generation">;
}

export const defaultSessionCacheOps: SessionFileOps = {
  cacheDir,
  existsSync,
  readFileSync: (p) => readFileSync(p, "utf8"),
  writeFileSync,
  renameSync,
  unlinkSync,
  mkdirSync,
  remoteRepoOf: git.remoteRepoOf,
  hasCommit: git.hasCommit,
};

export const defaultSessionCacheDeps = defaultSessionCacheOps;
const defaultFileOps: SessionFileOps = defaultSessionCacheOps;

const sameRepo = (a: string | null, b: string): boolean =>
  a !== null && a.toLowerCase() === b.toLowerCase();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isCachedSessionPayload = (value: unknown): value is CachedSessionPayload =>
  isRecord(value) &&
  value.version === CACHE_VERSION &&
  typeof value.repo === "string" &&
  typeof value.head === "string" &&
  typeof value.base === "string" &&
  typeof value.dir === "string" &&
  isRecord(value.pr) &&
  (value.principal === undefined ||
    (isRecord(value.principal) &&
      typeof value.principal.host === "string" &&
      typeof value.principal.userId === "string"));

import { normalizeHost } from "./account/hostProfile.ts";

/** Directory where cached session files live: `<cacheDir>/sessions` (or `<cacheDir>/<host>/sessions`). */
export const sessionCacheDir = (
  hostOrDeps?: string | SessionFileOps,
  explicitDeps?: SessionFileOps,
): string => {
  const host = typeof hostOrDeps === "string" ? normalizeHost(hostOrDeps) : "github.com";
  const deps =
    typeof hostOrDeps === "object" && hostOrDeps !== null
      ? hostOrDeps
      : (explicitDeps ?? defaultFileOps);
  const base = deps.cacheDir();
  return host === "github.com" ? join(base, "sessions") : join(base, host, "sessions");
};

/** Filepath for a given PR's session cache: `<cacheDir>/sessions/<owner>__<repo>__<number>.json`. */
export const sessionCacheFile = (
  ref: PrRef,
  hostOrDeps?: string | SessionFileOps,
  explicitDeps?: SessionFileOps,
): string => {
  const host = typeof hostOrDeps === "string" ? normalizeHost(hostOrDeps) : "github.com";
  const deps =
    typeof hostOrDeps === "object" && hostOrDeps !== null
      ? hostOrDeps
      : (explicitDeps ?? defaultFileOps);
  return join(
    sessionCacheDir(host, deps),
    `${ref.owner.toLowerCase()}__${ref.repo.toLowerCase()}__${ref.number}.json`,
  );
};

const resolveHostAndDeps = (
  hostOrDeps?: string | SessionFileOps,
  explicitDeps?: SessionFileOps,
): { host: string; deps: SessionFileOps } => {
  if (typeof hostOrDeps === "string") {
    return { host: normalizeHost(hostOrDeps), deps: explicitDeps ?? defaultFileOps };
  }
  if (typeof hostOrDeps === "object" && hostOrDeps !== null) {
    return { host: "github.com", deps: hostOrDeps };
  }
  return { host: "github.com", deps: explicitDeps ?? defaultFileOps };
};

const readCacheFileRaw = (
  ref: PrRef,
  hostOrDeps?: string | SessionFileOps,
  explicitDeps?: SessionFileOps,
): CachedSessionPayload | null => {
  const { host, deps } = resolveHostAndDeps(hostOrDeps, explicitDeps);
  const file = sessionCacheFile(ref, host, deps);
  if (!deps.existsSync(file)) return null;
  try {
    const raw = deps.readFileSync(file, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isCachedSessionPayload(parsed)) {
      return parsed;
    }
  } catch {
    // Corrupted or unparseable JSON falls through to null
  }
  return null;
};

const writeCacheFileAtomicWithResult = (
  ref: PrRef,
  payload: CachedSessionPayload,
  host: string,
  deps: SessionWriterDeps,
  context: SessionWriteContext,
): SessionWriteResult => {
  let temp: string | null = null;
  try {
    deps.mkdirSync(sessionCacheDir(host, deps), { recursive: true });
    const file = sessionCacheFile(ref, host, deps);
    temp = `${file}.${randomUUID()}.tmp`;
    deps.writeFileSync(temp, JSON.stringify(payload, null, 2));

    // Pre-Write Fence: verify generation immediately before atomic rename
    if (deps.account.generation() !== context.generation) {
      try {
        deps.unlinkSync(temp);
      } catch {}
      return { outcome: "stale-aborted" };
    }

    deps.renameSync(temp, file);
    return { outcome: "written" };
  } catch (error) {
    if (temp) {
      try {
        deps.unlinkSync(temp);
      } catch {}
    }
    return { outcome: "disk-failed", error };
  }
};

/**
 * Persists only the snapshotId field to an existing session cache file on disk
 * without touching principal, viewer fields, or reviewPayload.
 * Allowed while viewerStale.
 */
export const persistSnapshotId = (
  ref: PrRef,
  host: string,
  snapshotId: string,
  deps: SessionFileOps = defaultFileOps,
): SessionWriteResult => {
  const normHost = normalizeHost(host);
  const file = sessionCacheFile(ref, normHost, deps);
  try {
    if (!deps.existsSync(file)) {
      return { outcome: "disk-failed", error: new Error(`session cache file not found: ${file}`) };
    }
    const raw = deps.readFileSync(file, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return { outcome: "disk-failed", error: new Error("invalid json in session cache file") };
    }
    parsed.snapshotId = snapshotId;
    deps.mkdirSync(sessionCacheDir(normHost, deps), { recursive: true });
    const temp = `${file}.${randomUUID()}.tmp`;
    deps.writeFileSync(temp, JSON.stringify(parsed, null, 2));
    deps.renameSync(temp, file);
    return { outcome: "written" };
  } catch (error) {
    return { outcome: "disk-failed", error };
  }
};

/**
 * Loads a cached session from disk if valid and intact.
 * Validates that the local clone directory still exists, origin matches, and
 * both base and head commits are resolvable in the local repository.
 */
export const loadSession = async (
  ref: PrRef,
  ledger: Ledger,
  account: Account,
  deps: SessionCacheDeps,
): Promise<SessionLoadResult> => {
  const host = account.host().host;
  const file = sessionCacheFile(ref, host, deps);
  if (!deps.existsSync(file)) {
    return { outcome: "no-file" };
  }

  let data: CachedSessionPayload;
  try {
    const raw = deps.readFileSync(file, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isCachedSessionPayload(parsed)) {
      return {
        outcome: "unrestorable",
        reason: "malformed",
        detail: "invalid cached session schema",
      };
    }
    data = parsed;
  } catch (err) {
    return {
      outcome: "unrestorable",
      reason: "malformed",
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const curState = account.state();
  const curPrincipal = curState.kind === "signed-in" ? curState.principal : null;

  const { dir, head, base, repo } = data;
  if (!deps.existsSync(dir)) {
    return { outcome: "unrestorable", reason: "clone" };
  }

  try {
    const remote = await deps.remoteRepoOf(dir);
    if (!sameRepo(remote, repo)) {
      return { outcome: "unrestorable", reason: "origin" };
    }
  } catch (err) {
    if (err instanceof AccountChangedError || err instanceof SignedOutError) throw err;
    return { outcome: "unrestorable", reason: "origin" };
  }

  // Validate that local git clone actually has the base and head commits
  try {
    if (!(await deps.hasCommit(base, dir))) {
      return { outcome: "unrestorable", reason: "base" };
    }
  } catch (err) {
    if (err instanceof AccountChangedError || err instanceof SignedOutError) throw err;
    return { outcome: "unrestorable", reason: "base" };
  }

  try {
    if (!(await deps.hasCommit(head, dir))) {
      return { outcome: "unrestorable", reason: "head" };
    }
  } catch (err) {
    if (err instanceof AccountChangedError || err instanceof SignedOutError) throw err;
    return { outcome: "unrestorable", reason: "head" };
  }

  // The review state is never cached here: the restored session serves the
  // state its ledger read under the PR's lock (spec §2.5).
  const state = ledger.state;
  const clone: SessionClonePayload = data.clone ?? {
    managed: isManagedCloneDir(dir),
    history: "full",
  };

  const commitChecks: Map<string, StatusCheckRollupItem[] | null> | undefined = data.commitChecks
    ? new Map(data.commitChecks)
    : undefined;

  // Cross-principal restore (structured principal) or legacy restore:
  // - Cross-principal: If data.principal is present, it must match curPrincipal ({ host, userId }).
  // - Legacy: If data.principal is absent, data.viewerLogin must match curPrincipal.login.
  const isLegacy = data.principal === undefined;
  const keepLegacyViewerFields =
    isLegacy &&
    curPrincipal !== null &&
    data.viewerLogin != null &&
    data.viewerLogin.toLowerCase() === curPrincipal.login.toLowerCase();

  const matchingStructuredPrincipal =
    !isLegacy &&
    curPrincipal !== null &&
    data.principal !== undefined &&
    data.principal.host === curPrincipal.host &&
    data.principal.userId === curPrincipal.userId;

  const dropViewerFields = isLegacy ? !keepLegacyViewerFields : !matchingStructuredPrincipal;

  const snapshotId =
    typeof data.snapshotId === "string"
      ? data.snapshotId
      : (() => {
          const id = randomUUID();
          persistSnapshotId(ref, host, id, deps);
          return id;
        })();

  const owner: SessionOwner = { scope: deps.owner.scope, account };

  const session: Session = {
    snapshotId,
    repo: data.repo,
    pr: data.pr,
    head: data.head,
    base: data.base,
    ...(data.pr.commitsEndCursor ? { commitsPaging: "failed" } : {}),
    state,
    ledger,
    dir,
    clone,
    owner,
    account: owner.account,
    ...(!dropViewerFields && curPrincipal ? { principal: curPrincipal } : {}),
    ...(!dropViewerFields && data.viewerLogin !== undefined
      ? { viewerLogin: data.viewerLogin ?? undefined }
      : {}),
    ...(!dropViewerFields && data.lastReview !== undefined ? { lastReview: data.lastReview } : {}),
    ...(!dropViewerFields && data.reviewCommits !== undefined
      ? { reviewCommits: data.reviewCommits }
      : {}),
    ...(!dropViewerFields && data.reviewCommitsBefore !== undefined
      ? { reviewCommitsBefore: data.reviewCommitsBefore }
      : {}),
    ...(commitChecks ? { commitChecks } : {}),
  };

  if (session.owner.account !== session.account) {
    throw new Error("invariant: session.owner.account === session.account");
  }

  return {
    outcome: "restored",
    session,
    ...(!dropViewerFields && data.reviewPayload ? { reviewPayload: data.reviewPayload } : {}),
    viewerStale: dropViewerFields,
  };
};
/**
 * Writes or updates the session cache on disk, preserving any previously saved
 * review payload if not explicitly replaced.
 */
export const saveSession = (
  ref: PrRef,
  session: Session,
  reviewPayload: ReviewPayload | undefined,
  host: string,
  deps: SessionWriterDeps,
  context: SessionWriteContext,
): SessionWriteResult => {
  // 1. The Stale-Viewer Invariant
  if (context.viewerStale) {
    return { outcome: "stale-aborted" };
  }

  // Pre-write fence on generation
  if (deps.account.generation() !== context.generation) {
    return { outcome: "stale-aborted" };
  }

  const normHost = normalizeHost(host);
  const existing = readCacheFileRaw(ref, normHost, deps);
  const commitChecks: [string, StatusCheckRollupItem[] | null][] | undefined = session.commitChecks
    ? [...session.commitChecks.entries()]
    : existing?.commitChecks;

  const principal = context.principal
    ? { host: context.principal.host, userId: context.principal.userId }
    : undefined;

  // Never copy previous file's reviewPayload if existing was for another principal or stale
  const samePrincipalAsExisting =
    existing?.principal &&
    context.principal &&
    existing.principal.host === context.principal.host &&
    existing.principal.userId === context.principal.userId;

  const effectiveReviewPayload = reviewPayload
    ? reviewPayload
    : samePrincipalAsExisting && existing?.reviewPayload
      ? existing.reviewPayload
      : undefined;

  const payload: CachedSessionPayload = {
    version: CACHE_VERSION,
    cachedAt: new Date().toISOString(),
    snapshotId: session.snapshotId,
    ...(principal ? { principal } : {}),
    repo: session.repo,
    pr: session.pr,
    head: session.head,
    base: session.base,
    dir: session.dir,
    ...(session.clone ? { clone: session.clone } : {}),
    ...(session.viewerLogin !== undefined ? { viewerLogin: session.viewerLogin } : {}),
    ...(session.lastReview !== undefined ? { lastReview: session.lastReview } : {}),
    ...(session.reviewCommits !== undefined ? { reviewCommits: session.reviewCommits } : {}),
    ...(session.reviewCommitsBefore !== undefined
      ? { reviewCommitsBefore: session.reviewCommitsBefore }
      : {}),
    ...(commitChecks ? { commitChecks } : {}),
    ...(effectiveReviewPayload ? { reviewPayload: effectiveReviewPayload } : {}),
  };

  return writeCacheFileAtomicWithResult(ref, payload, normHost, deps, context);
};

/** Loads only the cached review payload from disk, if present. */
export const loadReviewPayload = (
  ref: PrRef,
  hostOrDeps?: string | SessionFileOps,
  explicitDeps?: SessionFileOps,
): ReviewPayload | null => {
  const { host, deps } = resolveHostAndDeps(hostOrDeps, explicitDeps);
  const data = readCacheFileRaw(ref, host, deps);
  return data?.reviewPayload ?? null;
};

/** Updates or records the review payload inside the cached session file. */
export const saveReviewPayload = (
  ref: PrRef,
  reviewPayload: ReviewPayload,
  host: string,
  deps: SessionWriterDeps,
  context: SessionWriteContext,
): SessionWriteResult => {
  if (context.viewerStale) {
    return { outcome: "stale-aborted" };
  }
  if (deps.account.generation() !== context.generation) {
    return { outcome: "stale-aborted" };
  }
  const normHost = normalizeHost(host);
  const existing = readCacheFileRaw(ref, normHost, deps);
  if (!existing) return { outcome: "stale-aborted" };

  if (existing.principal && context.principal) {
    if (
      existing.principal.host !== context.principal.host ||
      existing.principal.userId !== context.principal.userId
    ) {
      return { outcome: "stale-aborted" };
    }
  }

  existing.reviewPayload = reviewPayload;
  return writeCacheFileAtomicWithResult(ref, existing, normHost, deps, context);
};

/** Clears the cached review payload, forcing the next review read to fetch fresh from GitHub. */
export const invalidateReviewPayload = (
  ref: PrRef,
  host: string,
  deps: SessionWriterDeps,
  context: SessionWriteContext,
): SessionWriteResult => {
  if (context.viewerStale) {
    return { outcome: "stale-aborted" };
  }
  if (deps.account.generation() !== context.generation) {
    return { outcome: "stale-aborted" };
  }
  const normHost = normalizeHost(host);
  const existing = readCacheFileRaw(ref, normHost, deps);
  if (!existing || existing.reviewPayload === undefined) return { outcome: "written" };

  if (existing.principal && context.principal) {
    if (
      existing.principal.host !== context.principal.host ||
      existing.principal.userId !== context.principal.userId
    ) {
      return { outcome: "stale-aborted" };
    }
  }

  delete existing.reviewPayload;
  return writeCacheFileAtomicWithResult(ref, existing, normHost, deps, context);
};

/** Completely removes the session cache file for a PR (e.g. when clone was evicted). */
export const deleteSession = (
  ref: PrRef,
  hostOrDeps?: string | SessionFileOps,
  explicitDeps?: SessionFileOps,
): void => {
  const { host, deps } = resolveHostAndDeps(hostOrDeps, explicitDeps);
  const file = sessionCacheFile(ref, host, deps);
  try {
    if (deps.existsSync(file)) {
      deps.unlinkSync(file);
    }
  } catch {
    // Ignore deletion errors
  }
};
