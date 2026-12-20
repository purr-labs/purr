import type { CodeMove, DiffLine } from "@purr/api-types";
import { isFramedBy, moveFrameKey } from "./moveFrames.ts";

export const MAX_MOVE_LANES = 3;

/** One display row: a split pair, or a unified line (left = right = line). */
export type LaneRow = { left: DiffLine | null; right: DiffLine | null };

export type LanePiece =
  | { lane: number; kind: "out" | "in" | "through"; dir: "down" | "up"; key: string }
  | {
      lane: number | null;
      kind: "stub";
      dir: "down" | "up" | "away";
      key: string;
      move: CodeMove;
      end: "source" | "target";
      label: string;
    };

export type LaneTable = {
  /** Pieces on display row k (index into the flat row list across all hunks). */
  pieces: (k: number) => readonly LanePiece[];
  /** Lanes whose line passes the boundary between rows k-1 and k: what a spanning row there draws. */
  across: (k: number) => readonly number[];
};

type Arrow = { key: string; from: number; to: number };

/**
 * Gives each arrow the lowest lane free over its span, shortest arrows first; `null` when all
 * `max` lanes are taken. Arrows sharing a key (a group) share the lane of the first one placed.
 */
export const assignLanes = (
  arrows: readonly Arrow[],
  max: number,
): ReadonlyMap<string, number | null> => {
  const sorted = arrows.toSorted(
    (a, b) =>
      Math.abs(a.to - a.from) - Math.abs(b.to - b.from) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
  const spans: [number, number][][] = Array.from({ length: max }, () => []);
  const lanes = new Map<string, number | null>();
  for (const { key, from, to } of sorted) {
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    let lane = lanes.get(key);
    if (lane === undefined) {
      const free = spans.findIndex((taken) => taken.every(([a, b]) => hi < a || b < lo));
      lane = free < 0 ? null : free;
    }
    lanes.set(key, lane);
    if (lane !== null) spans[lane]!.push([lo, hi]);
  }
  return lanes;
};

const anchorOf = (indices: readonly number[]): number | null =>
  indices.length === 0 ? null : Math.floor((indices[0]! + indices[indices.length - 1]!) / 2);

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
    sourceHere: boolean;
    targetHere: boolean;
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
      sourceHere,
      targetHere,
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
  const stub = (
    r: Resolved,
    end: "source" | "target",
    at: number,
    dir: "down" | "up" | "away",
    label: string,
  ) =>
    pieces[at]!.push({
      lane: null,
      kind: "stub",
      dir,
      key: moveFrameKey(r.move),
      move: r.move,
      end,
      label,
    });

  for (const r of resolved) {
    const { move, source, target } = r;
    const key = moveFrameKey(move);
    if (source !== null && target !== null) {
      if (source === target) continue;
      const dir = target > source ? "down" : "up";
      const lane = lanes.get(key) ?? null;
      if (lane === null) {
        stub(r, "source", source, dir, `line ${move.target.startLine}`);
        stub(r, "target", target, dir === "down" ? "up" : "down", `line ${move.source.startLine}`);
        continue;
      }
      pieces[source]!.push({ lane, kind: "out", dir, key });
      pieces[target]!.push({ lane, kind: "in", dir, key });
      const lo = Math.min(source, target);
      const hi = Math.max(source, target);
      for (let k = lo + 1; k < hi; k++) pieces[k]!.push({ lane, kind: "through", dir, key });
      for (let k = lo + 1; k <= hi; k++) crossing[k]!.add(lane);
      continue;
    }
    // One end is visible here; the other is in another file or outside the loaded rows.
    const end = source !== null ? "source" : target !== null ? "target" : null;
    if (end === null) continue;
    const at = (end === "source" ? source : target)!;
    const otherHere = end === "source" ? r.targetHere : r.sourceHere;
    const other = end === "source" ? move.target : move.source;
    const mine = end === "source" ? move.source : move.target;
    if (!otherHere) {
      stub(r, end, at, "away", `${other.path}:${other.startLine}`);
    } else {
      stub(r, end, at, other.startLine > mine.startLine ? "down" : "up", `line ${other.startLine}`);
    }
  }

  for (const row of pieces) row.sort((a, b) => (a.lane ?? Infinity) - (b.lane ?? Infinity));

  return {
    pieces: (k) => pieces[k] ?? [],
    across: (k) => [...(crossing[k] ?? [])].toSorted((a, b) => a - b),
  };
};
