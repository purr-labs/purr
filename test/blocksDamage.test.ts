import { test } from "node:test";
import assert from "node:assert/strict";

import { engine } from "./helpers/blocks.ts";
import {
  cut,
  fixture,
  keywords,
  LESS_INDENTATION,
  PUNCTUATION,
  strayMarks,
  testDamagedCode,
  type Damage,
} from "./helpers/blockDamage.ts";

const ARROW: Damage = ["arrow", /=>/g, cut];

const SCRIPT_KEYWORDS =
  "if|else|for|while|do|switch|case|default|try|catch|finally|function|class|return|const|async|new|static|interface|enum|type|break";

testDamagedCode([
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
      ...keywords(
        "if|else|for|range|switch|select|case|default|func|return|defer|go|type|var|struct|interface|break",
      ),
    ],
  },
]);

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
