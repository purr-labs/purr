// Counts the git launches the server's main thread makes, through the
// launcher seam in `src/git.ts`: every `gitRaw`, deepen step, merge-tree and
// move-service run is one entry. Nothing in a built-in is patched. The move
// worker (`src/moveWorker.ts`) runs in a worker thread with its own instance
// of `src/git.ts`, so its launches never reach this seam and are not counted.

import type { TestContext } from "node:test";
import { setGitLauncherForTests } from "../../src/git.ts";

/**
 * Starts recording; each launch appends its arguments joined by a space.
 * The recording stops, and the real launcher returns, when `t` ends.
 */
export const recordGitSpawns = (t: TestContext): string[] => {
  const spawned: string[] = [];
  const restore = setGitLauncherForTests((base) => ({
    spawn: (args, options) => {
      spawned.push(args.join(" "));
      return base.spawn(args, options);
    },
    execFile: (args, options) => {
      spawned.push(args.join(" "));
      return base.execFile(args, options);
    },
  }));
  t.after(restore);
  return spawned;
};
