// Design 2026-09-28 §8: "the base branch changed since your review" only
// when purr can't show the replay onto the new base is sound. A replay is
// sound when everything the old base contributed to the reviewed commit is
// already in the current base: merging the old base's fork point into the
// current base adds nothing. That's a content check, so it holds after a
// squash merge, where ancestry does not.

import * as connectivity from "./connectivity.ts";
import * as git from "./git.ts";
import type { GitHub } from "./github.ts";
import type { BaseChange } from "./providers/operations.ts";
import type { Account, Lease } from "./account/account.ts";
import {
  createCache,
  isAccountError,
  type Answer,
  type Cache,
  type Classified,
  type DisposerScope,
} from "./cache.ts";

export interface BaseChangeDeps {
  mergedHeadOf: (repo: string, refName: string, at: string) => Promise<string | null>;
  mergeTree: typeof git.mergeTreeWriteTree;
  fetchOid: (oid: string, dir: string) => Promise<boolean>;
  isOnline: () => boolean;
  replaySoundCache: Cache<string, boolean>;
  mergedHeadCache: Cache<string, string>;
  account: Account;
  scope: DisposerScope;
}

/** Which PR was merged from a branch name at an event: viewer-independent, so shared. */
export const createMergedHeadCache = (deps: {
  account: Account;
  scope: DisposerScope;
}): Cache<string, string> =>
  createCache<string, string>(
    {
      name: "base-change-merged-head",
      invalidation: { on: "shared" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1_000,
    },
    deps,
    (k) => k,
  );

export const createBaseChangeDeps = (options: {
  github: GitHub;
  connectivity: connectivity.Connectivity;
  account: Account;
  scope: DisposerScope;
  lease?: Lease | null;
  mergedHeadOf?: (repo: string, refName: string, at: string) => Promise<string | null>;
  mergeTree?: typeof git.mergeTreeWriteTree;
  fetchOid?: (oid: string, dir: string) => Promise<boolean>;
  replaySoundCache?: Cache<string, boolean>;
  mergedHeadCache?: Cache<string, string>;
}): BaseChangeDeps => {
  const gh = options.github;
  const replaySoundCache =
    options.replaySoundCache ??
    createCache<string, boolean>(
      {
        name: "base-change-replay",
        invalidation: { on: "generation" },
        okTtlMs: Infinity,
        failureTtlMs: 60_000,
        maxEntries: 2_000,
      },
      { account: options.account, scope: options.scope },
      (k) => k,
    );
  const mergedHeadCache =
    options.mergedHeadCache ??
    createMergedHeadCache({ account: options.account, scope: options.scope });
  return {
    mergedHeadOf:
      options.mergedHeadOf ?? ((repo, refName, at) => gh.mergedHeadOf(repo, refName, at)),
    mergeTree: options.mergeTree ?? git.mergeTreeWriteTree,
    fetchOid:
      options.fetchOid ??
      ((oid, dir) =>
        git.fetchOid(oid, dir, {
          account: options.account,
          lease: options.lease,
          scope: options.scope,
        })),
    isOnline: options.connectivity.isOnline,
    replaySoundCache,
    mergedHeadCache,
    account: options.account,
    scope: options.scope,
  };
};

const present = async (oid: string, dir: string, deps: BaseChangeDeps): Promise<boolean> =>
  (await git.hasCommit(oid, dir)) || (deps.isOnline() && (await deps.fetchOid(oid, dir)));

export const replaySound = async (
  dir: string,
  reviewed: string,
  old: string,
  baseTip: string,
  deps: BaseChangeDeps,
): Promise<Answer<boolean>> => {
  // Not cached: the clone may deepen later.
  if (await git.depthLimited(dir)) {
    return { value: false, kind: "ok", isCurrent: () => true };
  }
  const key = `${dir}\u0000${reviewed}\u0000${old}\u0000${baseTip}`;

  const load = async (): Promise<Classified<boolean>> => {
    if (!(await present(old, dir, deps)) || !(await present(baseTip, dir, deps))) {
      return { kind: "failure", value: false };
    }
    const fork = await git.mergeBaseOf(reviewed, old, dir);
    if (!fork) {
      return { kind: "failure", value: false };
    }
    const merged = await deps.mergeTree(fork, baseTip, dir);
    if (merged.kind === "clean") {
      const baseTree = await git.treeOf(baseTip, dir);
      return { kind: "ok", value: merged.tree === baseTree };
    }
    if (merged.kind === "conflict") {
      return { kind: "ok", value: false };
    }
    return { kind: "failure", value: false };
  };

  return await deps.replaySoundCache.get(key, load);
};

const oldTipOf = async (
  repo: string,
  change: BaseChange,
  deps: BaseChangeDeps,
): Promise<string | null> => {
  if (change.kind === "force-push") return change.before;
  if (!deps.isOnline()) return null;
  // Keyed by the event: the answer is the PR merged from that name at or
  // before it, and a branch name can be reused.
  const key = `${repo}\u0000${change.previousRefName}\u0000${change.at}`;
  const cache = deps.mergedHeadCache;
  const known = cache.peek(key);
  if (known !== undefined) return known.value;
  try {
    const answer = await cache.get(
      key,
      async () => {
        try {
          const result = await deps.mergedHeadOf(repo, change.previousRefName, change.at);
          if (result !== null) return { kind: "ok", value: result };
          throw new Error("null");
        } catch (err) {
          if (isAccountError(err)) {
            return { kind: "account", value: "" };
          }
          throw err;
        }
      },
      { account: deps.account },
    );
    return answer.value !== "" ? answer.value : null;
  } catch {
    return null;
  }
};

export interface BaseChangedSinceResult {
  changed: boolean;
  isCurrent(): boolean;
}

/** The base changes after a review submitted at `submittedAt`: each may have moved its base. */
export const baseChangesAfter = (
  changes: readonly BaseChange[],
  submittedAt: string,
): BaseChange[] => changes.filter((change) => Date.parse(change.at) > Date.parse(submittedAt));

export const baseChangedSince = async (
  session: { repo: string; dir: string },
  reviewed: string,
  submittedAt: string,
  changes: readonly BaseChange[],
  baseTip: string | null,
  deps: BaseChangeDeps,
): Promise<BaseChangedSinceResult> => {
  const producingGen = deps.account.generation();
  const replayAnswers: Answer<boolean>[] = [];
  const liveIsCurrent = (): boolean =>
    deps.account.generation() === producingGen && replayAnswers.every((a) => a.isCurrent());

  const after = baseChangesAfter(changes, submittedAt);
  if (after.length === 0) return { changed: false, isCurrent: liveIsCurrent };
  if (baseTip === null) return { changed: true, isCurrent: liveIsCurrent };
  for (const change of after) {
    const old = await oldTipOf(session.repo, change, deps);
    if (old === null) return { changed: true, isCurrent: liveIsCurrent };
    const answer = await replaySound(session.dir, reviewed, old, baseTip, deps);
    replayAnswers.push(answer);
    if (!answer.value) return { changed: true, isCurrent: liveIsCurrent };
  }
  return { changed: false, isCurrent: liveIsCurrent };
};
