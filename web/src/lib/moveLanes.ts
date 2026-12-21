import type { CodeMove, DiffLine } from "@purr/api-types";
import { isFramedBy, moveFrameKey } from "./moveFrames.ts";

export const MAX_MOVE_LANES = 3;

/** One display row: a split pair, or a unified line (left = right = line). */
export type LaneRow = { left: DiffLine | null; right: DiffLine | null };

export type LanePiece = {
  lane: number;
  kind: "out" | "in" | "through";
  dir: "down" | "up";
  key: string;
};

export type LaneTable = {
  /** Pieces on display row k (index into the flat row list across all hunks). */
  pieces: (k: number) => readonly LanePiece[];
  /** Lanes whose line passes the boundary between rows k-1 and k: what a spanning row there draws. */
  across: (k: number) => readonly number[];
};

type Arrow = { key: string; from: number; to: number };

/**
 * Gives each key the lowest lane free over its span, shortest spans first; `null` when all `max`
 * lanes are taken. A key's span covers all its arrows (a group's pairs share one lane), so no two
 * keys in a lane ever overlap.
 */
export const assignLanes = (
  arrows: readonly Arrow[],
  max: number,
): ReadonlyMap<string, number | null> => {
  const byKey = new Map<string, [number, number]>();
  for (const { key, from, to } of arrows) {
    const span = byKey.get(key);
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    if (span) byKey.set(key, [Math.min(span[0], lo), Math.max(span[1], hi)]);
    else byKey.set(key, [lo, hi]);
  }
  const sorted = [...byKey].toSorted(
    ([ka, a], [kb, b]) => a[1] - a[0] - (b[1] - b[0]) || (ka < kb ? -1 : ka > kb ? 1 : 0),
  );
  const taken: [number, number][][] = Array.from({ length: max }, () => []);
  const lanes = new Map<string, number | null>();
  for (const [key, [lo, hi]] of sorted) {
    const free = taken.findIndex((spans) => spans.every(([a, b]) => hi < a || b < lo));
    lanes.set(key, free < 0 ? null : free);
    if (free >= 0) taken[free]!.push([lo, hi]);
  }
  return lanes;
};

const anchorOf = (indices: readonly number[]): number | null =>
  indices.length === 0 ? null : indices[Math.floor((indices.length - 1) / 2)]!;

/** Per display row, which arrow pieces it draws and which lanes cross it. Built once. */
export const buildLaneTable = (
  rows: readonly LaneRow[],
  moves: readonly CodeMove[],
  paths: { source: string | null; target: string | null },
): LaneTable => {
  type Resolved = {
    move: CodeMove;
    source: number | null;
    target: number | null;
  };
  const resolved: Resolved[] = [];
  for (const move of moves) {
    const sourceHere = move.source.path === paths.source;
    const targetHere = move.target.path === paths.target;
    const framed = (side: "source" | "target") => {
      const hits: number[] = [];
      rows.forEach((row, k) => {
        if (isFramedBy(side === "source" ? row.left : row.right, side, move)) hits.push(k);
      });
      return anchorOf(hits);
    };
    resolved.push({
      move,
      source: sourceHere ? framed("source") : null,
      target: targetHere ? framed("target") : null,
    });
  }

  // Same-file arrows: both ends are framed in these rows, on different rows.
  const arrows: Arrow[] = [];
  for (const { move, source, target } of resolved) {
    if (source !== null && target !== null && source !== target) {
      arrows.push({ key: moveFrameKey(move), from: source, to: target });
    }
  }
  const lanes = assignLanes(arrows, MAX_MOVE_LANES);

  const pieces: LanePiece[][] = rows.map(() => []);
  const crossing: Set<number>[] = Array.from({ length: rows.length + 1 }, () => new Set());
  // A group's pairs share a key and lane, so where they overlap (a shared source row, the run
  // down to the nearer target) they would draw the same piece twice: keep the first.
  const placed = new Set<string>();
  const place = (at: number, piece: LanePiece, id: string): void => {
    const slot = `${at}\0${piece.kind}\0${piece.lane}\0${piece.key}\0${id}`;
    if (placed.has(slot)) return;
    placed.add(slot);
    pieces[at]!.push(piece);
  };
  // Only an arrow whose two ends are both drawn here, and that fits a lane, gets pieces; every
  // other move (another file, an end outside the rows, no lane free) has its frames and banners.
  for (const { move, source, target } of resolved) {
    if (source === null || target === null || source === target) continue;
    const key = moveFrameKey(move);
    const lane = lanes.get(key) ?? null;
    if (lane === null) continue;
    const dir = target > source ? "down" : "up";
    place(source, { lane, kind: "out", dir, key }, "");
    place(target, { lane, kind: "in", dir, key }, "");
    const lo = Math.min(source, target);
    const hi = Math.max(source, target);
    for (let k = lo + 1; k < hi; k++) place(k, { lane, kind: "through", dir, key }, "");
    for (let k = lo + 1; k <= hi; k++) crossing[k]!.add(lane);
  }

  for (const row of pieces) row.sort((a, b) => a.lane - b.lane);

  const none: readonly never[] = Object.freeze([]);
  const sortedCrossing = crossing.map((lanesAt) => [...lanesAt].toSorted((a, b) => a - b));
  return {
    pieces: (k) => pieces[k] ?? none,
    across: (k) => sortedCrossing[k] ?? none,
  };
};
