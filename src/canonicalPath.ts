// A path resolved component by component, the way the OS resolves it: the one canonical form
// purr compares directories in, so a symlink alias is classified by where it really leads.

import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, parse, sep } from "node:path";

/** A path's components, split on every separator the platform accepts. */
const componentsOf = (path: string): string[] => path.split(sep === "\\" ? /[\\/]/ : "/");

/**
 * `path` resolved the way the OS resolves it, every symlink followed: each component is taken
 * in turn from a canonical directory, so `link/..` is the parent of `link`'s target, not the
 * directory holding `link`. A relative `path` starts at `base` (the process's working
 * directory by default). Past the first component that does not exist, the rest is kept as
 * written: the canonical path it will have once created (the namespace creates its
 * directories from plain names, never symlinks).
 */
export const canonicalPath = (path: string, base?: string): string => {
  const root = isAbsolute(path) ? parse(path).root : "";
  let current = root === "" ? canonicalPath(base ?? process.cwd()) : root;
  let exists = true;
  for (const part of componentsOf(path.slice(root.length))) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      exists = true;
      continue;
    }
    const next = join(current, part);
    if (exists) {
      try {
        current = realpathSync(next);
        continue;
      } catch {
        exists = false;
      }
    }
    current = next;
  }
  return current;
};
