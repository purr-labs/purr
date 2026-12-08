// A local provider's two repository-making git operations: creating a change's repository and
// filling it from its provider's origin. Both run inside the local provider namespace, so the
// git launcher gives them the local policy (allowlisted environment, no transport but the
// filesystem); each refuses a path outside the namespace rather than running there.

import { mkdirSync } from "node:fs";

import { git } from "../../git.ts";
import { canonicalPath, isInsideLocalNamespace } from "./namespace.ts";

/** `path` canonical, or a throw when it lies outside every local provider namespace. */
const inNamespace = (path: string, what: string): string => {
  const canonical = canonicalPath(path);
  if (!isInsideLocalNamespace(canonical)) {
    throw new Error(`${what} ${path} is outside the local provider namespace`);
  }
  return canonical;
};

/**
 * Creates the bare repository at `dir` (a `localChangeDir("repos", …)`): `git -C <dir> init
 * --bare .`. Creates `dir` when missing; an existing repository is left as it is.
 */
export const initLocalRepository = async (dir: string): Promise<void> => {
  const destination = inNamespace(dir, "repository");
  mkdirSync(destination, { recursive: true });
  await git("-C", destination, "init", "-q", "--bare", ".");
};

/**
 * Fetches `refspecs` from `origin` into the repository at `dir`, tags left out: `git -C <dir>
 * fetch --no-tags <origin> <refspecs>`. Both are the provider's own namespace paths, so the
 * one repository a local change can fetch from is its provider's.
 */
export const fetchLocalRepository = async (
  dir: string,
  origin: string,
  refspecs: readonly string[],
): Promise<void> => {
  const destination = inNamespace(dir, "repository");
  const source = inNamespace(origin, "origin");
  await git("-C", destination, "fetch", "-q", "--no-tags", "--end-of-options", source, ...refspecs);
};
