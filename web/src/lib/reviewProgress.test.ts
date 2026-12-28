import { describe, expect, it, vi } from "vitest";
import type { DiffHunk, DiffLine, MarksPayload, RemovalItem } from "@purr/api-types";
import * as diff from "./diff.ts";
import { placeRemovals, spotKey, type ShownSpot } from "./removals.ts";

import {
  NO_COVERAGE,
  countsForReview,
  effectiveCoverage,
  isWhollyReviewed,
  fileCoverage,
  hunkProgress,
  isLineCovered,
  isReviewLine,
  lineTargets,
  progressLabel,
  removalRows,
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

describe("isWhollyReviewed", () => {
  const reviewed = { reviewed: true };
  it("takes a verdict given with whitespace hidden for rows that hide it alone", () => {
    const holds = (counted?: "shown" | "hidden", shown?: "shown" | "hidden"): boolean =>
      isWhollyReviewed(reviewed, { mode: counted }, shown && { mode: shown });
    expect(holds("hidden", "hidden")).toBe(true);
    expect(holds("hidden", "shown")).toBe(false);
    // Which rows it is for is not known without the marks.
    expect(holds("hidden")).toBe(false);
    // With whitespace shown it was given of every line there is.
    expect(holds("shown", "shown")).toBe(true);
    expect(holds("shown", "hidden")).toBe(true);
    expect(holds("shown")).toBe(true);
    expect(holds(undefined, "shown")).toBe(true);
  });

  it("is never so of a file that is not reviewed, or not there", () => {
    expect(isWhollyReviewed({ reviewed: false }, { mode: "shown" }, undefined)).toBe(false);
    expect(isWhollyReviewed(null, undefined, undefined)).toBe(false);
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
      removed: 0,
      restored: 0,
    });
  });

  it("counts apart what is left of the removals that belong to the hunk", () => {
    const place = {
      key: "RIGHT:1",
      above: null,
      headLine: 1,
      owner: null,
      look: [],
      onChanged: false,
      done: [],
    };
    const item = (id: string, left: number): RemovalItem => ({
      id,
      version: "v",
      kind: "removed",
      count: 9,
      left,
      done: [],
      firstLine: id,
      placements: [{ ...place, left }],
    });
    const spot: ShownSpot = {
      key: spotKey("f", "RIGHT:1", null),
      fileId: "f",
      form: "removed",
      isCut: false,
      owned: true,
      removals: [item("a", 3), item("b", 4)].map((of) => ({ item: of, place: of.placements[0]! })),
    };
    const all = { coveredNew: new Set([1]), coveredOld: new Set<number>() };
    // Four lines came back, one is reviewed, and two items ask for the same ones.
    const back: ShownSpot = {
      ...spot,
      form: "back",
      removals: spot.removals.map((removal) => ({
        ...removal,
        place: { ...removal.place, look: [[1, 4]], done: [[2, 2]], left: 3 },
      })),
    };
    expect(hunkProgress(hunk([add(1)]), all, [spot, back])).toEqual({
      changed: 1,
      left: 0,
      removed: 7,
      restored: 3,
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

describe("removalRows", () => {
  type Ref = { side: "LEFT" | "RIGHT"; line: number };
  const gone = (id: string, line: number, owner: Ref | null = null, left = 1): RemovalItem => ({
    id,
    version: "v",
    kind: "removed",
    count: 1,
    left,
    done: [],
    firstLine: id,
    placements: [
      {
        key: `RIGHT:${line}`,
        above: { side: "RIGHT", line },
        headLine: line,
        owner,
        look: [],
        onChanged: false,
        done: [],
        left,
      },
    ],
  });
  const at = (line: number, owner: Ref | null = null): string =>
    spotKey("f", `RIGHT:${line}`, owner);
  // Lines 1 to 8 with 3 changed; then 40 to 41 with 41 added.
  const hunks: DiffHunk[] = [
    hunk([ctx(1, 1), ctx(2, 2), del(3), add(3), ...[4, 5, 6, 7, 8].map((n) => ctx(n, n))]),
    { header: "", oldStart: 40, newStart: 40, lines: [ctx(40, 40), add(41)] },
  ];
  const three: Ref = { side: "RIGHT", line: 3 };
  const rowsWith = (
    items: RemovalItem[],
    {
      view = "unified",
      covered = NO_COVERAGE,
      of = hunks,
    }: {
      view?: "unified" | "split";
      covered?: typeof NO_COVERAGE;
      of?: DiffHunk[];
    } = {},
  ): { rows: string[]; targets: string[] } =>
    removalRows({ hunks: of }, view, placeRemovals(of, "f", items), covered);
  const threeReviewed = { coveredNew: new Set([3]), coveredOld: new Set([3]) };

  it("are where they show: in a hunk, in the gap between two, and after the last", () => {
    const { rows, targets } = rowsWith([gone("in", 7), gone("gap", 20), gone("end", 90)]);
    expect(rows).toEqual([
      "RIGHT:1",
      "RIGHT:2",
      "LEFT:3",
      "RIGHT:3",
      "RIGHT:4",
      "RIGHT:5",
      "RIGHT:6",
      at(7),
      "RIGHT:7",
      "RIGHT:8",
      at(20),
      "RIGHT:40",
      "RIGHT:41",
      at(90),
    ]);
    expect(targets).toEqual(["LEFT:3", "RIGHT:3", at(7), at(20), "RIGHT:41", at(90)]);
  });

  it.each(["unified", "split"] as const)(
    "%s: one beside a line still to review is reached with it, until that line is reviewed",
    (view) => {
      for (const line of [3, 4]) {
        const items = [gone("beside", line, three)];
        const spot = at(line, three);
        expect(rowsWith(items, { view }).targets).toEqual(["LEFT:3", "RIGHT:3", "RIGHT:41"]);
        expect(rowsWith(items, { view, covered: threeReviewed }).targets).toEqual([
          spot,
          "RIGHT:41",
        ]);
      }
    },
  );

  it("one further from it in the same hunk, or that no tick of the hunk covers, is its own stop", () => {
    expect(rowsWith([gone("away", 6, three)]).targets).toContain(at(6, three));
    expect(rowsWith([gone("unowned", 4)]).targets).toContain(at(4));
  });

  it("two at one spot are one stop, and one with nothing left is none", () => {
    expect(rowsWith([gone("a", 7), gone("b", 7)]).targets.filter((key) => key === at(7))).toEqual([
      at(7),
    ]);
    expect(rowsWith([gone("a", 7, null, 0)]).targets).not.toContain(at(7));
  });

  it("what is marked on a changed line adds no row and no stop: the line is one", () => {
    const own = gone("was", 3, three);
    const place = { ...own.placements[0]!, look: [[3, 3]] as [number, number][], onChanged: true };
    const was = { ...own, kind: "rewritten" as const, placements: [place] };
    const plain = rowsWith([]);
    expect(rowsWith([was])).toEqual(plain);
    expect(rowsWith([was], { covered: threeReviewed }).targets).toEqual(["RIGHT:41"]);
  });

  it("a file with no hunks still has them", () => {
    expect(rowsWith([gone("a", 7)], { of: [] })).toEqual({ rows: [at(7)], targets: [at(7)] });
  });
});

describe("countsForReview", () => {
  it("is true unless file.nothingToReview is true", () => {
    expect(countsForReview({})).toBe(true);
    expect(countsForReview({ nothingToReview: undefined })).toBe(true);
    expect(countsForReview({ nothingToReview: true })).toBe(false);
  });
});
