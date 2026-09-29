// Parents of a session's PR commits (design 2026-09-28 §4), read with one
// spawn the first time anything asks and held per session object. A commit
// with no listed parents is a shallow boundary when `.git/shallow` names it,
// a genuine root otherwise; a listed parent missing locally (only possible
// on a depth-limited clone) also marks the commit shallow.

import * as git from "./git.ts";

export interface ParentEntry {
  parents: readonly string[];
  shallow: boolean;
}

export interface ParentMapSession {
  dir: string;
  pr: { commits: readonly { oid: string }[] };
}

const maps = new WeakMap<ParentMapSession, Map<string, ParentEntry>>();

const read = (dir: string, oids: readonly string[]): Map<string, ParentEntry> => {
  const listed = git.parentsOf(oids, dir);
  const roots = git.shallowRoots(dir);
  const missing =
    roots.size === 0
      ? new Set<string>()
      : git.missingObjects([...new Set([...listed.values()].flat())], dir);
  const entries = new Map<string, ParentEntry>();
  for (const oid of oids) {
    const parents = listed.get(oid);
    if (parents === undefined) entries.set(oid, { parents: [], shallow: true });
    else if (parents.length === 0) entries.set(oid, { parents, shallow: roots.has(oid) });
    else entries.set(oid, { parents, shallow: parents.some((parent) => missing.has(parent)) });
  }
  return entries;
};

const mutableParentMapOf = (session: ParentMapSession): Map<string, ParentEntry> => {
  let map = maps.get(session);
  if (!map) {
    map = read(
      session.dir,
      session.pr.commits.map((commit) => commit.oid),
    );
    maps.set(session, map);
  }
  return map;
};

export const parentMapOf = (session: ParentMapSession): ReadonlyMap<string, ParentEntry> =>
  mutableParentMapOf(session);

export const parentEntryOf = (session: ParentMapSession, oid: string): ParentEntry => {
  const map = mutableParentMapOf(session);
  let entry = map.get(oid);
  if (!entry) {
    entry = read(session.dir, [oid]).get(oid) ?? { parents: [], shallow: true };
    map.set(oid, entry);
  }
  return entry;
};

/** Drops the map so the next reader re-reads it (a clone's history just completed). */
export const invalidateParentMap = (session: ParentMapSession): void => {
  maps.delete(session);
};
