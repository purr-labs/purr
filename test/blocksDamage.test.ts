import { test } from "node:test";
import assert from "node:assert/strict";

import { engine, outline } from "./helpers/blocks.ts";
import {
  cut,
  fixture,
  keywords,
  LESS_INDENTATION,
  parsesAsOther,
  PUNCTUATION,
  strayMarks,
  testDamagedCode,
  type Damage,
} from "./helpers/blockDamage.ts";

const ARROW: Damage = ["arrow", /=>/g, cut];

const SCRIPT_KEYWORDS =
  "if|for|while|switch|case|try|catch|function|class|return|const|async|new|static|interface|enum|type|break";

/** Without them, braces are a statement and `default:` is a label. */
const SCRIPT_OTHER = parsesAsOther(keywords("else|default|do|finally"));

testDamagedCode([
  {
    file: "service.ts",
    language: "typescript",
    lines: [67],
    otherCode: ['67: misspelt keyword "if"'],
    damages: [...PUNCTUATION, ARROW, ...keywords(SCRIPT_KEYWORDS), ...SCRIPT_OTHER],
  },
  {
    file: "menu.tsx",
    language: "tsx",
    damages: [
      ...PUNCTUATION,
      ARROW,
      ...keywords(SCRIPT_KEYWORDS),
      ...SCRIPT_OTHER,
      ["missing closing tag", /<\/\w*>/g, cut],
      ["missing opening tag", /<\w*>/g, cut],
      ["opening tag without a name", /(?<=^\s*)<\w+/gm, () => "<"],
      ["unclosed opening tag", /(?<=<\w+[^\n]*|^\s*)\/?>$/gm, cut],
    ],
  },
  {
    file: "parser.py",
    language: "python",
    lines: [88],
    otherCode: ['88: missing keyword "if"'],
    damages: [
      ...PUNCTUATION,
      ...keywords(
        "if|elif|else|for|while|in|try|except|finally|match|case|def|class|return|with|lambda",
      ),
      [LESS_INDENTATION, /^ {4,}(?=\S)/gm, (indent) => indent.slice(4)],
      ...parsesAsOther([["more indentation", /^ {4,}(?=\S)/gm, (indent) => `${indent}    `]]),
    ],
  },
  {
    file: "server.go",
    language: "go",
    lines: [192, 194, 196],
    damages: [
      ...PUNCTUATION,
      ...keywords(
        "if|range|switch|select|case|func|return|defer|go|type|var|struct|interface|break",
      ),
      // Without them, braces are a statement and `default:` is a label.
      ...parsesAsOther(keywords("else|default|for")),
    ],
  },
]);

// Blocks the whole file doesn't have that are right for the code as broken. The damage trial leaves
// these places out.
void test("damage that makes other code, with the blocks of that code", async () => {
  // Without its `if` the body of the closure reads as an object with a method, over the same lines.
  const script = ["a.push((b) => {", "  i (b.c) {", "    go();", "  }", "});"];
  assert.equal(
    await outline("typescript", script.join("\n")),
    "callback 1-5\n  object 1-5\n    method 2-4",
  );
  // The space left of `if line:` indents it more than the line after, which then ends the block.
  const python = ["if a:", "     line:", "        b = 1", "    go()"];
  assert.equal(await outline("python", python.join("\n")), "if 1-3");
  // A loop that lost its label, or has a conflict marker below it, starts at its own line.
  const go = ["package p", "func f() {", "ports", "  for {", "    a()", "  }", "}"];
  assert.equal(await outline("go", go.join("\n")), "function 2-7\n  loop 4-6");
});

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
