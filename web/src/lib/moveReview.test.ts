import { describe, expect, it, vi } from "vitest";
import type { CodeMove, MarksPayload } from "@purr/api-types";
import {
  createBothSidesMarkChanges,
  deriveMoveCoverage,
  getSideCoverage,
  markBothSidesReviewed,
  resolveCanonicalFile,
  toggleMoveSideLineMark,
} from "./moveReview.ts";
import * as actions from "../actions.ts";
import { makeFile, makeSession } from "../test/fixtures.tsx";

describe("moveReview", () => {
  const moveSameFile: CodeMove = {
    id: "move-1",
    kind: "exact",
    source: { path: "src/utils.ts", startLine: 10, endLine: 12 },
    target: { path: "src/utils.ts", startLine: 50, endLine: 52 },
  };

  const moveCrossFile: CodeMove = {
    id: "move-2",
    kind: "edited",
    source: { path: "src/old.ts", startLine: 1, endLine: 3 },
    target: { path: "src/new.ts", startLine: 20, endLine: 24 }, // 5 lines
  };

  describe("resolveCanonicalFile", () => {
    it("returns null when session is undefined or path is empty", () => {
      expect(resolveCanonicalFile(undefined, "head", "src/utils.ts")).toBeNull();
      expect(resolveCanonicalFile(makeSession(), "head", "")).toBeNull();
    });

    it("resolves a file by its current path", () => {
      const session = makeSession({
        headFiles: [makeFile("src/utils.ts")],
      });
      const file = resolveCanonicalFile(session, "head", "src/utils.ts");
      expect(file).toBeTruthy();
      expect(file?.path).toBe("src/utils.ts");
    });

    it("resolves a file by its oldPath when renamed", () => {
      const session = makeSession({
        headFiles: [makeFile("src/renamed.ts", { oldPath: "src/original.ts" })],
      });
      const file = resolveCanonicalFile(session, "head", "src/original.ts");
      expect(file).toBeTruthy();
      expect(file?.path).toBe("src/renamed.ts");
      expect(file?.oldPath).toBe("src/original.ts");
    });
  });

  describe("getSideCoverage", () => {
    it("inherits whole file approval when file is marked reviewed", () => {
      const session = makeSession({
        headFiles: [makeFile("src/utils.ts", { reviewed: true })],
      });
      const coverage = getSideCoverage(session, undefined, "head", "src/utils.ts", "LEFT", 10, 12);
      expect(coverage.isFileReviewed).toBe(true);
      expect(coverage.totalLines).toBe(3);
      expect(coverage.coveredCount).toBe(3);
      expect(coverage.coveredLines.has(10)).toBe(true);
      expect(coverage.coveredLines.has(11)).toBe(true);
      expect(coverage.coveredLines.has(12)).toBe(true);
    });

    it("uses oldLines for LEFT side coverage when file is unreviewed", () => {
      const session = makeSession({
        headFiles: [makeFile("src/utils.ts", { reviewed: false })],
      });
      const marks: MarksPayload = {
        base: "b",
        head: "h",
        coverage: {
          "src/utils.ts": {
            oldLines: [10, 12, 99], // 99 is out of range
            newLines: [50, 51, 52],
          },
        },
        staleCount: 0,
      };
      const coverage = getSideCoverage(session, marks, "head", "src/utils.ts", "LEFT", 10, 12);
      expect(coverage.isFileReviewed).toBe(false);
      expect(coverage.totalLines).toBe(3);
      expect(coverage.coveredCount).toBe(2);
      expect(coverage.coveredLines.has(10)).toBe(true);
      expect(coverage.coveredLines.has(11)).toBe(false);
      expect(coverage.coveredLines.has(12)).toBe(true);
      expect(coverage.coveredLines.has(99)).toBe(false);
    });

    it("uses newLines for RIGHT side coverage when file is unreviewed", () => {
      const session = makeSession({
        headFiles: [makeFile("src/utils.ts", { reviewed: false })],
      });
      const marks: MarksPayload = {
        base: "b",
        head: "h",
        coverage: {
          "src/utils.ts": {
            oldLines: [10],
            newLines: [50, 52],
          },
        },
        staleCount: 0,
      };
      const coverage = getSideCoverage(session, marks, "head", "src/utils.ts", "RIGHT", 50, 52);
      expect(coverage.isFileReviewed).toBe(false);
      expect(coverage.totalLines).toBe(3);
      expect(coverage.coveredCount).toBe(2);
      expect(coverage.coveredLines.has(50)).toBe(true);
      expect(coverage.coveredLines.has(51)).toBe(false);
      expect(coverage.coveredLines.has(52)).toBe(true);
    });

    it("resolves coverage under renamed canonical path or oldPath", () => {
      const session = makeSession({
        headFiles: [makeFile("src/new-name.ts", { oldPath: "src/old-name.ts", reviewed: false })],
      });
      const marks: MarksPayload = {
        base: "b",
        head: "h",
        coverage: {
          "src/new-name.ts": {
            oldLines: [1, 2],
            newLines: [10],
          },
        },
        staleCount: 0,
      };
      // Queried by old name:
      const coverage = getSideCoverage(session, marks, "head", "src/old-name.ts", "LEFT", 1, 3);
      expect(coverage.canonicalPath).toBe("src/new-name.ts");
      expect(coverage.coveredCount).toBe(2);
      expect(coverage.coveredLines.has(1)).toBe(true);
      expect(coverage.coveredLines.has(2)).toBe(true);
    });

    it("shrinks line range when startColumn and/or endColumn are present", () => {
      const session = makeSession({
        headFiles: [makeFile("src/utils.ts", { reviewed: false })],
      });
      const marks: MarksPayload = {
        base: "b",
        head: "h",
        coverage: {
          "src/utils.ts": {
            oldLines: [10, 11, 12],
            newLines: [],
          },
        },
        staleCount: 0,
      };
      // startColumn on startLine drops 10; endColumn on endLine drops 12. Only line 11 is in range.
      const coverage = getSideCoverage(
        session,
        marks,
        "head",
        "src/utils.ts",
        "LEFT",
        10,
        12,
        15,
        20,
      );
      expect(coverage.totalLines).toBe(1);
      expect(coverage.coveredCount).toBe(1);
      expect(coverage.coveredLines.has(10)).toBe(false);
      expect(coverage.coveredLines.has(11)).toBe(true);
      expect(coverage.coveredLines.has(12)).toBe(false);
    });
  });

  describe("deriveMoveCoverage", () => {
    it("returns checked state when all lines across both sides are covered", () => {
      const session = makeSession({
        headFiles: [
          makeFile("src/old.ts", { reviewed: false }),
          makeFile("src/new.ts", { reviewed: false }),
        ],
      });
      const marks: MarksPayload = {
        base: "b",
        head: "h",
        coverage: {
          "src/old.ts": { oldLines: [1, 2, 3], newLines: [] },
          "src/new.ts": { oldLines: [], newLines: [20, 21, 22, 23, 24] },
        },
        staleCount: 0,
      };

      const result = deriveMoveCoverage(moveCrossFile, session, marks, "head");
      expect(result.totalLines).toBe(8); // 3 + 5
      expect(result.totalCovered).toBe(8);
      expect(result.state).toBe("checked");
    });

    it("returns partial state when only source or subset of lines is covered", () => {
      const session = makeSession({
        headFiles: [
          makeFile("src/old.ts", { reviewed: false }),
          makeFile("src/new.ts", { reviewed: false }),
        ],
      });
      const marks: MarksPayload = {
        base: "b",
        head: "h",
        coverage: {
          "src/old.ts": { oldLines: [1, 2, 3], newLines: [] },
          "src/new.ts": { oldLines: [], newLines: [] }, // target uncovered
        },
        staleCount: 0,
      };

      const result = deriveMoveCoverage(moveCrossFile, session, marks, "head");
      expect(result.totalLines).toBe(8);
      expect(result.totalCovered).toBe(3);
      expect(result.state).toBe("partial");
    });

    it("returns unchecked state when no lines are covered", () => {
      const session = makeSession({
        headFiles: [
          makeFile("src/old.ts", { reviewed: false }),
          makeFile("src/new.ts", { reviewed: false }),
        ],
      });
      const marks: MarksPayload = {
        base: "b",
        head: "h",
        coverage: {},
        staleCount: 0,
      };

      const result = deriveMoveCoverage(moveCrossFile, session, marks, "head");
      expect(result.totalLines).toBe(8);
      expect(result.totalCovered).toBe(0);
      expect(result.state).toBe("unchecked");
    });

    it("coverage totals match the shrunken range and can reach checked for moves with partial columns", () => {
      const partialMove: CodeMove = {
        id: "move-partial",
        kind: "edited",
        source: { path: "src/old.ts", startLine: 1, endLine: 3, startColumn: 12 }, // drops line 1 -> lines 2..3 (2 lines)
        target: { path: "src/new.ts", startLine: 20, endLine: 24, endColumn: 15 }, // drops line 24 -> lines 20..23 (4 lines)
      };
      const session = makeSession({
        headFiles: [
          makeFile("src/old.ts", { reviewed: false }),
          makeFile("src/new.ts", { reviewed: false }),
        ],
      });
      const marks: MarksPayload = {
        base: "b",
        head: "h",
        coverage: {
          "src/old.ts": { oldLines: [2, 3], newLines: [] }, // line 1 not marked
          "src/new.ts": { oldLines: [], newLines: [20, 21, 22, 23] }, // line 24 not marked
        },
        staleCount: 0,
      };

      const result = deriveMoveCoverage(partialMove, session, marks, "head");
      // Shrunken total is 2 + 4 = 6 lines
      expect(result.totalLines).toBe(6);
      expect(result.totalCovered).toBe(6);
      expect(result.state).toBe("checked");
    });

    it("a group with only some endpoints covered reads as partial, not complete", () => {
      const copyGroupA: CodeMove = {
        id: "m-copy-1",
        kind: "exact",
        source: { path: "src/shared.ts", startLine: 10, endLine: 20 },
        target: { path: "src/destA.ts", startLine: 30, endLine: 40 },
        groupId: "group-1",
        groupSize: 2,
      };
      const copyGroupB: CodeMove = {
        id: "m-copy-2",
        kind: "exact",
        source: { path: "src/shared.ts", startLine: 10, endLine: 20 },
        target: { path: "src/destB.ts", startLine: 50, endLine: 60 },
        groupId: "group-1",
        groupSize: 2,
      };

      const session = makeSession({
        headFiles: [makeFile("src/shared.ts"), makeFile("src/destA.ts"), makeFile("src/destB.ts")],
      });

      // Source and destA are covered, but destB is NOT covered
      const marks: MarksPayload = {
        base: "b",
        head: "h",
        coverage: {
          "src/shared.ts": {
            oldLines: Array.from({ length: 11 }, (_, i) => 10 + i),
            newLines: [],
          },
          "src/destA.ts": {
            oldLines: [],
            newLines: Array.from({ length: 11 }, (_, i) => 30 + i),
          },
          "src/destB.ts": { oldLines: [], newLines: [] },
        },
        staleCount: 0,
      };

      const result = deriveMoveCoverage(copyGroupA, session, marks, "head", [
        copyGroupA,
        copyGroupB,
      ]);
      // Group total lines: 11 (shared) + 11 (destA) + 11 (destB) = 33
      expect(result.totalLines).toBe(33);
      // Covered lines: 11 (shared) + 11 (destA) = 22
      expect(result.totalCovered).toBe(22);
      expect(result.state).toBe("partial");
    });

    it("a group with all endpoints covered reads as checked", () => {
      const copyGroupA: CodeMove = {
        id: "m-copy-1",
        kind: "exact",
        source: { path: "src/shared.ts", startLine: 10, endLine: 20 },
        target: { path: "src/destA.ts", startLine: 30, endLine: 40 },
        groupId: "group-1",
        groupSize: 2,
      };
      const copyGroupB: CodeMove = {
        id: "m-copy-2",
        kind: "exact",
        source: { path: "src/shared.ts", startLine: 10, endLine: 20 },
        target: { path: "src/destB.ts", startLine: 50, endLine: 60 },
        groupId: "group-1",
        groupSize: 2,
      };

      const session = makeSession({
        headFiles: [makeFile("src/shared.ts"), makeFile("src/destA.ts"), makeFile("src/destB.ts")],
      });

      // All endpoints covered
      const marks: MarksPayload = {
        base: "b",
        head: "h",
        coverage: {
          "src/shared.ts": {
            oldLines: Array.from({ length: 11 }, (_, i) => 10 + i),
            newLines: [],
          },
          "src/destA.ts": {
            oldLines: [],
            newLines: Array.from({ length: 11 }, (_, i) => 30 + i),
          },
          "src/destB.ts": {
            oldLines: [],
            newLines: Array.from({ length: 11 }, (_, i) => 50 + i),
          },
        },
        staleCount: 0,
      };

      const result = deriveMoveCoverage(copyGroupA, session, marks, "head", [
        copyGroupA,
        copyGroupB,
      ]);
      expect(result.totalLines).toBe(33);
      expect(result.totalCovered).toBe(33);
      expect(result.state).toBe("checked");
    });

    it("a fan-in consolidation group reflects combined coverage across all sources and target", () => {
      const fanInA: CodeMove = {
        id: "m-fan-in-1",
        kind: "exact",
        source: { path: "src/priority-a.ts", startLine: 3, endLine: 11 }, // 9 lines
        target: { path: "src/priority-shared.ts", startLine: 4, endLine: 12 }, // 9 lines
        groupId: "fan-in-1",
        groupRole: "target",
        groupSize: 2,
      };
      const fanInB: CodeMove = {
        id: "m-fan-in-2",
        kind: "exact",
        source: { path: "src/priority-b.ts", startLine: 7, endLine: 15 }, // 9 lines
        target: { path: "src/priority-shared.ts", startLine: 4, endLine: 12 }, // 9 lines
        groupId: "fan-in-1",
        groupRole: "target",
        groupSize: 2,
      };

      const session = makeSession({
        headFiles: [
          makeFile("src/priority-a.ts"),
          makeFile("src/priority-b.ts"),
          makeFile("src/priority-shared.ts"),
        ],
      });

      // Partial marks: source A and target are covered, but source B is NOT covered
      const partialMarks: MarksPayload = {
        base: "b",
        head: "h",
        coverage: {
          "src/priority-a.ts": {
            oldLines: Array.from({ length: 9 }, (_, i) => 3 + i),
            newLines: [],
          },
          "src/priority-b.ts": { oldLines: [], newLines: [] },
          "src/priority-shared.ts": {
            oldLines: [],
            newLines: Array.from({ length: 9 }, (_, i) => 4 + i),
          },
        },
        staleCount: 0,
      };

      const partialResult = deriveMoveCoverage(fanInA, session, partialMarks, "head", [
        fanInA,
        fanInB,
      ]);
      // Total lines: 9 (source A) + 9 (source B) + 9 (target) = 27
      expect(partialResult.totalLines).toBe(27);
      expect(partialResult.totalCovered).toBe(18);
      expect(partialResult.state).toBe("partial");
      expect(partialResult.sources).toHaveLength(2);
      expect(partialResult.targets).toHaveLength(1);

      // All covered
      const allMarks: MarksPayload = {
        base: "b",
        head: "h",
        coverage: {
          "src/priority-a.ts": {
            oldLines: Array.from({ length: 9 }, (_, i) => 3 + i),
            newLines: [],
          },
          "src/priority-b.ts": {
            oldLines: Array.from({ length: 9 }, (_, i) => 7 + i),
            newLines: [],
          },
          "src/priority-shared.ts": {
            oldLines: [],
            newLines: Array.from({ length: 9 }, (_, i) => 4 + i),
          },
        },
        staleCount: 0,
      };

      const allResult = deriveMoveCoverage(fanInA, session, allMarks, "head", [fanInA, fanInB]);
      expect(allResult.totalLines).toBe(27);
      expect(allResult.totalCovered).toBe(27);
      expect(allResult.state).toBe("checked");
    });
  });

  describe("createBothSidesMarkChanges", () => {
    it("creates atomic batch changes for source LEFT and target RIGHT", () => {
      const coverage = deriveMoveCoverage(moveSameFile, undefined, undefined, "head");
      const changes = createBothSidesMarkChanges(coverage, moveSameFile, true);

      expect(changes).toHaveLength(2);
      expect(changes[0]).toEqual({
        path: "src/utils.ts",
        side: "LEFT",
        start: 10,
        end: 12,
        on: true,
      });
      expect(changes[1]).toEqual({
        path: "src/utils.ts",
        side: "RIGHT",
        start: 50,
        end: 52,
        on: true,
      });
    });

    it("creates unmark batch changes when on is false", () => {
      const coverage = deriveMoveCoverage(moveCrossFile, undefined, undefined, "head");
      const changes = createBothSidesMarkChanges(coverage, moveCrossFile, false);

      expect(changes).toHaveLength(2);
      expect(changes[0]).toEqual({
        path: "src/old.ts",
        side: "LEFT",
        start: 1,
        end: 3,
        on: false,
      });
      expect(changes[1]).toEqual({
        path: "src/new.ts",
        side: "RIGHT",
        start: 20,
        end: 24,
        on: false,
      });
    });

    it("drops partial boundary lines when startColumn or endColumn are present", () => {
      const partialMove: CodeMove = {
        id: "move-partial",
        kind: "edited",
        source: { path: "src/old.ts", startLine: 1, endLine: 3, startColumn: 12 },
        target: { path: "src/new.ts", startLine: 20, endLine: 24, endColumn: 15 },
      };
      const coverage = deriveMoveCoverage(partialMove, undefined, undefined, "head");
      const changes = createBothSidesMarkChanges(coverage, partialMove, true);

      expect(changes).toHaveLength(2);
      expect(changes[0]).toEqual({
        path: "src/old.ts",
        side: "LEFT",
        start: 2, // dropped startLine 1
        end: 3,
        on: true,
      });
      expect(changes[1]).toEqual({
        path: "src/new.ts",
        side: "RIGHT",
        start: 20,
        end: 23, // dropped endLine 24
        on: true,
      });
    });

    it("emits no change for a side when no fully-moved lines remain on that side", () => {
      const oneSidedPartialMove: CodeMove = {
        id: "move-one-side-partial",
        kind: "edited",
        source: { path: "src/old.ts", startLine: 1, endLine: 1, startColumn: 12 }, // only 1 line, which is partial
        target: { path: "src/new.ts", startLine: 20, endLine: 24 }, // whole lines
      };
      const coverage = deriveMoveCoverage(oneSidedPartialMove, undefined, undefined, "head");
      const changes = createBothSidesMarkChanges(coverage, oneSidedPartialMove, true);

      expect(changes).toHaveLength(1);
      expect(changes[0]).toEqual({
        path: "src/new.ts",
        side: "RIGHT",
        start: 20,
        end: 24,
        on: true,
      });
    });

    it("emits no changes when neither side has fully-moved lines remaining", () => {
      const fullyPartialMove: CodeMove = {
        id: "move-fully-partial",
        kind: "edited",
        source: { path: "src/old.ts", startLine: 1, endLine: 1, startColumn: 12 },
        target: { path: "src/new.ts", startLine: 20, endLine: 20, endColumn: 15 },
      };
      const coverage = deriveMoveCoverage(fullyPartialMove, undefined, undefined, "head");
      const changes = createBothSidesMarkChanges(coverage, fullyPartialMove, true);

      expect(changes).toEqual([]);
    });

    it("creates atomic batch changes for fan-in consolidation across all sources and target", () => {
      const fanInA: CodeMove = {
        id: "m-fan-in-1",
        kind: "exact",
        source: { path: "src/priority-a.ts", startLine: 3, endLine: 11 },
        target: { path: "src/priority-shared.ts", startLine: 4, endLine: 12 },
        groupId: "fan-in-1",
        groupRole: "target",
        groupSize: 2,
      };
      const fanInB: CodeMove = {
        id: "m-fan-in-2",
        kind: "exact",
        source: { path: "src/priority-b.ts", startLine: 7, endLine: 15 },
        target: { path: "src/priority-shared.ts", startLine: 4, endLine: 12 },
        groupId: "fan-in-1",
        groupRole: "target",
        groupSize: 2,
      };

      const coverage = deriveMoveCoverage(fanInA, undefined, undefined, "head", [fanInA, fanInB]);
      const changes = createBothSidesMarkChanges(coverage, fanInA, true, [fanInA, fanInB]);

      expect(changes).toHaveLength(3);
      expect(changes).toContainEqual({
        path: "src/priority-a.ts",
        side: "LEFT",
        start: 3,
        end: 11,
        on: true,
      });
      expect(changes).toContainEqual({
        path: "src/priority-b.ts",
        side: "LEFT",
        start: 7,
        end: 15,
        on: true,
      });
      expect(changes).toContainEqual({
        path: "src/priority-shared.ts",
        side: "RIGHT",
        start: 4,
        end: 12,
        on: true,
      });
    });
  });

  describe("markBothSidesReviewed", () => {
    it("calls batchSetMarks with on: true when currently unchecked or partial", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

      const session = makeSession();
      await markBothSidesReviewed({
        move: moveSameFile,
        session,
        marks: undefined,
        scope: "head",
        expectedBase: "base1",
        expectedHead: "head1",
      });

      expect(spy).toHaveBeenCalledWith(
        [
          { path: "src/utils.ts", side: "LEFT", start: 10, end: 12, on: true },
          { path: "src/utils.ts", side: "RIGHT", start: 50, end: 52, on: true },
        ],
        { expectedBase: "base1", expectedHead: "head1" },
      );
      spy.mockRestore();
    });

    it("calls batchSetMarks with on: false when currently checked", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

      const session = makeSession({
        headFiles: [makeFile("src/utils.ts", { reviewed: true })],
      });
      await markBothSidesReviewed({
        move: moveSameFile,
        session,
        marks: undefined,
        scope: "head",
      });

      expect(spy).toHaveBeenCalledWith(
        [
          { path: "src/utils.ts", side: "LEFT", start: 10, end: 12, on: false },
          { path: "src/utils.ts", side: "RIGHT", start: 50, end: 52, on: false },
        ],
        { expectedBase: undefined, expectedHead: undefined },
      );
      spy.mockRestore();
    });

    it("marking reviewed from the source marks source and BOTH destinations in one batch", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

      const copyMoveA: CodeMove = {
        id: "m-copy-1",
        kind: "exact",
        source: { path: "src/shared.ts", startLine: 10, endLine: 20 },
        target: { path: "src/destA.ts", startLine: 30, endLine: 40 },
        groupId: "cg-1",
        groupSize: 2,
      };
      const copyMoveB: CodeMove = {
        id: "m-copy-2",
        kind: "exact",
        source: { path: "src/shared.ts", startLine: 10, endLine: 20 },
        target: { path: "src/destB.ts", startLine: 50, endLine: 60 },
        groupId: "cg-1",
        groupSize: 2,
      };

      const session = makeSession({
        headFiles: [makeFile("src/shared.ts"), makeFile("src/destA.ts"), makeFile("src/destB.ts")],
      });

      // Mark initiated from source (moveA)
      await markBothSidesReviewed({
        move: copyMoveA,
        session,
        marks: undefined,
        scope: "head",
        expectedBase: "b1",
        expectedHead: "h1",
        allMoves: [copyMoveA, copyMoveB],
      });

      expect(spy).toHaveBeenCalledWith(
        [
          { path: "src/shared.ts", side: "LEFT", start: 10, end: 20, on: true },
          { path: "src/destA.ts", side: "RIGHT", start: 30, end: 40, on: true },
          { path: "src/destB.ts", side: "RIGHT", start: 50, end: 60, on: true },
        ],
        { expectedBase: "b1", expectedHead: "h1" },
      );
      spy.mockRestore();
    });

    it("marking reviewed from one destination also marks the source and the OTHER destination", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

      const copyMoveA: CodeMove = {
        id: "m-copy-1",
        kind: "exact",
        source: { path: "src/shared.ts", startLine: 10, endLine: 20 },
        target: { path: "src/destA.ts", startLine: 30, endLine: 40 },
        groupId: "cg-1",
        groupSize: 2,
      };
      const copyMoveB: CodeMove = {
        id: "m-copy-2",
        kind: "exact",
        source: { path: "src/shared.ts", startLine: 10, endLine: 20 },
        target: { path: "src/destB.ts", startLine: 50, endLine: 60 },
        groupId: "cg-1",
        groupSize: 2,
      };

      const session = makeSession({
        headFiles: [makeFile("src/shared.ts"), makeFile("src/destA.ts"), makeFile("src/destB.ts")],
      });

      // Mark initiated from destination B (moveB)
      await markBothSidesReviewed({
        move: copyMoveB,
        session,
        marks: undefined,
        scope: "head",
        expectedBase: "b1",
        expectedHead: "h1",
        allMoves: [copyMoveA, copyMoveB],
      });

      expect(spy).toHaveBeenCalledWith(
        [
          { path: "src/shared.ts", side: "LEFT", start: 10, end: 20, on: true },
          { path: "src/destA.ts", side: "RIGHT", start: 30, end: 40, on: true },
          { path: "src/destB.ts", side: "RIGHT", start: 50, end: 60, on: true },
        ],
        { expectedBase: "b1", expectedHead: "h1" },
      );
      spy.mockRestore();
    });

    it("marking reviewed for fan-in consolidation marks all sources and the target in one batch", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

      const fanInA: CodeMove = {
        id: "m-fan-in-1",
        kind: "exact",
        source: { path: "src/priority-a.ts", startLine: 3, endLine: 11 },
        target: { path: "src/priority-shared.ts", startLine: 4, endLine: 12 },
        groupId: "fan-in-1",
        groupRole: "target",
        groupSize: 2,
      };
      const fanInB: CodeMove = {
        id: "m-fan-in-2",
        kind: "exact",
        source: { path: "src/priority-b.ts", startLine: 7, endLine: 15 },
        target: { path: "src/priority-shared.ts", startLine: 4, endLine: 12 },
        groupId: "fan-in-1",
        groupRole: "target",
        groupSize: 2,
      };

      const session = makeSession({
        headFiles: [
          makeFile("src/priority-a.ts"),
          makeFile("src/priority-b.ts"),
          makeFile("src/priority-shared.ts"),
        ],
      });

      // Mark initiated from target
      await markBothSidesReviewed({
        move: fanInA,
        session,
        marks: undefined,
        scope: "head",
        expectedBase: "b1",
        expectedHead: "h1",
        allMoves: [fanInA, fanInB],
      });

      expect(spy).toHaveBeenCalledWith(
        expect.arrayContaining([
          { path: "src/priority-a.ts", side: "LEFT", start: 3, end: 11, on: true },
          { path: "src/priority-b.ts", side: "LEFT", start: 7, end: 15, on: true },
          { path: "src/priority-shared.ts", side: "RIGHT", start: 4, end: 12, on: true },
        ]),
        { expectedBase: "b1", expectedHead: "h1" },
      );
      expect(spy.mock.calls[0]![0]).toHaveLength(3);
      spy.mockRestore();
    });

    it("does not call batchSetMarks and returns undefined when move is entirely partial", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      const fullyPartialMove: CodeMove = {
        id: "move-fully-partial",
        kind: "edited",
        source: { path: "src/old.ts", startLine: 1, endLine: 1, startColumn: 12 },
        target: { path: "src/new.ts", startLine: 20, endLine: 20, endColumn: 15 },
      };
      const session = makeSession({
        headFiles: [makeFile("src/old.ts"), makeFile("src/new.ts")],
      });

      const result = await markBothSidesReviewed({
        move: fullyPartialMove,
        session,
        marks: undefined,
        scope: "head",
      });

      expect(spy).not.toHaveBeenCalled();
      expect(result).toBeUndefined();
      spy.mockRestore();
    });
  });

  describe("toggleMoveSideLineMark", () => {
    it("marks single line on one side without touching the other side", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

      await toggleMoveSideLineMark({
        path: "src/utils.ts",
        side: "LEFT",
        line: 11,
        shiftKey: false,
        anchorLine: null,
        isCovered: false,
        expectedBase: "b1",
        expectedHead: "h1",
      });

      expect(spy).toHaveBeenCalledWith(
        [{ path: "src/utils.ts", side: "LEFT", start: 11, end: 11, on: true }],
        { expectedBase: "b1", expectedHead: "h1" },
      );
      spy.mockRestore();
    });

    it("marks range when shiftKey is true and anchorLine is provided", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

      await toggleMoveSideLineMark({
        path: "src/new.ts",
        side: "RIGHT",
        line: 24,
        shiftKey: true,
        anchorLine: 21,
        isCovered: false,
      });

      expect(spy).toHaveBeenCalledWith(
        [{ path: "src/new.ts", side: "RIGHT", start: 21, end: 24, on: true }],
        { expectedBase: undefined, expectedHead: undefined },
      );
      spy.mockRestore();
    });

    it("unmarks line when isCovered is true", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

      await toggleMoveSideLineMark({
        path: "src/utils.ts",
        side: "RIGHT",
        line: 50,
        shiftKey: false,
        anchorLine: null,
        isCovered: true,
      });

      expect(spy).toHaveBeenCalledWith(
        [{ path: "src/utils.ts", side: "RIGHT", start: 50, end: 50, on: false }],
        { expectedBase: undefined, expectedHead: undefined },
      );
      spy.mockRestore();
    });
  });
});
