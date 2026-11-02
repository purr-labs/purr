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

void test("languageFor knows files by name: Dockerfiles, Makefiles, dotfiles", () => {
  const cases: [string, string | null][] = [
    ["Dockerfile", "dockerfile"],
    ["docker/Dockerfile", "dockerfile"],
    ["deploy.v2/Dockerfile", "dockerfile"],
    ["Dockerfile.prod", "dockerfile"],
    ["api.Dockerfile", "dockerfile"],
    ["api.dockerfile", "dockerfile"],
    ["Containerfile", "dockerfile"],
    ["Containerfile.dev", "dockerfile"],
    ["Dockerfile.md", "markdown"],
    ["Dockerfile.bak", null],
    ["Makefile", "makefile"],
    ["src/GNUmakefile", "makefile"],
    ["rules.mk", "makefile"],
    ["Gemfile", "ruby"],
    [".env", "bash"],
    ["app/.env.local", "bash"],
    [".zshrc", "bash"],
    ["a.b/README", null],
  ];
  for (const [path, language] of cases) assert.equal(languageFor(path), language, path);
});

void test("languageFor knows C, C++, C#, Swift, PHP and the extra JS/TS/HTML/shell extensions", () => {
  const cases: [string, string][] = [
    ["main.c", "c"],
    ["lib.h", "cpp"],
    ["lib.cc", "cpp"],
    ["lib.hpp", "cpp"],
    ["App.cs", "csharp"],
    ["View.swift", "swift"],
    ["index.php", "php-template"],
    ["eslint.config.cjs", "javascript"],
    ["vite.config.mts", "typescript"],
    ["a.cts", "typescript"],
    ["page.htm", "xml"],
    ["run.bash", "bash"],
  ];
  for (const [path, language] of cases) assert.equal(languageFor(path), language, path);
});

void test("a Dockerfile highlights its instructions and the shell inside RUN", () => {
  const lines = highlightLines(
    'FROM node:22 AS build\nRUN if [ -n "$X" ]; then echo hi; fi\n',
    languageFor("Dockerfile"),
  )!;
  assert.match(lines[0]!, /<span class="hljs-keyword">FROM<\/span>/);
  assert.match(lines[1]!, /<span class="hljs-keyword">RUN<\/span>/);
  assert.match(lines[1]!, /<span class="hljs-keyword">then<\/span>/);
});

void test("a Makefile highlights its targets", () => {
  const lines = highlightLines("build: deps\n\tgo build ./...\n", languageFor("Makefile"))!;
  assert.match(lines[0]!, /^<span class="hljs-section">build: deps<\/span>$/);
});

void test("a PHP file highlights both its PHP and the HTML around it", () => {
  const lines = highlightLines(
    "<ul>\n<?php foreach ($items as $i): ?>\n  <li><?= $i ?></li>\n<?php endforeach; ?>\n</ul>\n",
    languageFor("index.php"),
  )!;
  assert.match(lines[0]!, /<span class="hljs-name">ul<\/span>/);
  assert.match(lines[1]!, /<span class="hljs-keyword">foreach<\/span>/);
  assert.match(lines[2]!, /<span class="hljs-name">li<\/span>/);
});
