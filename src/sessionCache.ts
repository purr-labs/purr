// Disk persistence for PR review sessions and review payloads.
//
// In-memory sessions (SessionManager) and review payloads (sharedReviews and
// viewerReviews) are lost when the server process exits (e.g. closing the
// desktop app).
// Each PR is stored as one shared file (viewer-independent: the PR, head,
// base, clone, checks and the shared review layer) plus one viewer file per
// principal (viewer login, last review, review commits and the viewer review
// layer). A composed payload is never written as if it were shared.
// Storing snapshots on disk allows reopening the desktop app (or running purr)
// to hydrate the session instantly from local cache and local git objects with
// zero network round-trips. Upstream drift is detected by the poller, and
// fresh data is fetched only when the user explicitly asks for a refresh.

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { LastReviewPayload, ReviewPayload, SessionClonePayload } from "@purr/api-types";

import { isOnOrigin } from "@purr/github-refs";

import * as git from "./git.ts";
import type { GhRollupItem, PullRequest } from "./github.ts";
import type { CommitCheck } from "./providers/operations.ts";
import type { GitHubSession } from "./review.ts";
import type { SessionOwner } from "./cache.ts";
import { AccountChangedError, SignedOutError, type Account } from "./account/account.ts";
import { cacheDir, type PrRef } from "./sessions.ts";
import { isManagedCloneDir, repoGitDir } from "./hostStorage.ts";
import type { Ledger } from "./ledger.ts";
import { NO_CAPABILITIES } from "./providers/capabilities.ts";
import { githubSavedPullRequest, githubSessionChange } from "./providers/github/operations.ts";
import { commitChecksOf } from "./providers/github/status.ts";
import { isViewerSessionFileOf, sharedSessionFile, viewerSessionFile } from "./prFiles.ts";
import {
  composeReviewPayload,
  splitReviewPayload,
  type SharedReview,
  type ViewerReview,
} from "./prLayers.ts";

export const CACHE_VERSION = 3;

/** The previous single-file format, still read (and split) on load. */
const V2_CACHE_VERSION = 2;

type CachedPrincipal = { host: string; userId: string };

/** The PR's viewer-independent file: `<owner>__<repo>__<number>.json`. */
export interface CachedSharedFile {
  version: typeof CACHE_VERSION;
  cachedAt: string;
  snapshotId?: string;
  repo: string;
  pr: PullRequest;
  head: string;
  base: string;
  dir: string;
  clone?: SessionClonePayload;
  /** Stored as written: a check written before checks had a `kind` is GitHub's raw context. */
  commitChecks?: [string, (CommitCheck | GhRollupItem)[] | null][];
  review?: SharedReview;
  /** Pairs `review` with the one viewer `review` split from the same payload. */
  reviewId?: string;
  /**
   * Recent prior shared reviews at the same head/base keyed by their `reviewId` (capped at
   * `MAX_PRIOR_REVIEWS`), so switching A -> B -> A keeps A's paired viewer review restorable.
   */
  priorReviews?: Record<string, SharedReview>;
}

/** One principal's file: `<owner>__<repo>__<number>.viewer.<base64url userId>.json`. */
export interface CachedViewerFile {
  version: typeof CACHE_VERSION;
  cachedAt: string;
  principal: CachedPrincipal;
  /** The shared head and base these facts were computed against (the last
   * review's status and baseline, the review commits); a shared file at
   * another head or base leaves them unrestorable. */
  head: string;
  base: string;
  viewerLogin?: string | null;
  lastReview?: LastReviewPayload | null;
  reviewCommits?: string[];
  /** `undefined` (a cache file written before this field existed) reads as
   * "unknown, may page" — the same meaning `Session.reviewCommitsBefore`
   * gives it — never as "no more pages". */
  reviewCommitsBefore?: string | null;
  /** Normalized lowercase sorted "you" logins (>= 2 identities) when `lastReview` was computed. */
  you?: string[];
  review?: ViewerReview;
  /** The shared file's `reviewId` this `review` was split with. */
  reviewId?: string;
}

/** Version 2: one file holding the shared and the viewer data together. */
interface CachedV2File {
  version: typeof V2_CACHE_VERSION;
  cachedAt: string;
  snapshotId?: string;
  principal?: CachedPrincipal;
  repo: string;
  pr: PullRequest;
  head: string;
  base: string;
  dir: string;
  clone?: SessionClonePayload;
  viewerLogin?: string | null;
  lastReview?: LastReviewPayload | null;
  reviewCommits?: string[];
  reviewCommitsBefore?: string | null;
  /** Stored as written: a check written before checks had a `kind` is GitHub's raw context. */
  commitChecks?: [string, (CommitCheck | GhRollupItem)[] | null][];
  reviewPayload?: ReviewPayload;
}

export interface RestoredSessionEntry {
  session: GitHubSession;
  reviewPayload?: ReviewPayload;
}

export type RestoredOutcome = {
  outcome: "restored";
  session: GitHubSession;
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
  /** The session's provider keeps no answer of its own, so there is nothing to store. */
  | { outcome: "not-kept" }
  | { outcome: "disk-failed"; error: unknown };

export interface SessionWriteContext {
  principal: { host: string; userId: string; login?: string } | null;
  generation: number;
  viewerStale: boolean;
  /** Current "you" logins (>= 2 stored identities), so adding/removing an identity invalidates cached `lastReview`. */
  you?: readonly string[];
}

export interface SessionFileOps {
  cacheDir: () => string;
  existsSync: (path: string) => boolean;
  readdirSync: (path: string) => string[];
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
  /** Current "you" logins (>= 2 stored identities); when changed, cached `lastReview` is dropped and refreshed. */
  youLogins?: () => readonly string[] | undefined;
}

export interface SessionWriterDeps extends SessionFileOps {
  account: Pick<Account, "generation">;
}

export const defaultSessionCacheOps: SessionFileOps = {
  cacheDir,
  existsSync,
  readdirSync: (p) => readdirSync(p),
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

const isPrincipal = (value: unknown): value is CachedPrincipal =>
  isRecord(value) && typeof value.host === "string" && typeof value.userId === "string";

const hasSessionFields = (value: Record<string, unknown>): boolean =>
  typeof value.repo === "string" &&
  typeof value.head === "string" &&
  typeof value.base === "string" &&
  typeof value.dir === "string" &&
  isRecord(value.pr);

const isSharedFile = (value: unknown): value is CachedSharedFile =>
  isRecord(value) && value.version === CACHE_VERSION && hasSessionFields(value);

const isV2File = (value: unknown): value is CachedV2File =>
  isRecord(value) &&
  value.version === V2_CACHE_VERSION &&
  hasSessionFields(value) &&
  (value.principal === undefined || isPrincipal(value.principal));

const isViewerFile = (value: unknown): value is CachedViewerFile =>
  isRecord(value) &&
  value.version === CACHE_VERSION &&
  isPrincipal(value.principal) &&
  typeof value.head === "string" &&
  typeof value.base === "string";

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

/** Filepath for a given PR's shared session file: `<cacheDir>/sessions/<owner>__<repo>__<number>.json`. */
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
  return sharedSessionFile(sessionCacheDir(host, deps), ref);
};

/**
 * Filepath for one principal's viewer file:
 * `<cacheDir>/sessions/<owner>__<repo>__<number>.viewer.<id>.json`, where
 * `<id>` is the userId as base64url without padding (node ids contain `=`;
 * the encoding keeps distinct ids distinct and the name one path segment).
 */
export const sessionViewerFile = (
  ref: PrRef,
  host: string,
  userId: string,
  deps: SessionFileOps = defaultFileOps,
): string => viewerSessionFile(sessionCacheDir(normalizeHost(host), deps), ref, userId);

/** Every viewer file stored for a PR, whoever it belongs to. Throws when the directory cannot be listed. */
const listViewerFiles = (ref: PrRef, host: string, deps: SessionFileOps): string[] => {
  const dir = sessionCacheDir(host, deps);
  return deps
    .readdirSync(dir)
    .filter((name) => isViewerSessionFileOf(ref, name))
    .map((name) => join(dir, name));
};

/** {@link listViewerFiles}, reading an unlistable directory as holding none. */
const viewerFilesOf = (ref: PrRef, host: string, deps: SessionFileOps): string[] => {
  try {
    return listViewerFiles(ref, host, deps);
  } catch {
    return [];
  }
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

/** A stored session's shared part, whichever format it was read from. */
type SharedPart = Omit<CachedSharedFile, "version" | "cachedAt">;
/** A stored session's part for one principal. */
type ViewerPart = Omit<CachedViewerFile, "version" | "cachedAt">;

/** Maximum number of prior `reviewId` -> `SharedReview` entries retained at the same head/base. */
const MAX_PRIOR_REVIEWS = 3;

const normalizeYou = (logins?: readonly string[]): string[] | undefined => {
  if (!logins || logins.length < 2) return undefined;
  return [...new Set(logins.map((l) => l.toLowerCase()))].toSorted();
};

const sameYou = (a?: readonly string[], b?: readonly string[]): boolean => {
  const na = normalizeYou(a);
  const nb = normalizeYou(b);
  if (na === undefined && nb === undefined) return true;
  if (na === undefined || nb === undefined || na.length !== nb.length) return false;
  return na.every((v, i) => v === nb[i]);
};

const sanitizePriorReviews = (raw: unknown): Record<string, SharedReview> | undefined => {
  if (!isRecord(raw)) return undefined;
  const entries = Object.entries(raw).filter(([, v]) => isRecord(v));
  if (entries.length === 0) return undefined;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated record values written by purr
  return Object.fromEntries(entries.slice(-MAX_PRIOR_REVIEWS)) as Record<string, SharedReview>;
};

/** The answer when which `reviewId`s are still paired with cannot be known. */
const UNKNOWN_REFERENCES = "unknown";
type ReviewReferences = ReadonlySet<string> | typeof UNKNOWN_REFERENCES;

const isMissingFile = (error: unknown): boolean => isRecord(error) && error.code === "ENOENT";

/**
 * The `reviewId`s that this PR's viewer files written at this head and base
 * pair with. `committed` names the principal whose viewer file this same
 * save rewrites against the new shared review; only that file is skipped.
 * A directory that cannot be listed, or a viewer file that exists but cannot
 * be read or parsed, answers `unknown`: nothing may be dropped on its account.
 */
const referencedReviewIds = (
  ref: PrRef,
  host: string,
  deps: SessionFileOps,
  committed: string | null,
  span: { head: string; base: string },
): ReviewReferences => {
  const committedFile = committed === null ? null : sessionViewerFile(ref, host, committed, deps);
  let files: string[];
  try {
    files = listViewerFiles(ref, host, deps);
  } catch {
    return UNKNOWN_REFERENCES;
  }
  const held = new Set<string>();
  for (const file of files) {
    if (file === committedFile) continue;
    let parsed: unknown;
    try {
      parsed = readJsonFile(file, deps);
    } catch (error) {
      // A file removed since the listing pairs with nothing.
      if (isMissingFile(error)) continue;
      return UNKNOWN_REFERENCES;
    }
    if (!isViewerFile(parsed)) return UNKNOWN_REFERENCES;
    if (parsed.head === span.head && parsed.base === span.base && parsed.reviewId !== undefined) {
      held.add(parsed.reviewId);
    }
  }
  return held;
};

/**
 * The shared review fields after storing `nextReview`. An unchanged review
 * keeps its id and prior reviews as they are, with no file read. A changed
 * one gets a new id; the reviews it replaces at the same head and base are
 * kept only while `references()` (asked only then) says a viewer file still
 * pairs with them.
 */
const nextSharedReview = (
  existing: SharedPart | null | undefined,
  nextHead: string,
  nextBase: string,
  nextReview: SharedReview,
  references: () => ReviewReferences,
): { review: SharedReview; reviewId: string; priorReviews?: Record<string, SharedReview> } => {
  const sameSpan = existing?.head === nextHead && existing.base === nextBase;
  if (
    sameSpan &&
    existing.review !== undefined &&
    existing.reviewId !== undefined &&
    isDeepStrictEqual(existing.review, nextReview)
  ) {
    return {
      review: nextReview,
      reviewId: existing.reviewId,
      ...(existing.priorReviews ? { priorReviews: existing.priorReviews } : {}),
    };
  }
  const current: [string, SharedReview][] =
    sameSpan && existing.review !== undefined && existing.reviewId !== undefined
      ? [[existing.reviewId, existing.review]]
      : [];
  const replaced = [
    ...(sameSpan ? Object.entries(existing.priorReviews ?? {}) : []).filter(
      ([id]) => id !== current[0]?.[0],
    ),
    ...current,
  ];
  const held: ReviewReferences = replaced.length > 0 ? references() : new Set();
  const kept = (
    held === UNKNOWN_REFERENCES ? replaced : replaced.filter(([id]) => held.has(id))
  ).slice(-MAX_PRIOR_REVIEWS);
  return {
    review: nextReview,
    reviewId: randomUUID(),
    ...(kept.length > 0 ? { priorReviews: Object.fromEntries(kept) } : {}),
  };
};

interface StoredSession {
  shared: SharedPart;
  /** The reading principal's part; null when none is stored for them. */
  viewer: ViewerPart | null;
  /** True when the stored viewer file's `you` set differs from the current `you` set. */
  youStale?: boolean;
  /** Read from a version-2 file, which the next write replaces. */
  v2: boolean;
}

type StoredRead =
  | { kind: "none" }
  | { kind: "malformed"; detail: string }
  | { kind: "ok"; stored: StoredSession };

type ReadingPrincipal = { host: string; userId: string; login?: string } | null;

const samePrincipal = (a: CachedPrincipal, b: CachedPrincipal): boolean =>
  a.host === b.host && a.userId === b.userId;

const sharedPartOf = (
  data: CachedSharedFile | CachedV2File,
  review: { review: SharedReview; reviewId: string } | null,
): SharedPart => {
  const priorReviews = "priorReviews" in data ? sanitizePriorReviews(data.priorReviews) : undefined;
  return {
    ...(data.snapshotId !== undefined ? { snapshotId: data.snapshotId } : {}),
    repo: data.repo,
    pr: data.pr,
    head: data.head,
    base: data.base,
    dir: data.dir,
    ...(data.clone !== undefined ? { clone: data.clone } : {}),
    ...(data.commitChecks !== undefined ? { commitChecks: data.commitChecks } : {}),
    ...review,
    ...(priorReviews ? { priorReviews } : {}),
  };
};

const viewerPartOf = (
  principal: CachedPrincipal,
  data: CachedViewerFile | CachedV2File,
  review: { review: ViewerReview; reviewId: string } | null,
): ViewerPart => {
  const you = "you" in data && Array.isArray(data.you) ? normalizeYou(data.you) : undefined;
  return {
    principal: { host: principal.host, userId: principal.userId },
    head: data.head,
    base: data.base,
    ...(data.viewerLogin !== undefined ? { viewerLogin: data.viewerLogin } : {}),
    ...(data.lastReview !== undefined ? { lastReview: data.lastReview } : {}),
    ...(data.reviewCommits !== undefined ? { reviewCommits: data.reviewCommits } : {}),
    ...(data.reviewCommitsBefore !== undefined
      ? { reviewCommitsBefore: data.reviewCommitsBefore }
      : {}),
    ...(you ? { you } : {}),
    ...review,
  };
};

/** `review` and `reviewId` together, or nothing: one never travels without the other. */
const pairedReview = <T>(
  review: T | undefined,
  reviewId: string | undefined,
): { review: T; reviewId: string } | null =>
  review !== undefined && reviewId !== undefined ? { review, reviewId } : null;

const readJsonFile = (path: string, deps: SessionFileOps): unknown =>
  JSON.parse(deps.readFileSync(path, "utf8"));

/**
 * The principal's viewer file, if one is stored, records that principal, and
 * was written against the shared file's head and base.
 */
const readViewerFile = (
  ref: PrRef,
  host: string,
  deps: SessionFileOps,
  principal: CachedPrincipal,
  shared: { head: string; base: string },
): ViewerPart | null => {
  const file = sessionViewerFile(ref, host, principal.userId, deps);
  if (!deps.existsSync(file)) return null;
  try {
    const parsed = readJsonFile(file, deps);
    if (
      !isViewerFile(parsed) ||
      !samePrincipal(parsed.principal, principal) ||
      parsed.head !== shared.head ||
      parsed.base !== shared.base
    ) {
      return null;
    }
    return viewerPartOf(parsed.principal, parsed, pairedReview(parsed.review, parsed.reviewId));
  } catch {
    return null;
  }
};

/**
 * Splits a version-2 file in memory. Its viewer part is kept only under the
 * rules that file was written for: a recorded principal must match, and a
 * file with none (older still) must name the principal's login.
 */
const splitV2File = (data: CachedV2File, principal: ReadingPrincipal): StoredSession => {
  let layers: { shared: SharedReview; viewer: ViewerReview } | null = null;
  try {
    layers = data.reviewPayload ? splitReviewPayload(data.reviewPayload) : null;
  } catch {
    // A v2 payload was stored unvalidated; one the split cannot read is dropped.
  }
  const reviewId = layers ? randomUUID() : undefined;
  const keepViewer =
    principal !== null &&
    (data.principal === undefined
      ? data.viewerLogin != null &&
        principal.login !== undefined &&
        data.viewerLogin.toLowerCase() === principal.login.toLowerCase()
      : samePrincipal(data.principal, principal));
  return {
    shared: sharedPartOf(data, pairedReview(layers?.shared, reviewId)),
    viewer: keepViewer
      ? viewerPartOf(principal, data, pairedReview(layers?.viewer, reviewId))
      : null,
    v2: true,
  };
};

/**
 * Reads a PR's stored session: the shared file and the reading principal's
 * viewer file (a v2 file is split in memory, a v3 viewer file preferred).
 */
const readStored = (
  ref: PrRef,
  host: string,
  deps: SessionFileOps,
  principal: ReadingPrincipal,
  currentYou?: readonly string[],
): StoredRead => {
  const file = sessionCacheFile(ref, host, deps);
  if (!deps.existsSync(file)) return { kind: "none" };
  let parsed: unknown;
  try {
    parsed = readJsonFile(file, deps);
  } catch (err) {
    return { kind: "malformed", detail: err instanceof Error ? err.message : String(err) };
  }
  if (!isSharedFile(parsed) && !isV2File(parsed)) {
    return { kind: "malformed", detail: "invalid cached session schema" };
  }
  const applyYou = (
    viewer: ViewerPart | null,
  ): { viewer: ViewerPart | null; youStale: boolean } => {
    if (!viewer || sameYou(viewer.you, currentYou)) return { viewer, youStale: false };
    const { lastReview: _lr, reviewCommits: _rc, reviewCommitsBefore: _rcb, ...rest } = viewer;
    return { viewer: rest, youStale: true };
  };
  if (isSharedFile(parsed)) {
    const shared = sharedPartOf(parsed, pairedReview(parsed.review, parsed.reviewId));
    const { viewer, youStale } = applyYou(
      principal ? readViewerFile(ref, host, deps, principal, parsed) : null,
    );
    return {
      kind: "ok",
      stored: { shared, viewer, ...(youStale ? { youStale: true } : {}), v2: false },
    };
  }
  // While the shared file is still v2, it alone is the committed session: a
  // v3 viewer file beside it either predates it (a downgrade, then an
  // upgrade) or is the first half of a conversion whose shared half never
  // landed. Neither can pair with the v2 review, so the v2 file's own viewer
  // part is read, and the next save completes the conversion.
  const stored = splitV2File(parsed, principal);
  const { viewer, youStale } = applyYou(stored.viewer);
  return {
    kind: "ok",
    stored: { ...stored, viewer, ...(youStale ? { youStale: true } : {}) },
  };
};

/** A payload is composed only from two parts split from the same payload. */
const composeStoredReview = ({ shared, viewer }: StoredSession): ReviewPayload | undefined => {
  if (viewer?.review === undefined || viewer.reviewId === undefined) return undefined;
  const matchedShared =
    viewer.reviewId === shared.reviewId ? shared.review : shared.priorReviews?.[viewer.reviewId];
  return matchedShared !== undefined
    ? composeReviewPayload(matchedShared, viewer.review)
    : undefined;
};

const writeFileAtomic = (
  file: string,
  payload: CachedSharedFile | CachedViewerFile,
  host: string,
  deps: SessionWriterDeps,
  context: SessionWriteContext,
): SessionWriteResult => {
  let temp: string | null = null;
  try {
    deps.mkdirSync(sessionCacheDir(host, deps), { recursive: true });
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

const writeSharedFile = (
  ref: PrRef,
  shared: SharedPart,
  host: string,
  deps: SessionWriterDeps,
  context: SessionWriteContext,
): SessionWriteResult =>
  writeFileAtomic(
    sessionCacheFile(ref, host, deps),
    { version: CACHE_VERSION, cachedAt: new Date().toISOString(), ...shared },
    host,
    deps,
    context,
  );

const writeViewerFile = (
  ref: PrRef,
  viewer: ViewerPart,
  host: string,
  deps: SessionWriterDeps,
  context: SessionWriteContext,
): SessionWriteResult =>
  writeFileAtomic(
    sessionViewerFile(ref, host, viewer.principal.userId, deps),
    { version: CACHE_VERSION, cachedAt: new Date().toISOString(), ...viewer },
    host,
    deps,
    context,
  );

/**
 * Writes the principal's viewer file, then the shared file. With no viewer
 * part to write (viewerStale, or no principal) only the shared file is
 * written — it holds no viewer data — and a refused viewer part reads as
 * `stale-aborted`.
 */
const writeStored = (
  ref: PrRef,
  shared: SharedPart,
  viewer: ViewerPart | "refused" | "none",
  host: string,
  deps: SessionWriterDeps,
  context: SessionWriteContext,
): SessionWriteResult => {
  if (typeof viewer === "object") {
    const viewerResult = writeViewerFile(ref, viewer, host, deps, context);
    if (viewerResult.outcome !== "written") return viewerResult;
  }
  const sharedResult = writeSharedFile(ref, shared, host, deps, context);
  return viewer === "refused" && sharedResult.outcome === "written"
    ? { outcome: "stale-aborted" }
    : sharedResult;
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
 * A stored PR whose bot author's URL is not on the configured host's web origin loses that
 * URL: sessions saved before purr kept GitHub's own URL carry a synthetic
 * `https://github.com/apps/<login>`, wrong on Enterprise. The byline then links on the
 * origin, as for an author GitHub gave no URL for.
 */
const withAuthorUrlOnOrigin = (pr: PullRequest, origin: string): PullRequest => {
  const author = pr.author;
  if (author?.url === undefined || isOnOrigin(author.url, origin)) return pr;
  const { url: _stale, ...rest } = author;
  return { ...pr, author: rest };
};

/**
 * Loads a cached session from disk if valid and intact.
 * Validates that the local clone directory still exists, origin matches, and
 * both base and head commits are resolvable in the local repository.
 * Viewer fields come only from the current principal's viewer file; without
 * one the session restores `viewerStale` with none of them.
 */
export const loadSession = async (
  ref: PrRef,
  ledger: Ledger,
  account: Account,
  deps: SessionCacheDeps,
): Promise<SessionLoadResult> => {
  const host = account.host().host;
  const curState = account.state();
  const curPrincipal = curState.kind === "signed-in" ? curState.principal : null;

  const read = readStored(ref, host, deps, curPrincipal, deps.youLogins?.());
  if (read.kind === "none") {
    return { outcome: "no-file" };
  }
  if (read.kind === "malformed") {
    return { outcome: "unrestorable", reason: "malformed", detail: read.detail };
  }
  const { shared: data, viewer } = read.stored;

  const { dir, head, base, repo } = data;
  if (!deps.existsSync(dir)) {
    return { outcome: "unrestorable", reason: "clone" };
  }
  // Git runs where the stored directory really leads, from the first probe on; ownership
  // keeps the stored spelling.
  const gitDir = repoGitDir(dir);

  try {
    const remote = await deps.remoteRepoOf(gitDir);
    if (!sameRepo(remote, repo)) {
      return { outcome: "unrestorable", reason: "origin" };
    }
  } catch (err) {
    if (err instanceof AccountChangedError || err instanceof SignedOutError) throw err;
    return { outcome: "unrestorable", reason: "origin" };
  }

  // Validate that local git clone actually has the base and head commits
  try {
    if (!(await deps.hasCommit(base, gitDir))) {
      return { outcome: "unrestorable", reason: "base" };
    }
  } catch (err) {
    if (err instanceof AccountChangedError || err instanceof SignedOutError) throw err;
    return { outcome: "unrestorable", reason: "base" };
  }

  try {
    if (!(await deps.hasCommit(head, gitDir))) {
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

  const commitChecks: Map<string, CommitCheck[] | null> | undefined = data.commitChecks
    ? commitChecksOf(new Map(data.commitChecks))
    : undefined;

  const snapshotId =
    typeof data.snapshotId === "string"
      ? data.snapshotId
      : (() => {
          const id = randomUUID();
          persistSnapshotId(ref, host, id, deps);
          return id;
        })();

  const owner: SessionOwner = { scope: deps.owner.scope, account };

  const session: GitHubSession = {
    snapshotId,
    repo: data.repo,
    // Mapped with no capabilities here: the owner maps it again with its provider's column.
    ...githubSessionChange(withAuthorUrlOnOrigin(data.pr, account.host().web), NO_CAPABILITIES),
    head: data.head,
    base: data.base,
    ...(data.pr.commitsEndCursor ? { commitsPaging: "failed" } : {}),
    state,
    ledger,
    dir: gitDir,
    clone,
    owner,
    account: owner.account,
    ...(viewer && curPrincipal ? { principal: curPrincipal } : {}),
    ...(viewer?.viewerLogin !== undefined ? { viewerLogin: viewer.viewerLogin ?? undefined } : {}),
    ...(viewer?.lastReview !== undefined ? { lastReview: viewer.lastReview } : {}),
    ...(viewer?.reviewCommits !== undefined ? { reviewCommits: viewer.reviewCommits } : {}),
    ...(viewer?.reviewCommitsBefore !== undefined
      ? { reviewCommitsBefore: viewer.reviewCommitsBefore }
      : {}),
    ...(commitChecks ? { commitChecks } : {}),
  };

  if (session.owner.account !== session.account) {
    throw new Error("invariant: session.owner.account === session.account");
  }

  const reviewPayload = composeStoredReview(read.stored);

  return {
    outcome: "restored",
    session,
    ...(reviewPayload ? { reviewPayload } : {}),
    viewerStale: viewer === null || read.stored.youStale === true,
  };
};
/**
 * Writes or updates the session cache on disk, preserving any previously saved
 * review payload if not explicitly replaced. The shared file is written even
 * while `viewerStale` (it holds no viewer data); the viewer file is not.
 */
export const saveSession = (
  ref: PrRef,
  session: GitHubSession,
  reviewPayload: ReviewPayload | undefined,
  host: string,
  deps: SessionWriterDeps,
  context: SessionWriteContext,
): SessionWriteResult => {
  // Pre-write fence on generation
  if (deps.account.generation() !== context.generation) {
    return { outcome: "stale-aborted" };
  }
  const { source } = session;
  if (source.provider !== "github") return { outcome: "not-kept" };

  const normHost = normalizeHost(host);
  const read = readStored(ref, normHost, deps, context.principal);
  const existing = read.kind === "ok" ? read.stored : null;
  const commitChecks: [string, (CommitCheck | GhRollupItem)[] | null][] | undefined =
    session.commitChecks ? [...session.commitChecks.entries()] : existing?.shared.commitChecks;

  const layers = reviewPayload ? splitReviewPayload(reviewPayload) : null;
  const sharedReviewFields = layers
    ? nextSharedReview(existing?.shared, session.head, session.base, layers.shared, () =>
        referencedReviewIds(
          ref,
          normHost,
          deps,
          // The viewer file is rewritten with the new review only when not
          // viewerStale and a principal is reading.
          !context.viewerStale && context.principal ? context.principal.userId : null,
          session,
        ),
      )
    : existing?.shared.head === session.head && existing.shared.base === session.base
      ? {
          ...pairedReview(existing.shared.review, existing.shared.reviewId),
          ...(existing.shared.priorReviews ? { priorReviews: existing.shared.priorReviews } : {}),
        }
      : null;

  const shared: SharedPart = {
    snapshotId: session.snapshotId,
    repo: session.repo,
    // GitHub's answer with what the session learned since: what this file has always stored.
    pr: githubSavedPullRequest(source, session.pr),
    head: session.head,
    base: session.base,
    dir: session.dir,
    ...(session.clone ? { clone: session.clone } : {}),
    ...(commitChecks ? { commitChecks } : {}),
    ...sharedReviewFields,
  };

  // The Stale-Viewer Invariant: no viewer data is written while viewerStale.
  if (context.viewerStale) {
    return writeStored(ref, shared, "refused", normHost, deps, context);
  }
  if (!context.principal) {
    return writeStored(ref, shared, "none", normHost, deps, context);
  }

  const you = normalizeYou(context.you);
  const viewer: ViewerPart = {
    principal: { host: context.principal.host, userId: context.principal.userId },
    head: session.head,
    base: session.base,
    ...(session.viewerLogin !== undefined ? { viewerLogin: session.viewerLogin } : {}),
    ...(session.lastReview !== undefined ? { lastReview: session.lastReview } : {}),
    ...(session.reviewCommits !== undefined ? { reviewCommits: session.reviewCommits } : {}),
    ...(session.reviewCommitsBefore !== undefined
      ? { reviewCommitsBefore: session.reviewCommitsBefore }
      : {}),
    ...(you ? { you } : {}),
    // The principal's previous review part is kept only while still paired.
    ...(layers && sharedReviewFields?.reviewId
      ? pairedReview(layers.viewer, sharedReviewFields.reviewId)
      : pairedReview(existing?.viewer?.review, existing?.viewer?.reviewId)),
  };

  return writeStored(ref, shared, viewer, normHost, deps, context);
};

/**
 * Loads only the cached review payload from disk, if present: the shared
 * review composed with `principal`'s viewer review split from the same
 * payload, read under the same rules as `loadSession` (the viewer file must
 * record that principal and the shared file's head and base).
 */
export const loadReviewPayload = (
  ref: PrRef,
  principal: ReadingPrincipal,
  hostOrDeps?: string | SessionFileOps,
  explicitDeps?: SessionFileOps,
): ReviewPayload | null => {
  const { host, deps } = resolveHostAndDeps(hostOrDeps, explicitDeps);
  const read = readStored(ref, host, deps, principal);
  return read.kind === "ok" ? (composeStoredReview(read.stored) ?? null) : null;
};

/** Updates or records the review payload: its shared part and the principal's viewer part. */
export const saveReviewPayload = (
  ref: PrRef,
  reviewPayload: ReviewPayload,
  host: string,
  deps: SessionWriterDeps,
  context: SessionWriteContext,
): SessionWriteResult => {
  if (deps.account.generation() !== context.generation) {
    return { outcome: "stale-aborted" };
  }
  const normHost = normalizeHost(host);
  const read = readStored(ref, normHost, deps, context.principal);
  if (read.kind !== "ok") return { outcome: "stale-aborted" };
  const { shared, viewer } = read.stored;

  const layers = splitReviewPayload(reviewPayload);
  const sharedReviewFields = nextSharedReview(shared, shared.head, shared.base, layers.shared, () =>
    referencedReviewIds(
      ref,
      normHost,
      deps,
      // The viewer file is rewritten with the new review only when not
      // viewerStale, a principal is reading, and a viewer part is stored.
      !context.viewerStale && context.principal && viewer ? context.principal.userId : null,
      shared,
    ),
  );
  const { priorReviews: _oldPrior, ...sharedWithoutPrior } = shared;
  const nextShared: SharedPart = { ...sharedWithoutPrior, ...sharedReviewFields };

  // No viewer data while viewerStale, nor into a viewer part never stored
  // for this principal (the session file belonged to someone else).
  if (context.viewerStale) {
    return writeStored(ref, nextShared, "refused", normHost, deps, context);
  }
  if (!context.principal) {
    return writeStored(ref, nextShared, "none", normHost, deps, context);
  }
  if (!viewer) {
    return writeStored(ref, nextShared, "refused", normHost, deps, context);
  }
  const nextViewer: ViewerPart = {
    ...viewer,
    review: layers.viewer,
    reviewId: sharedReviewFields.reviewId,
  };
  return writeStored(ref, nextShared, nextViewer, normHost, deps, context);
};

/**
 * Clears the principal's cached viewer review, forcing the next review read
 * to fetch fresh from GitHub; the shared review stays.
 */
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
  const read = readStored(ref, normHost, deps, context.principal);
  if (read.kind !== "ok") return { outcome: "written" };
  const { shared, viewer, v2 } = read.stored;
  if (!viewer || viewer.review === undefined) return { outcome: "written" };

  const { review: _review, reviewId: _reviewId, ...rest } = viewer;
  const viewerResult = writeViewerFile(ref, rest, normHost, deps, context);
  // A v2 file still holds the payload; replacing it keeps the clear.
  if (viewerResult.outcome !== "written" || !v2) return viewerResult;
  return writeSharedFile(ref, shared, normHost, deps, context);
};

/** Removes a PR's shared file and every viewer file (e.g. when clone was evicted). */
export const deleteSession = (
  ref: PrRef,
  hostOrDeps?: string | SessionFileOps,
  explicitDeps?: SessionFileOps,
): void => {
  const { host, deps } = resolveHostAndDeps(hostOrDeps, explicitDeps);
  for (const file of [sessionCacheFile(ref, host, deps), ...viewerFilesOf(ref, host, deps)]) {
    try {
      if (deps.existsSync(file)) {
        deps.unlinkSync(file);
      }
    } catch {
      // Ignore deletion errors
    }
  }
};
