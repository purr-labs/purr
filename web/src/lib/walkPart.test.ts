import type { DiffHunk, DiffLine, Side } from "@purr/api-types";
import { describe, expect, it } from "vitest";

import { makeWalkthrough, walkFile, walkPart, walkStop } from "../test/walkFixtures.ts";
import { FULL_CONTEXT, isOneSided } from "./diff.ts";
import { ownerOf } from "./walkPath.ts";
import { foldAt, partIn, partOf, shapeIn, stopMarks, type StopCut } from "./walkPart.ts";

/**
 * The rows of a change as git shows it: ` 5` runs of context, `+2`, `-2` runs of changes, from old
 * line and new line `at`.
 */
const hunkOf = (at: number, runs: string[], over: Partial<DiffHunk> = {}): DiffHunk => {
  let [oldNumber, newNumber] = [at, at];
  const lines = runs.flatMap((run): DiffLine[] =>
    Array.from({ length: Number(run.slice(1)) }, (): DiffLine => {
      const text = `${String(oldNumber)} ${String(newNumber)}`;
      if (run.startsWith("+")) {
        return { type: "add", oldNumber: null, newNumber: newNumber++, text };
      }
      if (run.startsWith("-")) {
        return { type: "del", oldNumber: oldNumber++, newNumber: null, text };
      }
      return { type: "context", oldNumber: oldNumber++, newNumber: newNumber++, text };
    }),
  );
  return { header: "in a function", oldStart: at, newStart: at, lines, ...over };
};

/** Two stops that change `a.ts`: `one` its new lines `own`, `two` those of `others`. */
const cutFor = (
  own: [number, number][],
  others: [number, number][],
  over: Partial<StopCut> = {},
): StopCut => ({
  stop: "one",
  ownerOf: ownerOf(
    makeWalkthrough([
      walkPart("p", [
        walkStop("one", [walkFile("a.ts", own)]),
        walkStop("two", [walkFile("a.ts", others)]),
      ]),
    ]),
    "a.ts",
  ),
  opened: [],
  context: 3,
  ...over,
});

/** What a cut shows, a word for each row: `5` context, `+5`, `~5` another stop's, `(2)` folded. */
const shown = (hunks: readonly DiffHunk[]): string[] =>
  hunks.map((hunk) =>
    hunk.elsewhere
      ? `(${String(hunk.elsewhere.lines)})`
      : hunk.lines
          .map((line) => {
            const number = String(line.type === "del" ? line.oldNumber : line.newNumber);
            if (line.elsewhere !== undefined) return `~${number}`;
            return line.type === "add" ? `+${number}` : line.type === "del" ? `-${number}` : number;
          })
          .join(" "),
  );

const keysOf = (hunks: readonly DiffHunk[]): string[] =>
  hunks.flatMap(({ elsewhere }) => (elsewhere ? [elsewhere.key] : []));

describe("what a stop shows of a file", () => {
  it("is the diff itself when all of it is the stop's", () => {
    const hunks = [hunkOf(1, [" 3", "+2", " 3"]), hunkOf(40, [" 3", "+1", " 3"])];
    expect(partOf(hunks, cutFor([[1, 99]], []))).toBe(hunks);
  });

  it("keeps the rows of other stops that are three rows away or closer, and says whose they are", () => {
    const hunk = hunkOf(1, [" 1", "+1", " 2", "+2", " 3"]);
    const [part] = partOf([hunk], cutFor([[2, 2]], [[5, 6]], { context: 12 }));
    expect(shown([part!])).toEqual(["1 +2 3 4 ~5 ~6 7 8 9"]);
    expect(part!.lines[4]!.elsewhere).toBe("two");
    // Its own rows are the diff's objects: a row renders again only when it is another one.
    expect(part!.lines[1]).toBe(hunk.lines[1]);
  });

  it("keeps the last rows of a change that begins near, and folds what is longer", () => {
    const rows = (removed: number): string[] =>
      shown(
        partOf(
          [hunkOf(1, [" 1", "+1", " 1", `-${String(removed)}`, " 1"])],
          cutFor([[2, 2]], [], { context: 12 }),
        ),
      );
    expect(rows(5)).toEqual(["1 +2 3 ~3 ~4 ~5 ~6 ~7 4"]);
    expect(rows(6)).toEqual(["1 +2 3 ~3 ~4", "(4)", "4"]);
  });

  it("folds those further away into one row with their number, with the context that is only theirs", () => {
    const hunk = hunkOf(1, [" 3", "+1", " 6", "+4", " 3"]);
    const cut = partOf([hunk], cutFor([[4, 4]], [[11, 14]]));
    expect(shown(cut)).toEqual(["1 2 3 +4 5 6 7", "(4)"]);
    expect(cut[1]!.elsewhere).toMatchObject({ lines: 4, stops: ["two"], key: "RIGHT:11-14" });
  });

  it("is one row for changes of others that follow one another, over hunks", () => {
    const hunks = [
      hunkOf(1, [" 3", "+1", " 3"]),
      hunkOf(40, [" 3", "+2", " 3"]),
      hunkOf(80, [" 3", "+1", " 3"]),
    ];
    const cut = partOf(
      hunks,
      cutFor(
        [[83, 83]],
        [
          [4, 4],
          [43, 44],
        ],
      ),
    );
    expect(shown(cut)).toEqual(["(3)", "80 81 82 +83 84 85 86"]);
    expect(cut[1]).toBe(hunks[2]);
  });

  it("numbers what comes after a fold by its own first line, and leaves git's words with the first", () => {
    const hunk = hunkOf(1, [" 3", "+1", " 3", "-2", "+9", " 5", "+1", " 3"]);
    const others: [number, number][] = [[8, 16]];
    const cut = partOf(
      [hunk],
      cutFor(
        [
          [4, 4],
          [22, 22],
        ],
        others,
      ),
    );
    expect(shown(cut)).toEqual(["1 2 3 +4 5 6 7", "(11)", "19 20 21 +22 23 24 25"]);
    expect(cut.map(({ header }) => header)).toEqual(["in a function", "", ""]);
    expect(cut[2]).toMatchObject({ oldStart: 11, newStart: 19 });
  });

  it("shows all context when all of the file is asked for, and folds the others in it", () => {
    const hunk = hunkOf(1, [" 10", "+1", " 10", "+1", " 10"]);
    const cut = partOf([hunk], cutFor([[11, 11]], [[22, 22]], { context: FULL_CONTEXT }));
    expect(cut.map(({ lines }) => lines.length)).toEqual([21, 0, 10]);
  });

  it("shows a hunk that has no change, which a thread brought, and does not fold it", () => {
    const thread = hunkOf(20, [" 7"], { synthetic: true });
    const cut = partOf([hunkOf(1, [" 3", "+1", " 3"]), thread], cutFor([[90, 90]], [[4, 4]]));
    expect(shown(cut)).toEqual(["(1)", "20 21 22 23 24 25 26"]);
    expect(cut[1]).toBe(thread);
  });

  it("shows what was opened, still as another stop's, at every context", () => {
    const own: [number, number][] = [[4, 4]];
    const others: [number, number][] = [
      [11, 14],
      [30, 30],
    ];
    const narrow = [hunkOf(1, [" 3", "+1", " 6", "+4", " 3"]), hunkOf(27, [" 3", "+1", " 3"])];
    const [key] = keysOf(partOf([narrow[0]!], cutFor(own, others)));
    expect(shown(partOf(narrow, cutFor(own, others, { opened: [key!] })))).toEqual([
      "1 2 3 +4 5 6 7 8 9 10 ~11 ~12 ~13 ~14 15 16 17",
      "(1)",
    ]);
    const full = [hunkOf(1, [" 3", "+1", " 6", "+4", " 15", "+1", " 3"])];
    const cut = partOf(full, cutFor(own, others, { opened: [key!], context: FULL_CONTEXT }));
    expect(shown(cut)[0]).toContain("~11 ~12 ~13 ~14 15");
    expect(shown(cut)[1]).toBe("(1)");
  });

  it("shows another stop's change as one inside a symbol the reader expanded", () => {
    const hunk = hunkOf(1, [" 3", "+1", " 8", "-1", "+1", " 5", "+1", " 3"]);
    const others: [number, number][] = [
      [13, 13],
      [19, 19],
    ];
    const cut = partOf([hunk], cutFor([[4, 4]], others, { expanded: [{ start: 1, end: 16 }] }));
    expect(shown(cut)).toEqual(["1 2 3 +4 5 6 7 8 9 10 11 12 ~12 ~13 14 15 16", "(1)"]);
  });

  it("has something to open in every fold, also beside a symbol the reader expanded", () => {
    const hunk = hunkOf(1, [" 3", "+1", " 6", "+1", " 3"]);
    const cut = cutFor([[4, 4]], [[11, 11]], { expanded: [{ start: 9, end: 10 }] });
    let opened: string[] = [];
    let rows = shown(partOf([hunk], cut));
    expect(rows).toEqual(["1 2 3 +4 5 6 7 8 9 10", "(1)"]);
    for (;;) {
      const [key] = keysOf(partOf([hunk], { ...cut, opened }));
      if (key === undefined) break;
      expect(key).not.toBe("");
      opened = [...opened, key];
      const after = shown(partOf([hunk], { ...cut, opened }));
      expect(after).not.toEqual(rows);
      rows = after;
    }
    expect(rows).toEqual(["1 2 3 +4 5 6 7 8 9 10 ~11 12 13 14"]);
  });

  it("is one-sided only when the whole file is", () => {
    const file = {
      path: "a.ts",
      hunks: partOf([hunkOf(1, ["-9", "+9"], { oldStart: 1 })], cutFor([[9, 9]], [[1, 8]])),
    };
    expect(shown(file.hunks)).toEqual(["(14)", "~6 ~7 ~8 +9"]);
    expect(isOneSided(file)).toBeNull();
    const added = partOf([hunkOf(1, ["+9"])], cutFor([[9, 9]], [[1, 8]]));
    expect(isOneSided({ path: "a.ts", hunks: added })).toBe("added");
  });

  it("finds the fold a line is in", () => {
    const cut = partOf([hunkOf(1, [" 3", "+1", " 6", "+4", " 3"])], cutFor([[4, 4]], [[11, 14]]));
    const at = (side: Side, line: number): string | null => foldAt(cut, side, line);
    expect(at("RIGHT", 12)).toBe("RIGHT:11-14");
    expect(at("RIGHT", 4)).toBeNull();
    expect(at("LEFT", 200)).toBeNull();
  });
});

describe("a stop's part of a file two stops share", () => {
  const walk = makeWalkthrough([
    walkPart("p", [
      walkStop("one", [
        walkFile(
          "a.ts",
          [
            [4, 5],
            [9, 9],
            [20, 21],
          ],
          [[4, 4]],
        ),
        walkFile("whole.ts", [[1, 2]]),
      ]),
      walkStop("two", [walkFile("a.ts", [[12, 14]])]),
    ]),
  ]);
  const at = { walk, stop: walk.parts[0]!.stops[0]! };

  it("is marked by spans over the lines between its own, but not over another stop's", () => {
    expect(stopMarks(at, "a.ts", true)).toEqual([
      { path: "a.ts", side: "RIGHT", start: 4, end: 11, on: true },
      { path: "a.ts", side: "RIGHT", start: 15, end: 21, on: true },
      { path: "a.ts", side: "LEFT", start: 4, end: 4, on: true },
    ]);
  });

  it("is the same array for the same question, and another once something is opened", () => {
    const hunks = [hunkOf(1, [" 3", "+2", " 6", "+3", " 3"])];
    const closed = partIn(at, "a.ts", hunks, { opened: [], context: 3 });
    expect(partIn(at, "a.ts", hunks, { opened: [], context: 3 })).toBe(closed);
    const [key] = keysOf(closed);
    const open = partIn(at, "a.ts", hunks, { opened: [key!], context: 3 });
    expect(shown(closed)).toEqual(["1 2 3 +4 +5 6 7 8", "(3)"]);
    expect(shown(open)).toEqual(["1 2 3 +4 +5 6 7 8 9 10 11 ~12 ~13 ~14 15 16 17"]);
    expect(partIn(at, "whole.ts", hunks, { opened: [], context: 3 })).toBe(hunks);
  });

  it("has the shape of the changes it has lines in", () => {
    const shape = { path: "a.ts", regions: [4, 1, 4, 2, 10, 0, 12, 3, 16, 0, 20, 2], lengths: [] };
    expect(shapeIn(at, "a.ts", shape).regions).toEqual([4, 1, 4, 2, 16, 0, 20, 2]);
    expect(shapeIn(at, "whole.ts", shape)).toBe(shape);
  });
});
