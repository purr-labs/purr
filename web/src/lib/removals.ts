// Where the code a later push took away shows among a file's rows: the spots it left, one folded
// line each, and the rows of a table that has them. The server says where each one was; this only
// finds that place in the hunks on screen.

import type { DiffHunk, DiffLine, RemovalItem, RemovalPlacement, Side } from "@purr/api-types";
import type { LinePair } from "./diff.ts";
import type { RowAnchors } from "./largeDiff.ts";
import { hunkSpan, hunkStart } from "./threadPlacement.ts";

/** A removal's row key, where a line of the diff has `SIDE:n`: a spot's folded row, or one line of an item. */
export type RemovalKey = `REMOVED:${string}`;

type RowRef = { side: Side; line: number };

/** `at` is the place's key; two spots of one place differ by the changed line they belong to. */
export const spotKey = (fileId: string, at: string, owner: RowRef | null): RemovalKey =>
  `REMOVED:${fileId}@${at}@${owner ? `${owner.side}:${owner.line}` : "none"}`;

/** `line` is 1-based in the item. */
export const removedLineKey = (id: string, at: string, line: number): RemovalKey =>
  `REMOVED:${id}@${at}#${line}`;

export type ParsedRemovalKey =
  | { kind: "spot"; fileId: string; at: string }
  | { kind: "line"; id: string; at: string; line: number };

// Read from the end: a file's id can hold a path, and a path any character.
const LINE_KEY = /^REMOVED:(.+)@([^@]+)#(\d+)$/s;
const SPOT_KEY = /^REMOVED:(.+)@([^@]+)@(?:none|(?:LEFT|RIGHT):\d+)$/s;

export const parseRemovalKey = (key: string): ParsedRemovalKey | null => {
  const spot = SPOT_KEY.exec(key);
  if (spot) return { kind: "spot", fileId: spot[1]!, at: spot[2]! };
  const line = LINE_KEY.exec(key);
  return line ? { kind: "line", id: line[1]!, at: line[2]!, line: Number(line[3]) } : null;
};

export interface ShownRemoval {
  item: RemovalItem;
  place: RemovalPlacement;
}

/** The removals of one place that belong to the same changed line: one folded row, opened together. */
export interface ShownSpot {
  key: RemovalKey;
  /** The changed line they belong to is on screen in this hunk. */
  owned: boolean;
  /** In file order. */
  removals: ShownRemoval[];
}

/** By the index of the row they go above; the number of rows is after the last. */
export type PlacedSpots = ReadonlyMap<number, readonly ShownSpot[]>;

export interface FileRemovals {
  /** By hunk. */
  inHunk: ReadonlyMap<number, PlacedSpots>;
  /** By the hunk they stand before; the number of hunks is after the last. */
  inGap: PlacedSpots;
}

export const NO_REMOVALS: FileRemovals = { inHunk: new Map(), inGap: new Map() };

/** Finds rows of `hunks` by their line on either side. */
const rowFinder = (
  hunks: readonly DiffHunk[],
): ((ref: RowRef) => { hunk: number; row: number } | null) => {
  const rows = {
    LEFT: new Map<number, [number, number]>(),
    RIGHT: new Map<number, [number, number]>(),
  };
  hunks.forEach(({ lines }, hunk) => {
    lines.forEach((line, row) => {
      if (line.newNumber !== null) rows.RIGHT.set(line.newNumber, [hunk, row]);
      // Only a deleted line is a row of its own on the old side.
      else if (line.oldNumber !== null) rows.LEFT.set(line.oldNumber, [hunk, row]);
    });
  });
  return ({ side, line }) => {
    const at = rows[side].get(line);
    return at ? { hunk: at[0], row: at[1] } : null;
  };
};

const push = <K>(map: Map<K, ShownSpot[]>, key: K, spot: ShownSpot): void => {
  const spots = map.get(key);
  if (spots) spots.push(spot);
  else map.set(key, [spot]);
};

/** Where each of a file's removals goes among `hunks`. Every one has a place, on screen or in a gap. */
export const placeRemovals = (
  hunks: readonly DiffHunk[],
  fileId: string,
  items: readonly RemovalItem[],
): FileRemovals => {
  const shown = items
    .filter((item) => item.kind === "removed")
    .flatMap((item) => item.placements.map((place): ShownRemoval => ({ item, place })));
  if (shown.length === 0) return NO_REMOVALS;

  const find = rowFinder(hunks);
  const starts = hunks.map((hunk) => hunkStart(hunk).startNew);
  const inHunk = new Map<number, Map<number, ShownSpot[]>>();
  const inGap = new Map<number, ShownSpot[]>();
  const spots = new Map<RemovalKey, ShownSpot>();
  for (const removal of shown) {
    const { key: at, above, headLine, owner } = removal.place;
    const key = spotKey(fileId, at, owner);
    const known = spots.get(key);
    if (known) {
      known.removals.push(removal);
      continue;
    }
    const ownerHunk = owner === null ? null : (find(owner)?.hunk ?? null);
    let row = (above && find(above)) ?? find({ side: "RIGHT", line: headLine });
    // Right after a hunk's last row: in that hunk if it belongs there, else in the gap below.
    if (row === null && ownerHunk !== null && hunkSpan(hunks[ownerHunk]!).nextNew === headLine) {
      row = { hunk: ownerHunk, row: hunks[ownerHunk]!.lines.length };
    }
    const spot = { key, owned: row !== null && row.hunk === ownerHunk, removals: [removal] };
    spots.set(key, spot);
    if (row === null) {
      const next = starts.findIndex((start) => start > headLine);
      push(inGap, next === -1 ? hunks.length : next, spot);
      continue;
    }
    let rows = inHunk.get(row.hunk);
    if (!rows) inHunk.set(row.hunk, (rows = new Map()));
    push(rows, row.row, spot);
  }
  return { inHunk, inGap };
};

/** `placed`, by the split pair that shows the row each spot goes above. */
export const placedInPairs = (
  lines: readonly DiffLine[],
  pairs: readonly LinePair[],
  placed: PlacedSpots,
): PlacedSpots => {
  const pairOf = new Map<DiffLine, number>();
  pairs.forEach(({ left, right }, index) => {
    if (left) pairOf.set(left, index);
    if (right) pairOf.set(right, index);
  });
  const inPairs = new Map<number, ShownSpot[]>();
  for (const [row, spots] of [...placed].toSorted(([x], [y]) => x - y)) {
    const line = lines[row];
    const pair = (line && pairOf.get(line)) ?? pairs.length;
    for (const spot of spots) push(inPairs, pair, spot);
  }
  return inPairs;
};

/** A spot's folded row, or one line of a removal in an open spot. */
export type RemovalRow =
  | { kind: "spot"; spot: ShownSpot }
  | { kind: "removed-line"; spot: ShownSpot; removal: ShownRemoval; line: number };

/** A table's row: one of the diff's, by its index in its hunk, or a removal's. */
export type DisplayRow<Row> = { kind: "code"; row: Row; index: number } | RemovalRow;

const spotRows = (spots: readonly ShownSpot[], open: ReadonlySet<string>): RemovalRow[] => {
  const rows: RemovalRow[] = [];
  for (const spot of spots) {
    rows.push({ kind: "spot", spot });
    if (!open.has(spot.key)) continue;
    for (const removal of spot.removals) {
      for (let line = 1; line <= removal.item.count; line++) {
        rows.push({ kind: "removed-line", spot, removal, line });
      }
    }
  }
  return rows;
};

/** A hunk's rows with its spots among them; `open` holds the keys of the open ones. */
export const displayRows = <Row>(
  rows: readonly Row[],
  placed: PlacedSpots | undefined,
  open: ReadonlySet<string>,
): DisplayRow<Row>[] => {
  const out: DisplayRow<Row>[] = [];
  const addSpots = (index: number): void => {
    const spots = placed?.get(index);
    if (spots) for (const row of spotRows(spots, open)) out.push(row);
  };
  rows.forEach((row, index) => {
    addSpots(index);
    out.push({ kind: "code", row, index });
  });
  addSpots(rows.length);
  return out;
};

/** The rows of each gap that has any. */
export const gapRows = (
  { inGap }: FileRemovals,
  open: ReadonlySet<string>,
): ReadonlyMap<number, RemovalRow[]> =>
  new Map([...inGap].map(([gap, spots]) => [gap, spotRows(spots, open)]));

export const removalKeyOf = (row: DisplayRow<unknown>): RemovalKey | null => {
  if (row.kind === "code") return null;
  if (row.kind === "spot") return row.spot.key;
  return removedLineKey(row.removal.item.id, row.removal.place.key, row.line);
};

const NO_ANCHORS: RowAnchors = { left: null, right: null };

/** A removal's rows have no line of either side to anchor to. */
export const displayAnchors =
  <Row>(anchorsOf: (row: Row) => RowAnchors) =>
  (row: DisplayRow<Row>): RowAnchors =>
    row.kind === "code" ? anchorsOf(row.row) : NO_ANCHORS;
