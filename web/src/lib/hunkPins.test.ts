import type { BlockKind, CodeBlock, DiffHunk, DiffLine, Side } from "@purr/api-types";
import { describe, expect, it } from "vitest";

import { blockTable, PINNABLE_KINDS } from "./blockTable.ts";
import { splitPairs } from "./diff.ts";
import {
  type HunkBlock,
  type HunkPins,
  hunkPins,
  leastUncovered,
  NO_PINS,
  pinCapacity,
  type PinChoice,
  pinnedRows,
  roomRows,
  type RowTops,
} from "./hunkPins.ts";

const KIND_OF: [RegExp, BlockKind][] = [
  [/function/, "function"],
  [/class/, "class"],
  [/else/, "else"],
  [/if/, "if"],
  [/for/, "loop"],
  [/try/, "try"],
  [/=>/, "callback"],
];

/** The blocks of code whose lines each close blocks with `}`s first, then may open some with `{`s. */
const blocksOf = (code: readonly string[]): CodeBlock[] => {
  const blocks: CodeBlock[] = [];
  const open: number[] = [];
  const closed = new Set<number>();
  for (const [at, text] of code.entries()) {
    const line = at + 1;
    for (const char of text) {
      if (char === "}") {
        const index = open.pop();
        if (index === undefined) continue;
        blocks[index]!.close = line;
        closed.add(index);
      }
      if (char !== "{") continue;
      const kind = KIND_OF.find(([pattern]) => pattern.test(text))?.[1] ?? "object";
      open.push(blocks.length);
      blocks.push({
        kind,
        start: { line, column: 0 },
        openerEnd: { line, column: text.length },
        close: line,
        parent: open.at(-2) ?? null,
        ...(kind === "function" ? { named: true as const } : {}),
      });
    }
  }
  // Without a closer it goes on to the end of the file.
  for (const index of open) blocks[index]!.close = code.length + 1;
  return blocks;
};

interface Case {
  hunk: DiffHunk;
  blocks: Record<Side, CodeBlock[]>;
  code: Record<Side, string[]>;
}

/** A hunk of `rows`, each with its ` `, `-` or `+`, in a file with unchanged lines around it. */
const caseOf = (rows: string[], above: string[] = [], below: string[] = []): Case => {
  const lines: DiffLine[] = [];
  const code: Case["code"] = { LEFT: [...above], RIGHT: [...above] };
  for (const row of rows) {
    const text = row.slice(1);
    const type = row[0] === "-" ? "del" : row[0] === "+" ? "add" : "context";
    const oldNumber = type === "add" ? null : code.LEFT.push(text);
    const newNumber = type === "del" ? null : code.RIGHT.push(text);
    lines.push({ type, oldNumber, newNumber, text });
  }
  const startOf = (side: "oldNumber" | "newNumber") =>
    lines.find((line) => line[side] !== null)?.[side] ?? above.length;
  code.LEFT.push(...below);
  code.RIGHT.push(...below);
  return {
    hunk: { header: "", oldStart: startOf("oldNumber"), newStart: startOf("newNumber"), lines },
    blocks: { LEFT: blocksOf(code.LEFT), RIGHT: blocksOf(code.RIGHT) },
    code,
  };
};

const pinsOf = ({ hunk, blocks }: Case, side: Side | null = null): HunkPins =>
  hunkPins(hunk, { left: blockTable(blocks.LEFT), right: blockTable(blocks.RIGHT) }, side);

const topsOf = (heights: readonly number[]): RowTops => {
  const tops = [0];
  for (const height of heights) tops.push(tops.at(-1)! + height);
  const end = tops.at(-1)!;
  return {
    end,
    topOf: (row) => tops[row]!,
    rowAt: (y) => {
      if (y < 0 || y >= end) throw new Error(`no row at ${y}`);
      return tops.findLastIndex((top) => top <= y);
    },
  };
};

const even = (pins: HunkPins): RowTops => topsOf(Array.from({ length: pins.rowCount }, () => 20));

const nameOf = ({ code, blocks }: Case, { side, block }: HunkBlock): string =>
  code[side][blocks[side][block]!.start.line - 1]!.trim();

const names = (of: Case, { rows }: Pick<PinChoice, "rows">): string[] =>
  rows.flatMap(({ block, omittedBefore }) => [...(omittedBefore ? ["…"] : []), nameOf(of, block)]);

/** Every opener pinned at some place in the hunk. */
const everPinned = (of: Case, side: Side | null = null): string[] => {
  const pins = pinsOf(of, side);
  const tops = even(pins);
  const seen = new Set<string>();
  for (let offset = -100; offset <= tops.end; offset++) {
    for (const { block } of pinnedRows(pins, tops, offset, 5, false).rows)
      seen.add(nameOf(of, block));
  }
  return [...seen];
};

const pinsOfUnified = (rows: string[]): string[] => everPinned(caseOf(rows));

/*
 * The rule, read straight off every block of the hunk, with none of the look-ups under test.
 */
interface BruteBlock {
  side: Side;
  block: number;
  depth: number;
  openRow: number | null;
  closeRow: number;
  named: boolean;
}

/** Without the rule for siblings on neighbouring rows. */
const unjoinedBlocks = ({ hunk, blocks }: Case, view: Side | null): BruteBlock[] => {
  const pairs = splitPairs(hunk.lines);
  const linesOn = (side: Side): (number | null)[] => {
    if (view === null)
      return hunk.lines.map((line) => (side === "LEFT" ? line.oldNumber : line.newNumber));
    return pairs.map(({ left, right }) =>
      side === "LEFT" ? (left?.oldNumber ?? null) : (right?.newNumber ?? null),
    );
  };
  const keptOn = (side: Side) => {
    const all = blocks[side];
    const outerOf = (index: number): number[] => {
      const { parent } = all[index]!;
      return parent === null ? [] : [parent, ...outerOf(parent)];
    };
    const isPinnable = (index: number) => PINNABLE_KINDS.has(all[index]!.kind);
    const isKept = (index: number) =>
      isPinnable(index) &&
      !outerOf(index).some((o) => isPinnable(o) && all[o]!.start.line === all[index]!.start.line);
    return all.flatMap((block, index) =>
      isKept(index) ? [{ ...block, index, outer: outerOf(index).filter(isKept) }] : [],
    );
  };
  const found = (side: Side): BruteBlock[] => {
    const lines = linesOn(side);
    const shown = lines.filter((line) => line !== null);
    const first = shown[0];
    const last = shown.at(-1);
    if (first === undefined || last === undefined) return [];
    const kept = keptOn(side);
    return kept.flatMap(({ index, start, close, named, outer }) => {
      if (start.line > last || close < first) return [];
      // Closed by the hunk's first row, which opens another.
      if (lines[0] === close && start.line < first && kept.some((k) => k.start.line === first))
        return [];
      return [
        {
          side,
          block: index,
          depth: outer.length,
          openRow: start.line < first ? null : lines.indexOf(start.line),
          closeRow: close > last ? lines.length : lines.indexOf(close),
          named: named === true,
        },
      ];
    });
  };
  if (view) return found(view);
  const right = found("RIGHT");
  const deleted = found("LEFT").filter(
    ({ openRow, closeRow }) =>
      openRow !== null &&
      closeRow < hunk.lines.length &&
      hunk.lines.slice(openRow, closeRow + 1).every(({ type }) => type === "del"),
  );
  const left = deleted.map((block) => {
    const holds = (other: BruteBlock) =>
      (other.openRow ?? -1) < block.openRow! && other.closeRow > block.closeRow;
    const inOld = keptOn("LEFT").find(({ index }) => index === block.block)!.outer;
    const within = deleted.filter((other) => inOld.includes(other.block)).length;
    return { ...block, depth: right.filter(holds).length + within };
  });
  return [...right, ...left];
};

const bruteBlocks = (of: Case, view: Side | null): BruteBlock[] => {
  const blocks = unjoinedBlocks(of, view);
  const { lines } = of.hunk;
  const isBlank = (row: number, side: Side): boolean => {
    if (view === null) return lines[row]![side === "LEFT" ? "oldNumber" : "newNumber"] === null;
    return splitPairs(lines)[row]![side === "LEFT" ? "left" : "right"] === null;
  };
  /** Whether a row opening something comes after the block's closer, or after up to 3 blank rows. */
  const isNext = ({ side, closeRow }: BruteBlock, row: number): boolean => {
    const between = Array.from(
      { length: Math.max(0, row - closeRow - 1) },
      (_, at) => row - 1 - at,
    );
    return row > closeRow && between.length <= 3 && between.every((at) => isBlank(at, side));
  };
  const parentOf = (block: BruteBlock) =>
    blocks.find(
      (other) =>
        other.depth === block.depth - 1 &&
        (other.openRow ?? -1) < (block.openRow ?? 0) &&
        other.closeRow >= block.closeRow,
    );
  return blocks.map((block) => {
    // One opening on the closer's own row takes over there already.
    if (blocks.some(({ openRow, depth }) => openRow === block.closeRow && depth === block.depth))
      return block;
    const [sibling] = blocks
      .filter(
        (other) =>
          other.openRow !== null &&
          isNext(block, other.openRow) &&
          other.depth === block.depth &&
          parentOf(other) === parentOf(block),
      )
      .toSorted((one, other) => one.openRow! - other.openRow!);
    return sibling ? { ...block, closeRow: sibling.openRow! } : block;
  });
};

const brutePinned = (
  blocks: readonly BruteBlock[],
  tops: RowTops,
  offset: number,
  most: number,
  late: boolean,
) => {
  const capacity = late ? Math.min(most, Math.floor(offset / 20)) : most;
  if (capacity <= 0) return { rows: [], push: 0 };
  // Half a pixel past a slot is still at it.
  const slot = (n: number) => offset + 20 * Math.min(n, capacity - 1) - 0.5;
  // A closer below the hunk never passes.
  const closerTop = ({ closeRow }: BruteBlock) =>
    tops.topOf(closeRow) === tops.end ? Infinity : tops.topOf(closeRow);
  const passing = blocks.filter(
    (block) =>
      (block.openRow === null || tops.topOf(block.openRow) < slot(block.depth)) &&
      closerTop(block) >= slot(block.depth),
  );
  const pinned = passing.toSorted((a, b) => a.depth - b.depth);
  const shown = pinned.slice(-capacity);
  const named = pinned.findLast((block) => block.named);
  if (named && capacity > 1 && !shown.includes(named)) shown[0] = named;
  const rows = shown
    .map((block, at) => ({
      key: `${block.side}:${block.block}`,
      omittedBefore: pinned.indexOf(block) !== (at === 0 ? 0 : pinned.indexOf(shown[at - 1]!) + 1),
    }))
    .filter((_, at) => offset + 20 * (at + 1) <= tops.end);
  const bottom = offset + 20 * rows.length;
  const arriving = blocks.find(({ openRow, depth }) => {
    const top = openRow === null ? -Infinity : tops.topOf(openRow);
    return top >= slot(depth) && top >= bottom - 20.5 && top < bottom - 0.5;
  });
  const last = shown[rows.length - 1];
  // With enough blocks still open after that row, one of them takes the last slot in its place.
  const staying = pinned.filter((block) => last && closerTop(block) > closerTop(last)).length;
  const isClosing = last && staying < capacity && closerTop(last) < bottom;
  const pushedTo = arriving ? tops.topOf(arriving.openRow!) : isClosing ? closerTop(last) : bottom;
  const push = rows.length > 0 ? bottom - pushedTo : 0;
  // All the way out.
  return push < 20 ? { rows, push } : { rows: rows.slice(0, -1), push: 0 };
};

const keyed = ({ rows, push }: PinChoice) => ({
  rows: rows.map(({ block, omittedBefore }) => ({
    key: `${block.side}:${block.block}`,
    omittedBefore,
  })),
  push,
});

const heightsOf = (count: number): number[][] => [
  Array.from({ length: count }, () => 20),
  // Wrapped lines, and lines with a comment under them.
  Array.from({ length: count }, (_, row) => [20, 40, 20, 160, 20, 20, 40][row % 7]!),
];

const expectTheRule = (of: Case, step = 1): void => {
  for (const side of [null, "LEFT", "RIGHT"] as const) {
    const pins = pinsOf(of, side);
    const blocks = bruteBlocks(of, side);
    for (const heights of heightsOf(pins.rowCount)) {
      const tops = topsOf(heights);
      for (const capacity of [5, 2]) {
        for (const late of [false, true]) {
          for (let offset = -100; offset <= tops.end + 20; offset += step) {
            const got = keyed(pinnedRows(pins, tops, offset, capacity, late));
            const rule = brutePinned(blocks, tops, offset, capacity, late);
            // `toEqual` on each of these many would take most of the time.
            if (JSON.stringify(got) !== JSON.stringify(rule))
              expect({ side, capacity, late, offset, ...got }).toEqual({
                side,
                capacity,
                late,
                offset,
                ...rule,
              });
          }
        }
      }
    }
  }
};

const unchanged = (code: string[]): string[] => code.map((line) => ` ${line}`);

const LEVELS = ["function f() {", "if (a) {", "for (b) {", "if (c) {", "try {", "if (d) {"];
const EIGHT = [...LEVELS, "for (e) {", "if (g) {"];
const closing = (count: number): string[] => Array.from({ length: count }, () => "}");

const CASES: Record<string, Case> = {
  "consecutive closers": caseOf(
    unchanged([...LEVELS.slice(0, 4), "x();", ...closing(4), "y();", "if (h) {", "z();", "}"]),
  ),
  "`} else {` chains": caseOf(
    unchanged([
      "function f() {",
      "if (a) {",
      "for (b) {",
      "x();",
      "}",
      "} else if (c) {",
      "x();",
      "try {",
      "x();",
      "}} else {",
      "y();",
      "}",
      "y();",
      "}",
      "y();",
    ]),
  ),
  "eight levels": caseOf(unchanged([...EIGHT, "x();", "y();", ...closing(8), "z();"])),
  "eight levels around the hunk": caseOf(unchanged(["x();", "y();", "z();"]), EIGHT, closing(8)),
  "eight levels, closed below the hunk": caseOf(
    unchanged([...EIGHT, "w();", "x();", "y();", "z();"]),
    [],
    closing(8),
  ),
  "no named function": caseOf(unchanged([...EIGHT.slice(1), "x();", ...closing(7), "z();"])),
  "a level coming back after deeper ones close": caseOf(
    unchanged([
      ...LEVELS,
      "x();",
      "}",
      "y();",
      "if (g) {",
      "x();",
      "}",
      "}",
      "y();",
      ...closing(4),
    ]),
  ),
  "a function inside deep levels": caseOf(
    unchanged([...LEVELS, "function g() {", "if (e) {", "x();", ...closing(8), "z();"]),
  ),
  "a hunk starting on `} else {`": caseOf(
    unchanged(["} else {", "x();", "}", "y();"]),
    ["function f() {", "if (a) {", "x();"],
    ["}"],
  ),
  "three rows": caseOf(unchanged(["if (a) {", "x();", "}"]), ["function f() {"], ["}"]),
  "deleted and added blocks": caseOf(
    [
      " function f() {",
      "-if (a) {",
      "-for (b) {",
      "-x();",
      "-}",
      "-} else {",
      "-y();",
      "-}",
      "+if (c) {",
      "+x();",
      "+}",
      " z();",
      "-if (d) {",
      "-x();",
      "-} else {",
      " y();",
      "-}",
      " }",
      "-function g() {",
      "-x();",
      "-}",
    ],
    ["class A {"],
    ["}"],
  ),
  "neighbouring siblings": caseOf(
    unchanged([
      "function f() {",
      "if (a) {",
      "x();",
      "}",
      "else {",
      "for (b) {",
      "x();",
      "}}",
      "for (c) {",
      "if (d) {",
      "x();",
      "}} else {",
      "if (e) {",
      "y();",
      "}",
      "}",
      "y();",
      "if (g) {",
      "y();",
      "}",
      "}",
    ]),
  ),
  "neighbouring siblings beside changed rows": caseOf([
    " function f() {",
    " if (a) {",
    " x();",
    " }",
    "-y();",
    "-y();",
    "+for (b) {",
    "+x();",
    "+}",
    "-if (c) {",
    "-try {",
    "-x();",
    "-}",
    "-if (d) {",
    "-x();",
    "-}",
    "-}",
    " for (e) {",
    " x();",
    "+y();",
    "+y();",
    " }",
    "+if (g) {",
    "+x();",
    "+}",
    " y();",
    " }",
  ]),
  "siblings around deleted rows": caseOf([
    " function f() {",
    " if (a) {",
    " x();",
    " }",
    "-if (b) {",
    "+if (c) {",
    " x();",
    " }}}",
    "-y();",
    "-if (d) {",
    "-for (e) {",
    "-}}",
    "-y();",
    "+y();",
    "-if (g) {",
    "-x();",
    "-}",
    "+for (b) {",
    "+x();",
    "+}",
    "-y();",
    "-y();",
    "-y();",
    "-y();",
    " if (a) {",
    " x();",
    " }",
  ]),
  "deleted rows before the first new line": caseOf(
    ["-x();", "-if (b) {", "-y();", "-}", " } else {", " y();", " }"],
    ["function f() {", "if (a) {"],
    ["}"],
  ),
};

/** mulberry32 */
const seeded = (seed: number) => {
  let state = seed;
  return (bound: number): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * bound);
  };
};

/** Deep code cut anywhere, whose rows are deleted and added in runs. */
const randomCase = (seed: number): Case => {
  const below = seeded(seed);
  const openers = [...EIGHT, "class A {", "run(() => {"];
  const code = Array.from({ length: 34 }, () => {
    const pick = below(10);
    if (pick < 4) return openers[below(openers.length)]!;
    if (pick < 6) return "}";
    if (pick < 7) return "} else {";
    if (pick < 8) return "}}";
    return "x();";
  });
  let mark = " ";
  const rows = code.slice(6, 28).map((line) => {
    if (below(3) === 0) mark = " -+ "[below(4)]!;
    return mark + line;
  });
  return caseOf(rows, code.slice(0, 6), code.slice(28));
};

describe("against the rule read off every block", () => {
  it.each(Object.entries(CASES))("agrees at every pixel: %s", (_, of) => {
    expectTheRule(of);
  });

  it("agrees on random hunks", () => {
    for (let seed = 1; seed <= 50; seed++) expectTheRule(randomCase(seed), 4.75);
  });
});

describe("how many openers are above the first row", () => {
  it.each([null, "LEFT", "RIGHT"] as const)("is known without the paths: %s", (side) => {
    const cases = Object.values(CASES);
    for (let seed = 1; seed <= 300; seed++) cases.push(randomCase(seed));
    for (const of of cases) {
      const pins = pinsOf(of, side);
      const { hiddenCount } = pins;
      expect(hiddenCount).toBe(pins.hidden.length);
    }
  });
});

/** How far down from the hunk's first row the pinned rows cover it. */
const coveredTo = (offset: number, { rows, push }: PinChoice): number =>
  offset + rows.length * 20 - push;

describe("the pinned rows' lower edge", () => {
  it("moves down by a pixel at most, and never up", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const pins = pinsOf(randomCase(seed));
      for (const heights of heightsOf(pins.rowCount)) {
        const tops = topsOf(heights);
        for (const capacity of [5, 2]) {
          for (const late of [false, true]) {
            const start = late ? 0 : -20 * roomRows(pins, capacity).length;
            let before = coveredTo(start, pinnedRows(pins, tops, start, capacity, late));
            for (let offset = start + 1; offset <= tops.end; offset++) {
              const choice = pinnedRows(pins, tops, offset, capacity, late);
              const now = coveredTo(offset, choice);
              // An opener that has just been pinned hides little but its own row.
              let most = before + 1;
              for (const [at, { block }] of choice.rows.entries()) {
                const top = offset + at * 20;
                const isNew = block.openRow !== null && tops.topOf(block.openRow) === top - 1;
                if (isNew && most >= top) most = Math.max(most, top + 20);
              }
              // The hunk's end takes the rows off one by one.
              const least = offset + 20 * capacity > tops.end ? offset : before;
              // A file whose blocks came late gets its next row all at once.
              const isNextRow = late && offset % 20 === 0 && offset <= 20 * capacity;
              if (!isNextRow && (now > most || now < least))
                expect.fail(JSON.stringify({ seed, capacity, late, offset, least, now, most }));
              before = now;
            }
          }
        }
      }
    }
  });

  /** Each pixel of a closing row that is visible under the pins, from its first being covered. */
  const visibleOf = (of: Case, row: number, capacity: number): number[] => {
    const pins = pinsOf(of);
    const tops = even(pins);
    const top = tops.topOf(row);
    return Array.from({ length: top + 21 }, (_, offset) => {
      const edge = Math.max(
        offset,
        coveredTo(offset, pinnedRows(pins, tops, offset, capacity, false)),
      );
      return Math.min(20, Math.max(0, top + 20 - edge));
    });
  };
  const expectShrinking = (visible: number[]) => {
    expect(visible).toEqual(visible.toSorted((a, b) => b - a));
    expect([visible[0], visible.at(-1)]).toEqual([20, 0]);
  };

  it("never uncovers a closing line again", () => {
    expectShrinking(visibleOf(caseOf(unchanged(["function f() {", "x();", "}", "y();"])), 2, 5));
    const three = [...LEVELS.slice(0, 3), "x();", ...closing(3), "y();", "y();"];
    for (const row of [4, 5, 6]) expectShrinking(visibleOf(caseOf(unchanged(three)), row, 5));
    const two = ["run(() => {", "if (a) {", "x();", "}});", "y();"];
    expectShrinking(visibleOf(caseOf(unchanged(two)), 3, 5));
    // Levels are left out, but none stays open to take the closing row's place.
    const all = [...LEVELS.slice(1, 4), "x();"];
    expectShrinking(visibleOf(caseOf(unchanged([...all, "}}", "y();", "y();", "}"])), 4, 2));
    expectShrinking(visibleOf(caseOf(unchanged([...all, "}}}", "y();", "y();"])), 4, 2));
  });

  it("stays where it is while a level that was left out replaces a closing one", () => {
    const of = caseOf(unchanged([...LEVELS.slice(1, 4), "x();", "}", "y();", "}", "y();", "}"]));
    const pins = pinsOf(of);
    const at = (offset: number) => pinnedRows(pins, even(pins), offset, 2, false);
    // The first closer is under the last row from 41 to 60, and passes its top after that.
    for (let offset = 41; offset <= 80; offset++) {
      expect({ offset, push: at(offset).push }).toEqual({ offset, push: 0 });
      expect(at(offset).rows).toHaveLength(2);
    }
    expect(names(of, at(60))).toEqual(["…", "for (b) {", "if (c) {"]);
    expect(names(of, at(61))).toEqual(["if (a) {", "for (b) {"]);
  });
});

describe("hunkPins", () => {
  it("gives the blocks around each row, outermost first", () => {
    const of = CASES["`} else {` chains"]!;
    const pins = pinsOf(of);
    const around = (row: number) => pins.pathAtRow(row).map((block) => nameOf(of, block));
    expect(around(3)).toEqual(["function f() {", "if (a) {", "for (b) {"]);
    expect(around(4)).toEqual(["function f() {", "if (a) {", "for (b) {"]);
    expect(around(5)).toEqual(["function f() {", "} else if (c) {"]);
    expect(around(14)).toEqual([]);
    expect(pins.rowCount).toBe(15);
  });

  it("never pins a removed `if` around code that stayed", () => {
    expect(pinsOfUnified(["-if (isAdmin) {", "   save();", "-}"])).toEqual([]);
    expect(pinsOfUnified(["-if (isAdmin) {", "-  save();", " }"])).toEqual([]);
  });

  it("pins a function whose shown rows are all deleted", () => {
    expect(pinsOfUnified(["-function old() {", "-  save();", "-}"])).toEqual(["function old() {"]);
  });

  it("puts a deleted block inside the new side's blocks around it", () => {
    const of = caseOf([" function f() {", "-if (a) {", "-  save();", "-}", " }"]);
    expect(pinsOf(of).pathAtRow(2)).toEqual([
      { side: "RIGHT", block: 0, depth: 0, openRow: 0, closeRow: 4, named: true },
      { side: "LEFT", block: 1, depth: 1, openRow: 1, closeRow: 3, named: false },
    ]);
  });

  it("has one path for all the rows of a stretch of a deleted block", () => {
    const pins = pinsOf(
      caseOf(["-function a() {", "-  if (b) {", "-    1", "-    2", "-    3", "-  }", "-}"]),
    );
    expect(pins.pathAtRow(2)).toHaveLength(2);
    expect(pins.pathAtRow(3)).toBe(pins.pathAtRow(2));
    expect(pins.pathAtRow(4)).toBe(pins.pathAtRow(2));
  });

  it("keeps a deleted `if` to its end when the `else` it closes into is around code that stayed", () => {
    const of = caseOf(["-if (a) {", "-  x();", "-} else {", "   y();", "-}"]);
    const around = [1, 2, 3].map((row) => pinsOf(of).pathAtRow(row).length);
    expect(around).toEqual([1, 1, 0]);
  });

  it("doesn't let rows empty on one side of split view change that side's pins", () => {
    const rows = [" function f() {", " if (a) {", " x();", " }", " }"];
    const added = ["+if (b) {", "+  y();", "+}"];
    const plain = caseOf(rows);
    const padded = caseOf([...rows.slice(0, 3), ...added, ...rows.slice(3)]);
    const around = (of: Case, row: number) =>
      pinsOf(of, "LEFT")
        .pathAtRow(row)
        .map((block) => nameOf(of, block));
    for (const row of [3, 4, 5]) expect(around(padded, row)).toEqual(around(plain, 2));
    expect(around(padded, 6)).toEqual(around(plain, 3));
    expect(everPinned(padded, "LEFT")).toEqual(everPinned(plain, "LEFT"));
  });

  it("gives a side without a line in the hunk the blocks around that place", () => {
    const of = caseOf(["+x();"], ["function f() {", "if (a) {", "}", "for (b) {"], ["}", "}"]);
    const pins = pinsOf(of, "LEFT");
    expect(pins.pathAtRow(0)).toEqual([
      { side: "LEFT", block: 0, depth: 0, openRow: null, closeRow: 1, named: true },
      { side: "LEFT", block: 2, depth: 1, openRow: null, closeRow: 1, named: false },
    ]);
    expect(pins.hidden).toEqual(pins.pathAtRow(0));
  });

  it("ends a block whose closer is folded away at its last row shown", () => {
    const code = ["function f() {", "x();", "}", "", "function g() {", "y();", "}"];
    const of = caseOf(unchanged(code));
    of.hunk.lines.splice(1, 2);
    const pins = pinsOf(of);
    expect(pins.pathAtRow(0)).toMatchObject([{ openRow: 0, closeRow: 0 }]);
    expect(pins.pathAtRow(1)).toEqual([]);
    expect(pins.pathAtRow(2)).toMatchObject([{ openRow: 2, closeRow: 4 }]);
  });

  it("keeps a block until its sibling on the next row takes its slot", () => {
    const closeRows = (of: Case, side: Side | null = null) =>
      pinsOf(of, side)
        .pathAtRow(1)
        .map(({ closeRow }) => closeRow);
    const joined = ["function f() {", "if (a) {", "x();", "}", "else {", "x();", "}", "}"];
    expect(closeRows(caseOf(unchanged(joined)))).toEqual([7, 4]);
    expect(closeRows(caseOf(unchanged(joined.toSpliced(4, 0, ""))))).toEqual([8, 3]);
    // The branches the two are in are not the same one.
    const cousins = ["if (a) {", "for (b) {", "x();", "}} else {", "for (c) {", "y();", "}", "}"];
    expect(closeRows(caseOf(unchanged(cousins)))).toEqual([3, 3]);
    // Rows the old side has no line in don't part its blocks. In unified view they are rows.
    const added = unchanged(joined).toSpliced(4, 0, "+y();", "+y();");
    expect(closeRows(caseOf(added), "LEFT")).toEqual([9, 6]);
    expect(closeRows(caseOf(added), "RIGHT")).toEqual([9, 3]);
    expect(pinsOf(caseOf(added), "LEFT").pathAtRow(5)).toHaveLength(2);
    // Nor do they get what closed inside the first one.
    const inner = unchanged(["if (a) {", "for (b) {", "x();", "}}", "if (c) {", "x();", "}"]);
    const beside = pinsOf(caseOf(inner.toSpliced(4, 0, "+y();")), "LEFT");
    expect(beside.pathAtRow(4)).toMatchObject([{ block: 0, closeRow: 5 }]);
    // A deleted block's sibling can be a new one.
    const replaced = [
      " function f() {",
      "-if (a) {",
      "-x();",
      "-}",
      "+if (b) {",
      "+x();",
      "+}",
      " }",
    ];
    expect(closeRows(caseOf(replaced))).toEqual([7, 4]);
  });

  it("keeps a block over up to three rows its side has no line in", () => {
    const parted = (between: string[], opener = " if (b) {") => {
      const rows = [" function f() {", " if (a) {", " x();", " }", ...between];
      return caseOf([...rows, opener, "+y();", "+}", " }"], [], ["}"]);
    };
    const closeRow = (of: Case, side: Side | null) => pinsOf(of, side).pathAtRow(1)[1]!.closeRow;
    const deleted = (count: number) => parted(Array.from({ length: count }, () => "-z();"));
    for (const side of [null, "RIGHT"] as const) {
      expect([1, 3, 4].map((count) => closeRow(deleted(count), side))).toEqual([5, 7, 3]);
      expect(pinsOf(deleted(3), side).pathAtRow(6)).toHaveLength(2);
      expect(pinsOf(deleted(4), side).pathAtRow(6)).toHaveLength(1);
    }
    // An edited opener.
    expect(closeRow(parted(["-if (c) {"], "+if (b) {"), null)).toBe(5);
    // A line the new side has parts them, among deleted ones too.
    expect(closeRow(parted(["-z();", "+z();", "-z();"]), null)).toBe(3);
    // The next sibling is the nearest one, here a deleted block.
    expect(closeRow(parted(["-if (c) {", "-z();", "-}"]), null)).toBe(4);
  });

  it("keeps a deleted block over new rows between it and the next deleted one", () => {
    const rows = (count: number) => [
      "-if (a) {",
      "-x();",
      "-}",
      ...Array.from({ length: count }, () => "+z();"),
      "-if (b) {",
      "-x();",
      "-}",
    ];
    const closeRow = (count: number) => pinsOf(caseOf(rows(count))).pathAtRow(0)[0]!.closeRow;
    expect([0, 3, 4].map(closeRow)).toEqual([3, 6, 2]);
  });

  it("doesn't hand a slot over to a block in another parent", () => {
    const of = caseOf([
      " if (a) {",
      " for (b) {",
      " x();",
      " }}",
      "-if (c) {",
      "-for (d) {",
      "-}}",
    ]);
    expect(
      pinsOf(of)
        .pathAtRow(1)
        .map(({ closeRow }) => closeRow),
    ).toEqual([4, 3]);
  });

  it("is built once for a hunk, its blocks and a side", () => {
    const of = CASES["eight levels"]!;
    const pins = pinsOf(of);
    const left = pinsOf(of, "LEFT");
    expect(left).not.toBe(pins);
    expect(pinsOf(of)).toBe(pins);
    expect(pinsOf(of, "LEFT")).toBe(left);
    const fewer = blockTable(of.blocks.RIGHT.slice(0, 1));
    expect(hunkPins(of.hunk, { left: null, right: fewer }, null)).not.toBe(pins);
  });

  it("is built again when the hunk has more rows", () => {
    const of = caseOf(unchanged(["function f() {", "x();"]), [], ["}"]);
    expect(pinsOf(of).rowCount).toBe(2);
    of.hunk.lines.push({ type: "context", oldNumber: 3, newNumber: 3, text: "}" });
    expect(pinsOf(of).rowCount).toBe(3);
  });

  it("has nothing to pin without blocks or rows", () => {
    const { hunk } = CASES["eight levels"]!;
    const pins = hunkPins(hunk, { left: null, right: null }, null);
    expect(pins.hidden).toEqual([]);
    expect(pinnedRows(pins, even(pins), 100, 5, false)).toBe(NO_PINS);
    const empty = pinsOf(caseOf([], ["function f() {"], ["}"]));
    expect(pinnedRows(empty, even(empty), -20, 5, false)).toBe(NO_PINS);
    expect(roomRows(empty, 5)).toEqual([]);
  });
});

describe("pinnedRows", () => {
  const seven = caseOf(
    unchanged([
      "function f() {",
      "if (a) {",
      "for (b) {",
      "if (c) {",
      "try {",
      "if (d) {",
      "if (e) {",
      "w();",
      "x();",
      "y();",
      "z();",
      "w();",
      "x();",
      "y();",
      "z();",
    ]),
    [],
    closing(7),
  );
  const pins = pinsOf(seven);
  const tops = even(pins);

  it("keeps the innermost named function when the levels don't fit", () => {
    expect(names(seven, pinnedRows(pins, tops, 160, 5, false))).toEqual([
      "function f() {",
      "…",
      "if (c) {",
      "try {",
      "if (d) {",
      "if (e) {",
    ]);
  });

  it("keeps the inner levels to the end of a hunk they go on past", () => {
    const of = caseOf(
      unchanged([...LEVELS, "w();", "x();", "y();", "z();", "x();"]),
      [],
      closing(6),
    );
    const six = pinsOf(of);
    const at = (offset: number) => names(of, pinnedRows(six, even(six), offset, 5, false));
    const all = ["function f() {", "…", "for (b) {", "if (c) {", "try {", "if (d) {"];
    expect(at(120)).toEqual(all);
    for (const [offset, count] of [
      [121, 5],
      [140, 5],
      [141, 4],
      [160, 4],
      [161, 3],
      [181, 1],
    ] as const)
      expect(at(offset)).toEqual(all.slice(0, count));
    expect(at(201)).toEqual([]);
  });

  it("changes only the last row from one sibling to the next", () => {
    const outer = ["for (a) {", "for (b) {"];
    const [first, second] = [
      ["if (c) {", "x();", "}"],
      ["if (d) {", "x();", "}"],
    ];
    const seen = (code: string[]) => {
      const of = caseOf(unchanged([...code, "}", "}"]));
      const inside = pinsOf(of);
      const all = Array.from({ length: 81 }, (_, at) =>
        names(of, pinnedRows(inside, even(inside), at + 21, 2, false)).join(" "),
      );
      return all.filter((one, at) => one !== all[at - 1]);
    };
    // Right at its slot, the second one's own row is there.
    expect(seen([...outer, ...first, ...second])).toEqual([
      "… for (b) { if (c) {",
      "… for (b) {",
      "… for (b) { if (d) {",
    ]);
    expect(seen([...outer, ...first, "", ...second])).toEqual([
      "… for (b) { if (c) {",
      "for (a) { for (b) {",
      "for (a) {",
      "… for (b) { if (d) {",
    ]);
  });

  it("marks levels left out before the first row", () => {
    const of = caseOf(unchanged(["x();", "y();", "z();"]), EIGHT.slice(1), closing(7));
    const inside = pinsOf(of);
    expect(names(of, pinnedRows(inside, even(inside), -40, 2, false))).toEqual([
      "…",
      "for (e) {",
      "if (g) {",
    ]);
  });

  it("shows the innermost block, not the named function, when there is room for one", () => {
    expect(names(seven, pinnedRows(pins, tops, 160, 1, false))).toEqual(["…", "if (e) {"]);
    expect(names(seven, pinnedRows(pins, tops, 160, 2, false))).toEqual([
      "function f() {",
      "…",
      "if (e) {",
    ]);
  });

  it("covers nothing at the top of a hunk that got its blocks late", () => {
    expect(pinnedRows(pins, tops, 0, 5, true)).toBe(NO_PINS);
    expect(pinnedRows(pins, tops, 19, 5, true).rows).toHaveLength(0);
    expect(pinnedRows(pins, tops, 21, 5, true).rows).toHaveLength(1);
  });

  it("shows one readable copy of an opener all the way under the last row", () => {
    const of = caseOf(unchanged([...LEVELS, "x();", "y();", "z();", "x();"]), [], closing(6));
    const six = pinsOf(of);
    const sixTops = even(six);
    const pushes: number[] = [];
    // The sixth opener, from just under the last slot until it is pinned there.
    for (let top = 100; top >= 79; top--) {
      const { rows, push } = pinnedRows(six, sixTops, 100 - top, 5, false);
      pushes.push(push);
      const pinned = rows.filter(({ block }) => block.openRow === 5).length;
      const readable = top >= rows.length * 20 - push ? 1 : 0;
      expect({ top, copies: pinned + readable }).toEqual({ top, copies: 1 });
    }
    expect(pushes).toEqual([...Array.from({ length: 20 }, (_, px) => px), 0, 0]);
  });

  it("leaves an opener's own row alone until it is past the top of its slot", () => {
    const of = caseOf(unchanged(["if (a) {", "try {", "x();", "y();", "z();"]), [], closing(2));
    const own = pinsOf(of);
    const at = (offset: number) => names(of, pinnedRows(own, even(own), offset, 5, false));
    expect(at(0)).toEqual([]);
    expect(at(0.5)).toEqual([]);
    expect(at(0.75)).toEqual(["if (a) {", "try {"]);
    // One after a sibling, which makes way for it.
    const two = caseOf(unchanged(["if (a) {", "x();", "} else {", "y();", "z();"]), [], ["}"]);
    const both = pinsOf(two);
    const choice = (offset: number) => pinnedRows(both, even(both), offset, 5, false);
    expect(choice(39.5).push).toBe(19.5);
    expect(names(two, choice(39.5))).toEqual(["if (a) {"]);
    for (const offset of [40, 40.5]) expect(choice(offset)).toEqual({ rows: [], push: 0 });
    expect(names(two, choice(40.75))).toEqual(["} else {"]);
    expect(choice(40.75).push).toBe(0);
  });

  it("depends on the place alone, not on how the reader got there", () => {
    const offsets = Array.from({ length: 300 }, (_, at) => at - 100);
    const at = (offset: number) => keyed(pinnedRows(pins, tops, offset, 5, false));
    const inOrder = offsets.map(at);
    const below = seeded(7);
    for (let ask = 0; ask < 1000; ask++) {
      const place = below(offsets.length);
      expect(at(offsets[place]!)).toEqual(inOrder[place]);
    }
  });

  it("looks up at most one row more than it can show", () => {
    let lookups = 0;
    const counted: RowTops = {
      ...tops,
      rowAt: (y) => {
        lookups++;
        return tops.rowAt(y);
      },
    };
    for (const capacity of [5, 2, 1]) {
      for (let offset = -100; offset <= tops.end; offset++) {
        lookups = 0;
        pinnedRows(pins, counted, offset, capacity, false);
        expect(lookups).toBeLessThanOrEqual(capacity + 1);
      }
    }
  });
});

describe("roomRows", () => {
  it("shows the openers above the hunk, and not one on its first row", () => {
    const of = caseOf(unchanged(["for (b) {", "x();"]), LEVELS.slice(0, 2), closing(3));
    expect(names(of, { rows: roomRows(pinsOf(of), 5) })).toEqual(["function f() {", "if (a) {"]);
  });

  it("leaves out the branch the first row closes", () => {
    const of = CASES["a hunk starting on `} else {`"]!;
    expect(names(of, { rows: roomRows(pinsOf(of), 5) })).toEqual(["function f() {"]);
  });

  it("is cut to the room, keeping the named function", () => {
    const of = CASES["eight levels around the hunk"]!;
    expect(names(of, { rows: roomRows(pinsOf(of), 2) })).toEqual([
      "function f() {",
      "…",
      "if (g) {",
    ]);
  });

  it.each(Object.entries(CASES))("is what is pinned once the header sticks: %s", (_, of) => {
    for (const side of [null, "LEFT", "RIGHT"] as const) {
      const pins = pinsOf(of, side);
      for (const capacity of [5, 2]) {
        const room = roomRows(pins, capacity);
        const { rows } = pinnedRows(pins, even(pins), -20 * room.length, capacity, false);
        expect(rows).toEqual(room);
      }
    }
  });
});

describe("leastUncovered", () => {
  it.each(Object.entries(CASES))("is the first uncovered pixel: %s", (_, of) => {
    const pins = pinsOf(of);
    const blocks = bruteBlocks(of, null);
    for (const heights of heightsOf(pins.rowCount)) {
      const tops = topsOf(heights);
      for (const [capacity, late] of [
        [5, false],
        [5, true],
        [2, false],
      ] as const) {
        for (let row = 0; row < pins.rowCount; row += 2) {
          const isCovered = (at: number): boolean => {
            const { rows, push } = brutePinned(blocks, tops, tops.topOf(row) - at, capacity, late);
            return at < rows.length * 20 - push && at + heights[row]! > 0;
          };
          for (const wanted of [-200, -10, 0, 7, 45, 99, 300]) {
            let least = wanted;
            while (isCovered(least)) least++;
            const got = leastUncovered(pins, tops, row, wanted, capacity, late);
            expect({ row, wanted, got }).toEqual({ row, wanted, got: least });
          }
        }
      }
    }
  });

  it("finds the slot of an opener from between two pixels", () => {
    const of = caseOf(unchanged(["if (a) {", "try {", "x();", "y();", "z();"]), [], closing(2));
    const pins = pinsOf(of);
    expect(leastUncovered(pins, even(pins), 0, -0.5, 5, false)).toBe(0);
    expect(leastUncovered(pins, even(pins), 1, 3.25, 5, false)).toBe(20);
    expect(leastUncovered(pins, even(pins), 1, 20.5, 5, false)).toBe(20.5);
  });

  it("moves a covered line just below the pinned rows, and no other", () => {
    const of = CASES["eight levels around the hunk"]!;
    const pins = pinsOf(of);
    const tops = even(pins);
    expect(leastUncovered(pins, tops, 2, 0, 5, false)).toBe(100);
    expect(leastUncovered(pins, tops, 2, 100, 5, false)).toBe(100);
    expect(leastUncovered(pins, tops, 2, 131, 5, false)).toBe(131);
    expect(leastUncovered(pins, tops, 2, -20, 5, false)).toBe(-20);
  });
});

describe("pinCapacity", () => {
  it("is smaller in a short pane", () => {
    expect([399, 400].map(pinCapacity)).toEqual([2, 5]);
  });
});
