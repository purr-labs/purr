import type { CodeMove, DiffLine } from "@purr/api-types";
import { framedNumber, moveFrameKey } from "./moveFrames.ts";

export const MAX_MOVE_LANES = 3;

/** One display row: a split pair, or a unified line (left = right = line). */
export type LaneRow = { left: DiffLine | null; right: DiffLine | null };

/**
 * One row's piece of an arrow: its run past the row (`through`), its turn out of the source's
 * anchor row or into the target's (`out`, `in`: the elbows), all in the arrow's lane; or, when
 * both anchors share one split row (source on the left, target on the right), the whole arrow
 * straight across the lane (`straight`, which needs no lane).
 *
 * Two identities: `key` is the visual one (`moveFrameKey`, shared by a group's pairs: hover
 * pairing and the lane), `move` the concrete move an elbow jumps along (`LaneTable.move`). A
 * straight arrow has no `move`: both its ends are in view on its row, so it is not a jump.
 */
export type LanePiece =
  | { kind: "through"; lane: number; dir: "down" | "up"; key: string }
  | { kind: "out" | "in"; lane: number; dir: "down" | "up"; key: string; move: string }
  | { kind: "straight"; key: string };

/** An arrow's run past a split comment or marker row: its lane and its move's key. */
export type LaneCrossing = { lane: number; key: string };

export type LaneTable = {
  /** Pieces on display row `row` (an index into the flat row list across all hunks). */
  pieces: (row: number) => readonly LanePiece[];
  /**
   * The runs passing `boundary`, between display rows boundary-1 and boundary, by lane: what the
   * lane cell of a split comment or marker row there draws.
   */
  across: (boundary: number) => readonly LaneCrossing[];
  /** The drawn move with id `id`: what an elbow's `move` names. */
  move: (id: string) => CodeMove | undefined;
};

const NONE: readonly never[] = Object.freeze([]);

/** No arrows: every row's pieces and crossings are empty. */
export const EMPTY_LANES: LaneTable = {
  pieces: () => NONE,
  across: () => NONE,
  move: () => undefined,
};

/**
 * A drawable arrow: a same-file move whose two ends are both framed in the rows, from its
 * source's anchor row to its target's (the same row when split view pairs the two ends side by
 * side). `key` is its visual identity (`moveFrameKey`: a group's pairs share it, and its lane).
 */
type Arrow = { move: CodeMove; key: string; from: number; to: number };

/**
 * Gives each key the lowest lane free over its span, shortest spans first; `null` when all `max`
 * lanes are taken. A key's span covers all its arrows (a group's pairs share one lane), so no two
 * keys in a lane ever overlap.
 */
export const assignLanes = (
  arrows: readonly { key: string; from: number; to: number }[],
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

/** The middle of a block's framed rows (the upper middle for an even count). */
const middle = (rows: readonly number[]): number | null =>
  rows.length === 0 ? null : rows[Math.floor((rows.length - 1) / 2)]!;

/** Each line number's moves (indices into `moves`) whose range on one side holds it. */
const lineIndex = (
  moves: readonly CodeMove[],
  side: "source" | "target",
): ReadonlyMap<number, number[]> => {
  const index = new Map<number, number[]>();
  moves.forEach((move, i) => {
    const { startLine, endLine } = move[side];
    for (let line = startLine; line <= endLine; line++) {
      const at = index.get(line);
      if (at) at.push(i);
      else index.set(line, [i]);
    }
  });
  return index;
};

/**
 * The drawable arrows among `moves` (each with both ends in this file), in one walk over the rows:
 * a row no move can frame (context, or a null half) is rejected before any lookup, and a framed
 * row costs one map lookup per side. An end with no framed row here (outside the loaded rows)
 * draws no arrow.
 */
const arrowsIn = (rows: readonly LaneRow[], moves: readonly CodeMove[]): Arrow[] => {
  const sources = lineIndex(moves, "source");
  const targets = lineIndex(moves, "target");
  const framed = moves.map(() => ({ source: [] as number[], target: [] as number[] }));
  rows.forEach((row, at) => {
    const old = framedNumber(row.left, "source");
    if (old !== null) for (const i of sources.get(old) ?? NONE) framed[i]!.source.push(at);
    const now = framedNumber(row.right, "target");
    if (now !== null) for (const i of targets.get(now) ?? NONE) framed[i]!.target.push(at);
  });
  const arrows: Arrow[] = [];
  moves.forEach((move, i) => {
    const from = middle(framed[i]!.source);
    const to = middle(framed[i]!.target);
    if (from !== null && to !== null) {
      arrows.push({ move, key: moveFrameKey(move), from, to });
    }
  });
  // Shortest first (then by id), whatever order the moves came in: where a group's arrows share
  // an elbow, the elbow jumps along the shortest of them, to the nearest other end.
  return arrows.toSorted(
    (a, b) =>
      Math.abs(a.to - a.from) - Math.abs(b.to - b.from) ||
      (a.move.id < b.move.id ? -1 : a.move.id > b.move.id ? 1 : 0),
  );
};

/** Whether `piece` runs on below its row's bottom edge: a run, or an elbow whose arrow goes down. */
const continuesDown = (piece: LanePiece): piece is Exclude<LanePiece, { kind: "straight" }> =>
  piece.kind === "through" ||
  (piece.kind === "out" && piece.dir === "down") ||
  (piece.kind === "in" && piece.dir === "up");

/**
 * Per display row, which arrow pieces it draws, for the same-file moves `moves`
 * (`FileMoves.sameFile`). Built once per rows and moves; empty without moves, so a file with none
 * never walks its rows. The runs crossing a boundary (`across`) are read off the row above it on
 * demand: only split's comment and marker rows ask, so unified (and a split table without such a
 * row between an arrow's ends) builds nothing for them.
 */
export const buildLaneTable = (rows: readonly LaneRow[], moves: readonly CodeMove[]): LaneTable => {
  if (moves.length === 0) return EMPTY_LANES;
  const arrows = arrowsIn(rows, moves);
  if (arrows.length === 0) return EMPTY_LANES;
  // A straight arrow runs across the lane, not along it, so only the others take lanes.
  const lanes = assignLanes(
    arrows.filter(({ from, to }) => from !== to),
    MAX_MOVE_LANES,
  );

  const pieces = new Map<number, LanePiece[]>();
  // A group's pairs share a key and lane, so where they overlap (a shared source row and the run
  // towards the nearer copy) they would draw the very same stroke twice: keep the first, the
  // shortest arrow's. Pieces differing in kind or direction are different strokes (a source
  // copied both up and down turns out both ways), so both stay.
  const placed = new Set<string>();
  const place = (row: number, piece: LanePiece): void => {
    const slot =
      piece.kind === "straight"
        ? `${row}\0straight\0${piece.key}`
        : `${row}\0${piece.kind}\0${piece.lane}\0${piece.dir}\0${piece.key}`;
    if (placed.has(slot)) return;
    placed.add(slot);
    const at = pieces.get(row);
    if (at) at.push(piece);
    else pieces.set(row, [piece]);
  };
  // An arrow that fits no lane gets no pieces: its move keeps its frames and banners.
  for (const {
    move: { id: move },
    key,
    from,
    to,
  } of arrows) {
    if (from === to) {
      place(from, { kind: "straight", key });
      continue;
    }
    const lane = lanes.get(key) ?? null;
    if (lane === null) continue;
    const dir = to > from ? "down" : "up";
    place(from, { lane, kind: "out", dir, key, move });
    place(to, { lane, kind: "in", dir, key, move });
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    for (let row = lo + 1; row < hi; row++) place(row, { lane, kind: "through", dir, key });
  }

  const order = (piece: LanePiece): number =>
    piece.kind === "straight" ? MAX_MOVE_LANES : piece.lane;
  for (const row of pieces.values()) row.sort((a, b) => order(a) - order(b));
  // Boundary b lies between rows b-1 and b: the runs crossing it are the pieces of row b-1 that
  // go on down, in lane order (the row's pieces are sorted by lane). Keys in one lane never
  // overlap (`assignLanes`), so a lane crosses for one key; a group's pairs share it.
  const across = (boundary: number): readonly LaneCrossing[] => {
    const runs: LaneCrossing[] = [];
    for (const piece of pieces.get(boundary - 1) ?? NONE) {
      if (continuesDown(piece) && runs.at(-1)?.lane !== piece.lane) {
        runs.push({ lane: piece.lane, key: piece.key });
      }
    }
    return runs.length === 0 ? NONE : runs;
  };
  const byId = new Map(arrows.map(({ move }) => [move.id, move]));
  return {
    pieces: (row) => pieces.get(row) ?? NONE,
    across,
    move: (id) => byId.get(id),
  };
};
