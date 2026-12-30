// The table of where a big change went: each changed line counted once, and none of it when it
// would say no more than the list of files does.
import assert from "node:assert/strict";
import { test } from "node:test";

import type {
  CodeMove,
  LineRange,
  MoveLocation,
  WalkStop,
  WalkStopKind,
  Walkthrough,
} from "@purr/api-types";
import type { DiffFileInput } from "../src/marks.ts";
import { MOST } from "../src/walkthrough/pictures.ts";
import { whereItWent } from "../src/walkthrough/whereItWent.ts";

/** A file with this many lines removed, and this many added, from line 1 of each side. */
const fileOf = (path: string, removed: number, added: number, oldPath = path): DiffFileInput => {
  const numbers = (count: number): number[] => Array.from({ length: count }, (_, nth) => nth + 1);
  return {
    oldPath,
    path,
    displayPath: path,
    oldBlob: "old",
    newBlob: "new",
    status: oldPath === path ? "modified" : "renamed",
    binary: false,
    hunks: [
      {
        header: "",
        oldStart: 1,
        newStart: 1,
        lines: [
          ...numbers(removed).map((line) => ({
            type: "del" as const,
            oldNumber: line,
            newNumber: null,
            text: "was",
          })),
          ...numbers(added).map((line) => ({
            type: "add" as const,
            oldNumber: null,
            newNumber: line,
            text: "is",
          })),
        ],
      },
    ],
    additions: added,
    deletions: removed,
  };
};

const small = (count: number): DiffFileInput[] =>
  Array.from({ length: count }, (_, nth) => fileOf(`small-${String(nth)}.ts`, 0, 1));

const range = (start: number, end: number): LineRange[] => (end < start ? [] : [{ start, end }]);

/** A stop with all of `files`. */
const stopOf = (
  kind: WalkStopKind,
  title: string,
  files: readonly DiffFileInput[],
  places?: number,
): WalkStop => ({
  id: title,
  kind,
  title,
  files: files.map(({ displayPath, additions, deletions }) => ({
    path: displayPath ?? "",
    lines: { before: range(1, deletions), after: range(1, additions) },
  })),
  ...(places === undefined ? {} : { places }),
});

const walkOf = (...stops: WalkStop[]): Pick<Walkthrough, "parts" | "last"> => ({
  parts: [
    {
      id: "part-1",
      title: "",
      problem: "",
      pictures: [],
      stops: stops.filter(({ kind }) => kind !== "rest"),
    },
  ],
  last: stops.filter(({ kind }) => kind === "rest"),
});

const lines = (path: string, startLine: number, endLine: number): MoveLocation => ({
  path,
  startLine,
  endLine,
});
const moveOf = (
  source: MoveLocation,
  target: MoveLocation,
  kind: CodeMove["kind"] = "exact",
): CodeMove => ({ id: `${source.path} ${target.path}`, source, target, kind });

const drawnOf = (picture: ReturnType<typeof whereItWent>) => {
  assert.equal(picture?.drawing.kind, "table");
  return picture.drawing;
};
/** Its rows as they read. */
const rowsOf = (picture: ReturnType<typeof whereItWent>): string[] =>
  drawnOf(picture).rows.map((row) => row.map(({ text }) => text).join(" | "));

const [lock, bundle] = [fileOf("bun.lock", 30, 30), fileOf("vendor/lib.js", 0, 40)];
const setAside = walkOf(
  stopOf("rest", "Lockfiles", [lock]),
  stopOf("rest", "Not written here", [bundle]),
);

void test("moved code, repeated edits and what is set aside are piles, the biggest first", () => {
  const [from, to] = [fileOf("src/server.ts", 100, 0), fileOf("src/routes.ts", 0, 110)];
  const swapped = [fileOf("a.ts", 3, 3), fileOf("b.ts", 2, 2)];
  const picture = whereItWent(
    [from, to, lock, ...swapped, ...small(8)],
    walkOf(
      stopOf("same", "`sid` is now `sessionId`", swapped, 5),
      stopOf("near", "Those that do more", small(1), 1),
      stopOf("rest", "Lockfiles", [lock]),
    ),
    [moveOf(lines("src/server.ts", 1, 100), lines("src/routes.ts", 5, 104))],
  );
  assert.deepEqual(rowsOf(picture), [
    "Moved | src/server.ts to src/routes.ts | 200",
    "Lockfiles | 1 file | 60",
    "Same edit in 5 places | `sid` is now `sessionId` | 10",
    // Ten lines of the new file are not moved ones, and those that do more are to be read too.
    "Left to read | 9 files | 18",
  ]);
  const [moved, locked, same, left] = drawnOf(picture).rows.map(([, where]) => where?.at);
  assert.deepEqual(moved, [
    { path: "src/server.ts", side: "before", from: 1, to: 100 },
    { path: "src/routes.ts", side: "after", from: 5, to: 104 },
  ]);
  assert.deepEqual(locked, [{ path: "bun.lock", side: "after", from: 1, to: 30 }]);
  assert.deepEqual(same, [{ path: "a.ts", side: "after", from: 1, to: 3 }]);
  assert.equal(left, undefined);
});

void test("it is there from ten files on", () => {
  assert.equal(whereItWent([lock, bundle, ...small(7)], setAside, []), null);
  assert.ok(whereItWent([lock, bundle, ...small(8)], setAside, []));
});

void test("it is there when half of the changed lines are in piles", () => {
  const others = (added: number) => [lock, bundle, fileOf("read.ts", 0, added), ...small(8)];
  assert.equal(whereItWent(others(93), setAside, []), null);
  const picture = whereItWent(others(92), setAside, []);
  assert.equal(rowsOf(picture).at(-1), "Left to read | 9 files | 100");
});

void test("it is there from two piles on", () => {
  const files = [lock, bundle, ...small(8)];
  const one = walkOf(stopOf("rest", "Lockfiles", [lock]));
  assert.equal(whereItWent(files, one, []), null);
  const within = moveOf(lines("vendor/lib.js", 1, 9), lines("vendor/lib.js", 1, 40));
  assert.ok(whereItWent(files, one, [within]));
});

void test("a line is counted once, however many moves and stops have it", () => {
  const source = fileOf("one.ts", 20, 0);
  const targets = ["two.ts", "three.ts", "four.ts"].map((path) => fileOf(path, 0, 20));
  const copies = targets.map(({ path }) =>
    moveOf(lines("one.ts", 1, 20), lines(path ?? "", 1, 20)),
  );
  const files = [source, ...targets, ...small(6)];
  const rows = rowsOf(whereItWent(files, walkOf(), copies));
  assert.deepEqual(rows, [
    "Moved | one.ts to two.ts | 40",
    "Moved | one.ts to three.ts | 20",
    "Moved | one.ts to four.ts | 20",
    "Left to read | 6 files | 6",
  ]);
  // The places of a repeated edit are marked in one go, so what they have is not counted as moved.
  const same = walkOf(stopOf("same", "Another name", targets.slice(0, 1), 4));
  assert.deepEqual(rowsOf(whereItWent(files, same, copies)), [
    "Same edit in 4 places | Another name | 20",
    "Moved | one.ts to two.ts | 20",
    "Moved | one.ts to three.ts | 20",
    "Moved | one.ts to four.ts | 20",
    "Left to read | 6 files | 6",
  ]);
});

void test("only changed lines are counted of what moved, by the names the files have", () => {
  const renamed = fileOf("new/a.ts", 10, 10, "old/a.ts");
  const files = [renamed, fileOf("b.ts", 0, 10), lock, ...small(7)];
  const rest = walkOf(stopOf("rest", "Lockfiles", [lock]));
  const picture = whereItWent(files, rest, [
    moveOf(lines("old/a.ts", 1, 4), lines("b.ts", 1, 400), "edited"),
    moveOf(lines("old/a.ts", 5, 6), lines("b.ts", 1, 2)),
    moveOf(lines("old/a.ts", 7, 10), lines("new/a.ts", 1, 5)),
    moveOf(lines("unknown.ts", 1, 5), lines("small-0.ts", 7, 9)),
  ]);
  assert.deepEqual(rowsOf(picture), [
    "Lockfiles | 1 file | 60",
    "Moved, with edits | old/a.ts to b.ts | 16",
    "Moved | within new/a.ts | 9",
    "Left to read | 8 files | 12",
  ]);
});

void test("a table has room for all of it: small piles go together, and long names are cut", () => {
  const deep = (name: string): string => `packages/${"folder/".repeat(12)}${name}.ts`;
  const pairs = Array.from({ length: 12 }, (_, nth) => {
    const [from, to] = [deep(`from-${String(nth)}`), deep("very-long-name-".repeat(9) + nth)];
    return { from: fileOf(from, 50 - nth, 0), to: fileOf(to, 0, 50 - nth) };
  });
  const moves = pairs.map(({ from, to }, nth) =>
    moveOf(lines(from.path ?? "", 1, 50 - nth), lines(to.path ?? "", 1, 50 - nth)),
  );
  const files = pairs.flatMap(({ from, to }) => [from, to]);
  const same = walkOf(stopOf("same", "Another name", small(1), 1));
  const picture = whereItWent([...files, ...small(1)], same, moves);
  const rows = rowsOf(picture);
  assert.equal(rows.length, MOST.rows);
  assert.match(rows[0] ?? "", /^Moved \| …\/folder\/folder\/from-0\.ts to ….*name-0\.ts \| 100$/);
  // Those after the first eight: four moves of 42, 41, 40 and 39 lines on both sides, and the edit.
  assert.deepEqual(rows.slice(-2), [
    "In smaller piles | 5 more like these | 325",
    "Left to read | 0 files | 0",
  ]);
  for (const text of drawnOf(picture)
    .rows.flat()
    .map((mark) => mark.text)) {
    assert.ok(text.length <= MOST.text.cell, text);
  }
  const [emoji] = rowsOf(
    whereItWent(
      [lock, bundle, ...small(8)],
      walkOf(stopOf("same", "🙂".repeat(80), [lock], 1), ...setAside.last),
      [],
    ),
  );
  assert.equal(emoji, `Same edit in 1 place | ${"🙂".repeat(29)}… | 60`);
  // One more than there is room for by itself needs no row that says so.
  const nine = whereItWent(files.slice(0, 18), walkOf(), moves.slice(0, 9));
  assert.equal(rowsOf(nine).length, MOST.rows);
  assert.doesNotMatch(rowsOf(nine).join(), /smaller/);
});
