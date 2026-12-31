// A walkthrough over a diff: whatever a model claims, every changed line and every file that
// changed without one is in one stop, once.
import { mock, test } from "node:test";
import assert from "node:assert/strict";

import type {
  ChangedSinceReviewEntry,
  DiffHunk,
  DiffLine,
  WalkLines,
  WalkStop,
} from "@purr/api-types";
import type { DiffFileInput } from "../src/marks.ts";
import { compareEdit, editsOf, swapList, swapsOf } from "../src/sameEdit.ts";
import { claimLines, takenIn, type Claim } from "../src/walkthrough/claims.ts";
import { layOut, type LayoutInput, type PartSaid } from "../src/walkthrough/layout.ts";
import type { RestRow } from "../src/walkthrough/rest.ts";
import { diffEntryFor, overlayFilesOf } from "../src/whitespace.ts";

/** A hunk from line `start` of both sides; each row is its text after `-`, `+` or a space. */
const hunkOf = (rows: readonly string[], start = 1): DiffHunk => {
  let [oldNumber, newNumber] = [start, start];
  const lines = rows.map((row): DiffLine => {
    const text = row.slice(1);
    if (row.startsWith("-")) return { type: "del", oldNumber: oldNumber++, newNumber: null, text };
    if (row.startsWith("+")) return { type: "add", oldNumber: null, newNumber: newNumber++, text };
    return { type: "context", oldNumber: oldNumber++, newNumber: newNumber++, text };
  });
  return { header: "", oldStart: start, newStart: start, lines };
};

const fileOf = (path: string, ...hunks: DiffHunk[]): DiffFileInput => {
  const count = (type: DiffLine["type"]): number =>
    hunks.flatMap(({ lines }) => lines).filter((line) => line.type === type).length;
  return {
    oldPath: path,
    path,
    displayPath: path,
    oldBlob: "old",
    newBlob: "new",
    status: "modified",
    binary: false,
    hunks,
    additions: count("add"),
    deletions: count("del"),
  };
};

const range = (start: number, end = start) => ({ start, end });
const linesOf = (lines: Partial<WalkLines>): WalkLines => ({ before: [], after: [], ...lines });

const keyOf = ({ from, to }: { from: string; to: string }): string => `${from} ${to}`;

const claim = (id: string, files: Claim["files"], changes: Partial<Claim> = {}): Claim => ({
  part: 1,
  id,
  title: `Stop ${id}`,
  kind: "story",
  files,
  ...changes,
});

/** Lines of the file at `path` that a push took away since they were reviewed. */
const openAt = (path: string, headPath: string | null = path): ChangedSinceReviewEntry => ({
  path,
  headPath,
  status: "changed",
  lines: 1,
  groups: [],
});

const laidOut = (files: readonly DiffFileInput[], input: Partial<LayoutInput> = {}) =>
  layOut({
    files,
    claims: [],
    parts: [],
    rest: [],
    outstanding: [],
    conversation: "c1",
    ...input,
  });

const stopsOf = ({ parts, last }: ReturnType<typeof layOut>): WalkStop[] => [
  ...parts.flatMap(({ stops }) => stops),
  ...last,
];

/** Each stop's id with its files and their lines, such as `a.ts -1 +1-2`. */
const shape = (walk: ReturnType<typeof layOut>): Record<string, string[]> => {
  const told = (sign: string, ranges: WalkLines["before"]): string[] =>
    ranges.map(({ start, end }) => `${sign}${start === end ? start : `${start}-${end}`}`);
  return Object.fromEntries(
    stopsOf(walk).map(({ id, files }) => [
      id,
      files.map(({ path, lines }) =>
        [path, ...told("-", lines.before), ...told("+", lines.after)].join(" "),
      ),
    ]),
  );
};

/** Every line of `ranges`, by a name of its own. */
const named = (path: string, { before, after }: WalkLines): string[] =>
  Object.entries({ before, after }).flatMap(([side, ranges]) =>
    ranges.flatMap(({ start, end }) =>
      Array.from({ length: end - start + 1 }, (_, index) => `${path} ${side} ${start + index}`),
    ),
  );

/** Numbers from 0 to 1, the same ones for the same `seed` (mulberry32). */
const randomOf = (seed: number) => {
  let state = seed;
  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
};

const whitespaceHidden = (files: readonly DiffFileInput[]): DiffFileInput[] =>
  overlayFilesOf(files.map((file) => diffEntryFor(file, 1, true)));

/** Edits that hiding whitespace takes away, in whole or in part, and those it leaves as they are. */
const EDITS = [
  ["-foo()", "+bar()"],
  ["-f('foo')", "+f('bar')"],
  ["-foo(1)", "+bar(2)"],
  ["-foo()", "-say(c d)", "+bar()", "+say(cd)"],
  ["-foo bar", "+foo  bar"],
  ["-alpha beta", "+alph abeta"],
  ["-'alpha'", "+'alph'"],
  ...Array.from({ length: 5 }, (_, at) => [`-one${at}()`, `+two${at}()`]),
];
const ASKED = [
  [["foo", "bar"]],
  [
    ["alpha", "alph"],
    ["beta", "abeta"],
  ],
  [
    ["foo", "bar"],
    ["alpha", "alph"],
    ["beta", "abeta"],
    ...Array.from({ length: 5 }, (_, at) => [`one${at}`, `two${at}`]),
  ],
].map((pairs) => pairs.map(([from = "", to = ""]) => ({ from, to })));

/** A diff and what is claimed of it, much of which makes no sense. */
const nonsense = (seed: number): LayoutInput => {
  const random = randomOf(seed);
  const upTo = (most: number): number => Math.floor(random() * (most + 1));
  const pick = <T>(from: readonly T[]): T => from[upTo(from.length - 1)]!;
  const many = <T>(most: number, make: (index: number) => T): T[] =>
    Array.from({ length: upTo(most) }, (_, index) => make(index));

  const files = many(8, (index): DiffFileInput[] => {
    const path = `file-${index}.ts`;
    let start = 1;
    const hunks = many(4, () => {
      const hunk = hunkOf(
        random() < 0.7
          ? many(4, () => [...pick(EDITS), " c"]).flat()
          : many(12, () => pick(["-a", "+b", " c", "+ a"])),
        (start += upTo(20)),
      );
      start += hunk.lines.length + 1;
      return hunk;
    });
    const file = fileOf(path, ...hunks);
    const kind = random();
    if (kind < 0.1) return [{ ...fileOf(path), suppressed: true }];
    // As git shows a file that became a link.
    if (kind < 0.2) {
      const was = random() < 0.5 ? fileOf(path) : fileOf(path, hunkOf(["-a", "-b"]));
      const removed = { ...was, path: null, newBlob: null };
      const added = random() < 0.5 ? fileOf(path) : fileOf(path, hunkOf(["+c", "+"]));
      return [removed, { ...added, oldPath: null, oldBlob: null }];
    }
    if (kind < 0.3) return [fileOf(path)];
    return [kind < 0.45 ? { ...file, oldPath: `old-${path}`, status: "renamed" } : file];
  }).flat();
  const paths = [...files.map(({ path, oldPath }) => path ?? oldPath ?? ""), "unknown.ts"];
  const ranges = () =>
    many(3, () => {
      const start = pick([1, 1, upTo(80)]);
      return range(start, start + pick([-1, 0, 2, 10, 1_000_000_000, 1_000_000_000]));
    });
  const claims = many(10, (index) =>
    claim(
      `s-${index}`,
      many(4, () => ({ path: pick(paths), lines: { before: ranges(), after: ranges() } })),
      {
        part: 1 + upTo(3),
        kind: pick(["story", "same", "near"]),
        swaps: pick(ASKED),
        places: 123,
      },
    ),
  );
  const free = new Set(paths);
  const rest = (["lockfile", "vendored", "renamed"] as const).map((kind): RestRow => {
    const its = [...free].filter(() => random() < 0.2);
    for (const path of its) free.delete(path);
    return { kind, paths: its };
  });
  const parts = many(3, (index): PartSaid => ({
    part: 1 + index,
    title: "Title",
    problem: "Problem.",
    pictures: [],
  }));
  const outstanding = paths.filter(() => random() < 0.5).map((path) => openAt(path));
  // As after a push, or as before the first one.
  const numbers = () =>
    new Set(Array.from({ length: 40 }, (_, n) => n).filter(() => random() < 0.5));
  const changedThen =
    random() < 0.3
      ? null
      : new Map(
          paths
            .filter(() => random() < 0.7)
            .map((path) => [path, { before: numbers(), after: numbers(), whole: random() < 0.5 }]),
        );
  return { files, claims, parts, rest, outstanding, changedThen, conversation: "c1" };
};

/** What is changed in `files`: each line by a name of its own, and each file without one. */
const changesIn = (files: readonly DiffFileInput[]): string[] => {
  const listed = files.filter(({ suppressed }) => !suppressed);
  const names = listed.flatMap(({ path, oldPath, hunks }): string[] => {
    const name = path ?? oldPath ?? "";
    const lines = hunks.flatMap((hunk) => hunk.lines).filter(({ type }) => type !== "context");
    if (lines.length === 0) return [`${name} whole`];
    return lines.map(({ type, oldNumber, newNumber }) =>
      type === "del" ? `${name} before ${oldNumber}` : `${name} after ${newNumber}`,
    );
  });
  // Of a file that became another kind both of its two can be without a line: that is one change.
  return [...new Set(names)];
};

/** Each change in the stops with the id of its stop. */
const ownersIn = (stops: readonly WalkStop[]): [change: string, stop: string][] =>
  stops
    .filter(({ kind }) => kind !== "outstanding")
    .flatMap(({ id, files }) =>
      files
        .flatMap(({ path, lines, isLineless }) => [
          ...(isLineless ? [`${path} whole`] : []),
          ...named(path, lines),
        ])
        .map((change): [string, string] => [change, id]),
    );

void test("every changed line and every file without one is in one stop, whatever is claimed", () => {
  const counts = { claimed: 0, whole: 0, twice: 0, same: 0, near: 0, hidden: 0, added: 0 };
  for (let seed = 0; seed < 600; seed++) {
    const input = nonsense(seed);
    const { files: shown, claims } = input;
    const owners = new Map(ownersIn(stopsOf(layOut(input))));
    const twice = new Set(shown.filter(({ path }) => path === null).map(({ oldPath }) => oldPath));

    for (const files of [shown, whitespaceHidden(shown)]) {
      const changed = changesIn(files);
      const walk = layOut({ ...input, files, shown });
      const stops = stopsOf(walk);
      const placed = ownersIn(stops);
      assert.deepEqual(placed.map(([one]) => one).toSorted(), changed.toSorted(), `seed ${seed}`);
      // Hiding whitespace moves no line to another stop. A name can be all that is left of a file.
      for (const [one, stop] of placed) {
        if (owners.has(one)) assert.equal(stop, owners.get(one), `seed ${seed}: ${one}`);
        else assert.match(one, / whole$/, `seed ${seed}`);
      }

      // Nor is anything there with nothing in it, or twice.
      assert.equal(new Set(stops.map(({ id }) => id)).size, stops.length);
      for (const { kind, files: its } of stops) {
        assert.ok(its.length > 0);
        assert.equal(new Set(its.map(({ path }) => path)).size, its.length);
        for (const { path, lines, isLineless } of kind === "outstanding" ? [] : its) {
          assert.ok(isLineless || named(path, lines).length > 0, `seed ${seed}`);
        }
      }
      // What nobody has is new just where it was no change then.
      for (const [one, stop] of placed) {
        const [path = "", side = "", line = ""] = one.split(" ");
        if (!["new-c1", "unplaced"].includes(stop) || twice.has(path)) continue;
        const was = input.changedThen?.get(path);
        const sides = { before: was?.before, after: was?.after }[side];
        const isKnown = side === "whole" ? was?.whole === true : sides?.has(Number(line)) === true;
        assert.equal(
          stop === "new-c1",
          input.changedThen !== null && !isKnown,
          `seed ${seed}: ${one}`,
        );
        counts.added += Number(stop === "new-c1");
      }
      // A file that became another kind is all in one of them.
      for (const path of twice) {
        const its = stops.filter(
          (stop) => stop.kind !== "outstanding" && stop.files.some((file) => file.path === path),
        );
        assert.ok(its.length <= 1, `seed ${seed}`);
        if (its[0]?.kind === "story") counts.twice += 1;
      }
      // A group is whole edits of the diff with nothing hidden, each of its kind, and says how many
      // of them are on screen, and which names those swap.
      for (const { id, kind, files: its, places, swaps: told } of stops) {
        if (kind !== "same" && kind !== "near") continue;
        const asked = claims.find((one) => one.id === id)?.swaps ?? [];
        const left = new Set(its.flatMap(({ path, lines }) => named(path, lines)));
        const edits = shown.flatMap(editsOf).filter(({ path, before, after }) => {
          const lines = linesOf({ before: before ? [before] : [], after: after ? [after] : [] });
          const onScreen = named(path, lines).filter((one) => changed.includes(one));
          return onScreen.length > 0 && onScreen.every((one) => left.delete(one));
        });
        assert.deepEqual([edits.length, left.size], [places, 0], `seed ${seed}`);
        const pairs = edits.flatMap((edit) => swapList(swapsOf(edit) ?? new Map()));
        if (kind === "same") {
          assert.deepEqual(new Set(told?.map(keyOf)), new Set(pairs.map(keyOf)));
          assert.ok(pairs.every((pair) => asked.map(keyOf).includes(keyOf(pair))));
        } else {
          const names = new Map(asked.map(({ from, to }) => [from, to]));
          assert.ok(edits.every((edit) => compareEdit(edit, names) === "near"));
        }
        counts[kind] += 1;
      }
      const ofParts = walk.parts.flatMap((part) => part.stops.flatMap(({ files: its }) => its));
      counts.claimed += ofParts.length;
      counts.whole += ofParts.filter(({ isLineless }) => isLineless).length;
      counts.hidden += owners.size - placed.length;
    }
  }
  // The claims are not all nonsense.
  assert.ok(
    Object.values(counts).every((count) => count > 40),
    JSON.stringify(counts),
  );
});

void test("a hunk is shared by the stops that claim lines of it, each with its own", () => {
  const files = [fileOf("a.ts", hunkOf([" a", "-b", "+b1", "+b2", " c", "-d", "+d1", "+d2"]))];
  const walk = laidOut(files, {
    claims: [
      claim("1", [{ path: "a.ts", lines: linesOf({ before: [range(2)], after: [range(2, 3)] }) }]),
      // One line of it has a stop already, one is not changed and one is not there.
      claim("2", [{ path: "a.ts", lines: linesOf({ after: [range(3, 5), range(90, 95)] }) }]),
    ],
  });
  assert.deepEqual(shape(walk), {
    "1": ["a.ts -2 +2-3"],
    "2": ["a.ts +5"],
    unplaced: ["a.ts -4 +6"],
  });
});

void test("a stop keeps what is said beside its files, and leaves when it gets nothing", () => {
  const at = { path: "far.ts", side: "after" as const, from: 1, to: 2 };
  const said = {
    sentence: { say: "Why.", at },
    check: { ask: "Is it?", at },
    test: { change: { path: "a.ts", side: "after" as const, from: 1, to: 2 }, asserted: at },
  };
  const lines = linesOf({ after: [range(1)] });
  const files = [fileOf("a.ts", hunkOf(["+a", "+b"])), fileOf("b.png")];
  const { parts } = laidOut(files, {
    claims: [
      claim("1", [{ path: "a.ts", lines, ...said }]),
      claim("2", [
        { path: "a.ts", lines },
        { path: "none.ts", lines },
      ]),
      // A file without lines goes with whoever names it first.
      claim("3", [
        { path: "a.ts", lines },
        { path: "b.png", lines },
      ]),
      claim("4", [{ path: "b.png", lines: linesOf({}) }]),
    ],
  });
  assert.deepEqual(parts[0]?.stops, [
    { id: "1", title: "Stop 1", kind: "story", files: [{ path: "a.ts", lines, ...said }] },
    {
      id: "3",
      title: "Stop 3",
      kind: "story",
      files: [{ path: "b.png", lines: linesOf({}), isLineless: true }],
    },
  ]);
});

void test("a test is shown beside the change it tests, or not at all", () => {
  const testOf = (from: number) => {
    const lines = linesOf({ after: [range(1)] });
    const change = { path: "a.ts", side: "after" as const, from, to: from };
    const { parts } = laidOut([fileOf("a.ts", hunkOf(["+a", "+b"]))], {
      claims: [claim("1", [{ path: "a.ts", lines, test: { change, asserted: change } }])],
    });
    return parts[0]?.stops[0]?.files[0]?.test;
  };
  assert.ok(testOf(1));
  assert.equal(testOf(2), undefined);
});

void test("the lines that matter most are the stop's own, or there are none", () => {
  const moved = { ...fileOf("new.ts", hunkOf(["-a", "+b", " c", "+d"])), oldPath: "old.ts" };
  const lookOf = (path: string, side: "before" | "after", from: number, to = from) => {
    const lines = linesOf({ before: [range(1)], after: [range(1)] });
    const look = { path, side, from, to };
    const { parts } = laidOut([moved, fileOf("b.ts", hunkOf(["+a"]))], {
      claims: [claim("1", [{ path: "new.ts", lines, look }])],
    });
    return parts[0]?.stops[0]?.files[0]?.look;
  };
  assert.deepEqual(lookOf("new.ts", "after", 1, 9), {
    path: "new.ts",
    side: "after",
    from: 1,
    to: 9,
  });
  assert.ok(lookOf("old.ts", "before", 1));
  // Another stop's line, one that is not changed, and lines of other files.
  assert.equal(lookOf("new.ts", "after", 3), undefined);
  assert.equal(lookOf("new.ts", "after", 2), undefined);
  assert.equal(lookOf("b.ts", "after", 1), undefined);
  assert.equal(lookOf("new.ts", "before", 1), undefined);
});

const swaps = [{ from: "foo", to: "bar" }];
const line = (start: number) => linesOf({ before: [range(start)], after: [range(start)] });

void test("an edit in many places has only the places that are that edit, and counts them", () => {
  const files = [
    fileOf("other.ts", hunkOf(["-x = 1", "+x = 2"])),
    fileOf(
      "a.ts",
      hunkOf(["-foo(1)", "+bar(1)", " c", "-foo(2)", "+bar(3)", " d", "-foo", "+bar"]),
    ),
    fileOf("b.ts", hunkOf(["-'foo'", "+'bar'"])),
  ];
  const all = linesOf({ before: [range(1, 9)], after: [range(1, 9)] });
  const its = files.map(({ path }) => ({ path: path ?? "", lines: all }));
  const more = [...swaps, { from: "one", to: "two" }];
  const same = laidOut(files, {
    claims: [claim("1", its, { kind: "same", swaps: more, places: 123 })],
  });
  assert.deepEqual(shape(same), {
    "1": ["a.ts -1 -5 +1 +5"],
    // What it is not is read like any other change. In quotes it can be a value.
    unplaced: ["other.ts -1 +1", "a.ts -3 +3", "b.ts -1 +1"],
  });
  const [stop] = same.parts[0]?.stops ?? [];
  assert.deepEqual([stop?.swaps, stop?.places], [swaps, 2]);
  // Both are in one file, which says so.
  assert.deepEqual(
    stop?.files.map(({ path, places }) => [path, places]),
    [["a.ts", 2]],
  );

  const near = laidOut(files, {
    claims: [claim("1", its, { kind: "near", swaps, places: 123 })],
  });
  // Nor is a place that swaps the names and nothing else one of those that do more.
  assert.deepEqual(shape(near), {
    "1": ["a.ts -3 +3", "b.ts -1 +1"],
    unplaced: ["other.ts -1 +1", "a.ts -1 -5 +1 +5"],
  });
  assert.equal(near.parts[0]?.stops[0]?.places, 2);
  for (const nothing of [{ swaps: [] }, { swaps: undefined }]) {
    const claims = [claim("1", its, { kind: "same", places: 3, ...nothing })];
    assert.deepEqual(laidOut(files, { claims }).parts, []);
  }
});

void test("half of an edit is no place of a group, whoever has the other half", () => {
  const files = [
    fileOf("a.ts", hunkOf(["-foo", "+bar"])),
    fileOf("b.ts", hunkOf(["-foo", "+bar"])),
    fileOf("c.ts", hunkOf(["-foo(1)", "-foo(2)", "+bar(1)", "+bar(2)"])),
  ];
  const nearly = files.map((file) => ({
    ...file,
    hunks: file.hunks.map((hunk) => ({
      ...hunk,
      lines: hunk.lines.map((one) => (one.type === "add" ? { ...one, text: `${one.text};` } : one)),
    })),
  }));
  const groupOf = (kind: "same" | "near") =>
    shape(
      laidOut(kind === "same" ? files : nearly, {
        claims: [
          claim("1", [{ path: "a.ts", lines: linesOf({ after: [range(1)] }) }]),
          claim(
            "2",
            ["a.ts", "b.ts", "c.ts"].map((path) => ({ path, lines: line(1) })),
            { kind, swaps, places: 3 },
          ),
        ],
      }),
    );
  const expected = {
    "1": ["a.ts +1"],
    "2": ["b.ts -1 +1"],
    unplaced: ["a.ts -1", "c.ts -1-2 +1-2"],
  };
  assert.deepEqual(groupOf("same"), expected);
  assert.deepEqual(groupOf("near"), expected);
});

void test("a group says only the names its places swap, and is none when they are too many", () => {
  const of = (rows: string[][], pairs: string[][], kind: "same" | "near" = "same") => {
    const files = rows.map((its, at) => fileOf(`${at}.ts`, hunkOf(its)));
    const asked = pairs.map(([from = "", to = ""]) => ({ from, to }));
    const its = files.map(({ path }) => ({ path: path ?? "", lines: line(1) }));
    const walk = laidOut(files, { claims: [claim("1", its, { kind, swaps: asked })] });
    return walk.parts[0]?.stops[0];
  };
  const pairs = [
    ["foo", "bar"],
    ["one", "two"],
  ];
  const untouched = ["-foo(one, two)", "+bar(one, two)"];
  assert.deepEqual(of([untouched, untouched], pairs)?.swaps, swaps);
  // In quotes and outside of them it is one name.
  assert.deepEqual(of([['-foo("foo")', '+bar("bar")']], pairs)?.swaps, swaps);
  assert.deepEqual(of([["-'foo'", "+'bar'"]], pairs)?.swaps, swaps);

  const many = (count: number) =>
    Array.from({ length: count }, (_, at) => [`alpha${at}`, `beta${at}`]);
  for (const kind of ["same", "near"] as const) {
    const end = kind === "same" ? "" : ";";
    const rows = (count: number) => many(count).map(([from, to]) => [`-${from}`, `+${to}${end}`]);
    assert.equal(of(rows(6), many(6), kind)?.places, 6);
    assert.equal(of(rows(7), many(7), kind), undefined);
    // Nobody would see what is swapped, whatever was saved.
    const alike = ["user", "us\u200Cer"];
    assert.equal(of([[`-${alike[0]}`, `+${alike[1]}${end}`]], [alike], kind), undefined);
  }
});

void test("a part of an edit that hidden whitespace leaves is no place of a group", () => {
  const shown = [
    fileOf("a.ts", hunkOf(["-foo()", "+bar()"])),
    fileOf("b.ts", hunkOf(["-foo()", '-say("a b")', "+bar()", '+say("ab")'])),
    fileOf("c.ts", hunkOf(["-foo()", "-a;", "+bar();", "+  a;"])),
    // Nothing of it is on screen, so it is no place either.
    fileOf("d.ts", hunkOf(["-foo bar", "+foo  bar"])),
  ];
  const files = whitespaceHidden(shown);
  const of = (kind: "same" | "near", at: WalkLines) => {
    const its = shown.map(({ path }) => ({ path: path ?? "", lines: at }));
    const walk = laidOut(files, { shown, claims: [claim("1", its, { kind, swaps })] });
    return [shape(walk), walk.parts[0]?.stops[0]?.places];
  };
  assert.deepEqual(of("same", line(1)), [
    { "1": ["a.ts -1 +1"], unplaced: ["b.ts -1 +1", "c.ts -1 +1"] },
    1,
  ]);
  // A whole one has what is left of it on screen.
  const all = linesOf({ before: [range(1, 2)], after: [range(1, 2)] });
  assert.deepEqual(of("near", all), [
    { "1": ["b.ts -1 +1", "c.ts -1 +1"], unplaced: ["a.ts -1 +1"] },
    2,
  ]);
});

void test("a claim of a few lines far apart looks only at those", () => {
  const last = 1_000_000;
  const taken = takenIn([fileOf("a.ts", hunkOf(["+a"]), hunkOf(["+b"], last))]);
  const { after } = taken.get("a.ts")!;
  const looks = [mock.method(after, "has"), mock.method(after, "get")];
  const lines = linesOf({ after: [range(1, last)] });
  assert.deepEqual(claimLines(taken, { path: "a.ts", lines, by: "First" }), {
    lines: linesOf({ after: [range(1), range(last)] }),
  });
  const count = looks.reduce((sum, look) => sum + look.mock.callCount(), 0);
  assert.ok(count < 10, String(count));
});

void test("a file that became another kind goes in one stop with all of it, or in none", () => {
  const files = [
    { ...fileOf("a", hunkOf(["-one", "-two"])), path: null, newBlob: null },
    { ...fileOf("a"), oldPath: null, oldBlob: null, binary: true },
  ];
  const all = linesOf({ before: [range(1, 2)] });
  const whole = [{ path: "a", lines: all, isLineless: true }];
  const of = (id: string, lines: WalkLines) => claim(id, [{ path: "a", lines }]);
  const stops = (its: readonly DiffFileInput[], ...claims: Claim[]) =>
    stopsOf(laidOut(its, { claims })).map((stop) => [stop.id, stop.files]);
  const part = linesOf({ before: [range(1)] });
  assert.deepEqual(stops(files, of("1", part), of("2", linesOf({}))), [["unplaced", whole]]);
  assert.deepEqual(stops(files, of("1", part), of("2", all), of("3", all)), [["2", whole]]);
  // As it is where both have lines, or neither has.
  const lined = [files[0]!, { ...fileOf("a", hunkOf(["+three"])), oldPath: null, oldBlob: null }];
  const both = linesOf({ before: [range(1, 2)], after: [range(1)] });
  assert.deepEqual(stops(lined, of("1", all), of("2", both)), [
    ["2", [{ path: "a", lines: both }]],
  ]);
  const neither = files.map((file) => ({ ...file, hunks: [] }));
  const empty = [{ path: "a", lines: linesOf({}), isLineless: true }];
  assert.deepEqual(stops(neither, of("1", part)), [["1", empty]]);

  // Whoever wants it is told why it is not theirs.
  const taken = takenIn(files);
  const wanted = { path: "a", lines: part, by: "First" };
  assert.deepEqual(claimLines(taken, wanted), {
    problem: "a became another kind of file. Give one stop every changed line of it, or none.",
  });
  assert.deepEqual(claimLines(taken, { ...wanted, lines: all }), { lines: all, isLineless: true });
  assert.deepEqual(claimLines(taken, wanted), {
    problem: 'a became another kind of file. It is all in "First".',
  });
  assert.deepEqual(claimLines(taken, { ...wanted, lines: all }), {
    problem: 'These lines of a are already in "First".',
  });
});

void test("what is hidden still says which names a group swaps, and that they are too many", () => {
  const first = fileOf("a.ts", hunkOf(["-alpha beta", "+alph abeta"]));
  const alpha = [
    { from: "alpha", to: "alph" },
    { from: "beta", to: "abeta" },
  ];
  const partsOf = (others: DiffFileInput[], asked: typeof alpha) => {
    const shown = [first, ...others];
    const its = shown.map(({ path }) => ({ path: path ?? "", lines: line(1) }));
    const claims = [claim("1", its, { kind: "same", swaps: asked })];
    return [shown, whitespaceHidden(shown)].map((files) =>
      shape(laidOut(files, { shown, claims })),
    );
  };
  // In quotes it is a value, as there is a place where it is a name.
  const quoted = ["f", "g"].map((name) =>
    fileOf(`${name}.ts`, hunkOf([`-${name}("alpha")`, `+${name}("alph")`])),
  );
  assert.deepEqual(partsOf(quoted, alpha), [
    { "1": ["a.ts -1 +1"], unplaced: ["f.ts -1 +1", "g.ts -1 +1"] },
    { unplaced: ["f.ts -1 +1", "g.ts -1 +1"] },
  ]);
  const five = Array.from({ length: 5 }, (_, at) => ({ from: `hello${at}`, to: `world${at}` }));
  const more = five.map(({ from, to }) => fileOf(`${from}.ts`, hunkOf([`-${from}`, `+${to}`])));
  const unplaced = more.map(({ path }) => `${path} -1 +1`);
  assert.deepEqual(partsOf(more, [...alpha, ...five]), [
    { unplaced: ["a.ts -1 +1", ...unplaced] },
    { unplaced },
  ]);
});

void test("hidden whitespace takes its lines out of their stops, and the stops left empty", () => {
  const shown = [
    fileOf("a.ts", hunkOf(["-a;", "+  a;", "-b;", "+c;"])),
    fileOf("b.ts", hunkOf(["-a;", "+  a;"])),
    { ...fileOf("c.ts", hunkOf(["-a;", "+  a;"])), oldPath: "old.ts", status: "renamed" as const },
  ];
  const all = linesOf({ before: [range(1, 9)], after: [range(1, 9)] });
  const claims = [
    claim("1", [
      { path: "a.ts", lines: all },
      { path: "b.ts", lines: all },
    ]),
    claim("2", [{ path: "c.ts", lines: all }]),
    claim("3", [{ path: "b.ts", lines: all }], { part: 2 }),
  ];
  const outstanding = [openAt("a.ts"), openAt("b.ts")];
  assert.deepEqual(shape(laidOut(shown, { claims, outstanding })), {
    "1": ["a.ts -1-2 +1-2", "b.ts -1 +1"],
    "2": ["c.ts -1 +1"],
    outstanding: ["a.ts", "b.ts"],
  });
  const hidden = whitespaceHidden(shown);
  const walk = laidOut(hidden, { shown, claims, outstanding });
  // Of `c.ts` its new name is left.
  assert.deepEqual(shape(walk), { "1": ["a.ts -2 +2"], "2": ["c.ts"], outstanding: ["a.ts"] });
  assert.equal(walk.parts[0]?.stops[1]?.files[0]?.isLineless, true);
  assert.deepEqual(shape(laidOut(hidden)), { unplaced: ["a.ts -2 +2", "c.ts"] });
});

void test("a claim takes lines out of The rest, and no others", () => {
  const files = [
    fileOf("yarn.lock", hunkOf(["-a", "+b"]), hunkOf(["-c", "+d"], 40)),
    fileOf("go.sum", hunkOf(["+a"])),
    fileOf("moved.ts"),
  ];
  const rest: RestRow[] = [
    { kind: "lockfile", paths: ["yarn.lock", "go.sum"] },
    { kind: "renamed", paths: ["moved.ts"] },
  ];
  const lines = linesOf({ before: [range(1)], after: [range(1)] });
  const claims = [claim("1", [{ path: "yarn.lock", lines }])];
  assert.deepEqual(shape(laidOut(files, { rest, claims })), {
    "1": ["yarn.lock -1 +1"],
    "rest-lockfile": ["yarn.lock -40 +40", "go.sum +1"],
    "rest-renamed": ["moved.ts"],
  });
  const both = [...claims, claim("2", [{ path: "moved.ts", lines: linesOf({}) }])];
  assert.deepEqual(Object.keys(shape(laidOut(files, { rest, claims: both }))), [
    "1",
    "2",
    "rest-lockfile",
  ]);
});

void test("parts go by their numbers, stops as they were saved, then what is purr's own", () => {
  const one = hunkOf(["+a"]);
  const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "yarn.lock"].map((path) =>
    fileOf(path, one),
  );
  const of = (path: string) => [{ path, lines: linesOf({ after: [range(1)] }) }];
  const { parts, last } = laidOut(files, {
    claims: [
      claim("1", of("d.ts"), { part: 2 }),
      claim("2", of("c.ts")),
      claim("3", of("a.ts"), { part: 2 }),
    ],
    parts: [
      { part: 1, title: "First", problem: "It broke.", pictures: [] },
      { part: 3, title: "Third", problem: "Its stops are still to come.", pictures: [] },
    ],
    rest: [{ kind: "lockfile", paths: ["yarn.lock"] }],
    outstanding: [openAt("e.ts"), openAt("gone.ts", null), openAt("was.ts", "b.ts")],
  });
  assert.deepEqual(
    parts.map(({ id, title, problem, stops }) => [
      id,
      title,
      problem,
      stops.map((stop) => stop.id),
    ]),
    [
      ["part-1", "First", "It broke.", ["2"]],
      // Its own words are still to come.
      ["part-2", "Stop 1", "", ["1", "3"]],
    ],
  );
  assert.deepEqual(
    last.map(({ kind, title, files: its }) => [kind, title, its.map(({ path }) => path)]),
    [
      ["outstanding", "Still open from your last review", ["b.ts", "e.ts", "gone.ts"]],
      ["unplaced", "Unplaced changes", ["b.ts", "e.ts"]],
      ["rest", "Lockfiles", ["yarn.lock"]],
    ],
  );
  assert.match(last.at(-1)?.rule ?? "", /these names/);
});

void test("a claim that gets nothing says why, and takes nothing", () => {
  const taken = takenIn([fileOf("a.ts", hunkOf([" a", "-b", "+c"])), fileOf("b.png")]);
  const lines = linesOf({ before: [range(2)], after: [range(2)] });
  const wanted = { path: "a.ts", lines, by: "First" };
  const nothing = linesOf({ after: [range(1), range(3, 9)] });
  assert.deepEqual(claimLines(taken, { ...wanted, lines: nothing }), {
    problem: "None of these lines of a.ts is changed.",
  });
  assert.deepEqual(claimLines(taken, { ...wanted, path: "c.ts" }), {
    problem: "c.ts is not in the diff.",
  });
  assert.deepEqual(claimLines(taken, wanted), { lines });
  assert.deepEqual(claimLines(taken, { ...wanted, by: "Second" }), {
    problem: 'These lines of a.ts are already in "First".',
  });
  assert.deepEqual(claimLines(taken, { ...wanted, path: "b.png" }), {
    lines: linesOf({}),
    isLineless: true,
  });
  assert.deepEqual(claimLines(taken, { ...wanted, path: "b.png" }), {
    problem: 'b.png is already in "First".',
  });
});
