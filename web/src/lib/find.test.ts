import { describe, expect, it, vi } from "vitest";
import type { DiffHunk, DiffLine } from "@purr/api-types";
import * as diff from "./diff.ts";
import {
  FIND_CAP,
  cellText,
  buildFindIndex,
  fileMatches,
  fileRows,
  findSegments,
  firstAtOrAfterRow,
  indexOfCurrent,
} from "./find.ts";

const line = (
  type: DiffLine["type"],
  oldNumber: number | null,
  newNumber: number | null,
  text: string,
): DiffLine => ({ type, oldNumber, newNumber, text });
const hunk = (lines: DiffLine[]): DiffHunk => ({
  header: "@@",
  oldStart: 1,
  newStart: 1,
  lines,
});
const file = (path: string, lines: DiffLine[]) => ({
  path,
  hunks: [hunk(lines)],
  whitespace: undefined,
});

describe("findSegments", () => {
  it("reads /regex/ queries and rejects queries with a queryProblem even on multiline text", () => {
    expect(findSegments("foo foobar Foo", String.raw`/\bfoo\b/i`)).toEqual([
      { start: 0, end: 3 },
      { start: 11, end: 14 },
    ]);
    expect(findSegments("a (b", "/(/")).toEqual([]);
    expect(findSegments("foo\nbar", String.raw`/foo\nbar/`)).toEqual([]);
    expect(findSegments("foo\nbar", "foo\nbar")).toEqual([]);
    expect(findSegments("foo\nbar", String.raw`/foo\s+bar/`)).toEqual([{ start: 0, end: 7 }]);
  });

  it("finds every case-insensitive occurrence with original offsets", () => {
    expect(findSegments("Foo foo FOO", "foo")).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 8, end: 11 },
    ]);
  });
  it("keeps offsets right after a length-changing character", () => {
    expect(findSegments("İx needle", "needle")).toEqual([{ start: 3, end: 9 }]);
  });
  it("returns the same array for the same text and query", () => {
    expect(findSegments("a needle", "needle")).toBe(findSegments("a needle", "needle"));
  });
  it("finds nothing for an empty query", () => {
    expect(findSegments("anything", "")).toEqual([]);
  });
  it("evicts the least recently used query when slots fill", () => {
    const res1 = findSegments("text q1", "q1");
    const res2 = findSegments("text q2", "q2");
    findSegments("text q3", "q3");
    findSegments("text q4", "q4");

    expect(findSegments("text q1", "q1")).toBe(res1);
    findSegments("text q5", "q5");

    expect(findSegments("text q1", "q1")).toBe(res1);
    expect(findSegments("text q2", "q2")).not.toBe(res2);
  });
});

describe("buildFindIndex", () => {
  const lines = [
    line("context", 1, 1, "needle ctx"),
    line("del", 2, null, "old needle"),
    line("add", null, 2, "new needle"),
    line("meta", null, null, "\\ No newline needle"),
  ];

  it("counts each unified row once and skips meta rows", () => {
    const index = buildFindIndex([file("a.ts", lines)], "unified", "needle");
    expect(index.matches.map((m) => `${m.side}:${m.line}`)).toEqual([
      "RIGHT:1",
      "LEFT:2",
      "RIGHT:2",
    ]);
  });

  it("counts both cells of a split context row, left before right", () => {
    const index = buildFindIndex([file("a.ts", lines)], "split", "needle");
    expect(index.matches.map((m) => `${m.side}:${m.line}`)).toEqual([
      "LEFT:1",
      "RIGHT:1",
      "LEFT:2",
      "RIGHT:2",
    ]);
    // the del and add pair share one row
    expect(index.matches[2]!.row).toBe(index.matches[3]!.row);
  });

  it("orders files as given", () => {
    const index = buildFindIndex(
      [
        file("b.ts", [line("add", null, 1, "needle")]),
        file("a.ts", [line("add", null, 1, "needle")]),
      ],
      "unified",
      "needle",
    );
    expect(index.matches.map((m) => m.section)).toEqual(["b.ts", "a.ts"]);
  });

  it("stops at the cap and says so", () => {
    const many = Array.from({ length: 30 }, (_, i) => line("add", null, i + 1, "x x x x"));
    const index = buildFindIndex([file("a.ts", many)], "unified", "x", 100);
    expect(index.matches).toHaveLength(100);
    expect(index.capped).toBe(true);
    expect(FIND_CAP).toBe(10_000);
  });

  it("does not mark capped when matches exactly equal cap", () => {
    const targetLines = Array.from({ length: 5 }, (_, i) => line("add", null, i + 1, "target"));
    const index = buildFindIndex([file("a.ts", targetLines)], "unified", "target", 5);
    expect(index.matches).toHaveLength(5);
    expect(index.capped).toBe(false);
  });

  it("maps a reader anchor key to its row, both keys of a unified context row included", () => {
    const index = buildFindIndex([file("a.ts", lines)], "unified", "needle");
    expect(index.rowOfKey("a.ts", "LEFT:1")).toBe(index.rowOfKey("a.ts", "RIGHT:1"));
    expect(index.rowOfKey("a.ts", "RIGHT:2")).toBeGreaterThan(index.rowOfKey("a.ts", "LEFT:2")!);
  });

  it("finds the first match at or after a row, and the current match's ordinal", () => {
    const index = buildFindIndex([file("a.ts", lines)], "unified", "needle");
    const row = index.rowOfKey("a.ts", "LEFT:2")!;
    const ordinal = firstAtOrAfterRow(index, row);
    expect(index.matches[ordinal]).toMatchObject({ side: "LEFT", line: 2 });
    expect(indexOfCurrent(index, { section: "a.ts", side: "LEFT", line: 2, start: 4 })).toBe(
      ordinal,
    );
    expect(indexOfCurrent(index, { section: "a.ts", side: "LEFT", line: 99, start: 0 })).toBe(-1);
    expect(firstAtOrAfterRow(buildFindIndex([], "unified", "x"), 0)).toBe(-1);
    expect(firstAtOrAfterRow(index, 999)).toBe(0);
  });

  it("find ordinals for a one-sided split file", () => {
    const addedLines = [line("add", null, 1, "needle alpha"), line("add", null, 2, "needle beta")];
    const addedFile = file("add.ts", addedLines);
    const splitIndex = buildFindIndex([addedFile], "split", "needle");
    const unifiedIndex = buildFindIndex([addedFile], "unified", "needle");
    expect(splitIndex.matches).toEqual(unifiedIndex.matches);
    expect(splitIndex.matches[0]!.row).toBe(0);
    expect(splitIndex.matches[1]!.row).toBe(1);
    expect(splitIndex.rowOfKey("add.ts", "RIGHT:1")).toBe(0);
    expect(splitIndex.rowOfKey("add.ts", "RIGHT:2")).toBe(1);
    expect(fileRows(addedFile, "split")).toBe(fileRows(addedFile, "unified"));
  });

  it("follows split pairs when hunkLayout pairs out of textual order", () => {
    const edited = [
      line("del", 228, null, "  const isAvatarView = !!cardContent.avatarData;"),
      line("del", 229, null, "  const isImageView = !!cardContent.imageData;"),
      line("add", null, 230, "  const { avatarData, imageData } = cardContent;"),
      line("add", null, 231, "  const isAvatarView = !!avatarData;"),
      line("add", null, 232, "  const isImageView = !!imageData;"),
    ];
    const pairs = diff.hunkLayout(edited).pairs;
    expect(pairs).toEqual([
      { left: null, right: edited[2] },
      { left: edited[0], right: edited[3] },
      { left: edited[1], right: edited[4] },
    ]);
    const index = buildFindIndex([file("a.ts", edited)], "split", "const");
    expect(index.matches.map((m) => `${m.side}:${m.line}`)).toEqual([
      "RIGHT:230",
      "LEFT:228",
      "RIGHT:231",
      "LEFT:229",
      "RIGHT:232",
    ]);
    expect(index.matches.map((m) => m.row)).toEqual([0, 1, 1, 2, 2]);
  });

  it("keys split row cache on file.whitespace so different whitespace modes do not reuse layout", () => {
    const hunks = [hunk([line("del", 1, null, "x"), line("add", null, 1, "y")])];
    const fileA = { path: "a.ts", hunks, whitespace: undefined };
    const fileB = { path: "a.ts", hunks, whitespace: "hidden" as const };
    const hunkSpy = vi.spyOn(diff, "hunkLayout");
    try {
      buildFindIndex([fileA], "split", "x");
      expect(hunkSpy).toHaveBeenCalledTimes(1);
      // Repeating fileA should hit cache:
      buildFindIndex([fileA], "split", "x");
      expect(hunkSpy).toHaveBeenCalledTimes(1);
      // Calling with fileB (different whitespace) must compute fresh entry:
      buildFindIndex([fileB], "split", "x");
      expect(hunkSpy).toHaveBeenCalledTimes(2);
    } finally {
      hunkSpy.mockRestore();
    }
  });
});

const hunksOf = (texts: string[]) => [
  {
    header: "",
    oldStart: 1,
    newStart: 1,
    lines: texts.map((text, i) => ({
      type: "add" as const,
      oldNumber: null,
      newNumber: i + 1,
      text,
    })),
  },
];

describe("buildFindIndex per-file reuse", () => {
  it("fileMatches returns the same cached object for an unchanged file and query", () => {
    const f = { path: "a.ts", hunks: hunksOf(["needle"]), whitespace: undefined };
    expect(fileMatches(f, "unified", "needle")).toBe(fileMatches(f, "unified", "needle"));
    expect(fileMatches(f, "unified", "other")).not.toBe(fileMatches(f, "unified", "needle"));
  });
  it("offsets a reused file's rows by the files before it", () => {
    const two = hunksOf(["needle"]);
    buildFindIndex([{ path: "b.ts", hunks: two, whitespace: undefined }], "unified", "needle");
    const index = buildFindIndex(
      [
        { path: "a.ts", hunks: hunksOf(["x"]), whitespace: undefined },
        { path: "b.ts", hunks: two, whitespace: undefined },
      ],
      "unified",
      "needle",
    );
    expect(index.matches[0]!.row).toBe(1);
  });
  it("reused matches respect a smaller remaining cap", () => {
    const a = { path: "a.ts", hunks: hunksOf(["needle"]), whitespace: undefined };
    const b = {
      path: "b.ts",
      hunks: hunksOf(["needle", "needle", "needle"]),
      whitespace: undefined,
    };
    buildFindIndex([b], "unified", "needle", 3);
    const index = buildFindIndex([a, b], "unified", "needle", 3);
    expect(index.matches).toHaveLength(3);
    expect(index.capped).toBe(true);
  });
  it("exactly full across files is not capped", () => {
    const a = { path: "a.ts", hunks: hunksOf(["needle"]), whitespace: undefined };
    const b = { path: "b.ts", hunks: hunksOf(["needle", "needle"]), whitespace: undefined };
    buildFindIndex([b], "unified", "needle", 3);
    const index = buildFindIndex([a, b], "unified", "needle", 3);
    expect(index.matches).toHaveLength(3);
    expect(index.capped).toBe(false);
  });
});

describe("whole file find", () => {
  const whole = {
    path: "file.ts",
    hunks: [],
    whitespace: undefined,
    lines: ["Foo foo", "bar FOO"],
  };
  it.each(["split", "unified"] as const)(
    "indexes RIGHT cells in %s with stable current indexing",
    (view) => {
      const index = buildFindIndex([whole], view, "foo");
      expect(index.matches.map((m) => [m.side, m.line, m.start])).toEqual([
        ["RIGHT", 1, 0],
        ["RIGHT", 1, 4],
        ["RIGHT", 2, 4],
      ]);
      expect(index.rowOfKey("file.ts", "RIGHT:2")).toBe(1);
      expect(index.rowOfKey("file.ts", "LEFT:1")).toBeUndefined();
      expect(indexOfCurrent(index, index.matches[2]!)).toBe(2);
      expect(cellText(whole, view, "RIGHT", 2)).toBe("bar FOO");
      expect(cellText(whole, view, "LEFT", 2)).toBeUndefined();
      expect(buildFindIndex([whole], view, "/FOO/").matches).toHaveLength(1);
      expect(buildFindIndex([whole], view, "/foo/i").matches).toHaveLength(3);
    },
  );
  it("caps whole file matches", () => {
    const index = buildFindIndex(
      [{ ...whole, lines: Array.from({ length: FIND_CAP + 1 }, () => "foo") }],
      "split",
      "foo",
    );
    expect(index.matches).toHaveLength(FIND_CAP);
    expect(index.capped).toBe(true);
  });
});
