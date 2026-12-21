import { describe, expect, it, vi } from "vitest";
import type { CodeMove, DiffLine } from "@purr/api-types";
import { parseDiff } from "../../../src/git.ts";
import { detectMoves } from "../../../src/movedCode.ts";
import { splitPairs } from "./diff.ts";
import { getMovesForFile, laneTableFor } from "./movedCode.ts";
import { assignLanes, type LanePiece, type LaneRow, type LaneTable } from "./moveLanes.ts";

/** The lane table of `rows` in file a.ts, for `moves` as the scope's moves (any file). */
const buildLaneTable = (rows: readonly LaneRow[], moves: readonly CodeMove[]): LaneTable =>
  laneTableFor(() => rows, getMovesForFile(moves, "a.ts", "a.ts", "a.ts", "modified"));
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

/** A piece's lane (`null` for a straight arrow, which has none). */
const laneOf = (piece: LanePiece): number | null => (piece.kind === "straight" ? null : piece.lane);

/** Rows 0..n-1 as context, with `del`/`add` rows swapped in at the given indices. */
const rowsWith = (n: number, dels: Record<number, number>, adds: Record<number, number>) =>
  Array.from({ length: n }, (_, i) =>
    dels[i] !== undefined ? delRow(dels[i]) : adds[i] !== undefined ? addRow(adds[i]) : ctxRow(i),
  );

describe("buildLaneTable", () => {
  it("draws out, through and in pieces for a downward same-file move", () => {
    const rows = rowsWith(10, { 2: 20 }, { 7: 70 });
    const t = buildLaneTable(rows, [mv("m", [20, 20], [70, 70])]);
    expect(t.pieces(2)).toEqual([{ lane: 0, kind: "out", dir: "down", key: "m", move: "m" }]);
    for (const k of [3, 4, 5, 6]) {
      expect(t.pieces(k)).toEqual([{ lane: 0, kind: "through", dir: "down", key: "m" }]);
    }
    expect(t.pieces(7)).toEqual([{ lane: 0, kind: "in", dir: "down", key: "m", move: "m" }]);
    expect(t.pieces(1)).toEqual([]);
    expect(t.pieces(8)).toEqual([]);
  });

  it("points up when the target is above the source", () => {
    const rows = rowsWith(10, { 8: 80 }, { 1: 10 });
    const t = buildLaneTable(rows, [mv("m", [80, 80], [10, 10])]);
    expect(t.pieces(8)).toEqual([{ lane: 0, kind: "out", dir: "up", key: "m", move: "m" }]);
    expect(t.pieces(4)).toEqual([{ lane: 0, kind: "through", dir: "up", key: "m" }]);
    expect(t.pieces(1)).toEqual([{ lane: 0, kind: "in", dir: "up", key: "m", move: "m" }]);
  });

  it("anchors on the middle framed row, skipping unchanged context rows inside the range", () => {
    // source del 20 @0, context @1, del 22 @2, del 23 @3 -> framed rows 0,2,3 -> median framed row is index 1 of 3 -> row 2
    const rows: LaneRow[] = [delRow(20), ctxRow(21), delRow(22), delRow(23), ctxRow(4), addRow(70)];
    const t = buildLaneTable(rows, [mv("m", [20, 23], [70, 70])]);
    expect(t.pieces(2).map((p) => p.kind)).toEqual(["out"]);
    expect(t.pieces(0)).toEqual([]);
    expect(t.pieces(1)).toEqual([]);
    expect(t.pieces(5).map((p) => p.kind)).toEqual(["in"]);
  });

  it("puts overlapping arrows in different lanes, shortest in lane 0", () => {
    const rows = rowsWith(10, { 0: 1, 2: 2 }, { 7: 71, 9: 72 });
    const t = buildLaneTable(rows, [mv("long", [1, 1], [72, 72]), mv("short", [2, 2], [71, 71])]);
    expect(t.pieces(2)).toEqual([
      { lane: 0, kind: "out", dir: "down", key: "short", move: "short" },
      {
        lane: 1,
        kind: "through",
        dir: "down",
        key: "long",
      },
    ]);
  });

  it("gives the fourth overlapping arrow no pieces and leaves lanes 0-2 intact", () => {
    const rows = rowsWith(12, { 0: 1, 1: 2, 2: 3, 3: 4 }, { 8: 11, 9: 12, 10: 13, 11: 14 });
    const moves = [
      mv("m1", [1, 1], [14, 14]),
      mv("m2", [2, 2], [13, 13]),
      mv("m3", [3, 3], [12, 12]),
      mv("m4", [4, 4], [11, 11]),
    ];
    const t = buildLaneTable(rows, moves);
    // m4 is the shortest and takes lane 0; the longest (m1) gets no lane, so no pieces at all.
    for (let k = 0; k < rows.length; k++) {
      expect(
        t.pieces(k).filter((p) => p.key === "m1"),
        `row ${k}`,
      ).toEqual([]);
    }
    expect(t.pieces(0)).toEqual([]);
    expect(t.pieces(11)).toEqual([]);
    expect(t.pieces(3).map((p) => [p.key, laneOf(p)])).toEqual([
      ["m4", 0],
      ["m3", 1],
      ["m2", 2],
    ]);
    expect(t.across(5)).toEqual([
      { lane: 0, key: "m4" },
      { lane: 1, key: "m3" },
      { lane: 2, key: "m2" },
    ]);
  });

  it("gives a group's pairs one lane", () => {
    const rows = rowsWith(10, { 0: 1 }, { 4: 11, 8: 12 });
    const moves = [
      mv("m1", [1, 1], [11, 11], { groupId: "g" }),
      mv("m2", [1, 1], [12, 12], { groupId: "g" }),
    ];
    const t = buildLaneTable(rows, moves);
    const lanes = [0, 1, 2, 3, 4, 5, 6, 7, 8].flatMap((k) =>
      t.pieces(k).map((p) => [p.key, laneOf(p)]),
    );
    expect(new Set(lanes.map(([, l]) => l))).toEqual(new Set([0]));
    expect(new Set(lanes.map(([key]) => key))).toEqual(new Set(["g"]));
    expect(t.across(2)).toEqual([{ lane: 0, key: "g" }]);
  });

  it("lists a group's lane once where one pair turns out on a row the other runs past", () => {
    // Two sources (rows 0 and 3) gathered into one target (row 8): on row 3 the second pair turns
    // out while the first runs past, both going down the group's one lane.
    const rows = rowsWith(10, { 0: 1, 3: 2 }, { 8: 11 });
    const t = buildLaneTable(rows, [
      mv("m1", [1, 1], [11, 11], { groupId: "g" }),
      mv("m2", [2, 2], [11, 11], { groupId: "g" }),
    ]);
    expect(
      t
        .pieces(3)
        .map((p) => p.kind)
        .toSorted(),
    ).toEqual(["out", "through"]);
    for (let b = 1; b <= 8; b++)
      expect(t.across(b), `boundary ${b}`).toEqual([{ lane: 0, key: "g" }]);
    expect(t.across(0)).toEqual([]);
    expect(t.across(9)).toEqual([]);
  });

  it("draws a group's shared stretch once: no row repeats a piece, whatever the moves' order", () => {
    // One source (row 0) copied to rows 4 and 8: both pairs leave row 0 and run down to row 4.
    const rows = rowsWith(10, { 0: 1 }, { 4: 11, 8: 12 });
    const moves = [
      mv("m1", [1, 1], [11, 11], { groupId: "g" }),
      mv("m2", [1, 1], [12, 12], { groupId: "g" }),
    ];
    const through = { lane: 0, kind: "through", dir: "down", key: "g" };
    const elbow = (kind: "out" | "in", move: string) => ({
      lane: 0,
      kind,
      dir: "down",
      key: "g",
      move,
    });
    for (const order of [moves, moves.toReversed()]) {
      const t = buildLaneTable(rows, order);
      // The shared elbow jumps along the shorter arrow, to the nearer copy.
      expect(t.pieces(0)).toEqual([elbow("out", "m1")]);
      for (const k of [1, 2, 3]) expect(t.pieces(k), `row ${k}`).toEqual([through]);
      expect(t.pieces(4)).toEqual([elbow("in", "m1"), through]);
      for (const k of [5, 6, 7]) expect(t.pieces(k), `row ${k}`).toEqual([through]);
      expect(t.pieces(8)).toEqual([elbow("in", "m2")]);
    }
  });

  it("fans out from one source both up and down: two out elbows, whatever the moves' order", () => {
    // The source at row 4 is copied to row 0 (above) and row 8 (below).
    const rows = rowsWith(10, { 4: 1 }, { 0: 11, 8: 12 });
    const up = mv("up", [1, 1], [11, 11], { groupId: "g" });
    const down = mv("down", [1, 1], [12, 12], { groupId: "g" });
    for (const order of [
      [up, down],
      [down, up],
    ]) {
      const t = buildLaneTable(rows, order);
      // Equal lengths: by id.
      expect(t.pieces(4)).toEqual([
        { lane: 0, kind: "out", dir: "down", key: "g", move: "down" },
        { lane: 0, kind: "out", dir: "up", key: "g", move: "up" },
      ]);
      expect(t.pieces(0)).toEqual([{ lane: 0, kind: "in", dir: "up", key: "g", move: "up" }]);
      expect(t.pieces(8)).toEqual([{ lane: 0, kind: "in", dir: "down", key: "g", move: "down" }]);
      expect(t.across(1)).toEqual([{ lane: 0, key: "g" }]);
      expect(t.across(8)).toEqual([{ lane: 0, key: "g" }]);
    }
  });

  it("fans in to one target from above and below: two in elbows, whatever the moves' order", () => {
    // Sources at rows 0 and 8 consolidate into the target at row 4.
    const rows = rowsWith(10, { 0: 1, 8: 2 }, { 4: 11 });
    const above = mv("above", [1, 1], [11, 11], { groupId: "g" });
    const below = mv("below", [2, 2], [11, 11], { groupId: "g" });
    for (const order of [
      [above, below],
      [below, above],
    ]) {
      const t = buildLaneTable(rows, order);
      expect(t.pieces(4)).toEqual([
        { lane: 0, kind: "in", dir: "down", key: "g", move: "above" },
        { lane: 0, kind: "in", dir: "up", key: "g", move: "below" },
      ]);
      expect(t.pieces(0)).toEqual([{ lane: 0, kind: "out", dir: "down", key: "g", move: "above" }]);
      expect(t.pieces(8)).toEqual([{ lane: 0, kind: "out", dir: "up", key: "g", move: "below" }]);
    }
  });

  it("a group with a member in another file draws, and jumps along, only its same-file member", () => {
    const rows = rowsWith(10, { 0: 1 }, { 6: 11 });
    // The member in another file comes first, and its target's line is framed here too.
    const away = mv("away", [1, 1], [11, 11], { groupId: "g" }, ["a.ts", "b.ts"]);
    const here = mv("here", [1, 1], [11, 11], { groupId: "g" });
    for (const order of [
      [away, here],
      [here, away],
    ]) {
      const t = buildLaneTable(rows, order);
      expect(t.pieces(0)).toEqual([{ lane: 0, kind: "out", dir: "down", key: "g", move: "here" }]);
      expect(t.pieces(6)).toEqual([{ lane: 0, kind: "in", dir: "down", key: "g", move: "here" }]);
      expect(t.move("here")).toBe(here);
      expect(t.move("away")).toBeUndefined();
    }
  });

  it("draws no pieces for a move whose other end is in another file", () => {
    const rows = rowsWith(5, { 2: 20 }, { 3: 70 });
    const out = mv("m", [20, 20], [70, 70], {}, ["a.ts", "b.ts"]);
    const into = mv("n", [20, 20], [70, 70], {}, ["z.ts", "a.ts"]);
    const t = buildLaneTable(rows, [out, into]);
    for (let k = 0; k < 5; k++) expect(t.pieces(k), `row ${k}`).toEqual([]);
    for (let k = 0; k <= 5; k++) expect(t.across(k)).toEqual([]);
  });

  it("draws no pieces for a same-file move whose other end is outside the loaded rows", () => {
    const rows = rowsWith(5, { 2: 20 }, {});
    const t = buildLaneTable(rows, [mv("m", [20, 20], [70, 70])]);
    for (let k = 0; k < 5; k++) expect(t.pieces(k), `row ${k}`).toEqual([]);
    for (let k = 0; k <= 5; k++) expect(t.across(k)).toEqual([]);
  });

  it("ignores a move with neither end in this file", () => {
    const rows = rowsWith(5, { 2: 20 }, { 3: 70 });
    const t = buildLaneTable(rows, [mv("m", [20, 20], [70, 70], {}, ["x.ts", "y.ts"])]);
    for (let k = 0; k < 5; k++) expect(t.pieces(k)).toEqual([]);
  });

  it("across(b) lists the runs passing between rows b-1 and b, and nothing outside the span", () => {
    const rows = rowsWith(10, { 2: 20 }, { 7: 70 });
    const t = buildLaneTable(rows, [mv("m", [20, 20], [70, 70])]);
    expect(t.across(0)).toEqual([]);
    expect(t.across(2)).toEqual([]);
    expect(t.across(3)).toEqual([{ lane: 0, key: "m" }]);
    expect(t.across(7)).toEqual([{ lane: 0, key: "m" }]);
    expect(t.across(8)).toEqual([]);
    expect(t.across(10)).toEqual([]);
  });
});

describe("two functions swapping places", () => {
  // Through the real pipeline: the server's detector finds the moves, and split view pairs the
  // hunk's rows as DiffPane does. Split pairs formatReport's deletion beside its addition, so
  // that move's two anchors share one display row.
  const parseConfig = [
    "function parseConfig(text: string): Config {",
    "  const raw = JSON.parse(text);",
    "  validateConfig(raw);",
    "  return normalizeConfig(raw);",
    "}",
  ];
  const formatReport = [
    "function formatReport(rows: Row[]): string {",
    "  const header = renderHeader(rows);",
    '  const body = rows.map(renderRow).join("\\n");',
    "  return `${header}\\n${body}`;",
    "}",
  ];
  const lines = (prefix: string, block: readonly string[]): string =>
    block.map((text) => `${prefix}${text}`).join("\n");
  const [file] = parseDiff(`diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,13 +1,13 @@
 // config
${lines("-", parseConfig)}
-
${lines("-", formatReport)}
${lines("+", formatReport)}
+
${lines("+", parseConfig)}
 // end
`);
  const moves = detectMoves([file!]).moves;
  const report = moves.find((move) => move.source.startLine === 8)!;
  const config = moves.find((move) => move.source.startLine === 2)!;
  const fileMoves = (view: "split" | "unified") =>
    getMovesForFile(moves, "a.ts", "a.ts", "a.ts", "modified", file!.hunks, view);

  it("the detector finds both moves, in the one file", () => {
    expect(moves).toHaveLength(2);
    expect(report.target.startLine).toBe(2);
    expect(config.target.startLine).toBe(8);
  });

  it("split view draws the move whose ends share a row straight across the lane", () => {
    const rows = splitPairs(file!.hunks[0]!.lines);
    const t = laneTableFor(() => rows, fileMoves("split"));
    const straight = rows.flatMap((_, row) =>
      t
        .pieces(row)
        .filter((piece) => piece.kind === "straight")
        .map((piece) => ({ row, piece })),
    );
    expect(straight).toHaveLength(1);
    const { row, piece } = straight[0]!;
    expect(piece.key).toBe(report.id);
    // On the row where formatReport's deleted and added middles sit side by side.
    expect(rows[row]!.left?.oldNumber).toBe(10);
    expect(rows[row]!.right?.newNumber).toBe(4);
    // The other move still runs down a lane, past that row.
    const configPieces = rows.flatMap((_, at) => t.pieces(at).filter((p) => p.key === config.id));
    expect(configPieces.map((p) => p.kind)).toContain("out");
    expect(configPieces.map((p) => p.kind)).toContain("in");
    expect(t.across(row)).toEqual([{ lane: 0, key: config.id }]);
  });

  it("unified view draws both moves as ordinary arrows", () => {
    const rows = file!.hunks[0]!.lines.map((line) => ({ left: line, right: line }));
    const t = laneTableFor(() => rows, fileMoves("unified"));
    const kinds = rows.flatMap((_, at) => t.pieces(at).map((p) => p.kind));
    expect(kinds).not.toContain("straight");
    expect(kinds.filter((kind) => kind === "in")).toHaveLength(2);
  });
});

describe("lane table cost", () => {
  /** `rows`, counting every read of a row by index. */
  const counted = (rows: LaneRow[]): { rows: LaneRow[]; reads: () => number } => {
    let reads = 0;
    const proxy = new Proxy(rows, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) reads++;
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    return { rows: proxy, reads: () => reads };
  };

  it("reads each row once, however many moves there are", () => {
    const rows = rowsWith(1000, { 0: 1, 1: 2 }, { 998: 3, 999: 4 });
    const moves = Array.from({ length: 200 }, (_, i) =>
      mv(`m${i}`, [1 + (i % 2), 1 + (i % 2)], [3 + (i % 2), 3 + (i % 2)]),
    );
    const { rows: proxy, reads } = counted(rows);
    const t = buildLaneTable(proxy, moves);
    expect(t.pieces(0).length + t.pieces(1).length).toBeGreaterThan(0);
    expect(reads()).toBeLessThanOrEqual(rows.length);
  });

  it("never reads the rows when no move has both ends in this file", () => {
    const rows = vi.fn(() => rowsWith(5, { 2: 20 }, { 3: 70 }));
    const away = mv("m", [20, 20], [70, 70], {}, ["a.ts", "b.ts"]);
    const t = laneTableFor(rows, getMovesForFile([away], "a.ts", "a.ts", "a.ts", "modified"));
    expect(rows).not.toHaveBeenCalled();
    expect(t.pieces(2)).toEqual([]);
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
    const t = buildLaneTable(rows, moves);
    const lanesOf = (key: string) =>
      new Set(
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((k) =>
          t
            .pieces(k)
            .filter((p) => p.key === key)
            .map(laneOf),
        ),
      );
    expect(lanesOf("x")).toEqual(new Set([0]));
    expect(lanesOf("g")).toEqual(new Set([1]));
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
