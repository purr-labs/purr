import type { ChangeOperations, ProviderArtifact } from "../providers/operations.ts";
import { artifactBodyHash, bodyHash } from "./identity.ts";

/** History pages read before giving up on finding a version's number. */
export const ARTIFACT_HISTORY_PAGE_CAP = 10;

/**
 * The version number of the content in `artifact`, found by matching its timestamp, commit
 * and body against the history (newest first). Versions can share a timestamp, so all three
 * must match; the first (newest) match wins when versions are identical. Not found within
 * `cap` pages is null: the newest number is never a stand-in for older content. History
 * errors propagate; the caller decides what an unreadable history means.
 */
export const resolveVersionNumber = async (
  ops: Pick<ChangeOperations, "artifactHistoryPage">,
  artifact: ProviderArtifact,
  cap: number = ARTIFACT_HISTORY_PAGE_CAP,
): Promise<number | null> => {
  if (artifact.number === null) return null;
  const hash = artifactBodyHash(artifact);
  for (let page = 1; page <= cap; page++) {
    const { versions, hasNext } = await ops.artifactHistoryPage(artifact.number, page);
    const match = versions.find(
      (v) =>
        v.createdAt === artifact.updatedAt &&
        v.commitOid === artifact.commitOid &&
        bodyHash(v.body) === hash,
    );
    if (match) return match.version;
    if (!hasNext) return null;
  }
  return null;
};
