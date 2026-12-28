import type { DiffHunk, DiffLine, RemovalItem, RemovalPlacement, Side } from "@purr/api-types";
import { describe, expect, it } from "vitest";

import { splitPairs } from "./diff.ts";
import { buildChunks, CHUNK_ROWS, keyInRanges, type RowAnchors } from "./largeDiff.ts";
import {
  allSpots,
  displayAnchors,
  displayRows,
  isRemovalRow,
  itemsText,
  itemWrites,
  gapRows,
  linesAround,
  linesLeft,
  markedLines,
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
  spotWrites,
  takenLinesText,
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
  onChanged: false,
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
    // Nor one all of whose places were looked at.
    const looked = item("back", { ...place(R(12), null), look: [[12, 12]], left: 0 });
    expect(placeRemovals(HUNKS, FILE, [{ ...looked, kind: "back" }])).toBe(NO_REMOVALS);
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

  it("words what a tick covers", () => {
    expect(takenLinesText({ removed: 1, restored: 0 })).toBe("1 removed line");
    expect(takenLinesText({ removed: 0, restored: 2 })).toBe("2 restored lines");
    expect(takenLinesText({ removed: 3, restored: 1 })).toBe("3 removed lines and 1 restored line");
  });

  it("words what a push did to a file by kind", () => {
    const of = (kind: RemovalItem["kind"], left: number): RemovalItem =>
      item(kind, place(R(12), null), { kind, left });
    expect(itemsText([of("removed", 1)])).toBe("1 line removed");
    expect(
      itemsText([
        of("removed", 1),
        of("back", 2),
        of("removed", 1),
        of("check", 1),
        of("rewritten", 4),
      ]),
    ).toBe("2 lines removed, 4 rewritten, 3 restored");
  });

  it("says that some could not be compared, without a number", () => {
    const of = (kind: RemovalItem["kind"], left: number): RemovalItem =>
      item(kind, place(R(1), null), { kind, left });
    expect(itemsText([of("unread", 1)])).toBe("some lines could not be compared");
    expect(itemsText([of("unread", 1), of("removed", 2)])).toBe(
      "2 lines removed, some could not be compared",
    );
  });

  it("has a line of its own for reviews that could not be compared, apart from what is removed there", () => {
    const here = placeRemovals(HUNKS, FILE, [
      item("u", place(R(1), null), { kind: "unread" }),
      item("x", place(R(1), null)),
    ]);
    const [unread, removed] = allSpots(here);
    expect([unread!.form, removed!.form]).toEqual(["unread", "removed"]);
    // There is nothing to open or look around.
    expect(linesAround(here, new Set([unread!.key]))).toEqual([]);
    expect(linesLeft([unread!])).toBe(1);
    expect(parseRemovalKey(unread!.key)).toEqual({ kind: "spot", fileId: FILE, at: "RIGHT:1" });
    const write = { fileId: FILE, id: "u", version: "v1", done: [] };
    expect(spotWrites([unread!])).toEqual([write]);
    expect(
      itemWrites(
        FILE,
        unread!.removals.map((each) => each.item),
      ),
    ).toEqual([write]);
  });

  it("counts a file's spots without its hunks", () => {
    expect(
      spotCount([
        item("x", place(R(12), L(13))),
        item("y", place(R(12), L(13))),
        item("z", place(R(12), null)),
        item("w", place(R(31), null)),
        item("back", { ...place(R(12), L(13)), look: [[12, 12]] }, { kind: "back" }),
        // Marks on a changed line.
        item("was", { ...place(R(33), R(33)), onChanged: true }, { kind: "rewritten" }),
        item("mark", { ...place(R(33), R(33)), onChanged: true }, { kind: "check" }),
        // The view shows its line as unchanged.
        item("own", place(R(34), R(34)), { kind: "rewritten" }),
      ]),
    ).toBe(5);
    expect(spotCount([])).toBe(0);
  });
});

describe("forms", () => {
  const look = (
    above: Row,
    owner: Row | null,
    end = above.line,
    isOnChanged = above.line === owner?.line && end === above.line,
  ): RemovalPlacement => ({
    ...place(above, owner),
    look: [[above.line, end]],
    onChanged: isOnChanged,
    left: end - above.line + 1,
  });
  const forms = (items: RemovalItem[], hunks = HUNKS): unknown[] =>
    allSpots(placeRemovals(hunks, FILE, items)).map((spot) => [
      ids([spot]).join("+"),
      spot.form,
      spot.owned,
    ]);

  it("puts what a line was before at its end, and as a folded line where it shows as unchanged", () => {
    const was = item("was", look(R(13), R(13)), { kind: "rewritten" });
    expect(forms([was])).toEqual([["was", "was", true]]);
    const hidden = [
      hunk(
        10,
        10,
        [10, 11, 12, 13, 14].map((n) => ctx(n, n)),
      ),
    ];
    expect(forms([was], hidden)).toEqual([["was", "removed", false]]);
    expect(forms([was], [])).toEqual([["was", "removed", false]]);
    // The server says so where the rows on screen do not yet.
    const own = item("was", look(R(13), R(13), 13, false), { kind: "rewritten" });
    expect(forms([own])).toEqual([["was", "removed", true]]);
    // Not all that took its place is on screen as a change.
    const more = item("was", look(R(13), R(13), 14, true), { kind: "rewritten" });
    expect(forms([more])).toEqual([["was", "removed", true]]);
  });

  it("marks a changed line that came back, and gives an unchanged one a line of its own", () => {
    for (const kind of ["back", "check"] as const) {
      expect(forms([item("x", look(R(13), R(13)), { kind })])).toEqual([
        ["x", `${kind}-mark`, true],
      ]);
      expect(forms([item("x", look(R(12), R(13)), { kind })])).toEqual([["x", kind, true]]);
      // One of its lines is a change, the other is not.
      expect(forms([item("x", look(R(13), R(13), 14), { kind })])).toEqual([["x", kind, true]]);
      expect(forms([item("x", look(R(22), null), { kind })])).toEqual([["x", kind, false]]);
    }
  });

  it("shows only the places of a check that are left", () => {
    const [first, second] = [look(R(12), R(13)), look(R(32), R(33))];
    const both = item("x", first, { kind: "check", placements: [first, second] });
    expect(forms([both])).toHaveLength(2);
    expect(
      forms([{ ...both, placements: [{ ...first, left: 0, done: [[12, 12]] }, second] }]),
    ).toEqual([["x", "check", true]]);
  });

  it("keeps a removal and code that came back at one place apart, each with its own key", () => {
    const spots = allSpots(
      placeRemovals(HUNKS, FILE, [
        item("gone", place(R(12), R(13))),
        item("back", look(R(12), R(13)), { kind: "back" }),
      ]),
    );
    expect(spots.map(({ form }) => form)).toEqual(["removed", "back"]);
    expect(new Set(spots.map(({ key }) => key)).size).toBe(2);
    for (const { key } of spots) {
      expect(parseRemovalKey(key)).toEqual({ kind: "spot", fileId: FILE, at: "RIGHT:12" });
    }
  });

  it("gives what is marked on a line no row, and an open one the rows of its old text alone", () => {
    const placed = placeRemovals(HUNKS, FILE, [
      item("was", look(R(13), R(13)), { kind: "rewritten", count: 2 }),
    ]);
    const [spot] = allSpots(placed);
    const kinds = (open: ReadonlySet<string>): string[] =>
      displayRows(HUNKS[0]!.lines, placed.inHunk.get(0), open).map((row) =>
        isRemovalRow(row) ? row.kind : `${row.type}${row.newNumber ?? row.oldNumber}`,
      );
    expect(kinds(new Set())).toHaveLength(8);
    expect(kinds(new Set([spot!.key])).slice(2, 7)).toEqual([
      "context12",
      "del13",
      "removed-line",
      "removed-line",
      "add13",
    ]);
    expect(markedLines(placed)).toEqual(new Map([["RIGHT:13", [spot]]]));
    expect(ownedSpots(placed, 0)).toEqual([]);
  });

  it("writes code that came back by its place, with what that place had done", () => {
    const [first, second] = [
      { ...look(R(20), null, 22), done: [[21, 21]] as [number, number][], left: 2 },
      look(R(32), R(33)),
    ];
    const spots = allSpots(
      placeRemovals(HUNKS, FILE, [
        item("x", first, { kind: "check", placements: [first, second] }),
      ]),
    );
    expect(spotWrites([spots.find(({ removals }) => removals[0]!.place === first)!])).toEqual([
      { fileId: FILE, id: "x", version: "v1", done: [[21, 21]], at: "RIGHT:20" },
    ]);
  });

  it("shows the lines around all of what came back between two hunks", () => {
    const placed = placeRemovals(HUNKS, FILE, [
      item("x", look(R(20), null, 24), { kind: "back" }),
      item("y", place(R(27), null)),
    ]);
    const all = new Set(allSpots(placed).map(({ key }) => key));
    expect(linesAround(placed, all)).toEqual([
      { from: 17, to: 27 },
      { from: 24, to: 29 },
    ]);
  });

  it("opens one whose lines are not all on screen, though the first is in a hunk", () => {
    const cut = item("cut", look(R(15), R(13), 24), { kind: "back" });
    const whole = item("whole", look(R(12), R(13)), { kind: "back" });
    const placed = placeRemovals(HUNKS, FILE, [whole, cut]);
    expect(allSpots(placed).map((spot) => [ids([spot]).join(), spot.isCut])).toEqual([
      ["whole", false],
      ["cut", true],
    ]);
    const all = new Set(allSpots(placed).map(({ key }) => key));
    expect(linesAround(placed, all)).toEqual([{ from: 12, to: 27 }]);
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
