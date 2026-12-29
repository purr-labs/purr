// A walkthrough over a diff: whatever a model claims, every changed line and every file that
// changed without one is in one stop, once.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { DiffHunk, DiffLine, WalkFile, WalkLines, WalkStop } from "@purr/api-types";
import type { DiffFileInput } from "../src/marks.ts";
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

const claim = (id: string, files: Claim["files"], changes: Partial<Claim> = {}): Claim => ({
  part: 1,
  id,
  title: `Stop ${id}`,
  kind: "story",
  files,
  ...changes,
});

const laidOut = (files: readonly DiffFileInput[], input: Partial<LayoutInput> = {}) =>
  layOut({ files, claims: [], parts: [], rest: [], outstanding: new Map(), ...input });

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
        many(12, () => pick(["-a", "+b", " c"])),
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
      const removed = { ...fileOf(path, hunkOf(["-a", "-b"])), path: null, newBlob: null };
      return [removed, { ...fileOf(path, hunkOf(["+c"])), oldPath: null, oldBlob: null }];
    }
    return [kind < 0.4 ? fileOf(path) : file];
  }).flat();
  const paths = [...files.map(({ path, oldPath }) => path ?? oldPath ?? ""), "unknown.ts"];
  const ranges = () =>
    many(3, () => {
      const start = upTo(80);
      return range(start, start + pick([-1, 0, 2, 10, 1_000_000_000]));
    });
  const claims = many(10, (index) =>
    claim(
      `s-${index}`,
      many(4, () => ({ path: pick(paths), lines: { before: ranges(), after: ranges() } })),
      { part: 1 + upTo(3), kind: pick(["story", "same", "near"]) },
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
  return { files, claims, parts, rest, outstanding: new Map(paths.map((path) => [path, upTo(1)])) };
};

void test("every changed line and every file without one is in one stop, whatever is claimed", () => {
  let [claimed, whole] = [0, 0];
  for (let seed = 0; seed < 300; seed++) {
    const input = nonsense(seed);
    const lines = new Map<string, string[]>();
    for (const { path, oldPath, hunks, suppressed } of input.files) {
      if (suppressed) continue;
      const name = path ?? oldPath ?? "";
      const its = lines.get(name) ?? [];
      lines.set(name, its);
      for (const line of hunks.flatMap((hunk) => hunk.lines)) {
        if (line.type === "del") its.push(`${name} before ${line.oldNumber}`);
        if (line.type === "add") its.push(`${name} after ${line.newNumber}`);
      }
    }
    const changed = [...lines].flatMap(([path, its]) => (its.length > 0 ? its : [`${path} whole`]));

    const walk = layOut(input);
    const stops = stopsOf(walk);
    const told = ({ path, lines: its, isLineless }: WalkFile): string[] =>
      isLineless ? [`${path} whole`, ...named(path, its)] : named(path, its);
    const placed = stops
      .filter(({ kind }) => kind !== "outstanding")
      .flatMap(({ files }) => files.map(told));
    assert.deepEqual(placed.flat().toSorted(), changed.toSorted(), `seed ${seed}`);

    // Nor is anything there with nothing in it, or twice.
    assert.ok(placed.every((its) => its.length > 0) && stops.every((one) => one.files.length > 0));
    assert.equal(new Set(stops.map(({ id }) => id)).size, stops.length);
    for (const { files } of stops) {
      assert.equal(new Set(files.map(({ path }) => path)).size, files.length);
    }
    const ofParts = walk.parts.flatMap((part) => part.stops.flatMap(({ files }) => files));
    claimed += ofParts.length;
    whole += ofParts.filter(({ isLineless }) => isLineless).length;
  }
  // The claims are not all nonsense.
  assert.ok(claimed > 300 && whole > 30, `${claimed} files claimed, ${whole} of them whole`);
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
  const said = { look: at, sentence: { say: "Why.", at }, check: { ask: "Is it?", at } };
  const swaps = [{ from: "a", to: "b" }];
  const lines = linesOf({ after: [range(1)] });
  const files = [fileOf("a.ts", hunkOf(["+a", "+b"])), fileOf("b.png")];
  const { parts } = laidOut(files, {
    claims: [
      claim("1", [{ path: "a.ts", lines, ...said }], { kind: "same", swaps, places: 4 }),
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
    {
      id: "1",
      title: "Stop 1",
      kind: "same",
      swaps,
      places: 4,
      files: [{ path: "a.ts", lines, ...said }],
    },
    {
      id: "3",
      title: "Stop 3",
      kind: "story",
      files: [{ path: "b.png", lines: linesOf({}), isLineless: true }],
    },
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
  const outstanding = new Map([
    ["a.ts", 1],
    ["b.ts", 1],
  ]);
  assert.deepEqual(shape(laidOut(shown, { claims, outstanding })), {
    "1": ["a.ts -1-2 +1-2", "b.ts -1 +1"],
    "2": ["c.ts -1 +1"],
    outstanding: ["a.ts", "b.ts"],
  });
  const hidden = overlayFilesOf(shown.map((file) => diffEntryFor(file, 1, true)));
  const walk = laidOut(hidden, { claims, outstanding });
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
    outstanding: new Map([
      ["e.ts", 2],
      ["b.ts", 0],
      ["gone.ts", 1],
    ]),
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
      ["outstanding", "Still open from your last review", ["e.ts"]],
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
  assert.deepEqual(claimLines(taken, { ...wanted, path: "b.png" }), { lines: linesOf({}) });
  assert.deepEqual(claimLines(taken, { ...wanted, path: "b.png" }), {
    problem: 'b.png is already in "First".',
  });
});
