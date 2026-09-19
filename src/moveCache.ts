import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { dirname, join } from "node:path";
import type { MovesResponse } from "@purr/api-types";
import * as movedCode from "./movedCode.ts";
import { cacheDir as defaultCacheDir } from "./sessions.ts";

const detectorVersionCandidate: unknown =
  "DETECTOR_VERSION" in movedCode ? movedCode.DETECTOR_VERSION : undefined;
export const DETECTOR_VERSION =
  typeof detectorVersionCandidate === "string" ? detectorVersionCandidate : "v1";

export const DEFAULT_MAX_CACHE_BYTES = 50 * 1024 * 1024; // 50 MB

export interface MoveCacheDeps {
  cacheDir: () => string;
  existsSync: (path: string) => boolean;
  readFileSync: (path: string, encoding: "utf8") => string;
  writeFileSync: (path: string, content: string) => void;
  renameSync: (oldPath: string, newPath: string) => void;
  unlinkSync: (path: string) => void;
  mkdirSync: (path: string, options: { recursive: boolean }) => void;
  readdirSync: (path: string, options: { withFileTypes: true }) => Dirent[];
  statSync: (path: string) => { size: number; mtimeMs: number; isDirectory: () => boolean };
  utimesSync?: (path: string, atime: Date | number, mtime: Date | number) => void;
}

export const defaultMoveCacheDeps: MoveCacheDeps = {
  cacheDir: defaultCacheDir,
  existsSync,
  readFileSync: (p) => readFileSync(p, "utf8"),
  writeFileSync,
  renameSync,
  unlinkSync,
  mkdirSync,
  readdirSync: (p, opts) => readdirSync(p, opts),
  statSync: (p) => statSync(p),
  utimesSync,
};

export const normalizeRepoKey = (repo: string): string => {
  const trimmed = repo.trim().replace(/^[/\\+]+|[/\\+]+$/g, "");
  return trimmed || "unknown";
};

/**
 * Resolves the cache file path:
 * PURR_CACHE_DIR/moves/<repo>/<base>-<head>-<detectorVersion>.json
 */
export const getMoveCacheFilePath = (
  repo: string,
  baseRev: string,
  headRev: string,
  detectorVersion: string = DETECTOR_VERSION,
  deps: MoveCacheDeps = defaultMoveCacheDeps,
): string => {
  const repoSegments = normalizeRepoKey(repo).split(/[/\\]+/);
  return join(
    deps.cacheDir(),
    "moves",
    ...repoSegments,
    `${baseRev}-${headRev}-${detectorVersion}.json`,
  );
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export const isMovesResponse = (value: unknown): value is MovesResponse => {
  if (!isRecord(value)) return false;
  return (
    typeof value.base === "string" &&
    typeof value.head === "string" &&
    Array.isArray(value.moves) &&
    typeof value.limited === "boolean" &&
    typeof value.complete === "boolean" &&
    typeof value.skippedFiles === "number" &&
    Array.isArray(value.skippedPaths)
  );
};

export interface MoveCacheSweepResult {
  totalBytes: number;
  freedBytes: number;
  evictedFiles: string[];
}

export class MoveCache {
  private deps: MoveCacheDeps;
  private maxBytes: number;

  constructor(options?: { deps?: MoveCacheDeps; maxBytes?: number; skipStartupSweep?: boolean }) {
    this.deps = options?.deps ?? defaultMoveCacheDeps;
    this.maxBytes = options?.maxBytes ?? DEFAULT_MAX_CACHE_BYTES;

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
    repo: string,
    baseRev: string,
    headRev: string,
    detectorVersion: string = DETECTOR_VERSION,
  ): MovesResponse | null {
    try {
      const filePath = getMoveCacheFilePath(repo, baseRev, headRev, detectorVersion, this.deps);
      if (!this.deps.existsSync(filePath)) {
        return null;
      }

      const raw = this.deps.readFileSync(filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);

      if (!isMovesResponse(parsed)) {
        return null;
      }

      // Update mtime for LRU tracking on read if supported
      try {
        if (this.deps.utimesSync) {
          const now = new Date();
          this.deps.utimesSync(filePath, now, now);
        }
      } catch {
        // Best-effort atime/mtime touch
      }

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
    repo: string,
    baseRev: string,
    headRev: string,
    detectorVersion: string = DETECTOR_VERSION,
    entry: MovesResponse & { seq?: number },
  ): boolean {
    try {
      const filePath = getMoveCacheFilePath(repo, baseRev, headRev, detectorVersion, this.deps);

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

      const dir = dirname(filePath);
      this.deps.mkdirSync(dir, { recursive: true });

      const tempFile = `${filePath}.${randomUUID()}.tmp`;
      this.deps.writeFileSync(tempFile, JSON.stringify(entry));
      this.deps.renameSync(tempFile, filePath);
      return true;
    } catch {
      // Best-effort disk write
      return false;
    }
  }

  /**
   * Size-capped LRU eviction sweep across PURR_CACHE_DIR/moves.
   * Evicts oldest entries by mtime until total size is within maxBytes.
   */
  sweep(maxBytes: number = this.maxBytes): MoveCacheSweepResult {
    const root = join(this.deps.cacheDir(), "moves");
    const result: MoveCacheSweepResult = {
      totalBytes: 0,
      freedBytes: 0,
      evictedFiles: [],
    };

    if (!this.deps.existsSync(root)) {
      return result;
    }

    interface CacheFileItem {
      path: string;
      bytes: number;
      mtimeMs: number;
    }

    const files: CacheFileItem[] = [];

    const walk = (currentDir: string): void => {
      let entries: Dirent[] = [];
      try {
        entries = this.deps.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        const fullPath = join(currentDir, entry.name);

        let isDir = false;
        try {
          isDir = entry.isDirectory();
        } catch {
          continue;
        }

        if (isDir) {
          walk(fullPath);
          // Try to clean up empty directory if applicable
          try {
            rmdirSync(fullPath);
          } catch {
            // Not empty or cannot remove
          }
        } else {
          // Check if it is a tmp file leftover from crashed write
          if (entry.name.endsWith(".tmp")) {
            try {
              const stat = this.deps.statSync(fullPath);
              if (Date.now() - stat.mtimeMs > 60_000) {
                this.deps.unlinkSync(fullPath);
              }
            } catch {
              // Ignore
            }
            continue;
          }

          if (entry.name.endsWith(".json")) {
            try {
              const stat = this.deps.statSync(fullPath);
              files.push({
                path: fullPath,
                bytes: stat.size,
                mtimeMs: stat.mtimeMs,
              });
              result.totalBytes += stat.size;
            } catch {
              // Stat failed; skip
            }
          }
        }
      }
    };

    walk(root);

    if (result.totalBytes > maxBytes) {
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);

      for (const file of files) {
        if (result.totalBytes <= maxBytes) {
          break;
        }
        try {
          this.deps.unlinkSync(file.path);
          result.totalBytes -= file.bytes;
          result.freedBytes += file.bytes;
          result.evictedFiles.push(file.path);
        } catch {
          // Best-effort unlink
        }
      }
    }

    return result;
  }
}
