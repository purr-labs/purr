import { describe, expect, it } from "vitest";
import type { CodeMove, DiffLine } from "@purr/api-types";
import { assignLanes, buildLaneTable, type LaneRow } from "./moveLanes.ts";

const PATHS = { source: "a.ts", target: "a.ts" };
const ctxRow = (n: number): LaneRow => {
  const line: DiffLine = { type: "context", oldNumber: n, newNumber: n, text: "x" };
  return { left: line, right: line };
};
const delRow = (n: number): LaneRow => {
  const line: DiffLine = { type: "del", oldNumber: n, newNumber: null, text: "x" };
  return { left: line, right: line };
};
const addRow = (n: number): LaneRow => {
  const line: DiffLine = { type: "add", oldNumber: null, newNumber: n, text: "x" };
  return { left: line, right: line };
};
const mv = (
  id: string,
  s: [number, number],
  t: [number, number],
  extra: Partial<CodeMove> = {},
  paths: [string, string] = ["a.ts", "a.ts"],
): CodeMove => ({
  id,
  kind: "exact",
  source: { path: paths[0], startLine: s[0], endLine: s[1] },
  target: { path: paths[1], startLine: t[0], endLine: t[1] },
  ...extra,
});

/** Rows 0..n-1 as context, with `del`/`add` rows swapped in at the given indices. */
const rowsWith = (n: number, dels: Record<number, number>, adds: Record<number, number>) =>
  Array.from({ length: n }, (_, i) =>
    dels[i] !== undefined ? delRow(dels[i]) : adds[i] !== undefined ? addRow(adds[i]) : ctxRow(i),
  );

describe("buildLaneTable", () => {
  it("draws out, through and in pieces for a downward same-file move", () => {
    const rows = rowsWith(10, { 2: 20 }, { 7: 70 });
    const t = buildLaneTable(rows, [mv("m", [20, 20], [70, 70])], PATHS);
    expect(t.pieces(2)).toEqual([{ lane: 0, kind: "out", dir: "down", key: "m" }]);
    for (const k of [3, 4, 5, 6]) {
      expect(t.pieces(k)).toEqual([{ lane: 0, kind: "through", dir: "down", key: "m" }]);
    }
    expect(t.pieces(7)).toEqual([{ lane: 0, kind: "in", dir: "down", key: "m" }]);
    expect(t.pieces(1)).toEqual([]);
    expect(t.pieces(8)).toEqual([]);
  });

  it("points up when the target is above the source", () => {
    const rows = rowsWith(10, { 8: 80 }, { 1: 10 });
    const t = buildLaneTable(rows, [mv("m", [80, 80], [10, 10])], PATHS);
    expect(t.pieces(8)).toEqual([{ lane: 0, kind: "out", dir: "up", key: "m" }]);
    expect(t.pieces(4)).toEqual([{ lane: 0, kind: "through", dir: "up", key: "m" }]);
    expect(t.pieces(1)).toEqual([{ lane: 0, kind: "in", dir: "up", key: "m" }]);
  });

  it("anchors on the middle framed row, skipping unchanged context rows inside the range", () => {
    // source del 20 @0, context @1, del 22 @2, del 23 @3 -> framed rows 0,2,3 -> median framed row is index 1 of 3 -> row 2
    const rows: LaneRow[] = [delRow(20), ctxRow(21), delRow(22), delRow(23), ctxRow(4), addRow(70)];
    const t = buildLaneTable(rows, [mv("m", [20, 23], [70, 70])], PATHS);
    expect(t.pieces(2).map((p) => p.kind)).toEqual(["out"]);
    expect(t.pieces(0)).toEqual([]);
    expect(t.pieces(1)).toEqual([]);
    expect(t.pieces(5).map((p) => p.kind)).toEqual(["in"]);
  });

  it("puts overlapping arrows in different lanes, shortest in lane 0", () => {
    const rows = rowsWith(10, { 0: 1, 2: 2 }, { 7: 71, 9: 72 });
    const t = buildLaneTable(
      rows,
      [mv("long", [1, 1], [72, 72]), mv("short", [2, 2], [71, 71])],
      PATHS,
    );
    expect(t.pieces(2)).toEqual([
      { lane: 0, kind: "out", dir: "down", key: "short" },
      {
        lane: 1,
        kind: "through",
        dir: "down",
        key: "long",
      },
    ]);
  });

  it("turns the fourth overlapping arrow into two stubs", () => {
    const rows = rowsWith(12, { 0: 1, 1: 2, 2: 3, 3: 4 }, { 8: 11, 9: 12, 10: 13, 11: 14 });
    const moves = [
      mv("m1", [1, 1], [14, 14]),
      mv("m2", [2, 2], [13, 13]),
      mv("m3", [3, 3], [12, 12]),
      mv("m4", [4, 4], [11, 11]),
    ];
    const t = buildLaneTable(rows, moves, PATHS);
    // m4 is the shortest and takes lane 0; the longest (m1) overflows into stubs.
    expect(t.pieces(0)).toEqual([
      {
        lane: null,
        kind: "stub",
        dir: "down",
        key: "m1",
        move: moves[0],
        end: "source",
        label: "line 14",
      },
    ]);
    expect(t.pieces(11)).toEqual([
      {
        lane: null,
        kind: "stub",
        dir: "up",
        key: "m1",
        move: moves[0],
        end: "target",
        label: "line 1",
      },
    ]);
    expect(t.pieces(3).map((p) => [p.key, p.lane])).toEqual([
      ["m4", 0],
      ["m3", 1],
      ["m2", 2],
    ]);
    expect(t.across(5)).toEqual([0, 1, 2]);
  });

  it("gives a group's pairs one lane", () => {
    const rows = rowsWith(10, { 0: 1 }, { 4: 11, 8: 12 });
    const moves = [
      mv("m1", [1, 1], [11, 11], { groupId: "g" }),
      mv("m2", [1, 1], [12, 12], { groupId: "g" }),
    ];
    const t = buildLaneTable(rows, moves, PATHS);
    const lanes = [0, 1, 2, 3, 4, 5, 6, 7, 8].flatMap((k) =>
      t.pieces(k).map((p) => [p.key, p.lane]),
    );
    expect(new Set(lanes.map(([, l]) => l))).toEqual(new Set([0]));
    expect(new Set(lanes.map(([key]) => key))).toEqual(new Set(["g"]));
    expect(t.across(2)).toEqual([0]);
  });

  it("draws a group's shared stretch once: no row repeats a piece", () => {
    // One source (row 0) copied to rows 4 and 8: both pairs leave row 0 and run down to row 4.
    const rows = rowsWith(10, { 0: 1 }, { 4: 11, 8: 12 });
    const moves = [
      mv("m1", [1, 1], [11, 11], { groupId: "g" }),
      mv("m2", [1, 1], [12, 12], { groupId: "g" }),
    ];
    const t = buildLaneTable(rows, moves, PATHS);
    const piece = (kind: "out" | "in" | "through") => ({ lane: 0, kind, dir: "down", key: "g" });
    expect(t.pieces(0)).toEqual([piece("out")]);
    for (const k of [1, 2, 3]) expect(t.pieces(k), `row ${k}`).toEqual([piece("through")]);
    expect(t.pieces(4)).toEqual([piece("in"), piece("through")]);
    for (const k of [5, 6, 7]) expect(t.pieces(k), `row ${k}`).toEqual([piece("through")]);
    expect(t.pieces(8)).toEqual([piece("in")]);
  });

  it("stubs a move whose other end is in another file with dir away and path:line", () => {
    const rows = rowsWith(5, { 2: 20 }, {});
    const m = mv("m", [20, 20], [70, 70], {}, ["a.ts", "b.ts"]);
    const t = buildLaneTable(rows, [m], PATHS);
    expect(t.pieces(2)).toEqual([
      { lane: null, kind: "stub", dir: "away", key: "m", move: m, end: "source", label: "b.ts:70" },
    ]);
  });

  it("stubs the target end of a move whose source is in another file", () => {
    const rows = rowsWith(5, {}, { 3: 70 });
    const m = mv("m", [20, 20], [70, 70], {}, ["z.ts", "a.ts"]);
    const t = buildLaneTable(rows, [m], PATHS);
    expect(t.pieces(3)).toEqual([
      { lane: null, kind: "stub", dir: "away", key: "m", move: m, end: "target", label: "z.ts:20" },
    ]);
  });

  it("stubs a same-file move whose other end is outside the loaded rows", () => {
    const rows = rowsWith(5, { 2: 20 }, {});
    const m = mv("m", [20, 20], [70, 70]);
    const t = buildLaneTable(rows, [m], PATHS);
    expect(t.pieces(2)).toEqual([
      { lane: null, kind: "stub", dir: "down", key: "m", move: m, end: "source", label: "line 70" },
    ]);
    expect(t.across(3)).toEqual([]);
  });

  it("draws nothing for a move whose two anchors share one row", () => {
    const line = {
      left: { type: "del", oldNumber: 5, newNumber: null, text: "x" },
      right: { type: "add", oldNumber: null, newNumber: 9, text: "x" },
    } as LaneRow;
    const t = buildLaneTable([ctxRow(0), line, ctxRow(2)], [mv("m", [5, 5], [9, 9])], PATHS);
    for (const k of [0, 1, 2]) expect(t.pieces(k)).toEqual([]);
    expect(t.across(1)).toEqual([]);
    expect(t.across(2)).toEqual([]);
  });

  it("ignores a move with neither end in this file", () => {
    const rows = rowsWith(5, { 2: 20 }, { 3: 70 });
    const t = buildLaneTable(rows, [mv("m", [20, 20], [70, 70], {}, ["x.ts", "y.ts"])], PATHS);
    for (let k = 0; k < 5; k++) expect(t.pieces(k)).toEqual([]);
  });

  it("across(k) lists lanes passing between rows k-1 and k, and nothing outside the span", () => {
    const rows = rowsWith(10, { 2: 20 }, { 7: 70 });
    const t = buildLaneTable(rows, [mv("m", [20, 20], [70, 70])], PATHS);
    expect(t.across(0)).toEqual([]);
    expect(t.across(2)).toEqual([]);
    expect(t.across(3)).toEqual([0]);
    expect(t.across(7)).toEqual([0]);
    expect(t.across(8)).toEqual([]);
    expect(t.across(10)).toEqual([]);
  });
});

describe("lane sharing", () => {
  it("never lets a group's lane overlap another move's arrow", () => {
    const rows = rowsWith(10, { 0: 1, 4: 5 }, { 2: 11, 9: 12, 6: 15 });
    const moves = [
      mv("g2", [1, 1], [12, 12], { groupId: "g" }),
      mv("g1", [1, 1], [11, 11], { groupId: "g" }),
      mv("x", [5, 5], [15, 15]),
    ];
    const t = buildLaneTable(rows, moves, PATHS);
    const laneOf = (key: string) =>
      new Set(
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((k) =>
          t
            .pieces(k)
            .filter((p) => p.key === key)
            .map((p) => p.lane),
        ),
      );
    expect(laneOf("x")).toEqual(new Set([0]));
    expect(laneOf("g")).toEqual(new Set([1]));
  });
});

describe("assignLanes", () => {
  it("reuses a lane once an earlier arrow no longer overlaps", () => {
    const lanes = assignLanes(
      [
        { key: "a", from: 0, to: 3 },
        { key: "b", from: 5, to: 8 },
      ],
      3,
    );
    expect(lanes.get("a")).toBe(0);
    expect(lanes.get("b")).toBe(0);
  });
});
