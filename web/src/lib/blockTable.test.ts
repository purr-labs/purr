import type { BlockKind, CodeBlock } from "@purr/api-types";
import { describe, expect, it } from "vitest";

import { blockTable, PINNABLE_KINDS } from "./blockTable.ts";

/** A block with brackets. `openerEnd` is the line the opener ends on. */
const block = (
  kind: BlockKind,
  start: number,
  close: number,
  parent: number | null = null,
  openerEnd = start,
): CodeBlock => ({
  kind,
  start: { line: start, column: 0 },
  openerEnd: { line: openerEnd, column: 1 },
  close,
  parent,
  marks: [
    { line: openerEnd, column: 0, length: 1 },
    { line: close, column: 0, length: 1 },
  ],
});

/** A block without brackets, as in Python or a `case`: its last line is ordinary code. */
const bare = (...args: Parameters<typeof block>): CodeBlock => {
  const { marks: _, ...rest } = block(...args);
  return rest;
};

const scopes = (blocks: CodeBlock[], lines: number[]) =>
  lines.map((line) => blockTable(blocks).scopeAt(line));

const paths = (blocks: CodeBlock[], lines: number[]) =>
  lines.map((line) => blockTable(blocks).pinPathAt(line));

describe("scopeAt", () => {
  it("gives the innermost block around a line, and null outside every block", () => {
    const blocks = [block("function", 2, 8), block("if", 3, 6, 0)];
    expect(scopes(blocks, [1, 2, 3, 4, 7, 8, 9])).toEqual([null, 0, 1, 1, 0, 0, null]);
  });

  it("gives the inner of two blocks a line opens", () => {
    // foo(() => { if (a) {
    const blocks = [block("callback", 1, 5), block("if", 1, 4, 0)];
    expect(scopes(blocks, [1])).toEqual([1]);
  });

  it("gives the outer of two blocks a line closes", () => {
    // }))  closes both
    const blocks = [block("callback", 1, 4), block("callback", 2, 4, 0)];
    expect(scopes(blocks, [3, 4])).toEqual([1, 0]);
  });

  it("gives the else on `} else {`", () => {
    const blocks = [block("if", 1, 3), block("else", 3, 5)];
    expect(scopes(blocks, [2, 3, 4])).toEqual([0, 1, 1]);
  });

  it("gives what a line opens over what it closes, however deep the closed one is", () => {
    const blocks = [
      block("function", 1, 9),
      block("if", 2, 4, 0),
      block("loop", 3, 4, 1),
      block("else", 4, 6, 0),
    ];
    expect(scopes(blocks, [4])).toEqual([3]);
  });

  it("counts object literals and elements", () => {
    const blocks = [block("function", 1, 9), block("object", 2, 4, 0), block("element", 5, 7, 0)];
    expect(scopes(blocks, [3, 6])).toEqual([1, 2]);
  });

  it("gives a block the lines of its opener after a block inside it closes", () => {
    // }, (
    //   b,
    // ) => {
    const blocks = [block("function", 1, 9, null, 5), block("callback", 2, 3, 0)];
    expect(scopes(blocks, [3, 4, 5])).toEqual([1, 0, 0]);
  });

  it("gives the block whose opener ends on a line, over an outer one closing there", () => {
    //   run((a,
    //     b) => { go(a, b); }) }
    const blocks = [block("function", 1, 3), block("callback", 2, 3, 0, 3)];
    expect(scopes(blocks, [3])).toEqual([1]);
  });

  it("gives a block inside an opener its own lines", () => {
    // function f(
    //   opts = {
    //     a: 1,
    //   },
    // ) {
    const blocks = [block("function", 1, 7, null, 5), block("object", 2, 4, 0)];
    expect(scopes(blocks, [1, 2, 3, 4, 5])).toEqual([0, 1, 1, 1, 0]);
  });

  it("gives the innermost block on the last line of blocks without brackets", () => {
    // def f():
    //     for x in y:
    //         if x:
    //             g(x)
    const blocks = [bare("function", 1, 4), bare("loop", 2, 4, 0), bare("if", 3, 4, 1)];
    expect(scopes(blocks, [4, 5])).toEqual([2, null]);
    expect(paths(blocks, [4])).toEqual([[0, 1, 2]]);
  });

  it("gives the innermost block on the last line of a `case`", () => {
    // case 1:
    //   if (a)
    //     b();   <- ends the `if` and the `case`
    const blocks = [block("switch", 1, 5), bare("case", 2, 4, 0), bare("if", 3, 4, 1)];
    expect(scopes(blocks, [4, 5])).toEqual([2, 0]);
  });

  it("gives the block whose bracket closes where one without brackets also ends", () => {
    // case 1: if (a) { ... }  <- the `}` ends the `case` too
    const blocks = [bare("case", 1, 4), block("if", 2, 4, 0)];
    expect(scopes(blocks, [4])).toEqual([1]);
  });
});

describe("pinPathAt", () => {
  it("pins a labelled block and an entry, and not braces alone", () => {
    const blocks = [block("entry", 1, 9), block("scope", 2, 8, 0), block("block", 3, 7, 1)];
    expect(paths(blocks, [5])).toEqual([[0, 2]]);
    expect(scopes(blocks, [2, 5])).toEqual([1, 2]);
  });

  it("gives the same array wherever the path is the same", () => {
    const table = blockTable([block("function", 1, 9), block("if", 3, 5, 0)]);
    expect(table.pinPathAt(8)).toBe(table.pinPathAt(1));
    expect(table.pinPathAt(5)).toBe(table.pinPathAt(3));
    expect(table.pinPathAt(10)).toBe(table.pinPathAt(0));
  });

  it("leaves out classes, namespaces, objects, arrays and elements", () => {
    const blocks = [
      block("namespace", 1, 20),
      block("class", 2, 19, 0),
      block("method", 3, 18, 1),
      block("object", 4, 17, 2),
      block("array", 5, 16, 3),
      block("element", 6, 15, 4),
      block("loop", 7, 14, 5),
    ];
    expect(paths(blocks, [8, 1])).toEqual([[2, 6], []]);
  });

  it("keeps only the outermost of two blocks opening on one line", () => {
    const blocks = [block("callback", 1, 6), block("if", 1, 5, 0), block("loop", 2, 4, 1)];
    expect(paths(blocks, [1, 3, 6])).toEqual([[0], [0, 2], [0]]);
  });

  it("counts the closing line as inside", () => {
    const blocks = [block("function", 1, 5), block("if", 2, 4, 0)];
    expect(paths(blocks, [4, 5, 6])).toEqual([[0, 1], [0], []]);
  });

  it("ends in the else on `} else {`, not the if", () => {
    const blocks = [
      block("function", 1, 9),
      block("if", 2, 5, 0),
      block("loop", 3, 5, 1),
      block("else", 5, 7, 0),
    ];
    expect(paths(blocks, [5])).toEqual([[0, 3]]);
  });

  it("keeps a closing block on the path when only an object opens beside it", () => {
    // }; const o = {
    const blocks = [block("if", 1, 3), block("object", 3, 5)];
    expect(paths(blocks, [3])).toEqual([[0]]);
  });
});

/*
 * The same two answers, read straight off the rules by looking at every block for every line.
 */
const depthOf = (blocks: CodeBlock[], index: number): number => {
  const parent = blocks[index]!.parent;
  return parent === null ? 0 : 1 + depthOf(blocks, parent);
};

const isWithin = (blocks: CodeBlock[], inner: number, outer: number): boolean => {
  for (let at: number | null = inner; at !== null; at = blocks[at]!.parent) {
    if (at === outer) return true;
  }
  return false;
};

const bruteScope = (blocks: CodeBlock[], line: number): number | null => {
  const all = blocks.map((_, index) => index);
  const covers = (i: number) => blocks[i]!.start.line <= line && line <= blocks[i]!.close;
  const insideOpener = (inner: number, outer: number) => {
    const { start } = blocks[inner]!;
    const { openerEnd } = blocks[outer]!;
    const before =
      start.line < openerEnd.line ||
      (start.line === openerEnd.line && start.column < openerEnd.column);
    return inner !== outer && before && isWithin(blocks, inner, outer);
  };
  const opened = all.filter(
    (i) =>
      blocks[i]!.start.line <= line &&
      line <= blocks[i]!.openerEnd.line &&
      !all.some((j) => insideOpener(j, i) && covers(j)),
  );
  if (opened.length > 0) {
    const innermost = opened.filter((i) => !opened.some((j) => j !== i && isWithin(blocks, j, i)));
    // Side by side, the one opening after the other closed is the later one.
    return innermost.at(-1)!;
  }
  const closed = all.filter((i) => blocks[i]!.marks?.[1].line === line);
  if (closed.length > 0) {
    return closed.toSorted((a, b) => depthOf(blocks, a) - depthOf(blocks, b))[0]!;
  }
  const around = all.filter((i) => blocks[i]!.start.line <= line && line <= blocks[i]!.close);
  return around.toSorted((a, b) => depthOf(blocks, b) - depthOf(blocks, a))[0] ?? null;
};

const brutePath = (blocks: CodeBlock[], line: number): number[] => {
  const pinnable = blocks.map((_, i) => i).filter((i) => PINNABLE_KINDS.has(blocks[i]!.kind));
  const opening = pinnable.filter((i) => blocks[i]!.start.line === line);
  const around = pinnable.filter((i) => {
    const { start, close } = blocks[i]!;
    if (line < start.line || line > close) return false;
    const replaced =
      close === line && opening.some((j) => !isWithin(blocks, j, i) && !isWithin(blocks, i, j));
    return !replaced;
  });
  const ordered = around.toSorted((a, b) => depthOf(blocks, a) - depthOf(blocks, b));
  return ordered.filter(
    (i, at) => !ordered.slice(0, at).some((j) => blocks[j]!.start.line === blocks[i]!.start.line),
  );
};

const expectSameAsBrute = (blocks: CodeBlock[]) => {
  const table = blockTable(blocks);
  const end = Math.max(0, ...blocks.map((b) => b.close)) + 2;
  for (let line = 0; line <= end; line++) {
    expect({ line, scope: table.scopeAt(line), path: table.pinPathAt(line) }).toEqual({
      line,
      scope: bruteScope(blocks, line),
      path: brutePath(blocks, line),
    });
  }
};

const KINDS: BlockKind[] = [
  "function",
  "method",
  "callback",
  "if",
  "else",
  "loop",
  "try",
  "catch",
  "finally",
  "switch",
  "case",
  "class",
  "namespace",
  "object",
  "array",
  "element",
];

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

/**
 * Nested blocks in the order the server sends them, crowded so that lines often open and close
 * several: each spans two lines or more, lies within its parent, and starts no earlier than the
 * line its older sibling closes on.
 */
const randomBlocks = (seed: number): CodeBlock[] => {
  const below = seeded(seed);
  const blocks: CodeBlock[] = [];
  const fill = (from: number, to: number, parent: number | null, depth: number) => {
    for (let at = from + below(3); at < to && blocks.length < 60;) {
      const close = Math.min(to, at + 1 + below(depth === 0 ? 20 : 8));
      const openerEnd = below(4) === 0 ? at + below(close - at + 1) : at;
      const index = blocks.length;
      const make = below(3) === 0 ? bare : block;
      const made = make(KINDS[below(KINDS.length)]!, at, close, parent, openerEnd);
      // Whether a block inside this one, on its opener's last line, is still inside the opener.
      made.start.column = 50;
      made.openerEnd.column = below(2) === 0 ? 1 : 100;
      blocks.push(made);
      if (depth < 8) fill(at, close, index, depth + 1);
      at = close + below(3);
    }
  };
  fill(1, 60, null, 0);
  return blocks;
};

describe("against looking at every block", () => {
  it("agrees on every line of twenty levels", () => {
    const blocks: CodeBlock[] = [];
    for (let level = 0; level < 20; level++) {
      // Every third level shares its opening line with the one around it, and some share a close.
      const start = 1 + level * 3 - (level % 3 === 2 ? 3 : 0);
      const close = 130 - level * 3 + (level % 4 === 1 ? 3 : 0);
      const kind = KINDS[level % KINDS.length]!;
      const make = level % 5 === 4 ? bare : block;
      blocks.push(make(kind, start, close, level === 0 ? null : level - 1, start + (level % 2)));
    }
    expectSameAsBrute(blocks);
  });

  it("agrees on every line of random nestings", () => {
    for (let seed = 1; seed <= 400; seed++) expectSameAsBrute(randomBlocks(seed));
  });
});

describe("blockTable", () => {
  it("builds one table per blocks array", () => {
    const blocks = [block("function", 1, 3)];
    expect(blockTable(blocks)).toBe(blockTable(blocks));
    expect(blockTable([...blocks])).not.toBe(blockTable(blocks));
    expect(blockTable(blocks).blocks).toBe(blocks);
  });

  it("has nothing for a file without blocks", () => {
    expect(blockTable([]).scopeAt(1)).toBeNull();
    expect(blockTable([]).pinPathAt(1)).toEqual([]);
  });
});
