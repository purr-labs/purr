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

import { lstatSync, readdirSync, type Stats } from "node:fs";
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

/** The directories right in `dir`, links not followed; none when there is no such directory. */
const subdirectories = (dir: string): string[] => {
  if (!entryAt(dir)?.isDirectory()) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name));
};

/** `subdirectories`, none for a directory that cannot be read. */
const readableSubdirectories = (dir: string): string[] => {
  try {
    return subdirectories(dir);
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

/**
 * Whether the directory `dir` is itself a clone: one purr made, or the reader's with its `.git`.
 * True when that cannot be read.
 */
const isClone = (dir: string): boolean => {
  if (isPurrBareClone(dir)) return true;
  try {
    return entryAt(join(dir, ".git")) !== null;
  } catch {
    return true;
  }
};

/**
 * Whether removing `dir` would remove a clone kept inside it, purr's or the reader's. It guards
 * deletions, so any clone inside counts, one whose place `cloneIdAt` does not know included, and
 * the answer is true when `dir` cannot be read or is under no clone root. A link is not
 * followed: removing it leaves what it leads to.
 */
export const containsOtherClone = (dir: string): boolean => {
  const depth = depthOf(dir);
  if (depth === null) return true;
  try {
    return directoriesInside(dir, depth, subdirectories).some(isClone);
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
 * request asks once and passes the answer on. The separate place is looked at first. Both are
 * there only when the clone in the usual place could be neither used nor removed, and then the
 * separate one is the clone in use.
 */
export const cloneDirFor = (id: CloneId): string => {
  const { usual, separate } = clonePlaces(id);
  if (isPurrBareClone(separate)) return separate;
  if (isPurrBareClone(usual)) return usual;
  if (canNest(id) || isInsideClone(usual)) return separate;
  // The reader's own clone in the slot is refused where it is; what it holds is its own.
  return containsOtherClone(usual) && !isClone(usual) ? separate : usual;
};

/**
 * Every clone purr made, under both roots. A nested one follows the one it is in. A clone whose
 * eviction was cut short is still one, under the name it was given for its removal.
 */
export const clonesOnDisk = (): { dir: string; id: CloneId }[] =>
  Object.values(cloneRoots())
    .flatMap((root) => directoriesInside(root, 0, readableSubdirectories))
    .flatMap((dir) => {
      const id = cloneIdAt(dir);
      return id && isPurrBareClone(dir) ? [{ dir, id }] : [];
    });
