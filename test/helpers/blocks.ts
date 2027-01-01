// What the tests of a language's blocks share.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Language, Parser, Query } from "web-tree-sitter";

import type { CodeBlock } from "@purr/api-types";

import { extractBlocks } from "../../src/blocks/extract.ts";
import { blockGrammarFor, type BlockGrammar } from "../../src/blocks/grammars.ts";
import { createEngine } from "../../src/highlight/engine.ts";
import { grammarForLanguage } from "../../src/highlight/policy.ts";
import { testGrammarsDir } from "./grammarsDir.ts";

export const engine = createEngine({ grammarsDir: testGrammarsDir() });

export const blocksOf = async (language: string, code: string | string[]): Promise<CodeBlock[]> => {
  const text = Array.isArray(code) ? code.join("\n") : code;
  const blocks = await engine.extractBlocks(text, language);
  assert.ok(blocks, "expected blocks");
  return blocks;
};

/** `kind start-close` per block, indented by depth. */
export const outlineOf = (blocks: CodeBlock[]): string => {
  const depths: number[] = [];
  return blocks
    .map(({ kind, start, close, parent }) => {
      const depth = parent === null ? 0 : depths[parent]! + 1;
      depths.push(depth);
      return `${"  ".repeat(depth)}${kind} ${start.line}-${close}`;
    })
    .join("\n");
};

/** The outline of a file's blocks, or null when it has none to give. */
export const outline = async (language: string, code: string): Promise<string | null> => {
  const blocks = await engine.extractBlocks(code, language);
  return blocks && outlineOf(blocks);
};

/** The text of a block's two marks, each from its own line. */
export const markedText = ({ marks }: CodeBlock, code: string | string[]): string[] | undefined => {
  const lines = Array.isArray(code) ? code : code.split("\n");
  return marks?.map(({ line, column, length }) => {
    const text = lines[line - 1]!;
    assert.ok(column + length <= text.length, `mark ${line}:${column}+${length}`);
    return text.slice(column, column + length);
  });
};

/** The text of a block's opener, over as many lines as it has. */
export const openerText = (
  { start, openerEnd }: Pick<CodeBlock, "start" | "openerEnd">,
  code: string[],
): string =>
  code
    .slice(start.line - 1, openerEnd.line)
    .map((line, i, lines) =>
      line.slice(i === 0 ? start.column : 0, i === lines.length - 1 ? openerEnd.column : undefined),
    )
    .join("\n");

/**
 * What a reader gets of each block, one a line: `outlineOf`, then the opener in quotes with its line
 * breaks as `/`, and the closing mark. An `else` has the lines of the branches before it that are
 * known, and `?` for the rest.
 */
export const detailsOf = (blocks: CodeBlock[], code: string[]): string[] => {
  const outlines = outlineOf(blocks).split("\n");
  return blocks.map((block, index) => {
    const { elseOf, elsePast = [], elseCut } = block;
    const opener = openerText(block, code).replaceAll(/\s*\n\s*/g, " / ");
    const closing = markedText(block, code)?.[1];
    const before = [
      ...(elseCut ? ["?"] : []),
      ...(elseOf === undefined ? [] : [blocks[elseOf]!.start.line]),
      ...elsePast.map(({ start }) => start.line),
    ];
    return [
      outlines[index],
      `"${opener}"`,
      ...(closing === undefined ? [] : [closing]),
      ...(before.length > 0 ? [`after ${before.join(", ")}`] : []),
    ].join(" ");
  });
};

const languages = new Map<string, Promise<Language>>();

const loadLanguage = async (language: string): Promise<Language> => {
  const grammar = grammarForLanguage(language)!;
  // The engine loads the parser's runtime with its first file.
  await engine.extractBlocks("", "typescript");
  return Language.load(readFileSync(join(testGrammarsDir(), grammar, `${grammar}.wasm`)));
};

/** A parser of its own for `language`, for tests that look at the tree. */
export const parserFor = async (language: string): Promise<Parser> => {
  const loaded = languages.get(language) ?? loadLanguage(language);
  languages.set(language, loaded);
  const ready = await loaded;
  const parser = new Parser();
  parser.setLanguage(ready);
  return parser;
};

/** The blocks `source` finds, in place of the language's own query. */
export const blocksByQuery = async (
  language: string,
  source: string,
  code: string[],
  grammar: Partial<BlockGrammar> = {},
): Promise<CodeBlock[] | null> => {
  const parser = await parserFor(language);
  const query = new Query(parser.language!, source);
  const tree = parser.parse(code.join("\n"))!;
  try {
    return extractBlocks(query.matches(tree.rootNode), tree.rootNode, {
      ...blockGrammarFor(grammarForLanguage(language)!),
      ...grammar,
    });
  } finally {
    tree.delete();
    query.delete();
    parser.delete();
  }
};
