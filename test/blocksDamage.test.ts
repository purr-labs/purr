import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Language, Parser } from "web-tree-sitter";

import type { CodeBlock } from "@purr/api-types";

import { createEngine } from "../src/highlight/engine.ts";
import { grammarForLanguage } from "../src/highlight/policy.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";

// Damages one place at a time in code whose blocks are known, and checks that no block shown for
// the damaged code is one the code never had.

const engine = createEngine({ grammarsDir: testGrammarsDir() });

/** At most this many places per kind of damage, spread evenly over the file. */
const PLACES = 25;

type Damage = [name: string, places: RegExp, replace: (token: string) => string];

const cut = (): string => "";
const misspell = (token: string): string => token.slice(0, -1);

const PUNCTUATION: Damage[] = [
  ["brace", /[{}]/g, cut],
  ["parenthesis", /[()]/g, cut],
  ["square bracket", /[[\]]/g, cut],
  ["colon", /:/g, cut],
];

const ARROW: Damage = ["arrow", /=>/g, cut];

const LESS_INDENTATION = "less indentation";

const keywords = (words: string): Damage[] => [
  ["misspelt keyword", new RegExp(`\\b(?:${words})\\b`, "g"), misspell],
  ["missing keyword", new RegExp(`\\b(?:${words})\\b`, "g"), cut],
];

const SCRIPT_KEYWORDS =
  "if|else|for|while|do|switch|case|default|try|catch|finally|function|class|return|const|async|new";

const FIXTURES: { file: string; language: string; damages: Damage[] }[] = [
  {
    file: "service.ts",
    language: "typescript",
    damages: [...PUNCTUATION, ARROW, ...keywords(SCRIPT_KEYWORDS)],
  },
  {
    file: "menu.tsx",
    language: "tsx",
    damages: [
      ...PUNCTUATION,
      ARROW,
      ...keywords(SCRIPT_KEYWORDS),
      ["missing closing tag", /<\/\w*>/g, cut],
      ["missing opening tag", /<\w*>/g, cut],
      ["opening tag without a name", /(?<=^\s*)<\w+/gm, () => "<"],
      ["unclosed opening tag", /(?<=<\w+[^\n]*|^\s*)\/?>$/gm, cut],
    ],
  },
  {
    file: "parser.py",
    language: "python",
    damages: [
      ...PUNCTUATION,
      ...keywords(
        "if|elif|else|for|while|in|try|except|finally|match|case|def|class|return|with|lambda",
      ),
      [LESS_INDENTATION, /^ {4,}(?=\S)/gm, (indent) => indent.slice(4)],
      ["more indentation", /^ {4,}(?=\S)/gm, (indent) => `${indent}    `],
    ],
  },
  {
    file: "server.go",
    language: "go",
    damages: [
      ...PUNCTUATION,
      ...keywords("if|else|for|range|switch|select|case|default|func|return|defer|go|type|var"),
    ],
  },
];

const fixture = (file: string): string =>
  readFileSync(join(process.cwd(), "test", "fixtures", "blocks", `${file}.txt`), "utf8");

const parserFor = async (language: string): Promise<Parser> => {
  const grammar = grammarForLanguage(language)!;
  // The engine loads the parser's runtime with its first file.
  await engine.extractBlocks("", language);
  const parser = new Parser();
  parser.setLanguage(
    await Language.load(readFileSync(join(testGrammarsDir(), grammar, `${grammar}.wasm`))),
  );
  return parser;
};

/**
 * Where a block starts, and its kind. A method is a function here: which of the two it is depends
 * on the class around it, and when that is what was damaged, the lines are still the function's.
 */
const nameOf = ({ kind, start }: CodeBlock, column = start.column): string =>
  `${kind === "method" ? "function" : kind} ${start.line}:${column}`;

/** The marks that are not inside their line, in the text the blocks are of. */
const strayMarks = (text: string, blocks: CodeBlock[]): string[] => {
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

for (const { file, language, damages } of FIXTURES) {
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

    const wrong: string[] = [];
    let keptInDamaged = 0;
    for (const [name, places, replace] of damages) {
      const found = [...text.matchAll(places)];
      const count = Math.min(PLACES, found.length);
      let broken = 0;
      for (let i = 0; i < count; i++) {
        const { 0: token, index: at } = found[Math.floor((i * found.length) / count)]!;
        const put = replace(token);
        const damaged = text.slice(0, at) + put + text.slice(at + token.length);
        const tree = parser.parse(damaged)!;
        const { hasError } = tree.rootNode;
        tree.delete();
        // Damage that still parses is other code, whose blocks are rightly others.
        if (!hasError) continue;
        broken++;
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
            (name === LESS_INDENTATION && close !== undefined && block.close < close);
          if (!right) {
            wrong.push(
              `${file}:${line}: ${name} ${JSON.stringify(token)}: ${nameOf(block)}-${block.close}, not ${close}`,
            );
          }
        }
      }
      assert.ok(broken > 0, `no ${name} was an error`);
    }
    assert.deepEqual(wrong, []);
    assert.ok(keptInDamaged > 0, "blocks away from the damage are kept");
    parser.delete();
  });
}

void test("menu.tsx: a line break anywhere in a tag leaves every mark inside its line", async () => {
  const text = fixture("menu.tsx");
  let marked = 0;
  for (const { index } of text.matchAll(/(?<=<\/?)(?=[\w>])|(?<=<\/?\w+)(?=[\s/>])/g)) {
    const broken = `${text.slice(0, index)}\n${text.slice(index)}`;
    const blocks = (await engine.extractBlocks(broken, "tsx")) ?? [];
    marked += blocks.filter((block) => block.kind === "element" && block.marks).length;
    assert.deepEqual(strayMarks(broken, blocks), [], `line break at ${index}`);
  }
  assert.ok(marked > 0);
});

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

for (const { file, language } of FIXTURES) {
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
}
