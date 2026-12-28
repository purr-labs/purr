// The objects purr adds to a clone that is not its own: they go into a directory only the reader can
// open, which git reads with the clone's, and which goes with the sessions that asked for it. In the
// clone itself they would have its permissions, and stay there.

import { mkdtemp } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { DisposerScope } from "./cache.ts";

interface PrivateObjects {
  /** The clone's own objects. */
  own: string;
  /** Those only purr has. */
  at: string;
  users: Set<DisposerScope>;
}

// oxlint-disable-next-line purr/no-adhoc-state -- registry: the private objects of each clone, by its directory
const byClone = new Map<string, Promise<PrivateObjects>>();
// oxlint-disable-next-line purr/no-adhoc-state -- registry: those that are there, for a launch, which cannot wait
const ready = new Map<string, PrivateObjects>();

// oxlint-disable-next-line purr/no-adhoc-state -- registry: the clones that are not purr's, nothing of which may ever be written to them
const foreign = new Set<string>();

/**
 * Gives the clone at `dir` a private store until `scope` and every other that asked is disposed.
 * `own` is where its objects are. Without a store nothing is written from then on
 * (`privateObjectsEnv`).
 */
export const usePrivateObjects = async (
  dir: string,
  scope: DisposerScope,
  own: () => Promise<string>,
): Promise<void> => {
  foreign.add(dir);
  let pending = byClone.get(dir);
  if (!pending) {
    pending = (async () => ({
      own: await own(),
      at: await mkdtemp(join(tmpdir(), "purr-objects-")),
      users: new Set<DisposerScope>(),
    }))();
    byClone.set(dir, pending);
    pending.catch(() => byClone.delete(dir));
  }
  const objects = await pending;
  // It went with a scope that was disposed meanwhile.
  if (byClone.get(dir) !== pending) return usePrivateObjects(dir, scope, own);
  if (objects.users.has(scope)) return;
  objects.users.add(scope);
  ready.set(dir, objects);
  scope.add(() => {
    objects.users.delete(scope);
    if (objects.users.size > 0) return;
    if (ready.get(dir) === objects) {
      ready.delete(dir);
      byClone.delete(dir);
    }
    rmSync(objects.at, { recursive: true, force: true });
  });
};

/**
 * The commands that are told of private objects: they read what they are asked for. One that fetches,
 * packs or tidies up would take the clone to have them, and drop or skip its own.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: fixed set of commands
const READS: ReadonlySet<string> = new Set(["cat-file", "diff", "diff-tree", "ls-tree"]);

/**
 * The variables a launch of `args` in `dir` needs for the clone's private objects, if it has any.
 * Throws for a write to a clone that had some and has none now: it would go into the clone itself.
 */
export const privateObjectsEnv = (
  dir: string,
  args: readonly string[],
  isWrite: boolean,
  env: NodeJS.ProcessEnv,
): Record<string, string> => {
  const objects = ready.get(dir);
  if (!objects) {
    if (isWrite && foreign.has(dir)) throw new Error("the private objects of the clone are gone");
    return {};
  }
  const also = env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  const list = (first: string): string => (also ? `${first}${delimiter}${also}` : first);
  if (isWrite) {
    return {
      GIT_OBJECT_DIRECTORY: objects.at,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: list(objects.own),
    };
  }
  let at = 0;
  while (args[at]?.startsWith("-")) at += args[at] === "-C" || args[at] === "-c" ? 2 : 1;
  return READS.has(args[at] ?? "") ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: list(objects.at) } : {};
};
