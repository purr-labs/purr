import type { DiffHunk } from "@purr/api-types";
import { describe, expect, it, vi } from "vitest";

import { NESTED, nestedFile, nestedHunk, nestedHunks } from "../test/nestedDiff.ts";
import { blockTable } from "./blockTable.ts";
import { hunkPins, type HunkPins } from "./hunkPins.ts";
import {
  createFileRoom,
  createRoomDecisions,
  EVERY_HUNK,
  hunkStart,
  NO_HUNK,
  roomFileKey,
  roomPx,
} from "./pinRoom.ts";

const TABLES = { left: blockTable(NESTED.LEFT.blocks), right: blockTable(NESTED.RIGHT.blocks) };
const LINES = { left: NESTED.LEFT.lines, right: NESTED.RIGHT.lines };

const unified = (hunk: DiffHunk): HunkPins[] => [hunkPins(hunk, TABLES, null)];
const split = (hunk: DiffHunk): HunkPins[] => [
  hunkPins(hunk, TABLES, "LEFT"),
  hunkPins(hunk, TABLES, "RIGHT"),
];

describe("whether a file has room", () => {
  const none = null;
  const all = { blocks: "blocks", after: EVERY_HUNK };
  const some = { blocks: "blocks", after: 12 };
  const settled = (file: string) => new Map([[file, some]]);

  it("stays as it was first displayed, when its rows come back", () => {
    const { decide, answer } = createRoomDecisions<string>();
    decide("a", "split", all);
    decide("a", "split", none);
    expect(answer("a", "split")).toBe(all);
    decide("b", "split", none);
    decide("b", "split", all);
    expect(answer("b", "split")).toBeNull();
  });

  it("is settled once, for a file displayed without its blocks", () => {
    const { decide, answer, settle } = createRoomDecisions<string>();
    decide("a", "split", all);
    decide("b", "split", none);
    settle("split", settled("a"));
    settle("split", settled("b"));
    settle("split", settled("not displayed"));
    expect(answer("a", "split")).toBe(all);
    expect(answer("b", "split")).toBe(some);
    expect(answer("not displayed", "split")).toBeUndefined();
    settle("split", new Map([["b", all]]));
    expect(answer("b", "split")).toBe(some);
  });

  it("isn't settled for a layout that has gone", () => {
    const { decide, answer, settle } = createRoomDecisions<string>();
    decide("a", "split", none);
    decide("a", "unified", none);
    settle("split", settled("a"));
    expect(answer("a", "unified")).toBeNull();
  });

  it("tells of what is settled, and of nothing else", () => {
    const { decide, settle, subscribe, settledCount } = createRoomDecisions<string>();
    const told = vi.fn();
    const stop = subscribe(told);
    decide("a", "split", none);
    decide("b", "split", none);
    expect(told).not.toHaveBeenCalled();
    settle("split", settled("a"));
    settle("split", settled("a"));
    expect(told).toHaveBeenCalledTimes(1);
    expect([settledCount("a"), settledCount("b"), settledCount()]).toEqual([1, 0, 1]);
    stop();
    settle("split", settled("b"));
    expect(told).toHaveBeenCalledTimes(1);
  });

  it("is decided again by a new layout, also by one it had before", () => {
    const { decide, answer } = createRoomDecisions<string>();
    decide("a", "split", none);
    decide("a", "unified", all);
    expect(answer("a", "unified")).toBe(all);
    expect(answer("a", "split")).toBeUndefined();
    decide("a", "split", all);
    expect(answer("a", "split")).toBe(all);
  });

  it("is decided again by a layout that passed while its rows were away", () => {
    const { decide, answer } = createRoomDecisions<string>();
    decide("a", "split", none);
    decide("b", "unified", none);
    decide("a", "split", all);
    expect(answer("a", "split")).toBe(all);
  });

  it("is decided for each file, and again for a new blob at the same path", () => {
    const { decide, answer } = createRoomDecisions<string>();
    const key = roomFileKey(nestedFile("a.ts"));
    decide(key, "split", none);
    for (const other of [
      nestedFile("b.ts"),
      nestedFile("a.ts", { newBlob: "newer" }),
      nestedFile("a.ts", { oldBlob: "older" }),
    ])
      expect(answer(roomFileKey(other), "split")).toBeUndefined();
    expect(answer(key, "split")).toBeNull();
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

  it("has none for the hunks up to a place in the file", () => {
    const [, second] = nestedHunks();
    const { heights, rowsOf } = room(false, { after: hunkStart(second!) });
    expect(heights).toEqual([0, 0, 100]);
    expect(rowsOf(1)).toEqual([]);
    expect(room(false, { after: NO_HUNK }).heights).toEqual([0, 0, 0]);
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
