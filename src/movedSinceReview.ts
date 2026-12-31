import { createHash } from "node:crypto";
import type {
  Mark,
  MovedSinceReview,
  MovedSinceReviewPayload,
  WhitespaceMode,
} from "@purr/api-types";
import * as git from "./git.ts";
import { historyGeneration } from "./historyGeneration.ts";
import { fileIncarnation, recordIdentity, sessionIncarnations } from "./incarnations.ts";
import {
  getBlobLineMap,
  mergeIntervals,
  scopeDiffLoad,
  scopeRevs,
  unmappedIntervals,
} from "./marks.ts";
import type { MoveService } from "./moveService.ts";
import * as review from "./review.ts";
import type { Session } from "./review.ts";
import { ABSENT_BLOB } from "./state.ts";
import {
  createPartitionedCache,
  createWeakCache,
  createWeakOwnerMemo,
  type Cache,
  type DisposerScope,
  type PartitionedCache,
} from "./cache.ts";

export interface MovedSinceReviewPayloadEntry {
  marks: readonly Mark[];
  head: string;
  generation: number;
  anchorIdentities: readonly unknown[];
  /** By the setting All changes was read in, for the lines it shows as changed. */
  payloads: Partial<Record<WhitespaceMode, MovedSinceReviewPayload>>;
}

interface MovedSinceReviewCaches {
  payloadCache: Cache<Session, MovedSinceReviewPayloadEntry>;
  blobCache: PartitionedCache<Session, string, string>;
}

const movedSinceReviewCachesOf = createWeakOwnerMemo<DisposerScope, MovedSinceReviewCaches>(
  (scope) => ({
    payloadCache: createWeakCache<Session, MovedSinceReviewPayloadEntry>(
      {
        name: "moved-since-review-payload",
        invalidation: {
          on: "never",
          why: "code move detection between reviewed anchor and head",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
      },
      { scope },
    ),
    blobCache: createPartitionedCache<Session, string, string>(
      {
        name: "moved-since-review-blobs",
        invalidation: {
          on: "never",
          why: "code move detection between reviewed anchor and head",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: 5000,
      },
      { scope },
      (k) => k,
    ),
  }),
);

const blobsFor = async (
  session: Session,
  rev: string,
  paths: Iterable<string>,
): Promise<ReadonlyMap<string, string> | null> => {
  const scope = review.sessionScopeOf(session);
  const cache = movedSinceReviewCachesOf(scope).blobCache;
  const wanted = [...new Set(paths)];
  const unread = wanted.filter((path) => cache.peek(session, `${rev}\0${path}`) === undefined);
  if (unread.length > 0) {
    const read = await git.blobsAtChecked(rev, unread, session.dir);
    if (!read) return null;
    for (const path of unread) {
      cache.put(session, `${rev}\0${path}`, { kind: "ok", value: read[path] ?? ABSENT_BLOB });
    }
  }
  return new Map(
    wanted.map((path) => [path, cache.peek(session, `${rev}\0${path}`)?.value ?? ABSENT_BLOB]),
  );
};

/**
 * Finds code previously reviewed at earlier PR revisions that has since moved.
 *
 * Algorithm:
 * - Identifies anchors: review revisions R with marks whose newRange intervals are lost.
 * - Loss is determined against the head tree (including files All changes does not list).
 * - Up to four newest anchors are analyzed; excess anchors set incomplete: true.
 * - Non-blocking: peeks cached raw R..head pairs; missing pairs are enqueued historically.
 * - Filters for exact, ungrouped, whole-line moves intersecting reviewed lines.
 * - Deduplicates by target occurrence: newest R wins, then larger reviewed mask.
 * - Memoizes derived payload per session by marks, head, generation, and anchor identities.
 *
 * `mode` is the reader's whitespace setting: a target's changed lines are those All changes shows
 * them, which are what they can mark there.
 */
export const movedSinceReview = async (
  session: Session,
  moveService: MoveService,
  mode: WhitespaceMode = "shown",
): Promise<MovedSinceReviewPayload> => {
  const marks = session.state?.marks ?? [];
  if (marks.length === 0 || !session.dir) {
    return { moves: [], pending: false, incomplete: false };
  }

  const commits = session.pr?.commits ?? [];
  if (commits.length === 0) {
    return { moves: [], pending: false, incomplete: false };
  }

  const rankOf = new Map(commits.map((c, i) => [c.oid, i] as const));
  const isCandidate = (m: Mark): boolean => m.markedAt !== session.head && rankOf.has(m.markedAt);

  if (!marks.some(isCandidate)) {
    return { moves: [], pending: false, incomplete: false };
  }

  const gen = historyGeneration(session);
  const inc = await sessionIncarnations(session);

  // Where each incarnation stands at head: its All changes path and its blob there.
  const headShape = await review.headShape(session);
  const headPathOf = new Map<string, string>();
  const headBlob = new Map<string, string>();
  for (const file of headShape.files) {
    const id = fileIncarnation(inc, file, session);
    if (id === null) continue;
    const removed = file.status === "removed";
    if (removed && headPathOf.has(id)) continue;
    headPathOf.set(id, removed ? file.oldPath || file.path : file.path);
    if (!removed) headBlob.set(id, file.blob);
  }

  const candidateMarks = marks.filter(
    (m) => isCandidate(m) && m.newRange !== null && m.newBlob !== ABSENT_BLOB,
  );

  const unreadPaths = new Set<string>();
  for (const m of candidateMarks) {
    const id = recordIdentity(inc, m);
    if (id === null) continue;
    const path = inc.pathAt(session.head, id);
    if (path != null && !headBlob.has(id)) {
      unreadPaths.add(path);
    }
  }

  const readAtHead =
    unreadPaths.size > 0 ? await blobsFor(session, session.head, unreadPaths) : new Map();

  const blobAtHead = (id: string): string | null => {
    const listed = headBlob.get(id);
    if (listed !== undefined) return listed;
    const path = inc.pathAt(session.head, id);
    if (path == null) return ABSENT_BLOB;
    if (!readAtHead) return null;
    return readAtHead.get(path) ?? ABSENT_BLOB;
  };

  // Identify anchor revisions with lost reviewed intervals
  const anchorsWithLoss = new Set<string>();
  for (const m of candidateMarks) {
    const id = recordIdentity(inc, m);
    if (id === null) continue; // Identity unavailable -> unknown, contributes nothing
    const H = blobAtHead(id);
    if (H === null) continue; // Blob unavailable -> unknown, contributes nothing

    const headPath = inc.pathAt(session.head, id) ?? m.path;
    let lost: [number, number][] = [];

    if (H === ABSENT_BLOB) {
      // Confirmed absent at head -> all reviewed intervals are lost
      lost = [[m.newRange![0], m.newRange![1]]];
    } else if (H === m.newBlob) {
      // Identical post-image at head -> unchanged, nothing lost
      lost = [];
    } else {
      const map = await getBlobLineMap(session, m.newBlob, H, headPath);
      if (map.status === "mapped") {
        lost = unmappedIntervals(map.hunks, m.newRange!);
      } else if (map.status === "same") {
        lost = [];
      } else {
        // Line map unavailable -> unknown, contributes nothing
        lost = [];
      }
    }

    if (lost.length > 0) {
      anchorsWithLoss.add(m.markedAt);
    }
  }

  if (anchorsWithLoss.size === 0) {
    return { moves: [], pending: false, incomplete: false };
  }

  // Sort anchors newest R first (descending rank in session.pr.commits)
  const sortedAnchors = [...anchorsWithLoss].toSorted(
    (a, b) => (rankOf.get(b) ?? 0) - (rankOf.get(a) ?? 0),
  );

  let incomplete = false;
  let selectedAnchors = sortedAnchors;
  if (sortedAnchors.length > 4) {
    incomplete = true;
    selectedAnchors = sortedAnchors.slice(0, 4);
  }

  // The change whose moves are read: a local change's are cached apart from any GitHub PR's.
  const prRef = review.eventChangeOf(session);

  // Check cache hit for the derived payload
  const currentAnchorIdentities: unknown[] = [];
  for (const R of selectedAnchors) {
    const pair = { repoDir: session.dir, baseRev: R, headRev: session.head, prRef };
    const peeked = await moveService.peek(pair);
    currentAnchorIdentities.push(peeked ?? (await moveService.historicalStatus(pair, gen)));
  }

  const scope = review.sessionScopeOf(session);
  const caches = movedSinceReviewCachesOf(scope);
  const currentPayloads = (): MovedSinceReviewPayloadEntry["payloads"] => {
    const hit = caches.payloadCache.peek(session)?.value;
    return hit &&
      hit.marks === marks &&
      hit.head === session.head &&
      hit.generation === gen &&
      hit.anchorIdentities.length === currentAnchorIdentities.length &&
      hit.anchorIdentities.every((id, idx) => id === currentAnchorIdentities[idx])
      ? hit.payloads
      : {};
  };
  const known = currentPayloads()[mode];
  if (known) return known;

  let pending = false;
  const witnesses: MovedSinceReview[] = [];

  // Load All changes diff hunks to compute changed intervals on targets
  const headRevs = await scopeRevs(session, undefined);
  const { files: headDiffFiles, cached: headDiffRead } = await scopeDiffLoad(
    session,
    headRevs,
    mode,
  );
  if (!headDiffRead) incomplete = true;

  for (const R of selectedAnchors) {
    const pair = { repoDir: session.dir, baseRev: R, headRev: session.head, prRef };
    const cached = await moveService.peek(pair);

    if (!cached) {
      const status = await moveService.historicalStatus(pair, gen);
      if (status === "failed") {
        incomplete = true;
      } else {
        await moveService.enqueueHistorical({
          ...pair,
          generation: gen,
        });
        pending = true;
      }
      continue;
    }

    if (cached.limited) {
      incomplete = true;
    }

    // Collect union of reviewed intervals at R per path
    const reviewedRangesByPath = new Map<string, [number, number][]>();
    for (const m of candidateMarks) {
      if (m.markedAt !== R || m.newRange === null || m.newBlob === ABSENT_BLOB || !m.path) {
        continue;
      }
      const list = reviewedRangesByPath.get(m.path) ?? [];
      list.push(m.newRange);
      reviewedRangesByPath.set(m.path, list);
    }
    for (const [p, ranges] of reviewedRangesByPath.entries()) {
      reviewedRangesByPath.set(p, mergeIntervals(ranges));
    }

    // Filter eligible moves
    for (const move of cached.moves) {
      if (move.kind !== "exact" || move.groupId !== undefined) continue;

      const isWholeLine =
        move.source.startColumn === undefined &&
        move.source.endColumn === undefined &&
        move.target.startColumn === undefined &&
        move.target.endColumn === undefined;
      if (!isWholeLine) continue;

      const reviewedRanges = reviewedRangesByPath.get(move.source.path);
      if (!reviewedRanges || reviewedRanges.length === 0) continue;

      const reviewed: [number, number][] = [];
      for (const [rStart, rEnd] of reviewedRanges) {
        const start = Math.max(rStart, move.source.startLine);
        const end = Math.min(rEnd, move.source.endLine);
        if (start <= end) {
          reviewed.push([start, end]);
        }
      }
      if (reviewed.length === 0) continue;

      // Find target's RIGHT changed lines in All changes
      const targetDiffFile = headDiffFiles.find(
        (f) => f.path === move.target.path || f.oldPath === move.target.path,
      );

      const addLines = new Set<number>();
      if (targetDiffFile) {
        for (const hunk of targetDiffFile.hunks) {
          for (const line of hunk.lines) {
            if (line.type === "add" && line.newNumber !== null) {
              addLines.add(line.newNumber);
            }
          }
        }
      }

      const changedLines: number[] = [];
      for (let line = move.target.startLine; line <= move.target.endLine; line++) {
        if (addLines.has(line)) {
          changedLines.push(line);
        }
      }

      const changed = mergeIntervals(changedLines.map((n): [number, number] => [n, n]));
      const anchorLine = changed.length > 0 ? changed[0]![0] : null;

      const id = createHash("sha256").update(`${R}\0${session.head}\0${move.id}`).digest("hex");

      witnesses.push({
        id,
        reviewedAt: R,
        comparison: { base: R, head: session.head },
        source: {
          path: move.source.path,
          startLine: move.source.startLine,
          endLine: move.source.endLine,
        },
        reviewed,
        target: {
          path: move.target.path,
          startLine: move.target.startLine,
          endLine: move.target.endLine,
        },
        changed,
        allChanges: { base: headRevs.base, head: headRevs.head },
        anchorLine,
      });
    }
  }

  // Deduplicate by target (path + range): newest R wins, then larger reviewed mask
  const byTarget = new Map<string, MovedSinceReview[]>();
  for (const w of witnesses) {
    const key = `${w.target.path}:${w.target.startLine}-${w.target.endLine}`;
    const list = byTarget.get(key) ?? [];
    list.push(w);
    byTarget.set(key, list);
  }

  const dedupedMoves: MovedSinceReview[] = [];
  for (const group of byTarget.values()) {
    if (group.length === 1) {
      dedupedMoves.push(group[0]!);
      continue;
    }
    group.sort((a, b) => {
      const rankDiff = (rankOf.get(b.reviewedAt) ?? 0) - (rankOf.get(a.reviewedAt) ?? 0);
      if (rankDiff !== 0) return rankDiff;
      const aMask = a.reviewed.reduce((sum, [s, e]) => sum + (e - s + 1), 0);
      const bMask = b.reviewed.reduce((sum, [s, e]) => sum + (e - s + 1), 0);
      return bMask - aMask;
    });
    dedupedMoves.push(group[0]!);
  }

  // Sort moves deterministically by target path then startLine
  const sortedMoves = dedupedMoves.toSorted(
    (a, b) => a.target.path.localeCompare(b.target.path) || a.target.startLine - b.target.startLine,
  );

  const payload: MovedSinceReviewPayload = {
    moves: sortedMoves,
    pending,
    incomplete,
  };

  // Without the All changes diff the moves lack their changed lines: the next read tries again.
  if (!headDiffRead) return payload;
  caches.payloadCache.put(session, {
    kind: "ok",
    value: {
      marks,
      head: session.head,
      generation: gen,
      anchorIdentities: currentAnchorIdentities,
      payloads: { ...currentPayloads(), [mode]: payload },
    },
  });

  return payload;
};
