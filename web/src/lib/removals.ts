// Where the code a later push took away shows among a file's rows: the spots it left, one folded
// line each, and the rows of a table that has them. The server says where each one was; this only
// finds that place in the hunks on screen.

import type {
  DiffHunk,
  DiffLine,
  ItemWrite,
  RemovalItem,
  RemovalPlacement,
  Side,
} from "@purr/api-types";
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

export const isRemovalKey = (key: string): key is RemovalKey => parseRemovalKey(key) !== null;

/** The key of the line of the diff that the row `key` is at: a removal's is the one it goes above. */
export const codeKeyOf = (key: string): string => parseRemovalKey(key)?.at ?? key;

export interface ShownRemoval {
  item: RemovalItem;
  place: RemovalPlacement;
}

/** The removals of one place that belong to the same changed line: one folded row, opened together. */
export interface ShownSpot {
  key: RemovalKey;
  fileId: string;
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
    // One that shows as unchanged (only its whitespace did) is no line of its hunk's to review.
    const ownerRow = owner && find(owner);
    const ownerHunk =
      ownerRow && hunks[ownerRow.hunk]!.lines[ownerRow.row]!.type !== "context"
        ? ownerRow.hunk
        : null;
    let row = (above && find(above)) ?? find({ side: "RIGHT", line: headLine });
    // Right after a hunk's last row: in that hunk if it belongs there, else in the gap below.
    if (row === null && ownerHunk !== null && hunkSpan(hunks[ownerHunk]!).nextNew === headLine) {
      row = { hunk: ownerHunk, row: hunks[ownerHunk]!.lines.length };
    }
    const spot = {
      key,
      fileId,
      owned: row !== null && row.hunk === ownerHunk,
      removals: [removal],
    };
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

/** Every spot of the file. */
export const allSpots = ({ inHunk, inGap }: FileRemovals): ShownSpot[] => [
  ...[...inHunk.values()].flatMap((rows) => [...rows.values()].flat()),
  ...[...inGap.values()].flat(),
];

/** How many spots `items` have, wherever they are: the folded lines they add to their file. */
export const spotCount = (items: readonly RemovalItem[]): number =>
  allSpots(placeRemovals([], "", items)).length;

/** The spots a tick of hunk `hunk` covers: the ones that belong to a changed line of it. */
export const ownedSpots = ({ inHunk }: FileRemovals, hunk: number): ShownSpot[] =>
  [...(inHunk.get(hunk)?.values() ?? [])].flat().filter(({ owned }) => owned);

/** Whether the reader opened `spot`: any of its removals, so one that joins it opens with it. */
export const isSpotOpen = ({ removals }: ShownSpot, openIds: ReadonlySet<string>): boolean =>
  removals.some(({ item }) => openIds.has(item.id));

/** How many lines `spot` still has to review. */
export const linesLeft = ({ removals }: ShownSpot): number =>
  removals.reduce((sum, { place }) => sum + place.left, 0);

export const removedLinesText = (lines: number): string =>
  lines === 1 ? "1 removed line" : `${lines} removed lines`;

/** The write that reviews all that is left at `spots`, as they are shown. */
export const spotWrites = (spots: readonly ShownSpot[]): ItemWrite[] =>
  spots.flatMap(({ fileId, removals }) =>
    removals.map(({ item: { id, version, done } }) => ({ fileId, id, version, done })),
  );

/**
 * The write that reviews lines `from` to `to` of `item`, as it is shown: none if they are all
 * reviewed already.
 */
export const partWrites = (
  fileId: string,
  { id, version, done }: RemovalItem,
  from: number,
  to: number,
): ItemWrite[] => {
  const isDone = (line: number): boolean =>
    done.some(([start, end]) => start <= line && line <= end);
  for (let line = from; line <= to; line++) {
    if (!isDone(line)) return [{ fileId, id, version, done, lines: [[from, to]] }];
  }
  return [];
};

/** The spot whose folded row, or one of whose lines, has the key `key`. */
export const spotOfKey = (placed: FileRemovals, key: string): ShownSpot | undefined => {
  const parsed = parseRemovalKey(key);
  return allSpots(placed).find((spot) =>
    parsed?.kind === "line"
      ? spot.removals.some(({ item, place }) => item.id === parsed.id && place.key === parsed.at)
      : spot.key === key,
  );
};

/** Lines shown on either side of a removal opened between two hunks. */
const AROUND = 3;

/** The head lines to show around the spots of `open` that stand between hunks. */
export const linesAround = (
  { inGap }: FileRemovals,
  open: ReadonlySet<string>,
): { from: number; to: number }[] => {
  const lines = new Set<number>();
  for (const spots of inGap.values()) {
    for (const spot of spots) if (open.has(spot.key)) lines.add(spot.removals[0]!.place.headLine);
  }
  return [...lines].map((line) => ({ from: Math.max(1, line - AROUND), to: line + AROUND - 1 }));
};

/** Changes whenever the rows the removals add do: which there are, of what, where, and which are open. */
export const removalRowsSignature = (
  { inHunk, inGap }: FileRemovals,
  open: ReadonlySet<string>,
): string => {
  const at = (where: string, rows: PlacedSpots): string[] =>
    [...rows].flatMap(([row, spots]) =>
      spots.map(({ key, removals }) => {
        const items = removals.map(({ item }) => `${item.id}@${item.version}`).join("+");
        return `${where}/${row}=${key}=${items}=${open.has(key)}`;
      }),
    );
  return [
    ...[...inHunk].flatMap(([hunk, rows]) => at(String(hunk), rows)),
    ...at("gap", inGap),
  ].join("\n");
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
export type RemovalRow = {
  spot: ShownSpot;
  /** The row of the diff it goes above, by its index in its hunk; 0 for one in a gap. */
  index: number;
} & ({ kind: "spot" } | { kind: "removed-line"; removal: ShownRemoval; line: number });

/** A table's row: one of the diff's, as it is, or a removal's. */
export type DisplayRow<Row> = Row | RemovalRow;

export const isRemovalRow = <Row extends object>(row: DisplayRow<Row>): row is RemovalRow =>
  "spot" in row;

const spotRows = (
  spots: readonly ShownSpot[],
  open: ReadonlySet<string>,
  index: number,
): RemovalRow[] => {
  const rows: RemovalRow[] = [];
  for (const spot of spots) {
    rows.push({ kind: "spot", spot, index });
    if (!open.has(spot.key)) continue;
    for (const removal of spot.removals) {
      for (let line = 1; line <= removal.item.count; line++) {
        rows.push({ kind: "removed-line", spot, index, removal, line });
      }
    }
  }
  return rows;
};

/** A hunk's rows with its spots among them, if it has any; `open` holds the keys of the open ones. */
export const displayRows = <Row extends object>(
  rows: readonly Row[],
  placed: PlacedSpots | undefined,
  open: ReadonlySet<string>,
): readonly DisplayRow<Row>[] => {
  if (!placed) return rows;
  const out: DisplayRow<Row>[] = [];
  const addSpots = (index: number): void => {
    const spots = placed.get(index);
    if (spots) for (const row of spotRows(spots, open, index)) out.push(row);
  };
  rows.forEach((row, index) => {
    addSpots(index);
    out.push(row);
  });
  addSpots(rows.length);
  return out;
};

/** The rows of each gap that has any. */
export const gapRows = (
  { inGap }: FileRemovals,
  open: ReadonlySet<string>,
): ReadonlyMap<number, RemovalRow[]> =>
  new Map([...inGap].map(([gap, spots]) => [gap, spotRows(spots, open, 0)]));

export const removalKeyOf = (row: RemovalRow): RemovalKey =>
  row.kind === "spot"
    ? row.spot.key
    : removedLineKey(row.removal.item.id, row.removal.place.key, row.line);

const NO_ANCHORS: RowAnchors = { left: null, right: null };

/** A removal's rows have no line of either side to anchor to. */
export const displayAnchors =
  <Row extends object>(anchorsOf: (row: Row) => RowAnchors) =>
  (row: DisplayRow<Row>): RowAnchors =>
    isRemovalRow(row) ? NO_ANCHORS : anchorsOf(row);
