import assert from "node:assert/strict";
import { test } from "node:test";

import { Edit, Query, type Node, type Parser, type Point } from "web-tree-sitter";

import { extractBlocks, isTooDeep } from "../../src/blocks/extract.ts";
import { blockGrammarFor } from "../../src/blocks/grammars.ts";
import { blockQueryForGrammar } from "../../src/blocks/queries.ts";
import type { GrammarId } from "../../src/highlight/policy.ts";
import { parserFor } from "./blocks.ts";

// Puts many comments, and many of each short piece of the code, in every place of a file they fit,
// and checks that finding its blocks takes no longer than the larger file accounts for. Text comes
// from whoever wrote the change, so a pattern that tries every pair of comments can stop the server.

/** How many are put in one place. */
const MANY = 150;
/** Places tried together, as most are fine. Among many more, one that isn't would not stand out. */
const TOGETHER = 4;
/** A place is measured by itself when its file took this many times as long for its size. */
const SUSPECT = 1.5;
/**
 * How much more the time can grow than the depths of all nodes added up, which is what matching takes
 * when it goes well. Of four times as many, what grows with the square makes it up to four times.
 */
const TOO_SLOW = 2;
/**
 * But what takes the same time for each makes it up to four times as well, whatever little the nodes
 * add to the depths of the rest of the file. With the square, it is up to sixteen.
 */
const TOO_SLOW_AT_LEAST = 6;
/** Longer pieces are made of ones that are tried themselves. */
const LONGEST_PIECE = 80;

const COMMENTS = ["// x", "# x", "-- x", "/* x */", "<!-- x -->", "; x", "% x"];
const SEPARATORS = ["\n", ", "];

interface Insert {
  at: number;
  piece: string;
}

/**
 * The milliseconds something takes: by the clock or the processor, whichever says less. On a busy
 * machine the clock counts the waiting too, which a longer run has more of. The processor's time has
 * that of other threads in it, such as those that collect garbage.
 */
const timeOf = (run: () => void): number => {
  const before = process.cpuUsage();
  const start = performance.now();
  run();
  const clock = performance.now() - start;
  const { user, system } = process.cpuUsage(before);
  return Math.min(clock, (user + system) / 1_000);
};

const insertAll = (text: string, inserts: readonly Insert[], count: number): string => {
  let result = "";
  let from = 0;
  for (const { at, piece } of inserts.toSorted((a, b) => a.at - b.at)) {
    result += text.slice(from, at) + piece.repeat(count);
    from = at;
  }
  return result + text.slice(from);
};

const depthsOf = (root: Node): number => {
  const cursor = root.walk();
  let depth = 0;
  let sum = 0;
  for (;;) {
    if (cursor.gotoFirstChild()) depth++;
    else
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) {
          cursor.delete();
          return sum;
        }
        depth--;
      }
    sum += depth;
  }
};

const pointAt = (text: string, index: number, from: Point = { row: 0, column: 0 }): Point => {
  const lines = text.slice(0, index).split("\n");
  const column = lines.at(-1)!.length;
  return {
    row: from.row + lines.length - 1,
    column: lines.length > 1 ? column : from.column + column,
  };
};

const hasComment = (node: Node): boolean =>
  /comment/i.test(node.type) || node.children.some(hasComment);

/**
 * One place for each way the nodes of the file are beside or inside one another. Of each piece the
 * shortest: one in few others, as at the start of a line, is the likeliest to fit there twice.
 */
const placesIn = (root: Node, text: string): { gaps: number[]; pieces: Insert[] } => {
  const gaps = new Map<string, number>();
  const pieces = new Map<string, Insert>();
  const visit = (node: Node): void => {
    const { children } = node;
    const add = (key: string, at: number): void => {
      if (!gaps.has(key)) gaps.set(key, at);
    };
    for (const [index, child] of children.entries()) {
      add(`${node.type} ${children[index - 1]?.type} ${child.type}`, child.startIndex);
      const piece = text.slice(child.startIndex, child.endIndex);
      const key = `${node.type} ${child.type}`;
      const shortest = pieces.get(key)?.piece.length ?? LONGEST_PIECE + 1;
      if (child.isNamed && piece.length < shortest)
        pieces.set(key, { at: child.startIndex, piece });
      visit(child);
    }
    if (children.length > 0) add(`${node.type} end`, node.endIndex);
  };
  visit(root);
  return { gaps: [...new Set(gaps.values())], pieces: [...pieces.values()] };
};

interface Measured {
  time: number;
  size: number;
}

type Measure = (code: string, times: number) => Measured;

/** Without the parser's own time, which for some grammars grows faster. */
const measureWith =
  (grammar: GrammarId, parser: Parser, query: Query): Measure =>
  (code, times) => {
    const tree = parser.parse(code)!;
    const root = tree.rootNode;
    let time = Infinity;
    for (let i = 0; i < times && !isTooDeep(root); i++) {
      const run = timeOf(() => extractBlocks(query.matches(root), root, blockGrammarFor(grammar)));
      time = Math.min(time, run);
    }
    const size = depthsOf(root);
    tree.delete();
    return { time: time === Infinity ? 0 : time, size };
  };

const growsTooFast = (measure: Measure, codeWith: (count: number) => string): boolean =>
  // With few first: with many, what grows with the cube takes a minute.
  [MANY / 5, MANY].some((few) => {
    // Something can have slowed the longer one down, but not each time.
    for (let i = 0; i < 4; i++) {
      const small = measure(codeWith(few), 5);
      const large = measure(codeWith(few * 4), 3);
      const limit = Math.max((TOO_SLOW * large.size) / small.size, TOO_SLOW_AT_LEAST);
      if (large.time < limit * small.time) return false;
    }
    return true;
  });

/** Adds the test of one piece of code, for what no fixture can have: it may be in an error. */
export const testRepeated = (
  grammar: GrammarId,
  name: string,
  codeWith: (count: number) => string,
): void => {
  void test(`${grammar}: the time for many ${name} grows as their number does`, async () => {
    const parser = await parserFor(grammar);
    const query = new Query(parser.language!, blockQueryForGrammar(grammar)!);
    assert.equal(growsTooFast(measureWith(grammar, parser, query), codeWith), false);
    query.delete();
    parser.delete();
  });
};

/** Adds the test that the blocks of a file are found in a time that grows as its size does. */
export const testGrowth = (grammar: GrammarId, name: string, text: string): void => {
  void test(`${name}: blocks are found in a time that grows as the file does`, async () => {
    const parser: Parser = await parserFor(grammar);
    const query = new Query(parser.language!, blockQueryForGrammar(grammar)!);
    const measure = measureWith(grammar, parser, query);
    const isSlow = (insert: Insert): boolean =>
      growsTooFast(measure, (count) => insertAll(text, [insert], count));

    const tree = parser.parse(text)!;
    assert.equal(tree.rootNode.hasError, false, "the file itself must parse");
    const { gaps, pieces } = placesIn(tree.rootNode, text);
    /** Whether two of each fit where they are. Only what changed is parsed, or most time is spent here. */
    const fits = (inserts: readonly Insert[]): boolean => {
      const edited = tree.copy();
      // The last one first, so that the places of those before it are still right.
      for (const { at, piece } of inserts.toSorted((a, b) => b.at - a.at)) {
        const start = pointAt(text, at);
        edited.edit(
          new Edit({
            startIndex: at,
            oldEndIndex: at,
            newEndIndex: at + piece.length * 2,
            startPosition: start,
            oldEndPosition: start,
            newEndPosition: pointAt(piece + piece, piece.length * 2, start),
          }),
        );
      }
      const changed = parser.parse(insertAll(text, inserts, 2), edited)!;
      const { hasError } = changed.rootNode;
      edited.delete();
      changed.delete();
      return !hasError;
    };
    const comment = COMMENTS.find((candidate) => {
      const only = parser.parse(`${text}\n${candidate}\n`)!;
      const isOne = !only.rootNode.hasError && hasComment(only.rootNode.lastChild!);
      only.delete();
      return isOne;
    });

    const whole = measure(text, 10);
    let slow: string | undefined;
    let fitting = 0;
    const tryAll = (inserts: readonly Insert[]): void => {
      if (slow) return;
      if (!fits(inserts)) {
        if (inserts.length === 1) return;
        const half = Math.ceil(inserts.length / 2);
        tryAll(inserts.slice(0, half));
        tryAll(inserts.slice(half));
        return;
      }
      fitting += inserts.length;
      const { time, size } = measure(insertAll(text, inserts, MANY), 1);
      if (time / size < (SUSPECT * whole.time) / whole.size) return;
      const insert = inserts.find(isSlow);
      if (!insert) return;
      const line = text.slice(0, insert.at).split("\n").length;
      slow = `${name}:${line}: many of ${JSON.stringify(insert.piece)}`;
    };
    const tryInGroups = (inserts: readonly Insert[]): void => {
      for (let i = 0; i < inserts.length; i += TOGETHER) tryAll(inserts.slice(i, i + TOGETHER));
    };
    const hasComments = parser.language!.types.some((type) => /comment/i.test(type ?? ""));
    assert.ok(comment || !hasComments, "add a comment of this language to COMMENTS");
    if (comment) tryInGroups(gaps.map((at) => ({ at, piece: `\n${comment}\n` })));
    for (const separator of SEPARATORS)
      tryInGroups(pieces.map(({ at, piece }) => ({ at, piece: piece + separator })));
    assert.ok(fitting > 0);
    assert.equal(slow, undefined);
    query.delete();
    tree.delete();
    parser.delete();
  });
};

/** What lines that nearly match are made of, two at a time. */
const PARTS = [
  "a",
  " ",
  "\t",
  "\n",
  "\\",
  "\\\n",
  "a\n",
  " a\n",
  "#",
  "# a\n",
  "<",
  "<<",
  "[",
  "]",
  ";",
];

/** The expressions in a query, each as the text it is compiled from. */
const expressionsIn = (source: string): string[] => {
  const found = [...source.matchAll(/match\? @\S+ ("(?:[^"\\]|\\.)*")/g)];
  assert.equal(found.length, source.split(/^[^;\n]*match\?/m).length - 1);
  return found.map(([, text]) => String(JSON.parse(text!)));
};

/** Adds the test that no expression in the queries backtracks over a long text again and again. */
export const testExpressions = (grammars: readonly GrammarId[]): void => {
  void test("the queries' expressions read a long text in one go", () => {
    const time = (expression: RegExp, text: string): number => {
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        best = Math.min(
          best,
          timeOf(() => expression.test(text)),
        );
      }
      return best;
    };
    // Grammars share queries, and most of the expressions in them.
    const expressions = new Set(
      grammars.flatMap((grammar) => expressionsIn(blockQueryForGrammar(grammar)!)),
    );
    assert.ok(expressions.size > 0);
    for (const expression of expressions) {
      const compiled = new RegExp(expression);
      for (const first of PARTS)
        for (const second of PARTS)
          for (const start of ["a", "\n"]) {
            const piece = first + second;
            let before = Infinity;
            let jumps = 0;
            // Longer bit by bit: one that is slow would take minutes on the longest. One jump alone
            // is where the text got too long for the compiled expression, and is read without.
            for (let count = 125; count <= 8_000 && jumps < 2; count *= 4) {
              const now = time(compiled, start + piece.repeat(count));
              if (now > 0.05 && now > 10 * before) jumps++;
              before = now;
            }
            assert.ok(jumps < 2, `${expression} on many ${JSON.stringify(piece)}`);
          }
    }
  });
};
