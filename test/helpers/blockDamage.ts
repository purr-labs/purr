import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Node } from "web-tree-sitter";

import type { CodeBlock } from "@purr/api-types";

import { blockGrammarFor } from "../../src/blocks/grammars.ts";
import { parseDamage } from "../../src/blocks/parseErrors.ts";
import { grammarForLanguage } from "../../src/highlight/policy.ts";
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
/** What makes a block go on over the next line, such as a backslash. */
export const CONTINUATION = "continuation";
/** Damage that does end a block where it is. */
const ENDING = new Set([LESS_INDENTATION, CONTINUATION]);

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
  /** How deep its blocks are in one another, for a language where that is less than five. */
  depth?: number;
  /** Lines to break at every place, and to put a conflict at: the places spread evenly miss these. */
  lines?: number[];
  /** Damage that makes other code of it, whose blocks are right for that: `67: misspelt keyword "if"`. */
  otherCode?: string[];
  /** The grammar reports errors in it, though the code is right: what its exemptions are for. */
  hasErrors?: boolean;
}

export const fixture = (file: string): string =>
  readFileSync(join(process.cwd(), "test", "fixtures", "blocks", `${file}.txt`), "utf8");

/**
 * A method is a function here: which of the two it is depends on the class around it, and when that
 * is what was damaged, the lines are still the function's.
 */
const kindOf = (kind: CodeBlock["kind"]): string => (kind === "method" ? "function" : kind);

/** Where a block starts, and its kind. */
const nameOf = ({ kind, start }: CodeBlock): string =>
  `${kindOf(kind)} ${start.line}:${start.column}`;

/** The marks that are not inside their line, in the text the blocks are of. */
export const strayMarks = (text: string, blocks: CodeBlock[]): string[] => {
  const lines = text.split("\n");
  return blocks.flatMap(({ marks = [] }) =>
    marks
      .filter(({ line, column, length }) => column + length > (lines[line - 1] ?? "").length)
      .map(({ line, column, length }) => `mark ${line}:${column}+${length}`),
  );
};

/** The place of each `{` in the code, with that of its `}`. */
const bracesIn = (root: Node): Map<string, string> => {
  const pairs = new Map<string, string>();
  const open: string[] = [];
  const visit = (node: Node): void => {
    const place = `${node.startPosition.row + 1}:${node.startPosition.column}`;
    if (node.type === "{") open.push(place);
    else if (node.type === "}") pairs.set(open.pop()!, place);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return pairs;
};

interface Place {
  line: number;
  column: number;
}

interface Opener {
  start: Place;
  openerEnd: Place;
}

/** The block as in other text, by where that has what is at a place. */
const movedBy = (block: CodeBlock, placeOf: (place: Place) => Place): CodeBlock => {
  const { start, openerEnd, close, elsePast, marks } = block;
  return {
    ...block,
    start: placeOf(start),
    openerEnd: placeOf(openerEnd),
    elsePast: elsePast?.map((opener) => ({
      start: placeOf(opener.start),
      openerEnd: placeOf(opener.openerEnd),
    })),
    close: placeOf({ line: close, column: 0 }).line,
    marks: marks && [
      { ...marks[0], ...placeOf(marks[0]) },
      { ...marks[1], ...placeOf(marks[1]) },
    ],
  };
};

const marksOf = ({ marks }: CodeBlock): string[] =>
  (marks ?? []).map(({ line, column }) => `${line}:${column}`);

/**
 * Whether a block shown is one that is there. With the same brackets, a loop can start later than
 * that one: a label above it can be in an error. So can the name of a function that is a lambda,
 * which is then a lambda still.
 */
export const isSame = (shown: CodeBlock, block: CodeBlock): boolean => {
  if (shown.close !== block.close) return false;
  if (nameOf(shown) === nameOf(block)) return true;
  const [opening, closing] = marksOf(shown);
  const isLambda =
    shown.kind === "callback" && opening === `${shown.start.line}:${shown.start.column}`;
  return (
    ((shown.kind === "loop" && block.kind === "loop") || (isLambda && block.kind === "function")) &&
    shown.start.line >= block.start.line &&
    closing !== undefined &&
    opening === marksOf(block)[0]
  );
};

const placeName = ({ line, column }: Place): string => `${line}:${column}`;

const isBefore = (a: Place, b: Place): boolean =>
  a.line < b.line || (a.line === b.line && a.column < b.column);

/** The openers before an `else`, the nearest first, as far as it says. */
const followedBy = (block: CodeBlock, blocks: CodeBlock[]): Opener[] => {
  const openers: Opener[] = [];
  for (let at: CodeBlock | undefined = block; at;) {
    openers.push(...(at.elsePast ?? []).toReversed());
    at = at.elseOf === undefined ? undefined : blocks[at.elseOf]!;
    if (at) openers.push(at);
  }
  return openers;
};

/** Whether an `else` and all before it say what they follow, back to the `if`. */
const isCut = (block: CodeBlock, blocks: CodeBlock[]): boolean => {
  for (let at: CodeBlock | undefined = block; at;) {
    if (at.elseCut) return true;
    at = at.elseOf === undefined ? undefined : blocks[at.elseOf]!;
  }
  return false;
};

/**
 * What is wrong in what a block shown says of its opener and of the branches before it. An opener
 * that was damaged itself can end elsewhere.
 */
const wrongIn = (
  shown: CodeBlock,
  allShown: CodeBlock[],
  block: CodeBlock,
  original: CodeBlock[],
  damaged?: Place,
): string[] => {
  const wrong: string[] = [];
  const end = placeName(shown.openerEnd);
  const isTouched =
    damaged && !isBefore(damaged, block.start) && !isBefore(block.openerEnd, damaged);
  if (!isTouched && end !== placeName(block.openerEnd))
    wrong.push(`opener ends at ${end}, not ${placeName(block.openerEnd)}`);
  const said = followedBy(shown, allShown).map(({ start }) => placeName(start));
  const known = followedBy(block, original).map(({ start }) => placeName(start));
  const isWhole = isCut(shown, allShown) || said.length === known.length;
  if (!isWhole || said.some((place, i) => place !== known[i]))
    wrong.push(`follows ${said.join(", ") || "none"}, not ${known.join(", ") || "none"}`);
  return wrong;
};

/** At most `PLACES` of the numbers below `count`, spread evenly, and those of `also`. */
const placesIn = (count: number, also: number[]): Set<number> => {
  const places = Math.min(PLACES, count);
  const spread = Array.from({ length: places }, (_, i) => Math.floor((i * count) / places));
  return new Set([...spread, ...also.filter((place) => place < count)]);
};

const depthOf = (blocks: CodeBlock[]): number => {
  const depths: number[] = [];
  for (const { parent } of blocks) depths.push(parent === null ? 1 : depths[parent]! + 1);
  return Math.max(...depths);
};

const testDamage = ({
  file,
  language,
  damages,
  depth = 5,
  lines = [],
  otherCode = [],
  hasErrors = false,
}: DamageFixture): void => {
  void test(`${file}: damage never shows a block that isn't there`, async () => {
    const text = fixture(file);
    const parser = await parserFor(language);
    const grammar = blockGrammarFor(grammarForLanguage(language)!);
    const whole = parser.parse(text)!;
    assert.equal(whole.rootNode.hasError, hasErrors, "whether the fixture itself parses");
    const braces = bracesIn(whole.rootNode);
    whole.delete();
    const original = (await engine.extractBlocks(text, language))!;
    assert.ok(depthOf(original) >= depth, `the fixture must nest ${depth} deep`);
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
      const lineOf = (at: number): number => text.slice(0, at).split("\n").length;
      const also = [...found.keys()].filter((i) => lines.includes(lineOf(found[i]!.index)));
      for (const index of placesIn(found.length, also)) {
        const { 0: token, index: at } = found[index]!;
        const line = lineOf(at);
        if (otherCode.includes(`${line}: ${name} ${JSON.stringify(token)}`)) continue;
        const put = replace(token);
        const damaged = text.slice(0, at) + put + text.slice(at + token.length);
        const tree = parser.parse(damaged)!;
        // An error the grammar data lets pass is none here either.
        const { rejected, ranges } = parseDamage(tree.rootNode, grammar);
        tree.delete();
        if (!rejected && ranges.length === 0 && isOther) continue;
        const column = at - (text.lastIndexOf("\n", at - 1) + 1);
        const blocks = await engine.extractBlocks(damaged, language);
        wrong.push(...strayMarks(damaged, blocks ?? []));
        // What follows the damage on its line has moved along it.
        const allShown = (blocks ?? []).map((block) =>
          movedBy(block, (place) => ({
            line: place.line,
            column:
              place.line === line && place.column >= column + put.length
                ? place.column + token.length - put.length
                : place.column,
          })),
        );
        for (const [i, block] of (blocks ?? []).entries()) {
          keptInDamaged++;
          const shown = allShown[i]!;
          // Braces that lost what was before them are still a pair.
          const [opening, closing] = marksOf(shown);
          const isPair =
            block.kind === "scope" && closing !== undefined && braces.get(opening!) === closing;
          const close = closes.get(nameOf(shown)) ?? closes.get(nameOf(block));
          // A line moved out of a block does end it there, whatever error comes later.
          const right =
            block.close === close ||
            isPair ||
            spans.has(linesOf(block)) ||
            original.some((other) => isSame(shown, other)) ||
            (ENDING.has(name) && close !== undefined && block.close < close);
          if (!right) {
            wrong.push(
              `${file}:${line}: ${name} ${JSON.stringify(token)}: ${nameOf(block)}-${block.close}, not ${close}`,
            );
          }
          // And an `else` moved to the left is that of another `if`.
          const same = ENDING.has(name)
            ? undefined
            : original.find((other) => nameOf(other) === nameOf(shown));
          if (same)
            wrong.push(
              ...wrongIn(shown, allShown, same, original, { line, column }).map(
                (what) =>
                  `${file}:${line}: ${name} ${JSON.stringify(token)}: ${nameOf(block)}-${block.close} ${what}`,
              ),
            );
        }
      }
    }
    assert.deepEqual(wrong, []);
    assert.ok(keptInDamaged > 0, "blocks away from the damage are kept");
    parser.delete();
  });
};

const OURS = "<<<<<<< HEAD";
const BASE = "||||||| base";
const BETWEEN = "=======";
const THEIRS = ">>>>>>> other";

interface Conflict {
  name: string;
  /** How many lines are in the conflict. */
  length: number;
  /** What they are in the other branch. */
  theirs: (lines: string[]) => string[];
  /** What they were before both, where git is asked to show that. */
  base?: (lines: string[]) => string[];
}

const CONFLICTS: Conflict[] = [
  {
    name: "a line that is there twice in the other branch",
    length: 1,
    theirs: (lines) => [...lines, ...lines],
  },
  {
    name: "lines that are not in the other branch",
    length: 3,
    theirs: () => [],
    base: (lines) => lines,
  },
  { name: "the same lines in both", length: 5, theirs: (lines) => lines },
];

/** One side of a conflict: its blocks, and the line each line of the conflicted text has in it. */
interface Side {
  blocks: CodeBlock[];
  braces: Map<string, string>;
  lineOf: (line: number) => number | null;
}

const testConflicts = ({ file, language, lines: also = [], hasErrors }: DamageFixture): void => {
  void test(`${file}: conflict markers never show a block that isn't there`, async () => {
    const lines = fixture(file).trimEnd().split("\n");
    const parser = await parserFor(language);

    const read = async (text: string): Promise<Omit<Side, "lineOf"> | null> => {
      const tree = parser.parse(text)!;
      const hasError = !hasErrors && tree.rootNode.hasError;
      const braces = hasError ? new Map<string, string>() : bracesIn(tree.rootNode);
      tree.delete();
      if (hasError) return null;
      const blocks = await engine.extractBlocks(text, language);
      return blocks && { blocks, braces };
    };

    const wrong: string[] = [];
    let conflicts = 0;
    for (const { name, length, theirs, base } of CONFLICTS) {
      for (const at of placesIn(
        lines.length - length,
        also.map((line) => line - 1),
      )) {
        const before = lines.slice(0, at);
        const ours = lines.slice(at, at + length);
        const after = lines.slice(at + length);
        const parts = [
          { marker: OURS, lines: ours },
          ...(base ? [{ marker: BASE, lines: base(ours) }] : []),
          { marker: BETWEEN, lines: theirs(ours) },
        ];
        const text = [
          ...before,
          ...parts.flatMap((part) => [part.marker, ...part.lines]),
          THEIRS,
          ...after,
        ];
        const afterStart = text.length - after.length;

        const sides: Side[] = [];
        // Two of them can be the same text.
        const byText = new Map<string, Awaited<ReturnType<typeof read>>>();
        let partStart = at + 1;
        for (const { lines: part } of parts) {
          const start = partStart;
          partStart += part.length + 1;
          const sideText = `${[...before, ...part, ...after].join("\n")}\n`;
          if (!byText.has(sideText)) byText.set(sideText, await read(sideText));
          const side = byText.get(sideText);
          const lineOf = (line: number): number | null => {
            if (line <= at) return line;
            if (line > start && line <= start + part.length) return line - start + at;
            return line > afterStart ? line - afterStart + at + part.length : null;
          };
          if (side) sides.push({ ...side, lineOf });
        }

        const blocks = await engine.extractBlocks(`${text.join("\n")}\n`, language);
        wrong.push(...strayMarks(text.join("\n"), blocks ?? []));
        conflicts++;
        for (const block of blocks ?? []) {
          // The sides that have both ends of the block.
          const having = sides.filter(
            ({ lineOf }) => lineOf(block.start.line) !== null && lineOf(block.close) !== null,
          );
          const inSides = having.map((side) => {
            const inSide = (given: CodeBlock): CodeBlock =>
              movedBy(given, ({ line, column }) => ({ line: side.lineOf(line) ?? 0, column }));
            const shown = inSide(block);
            const same = side.blocks.find((other) => nameOf(other) === nameOf(shown));
            if (same && blocks)
              wrong.push(
                ...wrongIn(shown, blocks.map(inSide), same, side.blocks).map(
                  (what) => `${file}:${at + 1}: ${name}: ${nameOf(block)}-${block.close} ${what}`,
                ),
              );
            const [opening, closing] = marksOf(shown);
            const isPair =
              block.kind === "scope" &&
              closing !== undefined &&
              side.braces.get(opening!) === closing;
            if (isPair || side.blocks.some((other) => isSame(shown, other))) return "there";
            const isOther = side.blocks.some(
              (other) =>
                other.close !== shown.close &&
                (nameOf(other) === nameOf(shown) ||
                  (opening !== undefined && marksOf(other)[0] === opening)),
            );
            return isOther ? "ends elsewhere" : "not there";
          });
          // The other side can have something else here, or be broken, but not put the end elsewhere.
          const right = inSides.includes("there") && !inSides.includes("ends elsewhere");
          if (!right) {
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
