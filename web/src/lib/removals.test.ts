import type { DiffHunk, DiffLine, RemovalItem, RemovalPlacement, Side } from "@purr/api-types";
import { describe, expect, it } from "vitest";

import { splitPairs } from "./diff.ts";
import { buildChunks, CHUNK_ROWS, keyInRanges, type RowAnchors } from "./largeDiff.ts";
import {
  displayAnchors,
  displayRows,
  isRemovalRow,
  gapRows,
  NO_REMOVALS,
  ownedSpots,
  parseRemovalKey,
  placedInPairs,
  placeRemovals,
  removalKeyOf,
  removedLineKey,
  spotKey,
  type DisplayRow,
  type FileRemovals,
  type ShownSpot,
  spotCount,
} from "./removals.ts";

const ctx = (oldNumber: number, newNumber: number): DiffLine => ({
  type: "context",
  oldNumber,
  newNumber,
  text: `c${newNumber}`,
});
const add = (newNumber: number): DiffLine => ({
  type: "add",
  oldNumber: null,
  newNumber,
  text: `a${newNumber}`,
});
const del = (oldNumber: number): DiffLine => ({
  type: "del",
  oldNumber,
  newNumber: null,
  text: `d${oldNumber}`,
});
const hunk = (oldStart: number, newStart: number, lines: DiffLine[]): DiffHunk => ({
  header: "",
  oldStart,
  newStart,
  lines,
});

type Row = { side: Side; line: number };
const R = (line: number): Row => ({ side: "RIGHT", line });
const L = (line: number): Row => ({ side: "LEFT", line });

const place = (above: Row, owner: Row | null, headLine = above.line): RemovalPlacement => ({
  key: `${above.side}:${above.line}`,
  above,
  headLine,
  owner,
  look: [],
  done: [],
  left: 1,
});
const item = (id: string, at: RemovalPlacement, over: Partial<RemovalItem> = {}): RemovalItem => ({
  id,
  version: "v1",
  kind: "removed",
  count: 1,
  left: 1,
  done: [],
  firstLine: id,
  placements: [at],
  ...over,
});

const FILE = "base:src/a.ts";
const ids = (spots: readonly ShownSpot[] | undefined): string[] =>
  (spots ?? []).flatMap((spot) => spot.removals.map((removal) => removal.item.id));
/** Where everything went: `hunk/row` or `gap/n`, to the item ids there. */
const layout = (placed: FileRemovals): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const [h, rows] of placed.inHunk)
    for (const [row, spots] of rows) out[`${h}/${row}`] = ids(spots);
  for (const [gap, spots] of placed.inGap) out[`gap/${gap}`] = ids(spots);
  return out;
};

/** Lines 10 to 16, 13 changed; then 30 to 36, 33 added after. The file ends at 40. */
const HUNKS = [
  hunk(10, 10, [
    ctx(10, 10),
    ctx(11, 11),
    ctx(12, 12),
    del(13),
    add(13),
    ctx(14, 14),
    ctx(15, 15),
    ctx(16, 16),
  ]),
  hunk(30, 30, [
    ctx(30, 30),
    ctx(31, 31),
    ctx(32, 32),
    add(33),
    ctx(33, 34),
    ctx(34, 35),
    ctx(35, 36),
  ]),
];

describe("removal keys", () => {
  it("name a spot by its file, place and owner, and a line by its item", () => {
    const spot = spotKey("path@v2#1:x", "RIGHT:12", L(13));
    const none = spotKey("path@v2#1:x", "RIGHT:12", null);
    expect(spot).not.toBe(none);
    expect(parseRemovalKey(spot)).toEqual({ kind: "spot", fileId: "path@v2#1:x", at: "RIGHT:12" });
    expect(parseRemovalKey(none)).toEqual({ kind: "spot", fileId: "path@v2#1:x", at: "RIGHT:12" });
    expect(parseRemovalKey(removedLineKey("abc", "RIGHT:12", 7))).toEqual({
      kind: "line",
      id: "abc",
      at: "RIGHT:12",
      line: 7,
    });
    expect(parseRemovalKey("RIGHT:12")).toBeNull();
    expect(parseRemovalKey("REMOVED:abc")).toBeNull();
  });
});

describe("placeRemovals", () => {
  const placed = (items: RemovalItem[], hunks = HUNKS): Record<string, string[]> =>
    layout(placeRemovals(hunks, FILE, items));

  it("gives a file with none the shared empty answer", () => {
    expect(placeRemovals(HUNKS, FILE, [])).toBe(NO_REMOVALS);
    // Kinds this step does not show yet are none too.
    const others = (["rewritten", "back", "check"] as const).map((kind) =>
      item(kind, place(R(12), null), { kind }),
    );
    expect(placeRemovals(HUNKS, FILE, others)).toBe(NO_REMOVALS);
  });

  it("puts what stood above the first line first, also when the first hunk starts later", () => {
    expect(placed([item("x", place(R(1), null))])).toEqual({ "gap/0": ["x"] });
    const atTop = [hunk(1, 1, [add(1), ctx(1, 2)])];
    expect(placed([item("x", place(R(1), R(1)))], atTop)).toEqual({ "0/0": ["x"] });
  });

  it("puts what stood between two hunks in the gap, apart and in their order", () => {
    const placedInGap = placeRemovals(HUNKS, FILE, [
      item("x", place(R(20), null)),
      item("y", place(R(25), null)),
    ]);
    expect(layout(placedInGap)).toEqual({ "gap/1": ["x", "y"] });
    expect(placedInGap.inGap.get(1)).toHaveLength(2);
  });

  it("puts what stood after the last line at the end", () => {
    expect(placed([item("x", place(R(41), null))])).toEqual({ "gap/2": ["x"] });
  });

  it("puts what stood next to an edit among the old and new lines", () => {
    expect(placed([item("x", place(L(13), L(13)))])).toEqual({ "0/3": ["x"] });
    expect(placed([item("x", place(R(13), R(13)))])).toEqual({ "0/4": ["x"] });
    expect(placed([item("x", place(R(12), L(13)))])).toEqual({ "0/2": ["x"] });
  });

  it("places every item of a file with no hunks", () => {
    const items = [item("x", place(R(1), null)), item("y", place(R(9), null))];
    expect(placed(items, [])).toEqual({ "gap/0": ["x", "y"] });
  });

  it("keeps a place right after a hunk's last row in that hunk only when it belongs there", () => {
    expect(placed([item("x", place(R(17), R(13)))])).toEqual({ "0/8": ["x"] });
    expect(placed([item("x", place(R(17), null))])).toEqual({ "gap/1": ["x"] });
    expect(placed([item("x", place(R(37), R(33)))])).toEqual({ "1/7": ["x"] });
  });

  it("follows the head line when the row it goes above is not shown", () => {
    // The deleted base line 13 is hidden with its whitespace: 13 reads as context.
    const hidden = [hunk(10, 10, [ctx(10, 10), ctx(11, 11), ctx(12, 12), add(13), ctx(14, 14)])];
    const spots = placeRemovals(hidden, FILE, [item("x", place(L(13), L(13), 13))]);
    expect(layout(spots)).toEqual({ "0/3": ["x"] });
    expect(spots.inHunk.get(0)?.get(3)?.[0]?.owned).toBe(false);
  });

  it("orders a deletion-only hunk before what stood after it", () => {
    const only = [hunk(13, 12, [del(13)])];
    expect(placed([item("x", place(R(12), null))], only)).toEqual({ "gap/0": ["x"] });
    expect(placed([item("x", place(R(13), null))], only)).toEqual({ "gap/1": ["x"] });
    expect(placed([item("x", place(R(13), L(13)))], only)).toEqual({ "0/1": ["x"] });
  });

  it("gives an item the same owner at every context", () => {
    // Line 20 is the one changed; the removal stood above line 23.
    const around = (n: number): DiffHunk[] => {
      const from = Math.max(1, 20 - n);
      const lines: DiffLine[] = [];
      for (let line = from; line <= Math.min(60, 20 + n); line++) {
        lines.push(line === 20 ? add(20) : ctx(line < 20 ? line : line - 1, line));
      }
      return [hunk(from, from, lines)];
    };
    for (const context of [3, 10, 60]) {
      const spots = placeRemovals(around(context), FILE, [item("x", place(R(23), R(20)))]);
      const [row, here] = [...spots.inHunk.get(0)!][0]!;
      expect(here[0]?.owned, String(context)).toBe(true);
      expect(around(context)[0]!.lines[row]?.newNumber, String(context)).toBe(23);
    }
  });

  it("gives a hunk joined from two by more context the removals of both", () => {
    const items = [item("a", place(R(11), R(10))), item("b", place(R(21), R(20)))];
    const lines = (from: number, to: number): DiffLine[] =>
      Array.from({ length: to - from + 1 }, (_, i) =>
        (from + i) % 10 === 0 ? add(from + i) : ctx(from + i, from + i),
      );
    const apart = placeRemovals(
      [hunk(8, 8, lines(8, 12)), hunk(18, 18, lines(18, 22))],
      FILE,
      items,
    );
    expect([0, 1].map((at) => ids(ownedSpots(apart, at)))).toEqual([["a"], ["b"]]);
    const joined = placeRemovals([hunk(1, 1, lines(1, 29))], FILE, items);
    expect(ids(ownedSpots(joined, 0))).toEqual(["a", "b"]);
  });

  it("belongs to no hunk where its owner shows as unchanged: its whitespace is all that did", () => {
    const beside = placeRemovals(HUNKS, FILE, [item("x", place(R(12), R(11)))]);
    expect(layout(beside)).toEqual({ "0/2": ["x"] });
    expect(ownedSpots(beside, 0)).toEqual([]);
  });

  it("shares one spot between removals of one place and owner, and no others", () => {
    const spots = placeRemovals(HUNKS, FILE, [
      item("x", place(R(12), L(13))),
      item("y", place(R(12), L(13))),
      item("z", place(R(12), null)),
    ]);
    const here = spots.inHunk.get(0)!.get(2)!;
    expect(here.map((spot) => ids([spot]))).toEqual([["x", "y"], ["z"]]);
    expect(here.map((spot) => spot.owned)).toEqual([true, false]);
    expect(new Set(here.map((spot) => spot.key)).size).toBe(2);
  });

  it("counts a file's spots without its hunks", () => {
    expect(
      spotCount([
        item("x", place(R(12), L(13))),
        item("y", place(R(12), L(13))),
        item("z", place(R(12), null)),
        item("w", place(R(31), null)),
        item("not removed", place(R(33), null), { kind: "check" }),
      ]),
    ).toBe(3);
    expect(spotCount([])).toBe(0);
  });
});

describe("placedInPairs", () => {
  it("finds a split pair by either of its lines", () => {
    const { lines } = HUNKS[0]!;
    const pairs = splitPairs(lines);
    const at = (items: RemovalItem[]): Record<string, string[]> => {
      const { inHunk } = placeRemovals(HUNKS, FILE, items);
      const inPairs = placedInPairs(lines, pairs, inHunk.get(0)!);
      return Object.fromEntries([...inPairs].map(([pair, spots]) => [pair, ids(spots)]));
    };
    // 13 deleted and 13 added share pair 3.
    expect(at([item("x", place(L(13), L(13))), item("y", place(R(13), R(13)))])).toEqual({
      3: ["x", "y"],
    });
    expect(at([item("x", place(R(14), L(13)))])).toEqual({ 4: ["x"] });
    expect(at([item("x", place(R(17), R(13)))])).toEqual({ 7: ["x"] });
  });
});

const anchorsOf = (line: DiffLine): RowAnchors => ({
  left: line.type === "add" ? null : line.oldNumber,
  right: line.newNumber,
});
const chunksOf = (hunks: readonly DiffHunk[], placed: FileRemovals, open: ReadonlySet<string>) =>
  buildChunks<DisplayRow<DiffLine>>(
    hunks.map((h, i) => displayRows(h.lines, placed.inHunk.get(i), open)),
    displayAnchors(anchorsOf),
    { keyOf: (row) => (isRemovalRow(row) ? removalKeyOf(row) : null), gaps: gapRows(placed, open) },
  );

describe("display rows and their chunks", () => {
  const long = (at: RemovalPlacement): RemovalItem =>
    item("long", at, { count: 2500, left: 2500, firstLine: "long" });

  it("shows a folded spot as one row, and an open one as that row and every line of its removals", () => {
    const placed = placeRemovals(HUNKS, FILE, [
      item("x", place(R(12), L(13)), { count: 2, left: 2 }),
      item("y", place(R(12), L(13))),
    ]);
    const { lines } = HUNKS[0]!;
    const spot = placed.inHunk.get(0)!.get(2)![0]!;
    const kinds = (rows: readonly DisplayRow<DiffLine>[]) =>
      rows.map((row) => {
        if (!isRemovalRow(row)) return lines.indexOf(row);
        return row.kind === "spot" ? "spot" : `${row.removal.item.id}${row.line}`;
      });
    expect(kinds(displayRows(lines, placed.inHunk.get(0), new Set()))).toEqual([
      0,
      1,
      "spot",
      2,
      3,
      4,
      5,
      6,
      7,
    ]);
    expect(kinds(displayRows(lines, placed.inHunk.get(0), new Set([spot.key])))).toEqual([
      0,
      1,
      "spot",
      "x1",
      "x2",
      "y1",
      2,
      3,
      4,
      5,
      6,
      7,
    ]);
  });

  it("shows what stood after the last row there", () => {
    const placed = placeRemovals(HUNKS, FILE, [item("x", place(R(17), R(13)))]);
    const rows = displayRows(HUNKS[0]!.lines, placed.inHunk.get(0), new Set());
    expect(rows.at(-1)).toMatchObject({ kind: "spot" });
    expect(rows).toHaveLength(HUNKS[0]!.lines.length + 1);
  });

  it("takes a hunk nothing was removed from as it is", () => {
    const { lines } = HUNKS[0]!;
    expect(displayRows(lines, undefined, new Set())).toBe(lines);
  });

  it("says how many of the diff's rows stand before each chunk", () => {
    const placed = placeRemovals(HUNKS, FILE, [long(place(R(12), L(13)))]);
    const spot = placed.inHunk.get(0)!.get(2)![0]!;
    const chunks = chunksOf(HUNKS, placed, new Set([spot.key])).filter((c) => c.hunkIndex === 0);
    expect(chunks.length).toBeGreaterThan(2);
    let before = 0;
    for (const chunk of chunks) {
      expect(chunk.codeOffset).toBe(before);
      before += chunk.rows.filter((row) => !isRemovalRow(row)).length;
    }
    expect(before).toBe(HUNKS[0]!.lines.length);
  });

  it("cuts an open removal of thousands of lines into windowed chunks with keys of their own", () => {
    for (const at of [place(R(12), L(13)), place(R(20), null)]) {
      const placed = placeRemovals(HUNKS, FILE, [long(at)]);
      const spots = [
        ...placed.inGap.values(),
        ...[...placed.inHunk.values()].flatMap((m) => [...m.values()]),
      ];
      const chunks = chunksOf(HUNKS, placed, new Set(spots.flat().map((spot) => spot.key)));
      expect(Math.max(...chunks.map((chunk) => chunk.rows.length))).toBeLessThanOrEqual(CHUNK_ROWS);
      expect(new Set(chunks.map((chunk) => chunk.key)).size).toBe(chunks.length);
      for (const key of [spots.flat()[0]!.key, removedLineKey("long", at.key, 1700)]) {
        expect(
          chunks.filter((chunk) => keyInRanges(key, chunk.ranges)),
          key,
        ).toHaveLength(1);
      }
      expect(chunks.some((chunk) => keyInRanges("REMOVED:other@RIGHT:12#1", chunk.ranges))).toBe(
        false,
      );
      // Every row once, and each chunk's start counts the rows and hunk heads before it.
      let before = 0;
      for (const chunk of chunks) {
        expect(chunk.startRow).toBe(before);
        before += chunk.rows.length + (chunk.gap === null && chunk.hunkOffset === 0 ? 1 : 0);
      }
      expect(before).toBe(15 + 2 + 1 + 2500);
    }
  });

  it("keeps a hunk's first chunk first when a removal stands above its first row", () => {
    const top = [hunk(1, 1, [add(1), ctx(1, 2)])];
    const placed = placeRemovals(top, FILE, [item("x", place(R(1), R(1)))]);
    const [first] = chunksOf(top, placed, new Set());
    expect(first?.rows[0]).toMatchObject({ kind: "spot" });
    expect(first).toMatchObject({ hunkIndex: 0, hunkOffset: 0, gap: null });
  });

  it("lays gaps out between the hunks, and after the last", () => {
    const placed = placeRemovals(HUNKS, FILE, [
      item("a", place(R(1), null)),
      item("b", place(R(20), null)),
      item("c", place(R(41), null)),
    ]);
    const order = chunksOf(HUNKS, placed, new Set()).map((chunk) => chunk.gap ?? "hunk");
    expect(order).toEqual([0, "hunk", 1, "hunk", 2]);
    expect(
      chunksOf([], placeRemovals([], FILE, [item("a", place(R(1), null))]), new Set()),
    ).toHaveLength(1);
  });
});
