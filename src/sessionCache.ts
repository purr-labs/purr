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
import { cacheDir, isManagedCloneDir, type PrRef } from "./sessions.ts";
import * as store from "./state.ts";
import type { ReviewState } from "./state.ts";

export const CACHE_VERSION = 2;

export interface CachedSessionPayload {
  version: typeof CACHE_VERSION;
  cachedAt: string;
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

export interface SessionCacheDeps {
  cacheDir: () => string;
  existsSync: (path: string) => boolean;
  readFileSync: (path: string, encoding: "utf8") => string;
  writeFileSync: (path: string, content: string) => void;
  renameSync: (oldPath: string, newPath: string) => void;
  unlinkSync: (path: string) => void;
  mkdirSync: (path: string, options: { recursive: boolean }) => void;
  remoteRepoOf: (dir: string) => string | null | Promise<string | null>;
  hasCommit: (oid: string, dir: string) => boolean | Promise<boolean>;
  loadReviewState: (repo: store.RepoIdentity, pr: number) => ReviewState;
}

const defaultDeps: SessionCacheDeps = {
  cacheDir,
  existsSync,
  readFileSync: (p) => readFileSync(p, "utf8"),
  writeFileSync,
  renameSync,
  unlinkSync,
  mkdirSync,
  remoteRepoOf: git.remoteRepoOf,
  hasCommit: git.hasCommit,
  loadReviewState: (repo, pr) => store.stateFor(repo, pr),
};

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
  isRecord(value.pr);

/** Directory where cached session files live: `<cacheDir>/sessions`. */
export const sessionCacheDir = (deps: SessionCacheDeps = defaultDeps): string =>
  join(deps.cacheDir(), "sessions");

/** Filepath for a given PR's session cache: `<cacheDir>/sessions/<owner>__<repo>__<number>.json`. */
export const sessionCacheFile = (ref: PrRef, deps: SessionCacheDeps = defaultDeps): string =>
  join(
    sessionCacheDir(deps),
    `${ref.owner.toLowerCase()}__${ref.repo.toLowerCase()}__${ref.number}.json`,
  );

const readCacheFileRaw = (
  ref: PrRef,
  deps: SessionCacheDeps = defaultDeps,
): CachedSessionPayload | null => {
  const file = sessionCacheFile(ref, deps);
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

const writeCacheFileAtomic = (
  ref: PrRef,
  payload: CachedSessionPayload,
  deps: SessionCacheDeps = defaultDeps,
): void => {
  try {
    deps.mkdirSync(sessionCacheDir(deps), { recursive: true });
    const file = sessionCacheFile(ref, deps);
    const temp = `${file}.${randomUUID()}.tmp`;
    deps.writeFileSync(temp, JSON.stringify(payload, null, 2));
    deps.renameSync(temp, file);
  } catch {
    // Disk write failure is best-effort; does not crash the caller
  }
};

/**
 * Loads a cached session from disk if valid and intact.
 * Validates that the local clone directory still exists, origin matches, and
 * both base and head commits are resolvable in the local repository.
 */
export const loadSession = async (
  ref: PrRef,
  deps: SessionCacheDeps = defaultDeps,
): Promise<RestoredSessionEntry | null> => {
  const data = readCacheFileRaw(ref, deps);
  if (!data) return null;

  const { dir, head, base, repo } = data;
  if (!deps.existsSync(dir)) return null;
  if (!sameRepo(await deps.remoteRepoOf(dir), repo)) return null;

  // Validate that local git clone actually has the base and head commits
  if (!(await deps.hasCommit(head, dir)) || !(await deps.hasCommit(base, dir))) {
    return null;
  }

  const state = deps.loadReviewState({ owner: ref.owner, repo: ref.repo }, data.pr.number);
  const clone: SessionClonePayload = data.clone ?? {
    managed: isManagedCloneDir(dir),
    history: "full",
  };

  const commitChecks: Map<string, StatusCheckRollupItem[] | null> | undefined = data.commitChecks
    ? new Map(data.commitChecks)
    : undefined;

  const session: Session = {
    repo: data.repo,
    pr: data.pr,
    head: data.head,
    base: data.base,
    state,
    dir,
    clone,
    ...(data.viewerLogin !== undefined ? { viewerLogin: data.viewerLogin ?? undefined } : {}),
    ...(data.lastReview !== undefined ? { lastReview: data.lastReview } : {}),
    ...(data.reviewCommits !== undefined ? { reviewCommits: data.reviewCommits } : {}),
    ...(data.reviewCommitsBefore !== undefined
      ? { reviewCommitsBefore: data.reviewCommitsBefore }
      : {}),
    ...(commitChecks ? { commitChecks } : {}),
  };

  return {
    session,
    ...(data.reviewPayload ? { reviewPayload: data.reviewPayload } : {}),
  };
};

/**
 * Writes or updates the session cache on disk, preserving any previously saved
 * review payload if not explicitly replaced.
 */
export const saveSession = (
  ref: PrRef,
  session: Session,
  reviewPayload?: ReviewPayload,
  deps: SessionCacheDeps = defaultDeps,
): void => {
  const existing = readCacheFileRaw(ref, deps);
  const commitChecks: [string, StatusCheckRollupItem[] | null][] | undefined = session.commitChecks
    ? [...session.commitChecks.entries()]
    : existing?.commitChecks;

  const payload: CachedSessionPayload = {
    version: CACHE_VERSION,
    cachedAt: new Date().toISOString(),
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
    ...(reviewPayload
      ? { reviewPayload }
      : existing?.reviewPayload
        ? { reviewPayload: existing.reviewPayload }
        : {}),
  };

  writeCacheFileAtomic(ref, payload, deps);
};

/** Loads only the cached review payload from disk, if present. */
export const loadReviewPayload = (
  ref: PrRef,
  deps: SessionCacheDeps = defaultDeps,
): ReviewPayload | null => {
  const data = readCacheFileRaw(ref, deps);
  return data?.reviewPayload ?? null;
};

/** Updates or records the review payload inside the cached session file. */
export const saveReviewPayload = (
  ref: PrRef,
  reviewPayload: ReviewPayload,
  deps: SessionCacheDeps = defaultDeps,
): void => {
  const existing = readCacheFileRaw(ref, deps);
  if (!existing) return;
  existing.reviewPayload = reviewPayload;
  writeCacheFileAtomic(ref, existing, deps);
};

/** Clears the cached review payload, forcing the next review read to fetch fresh from GitHub. */
export const invalidateReviewPayload = (ref: PrRef, deps: SessionCacheDeps = defaultDeps): void => {
  const existing = readCacheFileRaw(ref, deps);
  if (!existing || existing.reviewPayload === undefined) return;
  delete existing.reviewPayload;
  writeCacheFileAtomic(ref, existing, deps);
};

/** Completely removes the session cache file for a PR (e.g. when clone was evicted). */
export const deleteSession = (ref: PrRef, deps: SessionCacheDeps = defaultDeps): void => {
  const file = sessionCacheFile(ref, deps);
  try {
    if (deps.existsSync(file)) {
      deps.unlinkSync(file);
    }
  } catch {
    // Ignore deletion errors
  }
};
