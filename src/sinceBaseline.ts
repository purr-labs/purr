// "Since my review" baselines (design 2026-09-24): the reviewed commit R,
// carried onto the PR's current merge base B by an in-memory merge
// (`git merge-tree --write-tree B R`), is the left side T of the since view,
// so T..head is what the author changed since the review. Exact when the
// base only moved forward; every fallback keeps one meaning and a reason.
// The server is the only owner of this decision (AGENTS.md §5).

import type { SinceBaseline, SinceBaselineReason, SinceStatus } from "@purr/api-types";

import * as connectivity from "./connectivity.ts";
import * as git from "./git.ts";
import { ABSENT_BLOB } from "./state.ts";

export interface SinceResolution {
  /** R: the commit the scope is since. */
  reviewed: string;
  /** T: the left side of the since view (a tree after a replay, else a commit). */
  from: string;
  baseline: SinceBaseline;
  reason?: SinceBaselineReason;
  status: SinceStatus;
  /** Left path (`oldPath`) → a commit holding exactly T's blob there (design §7). */
  leftCommits: ReadonlyMap<string, string>;
  /** Both sides' paths of T..head, for path authorization (design §7). */
  paths: ReadonlySet<string>;
}

export interface SinceDeps {
  fetchOid: (oid: string, dir: string) => Promise<boolean>;
  mergeTree: (base: string, rev: string, dir?: string) => Promise<git.MergeTreeResult>;
  isOnline: () => boolean;
}

export const defaultSinceDeps: SinceDeps = {
  fetchOid: git.fetchOid,
  mergeTree: git.mergeTreeWriteTree,
  isOnline: connectivity.isOnline,
};

/** What resolution reads off a session — a structural subset of `review.Session`. */
export interface BaselineSession {
  dir: string;
  base: string;
  head: string;
}

/** A since scope was used before its baseline was resolved — a server bug, never user input. */
export class SinceNotResolvedError extends Error {
  constructor(reviewed: string) {
    super(`since baseline for ${reviewed} was not resolved before use`);
  }
}

const leftCommitsFor = (
  session: BaselineSession,
  reviewed: string,
  from: string,
  changed: readonly git.FileChange[],
): Map<string, string> => {
  const leftPaths = changed.filter((file) => file.status !== "added").map((file) => file.oldPath);
  const result = new Map<string, string>();
  if (from === reviewed || from === session.base) {
    for (const path of leftPaths) result.set(path, from);
    return result;
  }
  const atT = git.blobsAt(from, leftPaths, session.dir);
  const atR = git.blobsAt(reviewed, leftPaths, session.dir);
  const atB = git.blobsAt(session.base, leftPaths, session.dir);
  for (const path of leftPaths) {
    const blob = atT[path] ?? ABSENT_BLOB;
    if (blob === ABSENT_BLOB) continue;
    if (blob === atR[path]) result.set(path, reviewed);
    else if (blob === atB[path]) result.set(path, session.base);
  }
  return result;
};

const finish = (
  session: BaselineSession,
  reviewed: string,
  from: string,
  baseline: SinceBaseline,
  reason?: SinceBaselineReason,
): SinceResolution => {
  const changed = git.filesInRange(from, session.head, session.dir);
  const real = baseline === "exact" || baseline === "replayed";
  const status: SinceStatus =
    reviewed === session.head ? "at-head" : real && changed.length === 0 ? "unchanged" : "changes";
  const paths = new Set(changed.flatMap((file) => [file.path, file.oldPath]));
  return {
    reviewed,
    from,
    baseline,
    ...(reason === undefined ? {} : { reason }),
    status,
    leftCommits: leftCommitsFor(session, reviewed, from, changed),
    paths,
  };
};

/** Design §4, steps 1–6, uncached. */
export const computeSinceResolution = async (
  session: BaselineSession,
  reviewed: string,
  deps: SinceDeps = defaultSinceDeps,
): Promise<SinceResolution> => {
  const shallow = git.depthLimited(session.dir);
  let present = git.hasCommit(reviewed, session.dir);
  if (!present && !shallow && deps.isOnline()) present = await deps.fetchOid(reviewed, session.dir);
  if (!present) {
    const reason: SinceBaselineReason = shallow ? "shallow" : deps.isOnline() ? "fetch" : "offline";
    return finish(session, reviewed, session.base, "unavailable", reason);
  }
  if (git.isAncestor(session.base, reviewed, session.dir)) {
    return finish(session, reviewed, reviewed, "exact");
  }
  if (shallow) return finish(session, reviewed, reviewed, "approximate", "shallow");
  const merged = await deps.mergeTree(session.base, reviewed, session.dir);
  if (merged.kind === "clean") return finish(session, reviewed, merged.tree, "replayed");
  return finish(
    session,
    reviewed,
    reviewed,
    "approximate",
    merged.kind === "conflict" ? "conflict" : "git",
  );
};

interface Slot {
  promise: Promise<SinceResolution>;
  value?: SinceResolution;
  /** R went missing under a still-readable T and one re-fetch was already tried (design §9). */
  reviewedLost?: boolean;
}

/** Per session OBJECT, so a rebuilt session starts fresh (like `headShapeCache`). */
const cache = new WeakMap<BaselineSession, Map<string, Slot>>();

const slotsOf = (session: BaselineSession): Map<string, Slot> => {
  let slots = cache.get(session);
  if (!slots) {
    slots = new Map();
    cache.set(session, slots);
  }
  return slots;
};

/**
 * A replayed baseline whose T is still readable but whose R was pruned
 * (git gc; design §9). T alone still answers the since view, so the
 * baseline stands: R is only provenance (`leftCommit`, blame). One re-fetch
 * restores it; if that fails, only the provenance R backed is dropped —
 * recomputing would need R and would wrongly fall back to `unavailable`.
 */
const recoverReviewed = async (
  session: BaselineSession,
  value: SinceResolution,
  deps: SinceDeps,
): Promise<SinceResolution> => {
  const fetched =
    !git.depthLimited(session.dir) && deps.isOnline()
      ? await deps.fetchOid(value.reviewed, session.dir)
      : false;
  if (fetched) return value;
  const leftCommits = new Map([...value.leftCommits].filter(([, oid]) => oid !== value.reviewed));
  return { ...value, leftCommits };
};

/**
 * The cached resolution for (session, R), computing it once (single-flight).
 * A cached resolution whose T has been pruned (git gc) is recomputed — the
 * replay is deterministic, so T comes back identical. A replayed T that
 * survived a pruned R keeps its baseline (`recoverReviewed`), and a failed
 * re-fetch is not retried on every request.
 */
export const ensureSinceResolution = (
  session: BaselineSession,
  reviewed: string,
  deps: SinceDeps = defaultSinceDeps,
): Promise<SinceResolution> => {
  const slots = slotsOf(session);
  const existing = slots.get(reviewed);
  const cached = existing?.value;
  if (existing && (!cached || git.hasObject(cached.from, session.dir))) {
    const reviewedMissing =
      cached !== undefined &&
      cached.from !== cached.reviewed &&
      cached.baseline !== "unavailable" &&
      !existing.reviewedLost &&
      !git.hasCommit(cached.reviewed, session.dir);
    if (!reviewedMissing) return existing.promise;
    const recovered: Slot = { promise: recoverReviewed(session, cached, deps) };
    recovered.promise = recovered.promise.then((next) => {
      recovered.value = next;
      // Only a FAILED re-fetch stops retries; a restored R that is pruned
      // again later deserves another attempt.
      recovered.reviewedLost = next !== cached;
      return next;
    });
    slots.set(reviewed, recovered);
    return recovered.promise;
  }
  const slot: Slot = { promise: computeSinceResolution(session, reviewed, deps) };
  slot.promise = slot.promise.then(
    (value) => {
      slot.value = value;
      return value;
    },
    (error: unknown) => {
      if (slots.get(reviewed) === slot) slots.delete(reviewed);
      throw error;
    },
  );
  slots.set(reviewed, slot);
  return slot.promise;
};

/** The already-resolved resolution for R, for sync readers (after `ensure`). */
export const sinceResolutionOf = (
  session: BaselineSession,
  reviewed: string,
): SinceResolution | undefined => cache.get(session)?.get(reviewed)?.value;

/** Every resolved resolution of this session. */
export const sinceResolutionsOf = (session: BaselineSession): SinceResolution[] =>
  [...(cache.get(session)?.values() ?? [])].flatMap((slot) => (slot.value ? [slot.value] : []));

/** Every R and T this session has produced — the extra known revs (design §7). */
export const knownSinceRevs = (session: BaselineSession): Set<string> =>
  new Set(sinceResolutionsOf(session).flatMap((r) => [r.reviewed, r.from]));

/**
 * Re-ensures every resolution that produced one of `revs` (as R or T). The
 * revision-only reads (`lines`, `linemap`, `raw`, blame, history) name T or
 * R directly rather than a since scope, so this is what regenerates a pruned
 * T, or fetches a pruned R again, before they read it (design §9).
 */
export const ensureSinceRevs = async (
  session: BaselineSession,
  revs: Iterable<string>,
  deps: SinceDeps = defaultSinceDeps,
): Promise<void> => {
  const wanted = new Set(revs);
  if (wanted.size === 0) return;
  for (const resolution of sinceResolutionsOf(session)) {
    if (wanted.has(resolution.from) || wanted.has(resolution.reviewed)) {
      await ensureSinceResolution(session, resolution.reviewed, deps);
    }
  }
};

/** Drops the resolutions `when` selects so the next `ensure` recomputes; returns what it dropped. */
export const invalidateSinceResolutions = (
  session: BaselineSession,
  when: (resolution: SinceResolution) => boolean,
): SinceResolution[] => {
  const slots = cache.get(session);
  if (!slots) return [];
  const dropped: SinceResolution[] = [];
  for (const [reviewed, slot] of slots) {
    if (slot.value && when(slot.value)) {
      slots.delete(reviewed);
      dropped.push(slot.value);
    }
  }
  return dropped;
};

/** What `requireSince` needs to turn R into T (design §7). */
export interface SinceLookup {
  /** Extra since candidates beyond PR commits and base: every review's commit. */
  candidates: readonly string[];
  /** T for an already-resolved R; throws SinceNotResolvedError otherwise. */
  fromOf: (reviewed: string) => string;
}

export const sinceLookupFor = (
  session: BaselineSession & { reviewCommits?: readonly string[] },
): SinceLookup => ({
  candidates: session.reviewCommits ?? [],
  fromOf: (reviewed) => {
    const resolved = sinceResolutionOf(session, reviewed);
    if (!resolved) throw new SinceNotResolvedError(reviewed);
    return resolved.from;
  },
});
