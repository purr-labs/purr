import { describe, expect, it } from "vitest";
import type { DiffHunk, RemovalItem } from "@purr/api-types";

import { followRows as follow, nearestLeft, rowsNow } from "./nearestPlace.ts";
import type { CapturedContext } from "./panels.ts";
import {
  NO_REMOVALS,
  placeRemovals,
  removedLineKey,
  spotKey,
  type FileRemovals,
} from "./removals.ts";

const drawn = (...lines: number[]): DiffHunk[] => [
  {
    header: "",
    oldStart: 1,
    newStart: 1,
    lines: lines.map((line) => ({
      type: "context",
      oldNumber: line + 1000,
      newNumber: line,
      text: "",
    })),
  },
];
const at = (line: number, offsetTop: number, sectionPath: string | null = "a") => ({
  key: `RIGHT:${line}`,
  sectionPath,
  offsetTop,
});
const place = (over: Partial<CapturedContext>): CapturedContext => ({
  focusLine: null,
  focusedOffsetTop: null,
  focusedInView: false,
  focusedSectionPath: null,
  anchors: [],
  ...over,
});

describe("nearestLeft", () => {
  const seen = place({ anchors: [at(23, 70), at(24, 90)] });

  it("is the nearest line to the reader's, at its offset", () => {
    expect(nearestLeft(seen, "a", drawn(18, 19, 20, 74, 75))).toEqual(at(20, 70));
    const focused = place({
      focusLine: "RIGHT:60",
      focusedInView: true,
      focusedOffsetTop: 300,
      anchors: [at(23, 70, null)],
    });
    expect(nearestLeft(focused, "a", drawn(20, 74))).toEqual(at(74, 300, null));
  });

  it("is on the reader's own side, unless that side has no line", () => {
    const left = place({ anchors: [{ key: "LEFT:21", sectionPath: "a", offsetTop: 70 }] });
    expect(nearestLeft(left, "a", drawn(20, 30))?.key).toBe("LEFT:1020");
    const added = drawn(20, 30).map((hunk) => ({
      ...hunk,
      lines: hunk.lines.map((line) => ({ ...line, oldNumber: null })),
    }));
    expect(nearestLeft(left, "a", added)?.key).toBe("RIGHT:20");
  });

  it("is none while something the reader saw is still there", () => {
    expect(nearestLeft(seen, "a", drawn(20, 24, 74))).toBeNull();
    expect(nearestLeft(seen, "b", drawn(20))).toBeNull();
    expect(nearestLeft(seen, "a", [])).toBeNull();
    for (const more of [
      { anchors: [...seen.anchors, at(1, 300, "b")] },
      { nextSection: { path: "b", offsetTop: 90 } },
      { thread: { id: "T", sectionPath: "a", offsetTop: 40 } },
      { sectionOffsetTop: 0 },
      { anchors: [] },
    ]) {
      expect(nearestLeft({ ...seen, ...more }, "a", drawn(20))).toBeNull();
    }
  });
});

describe("followRows", () => {
  type Line = [oldNumber: number | null, newNumber: number | null, text: string];
  const hunk = (oldStart: number, newStart: number, lines: Line[]): DiffHunk => ({
    header: "",
    oldStart,
    newStart,
    lines: lines.map(([oldNumber, newNumber, text]) => ({
      type: oldNumber === null ? "add" : newNumber === null ? "del" : "context",
      oldNumber,
      newNumber,
      text,
    })),
  });
  const followRows = (
    seen: CapturedContext,
    path: string,
    from: readonly DiffHunk[],
    to: readonly DiffHunk[],
    removals: FileRemovals = NO_REMOVALS,
    had: FileRemovals = NO_REMOVALS,
    isPush = from !== to,
  ): CapturedContext =>
    follow(seen, path, rowsNow({ hunks: from, removals: had }, { hunks: to, removals }, isPush));
  const keysOf = (followed: CapturedContext): string[] => followed.anchors.map(({ key }) => key);
  // Line 2 of the head was added, and 11 to 13 after base line 10; the push took line 2 away.
  const before = [
    hunk(1, 1, [
      [1, 1, "a"],
      [null, 2, "gone"],
      [2, 3, "b"],
    ]),
    hunk(9, 10, [
      [9, 10, "i"],
      [10, null, "j"],
      [null, 11, "x"],
      [null, 12, "}"],
      [null, 13, "z"],
      [11, 14, "k"],
    ]),
  ];
  const after = [
    hunk(9, 9, [
      [9, 9, "i"],
      [10, null, "j"],
      [null, 10, "x"],
      [null, 11, "}"],
      [null, 12, "z"],
      [11, 13, "k"],
    ]),
  ];

  it("names the reader's rows as the new head numbers them, each at its offset", () => {
    const seen = place({
      anchors: [
        at(10, 1),
        { key: "LEFT:10", sectionPath: "a", offsetTop: 21 },
        at(12, 61),
        at(14, 101),
      ],
    });
    expect(followRows(seen, "a", before, after).anchors).toEqual([
      at(9, 1),
      { key: "LEFT:10", sectionPath: "a", offsetTop: 21 },
      at(11, 61),
      at(13, 101),
    ]);
  });

  it("leaves out a base line that is gone, too", () => {
    const seen = place({
      anchors: [{ key: "LEFT:2", sectionPath: "a", offsetTop: 1 }, at(10, 21)],
    });
    expect(keysOf(followRows(seen, "a", before, after))).toEqual(["RIGHT:9"]);
  });

  it("leaves out a row that is gone, whatever has its number now", () => {
    const seen = place({ anchors: [at(2, 1), at(3, 21), at(11, 41)] });
    expect(keysOf(followRows(seen, "a", before, after))).toEqual(["RIGHT:10"]);
  });

  it("holds the line in focus first, by the row and not by its number", () => {
    const focused = place({
      focusLine: "RIGHT:14",
      focusedInView: true,
      focusedOffsetTop: 101,
      focusedSectionPath: "a",
      anchors: [at(10, 1), at(14, 101)],
    });
    expect(followRows(focused, "a", before, after)).toEqual({
      ...focused,
      focusLine: "RIGHT:13",
      anchors: [at(9, 1), at(13, 101)],
    });
  });

  it("names the line in focus anew though it is off screen, or no row on screen is left", () => {
    const away = place({
      focusLine: "RIGHT:14",
      focusedOffsetTop: -900,
      focusedSectionPath: "a",
      anchors: [at(10, 1)],
    });
    expect(followRows(away, "a", before, after)).toEqual({
      ...away,
      focusLine: "RIGHT:13",
      anchors: [at(9, 1)],
    });
    const lost = { ...away, anchors: [at(2, 1)] };
    expect(followRows(lost, "a", before, after)).toEqual({ ...lost, focusLine: "RIGHT:13" });
    expect(followRows(away, "b", before, after)).toBe(away);
  });

  it("holds the rows by themselves once the line in focus is gone", () => {
    const gone = place({
      focusLine: "RIGHT:2",
      focusedInView: true,
      focusedOffsetTop: 1,
      focusedSectionPath: "a",
      anchors: [at(2, 1), at(10, 21)],
    });
    expect(followRows(gone, "a", before, after)).toEqual({
      ...gone,
      focusLine: null,
      focusedInView: false,
      anchors: [at(9, 21)],
    });
  });

  it("tells added lines apart by those before and after them, or by a text of their own", () => {
    const run = (...texts: string[]): DiffHunk[] => [
      hunk(5, 5, [[5, 5, "before"], ...texts.map((text, i): Line => [null, 6 + i, text])]),
    ];
    const from = run("top", "}", "one", "}", "two", "end");
    const to = run("top", "new", "}", "two", "}", "one", "end");
    const seen = place({ anchors: [6, 7, 8, 9, 10, 11].map((line) => at(line, line * 20)) });
    // A "}" could be either of two.
    expect(followRows(seen, "a", from, to).anchors).toEqual([
      at(6, 120),
      at(11, 160),
      at(9, 200),
      at(12, 220),
    ]);
  });

  it("tells a line from one put in its place, though nothing was renumbered", () => {
    const run = (text: string): DiffHunk[] => [
      hunk(5, 5, [
        [5, 5, "before"],
        [null, 6, text],
        [6, 7, "after"],
      ]),
    ];
    const now = rowsNow(
      { hunks: run("mine"), removals: NO_REMOVALS },
      { hunks: run("unrelated"), removals: NO_REMOVALS },
      true,
    );
    expect(now("RIGHT:6")).toBeNull();
    expect(now("RIGHT:7")).toEqual({ key: "RIGHT:7", isSame: true });
  });

  it("lets go of a deleted line the push put back", () => {
    const from = hunk(5, 5, [
      [5, 5, "before"],
      [6, null, "x"],
    ]);
    const back = hunk(5, 5, [
      [5, 5, "before"],
      [6, 6, "x"],
    ]);
    const now = rowsNow(
      { hunks: [from], removals: NO_REMOVALS },
      { hunks: [back], removals: NO_REMOVALS },
      true,
    );
    expect(now("LEFT:6")).toBeNull();
    expect(now("LEFT:5")).toEqual({ key: "LEFT:5", isSame: true });
  });

  it("keeps the place as it is when nothing was renumbered, or no row can be followed", () => {
    const seen = place({ anchors: [at(10, 1), at(3, 21)] });
    // More or less of the same head.
    const layout = [NO_REMOVALS, NO_REMOVALS, false] as const;
    expect(followRows(seen, "a", before, [before[1]!], ...layout)).toBe(seen);
    expect(followRows(seen, "a", [before[1]!], before, ...layout)).toBe(seen);
    const lost = place({ anchors: [at(2, 1)] });
    expect(followRows(lost, "a", before, after)).toBe(lost);
    // Another file's rows, in a folder.
    const other = place({ anchors: [at(10, 1, "b")] });
    expect(followRows(other, "a", before, after)).toBe(other);
  });

  it("follows a line of an open removal to where that stands, also before the diff is new", () => {
    const item = (id: string, line: number): RemovalItem => ({
      id,
      version: "v1",
      kind: "removed",
      count: 9,
      left: 9,
      done: [],
      firstLine: "",
      placements: [
        {
          key: `RIGHT:${line}`,
          above: { side: "RIGHT", line },
          headLine: line,
          owner: null,
          look: [],
          onChanged: false,
          done: [],
          left: 9,
        },
      ],
    });
    const line = (id: string, above: number, offsetTop: number) => ({
      key: removedLineKey(id, `RIGHT:${above}`, 4),
      sectionPath: "a",
      offsetTop,
    });
    const seen = place({ anchors: [line("x", 14, 1), line("gone", 14, 21)] });
    for (const hunks of [before, after]) {
      const removals = placeRemovals(hunks, "base:a", [item("other", 9), item("x", 13)]);
      const { anchors } = followRows(seen, "a", before, hunks, removals);
      expect(anchors[0]).toEqual(line("x", 13, 1));
    }
    // Its folded line, too.
    const [had, has] = [
      placeRemovals(before, "base:a", [item("x", 14)]),
      placeRemovals(after, "base:a", [item("other", 9), item("x", 13)]),
    ];
    const folded = (above: number) => ({
      key: spotKey("base:a", `RIGHT:${above}`, null),
      sectionPath: "a",
      offsetTop: 1,
    });
    expect(
      followRows(place({ anchors: [folded(14)] }), "a", before, after, has, had).anchors,
    ).toEqual([folded(13)]);
    const still = placeRemovals(before, "base:a", [item("x", 14), item("gone", 14)]);
    expect(followRows(seen, "a", before, before, still)).toBe(seen);
  });

  it("follows an item with several places by the place, never to another of them", () => {
    const item = (...keys: [side: "LEFT" | "RIGHT", line: number][]): RemovalItem => ({
      id: "x",
      version: "v1",
      kind: "back",
      count: 2,
      left: 2,
      done: [],
      firstLine: "",
      placements: keys.map(([side, line]) => ({
        key: `${side}:${line}`,
        above: { side, line },
        headLine: line,
        owner: null,
        look: [[line, line]],
        onChanged: false,
        done: [],
        left: 1,
      })),
    });
    const folded = (placeKey: string) => ({
      key: spotKey("base:a", placeKey, null, "back"),
      sectionPath: "a",
      offsetTop: 1,
    });
    const two = placeRemovals(before, "base:a", [item(["LEFT", 10], ["RIGHT", 14])]);
    const follows = (key: string, to: DiffHunk[], items: RemovalItem[]): string[] =>
      keysOf(
        followRows(
          place({ anchors: [folded(key), at(10, 21)] }),
          "a",
          before,
          to,
          placeRemovals(to, "base:a", items),
          two,
        ),
      ).filter((row) => row.startsWith("REMOVED:"));
    const moved = [item(["LEFT", 10], ["RIGHT", 13])];
    expect(follows("RIGHT:14", after, moved)).toEqual([folded("RIGHT:13").key]);
    expect(follows("LEFT:10", after, moved)).toEqual([folded("LEFT:10").key]);
    // The other one is reviewed: not a reason to take this one for it.
    expect(follows("RIGHT:14", after, [item(["LEFT", 10])])).toEqual([]);
    expect(follows("LEFT:10", after, [item(["RIGHT", 13])])).toEqual([]);
    // With no push its row's place is held, empty.
    expect(follows("LEFT:10", before, [item(["RIGHT", 14])])).toEqual([folded("LEFT:10").key]);
  });

  it("lets go of a line of a removal that is reviewed with a changed line now", () => {
    const item = (kind: RemovalItem["kind"], onChanged: boolean): RemovalItem => ({
      id: "x",
      version: "v1",
      kind,
      count: 9,
      left: 1,
      done: [],
      firstLine: "",
      placements: [
        {
          key: "RIGHT:11",
          above: { side: "RIGHT", line: 11 },
          headLine: 11,
          owner: null,
          look: [[11, 11]],
          onChanged,
          done: [],
          left: 1,
        },
      ],
    });
    const now = rowsNow(
      { hunks: before, removals: placeRemovals(before, "base:a", [item("removed", false)]) },
      { hunks: before, removals: placeRemovals(before, "base:a", [item("rewritten", true)]) },
      false,
    );
    expect(now(spotKey("base:a", "RIGHT:11", null))).toEqual({ key: "RIGHT:11", isSame: false });
    const line = removedLineKey("x", "RIGHT:11", 4);
    expect(now(line)).toEqual({ key: line, isSame: false });
  });

  it("leaves other files' rows alone, and drops a folded removal's that is gone", () => {
    const seen = place({
      anchors: [
        { key: "REMOVED:base:a@RIGHT:10@none", sectionPath: "a", offsetTop: 1 },
        at(10, 21),
        at(10, 90, "b"),
      ],
    });
    expect(followRows(seen, "a", before, after).anchors).toEqual([at(9, 21), at(10, 90, "b")]);
  });
});
