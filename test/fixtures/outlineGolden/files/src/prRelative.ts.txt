// PR-relative left sides (design 2026-09-25 §1): the changes from X to Y
// "in this PR" — what GitHub's Files changed view shows for a commit or a
// commit range. X is replayed onto the base point Y was built on, with
// content conflicts resolved to X's side; a clean merge from the base
// therefore contributes nothing. The server is the only owner (AGENTS.md §5).

import type { ScopeBaselineReason } from "@purr/api-types";

import * as git from "./git.ts";
import { ABSENT_BLOB } from "./state.ts";
import {
  createPartitionedCache,
  createWeakOwnerMemo,
  ownerOf,
  type DisposerScope,
  type PartitionedCache,
  type SessionOwner,
} from "./cache.ts";

export type PrRelativeBaseline = "exact" | "replayed" | "approximate";

export interface PrRelativeLeft {
  x: string;
  y: string;
  left: string;
  baseline: PrRelativeBaseline;
  reason?: ScopeBaselineReason;
  basePoint: string | null;
  /** basePoint is a folded virtual merge base (spec §9.1), which no GitHub commit is. */
  virtualBase?: true;
  /**
   * Paths whose replay conflicted, each set to X's entry in `left`
   * (design 2026-10-01): their files may show base changes the author merged.
   */
  conflicted?: readonly string[];
}

const reasonOf = (kind: "conflict" | "error" | "no-write-tree"): ScopeBaselineReason =>
  kind === "conflict" ? "conflict" : kind === "no-write-tree" ? "git-version" : "git";

/** Folds criss-cross merge bases into one virtual commit, as git's own merge does (spec §9.1). */
export const foldBases = async (
  bases: readonly string[],
  dir: string,
  deps: PrRelativeDeps,
): Promise<
  | { kind: "commit"; oid: string }
  | { kind: "conflict" }
  | { kind: "error"; reason: "git" | "git-version" }
> => {
  const [first, ...rest] = bases;
  if (first === undefined) return { kind: "error", reason: "git" };
  let acc = first;
  for (const next of rest) {
    const merged = await deps.mergeTree(acc, next, dir);
    if (merged.kind === "conflict") return { kind: "conflict" };
    if (merged.kind === "no-write-tree") return { kind: "error", reason: "git-version" };
    if (merged.kind !== "clean") return { kind: "error", reason: "git" };
    const oid = await git.commitTree(merged.tree, [acc, next], dir);
    if (oid === null) return { kind: "error", reason: "git" };
    acc = oid;
  }
  return { kind: "commit", oid: acc };
};

export interface PrRelativeDeps {
  mergeTree: typeof git.mergeTreeWriteTree;
}

export const defaultPrRelativeDeps: PrRelativeDeps = { mergeTree: git.mergeTreeWriteTree };

/**
 * A scope's left endpoint for a commit or a range starting at `from`: its
 * first parent, or the empty tree when it has none. `shallowMissing` marks a
 * parent the clone doesn't have — a shallow boundary commit (whose `%P` is
 * empty, like a root's) or a listed parent that isn't local — so callers
 * never treat it as a genuine root.
 */
const approximate = (
  x: string,
  y: string,
  reason: ScopeBaselineReason,
  basePoint: string | null,
): PrRelativeLeft => ({
  x,
  y,
  left: x,
  baseline: "approximate",
  reason,
  basePoint,
});

/**
 * How a replay's conflicted names map to real paths. Git reports a
 * file/directory collision under a renamed-aside `<path>~<side>` name it
 * invents; every other name it lists is a real path of one of the merge's
 * inputs (X, the base point, or their merge base: a rename/rename lists the
 * original name, which neither tip has). So a name is an aside by
 * provenance, never by spelling: it exists in none of the inputs. An aside
 * maps back to `<path>` through its `~<side>` suffix; one that doesn't
 * (named some way git hasn't before) answers null, and the replay falls back.
 */
const classifyConflicted = async (
  conflicted: readonly string[],
  x: string,
  basePoint: string,
  dir: string,
): Promise<{ logical: string[]; asides: string[] } | null> => {
  const names = [...new Set(conflicted)];
  const inputs = [x, basePoint, ...(await git.mergeBasesAll(x, basePoint, dir))];
  const present = await Promise.all(inputs.map((rev) => git.presentPaths(rev, names, dir)));
  const asides = names.filter((name) => present.every((paths) => !paths.has(name)));
  const logical = new Set(names.filter((name) => !asides.includes(name)));
  for (const aside of asides) {
    const side = [x, basePoint].find((oid) => aside.endsWith(`~${oid}`));
    if (side === undefined) return null;
    logical.add(aside.slice(0, -side.length - 1));
  }
  return { logical: [...logical], asides };
};

/** Design 2026-09-25 §1 steps 1–4 and §4's fallbacks, uncached. */
export const computePrRelativeLeft = async (
  dir: string,
  sessionBase: string,
  x: string,
  y: string,
  deps: PrRelativeDeps = defaultPrRelativeDeps,
  ownCommits: ReadonlySet<string> = new Set(),
): Promise<PrRelativeLeft> => {
  // On a depth-limited clone an empty-tree X may be a hidden parent, not a genuine root.
  if (x === git.EMPTY_TREE_SHA) {
    return (await git.depthLimited(dir))
      ? approximate(x, y, "shallow", null)
      : { x, y, left: x, baseline: "exact", basePoint: null };
  }
  if (!(await git.hasCommit(x, dir))) return approximate(x, y, "shallow", null);
  const bases = await git.mergeBasesAll(y, sessionBase, dir);
  // On a depth-limited clone, the ancestor shortcut is sound on a truncated graph,
  // but replay and base-point ambiguity are not: never replay or fetch there.
  if (await git.depthLimited(dir)) {
    const basePoint = bases[0];
    if (
      bases.length === 1 &&
      basePoint !== undefined &&
      (await git.isAncestor(basePoint, x, dir))
    ) {
      return { x, y, left: x, baseline: "exact", basePoint };
    }
    return approximate(x, y, "shallow", null);
  }
  if (bases.length === 0) return approximate(x, y, "git", null);
  const external = bases.filter((b) => !ownCommits.has(b));
  let allAncestors = true;
  for (const base of external) {
    if (!(await git.isAncestor(base, x, dir))) {
      allAncestors = false;
      break;
    }
  }
  if (allAncestors) {
    return {
      x,
      y,
      left: x,
      baseline: "exact",
      basePoint: external.length === 1 ? (external[0] ?? null) : null,
    };
  }
  let basePoint = external[0] ?? null;
  let virtualBase = false;
  if (external.length > 1) {
    const folded = await foldBases(external, dir, deps);
    if (folded.kind === "conflict") return approximate(x, y, "history", null);
    if (folded.kind === "error") return approximate(x, y, folded.reason, null);
    basePoint = folded.oid;
    virtualBase = true;
  }
  if (basePoint === null) return approximate(x, y, "git", null);
  const virtual = virtualBase ? { virtualBase: true as const } : {};
  // The plain merge first: clean, it is T (-X ours changes nothing without a
  // conflict); conflicted, it names EVERY conflicted file, including the
  // content conflicts -X ours then settles silently (design 2026-10-01).
  const plain = await deps.mergeTree(x, basePoint, dir);
  if (plain.kind === "clean")
    return { x, y, left: plain.tree, baseline: "replayed", basePoint, ...virtual };
  if (plain.kind !== "conflict" || !plain.tree || !plain.conflicted?.length) {
    // A conflict git listed no paths for, a replay error, or git without --write-tree.
    const kind = plain.kind === "conflict" || plain.kind === "no-write-tree" ? plain.kind : "error";
    return { ...approximate(x, y, reasonOf(kind), basePoint), ...virtual };
  }
  // What the plain merge's names stand for; the labels.
  const labeled = await classifyConflicted(plain.conflicted, x, basePoint, dir);
  if (labeled === null) return { ...approximate(x, y, "conflict", basePoint), ...virtual };
  // Content conflicts resolve hunk by hunk to X's side (-X ours); what is
  // still conflicted after that (structural ones, or every one on a git
  // without -X) resolves path by path to X's entry. Every file the plain
  // merge named is labeled: only those can show base changes the author's
  // merge kept.
  const favored = await deps.mergeTree(x, basePoint, dir, { favorOurs: true });
  const merged = favored.kind === "unsupported" ? plain : favored;
  let left: string | null = null;
  if (merged.kind === "clean") left = merged.tree;
  else if (merged.kind === "conflict" && merged.tree && merged.conflicted?.length) {
    // The real paths resolve to X's side, and git's aside copies go (X has
    // none of them: an aside is a name in none of the merge's inputs).
    const still = await classifyConflicted(merged.conflicted, x, basePoint, dir);
    if (still !== null) {
      left = await git.treeWithEntriesOf(merged.tree, x, [...still.logical, ...still.asides], dir);
    }
  }
  if (left === null) return { ...approximate(x, y, "conflict", basePoint), ...virtual };
  return {
    x,
    y,
    left,
    baseline: "replayed",
    basePoint,
    conflicted: labeled.logical,
    ...virtual,
  };
};

export interface PrRelativeResolution extends PrRelativeLeft {
  /** Left path (`oldPath`) → a commit holding exactly T's blob (x, or basePoint). */
  leftCommits: ReadonlyMap<string, string>;
  /** Both sides' paths of left..y. */
  paths: ReadonlySet<string>;
}

export interface PrRelativeSession {
  dir: string;
  base: string;
  pr?: { commits: readonly { oid: string }[] };
  owner: SessionOwner;
}

const leftCommitsFor = async (
  session: PrRelativeSession,
  x: string,
  left: string,
  basePoint: string | null,
  changed: readonly git.FileChange[],
): Promise<Map<string, string>> => {
  const leftPaths = changed.filter((file) => file.status !== "added").map((file) => file.oldPath);
  const result = new Map<string, string>();
  if (left === x || left === git.EMPTY_TREE_SHA) {
    if (left !== git.EMPTY_TREE_SHA && x !== git.EMPTY_TREE_SHA) {
      for (const path of leftPaths) result.set(path, x);
    }
    return result;
  }
  const atLeft = await git.blobsAt(left, leftPaths, session.dir);
  const atX = await git.blobsAt(x, leftPaths, session.dir);
  const atBase: git.BlobMap =
    basePoint !== null ? await git.blobsAt(basePoint, leftPaths, session.dir) : {};
  for (const path of leftPaths) {
    const blob = atLeft[path] ?? ABSENT_BLOB;
    if (blob === ABSENT_BLOB) continue;
    if (blob === atX[path]) result.set(path, x);
    else if (basePoint !== null && blob === atBase[path]) result.set(path, basePoint);
  }
  return result;
};

export const computePrRelativeResolution = async (
  session: PrRelativeSession,
  x: string,
  y: string,
  deps: PrRelativeDeps = defaultPrRelativeDeps,
): Promise<PrRelativeResolution> => {
  const prLeft = await computePrRelativeLeft(
    session.dir,
    session.base,
    x,
    y,
    deps,
    new Set(session.pr?.commits.map((c) => c.oid)),
  );
  const changed = await git.filesInRange(prLeft.left, y, session.dir);
  const leftCommits = await leftCommitsFor(
    session,
    x,
    prLeft.left,
    prLeft.virtualBase ? null : prLeft.basePoint,
    changed,
  );
  const paths = new Set(changed.flatMap((file) => [file.path, file.oldPath]));
  return {
    ...prLeft,
    leftCommits,
    paths,
  };
};

export const prRelativeScopeOf = (session: PrRelativeSession): DisposerScope =>
  ownerOf(session).scope;

const prRelativeCacheOf = createWeakOwnerMemo<
  DisposerScope,
  PartitionedCache<PrRelativeSession, string, PrRelativeResolution>
>((scope) =>
  createPartitionedCache<PrRelativeSession, string, PrRelativeResolution>(
    {
      name: "pr-relative-resolution",
      invalidation: {
        on: "never",
        why: "deterministic git operations on immutable local commit objects",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1000,
    },
    { scope },
    (k) => k,
  ),
);

// oxlint-disable-next-line purr/no-adhoc-state -- controller: session keys for pr relative
const sessionKeys = new WeakMap<PrRelativeSession, Set<string>>();
const keysOf = (session: PrRelativeSession): Set<string> => {
  let keys = sessionKeys.get(session);
  if (!keys) {
    keys = new Set();
    sessionKeys.set(session, keys);
  }
  return keys;
};

export const ensurePrRelative = async (
  session: PrRelativeSession,
  x: string,
  y: string,
  deps: PrRelativeDeps = defaultPrRelativeDeps,
): Promise<PrRelativeResolution> => {
  const scope = prRelativeScopeOf(session);
  const key = `${x}\u0000${y}`;
  const answer = await prRelativeCacheOf(scope).get(session, key, async () => {
    const value = await computePrRelativeResolution(session, x, y, deps);
    return { kind: "ok", value };
  });
  const keys = keysOf(session);
  keys.delete(key);
  keys.add(key);
  while (keys.size > 10_000) {
    const oldest = keys.values().next().value;
    if (!oldest) break;
    keys.delete(oldest);
  }
  return answer.value;
};

/** Installs an already-computed resolution (the synchronous swap). */
export const putPrRelative = (session: PrRelativeSession, value: PrRelativeResolution): void => {
  const scope = prRelativeScopeOf(session);
  const key = `${value.x}\u0000${value.y}`;
  prRelativeCacheOf(scope).put(session, key, { kind: "ok", value });
  const keys = keysOf(session);
  keys.delete(key);
  keys.add(key);
  while (keys.size > 10_000) {
    const oldest = keys.values().next().value;
    if (!oldest) break;
    keys.delete(oldest);
  }
};

/** Forgets one pair so the next ensure recomputes it (a pruned replayed tree). */
export const dropPrRelative = (session: PrRelativeSession, x: string, y: string): void => {
  const scope = prRelativeScopeOf(session);
  const key = `${x}\u0000${y}`;
  prRelativeCacheOf(scope).delete(session, key);
  keysOf(session).delete(key);
};

export const prRelativeResolutionsOf = (session: PrRelativeSession): PrRelativeResolution[] => {
  const scope = session.owner.scope;
  const cache = prRelativeCacheOf(scope);
  const result: PrRelativeResolution[] = [];
  const keys = sessionKeys.get(session);
  if (keys) {
    for (const key of keys) {
      const peeked = cache.peek(session, key);
      if (peeked) result.push(peeked.value);
      else keys.delete(key);
    }
  }
  return result;
};
