import type { DiffHunk } from "@purr/api-types";
import { describe, expect, it } from "vitest";

import { NESTED, nestedFile, nestedHunk, nestedHunks } from "../test/nestedDiff.ts";
import { blockTable } from "./blockTable.ts";
import { hunkPins, type HunkPins } from "./hunkPins.ts";
import { createFileRoom, createRoomDecisions, roomFileKey, roomPx } from "./pinRoom.ts";

const TABLES = { left: blockTable(NESTED.LEFT.blocks), right: blockTable(NESTED.RIGHT.blocks) };
const LINES = { left: NESTED.LEFT.lines, right: NESTED.RIGHT.lines };

const unified = (hunk: DiffHunk): HunkPins[] => [hunkPins(hunk, TABLES, null)];
const split = (hunk: DiffHunk): HunkPins[] => [
  hunkPins(hunk, TABLES, "LEFT"),
  hunkPins(hunk, TABLES, "RIGHT"),
];

describe("whether a file has room", () => {
  const none = null;

  it("stays no once its blocks arrive", () => {
    const { decide } = createRoomDecisions<string>();
    expect(decide("a", "split", none)).toBeNull();
    expect(decide("a", "split", "blocks")).toBeNull();
  });

  it("stays yes when its rows come back, with the blocks it was decided with", () => {
    const { decide } = createRoomDecisions<string>();
    expect(decide("a", "split", "blocks")).toBe("blocks");
    expect(decide("a", "split", none)).toBe("blocks");
  });

  it("is decided again by a new layout, also by one it had before", () => {
    const { decide } = createRoomDecisions<string>();
    decide("a", "split", none);
    expect(decide("a", "unified", "blocks")).toBe("blocks");
    expect(decide("a", "split", none)).toBeNull();
  });

  it("is decided again by a layout that passed while its rows were away", () => {
    const { decide } = createRoomDecisions<string>();
    decide("a", "split", none);
    decide("b", "unified", none);
    expect(decide("a", "split", "blocks")).toBe("blocks");
  });

  it("is decided for each file, and again for a new blob at the same path", () => {
    const { decide } = createRoomDecisions<string>();
    const key = roomFileKey(nestedFile("a.ts"));
    decide(key, "split", none);
    for (const other of [
      nestedFile("b.ts"),
      nestedFile("a.ts", { newBlob: "newer" }),
      nestedFile("a.ts", { oldBlob: "older" }),
    ])
      expect(decide(roomFileKey(other), "split", "blocks")).toBe("blocks");
    expect(decide(key, "split", "blocks")).toBeNull();
  });

  it("can be asked for without deciding", () => {
    const { decide, answer } = createRoomDecisions<string>();
    expect(answer("a", "split")).toBeUndefined();
    decide("a", "split", none);
    expect(answer("a", "split")).toBeNull();
    expect(answer("a", "unified")).toBeUndefined();
    expect(decide("a", "split", "blocks")).toBeNull();
  });
});

describe("roomPx", () => {
  it("is a row for each opener above a hunk, up to the capacity", () => {
    expect(roomPx(nestedHunks().map(unified), 5)).toEqual([40, 100, 100]);
    expect(roomPx(nestedHunks().map(unified), 2)).toEqual([40, 40, 40]);
  });

  it("is the taller side's in split view", () => {
    const [, deep] = nestedHunks();
    const [left, right] = split(deep!);
    expect(roomPx([[left!]], 5)).toEqual([80]);
    expect(roomPx([[right!]], 5)).toEqual([100]);
    expect(
      roomPx(
        [
          [left!, right!],
          [right!, left!],
        ],
        5,
      ),
    ).toEqual([100, 100]);
  });

  it("is nothing for a hunk that starts outside any block", () => {
    expect(roomPx([unified(nestedHunk(1, 3))], 5)).toEqual([0]);
  });

  it("works out no paths, which the hunks that aren't drawn don't need", () => {
    const pins: HunkPins = {
      hiddenCount: 3,
      get rowCount(): number {
        throw new Error("counted the rows");
      },
      get hidden(): never {
        throw new Error("built the paths");
      },
      pathAtRow: () => {
        throw new Error("built the paths");
      },
    };
    expect(roomPx([[pins]], 5)).toEqual([60]);
  });
});

describe("createFileRoom", () => {
  const room = (isSplit: boolean, over: Partial<Parameters<typeof createFileRoom>[0]> = {}) =>
    createFileRoom({
      hunks: nestedHunks(),
      tables: TABLES,
      lines: LINES,
      capacity: 5,
      isSplit,
      ...over,
    });
  const shown = (rows: ReturnType<ReturnType<typeof room>["rowsOf"]>): string[] =>
    rows.map((row) =>
      row
        .map(
          (c) => `${c.side[0]}${c.line}${c.omittedBefore ? "…" : ""}${c.tint ? ` ${c.tint}` : ""}`,
        )
        .join(" | "),
    );

  it("has the openers above a hunk, an added one with its colour from another hunk", () => {
    const { heights, rowsOf } = room(false);
    expect(heights).toEqual([40, 100, 100]);
    expect(shown(rowsOf(0))).toEqual(["R1", "R4"]);
    expect(shown(rowsOf(1))).toEqual(["R1", "R4", "R7 add", "R8", "R9"]);
    expect(shown(rowsOf(2))).toEqual(["R1", "R8…", "R16", "R17", "R18"]);
    expect(rowsOf(1)[0]![0]!.fullText).toBe("export function sync(items, opts) {");
  });

  it("puts each side's own in the same rows in split view", () => {
    const { heights, rowsOf } = room(true);
    expect(heights).toEqual([40, 100, 100]);
    expect(shown(rowsOf(1))).toEqual(["L1 | R1", "L4 | R4", "L8 | R7 add", "L9 | R8", "R9"]);
  });

  it("gives a deleted opener its colour", () => {
    // The sides swapped: the line with the `if` is the old one.
    const hunks = nestedHunks().map((hunk) => ({
      ...hunk,
      lines: hunk.lines.map((line) => ({
        ...line,
        type:
          line.type === "add"
            ? ("del" as const)
            : line.type === "del"
              ? ("add" as const)
              : line.type,
        oldNumber: line.newNumber,
        newNumber: line.oldNumber,
      })),
    }));
    const { rowsOf } = room(true, {
      hunks,
      tables: { left: TABLES.right, right: TABLES.left },
      lines: { left: LINES.right, right: LINES.left },
    });
    expect(shown(rowsOf(1))[2]).toBe("L7 del | R8");
  });

  it("keeps its rows, and its height, while the highlighting is away", () => {
    const { heights, rowsOf } = room(false, { lines: { left: null, right: null } });
    expect(heights[1]).toBe(100);
    expect(rowsOf(1).map(([content]) => content!.fullText)).toEqual(["", "", "", "", ""]);
  });

  it("hands out the same rows each time, so that nothing is filled twice", () => {
    const { rowsOf } = room(false);
    expect(rowsOf(1)).toBe(rowsOf(1));
  });
});
