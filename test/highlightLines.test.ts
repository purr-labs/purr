import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { escapeHtml, isDockerfile, languageFor, languageForFence } from "@purr/highlight";

import {
  HIGHLIGHTER_VERSION,
  MAX_HIGHLIGHT_CHARS,
  MAX_HIGHLIGHT_LINE,
} from "../src/highlight/policy.ts";

void test("languageFor and escapeHtml handle null, markup characters, and unknown paths", () => {
  assert.equal(languageFor("src/a.tsx"), "tsx");
  assert.equal(languageFor("README"), null);
  assert.equal(languageFor(null), null);
  assert.equal(
    escapeHtml("<b class=\"x\">'&'</b>"),
    "&lt;b class=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/b&gt;",
  );
  assert.equal(MAX_HIGHLIGHT_LINE, 2000);
  assert.equal(MAX_HIGHLIGHT_CHARS, 2_000_000);
});

const walkTs = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
};

void test("HIGHLIGHTER_VERSION embeds the installed web-tree-sitter version and grammars version", () => {
  const wtsPkgPath = fileURLToPath(import.meta.resolve("web-tree-sitter/package.json"));
  const wtsPkg: unknown = JSON.parse(readFileSync(wtsPkgPath, "utf8"));
  assert.ok(
    wtsPkg &&
      typeof wtsPkg === "object" &&
      "version" in wtsPkg &&
      typeof wtsPkg.version === "string",
  );
  assert.equal(wtsPkg.version, "0.27.2");
  assert.equal(HIGHLIGHTER_VERSION, `ts-${wtsPkg.version}-grammars-0.3.0-roles-4`);
});

void test("only src/highlightWorker.ts in src/ imports src/highlight/engine.ts, and @purr/highlight is pure", () => {
  const pkgJson: unknown = JSON.parse(
    readFileSync(
      fileURLToPath(new URL("../packages/highlight/package.json", import.meta.url)),
      "utf8",
    ),
  );
  assert.ok(pkgJson && typeof pkgJson === "object");
  assert.equal("dependencies" in pkgJson, false);
  assert.equal("devDependencies" in pkgJson, false);

  const srcDir = fileURLToPath(new URL("../src", import.meta.url));

  const importers: string[] = [];
  for (const file of walkTs(srcDir)) {
    const rel = file.slice(srcDir.length + 1).replace(/\\/g, "/");
    if (rel === "highlight/engine.ts") continue;
    const content = readFileSync(file, "utf8");
    if (content.includes("highlight/engine") || content.includes("web-tree-sitter")) {
      importers.push(rel);
    }
  }
  assert.deepEqual(importers, ["highlightWorker.ts"]);

  const webAssetsDir = fileURLToPath(new URL("../web/dist/assets", import.meta.url));
  for (const name of readdirSync(webAssetsDir)) {
    if (!name.endsWith(".js")) continue;
    const js = readFileSync(join(webAssetsDir, name), "utf8");
    assert.equal(js.includes("web-tree-sitter"), false, `${name} must not bundle web-tree-sitter`);
    assert.equal(js.includes("registerLanguage"), false, `${name} must not bundle highlight.js`);
  }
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
  assert.equal(isDockerfile("Dockerfile"), true);
  assert.equal(isDockerfile("Dockerfile.md"), false);
});

void test("languageFor knows C, C++, C#, Swift, PHP and the extra JS/TS/HTML/shell extensions", () => {
  const cases: [string, string][] = [
    ["main.c", "c"],
    ["lib.h", "cpp"],
    ["lib.cc", "cpp"],
    ["lib.hpp", "cpp"],
    ["App.cs", "csharp"],
    ["View.swift", "swift"],
    ["pool.blood", "blood"],
    ["index.php", "php-template"],
    ["eslint.config.cjs", "javascript"],
    ["vite.config.mts", "typescript"],
    ["a.cts", "typescript"],
    ["page.htm", "html"],
    ["page.html", "html"],
    ["icon.svg", "xml"],
    ["Cargo.toml", "toml"],
    ["settings.ini", "ini"],
    ["run.bash", "bash"],
  ];
  for (const [path, language] of cases) assert.equal(languageFor(path), language, path);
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
    ["blood", "blood"],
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
    ["toml", "toml"],
    ["ini", "ini"],
    ["graphql", "graphql"],
    ["gql", "graphql"],
    ["json", "json"],
    ["jsonc", "json"],
    ["html", "html"],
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
