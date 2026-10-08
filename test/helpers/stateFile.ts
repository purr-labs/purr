import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Writes a review state file under the naming scheme `save` uses:
 * `<owner>__<repo>__<pr>.json` in `stateDir`, with canonical `repo`, `pr`,
 * and any provided `extra` fields. Returns the full path to the written file.
 */
export const writeStateFile = (
  stateDir: string,
  repo: string,
  pr: number,
  extra?: Record<string, unknown>,
): string => {
  mkdirSync(stateDir, { recursive: true });
  const fileName = `${repo.toLowerCase().replace("/", "__")}__${pr}.json`;
  const filePath = join(stateDir, fileName);
  writeFileSync(filePath, JSON.stringify({ repo, pr, ...extra }, null, 2));
  return filePath;
};
