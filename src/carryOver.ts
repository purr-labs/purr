// Carries review records across a rewrite of the PR's commits. A record
// made at a revision the chain no longer resolves is stranded: it still
// counts where its own blobs match, but its view context and incarnation name
// commits that are gone. Planning pairs each old commit with its rewrite,
// re-anchors each record's context, follows its path, and projects its lines
// through blob line maps. Planning only reads; `applyCarryOver`
// (src/reviewWrites.ts) writes the plan in one synchronous step.

import { randomUUID } from "node:crypto";
import type { FileAck, LineMapPayload, Mark, VerifiedOpKind } from "@purr/api-types";
import { ABSENT_BLOB_OID, OPS_NOTES_REF, resolveRefOid } from "@purr/ops";
import { ALL_CONTEXT, formatContext, parseContext, type ViewContext } from "@purr/scope";
import * as git from "./git.ts";
import {
  claimedPaths,
  identityRevOf,
  recordRelates,
  relationTarget,
  sessionIncarnations,
  type RelationTarget,
} from "./incarnations.ts";
import { mapBounded } from "./mapBounded.ts";
import * as marks from "./marks.ts";
import type { DiffFileInput } from "./marks.ts";
import { resolveScopeOpsInternal } from "./ops.ts";
import { changeIdentityOf, isLineless, sameChange } from "./records.ts";
import type { Session } from "./review.ts";
import { pathOf } from "./reviewWrites.ts";
import type { ResolvedScopeOids } from "./scope.ts";
import { ABSENT_BLOB, type ReviewState } from "./state.ts";

/** What planning may do to reach old commits the clone no longer has. */
export interface CarryOverEnv {
  /** False when purr knows it is offline: no fetch is tried. */
  online: boolean;
  /** A shallow clone cannot be trusted to fetch history by oid: no fetch is tried. */
  shallow: boolean;
  /** True when a persisted content-mode fetch failure is eligible to retry (once per head per account generation). */
  retryFetch?: boolean;
}

/** One record's carried lines at one place: written as a mark with `on: true`. */
export interface CarryPiece {
  oldBlob: string;
  newBlob: string;
  path: string;
  target: RelationTarget;
  identityAt: string;
  context: ViewContext;
  markedAt: string;
  /** Old-side lines of `oldBlob`, each one of the target view's deleted lines. */
  left: number[];
  /** New-side lines of `newBlob`, each one of the target view's added lines. */
  right: number[];
  nameId?: string;
  hiddenOnly?: true;
}

export interface CarryNamePlan {
  id: string;
  sourceId?: string;
  destination: { path: string; identityAt: string; markedAt: string } | "keep";
}

/**
 * One stranded record and what replaces it: `pieces` for a mark, `acks` for
 * an ack (either may be empty: the record is removed). `counted` and `kept`
 * are line keys (`R:<blob>:<line>` / `L:<blob>:<line>`, in the record's own
 * blob), so two records covering the same line count it once.
 */
export interface CarrySource {
  kind: "mark" | "ack";
  id: string;
  pieces: CarryPiece[];
  acks: FileAck[];
  counted: string[];
  kept: string[];
}

export interface CarryOverPlan {
  /** The revisions the plan was made at; a session on others discards it. */
  base: string;
  head: string;
  /** The stranded revisions the plan covers, sorted. */
  revisions: string[];
  /** The old chains' tips, newest committer date first. */
  oldTips: string[];
  /** "content" when some old commit could not be read: those records carry by blob. */
  mode: "commits" | "content";
  reason?: "shallow" | "offline" | "fetch";
  /**
   * git failed placing some record: a stranded mark or ack is retried by a later session build,
   * while a stranded name observation waits for the next carry-over that has marks or acks to
   * place (observations alone never trigger one; until then it relates by path).
   */
  incomplete?: true;
  /** Old commits paired with a rewrite, and those left without one. */
  matched: number;
  unmatched: number;
  sources: CarrySource[];
  names: CarryNamePlan[];
  stillCurrent?: () => boolean;
}

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Git reads a carry-over runs at once: enough to overlap git's startup,
 * few enough not to flood the host with processes on a large PR.
 */
const GIT_CONCURRENCY = 8;

/** `git range-diff` runs only when both leftover sides hold 1–`RANGE_DIFF_CAP` commits. */
export const RANGE_DIFF_CAP = 200;

export const rangeDiffEligible = (oldCount: number, newCount: number): boolean =>
  oldCount > 0 && newCount > 0 && oldCount <= RANGE_DIFF_CAP && newCount <= RANGE_DIFF_CAP;

/** The revisions review records were made at that the session's chain no longer resolves, sorted. */
export const strandedRevisions = async (session: Session): Promise<string[]> => {
  const made = [
    ...session.state.marks.map((m) => m.markedAt),
    ...session.state.acks.map((a) => a.markedAt),
  ].filter((rev): rev is string => rev !== undefined && OID.test(rev));
  // An unreviewed PR, the common case, never builds the chain index.
  if (made.length === 0) return [];
  const inc = await sessionIncarnations(session);
  return [...new Set(made.filter((rev) => !inc.hasRev(rev)))].toSorted();
};

/**
 * The stranded revisions a carry-over should run for, or null when there is
 * nothing to do: none is stranded, or the log holds an entry for this head
 * that covered them all. An entry git could not finish never settles: the
 * next session build retries its stranded marks or acks, while a stranded
 * observation waits for a carry-over with marks or acks to place. A
 * content-only entry made offline, or in a shallow clone, does not count
 * once that no longer holds: the retry can read the old commits. A failed
 * fetch is not retried at the same head.
 */
export const needsCarryOver = async (
  session: Session,
  env: CarryOverEnv,
): Promise<string[] | null> => {
  if (session.commitsPaging) return null;
  const revisions = await strandedRevisions(session);
  if (revisions.length === 0) return null;
  const settled = (session.state.carryOvers ?? []).some((e) => {
    if (e.head !== session.head) return false;
    if (e.incomplete) return false;
    if (e.mode === "content" && e.reason === "offline" && env.online) return false;
    if (e.mode === "content" && e.reason === "shallow" && !env.shallow) return false;
    if (e.mode === "content" && e.reason === "fetch" && env.retryFetch) return false;
    const covered = new Set(e.revisions);
    return revisions.every((r) => covered.has(r));
  });
  return settled ? null : revisions;
};

/**
 * Pairs old commits with new ones by what survives a rebase: the stable patch
 * id first (a merge has none worth trusting), then author, email and message.
 * A key pairs only when exactly one not-yet-paired commit on each side has
 * it, and each commit pairs at most once. Returns old oid → new oid.
 */
export const matchByIdentity = (
  oldCommits: readonly git.LoggedCommit[],
  newCommits: readonly git.LoggedCommit[],
  oldPids: ReadonlyMap<string, string>,
  newPids: ReadonlyMap<string, string>,
): Map<string, string> => {
  const pairs = new Map<string, string>();
  const used = new Set<string>();
  const pass = (
    key: (c: git.LoggedCommit, pids: ReadonlyMap<string, string>) => string | undefined,
  ): void => {
    // Each key → its one commit, or null when two share it.
    const index = (
      commits: readonly git.LoggedCommit[],
      pids: ReadonlyMap<string, string>,
      taken: (oid: string) => boolean,
    ): Map<string, string | null> => {
      const byKey = new Map<string, string | null>();
      for (const c of commits) {
        if (taken(c.oid)) continue;
        const k = key(c, pids);
        if (k === undefined) continue;
        byKey.set(k, byKey.has(k) ? null : c.oid);
      }
      return byKey;
    };
    const olds = index(oldCommits, oldPids, (oid) => pairs.has(oid));
    const news = index(newCommits, newPids, (oid) => used.has(oid));
    for (const [k, o] of olds) {
      const n = news.get(k);
      if (o === null || n === null || n === undefined) continue;
      pairs.set(o, n);
      used.add(n);
    }
  };
  pass((c, pids) => (c.parents.length > 1 ? undefined : pids.get(c.oid)));
  pass((c) => `${c.authorName}\x00${c.authorEmail}\x00${c.message}`);
  return pairs;
};

/**
 * The file a record at `path` lands on in a view (spec §3's same-path
 * rule): the file at `path`; failing that, a RENAMED file whose old path
 * is `path`, when no file in the view is at `path`. Never by content.
 */
export const placeFile = (
  files: readonly DiffFileInput[],
  path: string,
): DiffFileInput | undefined =>
  files.find((f) => pathOf(f) === path) ??
  files.find((f) => f.status === "renamed" && f.oldPath === path);

/** The line keys of an inclusive `range` of `blob` (none for a null range). */
const rangeKeys = (
  tag: "L" | "R",
  blob: string,
  range: readonly [number, number] | null,
): string[] => {
  if (range === null) return [];
  const keys: string[] = [];
  for (let line = range[0]; line <= range[1]; line++) keys.push(`${tag}:${blob}:${line}`);
  return keys;
};

/** Where a record lands: the view it now belongs to, its context there, and its file. */
interface Place {
  revs: ResolvedScopeOids;
  context: ViewContext;
  file: DiffFileInput;
  hiddenFile: DiffFileInput;
  files: readonly DiffFileInput[];
}

interface ViewDiffs {
  real: DiffFileInput[];
  hidden: DiffFileInput[];
  hiddenByKey: Map<string, DiffFileInput>;
}

const hiddenOf = (diff: ViewDiffs, file: DiffFileInput): DiffFileInput =>
  diff.hiddenByKey.get(marks.fileKeyOf(file)) ?? file;

/**
 * Plans carrying every stranded record onto the session's chain; null when
 * nothing is stranded (see `needsCarryOver`) or git cannot read the chain.
 * Reads only. A record that cannot be placed yet (its blobs or history are
 * out of reach) stays as it is; one whose file is gone from its target is
 * lost, and the write removes it.
 */
export const planCarryOver = async (
  session: Session,
  env: CarryOverEnv,
): Promise<CarryOverPlan | null> => {
  const { dir, base, head } = session;
  if (!dir) return null;
  const revisions = await needsCarryOver(session, env);
  if (revisions === null) return null;
  // The records as they are now; the write re-reads each one by id.
  const stranded = new Set(revisions);
  const strandedMarks = session.state.marks.filter((m) => stranded.has(m.markedAt));
  const strandedAcks = session.state.acks.filter(
    (a): a is FileAck & { markedAt: string } =>
      a.markedAt !== undefined && stranded.has(a.markedAt),
  );

  // A record made in a commit view names only that commit; the heads review
  // writes were made under say where its chain ended (spec §3.1).
  const inc = await sessionIncarnations(session);
  const oldHeads = (session.state.heads ?? []).filter(
    (h) => OID.test(h) && !inc.hasRev(h) && !stranded.has(h),
  );

  // Reach the old commits. GitHub keeps force-pushed commits fetchable by oid
  // for a while, so a clone that lost them asks for each one, in turn (the
  // clone's fetch lock runs them one at a time anyway): the first that cannot
  // reach GitHub says the rest would not either.
  const absent = await git.missingObjects([...revisions, ...oldHeads], dir);
  let unreachable = false;
  if (absent.size > 0 && env.online && !env.shallow) {
    for (const oid of absent) {
      const outcome = await git.fetchOidOutcome(oid, dir, {
        account: session.account,
        scope: session.owner?.scope,
      });
      if (outcome === "fetched") absent.delete(oid);
      if (outcome === "unreachable") {
        unreachable = true;
        break;
      }
    }
  }
  // Only a stranded revision out of reach makes the plan content-only; a head
  // out of reach leaves its chain out, and its revisions are their own tips. A
  // fetch that could not reach GitHub means purr is offline, whatever the last
  // gh call said, so the carry-over runs again later (`needsCarryOver`).
  const missing = new Set(revisions.filter((r) => absent.has(r)));
  let reason: CarryOverPlan["reason"];
  if (missing.size > 0) {
    if (env.shallow) reason = "shallow";
    else if (!env.online || unreachable) reason = "offline";
    else reason = "fetch";
  }

  const present = revisions.filter((r) => !missing.has(r));
  const heads = oldHeads.filter((h) => !absent.has(h));
  const rawTips = present.length > 0 ? await git.independentTips([...present, ...heads], dir) : [];
  if (rawTips === null) return null;
  // Newest head first (spec §3.1): a rewrite can give a commit an older
  // committer date than the one it replaced, so the order review writes saw
  // the heads in decides; a tip no head names keeps git's date order, after.
  const recency = new Map((session.state.heads ?? []).map((h, i) => [h, i]));
  const tips = rawTips.toSorted((a, b) => (recency.get(b) ?? -1) - (recency.get(a) ?? -1));
  const newLog = await git.chainLog(base, head, dir);
  if (newLog === null) return null;
  const prSet = new Set(session.pr.commits.map((c) => c.oid));
  const newParents = new Map(newLog.map((c) => [c.oid, c.parents]));
  const newPids = (await git.patchIds(base, head, dir)) ?? new Map<string, string>();

  // Pair each old chain's commits with the new chain's (spec §3): identity
  // first, then `git range-diff` for what is left.
  const revMap = new Map<string, string>();
  const oldParents = new Map<string, string[]>();
  const tipOf = new Map<string, string>();
  const claimed = new Set<string>();
  const usedNew = new Set<string>();
  const oldTips: string[] = [];
  let matched = 0;
  let unmatched = 0;
  for (const tip of tips) {
    const oldBase = await git.mergeBaseOf(tip, base, dir);
    if (oldBase === null) continue;
    const log = await git.chainLog(oldBase, tip, dir);
    if (log === null) continue;
    // A head whose chain holds no stranded revision an earlier chain has not
    // handled has nothing left to carry.
    if (!stranded.has(tip) && !log.some((c) => stranded.has(c.oid) && !claimed.has(c.oid))) {
      continue;
    }
    oldTips.push(tip);
    const logSet = new Set(log.map((c) => c.oid));
    for (const c of log) {
      if (!oldParents.has(c.oid)) oldParents.set(c.oid, c.parents);
      if (!tipOf.has(c.oid)) tipOf.set(c.oid, tip);
    }
    if (!revMap.has(oldBase)) revMap.set(oldBase, base);
    // A commit still in the PR is its own counterpart; one an earlier tip
    // already paired is not paired twice.
    const oldCommits = log.filter((c) => !prSet.has(c.oid) && !claimed.has(c.oid));
    for (const c of oldCommits) claimed.add(c.oid);
    const newCommits = newLog.filter(
      (c) => prSet.has(c.oid) && !logSet.has(c.oid) && !usedNew.has(c.oid),
    );
    const oldPids = (await git.patchIds(oldBase, tip, dir)) ?? new Map<string, string>();
    const pairs = matchByIdentity(oldCommits, newCommits, oldPids, newPids);
    const pairedNew = new Set(pairs.values());
    const oldLeft = oldCommits.filter((c) => !pairs.has(c.oid));
    const newLeft = newCommits.filter((c) => !pairedNew.has(c.oid));
    if (rangeDiffEligible(oldLeft.length, newLeft.length)) {
      const ranged = await git.rangeDiffPairs(oldBase, tip, base, head, dir);
      const oldOk = new Set(oldLeft.map((c) => c.oid));
      const newOk = new Set(newLeft.map((c) => c.oid));
      for (const [o, n] of ranged ?? []) {
        if (oldOk.has(o) && newOk.has(n) && !pairedNew.has(n)) {
          pairs.set(o, n);
          pairedNew.add(n);
        }
      }
    }
    for (const [o, n] of pairs) {
      revMap.set(o, n);
      usedNew.add(n);
    }
    matched += pairs.size;
    unmatched += oldCommits.length - pairs.size;
  }

  /** A revision's counterpart on the new chain, or null when it has none. */
  const mapRev = (rev: string): string | null =>
    revMap.get(rev) ?? (prSet.has(rev) || rev === base ? rev : null);

  /** `reaches` answers, per `a\x1fb`: each pair is walked once per plan. */
  const reached = new Map<string, boolean>();
  /** Whether `a` is `b` or an ancestor of it on the new chain (the base always is). */
  const reaches = (a: string, b: string): boolean => {
    if (a === base) return true;
    const key = `${a}\x1f${b}`;
    const known = reached.get(key);
    if (known !== undefined) return known;
    let found = false;
    const seen = new Set<string>();
    const stack = [b];
    while (stack.length > 0) {
      const oid = stack.pop()!;
      if (oid === a) {
        found = true;
        break;
      }
      if (seen.has(oid)) continue;
      seen.add(oid);
      for (const p of newParents.get(oid) ?? []) stack.push(p);
    }
    reached.set(key, found);
    return found;
  };

  /**
   * The view a record made at `markedAt` in `context` belongs to on the new
   * chain (spec §4.2), or null when no view there spans what it spanned.
   */
  const targetOf = (
    markedAt: string,
    context: ViewContext,
  ): { revs: ResolvedScopeOids; context: ViewContext } | null => {
    const m2 = mapRev(markedAt);
    const ctx = parseContext(context);
    if (m2 === null || m2 === base || ctx === null) return null;
    if (ctx.kind === "all") return { revs: { base, head: m2 }, context: ALL_CONTEXT };
    const from = (before: string): string | null => {
      const a2 = mapRev(before);
      return a2 !== null && a2 !== m2 && reaches(a2, m2) ? a2 : null;
    };
    if (ctx.kind === "since") {
      const a2 = from(ctx.oid);
      if (a2 === null) return null;
      return { revs: { base: a2, head: m2 }, context: formatContext({ kind: "since", oid: a2 }) };
    }
    if (ctx.after !== markedAt) return null;
    // A commit view stays the commit's own view, whatever its new parent is.
    if (ctx.before === git.EMPTY_TREE_SHA || ctx.before === oldParents.get(markedAt)?.[0]) {
      const before2 = newParents.get(m2)?.[0] ?? git.EMPTY_TREE_SHA;
      return {
        revs: { base: before2, head: m2 },
        context: formatContext({ kind: "pair", before: before2, after: m2 }),
      };
    }
    const a2 = from(ctx.before);
    if (a2 === null) return null;
    return {
      revs: { base: a2, head: m2 },
      context: formatContext({ kind: "pair", before: a2, after: m2 }),
    };
  };

  const nameStatus = new Map<string, Promise<git.FileChange[] | null>>();
  /**
   * Where `path` at `a` is at `b`: renamed, the same, or null when `b`
   * removed it; undefined when git could not say.
   */
  const followPath = async (
    path: string,
    a: string,
    b: string,
  ): Promise<string | null | undefined> => {
    if (a === b) return path;
    const key = `${a}\x1f${b}`;
    let changes = nameStatus.get(key);
    if (!changes) {
      changes = git.nameStatus(a, b, dir);
      nameStatus.set(key, changes);
    }
    const list = await changes;
    if (list === null) return undefined;
    const entry = list.find((c) => c.oldPath === path);
    if (!entry) return path;
    if (entry.status === "removed") return null;
    return entry.status === "renamed" ? entry.path : path;
  };

  const diffs = new Map<string, Promise<ViewDiffs | null>>();
  /** The scope diff of `revs`, read once per plan; null when git could not produce it. */
  const viewFiles = (revs: ResolvedScopeOids): Promise<ViewDiffs | null> => {
    const key = `${revs.base}\x1f${revs.head}`;
    let files = diffs.get(key);
    if (!files) {
      files = Promise.all([
        marks.prefetchScopeDiff(session, revs, "shown").then(
          () => marks.cachedScopeDiff(session, revs, "shown"),
          () => null,
        ),
        marks.prefetchScopeDiff(session, revs, "hidden").then(
          () => marks.cachedScopeDiff(session, revs, "hidden"),
          () => null,
        ),
      ]).then(([real, hidden]) => {
        if (!real || !hidden) return null;
        return {
          real,
          hidden,
          hiddenByKey: new Map(hidden.map((f) => [marks.fileKeyOf(f), f])),
        };
      });
      diffs.set(key, files);
    }
    return files;
  };

  const headRevs: ResolvedScopeOids = { base, head };
  // Content mode reads a record's own blobs; one the clone lacks cannot carry yet.
  const contentBlobs = new Set<string>();
  for (const m of strandedMarks) {
    if (missing.has(m.markedAt)) contentBlobs.add(m.oldBlob).add(m.newBlob);
  }
  for (const a of strandedAcks) {
    if (missing.has(a.markedAt)) contentBlobs.add(a.change.oldBlob).add(a.change.newBlob);
  }
  contentBlobs.delete(ABSENT_BLOB);
  const blobsMissing = await git.missingObjects([...contentBlobs], dir);

  /** Whether git failed placing a record; see `CarryOverPlan.incomplete`. */
  let incomplete = false;
  const gitFailed = (): "stranded" => {
    incomplete = true;
    return "stranded";
  };

  /**
   * Where a record lands (spec §4): its counterpart view, or the head with
   * its context verbatim when there is none (§4.3), or by content alone when
   * its commit is out of reach (§4.4). "stranded": not placeable yet, left as
   * it is. "lost": its file is not at the target, so the record goes.
   */
  const placeOf = async (
    markedAt: string,
    context: ViewContext,
    path: string | null,
    recordBlobs: readonly string[],
    removal: boolean,
    identityAt?: string,
  ): Promise<Place | "lost" | "stranded"> => {
    if (path === null) return "stranded";

    const pick = (files: readonly DiffFileInput[], p: string | null): DiffFileInput | undefined =>
      p !== null ? placeFile(files, p) : undefined;

    if (missing.has(markedAt)) {
      if (recordBlobs.some((b) => blobsMissing.has(b))) return "stranded";
      const files = await viewFiles(headRevs);
      if (files === null) return gitFailed();
      const file = placeFile(files.real, path);
      if (!file) return "stranded";
      return {
        revs: headRevs,
        context,
        file,
        hiddenFile: hiddenOf(files, file),
        files: files.real,
      };
    }

    const target = targetOf(markedAt, context);
    if (target !== null) {
      const p =
        removal && identityAt !== undefined
          ? await followPath(path, identityAt, target.revs.base)
          : await followPath(path, markedAt, target.revs.head);
      if (p === undefined) return gitFailed();
      const files = await viewFiles(target.revs);
      if (files === null) return gitFailed();
      const file = pick(files.real, p);
      if (!file) return "lost";
      return { ...target, file, hiddenFile: hiddenOf(files, file), files: files.real };
    }

    // No counterpart view: follow the path along the old chain to its tip,
    // then across to the head.
    let p: string | null | undefined;
    if (removal && identityAt !== undefined) {
      p = await followPath(path, identityAt, base);
    } else {
      const tip = tipOf.get(markedAt) ?? markedAt;
      p = await followPath(path, markedAt, tip);
      if (typeof p === "string") p = await followPath(p, tip, head);
    }
    if (p === undefined) return gitFailed();
    const files = await viewFiles(headRevs);
    if (files === null) return gitFailed();
    const file = pick(files.real, p);
    if (!file) return "lost";
    return { revs: headRevs, context, file, hiddenFile: hiddenOf(files, file), files: files.real };
  };

  /**
   * A mark's lines carried onto `file`: each side's lines that map through
   * the blob line map onto one of the file's changed lines, plus the keys of
   * every line the mark covered and of every line kept.
   */
  const project = async (
    record: Mark,
    file: DiffFileInput,
    hiddenFile: DiffFileInput,
  ): Promise<{ left: number[]; right: number[]; counted: string[]; kept: string[] }> => {
    const realLines = marks.changedLinesOf(file);
    const hiddenLines = marks.changedLinesOf(hiddenFile);
    const counted: string[] = [];
    const kept: string[] = [];
    const side = async (
      tag: "L" | "R",
      from: string,
      range: readonly [number, number] | null,
      to: string,
      path: string,
      changedReal: ReadonlySet<number>,
      changedHidden: ReadonlySet<number>,
    ): Promise<number[]> => {
      if (range === null) return [];
      counted.push(...rangeKeys(tag, from, range));
      const carried: number[] = [];
      const keep = (line: number, mapped: number): void => {
        const ok =
          record.hiddenOnly === true
            ? changedHidden.has(mapped)
            : changedReal.has(mapped) || changedHidden.has(mapped);
        if (!ok) return;
        carried.push(mapped);
        kept.push(`${tag}:${from}:${line}`);
      };
      const lineMap = await marks.getBlobLineMap(session, from, to, path);
      if (lineMap.status === "same") {
        for (let line = range[0]; line <= range[1]; line++) keep(line, line);
      } else if (lineMap.status === "mapped") {
        marks.walkRange(lineMap.hunks, range, keep);
      }
      return carried;
    };
    const right = await side(
      "R",
      record.newBlob,
      record.newRange,
      file.blob ?? ABSENT_BLOB,
      pathOf(file),
      realLines.add,
      hiddenLines.add,
    );
    const left = await side(
      "L",
      record.oldBlob,
      record.oldRange,
      file.oldBlob ?? ABSENT_BLOB,
      file.oldPath ?? pathOf(file),
      realLines.del,
      hiddenLines.del,
    );
    return { left, right, counted, kept };
  };

  const markSources = await mapBounded(
    strandedMarks,
    GIT_CONCURRENCY,
    async (m): Promise<CarrySource | null> => {
      const context = m.context || ALL_CONTEXT;
      const removal = m.newBlob === ABSENT_BLOB;
      const place = await placeOf(
        m.markedAt,
        context,
        m.path ?? null,
        [m.oldBlob, m.newBlob],
        removal,
        m.identityAt,
      );
      if (place === "stranded") return null;
      if (place === "lost") {
        const counted = [
          ...rangeKeys("R", m.newBlob, m.newRange),
          ...rangeKeys("L", m.oldBlob, m.oldRange),
        ];
        return { kind: "mark", id: m.id, pieces: [], acks: [], counted, kept: [] };
      }
      const { file, hiddenFile, files } = place;
      const { left, right, counted, kept } = await project(m, file, hiddenFile);
      const piece: CarryPiece = {
        oldBlob: file.oldBlob ?? ABSENT_BLOB,
        newBlob: file.blob ?? ABSENT_BLOB,
        path: pathOf(file),
        target: relationTarget(inc, file, place.revs, claimedPaths(files)),
        identityAt: identityRevOf(file, place.revs),
        context: place.context,
        markedAt: place.revs.head,
        left,
        right,
        ...(m.nameId ? { nameId: m.nameId } : {}),
        ...(m.hiddenOnly ? { hiddenOnly: true as const } : {}),
      };
      const pieces = left.length + right.length > 0 ? [piece] : [];
      return { kind: "mark", id: m.id, pieces, acks: [], counted, kept };
    },
  );

  const ackSources = await mapBounded(
    strandedAcks,
    GIT_CONCURRENCY,
    async (a): Promise<CarrySource | null> => {
      const context = a.context || ALL_CONTEXT;
      const removal = a.change.newPath === null;
      const place = await placeOf(
        a.markedAt,
        context,
        a.change.newPath ?? a.change.oldPath,
        [a.change.oldBlob, a.change.newBlob],
        removal,
        a.identityAt,
      );
      if (place === "stranded") return null;
      const carried: FileAck[] = [];
      // An ack is for one line-less change: it carries only to the same change.
      if (place !== "lost" && isLineless(place.file)) {
        const { file } = place;
        const change = changeIdentityOf(
          file,
          file.oldBlob ?? ABSENT_BLOB,
          file.blob ?? ABSENT_BLOB,
        );
        if (sameChange(change, a.change)) {
          const identityAt = identityRevOf(file, place.revs);
          carried.push({
            id: randomUUID(),
            change,
            context: place.context,
            ...(identityAt ? { identityAt } : {}),
            markedAt: place.revs.head,
            ...(a.nameId ? { nameId: a.nameId } : {}),
          });
        }
      }
      return { kind: "ack", id: a.id, pieces: [], acks: carried, counted: [], kept: [] };
    },
  );

  const sources: CarrySource[] = [...markSources, ...ackSources].filter(
    (s): s is CarrySource => s !== null,
  );

  const strandedObs = (session.state.names ?? []).filter((n) => !inc.hasRev(n.markedAt));

  const coupledDestinations = new Map<
    string,
    { sourceId: string; destination: { path: string; identityAt: string; markedAt: string } }
  >();

  for (let i = 0; i < strandedMarks.length; i++) {
    const m = strandedMarks[i]!;
    if (!m.nameId || coupledDestinations.has(m.nameId)) continue;
    const src = markSources[i];
    if (src && src.pieces.length > 0) {
      const p = src.pieces[0]!;
      coupledDestinations.set(m.nameId, {
        sourceId: m.id,
        destination: {
          path: p.path,
          identityAt: p.identityAt,
          markedAt: p.markedAt,
        },
      });
    }
  }

  for (let j = 0; j < strandedAcks.length; j++) {
    const a = strandedAcks[j]!;
    if (!a.nameId || coupledDestinations.has(a.nameId)) continue;
    const src = ackSources[j];
    if (src && src.acks.length > 0) {
      const ack = src.acks[0]!;
      coupledDestinations.set(a.nameId, {
        sourceId: a.id,
        destination: {
          path: (ack.change.newPath ?? ack.change.oldPath)!,
          identityAt: ack.identityAt ?? head,
          markedAt: ack.markedAt ?? head,
        },
      });
    }
  }

  const namePlans = await mapBounded(
    strandedObs,
    GIT_CONCURRENCY,
    async (obs): Promise<CarryNamePlan> => {
      const coupled = coupledDestinations.get(obs.id);
      if (coupled) {
        return { id: obs.id, sourceId: coupled.sourceId, destination: coupled.destination };
      }
      if (missing.size > 0) {
        return { id: obs.id, destination: "keep" };
      }
      const removal = obs.identityAt !== obs.markedAt;
      if (!removal) {
        const tip = tipOf.get(obs.markedAt) ?? obs.markedAt;
        let p = await followPath(obs.path, obs.markedAt, tip);
        if (typeof p === "string") p = await followPath(p, tip, head);
        if (p === undefined) {
          incomplete = true;
          return { id: obs.id, destination: "keep" };
        }
        if (p === null) {
          return { id: obs.id, destination: "keep" };
        }
        const blobs = await git.blobsAtChecked(head, [p], dir);
        if (blobs === null) {
          incomplete = true;
          return { id: obs.id, destination: "keep" };
        }
        if (blobs[p] === undefined || blobs[p] === ABSENT_BLOB) {
          return { id: obs.id, destination: "keep" };
        }
        return {
          id: obs.id,
          destination: { path: p, identityAt: head, markedAt: head },
        };
      } else {
        const p = await followPath(obs.path, obs.identityAt, base);
        if (p === undefined) {
          incomplete = true;
          return { id: obs.id, destination: "keep" };
        }
        if (p === null) {
          return { id: obs.id, destination: "keep" };
        }
        const blobs = await git.blobsAtChecked(base, [p], dir);
        if (blobs === null) {
          incomplete = true;
          return { id: obs.id, destination: "keep" };
        }
        if (blobs[p] === undefined || blobs[p] === ABSENT_BLOB) {
          return { id: obs.id, destination: "keep" };
        }
        return {
          id: obs.id,
          destination: { path: p, identityAt: base, markedAt: head },
        };
      }
    },
  );

  // Warm the line maps the head's coverage reads for each carried piece, so
  // the first render after the write finds them cached instead of spawning
  // git. Each pair is read once, a few at a time.
  const headFiles = await viewFiles(headRevs);
  if (headFiles !== null) {
    const pairs = new Map<string, [from: string, to: string, path: string]>();
    const want = (from: string, to: string, path: string): void => {
      if (from === to || from === ABSENT_BLOB || to === ABSENT_BLOB) return;
      pairs.set(`${from}\x1f${to}\x1f${path}`, [from, to, path]);
    };
    for (const p of sources.flatMap((s) => s.pieces)) {
      const h = placeFile(headFiles.real, p.path);
      if (!h) continue;
      want(p.newBlob, h.blob ?? ABSENT_BLOB, pathOf(h));
      want(p.oldBlob, h.oldBlob ?? ABSENT_BLOB, h.oldPath ?? pathOf(h));
    }
    await mapBounded([...pairs.values()], GIT_CONCURRENCY, (pair) =>
      marks.getBlobLineMap(session, ...pair),
    );
  }

  return {
    base,
    head,
    revisions,
    oldTips,
    mode: missing.size > 0 ? "content" : "commits",
    ...(reason ? { reason } : {}),
    ...(incomplete ? { incomplete: true as const } : {}),
    matched,
    unmatched,
    sources,
    names: namePlans,
  };
};

/**
 * Only non-destructive op kinds auto-carry reviewed marks across pushed commits.
 * `delete_span` is intentionally excluded: deleted lines must be explicitly reviewed.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: non-destructive ops eligible for auto-carry-over
export const CARRYOVER_ELIGIBLE_OP_KINDS = new Set<VerifiedOpKind>(["rename_id", "move_span"]);

/**
 * Carries existing reviewed marks forward across verified `RenameIdentifier`
 * and `MoveSpan` operations (including partial-residual edits, keeping only
 * 0-residual lines reviewed and leaving residual edits unreviewed). Never
 * auto-carries across `DeleteSpan`.
 */
export const carryOverVerifiedOps = async (session: Session): Promise<void> => {
  const existingMarks = session.state.marks ?? [];
  if (existingMarks.length === 0 || !session.dir) return;

  const opsRef = await resolveRefOid(session.dir, OPS_NOTES_REF).catch(() => null);
  if (!opsRef) return;

  const commits = session.pr.commits.map((c) => c.oid);
  if (commits.length === 0) return;

  const inc = await sessionIncarnations(session);
  const draft: ReviewState = {
    ...session.state,
    marks: [...existingMarks],
  };
  let anyChanged = false;
  const lineMapMemo = new Map<string, LineMapPayload>();

  const lineMapCached = async (
    fromBlob: string,
    toBlob: string,
    path: string,
  ): Promise<LineMapPayload> => {
    if (fromBlob === toBlob) return { status: "same", hunks: [] };
    if (fromBlob === ABSENT_BLOB || toBlob === ABSENT_BLOB) return { status: "absent", hunks: [] };
    const key = `${fromBlob}\x1f${toBlob}\x1f${path}`;
    const hit = lineMapMemo.get(key);
    if (hit) return hit;
    const lm = await marks.getBlobLineMap(session, fromBlob, toBlob, path);
    lineMapMemo.set(key, lm);
    return lm;
  };

  const mapLineAcross = (lm: LineMapPayload, line: number): number | null => {
    if (lm.status === "same") return line;
    if (lm.status === "mapped") return marks.mapLine(lm.hunks, line);
    return null;
  };

  for (const commitOid of commits) {
    const commitOps = await resolveScopeOpsInternal(session, { kind: "commit", oid: commitOid });
    if (commitOps.ops.length === 0) continue;

    const preCommitOid = commitOps.base;
    const touchedPaths = new Set<string>();
    for (const op of commitOps.ops) {
      for (const p of Object.keys(op.step.inputs)) touchedPaths.add(p);
      for (const p of Object.keys(op.step.outputs)) touchedPaths.add(p);
    }
    if (touchedPaths.size === 0) continue;

    const [preBlobsRaw, postBlobsRaw] = await Promise.all([
      preCommitOid
        ? git.blobsAtChecked(preCommitOid, [...touchedPaths], session.dir)
        : Promise.resolve<Record<string, string> | null>({}),
      git.blobsAtChecked(commitOid, [...touchedPaths], session.dir),
    ]);
    const preBlobs = preBlobsRaw ?? {};
    const postBlobs = postBlobsRaw ?? {};

    const commitFiles: DiffFileInput[] = [...touchedPaths].map((p) => {
      const oldB = preBlobs[p];
      const newB = postBlobs[p];
      const oldBlob = oldB && oldB !== ABSENT_BLOB ? oldB : null;
      const newBlob = newB && newB !== ABSENT_BLOB ? newB : null;
      return {
        path: newBlob ? p : null,
        oldPath: oldBlob ? p : null,
        oldBlob,
        newBlob,
        blob: newBlob ?? undefined,
        status: oldBlob === null ? "added" : newBlob === null ? "removed" : "modified",
        binary: false,
        displayPath: p,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
    });
    const claimed = claimedPaths(commitFiles);
    const commitRevs = { base: preCommitOid, head: commitOid };
    const commitFileByPath = new Map(commitFiles.map((f) => [(f.path ?? f.oldPath)!, f]));

    const coveredLinesInBlob = async (path: string, targetBlob: string): Promise<Set<number>> => {
      const covered = new Set<number>();
      const targetFile = commitFileByPath.get(path);
      const targetRel = targetFile ? relationTarget(inc, targetFile, commitRevs, claimed) : null;
      const postB = postBlobs[path];
      for (const m of draft.marks ?? []) {
        if (m.newRange === null || m.newBlob === ABSENT_BLOB) continue;
        if (m.markedAt === commitOid && postB && m.newBlob === postB) continue;
        const relates = m.path === path || (targetRel !== null && recordRelates(inc, m, targetRel));
        if (!relates) continue;

        if (m.newBlob === targetBlob) {
          for (let l = m.newRange[0]; l <= m.newRange[1]; l++) covered.add(l);
        } else {
          const lm = await lineMapCached(m.newBlob, targetBlob, m.path ?? path);
          if (lm.status === "same") {
            for (let l = m.newRange[0]; l <= m.newRange[1]; l++) covered.add(l);
          } else if (lm.status === "mapped") {
            for (const l of marks.mapRange(lm.hunks, m.newRange)) covered.add(l);
          }
        }
      }
      return covered;
    };

    for (const op of commitOps.ops) {
      if (!CARRYOVER_ELIGIBLE_OP_KINDS.has(op.opKind)) continue;

      if (op.opKind === "rename_id") {
        for (const [p, rawOutOid] of Object.entries(op.step.outputs)) {
          const inBlob = op.step.inputs[p];
          if (!inBlob || inBlob === ABSENT_BLOB_OID || rawOutOid === ABSENT_BLOB_OID) continue;

          const coveredIn = await coveredLinesInBlob(p, inBlob);
          if (coveredIn.size === 0) continue;

          const postB = postBlobs[p];
          const postBlob = postB && postB !== ABSENT_BLOB ? postB : rawOutOid;
          const preB = preBlobs[p];
          const preBlob = preB && preB !== ABSENT_BLOB ? preB : ABSENT_BLOB;

          const lmPost = await lineMapCached(rawOutOid, postBlob, p);
          const surviving = new Set<number>();
          for (const l of coveredIn) {
            const mapped = mapLineAcross(lmPost, l);
            if (mapped !== null) surviving.add(mapped);
          }
          if (surviving.size === 0) continue;

          const file = commitFileByPath.get(p);
          if (!file) continue;
          const target = relationTarget(inc, file, commitRevs, claimed);
          await marks.updateMarksForBlobPair(
            draft,
            {
              oldBlob: preBlob,
              newBlob: postBlob,
              changes: marks
                .setToIntervals(surviving)
                .map(([start, end]) => ({ side: "RIGHT", start, end, on: true })),
              markedAt: commitOid,
              path: p,
              context: "",
              target,
              identityAt: identityRevOf(file, commitRevs),
            },
            session,
          );
          anyChanged = true;
        }
      } else if (op.opKind === "move_span" && op.step.op.kind === "move_span") {
        const { srcPath, dstPath } = op.step.op;
        const srcInBlob = op.step.inputs[srcPath];
        const dstOutBlob = op.step.outputs[dstPath];
        if (
          !srcInBlob ||
          srcInBlob === ABSENT_BLOB_OID ||
          !dstOutBlob ||
          dstOutBlob === ABSENT_BLOB_OID
        ) {
          continue;
        }

        const coveredSrc = await coveredLinesInBlob(srcPath, srcInBlob);
        if (coveredSrc.size === 0) continue;

        const opDstLines = new Set<number>();
        for (const lm of op.lineMaps) {
          if (lm.srcPath !== srcPath || lm.dstPath !== dstPath) continue;
          for (const pair of lm.pairs) {
            if (pair.kind !== "moved" && (srcPath !== dstPath || pair.kind !== "preserved")) {
              continue;
            }
            if (coveredSrc.has(pair.srcLine)) {
              opDstLines.add(pair.dstLine);
            }
          }
        }
        if (opDstLines.size === 0) continue;

        const dstPostB = postBlobs[dstPath];
        const dstPostBlob = dstPostB && dstPostB !== ABSENT_BLOB ? dstPostB : dstOutBlob;
        const dstPreB = preBlobs[dstPath];
        const dstPreBlob = dstPreB && dstPreB !== ABSENT_BLOB ? dstPreB : ABSENT_BLOB;

        const lmPost = await lineMapCached(dstOutBlob, dstPostBlob, dstPath);
        const survivingDst = new Set<number>();
        for (const l of opDstLines) {
          const mapped = mapLineAcross(lmPost, l);
          if (mapped !== null) survivingDst.add(mapped);
        }
        if (survivingDst.size === 0) continue;

        const dstFile = commitFileByPath.get(dstPath);
        if (!dstFile) continue;
        const target = relationTarget(inc, dstFile, commitRevs, claimed);
        await marks.updateMarksForBlobPair(
          draft,
          {
            oldBlob: dstPreBlob,
            newBlob: dstPostBlob,
            changes: marks
              .setToIntervals(survivingDst)
              .map(([start, end]) => ({ side: "RIGHT", start, end, on: true })),
            markedAt: commitOid,
            path: dstPath,
            context: "",
            target,
            identityAt: identityRevOf(dstFile, commitRevs),
          },
          session,
        );
        anyChanged = true;
      } else if (op.opKind === "delete_span" && op.step.op.kind === "delete_span") {
        // Reached only if CARRYOVER_ELIGIBLE_OP_KINDS were altered to permit delete_span.
        const delPath = op.step.op.path;
        const inBlob = op.step.inputs[delPath];
        if (!inBlob || inBlob === ABSENT_BLOB_OID) continue;

        const coveredIn = await coveredLinesInBlob(delPath, inBlob);
        const [delStart, delEnd] = op.step.op.range;
        const deletedCovered: number[] = [];
        for (let l = delStart; l <= delEnd; l++) {
          if (coveredIn.has(l)) deletedCovered.push(l);
        }
        if (deletedCovered.length === 0) continue;

        const preB = preBlobs[delPath];
        const preBlob = preB && preB !== ABSENT_BLOB ? preB : ABSENT_BLOB;
        const postB = postBlobs[delPath];
        const postBlob = postB && postB !== ABSENT_BLOB ? postB : ABSENT_BLOB;
        const delFile = commitFileByPath.get(delPath);
        if (!delFile) continue;
        const target = relationTarget(inc, delFile, commitRevs, claimed);
        await marks.updateMarksForBlobPair(
          draft,
          {
            oldBlob: preBlob,
            newBlob: postBlob,
            changes: marks
              .setToIntervals(deletedCovered)
              .map(([start, end]) => ({ side: "LEFT", start, end, on: true })),
            markedAt: commitOid,
            path: delPath,
            context: "",
            target,
            identityAt: identityRevOf(delFile, commitRevs),
          },
          session,
        );
        anyChanged = true;
      }
    }
  }

  if (anyChanged) {
    await session.ledger.publish({
      fields: { marks: draft.marks },
      interaction: false,
      expectCurrent: session,
    });
  }
};
