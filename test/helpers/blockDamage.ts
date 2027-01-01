import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { CodeBlock } from "@purr/api-types";

import { engine, parserFor } from "./blocks.ts";

// Damages one place at a time in code whose blocks are known, and checks that no block shown for
// the damaged code is one the code never had.

/** At most this many places per kind of damage, spread evenly over the file. */
const PLACES = 25;

export type Damage = [
  name: string,
  places: RegExp,
  replace: (token: string) => string,
  /** See `parsesAsOther`. */
  isOther?: true,
];

export const cut = (): string => "";
const misspell = (token: string): string => token.slice(0, -1);

export const PUNCTUATION: Damage[] = [
  ["brace", /[{}]/g, cut],
  ["parenthesis", /[()]/g, cut],
  ["square bracket", /[[\]]/g, cut],
  ["colon", /:/g, cut],
];

export const LESS_INDENTATION = "less indentation";

export const misspelt = (words: string): Damage[] => [
  ["misspelt keyword", new RegExp(`\\b(?:${words})\\b`, "g"), misspell],
];

export const missing = (words: string): Damage[] => [
  ["missing keyword", new RegExp(`\\b(?:${words})\\b`, "g"), cut],
];

export const keywords = (words: string): Damage[] => [...misspelt(words), ...missing(words)];

/**
 * Damage that, where it still parses, is other code whose blocks are rightly others: without its
 * `else`, a `{ }` is a statement. Any other damage is judged without an error too, as a grammar can
 * take a stray `fi` for a command.
 */
export const parsesAsOther = (damages: Damage[]): Damage[] =>
  damages.map(([name, places, replace]) => [name, places, replace, true]);

/** A file in test/fixtures/blocks/, less its `.txt`, and the ways to break it. */
export interface DamageFixture {
  file: string;
  language: string;
  damages: Damage[];
}

export const fixture = (file: string): string =>
  readFileSync(join(process.cwd(), "test", "fixtures", "blocks", `${file}.txt`), "utf8");

/**
 * Where a block starts, and its kind. A method is a function here: which of the two it is depends
 * on the class around it, and when that is what was damaged, the lines are still the function's.
 */
const nameOf = ({ kind, start }: CodeBlock, column = start.column): string =>
  `${kind === "method" ? "function" : kind} ${start.line}:${column}`;

/** The marks that are not inside their line, in the text the blocks are of. */
export const strayMarks = (text: string, blocks: CodeBlock[]): string[] => {
  const lines = text.split("\n");
  return blocks.flatMap(({ marks = [] }) =>
    marks
      .filter(({ line, column, length }) => column + length > (lines[line - 1] ?? "").length)
      .map(({ line, column, length }) => `mark ${line}:${column}+${length}`),
  );
};

const depthOf = (blocks: CodeBlock[]): number => {
  const depths: number[] = [];
  for (const { parent } of blocks) depths.push(parent === null ? 1 : depths[parent]! + 1);
  return Math.max(...depths);
};

const testDamage = ({ file, language, damages }: DamageFixture): void => {
  void test(`${file}: damage never shows a block that isn't there`, async () => {
    const text = fixture(file);
    const parser = await parserFor(language);
    const whole = parser.parse(text)!;
    assert.equal(whole.rootNode.hasError, false, "the fixture itself must parse");
    whole.delete();
    const original = (await engine.extractBlocks(text, language))!;
    assert.ok(depthOf(original) >= 5, "the fixture must nest five deep");
    assert.deepEqual(strayMarks(text, original), []);
    const closes = new Map(original.map((block) => [nameOf(block), block.close]));

    /** Without a word before it, a block can start later on its line, over the same lines. */
    const linesOf = ({ kind, start, close }: CodeBlock): string => `${kind} ${start.line}-${close}`;
    const spans = new Set(original.map(linesOf));

    const wrong: string[] = [];
    let keptInDamaged = 0;
    for (const [name, places, replace, isOther] of damages) {
      const found = [...text.matchAll(places)];
      assert.ok(found.length > 0, `no place for ${name}`);
      const count = Math.min(PLACES, found.length);
      for (let i = 0; i < count; i++) {
        const { 0: token, index: at } = found[Math.floor((i * found.length) / count)]!;
        const put = replace(token);
        const damaged = text.slice(0, at) + put + text.slice(at + token.length);
        const tree = parser.parse(damaged)!;
        const { hasError } = tree.rootNode;
        tree.delete();
        if (!hasError && isOther) continue;
        const line = text.slice(0, at).split("\n").length;
        const column = at - (text.lastIndexOf("\n", at - 1) + 1);
        const blocks = await engine.extractBlocks(damaged, language);
        wrong.push(...strayMarks(damaged, blocks ?? []));
        for (const block of blocks ?? []) {
          keptInDamaged++;
          // What follows the damage on its line has moved along it.
          const moved =
            block.start.line === line && block.start.column >= column
              ? block.start.column + token.length - put.length
              : block.start.column;
          const close = closes.get(nameOf(block, moved)) ?? closes.get(nameOf(block));
          // A line moved out of a block does end it there, whatever error comes later.
          const right =
            block.close === close ||
            spans.has(linesOf(block)) ||
            (name === LESS_INDENTATION && close !== undefined && block.close < close);
          if (!right) {
            wrong.push(
              `${file}:${line}: ${name} ${JSON.stringify(token)}: ${nameOf(block)}-${block.close}, not ${close}`,
            );
          }
        }
      }
    }
    assert.deepEqual(wrong, []);
    assert.ok(keptInDamaged > 0, "blocks away from the damage are kept");
    parser.delete();
  });
};

const OURS = "<<<<<<< HEAD";
const BETWEEN = "=======";
const THEIRS = ">>>>>>> other";

/** One side of a conflict: its blocks, and the line each line of the conflicted text has in it. */
interface Side {
  closes: Map<string, number>;
  lineOf: (line: number) => number | null;
}

/** What `lines` from `at` become in the other branch. */
const CONFLICTS: [name: string, length: number, theirs: (lines: string[]) => string[]][] = [
  ["a line that is there twice in the other branch", 1, (lines) => [...lines, ...lines]],
  ["lines that are not in the other branch", 3, () => []],
  ["the same lines in both", 5, (lines) => lines],
];

const testConflicts = ({ file, language }: DamageFixture): void => {
  void test(`${file}: conflict markers never show a block that isn't there`, async () => {
    const lines = fixture(file).trimEnd().split("\n");
    const parser = await parserFor(language);

    const sideOf = async (text: string[], lineOf: Side["lineOf"]): Promise<Side | null> => {
      const tree = parser.parse(`${text.join("\n")}\n`)!;
      const { hasError } = tree.rootNode;
      tree.delete();
      if (hasError) return null;
      const blocks = (await engine.extractBlocks(`${text.join("\n")}\n`, language))!;
      return { closes: new Map(blocks.map((block) => [nameOf(block), block.close])), lineOf };
    };

    const wrong: string[] = [];
    let conflicts = 0;
    for (const [name, length, theirsOf] of CONFLICTS) {
      for (let i = 0; i < PLACES; i++) {
        const at = Math.floor((i * (lines.length - length)) / PLACES);
        const before = lines.slice(0, at);
        const ours = lines.slice(at, at + length);
        const theirs = theirsOf(ours);
        const after = lines.slice(at + length);
        const text = [...before, OURS, ...ours, BETWEEN, ...theirs, THEIRS, ...after];
        const ourStart = at + 1;
        const theirStart = ourStart + ours.length + 1;
        const afterStart = theirStart + theirs.length + 1;

        const sides = [
          await sideOf([...before, ...ours, ...after], (line) => {
            if (line <= at) return line;
            if (line > ourStart && line < theirStart) return line - 1;
            return line > afterStart ? line - 3 - theirs.length : null;
          }),
          await sideOf([...before, ...theirs, ...after], (line) => {
            if (line <= at) return line;
            if (line > theirStart && line < afterStart) return line - 2 - ours.length;
            return line > afterStart ? line - 3 - ours.length : null;
          }),
        ].filter((side) => side !== null);

        const blocks = await engine.extractBlocks(`${text.join("\n")}\n`, language);
        wrong.push(...strayMarks(text.join("\n"), blocks ?? []));
        conflicts++;
        for (const block of blocks ?? []) {
          // The sides that have both ends of the block.
          const having = sides.filter(
            ({ lineOf }) => lineOf(block.start.line) !== null && lineOf(block.close) !== null,
          );
          const right = having.every(({ closes, lineOf }) => {
            const start = { ...block.start, line: lineOf(block.start.line)! };
            return closes.get(nameOf({ ...block, start })) === lineOf(block.close);
          });
          if (having.length === 0 || !right) {
            wrong.push(`${file}:${at + 1}: ${name}: ${nameOf(block)}-${block.close}`);
          }
        }
      }
    }
    assert.ok(conflicts > 0);
    assert.deepEqual(wrong, []);
    parser.delete();
  });
};

/** Adds the tests of a fixture: broken in one place at a time, and with conflict markers in it. */
export const testDamagedCode = (fixtures: DamageFixture[]): void => {
  for (const given of fixtures) {
    testDamage(given);
    testConflicts(given);
  }
};
