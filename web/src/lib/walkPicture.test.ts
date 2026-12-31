import { describe, expect, it } from "vitest";
import type { WalkPicture, WalkPlace } from "@purr/api-types";
import { walkPictures } from "../test/walkPictures.ts";
import {
  breaksIn,
  cellContext,
  marksOf,
  relationOf,
  statesOf,
  stripLayout,
  timeLayout,
  widthFor,
  wordsOf,
  wrapped,
  type Shown,
  type ShownPlace,
  type StripDrawing,
  type TableDrawing,
} from "./walkPicture.ts";

const place = (path: string, from: number, to: number): WalkPlace => ({
  path,
  side: "after",
  from,
  to,
});

const showing = (...at: ShownPlace[]): Shown => ({
  paths: at.map(({ path }) => path),
  lines: [{ at }],
});

const pictureOf = (id: string): WalkPicture => walkPictures.find((one) => one.id === id)!;
const textsOf = (id: string) => marksOf(pictureOf(id)).map(({ key, mark }) => mark.text ?? key);

describe("marksOf", () => {
  it("reads time as it goes by, and before ahead of now", () => {
    expect(textsOf("race")).toEqual([
      "takes the lock",
      "marks the job as taken",
      "listener fails, lock is dropped",
      "listener fails, only logged",
      "keeps the lock",
      "two own one job",
      "is refused",
    ]);
  });

  it("reads a flow from left to right, each box with the arrows that leave it", () => {
    expect(textsOf("swapped").slice(0, 5)).toEqual([
      "Takes the payment",
      "arrow:0",
      "address",
      "Checks only the length",
      "arrow:4",
    ]);
  });

  it("gives each mark a key of its own, the same each time", () => {
    for (const picture of walkPictures) {
      const keys = marksOf(picture).map(({ key }) => key);
      expect(new Set(keys).size).toBe(keys.length);
      expect(marksOf(structuredClone(picture)).map(({ key }) => key)).toEqual(keys);
    }
  });
});

const picture: WalkPicture = {
  id: "p",
  name: "Where it goes",
  drawing: {
    kind: "flow",
    lanes: ["Worker"],
    boxes: [
      {
        id: "a",
        text: "finds nothing",
        lane: 0,
        column: 0,
        when: "both",
        at: [place("a.ts", 1, 39)],
      },
      { id: "b", text: "stops", lane: 0, column: 1, when: "both", at: [place("a.ts", 18, 22)] },
      { id: "c", text: "tells", lane: 0, column: 2, when: "both", at: [place("b.ts", 1, 9)] },
      { id: "d", text: "shell exits", lane: 0, column: 3, when: "both" },
    ],
    arrows: [{ from: "b", to: "c", at: [place("a.ts", 60, 61), place("b.ts", 20, 21)] }],
  },
};
const statesAt = (shown: ShownPlace[], reviewed: WalkPlace[] = []) =>
  statesIn(showing(...shown), reviewed);
const statesIn = (shown: Shown, reviewed: WalkPlace[] = []) => {
  const states = statesOf(picture, shown, ({ path, from }) =>
    reviewed.some((other) => other.path === path && other.from === from),
  );
  return Object.fromEntries(
    marksOf(picture).map(({ key, mark }) => [key, states.get(mark) ?? "none"]),
  );
};

describe("statesOf", () => {
  it("says here of one mark only: the closest, and of two as close the one with fewer lines", () => {
    expect(statesAt([place("a.ts", 10, 30)])).toEqual({
      "box:a": "inFile",
      "box:b": "here",
      "arrow:0": "inFile",
      "box:c": "none",
      "box:d": "none",
    });
    expect(statesAt([place("a.ts", 1, 9)])["box:a"]).toBe("here");
  });

  it("takes the mark in the middle of the screen, or the one closest to it", () => {
    const at = (middle: number) => statesAt([{ ...place("a.ts", 10, 70), middle }]);
    expect(at(20)["box:b"]).toBe("here");
    expect(at(30)["box:a"]).toBe("here");
    expect(at(55)["arrow:0"]).toBe("here");
  });

  it("takes the mark of the very lines before one within them", () => {
    expect(statesAt([place("a.ts", 1, 39)])["box:a"]).toBe("here");
  });

  it("takes the mark the reader came from, while any of its lines are there", () => {
    const from = (mark: string) => ({
      paths: ["a.ts"],
      lines: [{ at: [place("a.ts", 18, 22)], mark }],
    });
    expect(statesIn(from("box:a"))["box:a"]).toBe("here");
    expect(statesIn(from("arrow:0"))["box:b"]).toBe("here");
  });

  it("goes on to what is less sure only where there is no mark", () => {
    const [none, some, other] = [
      place("a.ts", 200, 210),
      place("a.ts", 60, 60),
      place("a.ts", 1, 9),
    ];
    const lines = [none, some, other].map((at) => ({ at: [at] }));
    expect(statesIn({ paths: ["a.ts"], lines })["arrow:0"]).toBe("here");
  });

  it("knows an arrow by either of its ends", () => {
    expect(statesAt([place("b.ts", 15, 30)])["arrow:0"]).toBe("here");
  });

  it("does not take lines of the other side for these", () => {
    const states = statesAt([{ ...place("a.ts", 10, 30), side: "before" }]);
    expect(Object.values(states)).not.toContain("here");
  });

  it("says done only when all lines of a mark are reviewed, and never of the mark here", () => {
    const one = statesAt([place("a.ts", 18, 22)], [place("a.ts", 18, 22), place("a.ts", 60, 61)]);
    expect(one["box:b"]).toBe("here");
    expect(one["arrow:0"]).toBe("inFile");
    const both = statesAt([], [place("a.ts", 60, 61), place("b.ts", 20, 21)]);
    expect(both["arrow:0"]).toBe("done");
  });
});

describe("cellContext", () => {
  it("tells cells with the same words apart by their row and column", () => {
    const drawing: TableDrawing = {
      kind: "table",
      columns: ["Who", "Now"],
      rows: ["reader", "", "writer", "writer"].map((text) => [{ text }, { text: "OK" }]),
    };
    expect(drawing.rows.map((_, y) => cellContext(drawing, y, 1))).toEqual([
      "reader, Now",
      "row 2, Now",
      "writer, row 3, Now",
      "writer, row 4, Now",
    ]);
    expect(cellContext(drawing, 0, 0)).toBe("Who");
    expect(cellContext(drawing, 3, 0)).toBe("row 4, Who");
  });

  it("tells columns with the same heading apart by their number", () => {
    const drawing: TableDrawing = {
      kind: "table",
      columns: ["Who", "Mode", "Mode"],
      rows: [[{ text: "John" }, { text: "OK" }, { text: "OK" }]],
    };
    expect([0, 1, 2].map((x) => cellContext(drawing, 0, x))).toEqual([
      "Who",
      "John, Mode, column 2",
      "John, Mode, column 3",
    ]);
  });
});

describe("relationOf", () => {
  const said = (of: WalkPicture, shown: Shown): string | null => {
    const relation = relationOf(of, shown);
    return relation && `${relation.how}: ${wordsOf(of, relation.mark)}`;
  };

  it("names a cell without words by its row and column", () => {
    const at = [place("a.ts", 1, 9)];
    const table: WalkPicture = {
      id: "t",
      name: "Case by case",
      drawing: {
        kind: "table",
        columns: ["Who", "Now"],
        rows: [[{ text: "reader" }, { text: "", at }]],
      },
    };
    expect(said(table, showing(...at))).toBe("here: reader, Now");
  });

  it("is the mark of the lines, else only the first of their file, else none", () => {
    expect(said(picture, showing(place("a.ts", 18, 22)))).toBe("here: stops");
    expect(said(picture, showing(place("a.ts", 200, 210)))).toBe("file: finds nothing");
    expect(said(picture, showing(place("c.ts", 1, 9)))).toBeNull();
  });

  it("is no lines while it is not known which are on screen", () => {
    const shown = { paths: ["a.ts"], lines: [] };
    expect(said(picture, shown)).toBe("file: finds nothing");
    expect(Object.values(statesIn(shown))).not.toContain("here");
  });

  it("is the mark of what a test checks, in the drawing too, and never as if it were there", () => {
    const shown = { paths: ["a.test.ts"], lines: [], checks: [place("a.ts", 18, 22)] };
    expect(said(picture, shown)).toBe("test: stops");
    expect(statesIn(shown)).toMatchObject({ "box:b": "tested", "box:a": "none" });
    // Reviewed or not: the header says the same of it.
    expect(statesIn(shown, [place("a.ts", 18, 22)])["box:b"]).toBe("tested");
    // The file alone is not what it checks.
    expect(said(picture, { ...shown, checks: [place("a.ts", 200, 210)] })).toBeNull();
  });

  it("names an arrow without words by its ends", () => {
    expect(said(picture, showing(place("a.ts", 60, 60)))).toBe("here: stops to tells");
  });
});

describe("room for words", () => {
  it("wraps between words and in a path, and never makes less room than the longest word", () => {
    expect(wrapped("one two three", 10_000).lines).toBe(1);
    expect(wrapped("one two three", 0).lines).toBe(3);
    expect(wrapped("aa/bb/cc", 0).lines).toBe(3);
    expect(wrapped("acknowledge it", 0).width).toBe(wrapped("acknowledge", 0).width);
  });

  it("wraps text that has no spaces where its letters allow it", () => {
    expect(wrapped("変更前の行を確認する", 30).lines).toBeGreaterThan(2);
  });

  it("breaks a word where it is measured to, and nowhere a letter would lose its sign", () => {
    expect(breaksIn("src/lib/a.ts")).toEqual(["src/", "lib/", "a.ts"]);
    expect(breaksIn("「続き」、次")).toEqual(["「続", "き」、", "次"]);
    expect(breaksIn("one two")).toEqual(["one two"]);
  });

  it("breaks between emoji, and never in one that is joined of several", () => {
    expect(breaksIn("🟢🔴a")).toEqual(["🟢", "🔴", "a"]);
    const joined = ["👩‍👩‍👧‍👦", "👍🏽", "🇫🇷", "🇩🇪", "❤️‍🔥", "1️⃣"];
    expect(breaksIn(joined.join(""))).toEqual(joined);
    expect(breaksIn("☑☐ok")).toEqual(["☑", "☐", "ok"]);
    // Letters that need two units of a string are words like any other.
    expect(breaksIn("𝒳𝒴")).toEqual(["𝒳𝒴"]);
    expect(wrapped("🟢", 0).width).toBeGreaterThan(wrapped("停", 0).width);
  });

  it("finds the least width for a number of lines", () => {
    const text = "waits until the other one lets go";
    const width = widthFor(text, 2);
    expect(wrapped(text, width).lines).toBe(2);
    expect(wrapped(text, width - 5).lines).toBeGreaterThan(2);
  });
});

describe("timeLayout", () => {
  const { drawing } = pictureOf("race");
  if (drawing.kind !== "timeline") throw new Error("expected time");
  const layout = timeLayout(drawing);

  it("gives a lane a row for before and one for now where they differ, and else one", () => {
    expect(layout.rows).toEqual([
      { name: "First worker", when: "before", lane: 0 },
      { name: "", when: "now", lane: 0 },
      { name: "Queue", when: null, lane: 1 },
      { name: "Second worker", when: "before", lane: 2 },
      { name: "", when: "now", lane: 2 },
    ]);
  });

  it("draws what is so in both over both rows", () => {
    const rowsOf = (text: string) => {
      const { row, rows } = layout.marks.find(({ mark }) => mark.text === text)!;
      return [row, rows];
    };
    expect(rowsOf("takes the lock")).toEqual([0, 2]);
    expect(rowsOf("listener fails, only logged")).toEqual([1, 1]);
    expect(rowsOf("marks the job as taken")).toEqual([2, 1]);
  });

  it("has a column between any two moments something starts or ends", () => {
    expect(layout.columns.map((part) => part * 8)).toEqual([
      2,
      1.5,
      expect.closeTo(1.1),
      expect.closeTo(1.15),
      0.25,
      2,
    ]);
  });

  it("says when each starts and ends, so that what overlaps can be heard", () => {
    const contextsOf = (end: number) =>
      timeLayout({
        kind: "timeline",
        lanes: ["First", "Second"],
        spans: [
          { text: "runs", lane: 0, start: 0, end, when: "both" },
          { text: "starts", lane: 1, start: 2, end: 4, when: "both" },
          { text: "ends", lane: 1, start: 4, end: 8, when: "now" },
        ],
      }).marks.map(({ context }) => context);
    expect(contextsOf(4)).toEqual([
      "First, time 1 to 3",
      "Second, before and now, time 2 to 3",
      "Second, now, time 3 to 4",
    ]);
    expect(contextsOf(2)[0]).toBe("First, time 1 to 2");
  });

  it("ends what reaches a hair into the next one of its row where that one starts", () => {
    const marksWith = (end: number, whens: ["both" | "before", "both" | "now"]) => {
      const { columns, marks } = timeLayout({
        kind: "timeline",
        lanes: ["First", "Second"],
        spans: [
          { text: "asks", lane: 0, start: 0, end, when: whens[0] },
          { text: "reads", lane: 0, start: 2, end: 4, when: whens[1] },
          { text: "writes", lane: 1, start: 2, end: 4, when: "both" },
        ],
      });
      return {
        columns: columns.length,
        at: marks.map(({ from, to }) => [from, to]),
        said: marks.map(({ context }) => context),
      };
    };
    for (const end of [2, 2.000000000000001, 2.01]) {
      expect(marksWith(end, ["both", "both"])).toEqual({
        columns: 3,
        at: [
          [0, 1],
          [1, 2],
          [1, 2],
        ],
        said: ["First, time 1 to 2", "First, time 2 to 3", "Second, time 2 to 3"],
      });
    }
    // In a row of its own it does overlap, however little.
    expect(marksWith(2.01, ["before", "now"]).at[0]).toEqual([0, 2]);
  });

  it("keeps an overlap of two lanes, however small", () => {
    const { marks } = timeLayout({
      kind: "timeline",
      lanes: ["First", "Second"],
      spans: [
        { text: "asks", lane: 0, start: 0, end: 2.005, when: "both" },
        { text: "writes", lane: 1, start: 2, end: 4, when: "both" },
      ],
    });
    expect(marks.map(({ context }) => context)).toEqual([
      "First, time 1 to 3",
      "Second, time 2 to 4",
    ]);
  });
});

describe("stripLayout", () => {
  const strip = (sizes: number[], name = "Old", when: "before" | "now" = "before") => ({
    name,
    when,
    cells: sizes.map((size) => ({ text: "x", size })),
  });
  const layoutOf = (unit: string, ...strips: StripDrawing["strips"]) =>
    stripLayout({ kind: "strips", unit, strips });

  it("puts what starts at the same size at the same edge, though fractions add up a little off", () => {
    const { columns, counts, marks } = layoutOf(
      "bytes",
      strip([0.1, 0.2, 1]),
      strip([0.3, 1], "New", "now"),
    );
    expect(columns).toHaveLength(3);
    expect(counts).toEqual(["0", "0.1", "0.3", "1.3"]);
    expect(marks.map(({ row, from, to }) => [row, from, to])).toEqual([
      [0, 0, 1],
      [0, 1, 2],
      [0, 2, 3],
      [1, 0, 2],
      [1, 2, 3],
    ]);
  });

  it.each([
    [[1, ...Array.from({ length: 11 }, () => 1e12)]],
    [[1e12, 1e-9, 1e12]],
    [[5e-324, 1e12]],
  ])("gives each of %j a column of its own", (sizes) => {
    const { columns, marks } = layoutOf("bytes", strip(sizes));
    expect(marks.map(({ from, to }) => [from, to])).toEqual(
      sizes.map((_, index) => [index, index + 1]),
    );
    for (const part of columns) expect(part).toBeGreaterThanOrEqual(0);
    expect(columns).not.toContain(Number.NaN);
  });

  it("never says of a size that it is nothing", () => {
    const { counts, marks } = layoutOf("seconds", strip([0.001, 0.003, 0.004]));
    expect(counts).toEqual(["0", "0.001", "0.004", "0.008"]);
    expect(marks.map(({ note }) => note)).toEqual([
      "0.001 seconds",
      "0.003 seconds",
      "0.004 seconds",
    ]);
    expect(marks[0]!.context).toBe("Old, before, 0.001 seconds");
    expect(layoutOf("seconds", strip([4e-9])).marks[0]!.note).toBe("4E-9 seconds");
  });

  it("writes sizes that differ differently, and over the columns what they add up to", () => {
    const { counts, marks } = layoutOf("seconds", strip([1, 0.0000011, 0.0000014, 2]));
    expect(marks.map(({ note }) => note)).toEqual([
      "1 seconds",
      "0.0000011 seconds",
      "0.0000014 seconds",
      "2 seconds",
    ]);
    expect(counts).toEqual(["0", "1", "1.0000011", "1.0000025", "3.0000025"]);
    const notesOf = (...sizes: number[]) =>
      layoutOf("bytes", strip(sizes)).marks.map(({ note }) => note);
    expect(notesOf(123_456_789, 123_456_790)).toEqual(["123,456,789 bytes", "123,456,790 bytes"]);
    expect(notesOf(1.2345e-9, 1.2346e-9)).toEqual(["1.2345E-9 bytes", "1.2346E-9 bytes"]);
  });

  it("writes a unit as it was given, but for the few that are known to have a word for one", () => {
    const noteOf = (unit: string, size: number) =>
      layoutOf(unit, strip([size])).marks.map(({ note, context }) => [note, context]);
    for (const unit of ["ms", "µs", "s", "MS", "series"]) {
      expect(noteOf(unit, 1)).toEqual([[`1 ${unit}`, `Old, before, 1 ${unit}`]]);
    }
    expect(noteOf("bytes", 1)).toEqual([["1 byte", "Old, before, 1 byte"]]);
    expect(noteOf("lines", 2)).toEqual([["2 lines", "Old, before, 2 lines"]]);
  });

  it("counts nothing over the columns where a number would not be exact", () => {
    const { counts, marks } = layoutOf("bytes", strip([1e12, 1e-9, 1]));
    expect(counts).toBeNull();
    expect(marks.map(({ note }) => note)).toEqual([
      "1,000,000,000,000 bytes",
      "1E-9 bytes",
      "1 byte",
    ]);
  });
});
