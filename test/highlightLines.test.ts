import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  escapeHtml,
  highlight,
  highlightLines,
  languageFor,
  languageForFence,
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
  assert.equal(languageFor("src/a.tsx"), "tsx");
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

void test("a .ts angle-bracket cast is a type, not a JSX tag, so the code after it still highlights", () => {
  for (const cast of ["<Order['items']>[", "<A | B>value", "<typeof x>value", "<Item[]>list"]) {
    const lines = highlightLines(`const a = ${cast};\nconst b = 1;\n`, languageFor("a.ts"))!;
    assert.match(lines[1]!, /<span class="hljs-keyword">const<\/span>/, cast);
  }
});

void test(".tsx and .js still highlight JSX, and .ts still highlights html`` templates", () => {
  const tsx = highlightLines('const a = <div className="x">hi</div>;\n', languageFor("a.tsx"))!;
  assert.match(tsx[0]!, /<span class="hljs-name">div<\/span>/);
  const js = highlightLines('const a = <div className="x">hi</div>;\n', languageFor("a.js"))!;
  assert.match(js[0]!, /<span class="hljs-name">div<\/span>/);
  const ts = highlightLines("const t = html`<b>${x}</b>`;\n", languageFor("a.ts"))!;
  assert.match(ts[0]!, /<span class="hljs-name">b<\/span>/);
});

void test("an apostrophe in a comment inside braces in a parameter list stays in the comment", () => {
  const typed =
    "function f(props: {\n  /** the reader's place */\n  a: number;\n}) {\n  return 1;\n}\nconst after = 2;\n";
  const plain =
    "function f(o = {\n  // the reader's place\n  a: 1,\n}) {\n  return o;\n}\nconst after = 2;\n";
  for (const [path, code] of [
    ["a.ts", typed],
    ["a.tsx", typed],
    ["a.js", plain],
  ] as const) {
    const lines = highlightLines(code, languageFor(path))!;
    assert.match(lines[1]!, /<span class="hljs-comment">/, path);
    assert.equal(
      lines[6],
      '<span class="hljs-keyword">const</span> after = <span class="hljs-number">2</span>;',
      path,
    );
  }
});

void test("languageForFence resolves fence info strings, extensions, and common aliases", () => {
  const cases: [string, string | null][] = [
    ["ts", "typescript"],
    ["typescript", "typescript"],
    ["tsx", "tsx"],
    ["js", "javascript"],
    ["javascript", "javascript"],
    ["jsx", "javascript"],
    ["py", "python"],
    ["python", "python"],
    ["sh", "bash"],
    ["bash", "bash"],
    ["shell", "bash"],
    ["zsh", "bash"],
    ["yml", "yaml"],
    ["yaml", "yaml"],
    ["md", "markdown"],
    ["markdown", "markdown"],
    ["rs", "rust"],
    ["rust", "rust"],
    ["go", "go"],
    ["golang", "go"],
    ["rb", "ruby"],
    ["ruby", "ruby"],
    ["kt", "kotlin"],
    ["kotlin", "kotlin"],
    ["cs", "csharp"],
    ["csharp", "csharp"],
    ["c#", "csharp"],
    ["cpp", "cpp"],
    ["c++", "cpp"],
    ["c", "c"],
    ["dockerfile", "dockerfile"],
    ["docker", "dockerfile"],
    ["makefile", "makefile"],
    ["make", "makefile"],
    ["php", "php-template"],
    ["toml", "ini"],
    ["ini", "ini"],
    ["graphql", "graphql"],
    ["gql", "graphql"],
    ["json", "json"],
    ["jsonc", "json"],
    ["html", "xml"],
    ["xml", "xml"],
    ['  TS title="src/app.ts" linenos ', "typescript"],
    ["Python   extra", "python"],
    ["", null],
    ["   ", null],
    ["unknown", null],
    ["suggestion", null],
    ["constructor", null],
    ["__proto__", null],
    ["toString", null],
  ];
  for (const [info, expected] of cases) {
    assert.equal(languageForFence(info), expected, `info=${JSON.stringify(info)}`);
  }
});
