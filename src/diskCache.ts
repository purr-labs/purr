// Size-capped disk caches under `cacheDir()`: the one owner of how an entry is
// written (atomically: a temporary file, then a rename, so a reader never sees
// half an entry and a crash leaves at most a stray `.tmp`) and how a cache
// directory is kept under its byte cap (least recently used first, by mtime;
// a read touches its entry's mtime to count as a use).
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { dirname, join } from "node:path";

export interface DiskCacheDeps {
  existsSync: (path: string) => boolean;
  writeFileSync: (path: string, content: string) => void;
  renameSync: (oldPath: string, newPath: string) => void;
  unlinkSync: (path: string) => void;
  mkdirSync: (path: string, options: { recursive: boolean }) => void;
  readdirSync: (path: string, options: { withFileTypes: true }) => Dirent[];
  statSync: (path: string) => { size: number; mtimeMs: number; isDirectory: () => boolean };
  utimesSync?: (path: string, atime: Date | number, mtime: Date | number) => void;
}

export const defaultDiskCacheDeps: DiskCacheDeps = {
  existsSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  mkdirSync,
  readdirSync: (path, options) => readdirSync(path, options),
  statSync: (path) => statSync(path),
  utimesSync,
};

/** A `.tmp` older than this is a crashed write's leftover, and a sweep removes it. */
const STALE_TMP_MS = 60_000;

/**
 * Writes `content` to `filePath` atomically: to a uniquely named temporary file
 * beside it, then renamed into place. Throws on failure, having removed the
 * temporary file.
 */
export const writeFileAtomic = (
  filePath: string,
  content: string,
  deps: DiskCacheDeps = defaultDiskCacheDeps,
): void => {
  deps.mkdirSync(dirname(filePath), { recursive: true });
  const tempFile = `${filePath}.${randomUUID()}.tmp`;
  try {
    deps.writeFileSync(tempFile, content);
    deps.renameSync(tempFile, filePath);
  } catch (error) {
    try {
      deps.unlinkSync(tempFile);
    } catch {
      // Never written, or already gone.
    }
    throw error;
  }
};

/** Marks a cache entry as just used, for the least-recently-used sweep. Best effort. */
export const touchEntry = (filePath: string, deps: DiskCacheDeps = defaultDiskCacheDeps): void => {
  try {
    const now = new Date();
    deps.utimesSync?.(filePath, now, now);
  } catch {
    // An entry that cannot be touched is merely evicted sooner.
  }
};

export interface CacheSweepResult {
  totalBytes: number;
  freedBytes: number;
  evictedFiles: string[];
}

/**
 * Keeps the `.json` entries under `root` (recursively; several roots share one
 * budget) within `maxBytes`, evicting the oldest by mtime first; removes stale
 * `.tmp` leftovers and empty directories below each root. Never throws.
 */
export const sweepCacheDir = (
  root: string | readonly string[],
  maxBytes: number,
  deps: DiskCacheDeps = defaultDiskCacheDeps,
): CacheSweepResult => {
  const result: CacheSweepResult = { totalBytes: 0, freedBytes: 0, evictedFiles: [] };

  const files: { path: string; bytes: number; mtimeMs: number }[] = [];
  const walk = (currentDir: string): void => {
    let entries: Dirent[] = [];
    try {
      entries = deps.readdirSync(currentDir, { withFileTypes: true });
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
        try {
          rmdirSync(fullPath);
        } catch {
          // Not empty, or cannot remove.
        }
      } else if (entry.name.endsWith(".tmp")) {
        try {
          if (Date.now() - deps.statSync(fullPath).mtimeMs > STALE_TMP_MS) {
            deps.unlinkSync(fullPath);
          }
        } catch {
          // Ignore.
        }
      } else if (entry.name.endsWith(".json")) {
        try {
          const stat = deps.statSync(fullPath);
          files.push({ path: fullPath, bytes: stat.size, mtimeMs: stat.mtimeMs });
          result.totalBytes += stat.size;
        } catch {
          // Stat failed; skip.
        }
      }
    }
  };
  for (const each of typeof root === "string" ? [root] : root) {
    if (deps.existsSync(each)) walk(each);
  }

  if (result.totalBytes > maxBytes) {
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of files) {
      if (result.totalBytes <= maxBytes) break;
      try {
        deps.unlinkSync(file.path);
        result.totalBytes -= file.bytes;
        result.freedBytes += file.bytes;
        result.evictedFiles.push(file.path);
      } catch {
        // Best-effort unlink.
      }
    }
  }
  return result;
};
