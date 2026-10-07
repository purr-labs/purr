import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  escapeHtml,
  highlight,
  highlightLines,
  languageFor,
  MAX_HIGHLIGHT_LINE,
} from "@purr/highlight";

void test("one self-contained HTML string per line, numbered like the blob", () => {
  const lines = highlightLines("const a = 1;\nconst b = 2;\n", "typescript");
  assert.equal(lines?.length, 2);
  assert.ok(lines);
  assert.match(lines[0]!, /hljs-keyword/);
  assert.match(lines[1]!, /b/);
});

void test("a scope open across a line break is closed and reopened, so each line stands alone", () => {
  const lines = highlightLines("/* one\ntwo\nthree */\nconst x = 1;\n", "typescript")!;
  for (const line of lines.slice(0, 3)) {
    assert.match(line, /^<span class="hljs-comment">.*<\/span>$/);
    assert.equal((line.match(/<span/g) ?? []).length, (line.match(/<\/span>/g) ?? []).length);
  }
  assert.doesNotMatch(lines[3]!, /hljs-comment/);
});

void test("a line past the length cap renders as escaped text", () => {
  const long = `const s = "${"x".repeat(MAX_HIGHLIGHT_LINE)}";`;
  const lines = highlightLines(`const a = 1;\n${long}\nconst b = <T>2;\n`, "typescript")!;
  assert.equal(lines[1], escapeHtml(long));
  assert.match(lines[0]!, /hljs-keyword/);
});

void test("no language, no highlighting; snippets and paths as before", () => {
  assert.equal(highlightLines("a\nb\n", null), null);
  assert.equal(languageFor("src/a.tsx"), "typescript");
  assert.equal(languageFor("README"), null);
  assert.equal(highlight("<b>", null), "&lt;b&gt;");
});

void test("languageFor ignores Object.prototype names", () => {
  for (const prop of [
    "x.constructor",
    "x.toString",
    "x.valueOf",
    "x.hasOwnProperty",
    "x.__proto__",
    "x.isPrototypeOf",
  ]) {
    assert.equal(languageFor(prop), null, `expected null for ${prop}`);
  }
});
