// Where the code a later push took away shows among a file's rows: the spots it left, one folded
// line each, and the rows of a table that has them. The server says where each one was; this only
// finds that place in the hunks on screen.

import type {
  ChangedSinceReviewEntry,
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

/**
 * How a spot shows. A folded line of its own: code that was removed, or that came back (`check`:
 * that may have), or lines that could not be compared (`unread`). Or a mark at the end of a changed line, which is read and ticked as that line:
 * what it `was` before, or that it is what came back.
 */
export type SpotForm = "removed" | "back" | "check" | "unread" | "was" | "back-mark" | "check-mark";

/** How an item of `kind` shows: `isOnLines` when with the changed lines it is about. */
const formOf = (kind: RemovalItem["kind"], isOnLines: boolean): SpotForm => {
  if (kind === "removed" || kind === "unread") return kind;
  if (kind === "rewritten") return isOnLines ? "was" : "removed";
  return isOnLines ? `${kind}-mark` : kind;
};

/** Whether `form` is a mark at the end of a changed line, with no row of its own. */
export const isMark = (form: SpotForm): boolean => form === "was" || form.endsWith("-mark");

/** Whether `form` opens to lines that are gone, which have to be read. */
export const hasOldText = (form: SpotForm): boolean => form === "removed" || form === "was";

/** Whether `form` is of lines at head, to look at there. */
export const isAtHead = (form: SpotForm): boolean => form !== "unread" && !hasOldText(form);

/** `at` is the place's key; spots of one place differ by the changed line they belong to, and their form. */
export const spotKey = (
  fileId: string,
  at: string,
  owner: RowRef | null,
  form: SpotForm = "removed",
): RemovalKey =>
  `REMOVED:${fileId}@${at}@${owner ? `${owner.side}:${owner.line}` : "none"}${
    form === "removed" ? "" : `~${form}`
  }`;

/** `line` is 1-based in the item. */
export const removedLineKey = (id: string, at: string, line: number): RemovalKey =>
  `REMOVED:${id}@${at}#${line}`;

export type ParsedRemovalKey =
  | { kind: "spot"; fileId: string; at: string }
  | { kind: "line"; id: string; at: string; line: number };

// Read from the end: a file's id can hold a path, and a path any character.
const LINE_KEY = /^REMOVED:(.+)@([^@]+)#(\d+)$/s;
const SPOT_KEY = /^REMOVED:(.+)@([^@]+)@(?:none|(?:LEFT|RIGHT):\d+)(?:~[a-z-]+)?$/s;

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

/** The removals of one place, form and changed line: one folded row or mark, opened together. */
export interface ShownSpot {
  key: RemovalKey;
  fileId: string;
  form: SpotForm;
  /** Not all it is about is on screen: it stands between two hunks, or some lines to look at do. */
  isCut: boolean;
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
  const shown = items.flatMap((item) =>
    item.placements.flatMap((place): ShownRemoval[] => (place.left > 0 ? [{ item, place }] : [])),
  );
  if (shown.length === 0) return NO_REMOVALS;

  const find = rowFinder(hunks);
  const isAdded = (line: number): boolean => {
    const at = find({ side: "RIGHT", line });
    return at !== null && hunks[at.hunk]!.lines[at.row]!.type === "add";
  };
  const isEvery = (look: RemovalPlacement["look"], is: (line: number) => boolean): boolean =>
    look.every(([start, end]) => {
      for (let line = start; line <= end; line++) if (!is(line)) return false;
      return true;
    });
  /** The rows can be of an answer before or after `items`: a mark needs its lines among them, as changes. */
  const formNow = ({ item: { kind }, place: { onChanged, look } }: ShownRemoval): SpotForm =>
    formOf(kind, onChanged && isEvery(look, isAdded));
  const starts = hunks.map((hunk) => hunkStart(hunk).startNew);
  const inHunk = new Map<number, Map<number, ShownSpot[]>>();
  const inGap = new Map<number, ShownSpot[]>();
  const spots = new Map<RemovalKey, ShownSpot>();
  for (const removal of shown) {
    const { key: at, above, headLine, owner, look } = removal.place;
    const form = formNow(removal);
    const key = spotKey(fileId, at, owner, form);
    const isCut = !isEvery(look, (line) => find({ side: "RIGHT", line }) !== null);
    const known = spots.get(key);
    if (known) {
      known.removals.push(removal);
      known.isCut ||= isCut;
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
    const spot: ShownSpot = {
      key,
      fileId,
      form,
      isCut: form !== "unread" && (row === null || isCut),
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

/** How many folded lines `items` add to their file, as far as they say without its hunks. */
export const spotCount = (items: readonly RemovalItem[]): number => {
  const folded = items.map((item) => ({
    ...item,
    placements: item.placements.filter(({ onChanged }) => !onChanged),
  }));
  return allSpots(placeRemovals([], "", folded)).length;
};

/**
 * The spots a tick of hunk `hunk` covers beside its lines: the folded ones that belong to a changed
 * line of it. What is marked on a line is done with the line.
 */
export const ownedSpots = ({ inHunk }: FileRemovals, hunk: number): ShownSpot[] =>
  [...(inHunk.get(hunk)?.values() ?? [])]
    .flat()
    .filter(({ owned, form }) => owned && !isMark(form));

const NO_MARKED: ReadonlyMap<string, readonly ShownSpot[]> = new Map();

/** What is marked at the end of the file's changed lines, by the line's key. */
export const markedLines = ({
  inHunk,
}: FileRemovals): ReadonlyMap<string, readonly ShownSpot[]> => {
  const lines = new Map<string, ShownSpot[]>();
  for (const rows of inHunk.values()) {
    for (const spot of [...rows.values()].flat()) {
      if (isMark(spot.form)) push(lines, `RIGHT:${spot.removals[0]!.place.headLine}`, spot);
    }
  }
  return lines.size === 0 ? NO_MARKED : lines;
};

/**
 * What a removal is open as at `head`: its item, which can move. Of an item with several places it
 * is the one place, which is folded again at another head: another can stand there then.
 */
export const openName = ({ item: { id, placements }, place }: ShownRemoval, head: string): string =>
  placements.length > 1 ? `${id}@${place.key}@${head}` : id;

/** Whether the reader opened `spot`: any of its removals, so one that joins it opens with it. */
export const isSpotOpen = (
  { removals }: ShownSpot,
  openNames: ReadonlySet<string>,
  head: string,
): boolean => removals.some((removal) => openNames.has(openName(removal, head)));

/** The changed line that `spot`, a mark, is read and reviewed with; null for one with a row of its own. */
export const lineOfMark = ({ form, removals }: ShownSpot): string | null =>
  isMark(form) ? `RIGHT:${removals[0]!.place.headLine}` : null;

/** The numbers in `ranges`, whose ends are both in them. */
export const numbersIn = (ranges: readonly [number, number][]): Set<number> => {
  const numbers = new Set<number>();
  for (const [start, end] of ranges) for (let n = start; n <= end; n++) numbers.add(n);
  return numbers;
};

/** How many lines `spots` of one file still have to review. One at head counts once, however many ask for it. */
export const linesLeft = (spots: readonly ShownSpot[]): number => {
  let gone = 0;
  const atHead = new Set<number>();
  for (const { form, removals } of spots) {
    for (const { place } of removals) {
      if (!isAtHead(form)) {
        gone += place.left;
        continue;
      }
      const done = numbersIn(place.done);
      for (const line of numbersIn(place.look)) if (!done.has(line)) atHead.add(line);
    }
  }
  return gone + atHead.size;
};

export const removedLinesText = (lines: number): string =>
  lines === 1 ? "1 removed line" : `${lines} removed lines`;

/** Lines a later push took since their review, and lines it put back after their removal was reviewed. */
export interface TakenLines {
  removed: number;
  restored: number;
  /** At the old place of code that moved, reviewed with its new place. */
  moved?: number;
}

const PARTS = new Intl.ListFormat("en-GB", { type: "conjunction" });

export const takenLinesText = ({ removed, restored, moved = 0 }: TakenLines): string =>
  PARTS.format([
    ...(removed > 0 ? [removedLinesText(removed)] : []),
    ...(restored > 0 ? [restored === 1 ? "1 restored line" : `${restored} restored lines`] : []),
    ...(moved > 0
      ? [moved === 1 ? "1 line that moved here" : `${moved} lines that moved here`]
      : []),
  ]);

/** What a push did to a file's reviewed lines, by kind: "2 lines removed, 1 rewritten". */
export const itemsText = (items: readonly RemovalItem[]): string => {
  const left = { removed: 0, rewritten: 0, restored: 0 };
  for (const { kind, left: lines } of items) {
    if (kind === "unread") continue;
    left[kind === "removed" || kind === "rewritten" ? kind : "restored"] += lines;
  }
  const parts = Object.entries(left)
    .filter(([, lines]) => lines > 0)
    .map(([kind, lines], i) =>
      i > 0 ? `${lines} ${kind}` : `${lines} ${lines === 1 ? "line" : "lines"} ${kind}`,
    );
  if (hasUnread(items)) {
    parts.push(
      parts.length > 0 ? "some could not be compared" : "some lines could not be compared",
    );
  }
  return parts.join(", ");
};

/** Whether there are reviewed lines among `items` that could not be compared: how many is not said. */
export const hasUnread = (items: readonly RemovalItem[]): boolean =>
  items.some(({ kind }) => kind === "unread");

/** How many reviewed lines of `entry` are known to have changed. */
export const changedLines = ({ lines, items }: Pick<ChangedSinceReviewEntry, "lines" | "items">) =>
  Math.max(0, lines - items.filter(({ kind }) => kind === "unread").length);

/** The write that reviews all that is left at `spots`, as they are shown: code that came back by its place. */
export const spotWrites = (spots: readonly ShownSpot[]): ItemWrite[] =>
  spots.flatMap(({ fileId, form, removals }) =>
    removals.map(({ item: { id, version, done }, place }) =>
      isAtHead(form)
        ? { fileId, id, version, done: place.done, at: place.key }
        : { fileId, id, version, done },
    ),
  );

/** The writes that review all that is left of `items`, of a file with no rows to show them by. */
export const itemWrites = (fileId: string, items: readonly RemovalItem[]): ItemWrite[] =>
  items.flatMap(({ id, version, kind, done, placements }) =>
    kind === "back" || kind === "check"
      ? placements.flatMap((place) =>
          place.left > 0 ? [{ fileId, id, version, done: place.done, at: place.key }] : [],
        )
      : [{ fileId, id, version, done }],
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

/**
 * The row that shows what `key` names, a spot or a line of an item: the spot's own, or the changed
 * line it is marked on. Null when it is not there.
 */
export const landingOf = (placed: FileRemovals, key: string): string | null => {
  const spot = spotOfKey(placed, key);
  return spot ? (lineOfMark(spot) ?? spot.key) : null;
};

/** Lines shown on either side of a removal opened between two hunks. */
const AROUND = 3;

/** The head lines to show around the spots of `open` that are not all on screen. */
export const linesAround = (
  placed: FileRemovals,
  open: ReadonlySet<string>,
): { from: number; to: number }[] => {
  const ranges = new Map<number, number>();
  for (const spot of allSpots(placed)) {
    if (!spot.isCut || !open.has(spot.key)) continue;
    for (const { place } of spot.removals) {
      const { headLine, look } = place;
      // A removal is above its line, so that one is the first of those below it.
      const last = look.at(-1)?.[1] ?? headLine - 1;
      ranges.set(headLine, Math.max(last, ranges.get(headLine) ?? 0));
    }
  }
  return [...ranges].map(([line, last]) => ({
    from: Math.max(1, line - AROUND),
    to: last + AROUND,
  }));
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
    if (!isMark(spot.form)) rows.push({ kind: "spot", spot, index });
    if (!open.has(spot.key) || !hasOldText(spot.form)) continue;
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
