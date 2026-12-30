import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MovesResponse, WhitespaceMode } from "@purr/api-types";
import {
  defaultDiskCacheDeps,
  sweepCacheDir,
  touchEntry,
  writeFileAtomic,
  type CacheSweepResult,
  type DiskCacheDeps,
} from "./diskCache.ts";
import * as movedCode from "./movedCode.ts";
import { ownedChangeCacheDirs, requireCanonical } from "./providers/local/namespace.ts";
import { cacheDir as defaultCacheDir } from "./sessions.ts";

const detectorVersionCandidate: unknown =
  "DETECTOR_VERSION" in movedCode ? movedCode.DETECTOR_VERSION : undefined;
export const DETECTOR_VERSION =
  typeof detectorVersionCandidate === "string" ? detectorVersionCandidate : "v1";

export const DEFAULT_MAX_CACHE_BYTES = 50 * 1024 * 1024; // 50 MB

export interface MoveCacheDeps extends DiskCacheDeps {
  cacheDir: () => string;
  readFileSync: (path: string, encoding: "utf8") => string;
}

export const defaultMoveCacheDeps: MoveCacheDeps = {
  ...defaultDiskCacheDeps,
  cacheDir: defaultCacheDir,
  readFileSync: (p) => readFileSync(p, "utf8"),
};

export const normalizeRepoKey = (repo: string): string => {
  const trimmed = repo.trim().replace(/^[/\\+]+|[/\\+]+$/g, "");
  return trimmed || "unknown";
};

/**
 * Whose moves an entry holds: GitHub's `owner/repo` (or a clone's name), under the move cache's
 * root; or a local change's own cache directory, in its provider's namespace.
 */
export type MoveCacheKey = string | { readonly dir: string };

/**
 * Resolves the cache file path:
 * PURR_CACHE_DIR/moves/<repo>/<base>-<head>-<detectorVersion>[-<outlineVersion>][-ws-hidden].json,
 * or <dir>/moves/<base>-<head>-… for a local change's own directory
 */
export const getMoveCacheFilePath = (
  repo: MoveCacheKey,
  baseRev: string,
  headRev: string,
  detectorVersion: string = DETECTOR_VERSION,
  deps: MoveCacheDeps = defaultMoveCacheDeps,
  outlineVersion?: string,
  whitespaceMode: WhitespaceMode = "shown",
): string => {
  const versionKey = outlineVersion ? `${detectorVersion}-${outlineVersion}` : detectorVersion;
  const modeSuffix = whitespaceMode === "hidden" ? "-ws-hidden" : "";
  const file = `${baseRev}-${headRev}-${versionKey}${modeSuffix}.json`;
  if (typeof repo !== "string") {
    // A local change's own directory is used only where it really leads: a planted link fails
    // the read or write as a miss.
    const path = join(repo.dir, "moves", file);
    requireCanonical(path);
    return path;
  }
  return join(deps.cacheDir(), "moves", ...normalizeRepoKey(repo).split(/[/\\]+/), file);
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isLine = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) > 0;

const isMoveLocation = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.path === "string" &&
  value.path !== "" &&
  isLine(value.startLine) &&
  isLine(value.endLine) &&
  value.startLine <= value.endLine;

const isMove = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.id === "string" &&
  (value.kind === "exact" || value.kind === "edited") &&
  isMoveLocation(value.source) &&
  isMoveLocation(value.target);

export const isMovesResponse = (value: unknown): value is MovesResponse => {
  if (!isRecord(value)) return false;
  return (
    typeof value.base === "string" &&
    typeof value.head === "string" &&
    Array.isArray(value.moves) &&
    value.moves.every(isMove) &&
    typeof value.limited === "boolean" &&
    typeof value.complete === "boolean" &&
    typeof value.skippedFiles === "number" &&
    Array.isArray(value.skippedPaths)
  );
};

/** Whether `dir` is where its path says, no link on the way: the only moves a sweep may evict. */
const leadsWhereNamed = (dir: string): boolean => {
  try {
    requireCanonical(dir);
    return true;
  } catch {
    return false;
  }
};

export type MoveCacheSweepResult = CacheSweepResult;

export class MoveCache {
  private deps: MoveCacheDeps;
  private maxBytes: number;
  private outlineVersion?: string;

  constructor(options?: {
    deps?: MoveCacheDeps;
    maxBytes?: number;
    skipStartupSweep?: boolean;
    outlineVersion?: string;
  }) {
    this.deps = options?.deps ?? defaultMoveCacheDeps;
    this.maxBytes = options?.maxBytes ?? DEFAULT_MAX_CACHE_BYTES;
    this.outlineVersion = options?.outlineVersion;

    if (!options?.skipStartupSweep && process.env.PURR_GC !== "0") {
      // Deferred, unref'd startup sweep matching storage janitor pattern
      setTimeout(() => {
        void this.sweep();
      }, 0).unref();
    }
  }

  /**
   * Reads a moves entry from disk.
   * A corrupt, truncated, or unreadable entry is a MISS (returns null), never a crash.
   */
  read(
    repo: MoveCacheKey,
    baseRev: string,
    headRev: string,
    detectorVersion: string = DETECTOR_VERSION,
    whitespaceMode: WhitespaceMode = "shown",
  ): MovesResponse | null {
    try {
      const filePath = getMoveCacheFilePath(
        repo,
        baseRev,
        headRev,
        detectorVersion,
        this.deps,
        this.outlineVersion,
        whitespaceMode,
      );
      if (!this.deps.existsSync(filePath)) {
        return null;
      }

      const raw = this.deps.readFileSync(filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);

      if (!isMovesResponse(parsed)) {
        return null;
      }

      // Update mtime for LRU tracking on read if supported
      touchEntry(filePath, this.deps);

      return parsed;
    } catch {
      // Corrupt, unparseable, or truncated file is a clean cache miss
      return null;
    }
  }

  /**
   * Writes a moves entry to disk atomically via temporary file and rename.
   * Enforces sequence-based ordering:
   * - A complete result (complete: true) cannot be replaced by an incomplete one (complete: false).
   * - A stale out-of-order write with an older sequence cannot overwrite a newer sequence.
   * Move count is never compared; a newer consolidated run may legitimately have fewer moves.
   * Does not crash on disk errors.
   */
  write(
    repo: MoveCacheKey,
    baseRev: string,
    headRev: string,
    detectorVersion: string = DETECTOR_VERSION,
    entry: MovesResponse & { seq?: number },
    whitespaceMode: WhitespaceMode = "shown",
  ): boolean {
    try {
      const filePath = getMoveCacheFilePath(
        repo,
        baseRev,
        headRev,
        detectorVersion,
        this.deps,
        this.outlineVersion,
        whitespaceMode,
      );

      // Monotonic sequence check against existing on-disk entry
      if (this.deps.existsSync(filePath)) {
        try {
          const raw = this.deps.readFileSync(filePath, "utf8");
          const existing: unknown = JSON.parse(raw);
          if (isMovesResponse(existing)) {
            // 1. A complete result cannot be replaced by an incomplete one
            if (existing.complete && !entry.complete) {
              return false;
            }
            // 2. Monotonic sequence ordering: reject stale writes with older sequence
            const existingSeq =
              "seq" in existing && typeof existing.seq === "number" ? existing.seq : undefined;
            if (
              typeof existingSeq === "number" &&
              typeof entry.seq === "number" &&
              entry.seq < existingSeq
            ) {
              return false;
            }
          }
        } catch {
          // If existing is corrupt or unreadable, allow overwriting it with valid entry
        }
      }

      writeFileAtomic(filePath, JSON.stringify(entry), this.deps);
      return true;
    } catch {
      // Best-effort disk write
      return false;
    }
  }

  /**
   * Size-capped LRU eviction sweep across PURR_CACHE_DIR/moves and every local change's own
   * moves (`ownedChangeCacheDirs`), one budget for all. Only this state directory's changes:
   * another purr's sharing the cache directory keeps its own.
   * Evicts oldest entries by mtime until total size is within maxBytes.
   */
  sweep(maxBytes: number = this.maxBytes): MoveCacheSweepResult {
    return sweepCacheDir(
      [join(this.deps.cacheDir(), "moves"), ...this.localMoveDirs()],
      maxBytes,
      this.deps,
    );
  }

  /**
   * Every local change's moves directory: only those, never the rest of a change's cache or its
   * repository, which the sweep's empty-directory removal must not walk.
   */
  private localMoveDirs(): string[] {
    const subdirs = (dir: string): string[] => {
      try {
        return this.deps
          .readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(dir, entry.name));
      } catch {
        return [];
      }
    };
    return ownedChangeCacheDirs(this.deps.cacheDir(), subdirs)
      .map((cache) => join(cache, "moves"))
      .filter((dir) => this.deps.existsSync(dir) && leadsWhereNamed(dir));
  }
}
