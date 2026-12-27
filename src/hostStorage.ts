import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

import { normalizeHost, validateHost } from "./account/hostProfile.ts";
import { defaultGitRunner } from "./git.ts";
import { defaultSshHostOf, parseRepoUrl } from "./repoResolve.ts";
import { outboxFromDisk, saveOutbox } from "./outbox.ts";
import { isStateFileName, OUTBOX_SUFFIX } from "./prFiles.ts";
import { canonicalPath } from "./canonicalPath.ts";

export type StorageKind = "state" | "cache" | "repos";

const isRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === "object" && val !== null;

export const userStateDir = (env: NodeJS.ProcessEnv = process.env): string =>
  join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "purr");

export const stateDir = (env: NodeJS.ProcessEnv = process.env): string => {
  const dir = env.PURR_STATE_DIR;
  if (dir && dir !== "undefined") return dir;
  return userStateDir(env);
};

export const cacheDir = (): string =>
  process.env.PURR_CACHE_DIR ||
  join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "purr");

export const isDefaultHost = (host: string): boolean => {
  const norm = normalizeHost(host);
  return norm === "github.com";
};

/** `host`'s own directory in the state directory `dir`; github.com's is `dir` itself. */
export const hostStateDir = (dir: string, host: string): string =>
  isDefaultHost(host) ? dir : join(dir, normalizeHost(host));

export const storageRoot = (
  kind: StorageKind,
  host: string,
  env: NodeJS.ProcessEnv = process.env,
): string => {
  const norm = validateHost(host);
  const isDefault = norm === "github.com";
  switch (kind) {
    case "state":
      return hostStateDir(stateDir(env), norm);
    case "cache":
      return isDefault ? cacheDir() : join(cacheDir(), norm);
    case "repos":
      return isDefault ? join(cacheDir(), "repos") : join(cacheDir(), "repos", norm);
    default: {
      const unreachable: never = kind;
      throw new Error(`unknown storage kind: ${String(unreachable)}`);
    }
  }
};

/**
 * The two directories purr's clones are under (`cloneLayout.ts` says which clone is where):
 * `repos` with each clone's usual place, and one for the clones that could nest there. No host's
 * cache directory can have the second name (a host name holds no `_`). An older purr looks for
 * clones in `repos` alone: it can open one here through a saved `repoPath`, but never lists or
 * removes it.
 */
export const cloneRoots = (): { usual: string; separate: string } => ({
  usual: join(cacheDir(), "repos"),
  separate: join(cacheDir(), "_clones"),
});

export const hasLegacyData = (): boolean => {
  const sDir = stateDir();
  if (existsSync(sDir)) {
    try {
      const entries = readdirSync(sDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (isStateFileName(entry.name) || entry.name.endsWith(OUTBOX_SUFFIX)) {
          return true;
        }
      }
    } catch {
      // ignore
    }
  }
  const cDir = join(cacheDir(), "sessions");
  if (existsSync(cDir)) {
    try {
      const entries = readdirSync(cDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith(".json")) {
          return true;
        }
      }
    } catch {
      // ignore
    }
  }
  return false;
};

/**
 * Whether `dir` is a real directory (lstat, not a symlink) with the bare-repo
 * shape purr creates: NO `.git` entry of any kind, AND a `HEAD` file and
 * an `objects` directory.
 */
export const isPurrBareClone = (dir: string): boolean => {
  try {
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;

    // NO `.git` entry of any kind (neither file, directory, nor symlink).
    try {
      lstatSync(join(dir, ".git"));
      return false;
    } catch {
      // Expected: `.git` does not exist.
    }

    // Must have a `HEAD` regular file.
    try {
      const headStat = statSync(join(dir, "HEAD"));
      if (!headStat.isFile()) return false;
    } catch {
      return false;
    }

    // Must have an `objects` directory.
    try {
      const objectsStat = statSync(join(dir, "objects"));
      if (!objectsStat.isDirectory()) return false;
    } catch {
      return false;
    }

    return true;
  } catch {
    return false;
  }
};

/** Whether the canonical `real` is strictly inside the directory `root`, which may not exist. */
const isInsideRoot = (root: string, real: string): boolean => {
  try {
    const rel = relative(realpathSync(root), real);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  } catch {
    return false;
  }
};

/** Whether the canonical `real` is strictly inside one of `cloneRoots()`. */
export const isInsideCloneRoot = (real: string): boolean =>
  Object.values(cloneRoots()).some((root) => isInsideRoot(root, real));

/**
 * Whether `dir` is a clone purr itself created — i.e. it resolves to
 * something under one of `cloneRoots()` and matches purr's bare clone shape.
 * A cwd clone, a saved `repoPath`, and a cache slot the user symlinked to their
 * own clone all answer false.
 */
export const isManagedCloneDir = (dir: string): boolean => {
  try {
    if (lstatSync(dir).isSymbolicLink()) return false;
    const real = realpathSync(dir);
    return isInsideCloneRoot(real) && isPurrBareClone(real);
  } catch {
    // Either doesn't exist yet — in which case nothing purr owns is there.
    return false;
  }
};

/**
 * Where git runs for a repository directory purr selected. A clone purr created keeps the
 * path its fetch and deepen lanes are keyed by; any other (the working directory, a saved
 * path, a cache slot under a symlinked directory) is carried canonical, so the git launcher
 * classifies it by where it really is, from its first probe on. Ownership and removal
 * decisions keep the path as selected (`isManagedCloneDir`'s `lstat`).
 */
export const repoGitDir = (selected: string): string =>
  isManagedCloneDir(selected) ? selected : canonicalPath(selected);

const getOriginHost = async (dir: string): Promise<string | null> => {
  try {
    const rawOrigin = (
      await defaultGitRunner.tryRun(["-C", dir, "config", "remote.origin.url"])
    )?.trim();
    if (!rawOrigin) return null;
    const parsed = await parseRepoUrl(rawOrigin, defaultSshHostOf);
    return parsed?.host ? normalizeHost(parsed.host) : null;
  } catch {
    return null;
  }
};

interface ImportDirOptions {
  src: string;
  dst: string;
  pathField: string;
  filter: (name: string) => boolean;
  namePrefix?: string;
}

const importDir = async (
  options: ImportDirOptions,
  norm: string,
  copied: string[],
  kept: string[],
): Promise<void> => {
  if (!existsSync(options.src)) return;
  mkdirSync(options.dst, { recursive: true });
  const entries = readdirSync(options.src, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !options.filter(entry.name)) continue;
    const name = entry.name;
    const sourcePath = join(options.src, name);
    const destPath = join(options.dst, name);
    const reportedName = options.namePrefix ? join(options.namePrefix, name) : name;

    if (existsSync(destPath)) {
      kept.push(reportedName);
    } else {
      try {
        const stat = statSync(sourcePath);
        const raw = readFileSync(sourcePath, "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed)) {
          let needsRewrite = false;
          const targetPath = parsed[options.pathField];
          if (typeof targetPath === "string") {
            const originHost = existsSync(targetPath)
              ? await getOriginHost(repoGitDir(targetPath))
              : null;
            if (!originHost || originHost !== norm) {
              delete parsed[options.pathField];
              needsRewrite = true;
            }
          }
          if (needsRewrite) {
            writeFileSync(destPath, JSON.stringify(parsed, null, 2));
          } else {
            copyFileSync(sourcePath, destPath);
          }
          utimesSync(destPath, stat.atime, stat.mtime);
          copied.push(reportedName);
        }
      } catch {
        // best-effort
      }
    }
  }
};

export const importLegacy = async (host: string): Promise<{ copied: string[]; kept: string[] }> => {
  const norm = validateHost(host);
  if (isDefaultHost(norm)) {
    throw new Error("cannot import legacy data into github.com");
  }

  const copied: string[] = [];
  const kept: string[] = [];

  const sourceStateDir = stateDir();
  const targetStateDir = storageRoot("state", norm);
  mkdirSync(targetStateDir, { recursive: true });

  // 1. Review state files
  await importDir(
    {
      src: sourceStateDir,
      dst: targetStateDir,
      pathField: "repoPath",
      filter: isStateFileName,
    },
    norm,
    copied,
    kept,
  );

  // Outbox files under stateDir
  if (existsSync(sourceStateDir)) {
    const entries = readdirSync(sourceStateDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (name.endsWith(OUTBOX_SUFFIX)) {
        const sourcePath = join(sourceStateDir, name);
        const destPath = join(targetStateDir, name);
        if (existsSync(destPath)) {
          kept.push(name);
        } else {
          try {
            const stat = statSync(sourcePath);
            const raw = readFileSync(sourcePath, "utf8");
            const outbox = outboxFromDisk(JSON.parse(raw));
            if (outbox) {
              const qualifying = outbox.entries.filter(
                (item) => !item.owner && item.importedTo === undefined,
              );
              if (qualifying.length === 0) {
                // Skip outbox file if none qualify
                continue;
              }
              const destEntries = qualifying.map((item) => {
                const destItem = { ...item };
                delete destItem.importedTo;
                delete destItem.owner; // arrives ownership-unknown on host
                return destItem;
              });

              const destTemp = `${destPath}.${randomUUID()}.tmp`;
              writeFileSync(destTemp, JSON.stringify({ ...outbox, entries: destEntries }, null, 2));
              utimesSync(destTemp, stat.atime, stat.mtime);

              // Publish the copy before marking the source: a failure in
              // between leaves a duplicate the next run reports as kept,
              // never entries marked imported with no copy.
              try {
                renameSync(destTemp, destPath);
              } catch (renameErr) {
                rmSync(destTemp, { force: true });
                throw renameErr;
              }
              for (const item of qualifying) {
                item.importedTo = norm;
              }
              saveOutbox(outbox, sourceStateDir);
              copied.push(name);
            }
          } catch {
            // best-effort
          }
        }
      }
    }
  }

  // 2. Session caches
  const sourceSessionDir = join(cacheDir(), "sessions");
  const targetSessionDir = join(storageRoot("cache", norm), "sessions");
  await importDir(
    {
      src: sourceSessionDir,
      dst: targetSessionDir,
      pathField: "dir",
      filter: (name) => name.endsWith(".json"),
      namePrefix: "sessions",
    },
    norm,
    copied,
    kept,
  );

  return { copied, kept };
};
