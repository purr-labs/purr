// A local provider's two repository-making git operations: creating a change's repository and
// filling it from its provider's origin. Both take the change's address and derive every path
// from the namespace (`namespace.ts`), so they run under the launcher's local policy
// (allowlisted environment, no transport but the filesystem) and the one repository a change
// can fetch from is its own provider's origin for its name.

import { git } from "../../git.ts";
import { canonicalPath } from "../../canonicalPath.ts";
import { ensureLocalChangeDir, localChangeDir, localOriginDir } from "./namespace.ts";

/** Throws unless `path` leads where it says: a link planted on the way would take git elsewhere. */
const requireCanonical = (path: string): void => {
  if (canonicalPath(path) !== path) {
    throw new Error(`${path} does not lead where expected — refusing to run git there`);
  }
};

/**
 * Creates change `number`'s bare repository (`localChangeDir("repos", …)`): `git -C <dir> init
 * --bare .`. An existing repository is left as it is. Answers the directory.
 */
export const initLocalRepository = async (
  provider: string,
  name: string,
  number: number,
): Promise<string> => {
  // Checked before the directory is made, so nothing is created where a link would lead.
  requireCanonical(localChangeDir("repos", provider, name, number));
  const dir = ensureLocalChangeDir("repos", provider, name, number);
  await git("-C", dir, "init", "-q", "--bare", ".");
  return dir;
};

/**
 * Fetches `refspecs` into change `number`'s repository from `provider`'s origin for `name`
 * (`localOriginDir`), tags left out: `git -C <dir> fetch --no-tags <origin> <refspecs>`. The
 * repository is created first when missing. Answers the change's directory.
 */
export const fetchLocalRepository = async (
  provider: string,
  name: string,
  number: number,
  refspecs: readonly string[],
): Promise<string> => {
  const origin = localOriginDir(provider, name);
  requireCanonical(origin);
  const dir = await initLocalRepository(provider, name, number);
  await git("-C", dir, "fetch", "-q", "--no-tags", "--end-of-options", origin, ...refspecs);
  return dir;
};
