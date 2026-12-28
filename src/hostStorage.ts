import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

import { normalizeHost, validateHost } from "./account/hostProfile.ts";
import { canonicalPath } from "./canonicalPath.ts";

export type StorageKind = "state" | "cache" | "repos";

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
