import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { cloneDirFor } from "../../src/cloneLayout.ts";

/**
 * Creates the minimal bare clone shape purr requires:
 * an `objects/` directory and a `HEAD` regular file. Returns `dir`.
 */
export const makeBareSlot = (dir: string): string => {
  mkdirSync(join(dir, "objects"), { recursive: true });
  writeFileSync(join(dir, "HEAD"), "ref: refs/heads/main\n");
  return dir;
};

/** An `idle/clone` of `host` in the cache, last used long ago: the first a cleanup takes. */
export const makeIdleSlot = (host: string): string => {
  const dir = makeBareSlot(cloneDirFor({ host, owner: "idle", repo: "clone" }));
  const fetchHead = join(dir, "FETCH_HEAD");
  writeFileSync(fetchHead, "");
  const longAgo = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);
  for (const path of [fetchHead, dir]) utimesSync(path, longAgo, longAgo);
  return dir;
};
