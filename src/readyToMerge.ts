// Single server-owned definition of "ready to merge" acrossPurr's three server
// observation paths (`StatusRecord`, `IdentityRecord`, and `BrowsePrRow`),
// sibling of `src/mergeBox.ts`, `src/checks.ts`, and `src/reviewState.ts`.
//
// Why this layers on top of GitHub's `mergeStateStatus` rather than either
// trusting `mergeStateStatus === "CLEAN"` alone or re-implementing branch
// protection by hand:
//
//  1. GitHub's `mergeStateStatus` (`CLEAN` / `HAS_HOOKS` vs `BLOCKED` /
//     `BEHIND` / `DIRTY` / `UNSTABLE` / `UNKNOWN`) already evaluates every
//     branch-protection and ruleset gate — required approvals, CODEOWNERS,
//     stale-approval dismissal, required status checks, thread resolution,
//     linear history, signed commits, and deployments. Re-checking stale
//     approvals or pending `reviewRequests` on top of it contradicts repos
//     whose rulesets intentionally keep approvals across rebases or need only
//     1 of N requested reviewers.
//  2. GitHub's single-PR `mergeStateStatus` still has five real gaps that a
//     "ready to merge" indicator must close:
//       - Drafts: `MergeStateStatus` has no `DRAFT` value (`isDraft` is a
//         separate boolean; an open draft on an unprotected repo reports
//         `CLEAN`).
//       - Pending non-required CI: failing non-required checks report
//         `UNSTABLE`, but running/pending non-required checks leave
//         `mergeStateStatus` at `CLEAN`.
//       - Unprotected repos (`reviewDecision === null`): `CHANGES_REQUESTED`
//         reviews do not flip `mergeStateStatus` off `CLEAN`.
//       - Merge queue / auto-merge: an already-enqueued PR (`isInMergeQueue`)
//         or one armed with auto-merge (`autoMergeRequest !== null`) stays
//         `OPEN` (and often `CLEAN`), even though no manual merge click is
//         needed.
//       - Stacks: `mergeStateStatus` only checks one hop (`layer k -> k-1`),
//         whereas merging layer `k` (`merge-async`) merges unmerged layers
//         `1..k` together (`deriveMergeStack` in `src/mergeBox.ts`). Every
//         lower layer down to trunk must be accounted for and ready.

import type { PrRef } from "@purr/github-refs";
import type {
  BrowsePrRow,
  ChecksOverallState,
  MergeStateStatus,
  MergeableState,
  PrGithubState,
  PrStackRead,
  PrStackSummaryRead,
} from "@purr/api-types";

import { legacyKeyNamesFolded } from "./providers/github/prKeys.ts";

/** A stack's key in its repository: the legacy key (names folded), numbered by the stack. */
const stackKey = (row: BrowsePrRow<PrRef, PrStackSummaryRead>, stackNumber: number): string =>
  legacyKeyNamesFolded({ owner: row.owner, repo: row.repo, number: stackNumber });

export const graphqlRollupToChecksOverall = (
  raw: string | null | undefined,
): ChecksOverallState => {
  switch (raw) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "PENDING":
    case "EXPECTED":
      return "running";
    default:
      return "none";
  }
};

export interface ReadyToMergeFacts {
  state: PrGithubState;
  isDraft: boolean;
  inMergeQueue?: boolean;
  autoMergeEnabled?: boolean;
  mergeStateStatus: MergeStateStatus | null | undefined;
  mergeable?: MergeableState | null;
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  hasChangesRequestedReview?: boolean;
  checks: ChecksOverallState;
}

/**
 * Evaluates whether a single PR (ignoring stack position) satisfies all repo
 * rules, review state, CI settlement, and queue/lifecycle gates to be merged
 * or enqueued right now.
 */
export const isSinglePrReadyToMerge = (facts: ReadyToMergeFacts): boolean => {
  if (
    facts.state !== "OPEN" ||
    facts.isDraft ||
    facts.inMergeQueue === true ||
    facts.autoMergeEnabled === true
  ) {
    return false;
  }

  if (facts.mergeStateStatus !== "CLEAN" && facts.mergeStateStatus !== "HAS_HOOKS") {
    return false;
  }

  if (
    facts.mergeable !== undefined &&
    facts.mergeable !== null &&
    facts.mergeable !== "MERGEABLE"
  ) {
    return false;
  }

  if (
    facts.reviewDecision === "CHANGES_REQUESTED" ||
    facts.reviewDecision === "REVIEW_REQUIRED" ||
    facts.hasChangesRequestedReview === true
  ) {
    return false;
  }

  if (facts.checks === "failure" || facts.checks === "running") {
    return false;
  }

  return true;
};

export interface StackLayerMergeFacts {
  number: number;
  position: number;
  state: PrGithubState;
  isDraft: boolean;
  mergeStateStatus: MergeStateStatus | null | undefined;
  inMergeQueue?: boolean;
  autoMergeEnabled?: boolean;
}

export const isStackLayerMergeable = (layer: StackLayerMergeFacts): boolean => {
  if (layer.state === "MERGED") return true;
  if (
    layer.state !== "OPEN" ||
    layer.isDraft ||
    layer.inMergeQueue === true ||
    layer.autoMergeEnabled === true
  ) {
    return false;
  }
  return layer.mergeStateStatus === "CLEAN" || layer.mergeStateStatus === "HAS_HOOKS";
};

export interface LiveSiblingMergeFacts {
  number: number;
  stackNumber?: number;
  position?: number;
  state: PrGithubState;
  selfReady: boolean;
  newerThanOwner: boolean;
}

/**
 * Verifies that every lower layer (`1 .. stack.position - 1`) of a stacked PR
 * is accounted for and either `MERGED` or merge-ready. Fails closed (`false`)
 * whenever any lower position is hidden, beyond `entries(first:50)`, or
 * unobserved (e.g. a header-only `PrStackSummary` without tracked lower
 * siblings and not yet retargeted onto trunk).
 */
export const areLowerStackLayersReady = ({
  stack,
  stackLayers,
  baseRefName,
  siblings = [],
}: {
  stack: PrStackRead | PrStackSummaryRead | null | undefined;
  stackLayers?: readonly StackLayerMergeFacts[];
  baseRefName?: string;
  siblings?: Iterable<LiveSiblingMergeFacts>;
}): boolean => {
  if (!stack || stack.position <= 1) return true;

  const siblingList = Array.from(siblings);

  if (stackLayers !== undefined) {
    const lowerLayers = stackLayers.filter((layer) => layer.position < stack.position);
    if (lowerLayers.length < stack.position - 1) {
      return false;
    }
    const siblingByNumber = new Map<number, LiveSiblingMergeFacts>();
    for (const sib of siblingList) {
      siblingByNumber.set(sib.number, sib);
    }
    for (const layer of lowerLayers) {
      const live = siblingByNumber.get(layer.number);
      if (live && live.newerThanOwner) {
        if (live.state === "MERGED") continue;
        if (!live.selfReady) return false;
        continue;
      }
      if (!isStackLayerMergeable(layer)) return false;
    }
    return true;
  }

  // Header-only `PrStackSummary` fallback (no `stack.entries` snapshot):
  // if GitHub already retargeted this layer directly onto the stack's trunk,
  // all lower layers have merged; otherwise every lower position `1..position-1`
  // must be accounted for by a tracked sibling in the same stack.
  if (baseRefName !== undefined && baseRefName.length > 0 && baseRefName === stack.baseRefName) {
    return true;
  }

  const siblingByPos = new Map<number, LiveSiblingMergeFacts>();
  for (const sib of siblingList) {
    if (sib.stackNumber === stack.number && sib.position !== undefined) {
      siblingByPos.set(sib.position, sib);
    }
  }
  for (let pos = 1; pos < stack.position; pos++) {
    const sib = siblingByPos.get(pos);
    if (!sib) return false;
    if (sib.state === "MERGED") continue;
    if (!sib.selfReady) return false;
  }
  return true;
};

/**
 * Stamps `readyToMerge: true` on `BrowsePrRow` items from one search page.
 * Standalone PRs, bottom stack layers (`position <= 1`), and stack layers
 * already retargeted onto `stack.baseRefName` pass directly when `singleReady`;
 * upper stack layers targeting an unmerged branch walk `baseRefName -> headRefName`
 * down to `stack.baseRefName` across the page's open rows and fail closed if
 * any lower hop is missing or not ready.
 */
export const resolveBrowseStackReadiness = (
  entries: readonly { row: BrowsePrRow<PrRef, PrStackSummaryRead>; singleReady: boolean }[],
): BrowsePrRow<PrRef, PrStackSummaryRead>[] => {
  const byStackHead = new Map<
    string,
    { row: BrowsePrRow<PrRef, PrStackSummaryRead>; singleReady: boolean }
  >();
  for (const entry of entries) {
    const { row } = entry;
    if (row.stack && row.state === "OPEN" && row.headRefName.length > 0) {
      const key = `${stackKey(row, row.stack.number)}:${row.headRefName}`;
      byStackHead.set(key, entry);
    }
  }

  return entries.map(({ row, singleReady }) => {
    if (!singleReady) return row;
    if (!row.stack || row.stack.position <= 1 || row.baseRefName === row.stack.baseRefName) {
      return { ...row, readyToMerge: true };
    }

    const repoStackPrefix = `${stackKey(row, row.stack.number)}:`;
    let currentBase = row.baseRefName;
    let maxPosition = row.stack.position;
    for (let step = 0; step < row.stack.position; step++) {
      if (currentBase === row.stack.baseRefName) {
        return { ...row, readyToMerge: true };
      }
      const lower = byStackHead.get(`${repoStackPrefix}${currentBase}`);
      if (
        !lower ||
        !lower.singleReady ||
        !lower.row.stack ||
        lower.row.stack.position >= maxPosition
      ) {
        return row;
      }
      currentBase = lower.row.baseRefName;
      maxPosition = lower.row.stack.position;
    }
    return currentBase === row.stack.baseRefName ? { ...row, readyToMerge: true } : row;
  });
};
