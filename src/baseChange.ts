// Design 2026-09-28 §8: "the base branch changed since your review" only
// when purr can't show the replay onto the new base is sound. A replay is
// sound when everything the old base contributed to the reviewed commit is
// already in the current base: merging the old base's fork point into the
// current base adds nothing. That's a content check, so it holds after a
// squash merge, where ancestry does not.

import * as connectivity from "./connectivity.ts";
import * as git from "./git.ts";
import * as github from "./github.ts";

export interface BaseChangeDeps {
  mergedHeadOf: (repo: string, refName: string, at: string) => Promise<string | null>;
  mergeTree: typeof git.mergeTreeWriteTree;
  fetchOid: (oid: string, dir: string) => Promise<boolean>;
  isOnline: () => boolean;
  mergedHeadCache?: Map<string, string>;
}

// Both hold facts about immutable commits, so they live for the process: a
// session refresh re-asks nothing it already knows. An old tip that could not
// be fetched stays unsound (the flag stays up); a null merged head is asked
// again, since it may be a failed lookup.
const replaySoundCache = new Map<string, boolean>();
const mergedHeadOfCache = new Map<string, string>();

export const createBaseChangeDeps = (
  options: {
    github?: github.GitHub;
    connectivity?: connectivity.Connectivity;
    mergedHeadCache?: Map<string, string>;
  } = {},
): BaseChangeDeps => ({
  mergedHeadOf: options.github ? options.github.mergedHeadOf : github.mergedHeadOf,
  mergeTree: git.mergeTreeWriteTree,
  fetchOid: git.fetchOid,
  isOnline: options.connectivity ? options.connectivity.isOnline : connectivity.isOnline,
  mergedHeadCache: options.mergedHeadCache ?? new Map(),
});

export const defaultBaseChangeDeps: BaseChangeDeps = {
  mergedHeadOf: github.mergedHeadOf,
  mergeTree: git.mergeTreeWriteTree,
  fetchOid: git.fetchOid,
  isOnline: connectivity.isOnline,
  mergedHeadCache: mergedHeadOfCache,
};

export const resetBaseChangeCacheForTests = (): void => {
  replaySoundCache.clear();
  mergedHeadOfCache.clear();
};

const present = async (oid: string, dir: string, deps: BaseChangeDeps): Promise<boolean> =>
  (await git.hasCommit(oid, dir)) || (deps.isOnline() && (await deps.fetchOid(oid, dir)));

export const replaySound = async (
  dir: string,
  reviewed: string,
  old: string,
  baseTip: string,
  deps: BaseChangeDeps = defaultBaseChangeDeps,
): Promise<boolean> => {
  // Not cached: the clone may deepen later.
  if (await git.depthLimited(dir)) return false;
  const key = `${dir}\u0000${reviewed}\u0000${old}\u0000${baseTip}`;
  const known = replaySoundCache.get(key);
  if (known !== undefined) return known;
  if (!(await present(old, dir, deps)) || !(await present(baseTip, dir, deps))) {
    replaySoundCache.set(key, false);
    return false;
  }
  const fork = await git.mergeBaseOf(reviewed, old, dir);
  if (!fork) {
    replaySoundCache.set(key, false);
    return false;
  }
  const merged = await deps.mergeTree(fork, baseTip, dir);
  const result = merged.kind === "clean" && merged.tree === (await git.treeOf(baseTip, dir));
  replaySoundCache.set(key, result);
  return result;
};

const oldTipOf = async (
  repo: string,
  change: github.BaseChange,
  deps: BaseChangeDeps,
): Promise<string | null> => {
  if (change.kind === "force-push") return change.before;
  if (!deps.isOnline()) return null;
  // Keyed by the event: the answer is the PR merged from that name at or
  // before it, and a branch name can be reused.
  const key = `${repo}\u0000${change.previousRefName}\u0000${change.at}`;
  const cache = deps.mergedHeadCache ?? mergedHeadOfCache;
  const known = cache.get(key);
  if (known !== undefined) return known;
  const result = await deps.mergedHeadOf(repo, change.previousRefName, change.at);
  if (result !== null) cache.set(key, result);
  return result;
};

export const baseChangedSince = async (
  session: { repo: string; dir: string },
  reviewed: string,
  submittedAt: string,
  changes: readonly github.BaseChange[],
  baseTip: string | null,
  deps: BaseChangeDeps = defaultBaseChangeDeps,
): Promise<boolean> => {
  const after = changes.filter((change) => Date.parse(change.at) > Date.parse(submittedAt));
  if (after.length === 0) return false;
  if (baseTip === null) return true;
  for (const change of after) {
    const old = await oldTipOf(session.repo, change, deps);
    if (old === null || !(await replaySound(session.dir, reviewed, old, baseTip, deps)))
      return true;
  }
  return false;
};
