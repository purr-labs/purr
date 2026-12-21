import { describe, expect, it } from "vitest";
import type { CodeMove, DiffHunk, DiffLine } from "@purr/api-types";
import { alignMoveLines, getMovesForFile, getMoveGroup, isGroupMove } from "./movedCode.ts";
import { splitPairs } from "./diff.ts";

describe("alignMoveLines", () => {
  it("aligns identical lines 1-to-1 with unchanged status and real line numbers", () => {
    const sourceLines = ["function add(a: number, b: number): number {", "  return a + b;", "}"];
    const targetLines = ["function add(a: number, b: number): number {", "  return a + b;", "}"];

    const aligned = alignMoveLines(sourceLines, targetLines, 10, 50);

    expect(aligned).toEqual([
      {
        sourceLineNumber: 10,
        sourceText: "function add(a: number, b: number): number {",
        targetLineNumber: 50,
        targetText: "function add(a: number, b: number): number {",
        status: "unchanged",
      },
      {
        sourceLineNumber: 11,
        sourceText: "  return a + b;",
        targetLineNumber: 51,
        targetText: "  return a + b;",
        status: "unchanged",
      },
      {
        sourceLineNumber: 12,
        sourceText: "}",
        targetLineNumber: 52,
        targetText: "}",
        status: "unchanged",
      },
    ]);
  });

  it("marks edited lines with edited status", () => {
    const sourceLines = ["const greeting = 'hello';", "const count = 1;"];
    const targetLines = ["const greeting = 'hello world';", "const count = 2;"];

    const aligned = alignMoveLines(sourceLines, targetLines, 1, 100);

    expect(aligned).toEqual([
      {
        sourceLineNumber: 1,
        sourceText: "const greeting = 'hello';",
        targetLineNumber: 100,
        targetText: "const greeting = 'hello world';",
        status: "edited",
      },
      {
        sourceLineNumber: 2,
        sourceText: "const count = 1;",
        targetLineNumber: 101,
        targetText: "const count = 2;",
        status: "edited",
      },
    ]);
  });

  it("handles insertions aware of alignment, creating spacer on source", () => {
    const sourceLines = ["function compute() {", "  return 42;", "}"];
    const targetLines = [
      "function compute() {",
      "  console.log('computing');",
      "  return 42;",
      "}",
    ];

    const aligned = alignMoveLines(sourceLines, targetLines, 5, 20);

    expect(aligned).toHaveLength(4);
    expect(aligned[0]).toEqual({
      sourceLineNumber: 5,
      sourceText: "function compute() {",
      targetLineNumber: 20,
      targetText: "function compute() {",
      status: "unchanged",
    });
    // Inserted line in target: spacer on source
    expect(aligned[1]).toEqual({
      sourceLineNumber: null,
      sourceText: null,
      targetLineNumber: 21,
      targetText: "  console.log('computing');",
      status: "added",
    });
    expect(aligned[2]).toEqual({
      sourceLineNumber: 6,
      sourceText: "  return 42;",
      targetLineNumber: 22,
      targetText: "  return 42;",
      status: "unchanged",
    });
    expect(aligned[3]).toEqual({
      sourceLineNumber: 7,
      sourceText: "}",
      targetLineNumber: 23,
      targetText: "}",
      status: "unchanged",
    });
  });

  it("handles deletions aware of alignment, creating spacer on target", () => {
    const sourceLines = [
      "function compute() {",
      "  console.log('deprecated log');",
      "  return 42;",
      "}",
    ];
    const targetLines = ["function compute() {", "  return 42;", "}"];

    const aligned = alignMoveLines(sourceLines, targetLines, 5, 20);

    expect(aligned).toHaveLength(4);
    expect(aligned[0]).toEqual({
      sourceLineNumber: 5,
      sourceText: "function compute() {",
      targetLineNumber: 20,
      targetText: "function compute() {",
      status: "unchanged",
    });
    expect(aligned[1]).toEqual({
      sourceLineNumber: 6,
      sourceText: "  console.log('deprecated log');",
      targetLineNumber: null,
      targetText: null,
      status: "deleted",
    });
    expect(aligned[2]).toEqual({
      sourceLineNumber: 7,
      sourceText: "  return 42;",
      targetLineNumber: 21,
      targetText: "  return 42;",
      status: "unchanged",
    });
    expect(aligned[3]).toEqual({
      sourceLineNumber: 8,
      sourceText: "}",
      targetLineNumber: 22,
      targetText: "}",
      status: "unchanged",
    });
  });

  it("handles empty source or target lines safely", () => {
    expect(alignMoveLines([], [], 1, 1)).toEqual([]);
    expect(alignMoveLines(["a"], [], 1, 1)).toEqual([
      {
        sourceLineNumber: 1,
        sourceText: "a",
        targetLineNumber: null,
        targetText: null,
        status: "deleted",
      },
    ]);
    expect(alignMoveLines([], ["b"], 1, 1)).toEqual([
      {
        sourceLineNumber: null,
        sourceText: null,
        targetLineNumber: 1,
        targetText: "b",
        status: "added",
      },
    ]);
  });

  it("aligns re-indented moves containing an inserted line without off-by-one drift", () => {
    const sourceLines = [
      "function processOrder(orderId: string, amount: number) {",
      "  validateOrder(orderId);",
      "  chargeCard(amount);",
      "  sendReceipt(orderId);",
      '  return { status: "completed" };',
      "}",
    ];
    const targetLines = [
      "  function processOrder(orderId: string, amount: number) {",
      "    validateOrder(orderId);",
      '    auditLog("process_order", orderId);',
      "    chargeCard(amount);",
      "    sendReceipt(orderId);",
      '    return { status: "completed" };',
      "  }",
    ];

    const aligned = alignMoveLines(sourceLines, targetLines, 1, 2);

    expect(aligned).toHaveLength(7);
    expect(aligned[0]!.sourceLineNumber).toBe(1);
    expect(aligned[0]!.targetLineNumber).toBe(2);
    expect(aligned[1]!.sourceLineNumber).toBe(2);
    expect(aligned[1]!.targetLineNumber).toBe(3);
    // Inserted auditLog line gets a spacer on source rather than misaligning chargeCard
    expect(aligned[2]).toEqual({
      sourceLineNumber: null,
      sourceText: null,
      targetLineNumber: 4,
      targetText: '    auditLog("process_order", orderId);',
      status: "added",
    });
    expect(aligned[3]!.sourceLineNumber).toBe(3);
    expect(aligned[3]!.targetLineNumber).toBe(5);
    expect(aligned[6]!.sourceLineNumber).toBe(6);
    expect(aligned[6]!.targetLineNumber).toBe(8);
  });

  it("does not treat splitting an identifier with whitespace ('ab' -> 'a b') as unchanged when whitespace is 'none'", () => {
    const aligned = alignMoveLines(["ab"], ["a b"], 1, 1, { whitespace: "none" });
    expect(aligned[0]!.status).toBe("edited");
  });
});

describe("getMovesForFile", () => {
  const move1: CodeMove = {
    id: "m1",
    kind: "exact",
    source: { path: "src/old.ts", startLine: 10, endLine: 15 },
    target: { path: "src/new.ts", startLine: 30, endLine: 35 },
  };
  const move2: CodeMove = {
    id: "m2",
    kind: "edited",
    source: { path: "src/same.ts", startLine: 5, endLine: 8 },
    target: { path: "src/same.ts", startLine: 50, endLine: 53 },
  };

  it("filters moves where file matches source or target", () => {
    const fileMoves = getMovesForFile([move1, move2], "src/old.ts");
    expect(fileMoves.sources.get(10)).toEqual([move1]);
    expect(fileMoves.targets.size).toBe(0);
    expect(fileMoves.sourceRangeLines.has(10)).toBe(true);
    expect(fileMoves.sourceRangeLines.has(15)).toBe(true);
    expect(fileMoves.sourceRangeLines.has(16)).toBe(false);
  });

  it("handles same-file moves with both source and target markers", () => {
    const fileMoves = getMovesForFile([move1, move2], "src/same.ts");
    expect(fileMoves.sources.get(5)).toEqual([move2]);
    expect(fileMoves.targets.get(50)).toEqual([move2]);
    expect(fileMoves.sourceRangeLines.has(5)).toBe(true);
    expect(fileMoves.targetRangeLines.has(50)).toBe(true);
  });

  it("returns empty mappings when no moves match the file", () => {
    const fileMoves = getMovesForFile([move1, move2], "src/unrelated.ts");
    expect(fileMoves.sources.size).toBe(0);
    expect(fileMoves.targets.size).toBe(0);
    expect(fileMoves.all).toEqual([]);
  });

  it("discriminates between renamed file and recreated file reusing old path", () => {
    const moveFromRenamed: CodeMove = {
      id: "m-extract",
      kind: "exact",
      source: { path: "orders.ts", startLine: 10, endLine: 20 },
      target: { path: "fulfillment/orderSlug.ts", startLine: 1, endLine: 11 },
    };
    const moveIntoRecreated: CodeMove = {
      id: "m-into-recreated",
      kind: "exact",
      source: { path: "legacy.ts", startLine: 5, endLine: 15 },
      target: { path: "orders.ts", startLine: 1, endLine: 11 },
    };
    const moves = [moveFromRenamed, moveIntoRecreated];

    // Renamed file: oldPath is orders.ts, path is fulfillment/orders.ts, status is "renamed"
    const renamedMoves = getMovesForFile(
      moves,
      "fulfillment/orders.ts",
      "orders.ts",
      "fulfillment/orders.ts",
      "renamed",
    );
    // Source should match because oldPath === "orders.ts"
    expect(renamedMoves.sources.get(10)).toEqual([moveFromRenamed]);
    // Target should NOT match orders.ts move into recreated file
    expect(renamedMoves.targets.size).toBe(0);

    // Recreated file: path is orders.ts, status is "added" (did not exist in before tree)
    const addedMoves = getMovesForFile(moves, "orders.ts", null, "orders.ts", "added");
    // Source should NOT match because added files have no before-path
    expect(addedMoves.sources.size).toBe(0);
    // Target matches move into orders.ts
    expect(addedMoves.targets.get(1)).toEqual([moveIntoRecreated]);

    // Removed file: oldPath is orders.ts, status is "removed"
    const removedMoves = getMovesForFile(moves, null, "orders.ts", "orders.ts", "removed");
    expect(removedMoves.sources.get(10)).toEqual([moveFromRenamed]);
    // Target should NOT match because removed files have no after-path
    expect(removedMoves.targets.size).toBe(0);
  });

  it("anchors source and target banners at the first del/add row in range when hunks are provided, and skips ranges outside rendered changed rows", () => {
    const hunks: DiffHunk[] = [
      {
        header: "@@ -10,5 +20,5 @@",
        oldStart: 10,
        newStart: 20,
        lines: [
          { type: "context", oldNumber: 10, newNumber: 20, text: "/** Shared doc comment */" },
          { type: "del", oldNumber: 11, newNumber: null, text: "export function oldFn() {" },
          { type: "del", oldNumber: 12, newNumber: null, text: "  return 1;" },
          { type: "add", oldNumber: null, newNumber: 21, text: "export function newFn() {" },
          { type: "add", oldNumber: null, newNumber: 22, text: "  return 2;" },
          { type: "context", oldNumber: 13, newNumber: 23, text: "}" },
        ],
      },
    ];

    const symbolMoveWithContextStart: CodeMove = {
      id: "m-sym-ctx",
      kind: "edited",
      source: { path: "src/file.ts", startLine: 10, endLine: 13 },
      target: { path: "src/file.ts", startLine: 20, endLine: 23 },
      symbol: {
        kind: "function",
        oldName: "oldFn",
        newName: "newFn",
        changes: ["renamed", "body"],
      },
    };

    const moveOutsideRendered: CodeMove = {
      id: "m-outside",
      kind: "exact",
      source: { path: "src/file.ts", startLine: 100, endLine: 105 },
      target: { path: "src/file.ts", startLine: 200, endLine: 205 },
    };

    const fileMoves = getMovesForFile(
      [symbolMoveWithContextStart, moveOutsideRendered],
      "src/file.ts",
      "src/file.ts",
      "src/file.ts",
      "modified",
      hunks,
    );

    // Anchored at first del (11) and first add (21) instead of context line 10 / 20
    expect(fileMoves.sources.get(10)).toBeUndefined();
    expect(fileMoves.sources.get(11)).toEqual([symbolMoveWithContextStart]);
    expect(fileMoves.targets.get(20)).toBeUndefined();
    expect(fileMoves.targets.get(21)).toEqual([symbolMoveWithContextStart]);
    expect(fileMoves.sources.size).toBe(1);
    expect(fileMoves.targets.size).toBe(1);
    expect(fileMoves.sourceRangeLines.has(11)).toBe(true);
    expect(fileMoves.targetRangeLines.has(21)).toBe(true);
  });
});

describe("isGroupMove and getMoveGroup", () => {
  const singlePairMove: CodeMove = {
    id: "m-single",
    kind: "exact",
    source: { path: "src/a.ts", startLine: 1, endLine: 5 },
    target: { path: "src/b.ts", startLine: 1, endLine: 5 },
  };

  it("a single-pair move is still not treated as a group", () => {
    // 1. Without any group fields
    expect(isGroupMove(singlePairMove)).toBe(false);
    expect(getMoveGroup(singlePairMove)).toBeNull();

    // 2. With groupSize === 1
    const singleWithCount1: CodeMove = {
      ...singlePairMove,
      groupId: "cg-1",
      groupSize: 1,
    };
    expect(isGroupMove(singleWithCount1)).toBe(false);
    expect(getMoveGroup(singleWithCount1)).toBeNull();

    // 3. With groupSize === 1
    const singleWithGroupSize1: CodeMove = {
      ...singlePairMove,
      groupId: "g-1",
      groupSize: 1,
    };
    expect(isGroupMove(singleWithGroupSize1)).toBe(false);
    expect(getMoveGroup(singleWithGroupSize1)).toBeNull();
  });

  it("a pair carrying only the NEW fields (groupId / groupRole / groupSize, no copy*) is handled correctly", () => {
    const newFieldMove: CodeMove = {
      id: "m-new-group",
      kind: "exact",
      source: { path: "src/a.ts", startLine: 1, endLine: 5 },
      target: { path: "src/b.ts", startLine: 1, endLine: 5 },
      groupId: "group-fan-in-or-out",
      groupRole: "target",
      groupSize: 3,
    };

    expect(isGroupMove(newFieldMove)).toBe(true);
    expect(getMoveGroup(newFieldMove)).toEqual({
      groupId: "group-fan-in-or-out",
      groupRole: "target",
      groupSize: 3,
    });
  });

  it("handles legacy copy aliases (groupId / groupSize) correctly", () => {
    const legacyCopyMove: CodeMove = {
      id: "m-legacy",
      kind: "exact",
      source: { path: "src/a.ts", startLine: 1, endLine: 5 },
      target: { path: "src/b.ts", startLine: 1, endLine: 5 },
      groupId: "copy-grp-1",
      groupSize: 2,
    };

    expect(isGroupMove(legacyCopyMove)).toBe(true);
    expect(getMoveGroup(legacyCopyMove)).toEqual({
      groupId: "copy-grp-1",
      groupRole: "source",
      groupSize: 2,
    });
  });
});

describe("getMovesForFile frames", () => {
  const del = (n: number): DiffLine => ({ type: "del", oldNumber: n, newNumber: null, text: "x" });
  const add = (n: number): DiffLine => ({ type: "add", oldNumber: null, newNumber: n, text: "x" });

  it("frames only this file's own end of a move, not another file's overlapping line numbers", () => {
    const deleted = [del(10), del(11)];
    const added = [add(10), add(11)];
    const hunks: DiffHunk[] = [
      { header: "@@", oldStart: 10, newStart: 10, lines: [...deleted, ...added] },
    ];
    // Source is in other.ts, target in b.ts: this file (a.ts) has neither end at these lines.
    const foreign: CodeMove = {
      id: "foreign",
      kind: "exact",
      source: { path: "other.ts", startLine: 10, endLine: 11 },
      target: { path: "b.ts", startLine: 10, endLine: 11 },
    };
    const own: CodeMove = {
      id: "own",
      kind: "exact",
      source: { path: "a.ts", startLine: 10, endLine: 11 },
      target: { path: "elsewhere.ts", startLine: 1, endLine: 2 },
    };
    const fm = getMovesForFile([foreign, own], "a.ts", "a.ts", "a.ts", "modified", hunks);
    expect([...fm.frames.source.values()].map((e) => e.key)).toEqual(["own", "own"]);
    expect(fm.frames.target.size).toBe(0);
  });
});

describe("getMovesForFile frames match a per-row search of the moves", () => {
  const del = (n: number): DiffLine => ({ type: "del", oldNumber: n, newNumber: null, text: "x" });
  const add = (n: number): DiffLine => ({ type: "add", oldNumber: null, newNumber: n, text: "x" });
  const ctx = (o: number, n: number): DiffLine => ({
    type: "context",
    oldNumber: o,
    newNumber: n,
    text: "x",
  });
  const mv = (
    id: string,
    s: [string, number, number],
    t: [string, number, number],
    groupId?: string,
  ): CodeMove => ({
    id,
    kind: "exact",
    source: { path: s[0], startLine: s[1], endLine: s[2] },
    target: { path: t[0], startLine: t[1], endLine: t[2] },
    ...(groupId ? { groupId } : {}),
  });

  /** The frame edges by searching `moves` for every row: the first move holding the line keys it. */
  const reference = (
    hunks: readonly (readonly (DiffLine | null)[])[],
    side: "source" | "target",
    moves: readonly CodeMove[],
  ): Map<DiffLine, { key: string; top: boolean; bottom: boolean }> => {
    const keyOf = (line: DiffLine | null): string | null => {
      if (!line) return null;
      const number = side === "source" ? line.oldNumber : line.newNumber;
      if (number === null || line.type !== (side === "source" ? "del" : "add")) return null;
      for (const m of moves) {
        const r = side === "source" ? m.source : m.target;
        if (r.path === "a.ts" && number >= r.startLine && number <= r.endLine) {
          return m.groupId ?? m.id;
        }
      }
      return null;
    };
    const edges = new Map<DiffLine, { key: string; top: boolean; bottom: boolean }>();
    for (const rows of hunks) {
      const keys = rows.map(keyOf);
      rows.forEach((line, i) => {
        const key = keys[i];
        if (line && key !== null && key !== undefined) {
          edges.set(line, { key, top: keys[i - 1] !== key, bottom: keys[i + 1] !== key });
        }
      });
    }
    return edges;
  };

  const hunks: DiffHunk[] = [
    {
      header: "@@",
      oldStart: 9,
      newStart: 9,
      lines: [
        ctx(9, 9),
        del(10),
        del(11),
        ctx(12, 10),
        del(13),
        del(14),
        del(15),
        add(11),
        add(12),
      ],
    },
    {
      header: "@@",
      oldStart: 30,
      newStart: 30,
      lines: [del(30), del(31), add(30), add(31), add(32), ctx(32, 33), add(34), add(35)],
    },
  ];
  const moves: CodeMove[] = [
    // Spans a context row and a hunk boundary.
    mv("span", ["a.ts", 10, 14], ["b.ts", 1, 5]),
    // Overlaps "span" at 13–14: the earlier move keeps those lines.
    mv("late", ["a.ts", 13, 15], ["a.ts", 34, 35]),
    // A group's pairs share one key.
    mv("g1", ["a.ts", 30, 31], ["a.ts", 30, 31], "grp"),
    mv("g2", ["c.ts", 1, 2], ["a.ts", 31, 32], "grp"),
    // Another file's lines at the same numbers frame nothing here.
    mv("foreign", ["other.ts", 10, 40], ["other.ts", 10, 40]),
    mv("added-here", ["z.ts", 1, 2], ["a.ts", 11, 12]),
  ];

  for (const view of ["unified", "split"] as const) {
    it(`gives the same edges in ${view} view`, () => {
      const fm = getMovesForFile(moves, "a.ts", "a.ts", "a.ts", "modified", hunks, view);
      const rows = (column: "left" | "right"): (DiffLine | null)[][] =>
        hunks.map((h) =>
          view === "split" ? splitPairs(h.lines).map((p) => p[column]) : [...h.lines],
        );
      const source = reference(rows("left"), "source", moves);
      const target = reference(rows("right"), "target", moves);
      expect(source.size).toBeGreaterThan(5);
      expect(target.size).toBeGreaterThan(5);
      expect(new Map(fm.frames.source)).toEqual(source);
      expect(new Map(fm.frames.target)).toEqual(target);
    });
  }
});
