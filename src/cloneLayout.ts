// Where purr keeps the bare clones it makes: the one definition of which directory is whose.
//
// A clone's usual place is `<cache>/repos/<owner>/<repo>` for github.com and
// `<cache>/repos/<host>/<owner>/<repo>` for any other server. Two of those can nest: `corp/tools`
// on github.com is `repos/corp/tools`, and `tools/cli` on a server named `corp` is
// `repos/corp/tools/cli`, so replacing the first would delete the second. A clone that could
// nest is therefore made in a second place, `<cache>/_clones/<host>/<owner>/<repo>`, where every
// clone has the same depth and none can hold another.
//
// Only two kinds of name can nest: a server whose name has no dot and no port, and a github.com
// owner that has one. GitHub allows no such owner, so among real names only that kind of server
// is ever sent to the separate place by its name. That choice needs no look at the disk: two
// processes that make both clones at once never pick nesting directories, and need no lock.
//
// Clones an older purr made stay where they are, nested ones included, which is why nothing is
// removed or replaced before `containsOtherClone` was asked. They are also the one exception to
// the choice by name: a new clone of `corp/tools` on github.com goes to the separate place while
// an older purr's `repos/corp/tools/cli` takes up its usual one. Every other clone of github.com
// keeps its usual place.

import { lstatSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { isValidRepoSegment } from "@purr/github-refs";

import { isValidHost, validateHost } from "./account/hostProfile.ts";
import { canonicalPath } from "./canonicalPath.ts";
import { cloneRoots, isDefaultHost, isPurrBareClone, storageRoot } from "./hostStorage.ts";

/** A repository purr can hold a clone of. */
export interface CloneId {
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
}

/** The two places a repository's clone can be. Pure. */
export const clonePlaces = ({
  host,
  owner,
  repo,
}: CloneId): { usual: string; separate: string } => ({
  usual: join(storageRoot("repos", host), owner, repo),
  separate: join(cloneRoots().separate, validateHost(host), owner, repo),
});

/** The names from `root` down to `dir`; null when `dir` is not under it. */
const namesBelow = (root: string, dir: string): string[] | null => {
  const rel = relative(root, dir);
  if (rel === "") return [];
  const names = rel.split(sep);
  return isAbsolute(rel) || names[0] === ".." ? null : names;
};

/**
 * Whose clone a directory is, by its place: the exact inverse of `clonePlaces`. Pure.
 *
 * It says nothing about what is there. The inside of a clone can have the shape of a place too
 * (`repos/octo/smoke/refs` reads as `smoke/refs` on a server named `octo`), so a caller that
 * needs a clone also asks `isPurrBareClone`.
 */
export const cloneIdAt = (dir: string): CloneId | null => {
  const roots = cloneRoots();
  const names = namesBelow(roots.usual, dir);
  const [host, owner, repo, ...deeper] =
    names?.length === 2
      ? ["github.com", ...names]
      : (names ?? namesBelow(roots.separate, dir) ?? []);
  if (!host || !owner || !repo || deeper.length > 0) return null;
  if (!isValidHost(host) || !isValidRepoSegment(owner) || !isValidRepoSegment(repo)) return null;
  // The reader may have made a repository of their own right where an owner's clones go: its
  // `.git` is at a clone's place, and has the shape of one.
  if (repo.toLowerCase() === ".git") return null;
  const id = { host, owner, repo };
  // A spelling `clonePlaces` never gives (`repos/github.com/o/r`, an uppercase host) is no place.
  const { usual, separate } = clonePlaces(id);
  return relative(usual, dir) === "" || relative(separate, dir) === "" ? id : null;
};

/** `path` itself, a link not followed; null when nothing is there. */
const entryAt = (path: string): Stats | null => {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
};

/** The directories right in `dir`, which may be a link itself; a link in it is none of them. */
const directoriesIn = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name));

/** `directoriesIn`; none when `dir` is a link or no directory. */
const subdirectories = (dir: string): string[] =>
  entryAt(dir)?.isDirectory() ? directoriesIn(dir) : [];

/** `directoriesIn`; none when `dir` cannot be read or is not there. */
const readableDirectoriesIn = (dir: string): string[] => {
  try {
    return directoriesIn(dir);
  } catch {
    return [];
  }
};

/** A clone is never more names below a root than these: its host, owner and repository. */
const DEEPEST_CLONE = 3;

/** Every directory strictly inside `dir`, `depth` names below a root, as deep as a clone can be. */
const directoriesInside = (dir: string, depth: number, list: (dir: string) => string[]): string[] =>
  depth >= DEEPEST_CLONE
    ? []
    : list(dir).flatMap((child) => [child, ...directoriesInside(child, depth + 1, list)]);

/**
 * How many names below a clone root `dir` is, whichever path to it or to the root is given; the
 * fewest when links make that more than one. Null when it is under no root.
 */
const depthOf = (dir: string): number | null => {
  const roots = Object.values(cloneRoots());
  const depths = [...roots, ...roots.map((root) => canonicalPath(root))].flatMap((root) =>
    [dir, canonicalPath(dir)].flatMap((path) => namesBelow(root, path)?.length ?? []),
  );
  return depths.length > 0 ? Math.min(...depths) : null;
};

/** Whether a clone root is really `dir` or inside it. */
const holdsCloneRoot = (dir: string): boolean =>
  Object.values(cloneRoots()).some(
    (root) => namesBelow(canonicalPath(dir), canonicalPath(root)) !== null,
  );

/** Whether `dir` is the reader's own clone, with its `.git`. True when that cannot be read. */
export const isReadersClone = (dir: string): boolean => {
  try {
    return entryAt(join(dir, ".git")) !== null;
  } catch {
    return true;
  }
};

/** Whether the directory `dir` is itself a clone: one purr made, or the reader's. */
const isClone = (dir: string): boolean => isPurrBareClone(dir) || isReadersClone(dir);

/**
 * Whether `dir` is among the files of a clone of the reader's that is under a clone root. What
 * is there is then the reader's, a bare repository included. Never so at a github.com place,
 * where only an owner's directory is above, and purr's clones in it are purr's whatever else it
 * holds.
 */
export const isInReadersClone = (dir: string): boolean => {
  const id = cloneIdAt(dir);
  if (id && isDefaultHost(id.host)) return false;
  return Object.values(cloneRoots()).some((root) =>
    namesBelow(root, dir)?.some(
      (_, depth, names) => depth > 0 && isReadersClone(join(root, ...names.slice(0, depth))),
    ),
  );
};

/**
 * Whether `dir` is a clone purr itself created: it really is under one of `cloneRoots()`, has
 * purr's bare clone shape, and is not among the files of a clone of the reader's there. A cwd
 * clone, a saved `repoPath`, and a cache slot the user symlinked to their own clone all answer
 * false.
 */
export const isManagedCloneDir = (dir: string): boolean => {
  try {
    if (lstatSync(dir).isSymbolicLink()) return false;
    const real = realpathSync(dir);
    if (!isPurrBareClone(real)) return false;
    // Its path as the roots are spelled, whichever path to it was given.
    const places = Object.values(cloneRoots()).flatMap((root) => {
      const names = namesBelow(canonicalPath(root), real) ?? [];
      return names.length > 0 ? [join(root, ...names)] : [];
    });
    return places.length > 0 && !places.some(isInReadersClone);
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

/**
 * Whether removing `dir` would remove a clone kept inside it, purr's or the reader's. It guards
 * deletions, so any clone inside counts, one whose place `cloneIdAt` does not know included, and
 * the answer is true when `dir` cannot be read, is under no clone root, or has one inside it (a
 * root that is a link). No directory of git's own looks like a clone, so none is skipped. A link in `dir` is not followed: removing it leaves what it leads to.
 */
export const containsOtherClone = (dir: string): boolean => {
  const depth = depthOf(dir);
  if (depth === null || holdsCloneRoot(dir)) return true;
  try {
    // A clone as deep as one can be still has its own directories looked at: the reader may have
    // made a repository there.
    const from = Math.min(depth, DEEPEST_CLONE - 1);
    return directoriesInside(dir, from, subdirectories).some(isClone);
  } catch {
    return true;
  }
};

/** Whether a clone's usual place could hold, or be inside, another's (see the top of this file). */
const canNest = ({ host, owner }: CloneId): boolean => {
  const hasDotOrPort = /[.:]/.test(isDefaultHost(host) ? owner : host);
  return isDefaultHost(host) ? hasDotOrPort : !hasDotOrPort;
};

/**
 * Whether the usual place `dir` is right inside a clone purr made. Never so on github.com, where
 * the directory above is an owner's.
 */
const isInsideClone = (dir: string): boolean =>
  cloneIdAt(dirname(dir)) !== null && isPurrBareClone(dirname(dir));

/**
 * Where this repository's clone is, or where a new one goes.
 *
 * It looks at the disk, so its answer can change once a clone is made: one open, import or
 * request asks once and passes the answer on, and only `cacheCloneAt` asks again, right before
 * it makes a new clone. The separate place is looked at first. Both are
 * there only when the clone in the usual place could be neither used nor removed, and then the
 * separate one is the clone in use.
 */
export const cloneDirFor = (id: CloneId): string => {
  const { usual, separate } = clonePlaces(id);
  if (isPurrBareClone(separate) || isInReadersClone(usual)) return separate;
  if (isPurrBareClone(usual)) return usual;
  if (canNest(id) || isInsideClone(usual)) return separate;
  // The reader's own clone in the slot is refused where it is; what it holds is its own.
  return containsOtherClone(usual) && !isClone(usual) ? separate : usual;
};

/** A directory in the cache and the repository whose place it is (`cloneIdAt`). */
export interface ClonePlace {
  readonly dir: string;
  readonly id: CloneId;
  /** `dir` with every link followed: the same for all its names. */
  readonly real: string;
}

/**
 * Every directory under both roots that is at some repository's place, whatever it holds: no
 * link, and the inside of a clone too when it has that shape. A nested one follows the one it
 * is in. A root may be a link itself, to a bigger disk for example. Links can even make one root
 * the other, or put it inside: a directory with a place under both is given once, by its usual.
 */
export const placesOnDisk = (): ClonePlace[] => {
  const places = Object.values(cloneRoots()).flatMap((root) => {
    const realRoot = canonicalPath(root);
    return directoriesInside(root, 0, readableDirectoriesIn).flatMap((dir) => {
      const id = cloneIdAt(dir);
      return id ? [{ dir, id, real: join(realRoot, relative(root, dir)) }] : [];
    });
  });
  const seen = new Set<string>();
  return places.filter(({ real }) => !seen.has(real) && seen.add(real));
};

/**
 * Whether a place really is its repository's slot, not a directory that only has the shape of one.
 *
 * It is when purr's clone is there. Without one, a server's place can also be the inside of
 * another clone, so it is none. A github.com place can also be the directory of an owner on
 * another server: it is a slot only when its owner cannot be a server's name with a dot or a
 * port, and it is the reader's clone or holds no clone. What is among the reader's files is none
 * (`isInReadersClone`).
 */
export const isCloneSlot = ({ dir, id }: Pick<ClonePlace, "dir" | "id">): boolean => {
  if (isInReadersClone(dir)) return false;
  if (isPurrBareClone(dir)) return true;
  if (!isDefaultHost(id.host) || canNest(id)) return false;
  return isReadersClone(dir) || !containsOtherClone(dir);
};

/**
 * Whether no link lies between a clone root and `dir`. Through one, `cloneIdAt` names another
 * repository than the one whose clone is there.
 */
export const isWhereItsPathSays = (dir: string): boolean =>
  Object.values(cloneRoots()).some((root) => {
    const names = namesBelow(root, dir);
    return names !== null && canonicalPath(dir) === join(canonicalPath(root), ...names);
  });
