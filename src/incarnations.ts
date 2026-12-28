// File incarnations across a PR's commit chain. A path names different files
// over time: a rename continues a file under a new path, and a later add at
// the old path is a different file. Review records key on the incarnation, so
// a recreated path never inherits or deletes the renamed file's coverage.

import type { FileStatus } from "@purr/api-types";
import * as git from "./git.ts";
import { historyGeneration } from "./historyGeneration.ts";
import { sessionScopeOf, type Session } from "./review.ts";
import { ABSENT_BLOB } from "./state.ts";
import {
  createPartitionedCache,
  createWeakOwnerMemo,
  type DisposerScope,
  type PartitionedCache,
} from "./cache.ts";

export interface Incarnations {
  /** The incarnation id of `path` as it exists at revision `rev`, or null (deleted / rev unknown). */
  at(rev: string, path: string): string | null;
  /** The incarnation id of `path` at `rev`'s first parent, or null (see `at`). */
  atParent(rev: string, path: string): string | null;
  /**
   * The path incarnation `id` has at revision `rev` — the reverse of `at` —
   * or null (removed there, or `rev` unknown).
   */
  pathAt(rev: string, id: string): string | null;
  /**
   * Whether `rev` resolves in the current chain: base, a chain commit with a known
   * snapshot, a chain commit's parent outside the chain (from `outside` or reading
   * as base). Commits with an unknown snapshot (e.g. shallow boundaries) return false.
   */
  hasRev(rev: string): boolean;
  /**
   * The incarnation a merge continued `id` as, or `id` itself: a merge that
   * takes another parent's copy of a file whole makes it that parent's file
   * from then on (a file the PR added that has landed in the base). `at` and
   * coverage keep the two apart; only a reader asking where a reviewed file
   * went follows this.
   */
  continuedAs(id: string): string;
}

export interface ChainCommit {
  oid: string;
  /**
   * The commit's parents, first parent first — `files` is its diff against
   * the first parent. Omitted, the previous chain entry (or base) is assumed.
   */
  parents?: readonly string[];
  /** The delta against the first parent; `blob` is the path's blob at this commit. */
  files: readonly { path: string; oldPath?: string | null; status: FileStatus; blob?: string }[];
  /**
   * For a merge: each parent's blobs (same order as `parents`) at the
   * delta's paths — which side a merged file came from.
   */
  parentBlobs?: readonly Readonly<Record<string, string>>[];
}

const DELETED = "\0deleted";
export const BASE_PREFIX = "base:";
export const EXT_PREFIX = "ext:";

type Snapshot = ReadonlyMap<string, string>;

/**
 * Snapshots path → incarnation id at every chain commit, each built from its
 * FIRST parent's snapshot (the side its name-status diff is taken against).
 * A path absent from a snapshot is still the file it was at `base`
 * (`base:<path>`); an add or copy roots a new id at the commit that made it
 * (`<oid>:<path>`); a rename carries the source's id to the new path. A
 * merge's delta path whose blob equals a later chain parent's blob there is
 * that parent's file, whatever status the first-parent diff gives it; failing
 * that, a merge's add of a path another chain parent holds brings that
 * parent's file in. A parent outside the chain reads from `outside` (relative
 * to session base, with renames and `ext:` roots) or defaults to base.
 * Commits in `unknown` (shallow roots) and their first-parent descendants get
 * no snapshot.
 */
export const buildIncarnations = (
  base: string,
  commits: readonly ChainCommit[],
  outside?: ReadonlyMap<string, ReadonlyMap<string, string | null>>,
  unknown?: ReadonlySet<string>,
): Incarnations => {
  const baseSnapshot: Snapshot = new Map();
  const snapshots = new Map<string, Snapshot>([[base, baseSnapshot]]);
  const outsideSnapshots = new Map<string, Snapshot>();
  if (outside) {
    for (const [rev, map] of outside) {
      const snap = new Map<string, string>();
      for (const [path, id] of map) {
        snap.set(path, id === null ? DELETED : id);
      }
      outsideSnapshots.set(rev, snap);
    }
  }
  const unknownRevs = new Set<string>(unknown ?? []);

  const lookup = (snapshot: Snapshot | undefined, path: string): string | null => {
    if (!snapshot) return null;
    const id = snapshot.get(path) ?? `${BASE_PREFIX}${path}`;
    return id === DELETED ? null : id;
  };

  const knownSnapshot = (oid: string | undefined): Snapshot | undefined => {
    if (oid === undefined) return undefined;
    return (
      snapshots.get(oid) ??
      outsideSnapshots.get(oid) ??
      (unknownRevs.has(oid) ? undefined : baseSnapshot)
    );
  };

  /** The incarnation a merge imported from a later chain parent holding the same blob. */
  const mergedFrom = (
    parents: readonly string[],
    parentBlobs: ChainCommit["parentBlobs"],
    path: string,
    blob: string,
  ): string | null => {
    if (!parentBlobs) return null;
    for (let i = 1; i < parents.length; i++) {
      const snapshot = knownSnapshot(parents[i]);
      if (snapshot && parentBlobs[i]?.[path] === blob) {
        const id = lookup(snapshot, path);
        if (id) return id;
      }
    }
    return null;
  };

  /**
   * The identity another parent of a merge holds at `path` when that parent's
   * tree contains it (membership from its blobs, not the sparse snapshot):
   * a file main added and the merge edited is still main's file.
   */
  const fromOtherParent = (
    parents: readonly string[],
    parentBlobs: ChainCommit["parentBlobs"],
    path: string,
  ): string | null => {
    for (let i = 1; i < parents.length; i++) {
      const blob = parentBlobs?.[i]?.[path];
      if (blob === undefined || blob === ABSENT_BLOB) continue;
      const id = lookup(knownSnapshot(parents[i]), path);
      if (id) return id;
    }
    return null;
  };

  const continued = new Map<string, string>();
  const firstParent = new Map<string, string>();
  const outsideParents = new Set<string>();
  let previous = base;
  for (const commit of commits) {
    const parents = commit.parents ?? [previous];
    for (const p of parents) if (!snapshots.has(p)) outsideParents.add(p);
    if (parents[0] !== undefined) firstParent.set(commit.oid, parents[0]);
    if (unknownRevs.has(commit.oid) || (parents[0] !== undefined && unknownRevs.has(parents[0]))) {
      unknownRevs.add(commit.oid);
      previous = commit.oid;
      continue;
    }
    const from = knownSnapshot(parents[0]) ?? baseSnapshot;
    const otherParents = parents
      .slice(1)
      .map((p) => snapshots.get(p))
      .filter((s): s is Snapshot => s !== undefined);
    const idOf = (path: string): string => from.get(path) ?? `${BASE_PREFIX}${path}`;
    const next = new Map(from);
    // Vacate paths before filling them, so a commit that renames a path away
    // and another file onto it leaves the second file's id in place.
    for (const f of commit.files) {
      if (f.status === "renamed" && f.oldPath) next.set(f.oldPath, DELETED);
      else if (f.status === "removed") next.set(f.oldPath || f.path, DELETED);
    }
    for (const f of commit.files) {
      if (f.status === "renamed" && f.oldPath) {
        const source = idOf(f.oldPath);
        next.set(f.path, source === DELETED ? `${commit.oid}:${f.path}` : source);
      } else if (f.status === "added" || f.status === "copied") {
        const merged = commit.parentBlobs
          ? fromOtherParent(parents, commit.parentBlobs, f.path)
          : otherParents.map((s) => s.get(f.path)).find((id) => id !== undefined && id !== DELETED);
        next.set(f.path, merged ?? `${commit.oid}:${f.path}`);
      }
      if (f.status !== "removed" && f.blob && f.blob !== ABSENT_BLOB) {
        const imported = mergedFrom(parents, commit.parentBlobs, f.path, f.blob);
        if (imported) {
          // What the first parent had there (an add had nothing) goes on as the imported file.
          const own = f.status === "renamed" && f.oldPath ? idOf(f.oldPath) : idOf(f.path);
          const had = f.status === "modified" || f.status === "renamed";
          if (had && own !== DELETED && own !== imported) continued.set(own, imported);
          next.set(f.path, imported);
        }
      }
    }
    snapshots.set(commit.oid, next);
    previous = commit.oid;
  }
  const snapshotAt = (rev: string): Snapshot | undefined =>
    snapshots.get(rev) ??
    outsideSnapshots.get(rev) ??
    (outsideParents.has(rev) && !unknownRevs.has(rev) ? baseSnapshot : undefined);
  const reverse = new Map<Snapshot, Map<string, string>>();
  const pathIn = (snapshot: Snapshot, id: string): string | null => {
    let byId = reverse.get(snapshot);
    if (!byId) {
      byId = new Map();
      for (const [path, value] of snapshot) {
        if (value !== DELETED && !byId.has(value)) byId.set(value, path);
      }
      reverse.set(snapshot, byId);
    }
    const path = byId.get(id);
    if (path !== undefined) return path;
    // A path a snapshot leaves out is still the file it was at base.
    if (!id.startsWith(BASE_PREFIX)) return null;
    const basePath = id.slice(BASE_PREFIX.length);
    return snapshot.has(basePath) ? null : basePath;
  };
  return {
    at: (rev, path) => lookup(snapshotAt(rev), path),
    atParent: (rev, path) => {
      if (!snapshots.has(rev)) return null;
      const p = firstParent.get(rev);
      return lookup(p === undefined ? baseSnapshot : snapshotAt(p), path);
    },
    pathAt: (rev, id) => {
      const snapshot = snapshotAt(rev);
      return snapshot ? pathIn(snapshot, id) : null;
    },
    hasRev: (rev) => snapshotAt(rev) !== undefined,
    continuedAs: (id) => {
      const seen = new Set<string>();
      let now = id;
      while (continued.has(now) && !seen.has(now)) {
        seen.add(now);
        now = continued.get(now)!;
      }
      return now;
    },
  };
};

/**
 * The incarnation `id` is at `head`: itself while it lives there, else what a
 * merge continued it as, or, for a file of the base that the PR deleted, the
 * one that has its path again. Coverage stays on `id`; the changed-since signal,
 * and whatever a write decides about that signal, read this.
 */
export const identityAtHead = (inc: Incarnations, head: string, id: string): string => {
  if (inc.pathAt(head, id) !== null) return id;
  const now = inc.continuedAs(id);
  const path = now === id ? basePathOf(id) : null;
  return (path === null ? null : inc.at(head, path)) ?? now;
};

/** `recordRelates`, with both identities taken at `head` (`identityAtHead`). */
export const recordRelatesAtHead = (
  inc: Incarnations,
  head: string,
  record: RelatableRecord,
  target: RelationTarget,
): boolean => {
  const id = recordIdentity(inc, record);
  return id !== null && target.incarnation !== null
    ? identityAtHead(inc, head, id) === identityAtHead(inc, head, target.incarnation)
    : recordRelates(inc, record, target);
};

/** The base path a `base:<path>` incarnation names, or null for one a PR commit rooted. */
export const basePathOf = (id: string): string | null =>
  id.startsWith(BASE_PREFIX) ? id.slice(BASE_PREFIX.length) : null;

/**
 * The snapshot, relative to the session base, of every chain parent outside
 * the chain other than the base (spec F2). A rename `b (base) → a (parent)`
 * makes `a` the base's `b` and `b` absent; a path only the base has is absent;
 * a path only the parent has gets an `ext:` id carried from its unique nearest
 * outside ancestor, else a fresh `ext:<parent>:<path>` root.
 */
const outsideSnapshots = async (
  base: string,
  oids: readonly string[],
  parents: ReadonlyMap<string, readonly string[]>,
  dir: string | undefined,
): Promise<Map<string, Map<string, string | null>>> => {
  const chain = new Set(oids);
  const outsideSet = new Set<string>();
  for (const oid of oids) {
    const ps = parents.get(oid);
    if (ps) {
      for (const p of ps) {
        if (!chain.has(p) && p !== base) {
          outsideSet.add(p);
        }
      }
    }
  }
  if (outsideSet.size === 0) return new Map();
  const outside = [...outsideSet];

  const maps = new Map<string, Map<string, string | null>>();
  const parentOnlyByP = new Map<string, string[]>();

  for (const P of outside) {
    const map = new Map<string, string | null>();
    const parentOnly: string[] = [];
    const d = await git.filesInRange(base, P, dir);
    for (const f of d) {
      if (f.status === "renamed") {
        map.set(f.path, `${BASE_PREFIX}${f.oldPath}`);
        if (!map.has(f.oldPath)) map.set(f.oldPath, null);
      } else if (f.status === "removed") {
        map.set(f.path, null);
      } else if (f.status === "added" || f.status === "copied") {
        parentOnly.push(f.path);
      }
      // modified -> nothing
    }
    maps.set(P, map);
    parentOnlyByP.set(P, parentOnly);
  }

  const E = [...outside, base];
  const anc = new Map<string, Set<string>>();
  for (const P of outside) {
    const ancestors = new Set<string>();
    for (const Q of E) {
      if (Q !== P && (await git.isAncestor(Q, P, dir))) {
        ancestors.add(Q);
      }
    }
    anc.set(P, ancestors);
  }

  const nearest = new Map<string, Set<string>>();
  for (const P of outside) {
    const ancestors = anc.get(P)!;
    const near = new Set<string>();
    for (const Q of ancestors) {
      let hasDescendantInAnc = false;
      for (const R of ancestors) {
        if (R !== Q && (await git.isAncestor(Q, R, dir))) {
          hasDescendantInAnc = true;
          break;
        }
      }
      if (!hasDescendantInAnc) {
        near.add(Q);
      }
    }
    nearest.set(P, near);
  }

  const sortedOutside = outside.toSorted(
    (p1, p2) => (anc.get(p1)?.size ?? 0) - (anc.get(p2)?.size ?? 0),
  );

  for (const P of sortedOutside) {
    const map = maps.get(P)!;
    const parentOnly = parentOnlyByP.get(P) ?? [];
    const near = nearest.get(P)!;
    if (near.size === 1) {
      const [Q] = near;
      if (Q !== undefined && Q !== base) {
        const qMap = maps.get(Q);
        const dq = await git.filesInRange(Q, P, dir);
        const renamedTo = new Map<string, string>();
        const createdPaths = new Set<string>();
        for (const entry of dq) {
          if (entry.status === "renamed") {
            renamedTo.set(entry.path, entry.oldPath);
            createdPaths.add(entry.path);
          } else if (entry.status === "added" || entry.status === "copied") {
            createdPaths.add(entry.path);
          }
        }
        for (const x of parentOnly) {
          const y = renamedTo.get(x);
          const yId = y !== undefined ? qMap?.get(y) : undefined;
          if (y !== undefined && yId && yId.startsWith(EXT_PREFIX)) {
            map.set(x, yId);
          } else {
            const xId = qMap?.get(x);
            if (!createdPaths.has(x) && xId && xId.startsWith(EXT_PREFIX)) {
              map.set(x, xId);
            } else {
              map.set(x, `${EXT_PREFIX}${P}:${x}`);
            }
          }
        }
        continue;
      }
    }
    for (const x of parentOnly) {
      map.set(x, `${EXT_PREFIX}${P}:${x}`);
    }
  }

  return maps;
};

const incarnationsCacheOf = createWeakOwnerMemo<
  DisposerScope,
  PartitionedCache<Session, number, Incarnations>
>((scope) =>
  createPartitionedCache<Session, number, Incarnations>(
    {
      name: "incarnations",
      invalidation: {
        on: "never",
        why: "commit chain file deltas and ancestry in PR session are immutable",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 10,
    },
    { scope },
    (gen) => String(gen),
  ),
);

const build = async (session: Session, dir: string): Promise<Incarnations> => {
  const oids = (session.pr.commits ?? []).map((c) => c.oid);
  const parents = await git.parentsOf(oids, dir);
  for (const oid of oids)
    if (!parents.has(oid)) throw new Error(`commit ${oid} is not in the clone`);
  const shallow = await git.shallowRoots(dir);
  const unknown = new Set(oids.filter((oid) => shallow.has(oid)));
  const deltas = await git.firstParentDeltas(
    oids
      .filter((oid) => !unknown.has(oid))
      .map((oid) => ({ oid, parent: parents.get(oid)![0] ?? null })),
    dir,
  );
  const commits: ChainCommit[] = [];
  for (const oid of oids) {
    const ps = parents.get(oid)!;
    const files = deltas.get(oid) ?? [];
    if (ps.length < 2) {
      commits.push({ oid, parents: ps, files });
      continue;
    }
    const paths = files.filter((f) => f.status !== "removed").map((f) => f.path);
    const blobs = await git.blobsAt(oid, paths, dir);
    const parentBlobs: git.BlobMap[] = [];
    for (const p of ps) parentBlobs.push(await git.blobsAt(p, paths, dir));
    commits.push({
      oid,
      parents: ps,
      files: files.map((f) => ({ ...f, blob: blobs[f.path] ?? ABSENT_BLOB })),
      parentBlobs,
    });
  }
  return buildIncarnations(
    session.base,
    commits,
    await outsideSnapshots(session.base, oids, parents, dir),
    unknown,
  );
};

/**
 * The session's incarnations, built once from its commit shapes; concurrent
 * callers share one build. A failed build rejects and is not cached; only a
 * hand-built session without a clone gets an (uncached) empty chain. A build
 * that finishes after the history generation moved is not kept.
 */
export const sessionIncarnations = async (session: Session): Promise<Incarnations> => {
  if (!session.dir) return buildIncarnations(session.base, []);
  const scope = sessionScopeOf(session);
  const gen = historyGeneration(session);
  const cache = incarnationsCacheOf(scope);
  const answer = await cache.get(session, gen, async () => {
    const inc = await build(session, session.dir);
    if (historyGeneration(session) !== gen) {
      return { kind: "failure", value: inc };
    }
    return { kind: "ok", value: inc };
  });
  return answer.value;
};

/** The revision a view's file's identity is read at: its left for a removal, else its right. */
export const identityRevOf = (
  file: { status: FileStatus },
  revs: { base: string; head: string },
): string => (file.status === "removed" ? revs.base : revs.head);

/** The incarnation a scope's diff file shows: its pre-image for a removal, else its post-image. */
export const fileIncarnation = (
  inc: Incarnations,
  file: { status: FileStatus; path?: string | null; oldPath?: string | null },
  revs: { base: string; head: string },
): string | null => {
  const path = file.status === "removed" ? file.oldPath || file.path : file.path || file.oldPath;
  if (!path) return null;
  return inc.at(identityRevOf(file, revs), path);
};

/** What a record is compared against: a file in one view (spec §3). */
export interface RelationTarget {
  /** The file's identity in the view, or null when unknown (a synthetic or unknown endpoint). */
  incarnation: string | null;
  /** Its path in the view: `path`, or for a removal its pre-image path. */
  path: string;
  /** Its old path when the view shows it RENAMED (not copied); null otherwise. */
  oldPath: string | null;
  /** Every file's path in the view (`path ?? oldPath` of each), for the rename-alias rule. */
  claimed: ReadonlySet<string>;
}

/** The anchor fields relation reads off a record. */
export interface RelatableRecord {
  path?: string;
  markedAt: string;
  identityAt?: string;
}

const LOST_PREFIX = "lost:";

/**
 * The `identityAt` of a review of `file`, its identity in commits the PR no longer has, when neither
 * the PR nor its base has it now: a file of its own, whatever is under its name later.
 */
export const lostIdentity = (file: string): string =>
  file.startsWith(LOST_PREFIX) ? file : `${LOST_PREFIX}${file}`;

/** The name that the file of the identity `id` was first known by, which each identity ends with. */
export const firstNameOf = (id: string): string =>
  id.replace(/^(?:lost:)?(?:base:|(?:ext:)?[0-9a-f]{40,64}:)/, "");

/** Whether `record` is about a file no commit of the PR has (`lostIdentity`). */
export const isLost = ({ identityAt }: Pick<RelatableRecord, "identityAt">): boolean =>
  identityAt?.startsWith(LOST_PREFIX) === true;

/**
 * The files of `session` that had the name `path` of a lost one, in its base or a commit, whatever
 * they are called by now: each by its identity, with where that is read. `isInBase` says whether the
 * base has the name, as a path no commit touched is taken for the base's.
 */
export const namesakesOf = (
  inc: Incarnations,
  { base, head, pr }: Pick<Session, "base" | "head" | "pr">,
  path: string,
  isInBase: boolean,
): { id: string; identityAt: string }[] => {
  const found = new Map<string, string>();
  for (const rev of [base, ...pr.commits.map(({ oid }) => oid)]) {
    const own = inc.at(rev, path);
    if (own === null || (own === `${BASE_PREFIX}${path}` && !isInBase)) continue;
    const id = identityAtHead(inc, head, own);
    if (!found.has(id)) found.set(id, rev);
  }
  return [...found].map(([id, identityAt]) => ({ id, identityAt }));
};

/**
 * The identity a record is identified by, or null when it is in path mode
 * (spec §3): its review revision must survive and its identity revision
 * must resolve a snapshot holding its path. That of a lost file is its own.
 */
export const recordIdentity = (inc: Incarnations, record: RelatableRecord): string | null => {
  if (!record.path || record.identityAt === undefined) return null;
  if (isLost(record)) return record.identityAt;
  if (!inc.hasRev(record.markedAt) || !inc.hasRev(record.identityAt)) return null;
  return inc.at(record.identityAt, record.path);
};

/** Same path, or the old path of a renamed target when no file in the view holds it. */
const samePath = (path: string, target: RelationTarget): boolean =>
  path === target.path ||
  (target.oldPath !== null && path === target.oldPath && !target.claimed.has(path));

/** Spec §3's table: equal ids when both are identified, else same path; never without a path. */
export const recordRelates = (
  inc: Incarnations,
  record: RelatableRecord,
  target: RelationTarget,
): boolean => {
  if (!record.path) return false;
  const id = recordIdentity(inc, record);
  if (id !== null && target.incarnation !== null) return id === target.incarnation;
  // No name leads to a lost file: what has its name now is another.
  return !isLost(record) && samePath(record.path, target);
};

/** `file` as a relation target in a view whose files are `files`, at `revs`. */
export const relationTarget = (
  inc: Incarnations,
  file: { status: FileStatus; path?: string | null; oldPath?: string | null },
  revs: { base: string; head: string },
  claimed: ReadonlySet<string>,
): RelationTarget => ({
  incarnation: fileIncarnation(inc, file, revs),
  path: (file.status === "removed" ? file.oldPath || file.path : file.path || file.oldPath)!,
  oldPath: file.status === "renamed" ? (file.oldPath ?? null) : null,
  claimed,
});

/** Every file's path in a view, for `RelationTarget.claimed`. */
export const claimedPaths = (
  files: readonly { path?: string | null; oldPath?: string | null }[],
): Set<string> => new Set(files.map((f) => (f.path ?? f.oldPath)!));

/**
 * Review records grouped by what `recordRelates` matches them on, so a
 * projection visits only the records that can relate to each file: O(files
 * + records) rather than every record for every file. Built once per record
 * list; `candidates` lists the indices of every record that may relate to a
 * target, in record order.
 */
export interface RecordIndex {
  candidates(target: RelationTarget): number[];
}

const pushAt = (map: Map<string, number[]>, key: string, i: number): void => {
  const list = map.get(key);
  if (list) list.push(i);
  else map.set(key, [i]);
};

export const indexRecords = (
  inc: Incarnations,
  records: readonly RelatableRecord[],
): RecordIndex => {
  const byId = new Map<string, number[]>();
  const byPath = new Map<string, number[]>();
  const byPathIdentified = new Map<string, number[]>();
  records.forEach((record, i) => {
    if (!record.path) return;
    const id = recordIdentity(inc, record);
    if (id !== null) {
      pushAt(byId, id, i);
      pushAt(byPathIdentified, record.path, i);
    } else {
      pushAt(byPath, record.path, i);
    }
  });
  const NONE: number[] = [];
  return {
    candidates: (target) => {
      const paths = [target.path];
      if (target.oldPath !== null && !target.claimed.has(target.oldPath)) {
        paths.push(target.oldPath);
      }
      const lists: number[][] = [];
      if (target.incarnation !== null) {
        const fromId = byId.get(target.incarnation);
        if (fromId) lists.push(fromId);
        for (const p of paths) {
          const fromPath = byPath.get(p);
          if (fromPath) lists.push(fromPath);
        }
      } else {
        for (const p of paths) {
          const fromPath = byPath.get(p);
          if (fromPath) lists.push(fromPath);
          const fromIdentified = byPathIdentified.get(p);
          if (fromIdentified) lists.push(fromIdentified);
        }
      }
      if (lists.length === 0) return NONE;
      if (lists.length === 1) return lists[0]!;
      return [...new Set(lists.flat())].toSorted((a, b) => a - b);
    },
  };
};
