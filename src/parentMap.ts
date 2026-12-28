// Parents of a session's PR commits (design 2026-09-28 §4), read with one
// spawn the first time anything asks and held per session object. A commit
// with no listed parents is a shallow boundary when `.git/shallow` names it,
// a genuine root otherwise; a listed parent missing locally (only possible
// on a depth-limited clone) also marks the commit shallow.

import * as git from "./git.ts";
import { historyGeneration } from "./historyGeneration.ts";
import {
  createPartitionedCache,
  createWeakOwnerMemo,
  type DisposerScope,
  type PartitionedCache,
  type CacheOwner,
} from "./cache.ts";

export interface ParentEntry {
  parents: readonly string[];
  shallow: boolean;
}

export interface ParentMapSession {
  dir: string;
  pr: { commits: readonly { oid: string }[] };
  owner: CacheOwner;
}

export const parentMapScopeOf = (session: ParentMapSession): DisposerScope => session.owner.scope;

const parentMapCacheOf = createWeakOwnerMemo<
  DisposerScope,
  PartitionedCache<ParentMapSession, number, Map<string, ParentEntry>>
>((scope) =>
  createPartitionedCache<ParentMapSession, number, Map<string, ParentEntry>>(
    {
      name: "parent-maps",
      invalidation: {
        on: "never",
        why: "commit parents are immutable; generational tracking handles shallow clone deepening",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 10,
    },
    { scope },
    (historyGen) => String(historyGen),
  ),
);

/** The session's map, if one was read under its current generation. */
const currentMap = (session: ParentMapSession): Map<string, ParentEntry> | undefined => {
  const scope = parentMapScopeOf(session);
  const historyGen = historyGeneration(session);
  return parentMapCacheOf(scope).peek(session, historyGen)?.value;
};

const read = async (dir: string, oids: readonly string[]): Promise<Map<string, ParentEntry>> => {
  // Roots before parents: a history completing between the two reads then
  // leaves a boundary looking shallow (re-resolved later), never like a
  // genuine root — its parents listed empty, its name gone from the roots.
  const roots = await git.shallowRoots(dir);
  const listed = await git.parentsOf(oids, dir);
  const missing =
    roots.size === 0
      ? new Set<string>()
      : await git.missingObjects([...new Set([...listed.values()].flat())], dir);
  const entries = new Map<string, ParentEntry>();
  for (const oid of oids) {
    const parents = listed.get(oid);
    if (parents === undefined) entries.set(oid, { parents: [], shallow: true });
    else if (parents.length === 0) entries.set(oid, { parents, shallow: roots.has(oid) });
    else entries.set(oid, { parents, shallow: parents.some((parent) => missing.has(parent)) });
  }
  return entries;
};

/**
 * The whole-PR read running for each session, by the generation it began
 * under. Everyone who asks during it shares it — a refresh builds several
 * commits at once, and a history change makes the map stale for all of them
 * together — while a read from an older generation is never joined.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight parent reads
const reads = new WeakMap<
  ParentMapSession,
  { generation: number; entries: Promise<Map<string, ParentEntry>> }
>();

const sharedRead = (
  session: ParentMapSession,
  generation: number,
): Promise<Map<string, ParentEntry>> => {
  const running = reads.get(session);
  if (running && running.generation === generation) return running.entries;
  const entry = {
    generation,
    entries: read(
      session.dir,
      session.pr.commits.map((commit) => commit.oid),
    ),
  };
  reads.set(session, entry);
  const settled = (): void => {
    if (reads.get(session) === entry) reads.delete(session);
  };
  entry.entries.then(settled, settled);
  return entry.entries;
};

const mutableParentMapOf = async (session: ParentMapSession): Promise<Map<string, ParentEntry>> => {
  const scope = parentMapScopeOf(session);
  for (;;) {
    const cached = currentMap(session);
    if (cached) return cached;
    const generation = historyGeneration(session);
    const entries = await sharedRead(session, generation);
    // The history changed under the read: read again.
    if (historyGeneration(session) !== generation) continue;
    // Another read may have published while this one ran; keep the first.
    const published = currentMap(session);
    if (published) return published;
    parentMapCacheOf(scope).put(session, generation, { kind: "ok", value: entries });
    return entries;
  }
};

export const parentMapOf = (session: ParentMapSession): Promise<ReadonlyMap<string, ParentEntry>> =>
  mutableParentMapOf(session);

export const parentEntryOf = async (
  session: ParentMapSession,
  oid: string,
): Promise<ParentEntry> => {
  for (;;) {
    const map = await mutableParentMapOf(session);
    const known = map.get(oid);
    if (known) return known;
    const generation = historyGeneration(session);
    const entry = (await read(session.dir, [oid])).get(oid) ?? { parents: [], shallow: true };
    if (historyGeneration(session) !== generation) continue;
    map.set(oid, entry);
    return entry;
  }
};

/** Whether the session's map was read under its current history generation. */
export const parentMapIsCurrent = (session: ParentMapSession): boolean =>
  currentMap(session) !== undefined;

/** The entry for `oid` if the map already holds it, without reading git. */
export const knownParentEntry = (session: ParentMapSession, oid: string): ParentEntry | undefined =>
  currentMap(session)?.get(oid);

/**
 * Whether `a` is `b` or an ancestor of it, as far as `parentsOf` lists parents: a commit it does
 * not know ends the walk, so missing history answers no. Each `b` is walked once.
 */
export const ancestryBy = (
  parentsOf: (oid: string) => readonly string[] | undefined,
): ((a: string, b: string) => boolean) => {
  const reachedFrom = new Map<string, ReadonlySet<string>>();
  return (a, b) => {
    let reached = reachedFrom.get(b);
    if (!reached) {
      const seen = new Set([b]);
      // A set's iteration takes in what is added during it.
      for (const oid of seen) for (const parent of parentsOf(oid) ?? []) seen.add(parent);
      reachedFrom.set(b, (reached = seen));
    }
    return reached.has(a);
  };
};
