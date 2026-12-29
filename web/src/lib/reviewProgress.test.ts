import { describe, expect, it, vi } from "vitest";
import type { DiffHunk, DiffLine, MarksPayload } from "@purr/api-types";
import * as diff from "./diff.ts";

import {
  NO_COVERAGE,
  countsForReview,
  effectiveCoverage,
  fileCoverage,
  hunkProgress,
  isLineCovered,
  isReviewLine,
  lineTargets,
  progressLabel,
  reviewWrite,
  rowOrder,
  symbolProgress,
  targetKeys,
  toggleOn,
} from "./reviewProgress.ts";

const add = (n: number): DiffLine => ({ type: "add", oldNumber: null, newNumber: n, text: "+" });
const del = (n: number): DiffLine => ({ type: "del", oldNumber: n, newNumber: null, text: "-" });
const ctx = (o: number, n: number): DiffLine => ({
  type: "context",
  oldNumber: o,
  newNumber: n,
  text: " ",
});
const hunk = (lines: DiffLine[]): DiffHunk => ({ header: "", oldStart: 1, newStart: 1, lines });
const marks = (coverage: MarksPayload["coverage"]): MarksPayload => ({
  base: "B",
  head: "H",
  coverage,
  stamp: { epoch: 1, revision: 1 },
  identity: "m-id",
  complete: true,
  mode: "shown",
});
const revs = { left: "B", right: "H" };

describe("isReviewLine", () => {
  it("is an add or del with its side's number", () => {
    expect(isReviewLine(add(1))).toBe(true);
    expect(isReviewLine(del(1))).toBe(true);
    expect(isReviewLine(ctx(1, 1))).toBe(false);
    expect(isReviewLine(null)).toBe(false);
    expect(isReviewLine({ ...add(1), elsewhere: "s2" })).toBe(false);
  });
});

/** A payload missing `coverage`, as a stale fixture or a partial answer can be. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double for a malformed payload
const noCoverage = { base: "B", head: "H" } as MarksPayload;

describe("fileCoverage: the precedence every reader shares", () => {
  it("takes the marks' own lines over the file's reviewed flag", () => {
    // A reviewed file whose marks list it reads what the marks say, not "all".
    expect(
      fileCoverage(marks({ "a.ts": { newLines: [2], oldLines: [] } }), ["a.ts"], true),
    ).toEqual({ kind: "lines", lines: { newLines: [2], oldLines: [] } });
  });

  it("counts every line for a reviewed file the marks do not list, under any of its names", () => {
    expect(fileCoverage(marks({}), ["a.ts"], true)).toEqual({ kind: "all" });
    expect(
      fileCoverage(
        marks({ "old.ts": { newLines: [], oldLines: [4] } }),
        ["new.ts", "old.ts"],
        true,
      ),
    ).toEqual({ kind: "lines", lines: { newLines: [], oldLines: [4] } });
  });

  it("is nothing for an unreviewed, unlisted file, and tolerates a payload without coverage", () => {
    expect(fileCoverage(marks({}), ["a.ts"], false)).toEqual({
      kind: "lines",
      lines: { newLines: [], oldLines: [] },
    });
    expect(fileCoverage(noCoverage, ["a.ts"], true)).toEqual({
      kind: "all",
    });
  });
});

describe("effectiveCoverage", () => {
  const hunks = [hunk([del(1), add(1), add(2), ctx(2, 3)])];

  it("is mismatch while the marks are for other revisions", () => {
    expect(
      effectiveCoverage({
        revs: { left: "X", right: "H" },
        marks: marks({}),
        fileReviewed: true,
        path: "a.ts",
        hunks,
      }),
    ).toEqual({ state: "mismatch" });
  });

  it("materializes a reviewed file's every line to review from its rows", () => {
    const own = effectiveCoverage({
      revs,
      marks: marks({}),
      fileReviewed: true,
      path: "a.ts",
      hunks,
    });
    expect(
      own.state === "ready" && [[...own.coverage.coveredNew], [...own.coverage.coveredOld]],
    ).toEqual([[1, 2], [1]]);
  });
});

describe("effectiveCoverage keeps its answer", () => {
  it("while the file's own coverage and rows are the same objects", () => {
    // A write to another file replaces the marks payload, not this file's
    // entry: every row keeps the same coverage and re-renders none.
    const own = { newLines: [1], oldLines: [] };
    const hunks = [hunk([add(1)])];
    const read = (m: MarksPayload) =>
      effectiveCoverage({ revs, marks: m, fileReviewed: false, path: "a.ts", hunks });
    const before = read(marks({ "a.ts": own, "b.ts": { newLines: [], oldLines: [] } }));
    const after = read(marks({ "a.ts": own, "b.ts": { newLines: [7], oldLines: [] } }));
    expect(after).toBe(before);
    const reviewed = (m: MarksPayload) =>
      effectiveCoverage({ revs, marks: m, fileReviewed: true, path: "a.ts", hunks });
    expect(reviewed(marks({ "b.ts": own }))).toBe(reviewed(marks({})));
  });
});

describe("hunkProgress and isLineCovered", () => {
  it("counts lines to review, each by its own side", () => {
    const coverage = { coveredNew: new Set([1]), coveredOld: new Set([1]) };
    expect(isLineCovered(ctx(1, 1), coverage)).toBe(false);
    expect(hunkProgress(hunk([del(1), add(1), add(2), ctx(2, 3)]), coverage)).toEqual({
      changed: 3,
      left: 1,
    });
  });
});

describe("symbolProgress", () => {
  const sym = {
    changedOld: [[10, 12]] as Array<[number, number]>,
    changedNew: [
      [20, 21],
      [25, 25],
    ] as Array<[number, number]>,
  };

  it("counts changed and unreviewed lines across changedOld and changedNew against Coverage or fileCoverage", () => {
    expect(symbolProgress(sym, NO_COVERAGE)).toEqual({ changed: 6, left: 6 });
    expect(
      symbolProgress(sym, {
        coveredOld: new Set([10, 12]),
        coveredNew: new Set([20, 25]),
      }),
    ).toEqual({ changed: 6, left: 2 });
    expect(
      symbolProgress(
        sym,
        fileCoverage(marks({ "a.ts": { oldLines: [11], newLines: [20, 21] } }), ["a.ts"], false),
      ),
    ).toEqual({ changed: 6, left: 3 });
    expect(symbolProgress(sym, { kind: "all" })).toEqual({ changed: 6, left: 0 });
  });
});

describe("toggleOn: one toggle rule", () => {
  it("marks unless every line is covered", () => {
    expect(toggleOn(0, 3)).toBe(true);
    expect(toggleOn(2, 3)).toBe(true);
    expect(toggleOn(3, 3)).toBe(false);
    expect(toggleOn(0, 0)).toBe(true);
  });
});

describe("reviewWrite", () => {
  it("spans a hunk from its first to last line to review per side, context included", () => {
    // Line 2 is context here (whitespace hidden), but a span over it still
    // reviews whatever the server changed there, as hunk marks always have.
    const rows = [del(1), add(1), ctx(2, 2), del(3), add(3)];
    expect(reviewWrite("a.ts", rows, { coverage: NO_COVERAGE })).toEqual({
      on: true,
      changes: [
        { path: "a.ts", side: "RIGHT", start: 1, end: 3, on: true },
        { path: "a.ts", side: "LEFT", start: 1, end: 3, on: true },
      ],
    });
  });

  it("unmarks when every line to review is covered", () => {
    const covered = { coveredNew: new Set([1, 3]), coveredOld: new Set([1, 3]) };
    expect(reviewWrite("a.ts", [del(1), add(1), del(3), add(3)], { coverage: covered }).on).toBe(
      false,
    );
  });

  it("spans a selection's bounds on its side, with an explicit intent", () => {
    expect(
      reviewWrite("a.ts", [add(5), ctx(4, 6)], { intent: false }, { RIGHT: { start: 4, end: 8 } })
        .changes,
    ).toEqual([{ path: "a.ts", side: "RIGHT", start: 4, end: 8, on: false }]);
  });

  it("writes a span for each stretch between rows of another stop, over the context in it", () => {
    const other = (line: DiffLine): DiffLine => ({ ...line, elsewhere: "s2" });
    // Line 2 may have changed in whitespace only, as in a hunk of one stop.
    const rows = [
      del(1),
      add(1),
      ctx(2, 2),
      del(3),
      add(3),
      other(del(4)),
      other(add(4)),
      other(add(5)),
      add(6),
      ctx(5, 7),
      add(8),
    ];
    expect(reviewWrite("a.ts", rows, { coverage: NO_COVERAGE }).changes).toEqual([
      { path: "a.ts", side: "RIGHT", start: 1, end: 3, on: true },
      { path: "a.ts", side: "RIGHT", start: 6, end: 8, on: true },
      { path: "a.ts", side: "LEFT", start: 1, end: 3, on: true },
    ]);
  });

  it("leaves another stop's rows out of a selection's bounds, and its lines out of the toggle", () => {
    const other: DiffLine = { ...add(6), elsewhere: "s2" };
    const covered = { coveredNew: new Set([5, 7]), coveredOld: new Set<number>() };
    expect(
      reviewWrite(
        "a.ts",
        [add(5), other, add(7)],
        { coverage: covered },
        { RIGHT: { start: 5, end: 7 } },
      ),
    ).toEqual({
      on: false,
      changes: [
        { path: "a.ts", side: "RIGHT", start: 5, end: 5, on: false },
        { path: "a.ts", side: "RIGHT", start: 7, end: 7, on: false },
      ],
    });
    expect(
      reviewWrite("a.ts", [other], { intent: true }, { RIGHT: { start: 6, end: 6 } }).changes,
    ).toEqual([]);
  });

  it("writes nothing for rows with no line to review", () => {
    expect(reviewWrite("a.ts", [ctx(1, 1)], { coverage: NO_COVERAGE }).changes).toEqual([]);
  });
});

describe("lineTargets", () => {
  const file = { hunks: [hunk([del(1), del(2), add(1), add(2)])] };

  it("unified: the displayed order, deletions before additions", () => {
    expect(lineTargets(file, NO_COVERAGE, "unified")).toEqual([
      { side: "LEFT", line: 1 },
      { side: "LEFT", line: 2 },
      { side: "RIGHT", line: 1 },
      { side: "RIGHT", line: 2 },
    ]);
  });

  it("split: row by row, LEFT before RIGHT", () => {
    expect(lineTargets(file, NO_COVERAGE, "split")).toEqual([
      { side: "LEFT", line: 1 },
      { side: "RIGHT", line: 1 },
      { side: "LEFT", line: 2 },
      { side: "RIGHT", line: 2 },
    ]);
  });

  it("skips covered lines", () => {
    expect(
      lineTargets(file, { coveredNew: new Set([1, 2]), coveredOld: new Set([1]) }, "unified"),
    ).toEqual([{ side: "LEFT", line: 2 }]);
  });

  it("resolves targets in effective view for a one-sided file in split view", () => {
    const added = { hunks: [hunk([add(1), add(2)])] };
    expect(lineTargets(added, NO_COVERAGE, "split")).toEqual([
      { side: "RIGHT", line: 1 },
      { side: "RIGHT", line: 2 },
    ]);
    const removed = { hunks: [hunk([del(1), del(2)])] };
    expect(lineTargets(removed, NO_COVERAGE, "split")).toEqual([
      { side: "LEFT", line: 1 },
      { side: "LEFT", line: 2 },
    ]);
  });
});

describe("progressLabel", () => {
  it("counts what is left, capped at 999+", () => {
    expect(progressLabel(3)).toBe("3 left");
    expect(progressLabel(999)).toBe("999 left");
    expect(progressLabel(1000)).toBe("999+ left");
  });
});

describe("rowOrder", () => {
  const file = { hunks: [hunk([ctx(1, 1), del(2), add(2), ctx(3, 3)])] };

  it("unified: every row in order, context rows by their new number", () => {
    expect(rowOrder(file, "unified")).toEqual(["RIGHT:1", "LEFT:2", "RIGHT:2", "RIGHT:3"]);
  });

  it("split: each pair's LEFT row then its RIGHT row, context pairs included", () => {
    expect(rowOrder(file, "split")).toEqual([
      "LEFT:1",
      "RIGHT:1",
      "LEFT:2",
      "RIGHT:2",
      "LEFT:3",
      "RIGHT:3",
    ]);
  });

  it("holds every target key, in the same order", () => {
    const rows = rowOrder(file, "split");
    const targets = targetKeys(file, NO_COVERAGE, "split");
    expect(targets).toEqual(["LEFT:2", "RIGHT:2"]);
    expect(targets.map((k) => rows.indexOf(k))).toEqual([2, 3]);
  });

  it("resolves row order in effective view for a one-sided file in split view", () => {
    const spy = vi.spyOn(diff, "splitPairs");
    const added = { hunks: [hunk([add(1), add(2)])] };
    expect(rowOrder(added, "split")).toEqual(["RIGHT:1", "RIGHT:2"]);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    const removed = { hunks: [hunk([del(1), del(2)])] };
    expect(rowOrder(removed, "split")).toEqual(["LEFT:1", "LEFT:2"]);
  });
});

describe("countsForReview", () => {
  it("is true unless file.nothingToReview is true", () => {
    expect(countsForReview({})).toBe(true);
    expect(countsForReview({ nothingToReview: undefined })).toBe(true);
    expect(countsForReview({ nothingToReview: true })).toBe(false);
  });
});
