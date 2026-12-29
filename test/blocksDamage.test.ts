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
    damages: [...PUNCTUATION, ...keywords(SCRIPT_KEYWORDS)],
  },
  {
    file: "menu.tsx",
    language: "tsx",
    damages: [
      ...PUNCTUATION,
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
      ["less indentation", /^ {4,}(?=\S)/gm, (indent) => indent.slice(4)],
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

const depthOf = (blocks: CodeBlock[]): number => {
  const depths: number[] = [];
  for (const { parent } of blocks) depths.push(parent === null ? 1 : depths[parent]! + 1);
  return Math.max(...depths);
};

for (const { file, language, damages } of FIXTURES) {
  void test(`${file}: damage never shows a block that isn't there`, async () => {
    const text = readFileSync(
      join(process.cwd(), "test", "fixtures", "blocks", `${file}.txt`),
      "utf8",
    );
    const parser = await parserFor(language);
    const whole = parser.parse(text)!;
    assert.equal(whole.rootNode.hasError, false, "the fixture itself must parse");
    whole.delete();
    const original = (await engine.extractBlocks(text, language))!;
    assert.ok(depthOf(original) >= 5, "the fixture must nest five deep");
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
        for (const block of blocks ?? []) {
          keptInDamaged++;
          // What follows the damage on its line has moved along it.
          const moved =
            block.start.line === line && block.start.column >= column
              ? block.start.column + token.length - put.length
              : block.start.column;
          const close = closes.get(nameOf(block, moved)) ?? closes.get(nameOf(block));
          if (close === undefined || block.close > close) {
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
