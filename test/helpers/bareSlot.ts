import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Creates the minimal bare clone shape purr requires:
 * an `objects/` directory and a `HEAD` regular file. Returns `dir`.
 */
export const makeBareSlot = (dir: string): string => {
  mkdirSync(join(dir, "objects"), { recursive: true });
  writeFileSync(join(dir, "HEAD"), "ref: refs/heads/main\n");
  return dir;
};
