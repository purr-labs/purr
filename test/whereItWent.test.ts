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

void test("a move that names more lines than there are has the changed ones, each once", () => {
  const all = { path: "bundle.ts", startLine: 1, endLine: Number.MAX_SAFE_INTEGER };
  const files = [fileOf("bundle.ts", 0, 12), fileOf("a.ts", 3, 0), lock, ...small(7)];
  const rest = walkOf(stopOf("rest", "Lockfiles", [lock]));
  const moves = [moveOf(lines("a.ts", 1, 3), all), moveOf(lines("a.ts", 3, 3), all)];
  assert.deepEqual(rowsOf(whereItWent(files, rest, moves)), [
    "Lockfiles | 1 file | 60",
    "Moved | a.ts to bundle.ts | 15",
    "Left to read | 7 files | 7",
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

void test("a file that became a link is in the pile of what moved out of it, but for the link", () => {
  const removed = { ...fileOf("old.ts", 12, 0), path: null, newBlob: null };
  const link = { ...fileOf("old.ts", 0, 1), oldPath: null, oldBlob: null };
  const files = [removed, link, fileOf("flags.ts", 0, 12), fileOf("bun.lock", 0, 1), ...small(7)];
  const rest = walkOf(stopOf("rest", "Lockfiles", files.slice(3, 4)));
  const picture = whereItWent(files, rest, [
    moveOf(lines("old.ts", 1, 12), lines("flags.ts", 1, 12)),
  ]);
  assert.deepEqual(rowsOf(picture), [
    "Moved | old.ts to flags.ts | 24",
    "Lockfiles | 1 file | 1",
    "Left to read | 8 files | 8",
  ]);
});

void test("what moved with edits opens an edited block, unless that is in another pile", () => {
  const [from, to] = [fileOf("a.ts", 32, 0), fileOf("b.ts", 0, 32)];
  const files = [from, to, lock, ...small(7)];
  const rest = stopOf("rest", "Lockfiles", [lock]);
  const moves = [
    moveOf(lines("a.ts", 1, 12), lines("b.ts", 1, 12)),
    moveOf(lines("a.ts", 23, 32), lines("b.ts", 23, 32), "edited"),
  ];
  const opens = (picture: ReturnType<typeof whereItWent>) => {
    const row = drawnOf(picture).rows.find(([what]) => what?.text.startsWith("Moved"));
    return [row?.[0]?.text, row?.[2]?.text, ...(row?.[1]?.at ?? []).map(({ from: line }) => line)];
  };
  assert.deepEqual(opens(whereItWent(files, walkOf(rest), moves)), [
    "Moved, with edits",
    "44",
    23,
    23,
  ]);
  const same = {
    ...stopOf("same", "Another name", [], 1),
    files: [
      { path: "a.ts", lines: { before: range(23, 32), after: [] } },
      { path: "b.ts", lines: { before: [], after: range(23, 32) } },
    ],
  };
  assert.deepEqual(opens(whereItWent(files, walkOf(rest, same), moves)), ["Moved", "24", 1, 1]);
});

void test("two long paths are cut so that they can be told apart", () => {
  const base = "very-long-name-of-a-component".repeat(3);
  for (const [one, other, said] of [
    [
      "packages/legacy/src/components/AccountSettings.ts",
      "packages/modern/src/components/AccountSettings.ts",
      "legacy/…/AccountSettings.ts to modern/…/AccountSettings.ts",
    ],
    [
      "src/some/folder/with/a/name/one.ts",
      "src/some/folder/with/a/name/two.ts",
      "…/one.ts to …/two.ts",
    ],
    ["src/server.ts", "src/some/folder/with/a/name/routes.ts", "src/server.ts to some/…/routes.ts"],
    [
      "packages/account-legacy-service/src/components/AccountSettings.ts",
      "packages/account-modern-service/src/components/AccountSettings.ts",
      "…legacy-…/…/Accou…ettings.ts to …modern-…/…/Accou…ettings.ts",
    ],
    [
      "packages/account-🐱-service/src/components/AccountSettings.ts",
      "packages/account-🐶-service/src/components/AccountSettings.ts",
      "…🐱-serv…/…/Accou…ettings.ts to …🐶-serv…/…/Accou…ettings.ts",
    ],
    [`${base}/a.ts`, "b.ts", null],
    [`${base}/a.ts`, `${base}-2/a.ts`, null],
    [`src/${base}-one-${base}.ts`, `src/${base}-two-${base}.ts`, null],
    [`one-${base}.ts`, `two-${base}.ts`, null],
    [`src/${base}-1.ts`, `src/${base}-2.ts`, null],
  ] as const) {
    const files = [fileOf(one, 9, 0), fileOf(other, 0, 9), lock, ...small(7)];
    const rest = walkOf(stopOf("rest", "Lockfiles", [lock]));
    const picture = whereItWent(files, rest, [moveOf(lines(one, 1, 9), lines(other, 1, 9))]);
    const where = drawnOf(picture).rows[1]?.[1]?.text ?? "";
    if (said) assert.equal(where, said);
    assert.ok(where.length <= MOST.text.cell, where);
    const [from, to] = where.split(" to ");
    assert.notEqual(from, to);
  }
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
  assert.match(rows[0] ?? "", /^Moved \| …\/from-0\.ts to …\/very-long-name-.*… \| 100$/);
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
