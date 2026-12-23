import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Language, Parser, Query } from "web-tree-sitter";

import { escapeHtml, languageFor, ROLE_CLASSES, type RoleClass } from "@purr/highlight";

import {
  createEngine,
  createSpanCollector,
  MARKDOWN_INLINE_MAX_CHARS,
  renderLine,
  type HighlightSpan,
} from "../src/highlight/engine.ts";
import {
  CAPTURE_ROLES,
  GRAMMAR_CAPTURE_RULES,
  GRAMMAR_IDS,
  grammarForLanguage,
  LANGUAGE_GRAMMARS,
  MAX_HIGHLIGHT_CHARS,
  MAX_HIGHLIGHT_LINE,
  resolveCapturePolicy,
  type GrammarId,
} from "../src/highlight/policy.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";
import { tmpDir } from "./helpers/tmp.ts";

const grammarsDir = testGrammarsDir();
const sharedEngine = createEngine({ grammarsDir });

const roleForCapture = (
  name: string,
  nodeType?: string,
  grammarId?: GrammarId,
  parentType?: string,
): RoleClass | null =>
  resolveCapturePolicy(
    name,
    grammarId,
    nodeType !== undefined
      ? {
          type: nodeType,
          parent: parentType !== undefined ? { type: parentType, parent: null } : null,
        }
      : undefined,
  ).role;

const stripHtml = (html: string): string =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

void test("roleForCapture resolves by longest dotted prefix and handles Markdown special punctuation", () => {
  assert.equal(ROLE_CLASSES.length, 17);
  for (const role of Object.values(CAPTURE_ROLES)) {
    assert.ok(ROLE_CLASSES.includes(role), `unexpected role ${role}`);
  }

  // Exact match and longest dotted prefix
  assert.equal(roleForCapture("keyword"), "hl-keyword");
  assert.equal(roleForCapture("keyword.conditional.ternary"), "hl-keyword");
  assert.equal(roleForCapture("conditional"), "hl-keyword");
  assert.equal(roleForCapture("repeat"), "hl-keyword");
  assert.equal(roleForCapture("include"), "hl-keyword");
  assert.equal(roleForCapture("exception"), "hl-keyword");
  assert.equal(roleForCapture("storageclass"), "hl-keyword");
  assert.equal(roleForCapture("type.qualifier"), "hl-keyword");
  assert.equal(roleForCapture("type"), "hl-type");
  assert.equal(roleForCapture("constructor"), "hl-type");
  assert.equal(roleForCapture("namespace"), "hl-type");
  assert.equal(roleForCapture("module"), "hl-type");
  assert.equal(roleForCapture("type.builtin"), "hl-builtin");
  assert.equal(roleForCapture("function.method"), "hl-fn");
  assert.equal(roleForCapture("function.method.builtin"), "hl-builtin");
  assert.equal(roleForCapture("function.builtin"), "hl-builtin");
  assert.equal(roleForCapture("constant"), "hl-attr");
  assert.equal(roleForCapture("constant.macro"), "hl-attr");
  assert.equal(roleForCapture("constant.builtin"), "hl-builtin");
  assert.equal(roleForCapture("variable"), null);
  assert.equal(roleForCapture("variable.parameter"), null);
  assert.equal(roleForCapture("variable.member"), "hl-attr");
  assert.equal(roleForCapture("variable.builtin"), "hl-builtin");
  assert.equal(roleForCapture("string"), "hl-string");
  assert.equal(roleForCapture("string.escape"), "hl-string");
  assert.equal(roleForCapture("string.regex"), "hl-string");
  assert.equal(roleForCapture("string.special"), "hl-string");
  assert.equal(roleForCapture("string.special.key"), "hl-attr");
  assert.equal(roleForCapture("string.special.symbol"), "hl-builtin");
  assert.equal(roleForCapture("character"), "hl-string");
  assert.equal(roleForCapture("character.special"), "hl-string");
  assert.equal(roleForCapture("escape"), "hl-string");
  assert.equal(roleForCapture("label"), "hl-attr");
  assert.equal(roleForCapture("comment.documentation"), "hl-comment");
  assert.equal(roleForCapture("tag.error"), "hl-tag");
  assert.equal(roleForCapture("markup.heading"), "hl-section");
  assert.equal(roleForCapture("text.title"), "hl-section");
  assert.equal(roleForCapture("markup.strong"), "hl-strong");
  assert.equal(roleForCapture("text.strong"), "hl-strong");
  assert.equal(roleForCapture("markup.italic"), "hl-emphasis");
  assert.equal(roleForCapture("text.emphasis"), "hl-emphasis");
  assert.equal(roleForCapture("markup.list"), "hl-bullet");
  assert.equal(roleForCapture("markup.quote"), "hl-quote");
  assert.equal(roleForCapture("markup.raw"), "hl-code");
  assert.equal(roleForCapture("text.literal"), "hl-code");
  assert.equal(roleForCapture("markup.link"), "hl-link");
  assert.equal(roleForCapture("text.uri"), "hl-link");
  assert.equal(roleForCapture("text.reference"), "hl-link");
  assert.equal(roleForCapture("diff.plus"), "hl-addition");
  assert.equal(roleForCapture("diff.minus"), "hl-deletion");

  // Grammar-scoped node-type disambiguation rules
  assert.equal(roleForCapture("punctuation.special", "list_marker_minus", "markdown"), "hl-bullet");
  assert.equal(roleForCapture("punctuation.special", "block_quote_marker", "markdown"), "hl-quote");
  assert.equal(roleForCapture("punctuation.special", "block_continuation", "markdown"), "hl-quote");
  assert.equal(roleForCapture("punctuation.special", "atx_h1_marker", "markdown"), "hl-section");
  assert.equal(
    roleForCapture("punctuation.special", "setext_h2_underline", "markdown"),
    "hl-section",
  );
  assert.equal(
    roleForCapture("punctuation.special", "template_substitution", "typescript"),
    "hl-keyword",
  );
  assert.equal(roleForCapture("punctuation.special", ":", "dockerfile"), null);
  assert.equal(roleForCapture("punctuation.special", "@", "dockerfile"), null);
  assert.equal(roleForCapture("punctuation.delimiter", "-", "yaml"), "hl-bullet");
  assert.equal(
    roleForCapture("punctuation.bracket", "interpolation_brace", "csharp"),
    "hl-keyword",
  );
  assert.equal(roleForCapture("type", "unit", "css"), "hl-attr");
  assert.equal(roleForCapture("type", "unit", "scss"), "hl-attr");
  assert.equal(roleForCapture("variable", "variable", "scss"), "hl-attr");
  assert.equal(roleForCapture("variable", "variable", "graphql"), "hl-attr");
  assert.equal(roleForCapture("parameter", "variable", "graphql"), "hl-attr");
  assert.equal(roleForCapture("variable.parameter", "variable", "scss"), "hl-attr");
  assert.equal(roleForCapture("variable", "plain_value", "css"), "hl-attr");
  assert.equal(roleForCapture("variable", "plain_value", "scss"), "hl-attr");
  assert.equal(roleForCapture("string", "plain_value", "scss"), null);
  assert.equal(roleForCapture("string", "plain_value", "scss", "declaration"), null);
  assert.equal(roleForCapture("string", "plain_value", "scss", "attribute_selector"), "hl-string");
  assert.equal(roleForCapture("constant.builtin", "integer_literal", "rust"), "hl-attr");
  assert.equal(roleForCapture("constant.builtin", "float_literal", "rust"), "hl-attr");
  assert.equal(roleForCapture("number", "char_literal", "c"), "hl-string");
  assert.equal(roleForCapture("number", "char_literal", "cpp"), "hl-string");
  assert.equal(roleForCapture("namespace", "package_header", "kotlin"), "hl-keyword");
  assert.equal(roleForCapture("attribute", "keyword_default", "sql"), "hl-keyword");
  assert.equal(roleForCapture("attribute", "keyword_desc", "sql"), "hl-keyword");
  assert.equal(roleForCapture("attribute", "keyword_current_timestamp", "sql"), "hl-builtin");
  assert.equal(roleForCapture("operator", "and", "python"), "hl-keyword");
  assert.equal(roleForCapture("operator", "or", "python"), "hl-keyword");
  assert.equal(roleForCapture("operator", "not", "python"), "hl-keyword");
  assert.equal(roleForCapture("operator", "in", "python"), "hl-keyword");
  assert.equal(roleForCapture("operator", "is", "python"), "hl-keyword");
  assert.equal(roleForCapture("operator", "in", "kotlin"), "hl-keyword");
  assert.equal(roleForCapture("operator", "as", "kotlin"), "hl-keyword");
  assert.equal(roleForCapture("operator", "and", "css"), "hl-keyword");
  assert.equal(roleForCapture("operator", "only", "css"), "hl-keyword");
  assert.equal(roleForCapture("operator", "+", "python"), null);

  // Unmapped captures and Object.prototype safety
  assert.equal(roleForCapture("punctuation.delimiter"), null);
  assert.equal(roleForCapture("punctuation.bracket"), null);
  assert.equal(roleForCapture("operator"), null);
  assert.equal(roleForCapture("none"), null);
  assert.equal(roleForCapture("toString"), null);
  assert.equal(roleForCapture("__proto__"), null);
});

void test("per-grammar node-type rules in GRAMMAR_CAPTURE_RULES do not apply to other grammars", async () => {
  await Parser.init();

  for (const [id, rules] of Object.entries(GRAMMAR_CAPTURE_RULES)) {
    assert.ok(
      (GRAMMAR_IDS as readonly string[]).includes(id),
      `unknown grammar ${id} in GRAMMAR_CAPTURE_RULES`,
    );
    const lang = await Language.load(readFileSync(`${grammarsDir}/${id}/${id}.wasm`));
    const query = new Query(lang, readFileSync(`${grammarsDir}/${id}/highlights.scm`, "utf8"));
    const captureSet = new Set(query.captureNames);
    for (const rule of rules ?? []) {
      assert.ok(
        captureSet.has(rule.capture),
        `rule capture @${rule.capture} not found in ${id}/highlights.scm`,
      );
      assert.ok(rule.nodeTypes.length > 0, `empty nodeTypes for @${rule.capture} in ${id}`);
      if (rule.role !== null) {
        assert.ok(
          (ROLE_CLASSES as readonly RoleClass[]).includes(rule.role),
          `invalid role ${rule.role} in ${id}`,
        );
      }
    }
    query.delete();
  }

  // A "-" punctuation.delimiter in a non-YAML grammar stays uncoloured (null)
  assert.equal(roleForCapture("punctuation.delimiter", "-", "yaml"), "hl-bullet");
  assert.equal(roleForCapture("punctuation.delimiter", "-", "javascript"), null);
  assert.equal(roleForCapture("punctuation.delimiter", "-", "typescript"), null);
  assert.equal(roleForCapture("punctuation.delimiter", "-"), null);

  // Markdown punctuation.special rules do not apply to non-Markdown grammars
  assert.equal(roleForCapture("punctuation.special", "list_marker_minus", "markdown"), "hl-bullet");
  assert.equal(
    roleForCapture("punctuation.special", "list_marker_minus", "typescript"),
    "hl-keyword",
  );
  assert.equal(roleForCapture("punctuation.special", "block_quote_marker", "markdown"), "hl-quote");
  assert.equal(
    roleForCapture("punctuation.special", "block_quote_marker", "typescript"),
    "hl-keyword",
  );

  // Dockerfile ":" / "@" punctuation.special suppression does not suppress other grammars
  assert.equal(roleForCapture("punctuation.special", ":", "dockerfile"), null);
  assert.equal(roleForCapture("punctuation.special", ":", "typescript"), "hl-keyword");

  // C# interpolation_brace rule does not apply to other grammars
  assert.equal(
    roleForCapture("punctuation.bracket", "interpolation_brace", "csharp"),
    "hl-keyword",
  );
  assert.equal(roleForCapture("punctuation.bracket", "interpolation_brace", "typescript"), null);

  // CSS/SCSS unit and plain_value rules do not apply to other grammars
  assert.equal(roleForCapture("type", "unit", "css"), "hl-attr");
  assert.equal(roleForCapture("type", "unit", "typescript"), "hl-type");
  assert.equal(roleForCapture("string", "plain_value", "scss"), null);
  assert.equal(roleForCapture("string", "plain_value", "css"), "hl-string");
  assert.equal(roleForCapture("string", "plain_value", "typescript"), "hl-string");

  // SCSS/GraphQL variable node-type rules do not apply to other grammars
  assert.equal(roleForCapture("variable", "variable", "scss"), "hl-attr");
  assert.equal(roleForCapture("variable", "variable", "graphql"), "hl-attr");
  assert.equal(roleForCapture("variable", "variable", "typescript"), null);
  assert.equal(roleForCapture("variable", "variable", "python"), null);
  assert.equal(roleForCapture("parameter", "variable", "graphql"), "hl-attr");
  assert.equal(roleForCapture("parameter", "variable", "kotlin"), null);
  assert.equal(roleForCapture("variable.parameter", "variable", "scss"), "hl-attr");
  assert.equal(roleForCapture("variable.parameter", "variable", "typescript"), null);

  // Rust integer_literal / float_literal rule does not apply to other grammars
  assert.equal(roleForCapture("constant.builtin", "integer_literal", "rust"), "hl-attr");
  assert.equal(roleForCapture("constant.builtin", "integer_literal", "typescript"), "hl-builtin");

  // C/C++ char_literal rule does not apply to other grammars
  assert.equal(roleForCapture("number", "char_literal", "c"), "hl-string");
  assert.equal(roleForCapture("number", "char_literal", "typescript"), "hl-attr");

  // Kotlin package_header rule does not apply to other grammars
  assert.equal(roleForCapture("namespace", "package_header", "kotlin"), "hl-keyword");
  assert.equal(roleForCapture("namespace", "package_header", "typescript"), "hl-type");

  // SQL keyword_* attribute rules do not apply to other grammars
  assert.equal(roleForCapture("attribute", "keyword_default", "sql"), "hl-keyword");
  assert.equal(roleForCapture("attribute", "keyword_default", "typescript"), "hl-attr");

  // Python/Kotlin/CSS word-operator rules are scoped to their respective grammars
  assert.equal(roleForCapture("operator", "in", "python"), "hl-keyword");
  assert.equal(roleForCapture("operator", "in", "kotlin"), "hl-keyword");
  assert.equal(roleForCapture("operator", "in", "css"), null);
  assert.equal(roleForCapture("operator", "in", "javascript"), null);
  assert.equal(roleForCapture("operator", "only", "css"), "hl-keyword");
  assert.equal(roleForCapture("operator", "only", "python"), null);

  // Injected layers pass their own grammarId (e.g. CSS inside HTML uses css rules, YAML fence in Markdown uses yaml rules)
  const htmlWithCssUnit = (await sharedEngine.highlightLines(
    "<style>.box { padding: 12px; }</style>\n",
    "html",
  ))!;
  assert.match(
    htmlWithCssUnit[0]!,
    /<span class="hl-attr">padding<\/span>: <span class="hl-attr">12px<\/span>;/,
  );

  const mdWithYamlFence = (await sharedEngine.highlightLines(
    "```yaml\nsteps:\n  - name: build\n```\n",
    "markdown",
  ))!;
  assert.equal(
    mdWithYamlFence[2],
    '  <span class="hl-bullet">-</span> <span class="hl-attr">name</span>: <span class="hl-string">build</span>',
  );

  const mdWithMdFence = (await sharedEngine.highlightLines(
    "# Outer\n\n```markdown\n> Quoted text\n```\n",
    "markdown",
  ))!;
  assert.equal(mdWithMdFence[3], '<span class="hl-quote">&gt; Quoted text</span>');
});

void test("every capture name across all 31 highlight queries is mapped to a role or explicitly unstyled", async () => {
  await Parser.init();
  const intentionallyUnstyled = new Set([
    "_class",
    "_function",
    "_target",
    "delimiter",
    "embedded",
    "error",
    "markup",
    "none",
    "operator",
    "parameter",
    "punctuation.bracket",
    "punctuation.delimiter",
    "spell",
    "variable",
    "variable.parameter",
  ]);

  for (const id of GRAMMAR_IDS) {
    const lang = await Language.load(readFileSync(`${grammarsDir}/${id}/${id}.wasm`));
    const query = new Query(lang, readFileSync(`${grammarsDir}/${id}/highlights.scm`, "utf8"));
    assert.ok(query.captureNames.length > 0, `expected captures in ${id}/highlights.scm`);
    for (const cap of query.captureNames) {
      const role = roleForCapture(cap);
      if (role === null) {
        assert.ok(
          intentionallyUnstyled.has(cap),
          `unrecognised unmapped capture @${cap} in ${id}/highlights.scm`,
        );
      } else {
        assert.ok(
          (ROLE_CLASSES as readonly RoleClass[]).includes(role),
          `invalid role ${role} for @${cap} in ${id}`,
        );
      }
    }
    query.delete();
  }
});

void test("language table covers every language languageFor returns and maps .html/.htm -> html and .toml -> toml", () => {
  assert.equal(languageFor("index.html"), "html");
  assert.equal(languageFor("page.htm"), "html");
  assert.equal(languageFor("Cargo.toml"), "toml");
  assert.equal(languageFor("pom.xml"), "xml");

  const samplePaths = [
    "a.ts",
    "a.tsx",
    "a.mts",
    "a.cts",
    "a.js",
    "a.jsx",
    "a.mjs",
    "a.cjs",
    "a.json",
    "a.css",
    "a.scss",
    "a.html",
    "a.htm",
    "a.xml",
    "a.md",
    "a.py",
    "a.rb",
    "Gemfile",
    "a.go",
    "a.rs",
    "a.java",
    "a.kt",
    "a.c",
    "a.h",
    "a.cpp",
    "a.cs",
    "a.swift",
    "a.php",
    "a.sh",
    ".env",
    "Makefile",
    "a.mk",
    "Dockerfile",
    "a.yml",
    "a.yaml",
    "a.sql",
    "a.graphql",
    "a.toml",
  ];

  for (const path of samplePaths) {
    const lang = languageFor(path);
    assert.ok(lang, `expected language for ${path}`);
    const grammarId = LANGUAGE_GRAMMARS[lang];
    assert.ok(grammarId, `expected grammar mapping for ${lang} (${path})`);
    assert.ok(GRAMMAR_IDS.includes(grammarId));
    assert.equal(grammarForLanguage(lang), grammarId);
  }

  // Short fence aliases resolve through the same table
  assert.equal(grammarForLanguage("ts"), "typescript");
  assert.equal(grammarForLanguage("py"), "python");
  assert.equal(grammarForLanguage("sh"), "bash");
  assert.equal(grammarForLanguage("yml"), "yaml");
  assert.equal(grammarForLanguage("unknown"), null);
  assert.equal(grammarForLanguage("constructor"), null);
  assert.equal(grammarForLanguage(null), null);
});

const GOLDEN_SNIPPETS: Record<
  string,
  { code: string; expected: [lineIndex: number, pattern: RegExp][] }
> = {
  typescript: {
    code: "interface User { id: number; name: string; }\nexport function greet(u: User): string {\n  return u.name;\n}\n",
    expected: [
      [0, /<span class="hl-keyword">interface<\/span> <span class="hl-type">User<\/span>/],
      [0, /<span class="hl-attr">id<\/span>: <span class="hl-builtin">number<\/span>/],
      [
        1,
        /<span class="hl-keyword">export<\/span> <span class="hl-keyword">function<\/span> <span class="hl-fn">greet<\/span>\(u: <span class="hl-type">User<\/span>\)/,
      ],
      [2, /<span class="hl-keyword">return<\/span> u\.<span class="hl-attr">name<\/span>;/],
    ],
  },
  tsx: {
    code: 'export const Counter = ({ count }: Props) => (\n  <button className="btn" disabled={count > 10}>{count}</button>\n);\n',
    expected: [
      [
        0,
        /<span class="hl-keyword">export<\/span> <span class="hl-keyword">const<\/span> <span class="hl-type">Counter<\/span>/,
      ],
      [
        1,
        /&lt;<span class="hl-tag">button<\/span> <span class="hl-attr">className<\/span>=<span class="hl-string">&quot;btn&quot;<\/span> <span class="hl-attr">disabled<\/span>=\{count &gt; <span class="hl-attr">10<\/span>\}&gt;/,
      ],
    ],
  },
  javascript: {
    code: '// greeting\nexport function greet(name) {\n  console.log("hi", true, 42);\n}\n',
    expected: [
      [0, /^<span class="hl-comment">\/\/ greeting<\/span>$/],
      [
        1,
        /<span class="hl-keyword">export<\/span> <span class="hl-keyword">function<\/span> <span class="hl-fn">greet<\/span>/,
      ],
      [
        2,
        /console\.<span class="hl-fn">log<\/span>\(<span class="hl-string">&quot;hi&quot;<\/span>, <span class="hl-builtin">true<\/span>, <span class="hl-attr">42<\/span>\);/,
      ],
    ],
  },
  json: {
    code: '{\n  "name": "purr",\n  "private": true,\n  "count": 42\n}\n',
    expected: [
      [
        1,
        /<span class="hl-string">&quot;name&quot;<\/span>: <span class="hl-string">&quot;purr&quot;<\/span>/,
      ],
      [2, /<span class="hl-builtin">true<\/span>/],
      [3, /<span class="hl-attr">42<\/span>/],
    ],
  },
  css: {
    code: "@media only screen and (min-width: 768px) {\n  .diff-row:hover {\n    color: var(--fg, #1e293b);\n  }\n}\n",
    expected: [
      [
        0,
        /<span class="hl-keyword">@media<\/span> <span class="hl-keyword">only<\/span> screen <span class="hl-keyword">and<\/span> \(<span class="hl-attr">min-width<\/span>: <span class="hl-attr">768px<\/span>\)/,
      ],
      [1, /\.<span class="hl-attr">diff-row<\/span>:<span class="hl-attr">hover<\/span>/],
      [
        2,
        /<span class="hl-attr">color<\/span>: <span class="hl-fn">var<\/span>\(<span class="hl-attr">--fg<\/span>, <span class="color-swatch" style="--swatch-color:#1e293b"><\/span>#<span class="hl-string">1e293b<\/span>\);/,
      ],
    ],
  },
  scss: {
    code: "$primary: #3b82f6;\n@mixin card($r: 6px) {\n  display: flex;\n  border-radius: $r;\n}\na[data-state=open] { @include card(8px); }\n",
    expected: [
      [
        0,
        /<span class="hl-attr">\$primary<\/span>: <span class="color-swatch" style="--swatch-color:#3b82f6"><\/span>#<span class="hl-string">3b82f6<\/span>;/,
      ],
      [
        1,
        /<span class="hl-keyword">@mixin<\/span> <span class="hl-fn">card<\/span>\(<span class="hl-attr">\$r<\/span>: <span class="hl-attr">6px<\/span>\)/,
      ],
      [2, /^  <span class="hl-attr">display<\/span>: flex;$/],
      [3, /<span class="hl-attr">border-radius<\/span>: <span class="hl-attr">\$r<\/span>;/],
      [
        5,
        /<span class="hl-tag">a<\/span>\[<span class="hl-attr">data-state<\/span>=<span class="hl-string">open<\/span>\] \{ <span class="hl-keyword">@include<\/span> <span class="hl-fn">card<\/span>\(<span class="hl-attr">8px<\/span>\); \}/,
      ],
    ],
  },
  html: {
    code: '<!DOCTYPE html>\n<div class="hero">Hello</div>\n',
    expected: [
      [0, /<span class="hl-attr">&lt;!DOCTYPE html<\/span>&gt;/],
      [
        1,
        /&lt;<span class="hl-tag">div<\/span> <span class="hl-attr">class<\/span>=&quot;<span class="hl-string">hero<\/span>&quot;&gt;Hello&lt;\/<span class="hl-tag">div<\/span>&gt;/,
      ],
    ],
  },
  xml: {
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<!-- note -->\n<project name="purr"/>\n',
    expected: [
      [
        0,
        /&lt;\?<span class="hl-keyword">xml<\/span> <span class="hl-attr">version<\/span>=&quot;<span class="hl-attr">1\.0<\/span>&quot;/,
      ],
      [1, /^<span class="hl-comment">&lt;!-- note --&gt;<\/span>$/],
      [
        2,
        /&lt;<span class="hl-tag">project<\/span> <span class="hl-attr">name<\/span>=&quot;<span class="hl-string">purr<\/span>&quot;\/&gt;/,
      ],
    ],
  },
  markdown: {
    code: "# Title\n\nUse **bold**, *italic*, `code`, and [link](https://example.com).\n\n> Quote with `code` and *emphasis*\n> Second quote line\n- Item\n",
    expected: [
      [0, /<span class="hl-section">#<\/span> <span class="hl-section">Title<\/span>/],
      [2, /\*\*<span class="hl-strong">bold<\/span>\*\*/],
      [2, /\*<span class="hl-emphasis">italic<\/span>\*/],
      [2, /`<span class="hl-code">code<\/span>`/],
      [
        2,
        /\[<span class="hl-link">link<\/span>\]\(<span class="hl-link">https:\/\/example\.com<\/span>\)/,
      ],
      [
        4,
        /^<span class="hl-quote">&gt; Quote with <\/span>`<span class="hl-code">code<\/span>`<span class="hl-quote"> and <\/span>\*<span class="hl-emphasis">emphasis<\/span>\*$/,
      ],
      [5, /^<span class="hl-quote">&gt; Second quote line<\/span>$/],
      [6, /<span class="hl-bullet">- <\/span>Item/],
    ],
  },
  python: {
    code: '@dataclass\nclass Reviewer:\n    """Doc."""\n    def approve(self, items: list[int]) -> bool:\n        return any(x > 0 for x in items if not False)\n',
    expected: [
      [0, /<span class="hl-fn">@dataclass<\/span>/],
      [1, /<span class="hl-keyword">class<\/span> <span class="hl-type">Reviewer<\/span>:/],
      [2, /<span class="hl-string">&quot;&quot;&quot;Doc\.&quot;&quot;&quot;<\/span>/],
      [3, /<span class="hl-keyword">def<\/span> <span class="hl-fn">approve<\/span>/],
      [
        4,
        /<span class="hl-keyword">return<\/span> <span class="hl-builtin">any<\/span>\(x &gt; <span class="hl-attr">0<\/span> <span class="hl-keyword">for<\/span> x <span class="hl-keyword">in<\/span> items <span class="hl-keyword">if<\/span> <span class="hl-keyword">not<\/span> <span class="hl-builtin">False<\/span>\)/,
      ],
    ],
  },
  ruby: {
    code: '# Ruby\nclass PullRequest\n  attr_reader :title\n  def initialize(title = "Draft")\n    @title = title\n    { status: :ready }\n  end\nend\n',
    expected: [
      [0, /^<span class="hl-comment"># Ruby<\/span>$/],
      [1, /<span class="hl-keyword">class<\/span> <span class="hl-type">PullRequest<\/span>/],
      [2, /<span class="hl-fn">attr_reader<\/span> <span class="hl-builtin">:title<\/span>/],
      [3, /<span class="hl-keyword">def<\/span> <span class="hl-fn">initialize<\/span>/],
      [4, /<span class="hl-attr">@title<\/span>/],
      [5, /\{ <span class="hl-builtin">status<\/span>: <span class="hl-builtin">:ready<\/span> \}/],
    ],
  },
  go: {
    code: 'package main\nimport "fmt"\ntype Config struct { Port int }\nfunc main() {\n\tfmt.Println(8080)\n}\n',
    expected: [
      [0, /<span class="hl-keyword">package<\/span> main/],
      [
        1,
        /<span class="hl-keyword">import<\/span> <span class="hl-string">&quot;fmt&quot;<\/span>/,
      ],
      [
        2,
        /<span class="hl-keyword">type<\/span> <span class="hl-type">Config<\/span> <span class="hl-keyword">struct<\/span>/,
      ],
      [3, /<span class="hl-keyword">func<\/span> <span class="hl-fn">main<\/span>/],
    ],
  },
  blood: {
    code: "/// A mode.\npub enum Mode { Fast }\npub fn Mode.cost(self: Mode, n: u32) -> u32 needs { Clock } { self.base(n) + 16 }\nfn f(c: Commit) -> bool { c.additions == 0 }\nfn g() { Vec<f64>.new()\n x.r#type()\n y.r#fn<u8>()\n Vec<u8>.make<u32>()\n let n = c // note\n  .size }\n",
    expected: [
      [0, /<span class="hl-comment">\/\/\/ A mode\.<\/span>/],
      [
        1,
        /<span class="hl-keyword">pub<\/span> <span class="hl-keyword">enum<\/span> .*<span class="hl-type">Fast<\/span>/,
      ],
      [2, /<span class="hl-fn">cost<\/span>/],
      [2, /<span class="hl-keyword">needs<\/span>/],
      [2, /<span class="hl-builtin">u32<\/span>/],
      [2, /<span class="hl-builtin">self<\/span>\.<span class="hl-fn">base<\/span>/],
      [2, /<span class="hl-attr">16<\/span>/],
      // Reads of a field, and calls on a generic type or to a raw name.
      [3, /c\.<span class="hl-attr">additions<\/span> ==/],
      [4, /\.<span class="hl-fn">new<\/span>\(\)/],
      [5, /x\.<span class="hl-fn">r#type<\/span>\(\)/],
      [6, /y\.<span class="hl-fn">r#fn<\/span>/],
      [7, /\.<span class="hl-fn">make<\/span>/],
      [9, /\.<span class="hl-attr">size<\/span>/],
    ],
  },
  rust: {
    code: "#[derive(Debug)]\npub struct Commit<'a> {\n    pub oid: &'a str,\n}\npub const MAX_PARENTS: u32 = 16;\n",
    expected: [
      [0, /<span class="hl-attr">derive<\/span>\(<span class="hl-type">Debug<\/span>\)/],
      [
        1,
        /<span class="hl-keyword">pub<\/span> <span class="hl-keyword">struct<\/span> <span class="hl-type">Commit<\/span>/,
      ],
      [2, /<span class="hl-builtin">str<\/span>/],
      [4, /= <span class="hl-attr">16<\/span>;/],
    ],
  },
  java: {
    code: 'package app.purr;\npublic class DiffSummary {\n    @Override\n    public String toString() { return "ok"; }\n}\n',
    expected: [
      [0, /<span class="hl-keyword">package<\/span> app\.purr;/],
      [
        1,
        /<span class="hl-keyword">public<\/span> <span class="hl-keyword">class<\/span> <span class="hl-type">DiffSummary<\/span>/,
      ],
      [2, /@<span class="hl-attr">Override<\/span>/],
      [
        3,
        /<span class="hl-keyword">return<\/span> <span class="hl-string">&quot;ok&quot;<\/span>;/,
      ],
    ],
  },
  kotlin: {
    code: "package app.purr\nimport kotlin.io.println\nfun check(x: String): Int {\n    for (i in 1..2) {\n        if (x == 'a') try { println(x) } catch (e: Exception) {}\n    }\n    return 0\n}\n",
    expected: [
      [0, /^<span class="hl-keyword">package <\/span>app\.purr$/],
      [1, /<span class="hl-keyword">import<\/span>/],
      [
        2,
        /<span class="hl-keyword">fun<\/span> <span class="hl-fn">check<\/span>\(x: <span class="hl-builtin">String<\/span>\): <span class="hl-builtin">Int<\/span>/,
      ],
      [
        3,
        /<span class="hl-keyword">for<\/span> \(i <span class="hl-keyword">in<\/span> <span class="hl-attr">1<\/span>\.\.<span class="hl-attr">2<\/span>\)/,
      ],
      [
        4,
        /<span class="hl-keyword">if<\/span> \(x == <span class="hl-string">&#39;a&#39;<\/span>\) <span class="hl-keyword">try<\/span> \{ <span class="hl-builtin">println<\/span>\(x\) \} <span class="hl-keyword">catch<\/span>/,
      ],
    ],
  },
  c: {
    code: "#include <stdint.h>\n#define MAX_LINES 1024\nstruct Span { uint32_t start; char sep; };\nint len(const struct Span *s) { return s->sep == '\\n' ? 0 : 1; }\n",
    expected: [
      [
        0,
        /<span class="hl-keyword">#include<\/span> <span class="hl-string">&lt;stdint\.h&gt;<\/span>/,
      ],
      [1, /<span class="hl-keyword">#define<\/span> <span class="hl-attr">MAX_LINES<\/span>/],
      [2, /<span class="hl-keyword">struct<\/span> <span class="hl-type">Span<\/span>/],
      [3, /<span class="hl-type">int<\/span> <span class="hl-fn">len<\/span>/],
      [3, /<span class="hl-string">&#39;\\n&#39;<\/span>/],
    ],
  },
  cpp: {
    code: "#include <vector>\nnamespace purr {\ntemplate <typename T>\nclass Cache {\npublic:\n    explicit Cache(size_t n) : cap_(n) {}\nprivate:\n    size_t cap_ = 0;\n};\n}\n",
    expected: [
      [
        0,
        /<span class="hl-keyword">#include<\/span> <span class="hl-string">&lt;vector&gt;<\/span>/,
      ],
      [1, /<span class="hl-keyword">namespace<\/span> purr/],
      [
        2,
        /<span class="hl-keyword">template<\/span> &lt;<span class="hl-keyword">typename<\/span> <span class="hl-type">T<\/span>&gt;/,
      ],
      [3, /<span class="hl-keyword">class<\/span> <span class="hl-type">Cache<\/span>/],
    ],
  },
  csharp: {
    code: 'using System;\nnamespace Purr {\n    public record PullRequest(int Id, string Title) {\n        public string Label => $"PR #{Id}: {Title}";\n        public bool IsWip => Title.StartsWith("WIP");\n    }\n}\n',
    expected: [
      [0, /<span class="hl-keyword">using<\/span> System;/],
      [1, /<span class="hl-keyword">namespace<\/span> <span class="hl-type">Purr<\/span>/],
      [
        2,
        /<span class="hl-keyword">public<\/span> <span class="hl-keyword">record<\/span> <span class="hl-type">PullRequest<\/span>\(<span class="hl-builtin">int<\/span> Id, <span class="hl-builtin">string<\/span> Title\)/,
      ],
      [
        3,
        /<span class="hl-string">\$&quot;PR #<\/span><span class="hl-keyword">\{<\/span>Id<span class="hl-keyword">\}<\/span><span class="hl-string">: <\/span><span class="hl-keyword">\{<\/span>Title<span class="hl-keyword">\}<\/span><span class="hl-string">&quot;<\/span>;/,
      ],
      [
        4,
        /<span class="hl-fn">StartsWith<\/span>\(<span class="hl-string">&quot;WIP&quot;<\/span>\)/,
      ],
    ],
  },
  swift: {
    code: 'import Foundation\nstruct PullRequest: Codable {\n    let number: Int\n    func summary() -> String {\n        return "PR #\\(number)"\n    }\n}\n',
    expected: [
      [0, /<span class="hl-keyword">import<\/span> Foundation/],
      [
        1,
        /<span class="hl-keyword">struct<\/span> <span class="hl-type">PullRequest<\/span>: <span class="hl-type">Codable<\/span>/,
      ],
      [
        2,
        /<span class="hl-keyword">let<\/span> <span class="hl-attr">number<\/span>: <span class="hl-type">Int<\/span>/,
      ],
      [4, /<span class="hl-keyword">\\\(<\/span>number<span class="hl-keyword">\)<\/span>/],
    ],
  },
  "php-template": {
    code: '<div class="box">\n<?php\nnamespace App\\View;\necho htmlspecialchars("hi");\n?>\n</div>\n',
    expected: [
      [
        0,
        /&lt;<span class="hl-tag">div<\/span> <span class="hl-attr">class<\/span>=&quot;<span class="hl-string">box<\/span>&quot;&gt;/,
      ],
      [1, /<span class="hl-tag">&lt;\?php<\/span>/],
      [
        2,
        /<span class="hl-keyword">namespace<\/span> <span class="hl-type">App<\/span>\\<span class="hl-type">View<\/span>;/,
      ],
      [
        3,
        /<span class="hl-keyword">echo<\/span> <span class="hl-fn">htmlspecialchars<\/span>\(<span class="hl-string">&quot;hi&quot;<\/span>\);/,
      ],
    ],
  },
  bash: {
    code: '#!/usr/bin/env bash\nexport DB_URL="postgres://localhost/purr"\nrun_check() {\n  if [ -n "$DB_URL" ]; then\n    echo "ok"\n  fi\n}\n',
    expected: [
      [0, /^<span class="hl-comment">#!\/usr\/bin\/env bash<\/span>$/],
      [
        1,
        /<span class="hl-keyword">export<\/span> <span class="hl-attr">DB_URL<\/span>=<span class="hl-string">&quot;postgres:\/\/localhost\/purr&quot;<\/span>/,
      ],
      [2, /<span class="hl-fn">run_check<\/span>\(\)/],
      [3, /<span class="hl-keyword">if<\/span>.*<span class="hl-keyword">then<\/span>/],
    ],
  },
  makefile: {
    code: "# Makefile\nCC := clang\n.PHONY: build\nbuild: main.c\n\t$(CC) -o app main.c\n",
    expected: [
      [0, /^<span class="hl-comment"># Makefile<\/span>$/],
      [1, /<span class="hl-builtin">CC<\/span> := clang/],
      [2, /<span class="hl-builtin">\.PHONY<\/span>: <span class="hl-fn">build<\/span>/],
      [3, /<span class="hl-fn">build<\/span>: main\.c/],
    ],
  },
  dockerfile: {
    code: '# Image\nFROM node:22@sha256:deadbeef AS base\nENV APP_DIR="/app/${NODE_ENV}"\nRUN echo "hi"\n',
    expected: [
      [0, /^<span class="hl-comment"># Image<\/span>$/],
      [
        1,
        /^<span class="hl-keyword">FROM<\/span> node:22@sha256:deadbeef <span class="hl-keyword">AS<\/span> base$/,
      ],
      [
        2,
        /<span class="hl-keyword">ENV<\/span> APP_DIR=<span class="hl-string">&quot;\/app\/<\/span><span class="hl-keyword">\$\{<\/span><span class="hl-attr">NODE_ENV<\/span><span class="hl-keyword">\}<\/span><span class="hl-string">&quot;<\/span>/,
      ],
      [3, /<span class="hl-keyword">RUN<\/span>/],
    ],
  },
  yaml: {
    code: "# Workflow\nname: CI\non:\n  push:\n    branches:\n      - main\njobs:\n  test:\n    timeout-minutes: 15\n    continue-on-error: false\n",
    expected: [
      [0, /^<span class="hl-comment"># Workflow<\/span>$/],
      [1, /<span class="hl-attr">name<\/span>: <span class="hl-string">CI<\/span>/],
      [5, /<span class="hl-bullet">-<\/span> <span class="hl-string">main<\/span>/],
      [8, /<span class="hl-attr">timeout-minutes<\/span>: <span class="hl-attr">15<\/span>/],
      [9, /<span class="hl-attr">continue-on-error<\/span>: <span class="hl-attr">false<\/span>/],
    ],
  },
  toml: {
    code: '# Cargo.toml\n[package]\nname = "purr"\npublish = false\njobs = 4\n',
    expected: [
      [0, /^<span class="hl-comment"># Cargo\.toml<\/span>$/],
      [1, /\[<span class="hl-attr">package<\/span>\]/],
      [2, /<span class="hl-attr">name<\/span> = <span class="hl-string">&quot;purr&quot;<\/span>/],
      [3, /<span class="hl-attr">publish<\/span> = <span class="hl-attr">false<\/span>/],
      [4, /<span class="hl-attr">jobs<\/span> = <span class="hl-attr">4<\/span>/],
    ],
  },
  ini: {
    code: "; gitconfig\n[core]\nfilemode = true\n",
    expected: [
      [0, /^<span class="hl-comment">; gitconfig<\/span>$/],
      [1, /\[<span class="hl-type">core<\/span>\]/],
      [2, /<span class="hl-attr">filemode<\/span> = true/],
    ],
  },
  sql: {
    code: "-- Query\nSELECT u.id, COUNT(r.id) AS total\nFROM users AS u\nWHERE u.active = TRUE AND u.created_at >= '2026-01-01'\nORDER BY total DESC\nLIMIT 10;\n",
    expected: [
      [0, /^<span class="hl-comment">-- Query<\/span>$/],
      [
        1,
        /<span class="hl-keyword">SELECT<\/span>.*<span class="hl-fn">COUNT<\/span>.*<span class="hl-keyword">AS<\/span>/,
      ],
      [2, /<span class="hl-keyword">FROM<\/span> <span class="hl-type">users<\/span>/],
      [
        3,
        /<span class="hl-keyword">WHERE<\/span>.*<span class="hl-attr">TRUE<\/span>.*<span class="hl-string">&#39;2026-01-01&#39;<\/span>/,
      ],
      [
        4,
        /<span class="hl-keyword">ORDER<\/span> <span class="hl-keyword">BY<\/span> <span class="hl-attr">total<\/span> <span class="hl-keyword">DESC<\/span>/,
      ],
    ],
  },
  graphql: {
    code: "# GraphQL\nquery GetPR($number: Int!) {\n  pullRequest(number: $number) {\n    id\n    isDraft\n  }\n}\n",
    expected: [
      [0, /^<span class="hl-comment"># GraphQL<\/span>$/],
      [
        1,
        /<span class="hl-keyword">query<\/span> GetPR\(<span class="hl-attr">\$number<\/span>: <span class="hl-type">Int<\/span><span class="hl-keyword">!<\/span>\)/,
      ],
      [
        2,
        /<span class="hl-attr">pullRequest<\/span>\(number: <span class="hl-attr">\$number<\/span>\)/,
      ],
    ],
  },
  php_only: {
    code: "namespace App\\Service;\nfinal class DiffService {\n    public function count(string $s): int { return 1; }\n}\n",
    expected: [
      [
        0,
        /<span class="hl-keyword">namespace<\/span> <span class="hl-type">App<\/span>\\<span class="hl-type">Service<\/span>;/,
      ],
      [1, /<span class="hl-keyword">final<\/span> <span class="hl-keyword">class<\/span>/],
      [
        2,
        /<span class="hl-keyword">public<\/span> <span class="hl-keyword">function<\/span> <span class="hl-fn">count<\/span>\(<span class="hl-builtin">string<\/span> \$s\): <span class="hl-builtin">int<\/span>/,
      ],
    ],
  },
};

void test("golden snippets for every language purr names produce expected role classes", async () => {
  // Verify that every distinct language returned by languageFor is in GOLDEN_SNIPPETS
  const distinctLanguages = new Set<string>(Object.keys(LANGUAGE_GRAMMARS));
  for (const lang of distinctLanguages) {
    const grammarId = LANGUAGE_GRAMMARS[lang]!;
    const entry = GOLDEN_SNIPPETS[lang] ?? GOLDEN_SNIPPETS[grammarId];
    assert.ok(entry, `missing golden snippet for ${lang}`);
  }

  for (const [lang, { code, expected }] of Object.entries(GOLDEN_SNIPPETS)) {
    const lines = await sharedEngine.highlightLines(code, lang);
    assert.ok(lines, `expected highlighted lines for ${lang}`);
    for (const [lineIdx, pattern] of expected) {
      assert.match(lines[lineIdx]!, pattern, `${lang} line ${lineIdx}`);
    }
    // Every line must have balanced, flat spans and round-trip its text
    const rawLines = code.slice(0, -1).split("\n");
    assert.equal(lines.length, rawLines.length, `${lang} line count`);
    lines.forEach((line, i) => {
      assert.equal(
        (line.match(/<span /g) ?? []).length,
        (line.match(/<\/span>/g) ?? []).length,
        `${lang} line ${i} balanced spans`,
      );
      assert.doesNotMatch(line, /<span [^>]*>[^<]*<span /, `${lang} line ${i} must not nest spans`);
      assert.equal(stripHtml(line), rawLines[i], `${lang} line ${i} text round-trip`);
    });
  }
});

void test("runaway regressions: TS angle-bracket casts do not swallow subsequent code", async () => {
  for (const cast of ["<Foo['bar']>x", "<A | B>x", "<typeof x>y", "<Item[]>list"]) {
    const code = `const a = ${cast};\nfunction after(n: number): string {\n  return "ok";\n}\nconst b = 2;\n`;
    const lines = (await sharedEngine.highlightLines(code, "typescript"))!;
    assert.match(lines[0]!, /<span class="hl-keyword">const<\/span> a =/, cast);
    assert.match(
      lines[1]!,
      /<span class="hl-keyword">function<\/span> <span class="hl-fn">after<\/span>\(n: <span class="hl-builtin">number<\/span>\): <span class="hl-builtin">string<\/span>/,
      cast,
    );
    assert.match(
      lines[2]!,
      /<span class="hl-keyword">return<\/span> <span class="hl-string">&quot;ok&quot;<\/span>;/,
      cast,
    );
    assert.equal(
      lines[4],
      '<span class="hl-keyword">const</span> b = <span class="hl-attr">2</span>;',
      cast,
    );
  }
});

void test("runaway regressions: TSX generic arrow <T,>, generic JSX <Child<string> />, and JSX {…} expressions", async () => {
  const code = [
    "const id = <T,>(x: T): T => x;",
    "export const View = ({ items }: Props) => (",
    '  <div className="wrap">',
    "    {items.map((item) => {",
    "      const label = item.name;",
    "      return <Child<string> key={item.id} value={label} onClick={() => run(item.id)} />;",
    "    })}",
    "  </div>",
    ");",
    "const after = 1;",
    "",
  ].join("\n");

  const lines = (await sharedEngine.highlightLines(code, "tsx"))!;
  // 1. <T,>(x: T) => x generic arrow in TSX
  assert.match(
    lines[0]!,
    /<span class="hl-keyword">const<\/span> <span class="hl-fn">id<\/span> = &lt;<span class="hl-type">T<\/span>,&gt;\(x: <span class="hl-type">T<\/span>\): <span class="hl-type">T<\/span> =&gt; x;/,
  );
  // 2. Code inside JSX {…} expressions is coloured (const keyword, property, return)
  assert.match(
    lines[4]!,
    /<span class="hl-keyword">const<\/span> label = item\.<span class="hl-attr">name<\/span>;/,
  );
  // 3. Generic JSX component <Child<string> … /> and callback expression inside JSX prop
  assert.match(
    lines[5]!,
    /<span class="hl-keyword">return<\/span> &lt;<span class="hl-type">Child<\/span>&lt;<span class="hl-builtin">string<\/span>&gt; <span class="hl-attr">key<\/span>=\{item\.<span class="hl-attr">id<\/span>\} <span class="hl-attr">value<\/span>=\{label\} <span class="hl-attr">onClick<\/span>=\{\(\) =&gt; <span class="hl-fn">run<\/span>\(item\.<span class="hl-attr">id<\/span>\)\} \/&gt;;/,
  );
  // 4. Subsequent code after generic JSX stays coloured
  assert.equal(
    lines[9],
    '<span class="hl-keyword">const</span> after = <span class="hl-attr">1</span>;',
  );
});

void test("runaway regressions: apostrophe in a comment inside a parameter's object type stays in the comment", async () => {
  const typed =
    "function f(props: {\n  /** keepPreviousData's place */\n  a: number;\n}) {\n  return props.a;\n}\nconst after = 2;\n";
  for (const lang of ["typescript", "tsx"]) {
    const lines = (await sharedEngine.highlightLines(typed, lang))!;
    assert.equal(
      lines[1],
      '  <span class="hl-comment">/** keepPreviousData&#39;s place */</span>',
      lang,
    );
    assert.match(
      lines[2]!,
      /<span class="hl-attr">a<\/span>: <span class="hl-builtin">number<\/span>;/,
      lang,
    );
    assert.equal(
      lines[6],
      '<span class="hl-keyword">const</span> after = <span class="hl-attr">2</span>;',
      lang,
    );
  }
  const plain =
    "function f(o = {\n  // the reader's place\n  a: 1,\n}) {\n  return o;\n}\nconst after = 2;\n";
  const jsLines = (await sharedEngine.highlightLines(plain, "javascript"))!;
  assert.equal(jsLines[1], '  <span class="hl-comment">// the reader&#39;s place</span>');
  assert.equal(
    jsLines[6],
    '<span class="hl-keyword">const</span> after = <span class="hl-attr">2</span>;',
  );
  const jsJsx = (await sharedEngine.highlightLines(
    'const a = <div className="x">hi</div>;\n',
    "javascript",
  ))!;
  assert.match(
    jsJsx[0]!,
    /&lt;<span class="hl-tag">div<\/span> <span class="hl-attr">className<\/span>=/,
  );
});

void test("runaway regressions: every `const ` line in web/src/components/DiffPane.tsx gets hl-keyword", async () => {
  const source = readFileSync(
    fileURLToPath(new URL("../web/src/components/DiffPane.tsx", import.meta.url)),
    "utf8",
  );
  const rawLines = source.endsWith("\n") ? source.slice(0, -1).split("\n") : source.split("\n");
  const lines = (await sharedEngine.highlightLines(source, "tsx"))!;
  assert.equal(lines.length, rawLines.length);

  let constLines = 0;
  for (let i = 0; i < rawLines.length; i++) {
    if (/^\s*const\s/.test(rawLines[i]!)) {
      constLines++;
      assert.match(
        lines[i]!,
        /<span class="hl-keyword">const<\/span>/,
        `DiffPane.tsx line ${i + 1} missing hl-keyword on const`,
      );
    }
  }
  assert.ok(constLines >= 800, `expected >= 800 const lines in DiffPane.tsx, found ${constLines}`);
});

void test("injections: Markdown inline, fenced TS, unknown-language fence, TS html``, JS css``, HTML <script>/<style>, PHP in HTML", async () => {
  // 1. Markdown inline + fenced TS + unknown-language fence
  const md = [
    "# Heading",
    "",
    "Paragraph with **bold**, *italic*, `inline()`, and [docs](https://example.com).",
    "",
    "```ts",
    "const x: number = 42;",
    "```",
    "",
    "```unknownlang",
    "plain fence line",
    "```",
    "",
  ].join("\n");
  const mdLines = (await sharedEngine.highlightLines(md, "markdown"))!;
  assert.equal(
    mdLines[0],
    '<span class="hl-section">#</span> <span class="hl-section">Heading</span>',
  );
  assert.match(mdLines[2]!, /\*\*<span class="hl-strong">bold<\/span>\*\*/);
  assert.match(mdLines[2]!, /\*<span class="hl-emphasis">italic<\/span>\*/);
  assert.match(mdLines[2]!, /`<span class="hl-code">inline\(\)<\/span>`/);
  assert.match(
    mdLines[2]!,
    /\[<span class="hl-link">docs<\/span>\]\(<span class="hl-link">https:\/\/example\.com<\/span>\)/,
  );
  assert.equal(
    mdLines[5],
    '<span class="hl-keyword">const</span> x: <span class="hl-builtin">number</span> = <span class="hl-attr">42</span>;',
  );
  // Unknown language fence stays as Markdown code (hl-code)
  assert.equal(mdLines[9], '<span class="hl-code">plain fence line</span>');

  // 2. TS html`` tagged template (resets outer string styling on plain text, colours HTML tags/attrs and TS ${...})
  const tsHtml = 'const tpl = html`<div class="badge">Hello ${user.name}</div>`;\n';
  const tsLines = (await sharedEngine.highlightLines(tsHtml, "typescript"))!;
  assert.equal(
    tsLines[0],
    '<span class="hl-keyword">const</span> tpl = <span class="hl-fn">html</span><span class="hl-string">`</span>&lt;<span class="hl-tag">div</span> <span class="hl-attr">class</span>=&quot;<span class="hl-string">badge</span>&quot;&gt;Hello <span class="hl-keyword">${</span>user.<span class="hl-attr">name</span><span class="hl-keyword">}</span>&lt;/<span class="hl-tag">div</span>&gt;<span class="hl-string">`</span>;',
  );

  // 3. JS css`` tagged template
  const jsCss = "const s = css`.btn { color: #ff0055; display: flex; }`;\n";
  const jsLines = (await sharedEngine.highlightLines(jsCss, "javascript"))!;
  assert.equal(
    jsLines[0],
    '<span class="hl-keyword">const</span> s = <span class="hl-fn">css</span><span class="hl-string">`</span>.<span class="hl-attr">btn</span> { <span class="hl-attr">color</span>: <span class="color-swatch" style="--swatch-color:#ff0055"></span>#<span class="hl-string">ff0055</span>; <span class="hl-attr">display</span>: flex; }<span class="hl-string">`</span>;',
  );

  // 4. HTML <style> and <script>
  const htmlDoc = [
    "<style>.hero { color: #10b981; }</style>",
    "<script>const ready = true; console.log(ready);</script>",
    "",
  ].join("\n");
  const htmlLines = (await sharedEngine.highlightLines(htmlDoc, "html"))!;
  assert.equal(
    htmlLines[0],
    '&lt;<span class="hl-tag">style</span>&gt;.<span class="hl-attr">hero</span> { <span class="hl-attr">color</span>: <span class="color-swatch" style="--swatch-color:#10b981"></span>#<span class="hl-string">10b981</span>; }&lt;/<span class="hl-tag">style</span>&gt;',
  );
  assert.equal(
    htmlLines[1],
    '&lt;<span class="hl-tag">script</span>&gt;<span class="hl-keyword">const</span> ready = <span class="hl-builtin">true</span>; console.<span class="hl-fn">log</span>(ready);&lt;/<span class="hl-tag">script</span>&gt;',
  );

  // 5. PHP in HTML
  const phpDoc = [
    '<ul class="list">',
    "<?php foreach ($items as $item): ?>",
    "  <li><?= htmlspecialchars($item) ?></li>",
    "<?php endforeach; ?>",
    "</ul>",
    "",
  ].join("\n");
  const phpLines = (await sharedEngine.highlightLines(phpDoc, "php-template"))!;
  assert.equal(
    phpLines[0],
    '&lt;<span class="hl-tag">ul</span> <span class="hl-attr">class</span>=&quot;<span class="hl-string">list</span>&quot;&gt;',
  );
  assert.match(
    phpLines[1]!,
    /<span class="hl-tag">&lt;\?php<\/span> <span class="hl-keyword">foreach<\/span>/,
  );
  assert.match(
    phpLines[2]!,
    /&lt;<span class="hl-tag">li<\/span>&gt;.*<span class="hl-fn">htmlspecialchars<\/span>.*&lt;\/<span class="hl-tag">li<\/span>&gt;/,
  );
  assert.equal(phpLines[4], '&lt;/<span class="hl-tag">ul</span>&gt;');
});

void test("caps: long line blanked and escaped, oversize file returns null, Markdown over cap skips inline only", async () => {
  // 1. Long line > MAX_HIGHLIGHT_LINE is blanked before parsing and returned HTML-escaped
  const longLine = `const long = "<${"x".repeat(MAX_HIGHLIGHT_LINE)}>";`;
  const aroundLong = `const before = 1;\n${longLine}\nconst after = 2;\n`;
  const longLines = (await sharedEngine.highlightLines(aroundLong, "typescript"))!;
  assert.equal(
    longLines[0],
    '<span class="hl-keyword">const</span> before = <span class="hl-attr">1</span>;',
  );
  assert.equal(longLines[1], escapeHtml(longLine));
  assert.equal(
    longLines[2],
    '<span class="hl-keyword">const</span> after = <span class="hl-attr">2</span>;',
  );

  // 2. Oversize file > MAX_HIGHLIGHT_CHARS returns null
  const huge = "x".repeat(MAX_HIGHLIGHT_CHARS + 1);
  assert.equal(await sharedEngine.highlightLines(huge, "typescript"), null);
  assert.equal(await sharedEngine.highlightLines("const a = 1;", null), null);
  assert.equal(await sharedEngine.highlightLines("const a = 1;", "markdown_inline"), null);

  // 3. Markdown over MARKDOWN_INLINE_MAX_CHARS skips inline parsing, keeps headings/lists/quotes/fences
  assert.equal(MARKDOWN_INLINE_MAX_CHARS, 256 * 1024);
  const mdBody = [
    "# Big Document",
    "",
    "Paragraph with **bold** and [link](https://example.com).",
    "",
    "> Blockquote line",
    "- Bullet item",
    "",
    "```ts",
    "const insideFence: number = 1;",
    "```",
    "",
  ].join("\n");
  const filler = "Plain filler line to exceed the markdown inline cap.\n".repeat(5200);
  const bigMd = `${mdBody}${filler}`;
  assert.ok(bigMd.length > MARKDOWN_INLINE_MAX_CHARS);

  const bigMdLines = (await sharedEngine.highlightLines(bigMd, "markdown"))!;
  // Headings, quotes, lists, and fenced code stay coloured
  assert.equal(
    bigMdLines[0],
    '<span class="hl-section">#</span> <span class="hl-section">Big Document</span>',
  );
  assert.equal(bigMdLines[4], '<span class="hl-quote">&gt; Blockquote line</span>');
  assert.equal(bigMdLines[5], '<span class="hl-bullet">- </span>Bullet item');
  assert.equal(
    bigMdLines[8],
    '<span class="hl-keyword">const</span> insideFence: <span class="hl-builtin">number</span> = <span class="hl-attr">1</span>;',
  );
  // Inline emphasis and links are not parsed above the cap
  assert.equal(bigMdLines[2], "Paragraph with **bold** and [link](https://example.com).");
});

void test("Unicode columns: accents, emoji surrogate pairs, and CJK characters align and round-trip", async () => {
  const padLine = `// ${"a".repeat(1020)}`;
  // Place surrogate pair right across 4096 offset
  const prefix = `${padLine}\n${padLine}\n${padLine}\n// ${"b".repeat(1009)}\n`;
  assert.equal(prefix.length, 4085);
  const boundaryLine = 'const s = "😀🔥"; const afterBoundary = 99;';
  const code = [
    prefix + boundaryLine,
    'const café = "naïve résumé"; // accents',
    'const rocket = "🎉🚀👩‍💻"; const afterEmoji = 42;',
    'const 変数 = "日本語テキスト"; const afterCjk = true;',
    "",
  ].join("\n");

  const rawLines = code.slice(0, -1).split("\n");
  const lines = (await sharedEngine.highlightLines(code, "typescript"))!;
  assert.equal(lines.length, rawLines.length);

  for (let i = 0; i < rawLines.length; i++) {
    assert.equal(stripHtml(lines[i]!), rawLines[i], `line ${i} round-trip`);
  }

  assert.match(
    lines[4]!,
    /<span class="hl-keyword">const<\/span> s = <span class="hl-string">&quot;😀🔥&quot;<\/span>; <span class="hl-keyword">const<\/span> afterBoundary = <span class="hl-attr">99<\/span>;/,
  );
  assert.match(
    lines[5]!,
    /<span class="hl-keyword">const<\/span> café = <span class="hl-string">&quot;naïve résumé&quot;<\/span>; <span class="hl-comment">\/\/ accents<\/span>/,
  );
  assert.match(
    lines[6]!,
    /<span class="hl-keyword">const<\/span> rocket = <span class="hl-string">&quot;🎉🚀👩‍💻&quot;<\/span>; <span class="hl-keyword">const<\/span> afterEmoji = <span class="hl-attr">42<\/span>;/,
  );
  assert.match(
    lines[7]!,
    /<span class="hl-keyword">const<\/span> 変数 = <span class="hl-string">&quot;日本語テキスト&quot;<\/span>; <span class="hl-keyword">const<\/span> afterCjk = <span class="hl-builtin">true<\/span>;/,
  );
});

void test("overlap precedence: narrowest wins, injected beats host, styled beats unstyled, later pattern wins, adjacent merge", () => {
  // 1. Narrowest node wins over wider node
  const narrowWins: HighlightSpan[] = [
    { start: 0, end: 10, length: 10, cls: "hl-string", index: 0 },
    { start: 3, end: 7, length: 4, cls: "hl-keyword", index: 1 },
  ];
  assert.equal(
    renderLine("0123456789", narrowWins),
    '<span class="hl-string">012</span><span class="hl-keyword">3456</span><span class="hl-string">789</span>',
  );

  // 2. Equal width: styled capture beats unstyled capture regardless of pattern order
  const styledBeatsUnstyled: HighlightSpan[] = [
    { start: 0, end: 5, length: 5, cls: "hl-comment", index: 0 },
    { start: 0, end: 5, length: 5, cls: null, index: 1 },
  ];
  assert.equal(renderLine("hello", styledBeatsUnstyled), '<span class="hl-comment">hello</span>');

  // 3. Equal width and both styled: later pattern/capture index wins
  const laterWins: HighlightSpan[] = [
    { start: 0, end: 6, length: 6, cls: "hl-fn", index: 0 },
    { start: 0, end: 6, length: 6, cls: "hl-builtin", index: 1 },
  ];
  assert.equal(renderLine("number", laterWins), '<span class="hl-builtin">number</span>');

  // 4. Equal width: injected capture (and injection reset) beats host capture
  const injectedResetBeatsHost: HighlightSpan[] = [
    { start: 0, end: 5, length: 5, cls: "hl-string", index: 0, injected: false },
    { start: 0, end: 5, length: 5, cls: null, index: 1, injected: true },
  ];
  assert.equal(renderLine("plain", injectedResetBeatsHost), "plain");

  const injectedStyledBeatsResetAndHost: HighlightSpan[] = [
    { start: 0, end: 5, length: 5, cls: "hl-string", index: 0, injected: false },
    { start: 0, end: 5, length: 5, cls: null, index: 1, injected: true },
    { start: 0, end: 5, length: 5, cls: "hl-keyword", index: 2, injected: true },
  ];
  assert.equal(
    renderLine("const", injectedStyledBeatsResetAndHost),
    '<span class="hl-keyword">const</span>',
  );

  // 5. Adjacent tokens with the same role merge into a single span
  const adjacentSameRole: HighlightSpan[] = [
    { start: 0, end: 3, length: 3, cls: "hl-string", index: 0 },
    { start: 3, end: 6, length: 3, cls: "hl-string", index: 1 },
  ];
  assert.equal(renderLine("abcdef", adjacentSameRole), '<span class="hl-string">abcdef</span>');
});

void test("multiline captures split into self-contained per-line spans", async () => {
  const code = "/* line one\nline two\nline three */\nconst x = 1;\n";
  const lines = (await sharedEngine.highlightLines(code, "typescript"))!;
  assert.equal(lines.length, 4);
  assert.equal(lines[0], '<span class="hl-comment">/* line one</span>');
  assert.equal(lines[1], '<span class="hl-comment">line two</span>');
  assert.equal(lines[2], '<span class="hl-comment">line three */</span>');
  assert.equal(
    lines[3],
    '<span class="hl-keyword">const</span> x = <span class="hl-attr">1</span>;',
  );
});

void test("determinism: fresh engine and pre-warmed engine produce identical output for Markdown with multiple fenced languages", async () => {
  const md = [
    "# Polyglot Document",
    "",
    "Intro with **strong** and `code`.",
    "",
    "```typescript",
    "export const add = (a: number, b: number): number => a + b;",
    "```",
    "",
    "```python",
    "def greet(name: str) -> str:",
    '    return f"Hello {name}"',
    "```",
    "",
    "```sql",
    "SELECT id, name FROM users WHERE active = TRUE;",
    "```",
    "",
    "```json",
    '{"ok": true, "count": 3}',
    "```",
    "",
    "```rust",
    "pub fn check(flag: bool) -> u32 { if flag { 1 } else { 0 } }",
    "```",
    "",
    "```blood",
    "pub fn probe() needs { Clock } {}",
    "```",
    "",
  ].join("\n");

  const runtimeWasm = fileURLToPath(import.meta.resolve("web-tree-sitter/web-tree-sitter.wasm"));
  const freshEngine = createEngine({ grammarsDir, runtimeWasm });
  const warmEngine = createEngine({ grammarsDir, runtimeWasm });

  // Pre-load every grammar in warmEngine
  for (const lang of Object.keys(LANGUAGE_GRAMMARS)) {
    await warmEngine.highlightLines("x", lang);
  }

  // Highlight on the completely cold freshEngine first
  const fromFresh = await freshEngine.highlightLines(md, "markdown");
  const fromWarm = await warmEngine.highlightLines(md, "markdown");

  assert.deepEqual(fromFresh, fromWarm);
  assert.ok(fromFresh);
  // Verify each fenced language actually highlighted in the cold run
  const joined = fromFresh.join("\n");
  assert.match(
    joined,
    /<span class="hl-keyword">export<\/span> <span class="hl-keyword">const<\/span> <span class="hl-fn">add<\/span>/,
  );
  assert.match(joined, /<span class="hl-keyword">def<\/span> <span class="hl-fn">greet<\/span>/);
  assert.match(
    joined,
    /<span class="hl-keyword">SELECT<\/span>.*<span class="hl-keyword">FROM<\/span>/,
  );
  assert.match(
    joined,
    /<span class="hl-string">&quot;ok&quot;<\/span>: <span class="hl-builtin">true<\/span>/,
  );
  assert.match(
    joined,
    /<span class="hl-keyword">pub<\/span> <span class="hl-keyword">fn<\/span> <span class="hl-fn">check<\/span>/,
  );
  assert.match(
    joined,
    /<span class="hl-fn">probe<\/span>\(\) <span class="hl-keyword">needs<\/span>/,
  );
});

void test("load failures reject without memoising, and retry succeeds once the grammar is present (host and injected)", async (t) => {
  const scratch = tmpDir(t, "purr-hl-engine-fail-");

  // 1. Host language missing its .wasm rejects, then succeeds on the same engine once .wasm appears
  const tsDir = join(scratch, "typescript");
  mkdirSync(tsDir, { recursive: true });
  cpSync(join(grammarsDir, "typescript", "highlights.scm"), join(tsDir, "highlights.scm"));

  const engine = createEngine({ grammarsDir: scratch });
  await assert.rejects(engine.highlightLines("const x = 1;\n", "typescript"));

  symlinkSync(join(grammarsDir, "typescript", "typescript.wasm"), join(tsDir, "typescript.wasm"));
  const tsLines = await engine.highlightLines("const x = 1;\n", "typescript");
  assert.deepEqual(tsLines, [
    '<span class="hl-keyword">const</span> x = <span class="hl-attr">1</span>;',
  ]);

  // 2. Markdown doc with a supported fenced language whose .wasm is missing rejects (never renders partial output),
  //    then succeeds on the same engine once the injected .wasm appears
  symlinkSync(join(grammarsDir, "markdown"), join(scratch, "markdown"));
  symlinkSync(join(grammarsDir, "markdown_inline"), join(scratch, "markdown_inline"));
  const pyDir = join(scratch, "python");
  mkdirSync(pyDir, { recursive: true });
  cpSync(join(grammarsDir, "python", "highlights.scm"), join(pyDir, "highlights.scm"));

  const mdWithPython = "# Doc\n\n```python\ndef compute():\n    return 42\n```\n";
  await assert.rejects(engine.highlightLines(mdWithPython, "markdown"));

  symlinkSync(join(grammarsDir, "python", "python.wasm"), join(pyDir, "python.wasm"));
  const mdLines = await engine.highlightLines(mdWithPython, "markdown");
  assert.ok(mdLines);
  assert.equal(mdLines[0], '<span class="hl-section">#</span> <span class="hl-section">Doc</span>');
  assert.equal(
    mdLines[3],
    '<span class="hl-keyword">def</span> <span class="hl-fn">compute</span>():',
  );
  assert.equal(
    mdLines[4],
    '    <span class="hl-keyword">return</span> <span class="hl-attr">42</span>',
  );

  // 3. Unsupported host language still returns null deterministically (does not reject)
  assert.equal(await engine.highlightLines("hello\n", "unsupported-lang"), null);
});

void test("combined injections clip injected captures to includedRanges and resets do not beat wider injected captures", async () => {
  // 1. TS html`<!-- first ${name} second -->`: both comment fragments get hl-comment,
  //    while ${ and } get hl-keyword and `name` stays unstyled TS identifier.
  const tsHtmlComment = "const tpl = html`<!-- first ${name} second -->`;\n";
  const tsLines = (await sharedEngine.highlightLines(tsHtmlComment, "typescript"))!;
  assert.equal(
    tsLines[0],
    '<span class="hl-keyword">const</span> tpl = <span class="hl-fn">html</span><span class="hl-string">`</span><span class="hl-comment">&lt;!-- first </span><span class="hl-keyword">${</span>name<span class="hl-keyword">}</span><span class="hl-comment"> second --&gt;</span><span class="hl-string">`</span>;',
  );

  // 2. PHP inside an HTML attribute value: injected HTML string is clipped to the HTML text
  //    ranges and does not bleed hl-string onto PHP whitespace, variables, or punctuation.
  const phpInAttr = '<div title="prefix <?php echo $name; ?> suffix">\n';
  const phpLines = (await sharedEngine.highlightLines(phpInAttr, "php-template"))!;
  assert.equal(
    phpLines[0],
    '&lt;<span class="hl-tag">div</span> <span class="hl-attr">title</span>=&quot;<span class="hl-string">prefix </span><span class="hl-tag">&lt;?php</span> <span class="hl-keyword">echo</span> $name; <span class="hl-tag">?&gt;</span> <span class="hl-string">suffix</span>&quot;&gt;',
  );
});

/**
 * Reference $O(N^2)$ implementation of `renderLine` kept as the test oracle for
 * equivalence testing against the sweep-line implementation.
 */
const oracleRenderLine = (lineText: string, spans: readonly HighlightSpan[]): string => {
  if (spans.length === 0 || lineText.length === 0) return escapeHtml(lineText);

  const pointsSet = new Set<number>([0, lineText.length]);
  for (const sp of spans) {
    if (sp.start > 0 && sp.start < lineText.length) pointsSet.add(sp.start);
    if (sp.end > 0 && sp.end < lineText.length) pointsSet.add(sp.end);
  }
  const points = Array.from(pointsSet).toSorted((a, b) => a - b);

  let html = "";
  let openCls: RoleClass | null = null;

  for (let i = 0; i < points.length - 1; i++) {
    const p1 = points[i];
    const p2 = points[i + 1];
    if (p1 === undefined || p2 === undefined || p1 >= p2) continue;

    let best: HighlightSpan | null = null;
    for (const sp of spans) {
      if (sp.start <= p1 && sp.end >= p2) {
        if (!best) {
          best = sp;
          continue;
        }
        if (sp.length < best.length) {
          best = sp;
        } else if (sp.length === best.length) {
          const spInjected = Boolean(sp.injected);
          const bestInjected = Boolean(best.injected);
          if (spInjected !== bestInjected) {
            if (spInjected) best = sp;
          } else if (sp.cls && !best.cls) {
            best = sp;
          } else if (!sp.cls && best.cls) {
            // keep existing best
          } else if (sp.index > best.index) {
            best = sp;
          }
        }
      }
    }

    const activeCls = best?.cls ?? null;
    const textSlice = lineText.slice(p1, p2);

    if (activeCls !== openCls) {
      if (openCls) html += "</span>";
      if (activeCls) html += `<span class="${activeCls}">`;
      openCls = activeCls;
    }
    html += escapeHtml(textSlice);
  }

  if (openCls) html += "</span>";
  return html;
};

void test("renderLine sweep matches the quadratic oracle on randomized span sets and renders 100 x 1,000-span lines in < 50 ms", () => {
  const rolePool: (RoleClass | null)[] = [
    "hl-keyword",
    "hl-fn",
    "hl-type",
    "hl-attr",
    "hl-string",
    "hl-builtin",
    "hl-comment",
    "hl-tag",
    null,
  ];
  let seed = 0x9e3779b9;
  const nextRand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  // 1. Equivalence against the quadratic oracle across 200 randomized span sets
  const sampleText =
    "const fn = <T & U>(x: string) => \"a < b & c > 'd'\"; // comment with <tags> & entities";
  for (let trial = 0; trial < 200; trial++) {
    const lineLen = 10 + Math.floor(nextRand() * (sampleText.length - 10));
    const line = sampleText.slice(0, lineLen);
    const count = 1 + Math.floor(nextRand() * 80);
    const spans: HighlightSpan[] = [];
    for (let i = 0; i < count; i++) {
      const a = Math.floor(nextRand() * (lineLen + 4)) - 2;
      const b = Math.floor(nextRand() * (lineLen + 4)) - 2;
      const start = Math.min(a, b);
      const end = Math.max(a, b);
      // Include ties in length, injected, and styledness
      const length = Math.max(1, end - start + (Math.floor(nextRand() * 5) - 2));
      const cls = rolePool[Math.floor(nextRand() * rolePool.length)] ?? null;
      const injected = nextRand() < 0.35;
      spans.push({ start, end, length, cls, index: i, injected });
    }
    assert.equal(renderLine(line, spans), oracleRenderLine(line, spans), `trial ${trial}`);
  }

  // 2. Performance bound: 100 lines with 1,000 spans each on a 2,000-char line renders in < 50 ms
  const longLine = "x".repeat(MAX_HIGHLIGHT_LINE);
  const spans1000: HighlightSpan[] = [];
  for (let i = 0; i < 1000; i++) {
    const start = Math.floor((i * (MAX_HIGHLIGHT_LINE - 20)) / 1000);
    const end = start + 15;
    spans1000.push({
      start,
      end,
      length: end - start + (i % 5),
      cls: rolePool[i % rolePool.length] ?? null,
      index: i,
      injected: (i & 3) === 0,
    });
  }
  assert.equal(renderLine(longLine, spans1000), oracleRenderLine(longLine, spans1000));

  // Warm JIT before timing; take best of 5 batches so OS preemption under 16x
  // parallel test workers cannot flake a single sample (quadratic oracle takes ~470 ms per batch).
  for (let i = 0; i < 10; i++) renderLine(longLine, spans1000);

  let elapsedMs = Infinity;
  for (let attempt = 0; attempt < 5; attempt++) {
    const startMs = performance.now();
    for (let i = 0; i < 100; i++) {
      renderLine(longLine, spans1000);
    }
    elapsedMs = Math.min(elapsedMs, performance.now() - startMs);
    if (elapsedMs < 50) break;
  }
  assert.ok(
    elapsedMs < 50,
    `expected 100 lines x 1,000 spans to render in < 50 ms, took ${elapsedMs.toFixed(2)} ms`,
  );
});

void test("Markdown fence injections resolve languageForFence aliases (python3, shell, c++)", async () => {
  assert.equal(grammarForLanguage("python3"), "python");
  assert.equal(grammarForLanguage("shell"), "bash");
  assert.equal(grammarForLanguage("c++"), "cpp");

  const md = [
    "```python3",
    "def compute(x: int) -> int:",
    "    return x + 1",
    "```",
    "",
    "```shell",
    'if [ -n "$HOME" ]; then',
    '  echo "ok"',
    "fi",
    "```",
    "",
    "```c++",
    "namespace purr { template <typename T> class Box {}; }",
    "```",
    "",
  ].join("\n");

  const lines = (await sharedEngine.highlightLines(md, "markdown"))!;
  assert.match(
    lines[1]!,
    /<span class="hl-keyword">def<\/span> <span class="hl-fn">compute<\/span>/,
  );
  assert.match(
    lines[2]!,
    /<span class="hl-keyword">return<\/span> x \+ <span class="hl-attr">1<\/span>/,
  );
  assert.match(
    lines[6]!,
    /<span class="hl-keyword">if<\/span>.*<span class="hl-keyword">then<\/span>/,
  );
  assert.match(
    lines[12]!,
    /<span class="hl-keyword">namespace<\/span> purr \{ <span class="hl-keyword">template<\/span> &lt;<span class="hl-keyword">typename<\/span> <span class="hl-type">T<\/span>&gt; <span class="hl-keyword">class<\/span> <span class="hl-type">Box<\/span>/,
  );
});

void test("loadGrammar deletes partially constructed highlight Query when injections.scm fails to compile", async (t) => {
  const scratch = tmpDir(t, "purr-hl-malformed-inj-");
  const tsDir = join(scratch, "typescript");
  mkdirSync(tsDir, { recursive: true });
  symlinkSync(join(grammarsDir, "typescript", "typescript.wasm"), join(tsDir, "typescript.wasm"));
  cpSync(join(grammarsDir, "typescript", "highlights.scm"), join(tsDir, "highlights.scm"));
  writeFileSync(join(tsDir, "injections.scm"), "(unclosed_query_node");

  let deletedQueries = 0;
  const descriptor = Object.getOwnPropertyDescriptor(Query.prototype, "delete")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- descriptor.value is Query.prototype.delete
  const origDelete = descriptor.value as (this: Query) => void;
  Object.defineProperty(Query.prototype, "delete", {
    ...descriptor,
    value(this: Query) {
      deletedQueries++;
      origDelete.call(this);
    },
  });
  t.after(() => {
    Object.defineProperty(Query.prototype, "delete", descriptor);
  });

  const engine = createEngine({ grammarsDir: scratch });
  await assert.rejects(engine.highlightLines("const a = 1;\n", "typescript"));
  assert.equal(deletedQueries, 1, "partially constructed highlight Query was deleted on failure");

  await assert.rejects(engine.highlightLines("const a = 1;\n", "typescript"));
  assert.equal(deletedQueries, 2, "retry also deleted its highlight Query on failure");
});

void test("warmGrammars shares in-flight load promises with concurrent highlightLines without duplicate Language.load calls", async (t) => {
  let languageLoadCalls = 0;
  const descriptor = Object.getOwnPropertyDescriptor(Language, "load")!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- descriptor.value is Language.load
  const origLoad = descriptor.value as (
    this: typeof Language,
    input: string | Uint8Array,
  ) => Promise<Language>;
  Object.defineProperty(Language, "load", {
    ...descriptor,
    value(this: typeof Language, input: string | Uint8Array): Promise<Language> {
      languageLoadCalls++;
      return origLoad.call(this, input);
    },
  });
  t.after(() => {
    Object.defineProperty(Language, "load", descriptor);
  });

  const engine = createEngine({ grammarsDir });
  assert.deepEqual(engine.loadedGrammars(), []);

  // Start warmGrammars and highlightLines for the same grammar concurrently
  const [warmResult, lines] = await Promise.all([
    engine.warmGrammars(["typescript", "json"]),
    engine.highlightLines("const x: number = 1;\n", "typescript"),
  ]);
  assert.equal(warmResult, undefined);
  assert.deepEqual(lines, [
    '<span class="hl-keyword">const</span> x: <span class="hl-builtin">number</span> = <span class="hl-attr">1</span>;',
  ]);
  assert.equal(
    languageLoadCalls,
    2,
    "typescript was loaded once and shared between warmGrammars and highlightLines",
  );
  assert.deepEqual(engine.loadedGrammars().toSorted(), ["json", "typescript"]);
});

void test("multi-paragraph Markdown block quotes emit a linear number of spans and expand each parent block_quote at most once", async (t) => {
  // (a) Only block_quote_marker carries spanParent; block_continuation keeps hl-quote without parent expansion,
  //     and Markdown's @none on code_fence_content skips emitting a span.
  assert.deepEqual(
    resolveCapturePolicy("punctuation.special", "markdown", {
      type: "block_quote_marker",
      parent: { type: "block_quote", parent: null },
    }),
    { role: "hl-quote", spanParent: true, skip: false },
  );
  assert.deepEqual(
    resolveCapturePolicy("punctuation.special", "markdown", {
      type: "block_continuation",
      parent: { type: "block_quote", parent: null },
    }),
    { role: "hl-quote", spanParent: false, skip: false },
  );
  assert.deepEqual(
    resolveCapturePolicy("none", "markdown", {
      type: "code_fence_content",
      parent: null,
    }),
    { role: null, spanParent: false, skip: true },
  );
  assert.deepEqual(
    resolveCapturePolicy("none", "dockerfile", {
      type: "expansion",
      parent: null,
    }),
    { role: null, spanParent: false, skip: false },
  );

  // Lazy node/parent access: rule-free captures never read node.type or
  // node.parent, and rules without parent conditions never read node.parent.
  assert.deepEqual(
    resolveCapturePolicy("keyword", "typescript", {
      get type(): string {
        throw new Error("node.type must not be read for a grammar without rules");
      },
      get parent(): never {
        throw new Error("node.parent must not be read for a grammar without rules");
      },
    }),
    { role: "hl-keyword", spanParent: false, skip: false },
  );
  assert.deepEqual(
    resolveCapturePolicy("text.title", "markdown", {
      get type(): string {
        throw new Error("node.type must not be read for a capture without rules in that grammar");
      },
      get parent(): never {
        throw new Error("node.parent must not be read for a capture without rules in that grammar");
      },
    }),
    { role: "hl-section", spanParent: false, skip: false },
  );
  assert.deepEqual(
    resolveCapturePolicy("punctuation.special", "markdown", {
      type: "atx_h1_marker",
      get parent(): never {
        throw new Error("node.parent must not be read for a rule without parent conditions");
      },
    }),
    { role: "hl-section", spanParent: false, skip: false },
  );

  // 1,000-paragraph blockquote (2,000 lines) emits a linear number of spans (2 per line on the
  // block tree, not ~2,002,000 quadratic)
  const multiParaQuote = "> para\n>\n".repeat(1000);
  const lines = (await sharedEngine.highlightLines(multiParaQuote, "markdown"))!;
  assert.equal(lines.length, 2000);
  assert.equal(lines[0], '<span class="hl-quote">&gt; para</span>');
  assert.equal(lines[1], '<span class="hl-quote">&gt;</span>');
  assert.equal(lines[1998], '<span class="hl-quote">&gt; para</span>');
  assert.equal(lines[1999], '<span class="hl-quote">&gt;</span>');

  await Parser.init();
  const mdLang = await Language.load(readFileSync(join(grammarsDir, "markdown", "markdown.wasm")));
  const baseScm = readFileSync(join(grammarsDir, "markdown", "highlights.scm"), "utf8");
  const mdQuery = new Query(mdLang, baseScm);
  const parser = new Parser();
  parser.setLanguage(mdLang);
  t.after(() => {
    mdQuery.delete();
    parser.delete();
  });

  const multiParaRawLines = multiParaQuote.slice(0, -1).split("\n");
  const multiParaCollector = createSpanCollector(multiParaRawLines);
  const multiParaTree = parser.parse(multiParaQuote)!;
  for (const c of mdQuery.captures(multiParaTree.rootNode)) {
    multiParaCollector.applyCapture(c.name, c.node, "markdown");
  }
  multiParaTree.delete();
  const emittedSpans = multiParaCollector.lineSpans.reduce((sum, row) => sum + row.length, 0);
  assert.equal(emittedSpans, 4000);

  // (b) Even if a highlight query captures multiple children that request spanning the same parent
  //     block_quote node, createSpanCollector deduplicates by parent node id and expands the parent only once.
  const dedupQuery = new Query(mdLang, `${baseScm}\n(block_quote_marker) @punctuation.special\n`);
  t.after(() => {
    dedupQuery.delete();
  });
  const dedupCollector = createSpanCollector(["> line 1", "> line 2"]);
  const dedupTree = parser.parse("> line 1\n> line 2\n")!;
  for (const c of dedupQuery.captures(dedupTree.rootNode)) {
    dedupCollector.applyCapture(c.name, c.node, "markdown");
  }
  dedupTree.delete();
  const dedupSpans = dedupCollector.lineSpans.reduce((sum, row) => sum + row.length, 0);
  // 2 lines from single parent block_quote expansion + 2 captures on block_quote_marker + 1 capture on block_continuation = 5 spans (would be 7 without parent.id deduplication)
  assert.equal(dedupSpans, 5);
});

void test("AST-driven color swatches cover CSS, SVG, TOML, YAML, INI, and TS while excluding private fields and selectors", async () => {
  // CSS: `color_value` (including non-repeated 3-digit `#123` and pure-letter `#cafe`) and `rgb(a)`
  // get swatches; `id_selector` (`#bed`, `#cab:hover`) does not.
  const cssLines = (await sharedEngine.highlightLines(
    [
      "#bed, #cab:hover {",
      "  --demo-bg: #ffffff;",
      "  color: #123;",
      "  border-color: #cafe;",
      "  background: rgba(9, 105, 218, 0.5);",
      "}",
      "",
    ].join("\n"),
    "css",
  ))!;
  assert.doesNotMatch(cssLines[0]!, /color-swatch/);
  assert.match(cssLines[1]!, /style="--swatch-color:#ffffff"/);
  assert.match(cssLines[2]!, /style="--swatch-color:#112233"/);
  assert.match(cssLines[3]!, /style="--swatch-color:#ccaaffee"/);
  assert.match(cssLines[4]!, /style="--swatch-color:#0969da80"/);

  // TypeScript: private fields in declarations, member access, and `in` expressions
  // (`#fade in x`) are `private_property_identifier` AST nodes and never get swatches,
  // while quoted strings get swatches outside the quotes and stay flat.
  const tsLines = (await sharedEngine.highlightLines(
    [
      "class PaletteTransition {",
      "  #fade = 180;",
      "  has(x: object) { return #fade in x && this.#fade > 0; }",
      '  accent = "#10b981";',
      '  border = "1px solid #333";',
      '  notes = "Tracked in PR #153, #252, and Stack #131";',
      "}",
      "",
    ].join("\n"),
    "typescript",
  ))!;
  assert.doesNotMatch(tsLines[1]!, /color-swatch/);
  assert.doesNotMatch(tsLines[2]!, /color-swatch/);
  assert.match(
    tsLines[3]!,
    /<span class="color-swatch" style="--swatch-color:#10b981"><\/span><span class="hl-string">&quot;#10b981&quot;<\/span>/,
  );
  assert.match(
    tsLines[4]!,
    /<span class="hl-string">&quot;1px solid <\/span><span class="color-swatch" style="--swatch-color:#333333"><\/span><span class="hl-string">#333&quot;<\/span>/,
  );
  assert.doesNotMatch(tsLines[5]!, /color-swatch/);
  for (const line of tsLines) {
    assert.doesNotMatch(line, /<span [^>]*>[^<]*<span /);
  }

  // SVG (via xml), HTML, JSX, TOML, YAML, INI, Bash, and Python comments:
  // `href` / `xlink:href` / `xlinkHref` fragment targets never get swatches.
  const svgLines = (await sharedEngine.highlightLines(
    '<svg><use href="#10b981" xlink:href="#0969da"/><rect fill="#10b981" stroke="rgb(9 105 218 / 50%)"/></svg>\n',
    languageFor("icon.svg"),
  ))!;
  assert.equal((svgLines[0]!.match(/color-swatch/g) ?? []).length, 2);
  assert.match(
    svgLines[0]!,
    /fill<\/span>=<span class="color-swatch" style="--swatch-color:#10b981"><\/span>&quot;/,
  );
  assert.match(svgLines[0]!, /style="--swatch-color:#0969da80"/);

  const htmlHrefLines = (await sharedEngine.highlightLines(
    '<a href="#10b981" data-color="#ff0055">jump</a>\n',
    "html",
  ))!;
  assert.equal((htmlHrefLines[0]!.match(/color-swatch/g) ?? []).length, 1);
  assert.match(htmlHrefLines[0]!, /style="--swatch-color:#ff0055"/);

  const tsxHrefLines = (await sharedEngine.highlightLines(
    'const el = <a href="#10b981" xlinkHref="#0969da" color="#ff0055" />;\nconst sel = document.querySelector("#add");\n',
    "tsx",
  ))!;
  assert.equal((tsxHrefLines[0]!.match(/color-swatch/g) ?? []).length, 1);
  assert.match(tsxHrefLines[0]!, /style="--swatch-color:#ff0055"/);
  assert.doesNotMatch(tsxHrefLines[1]!, /color-swatch/);

  const tomlLines = (await sharedEngine.highlightLines(
    [
      "# Theme tokens in TOML (#fade comment opener is ignored; #ff0055 inside comment gets a swatch)",
      'accent = "#10b981"',
      'selector = "#fade"',
      "#fade comment",
      "",
    ].join("\n"),
    "toml",
  ))!;
  assert.equal((tomlLines[0]!.match(/color-swatch/g) ?? []).length, 1);
  assert.match(tomlLines[0]!, /style="--swatch-color:#ff0055"/);
  assert.match(tomlLines[1]!, /style="--swatch-color:#10b981"/);
  assert.doesNotMatch(tomlLines[2]!, /color-swatch/);
  assert.doesNotMatch(tomlLines[3]!, /color-swatch/);

  const yamlLines = (await sharedEngine.highlightLines(
    "accent: '#0af'\nring: rgb(16, 185, 129)\n",
    "yaml",
  ))!;
  assert.match(yamlLines[0]!, /style="--swatch-color:#00aaff"/);
  assert.match(yamlLines[1]!, /style="--swatch-color:#10b981"/);

  const iniLines = (await sharedEngine.highlightLines(
    "[theme]\nprimary = #10b981\n",
    languageFor("app.ini"),
  ))!;
  assert.match(iniLines[1]!, /style="--swatch-color:#10b981"/);

  const bashLines = (await sharedEngine.highlightLines("echo ${#fade}\nCOLOR=#10b981\n", "bash"))!;
  assert.doesNotMatch(bashLines[0]!, /color-swatch/);
  assert.match(bashLines[1]!, /style="--swatch-color:#10b981"/);

  // Positive AST allowlist across C, C#, Rust, and SQL: `#define` string literals
  // get swatches while `#param` stringification, `#region`, Rust macro tokens, and
  // SQL `#temp` tables do not.
  const cLines = (await sharedEngine.highlightLines(
    '#define ACCENT "#10b981"\n#define STR(fade) #fade\n',
    "c",
  ))!;
  assert.match(cLines[0]!, /style="--swatch-color:#10b981"/);
  assert.doesNotMatch(cLines[1]!, /color-swatch/);

  const csLines = (await sharedEngine.highlightLines(
    '#region #fade\nstring s = "#10b981";\n#endregion\n',
    "csharp",
  ))!;
  assert.doesNotMatch(csLines[0]!, /color-swatch/);
  assert.match(csLines[1]!, /style="--swatch-color:#10b981"/);

  const rustLines = (await sharedEngine.highlightLines(
    'macro_rules! m { () => { ( #cafe ) }; }\nlet s = r#"#10b981"#;\n',
    "rust",
  ))!;
  assert.doesNotMatch(rustLines[0]!, /color-swatch/);
  assert.match(rustLines[1]!, /style="--swatch-color:#10b981"/);

  const sqlLines = (await sharedEngine.highlightLines(
    "SELECT * FROM #fade WHERE c = '#10b981';\n",
    "sql",
  ))!;
  assert.equal((sqlLines[0]!.match(/color-swatch/g) ?? []).length, 1);
  assert.match(sqlLines[0]!, /style="--swatch-color:#10b981"/);
});
