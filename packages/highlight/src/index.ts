import type { Language } from "highlight.js";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import graphql from "highlight.js/lib/languages/graphql";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import makefile from "highlight.js/lib/languages/makefile";
import markdownLang from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import phpTemplate from "highlight.js/lib/languages/php-template";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

/** The JSX mode: XML embedded through `variants`, unlike html`` templates. */
const isJsx = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "subLanguage" in value &&
  value.subLanguage === "xml" &&
  "variants" in value &&
  Array.isArray(value.variants);

/** A comment mode, or a grammar's own wrapper around its comment modes. */
const isComment = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "className" in value &&
  value.className === "comment";

/**
 * The mode that pairs `{ … }` inside parameter lists and `${…}` in the
 * JavaScript and TypeScript grammars. It holds strings but no comments, so an
 * apostrophe in a comment there (`/** keepPreviousData's *\/` in an object
 * type) opens a string that can run to the end of the file.
 */
const isBraceWithoutComments = (value: object): boolean =>
  "begin" in value &&
  value.begin instanceof RegExp &&
  value.begin.source === "\\{" &&
  "end" in value &&
  value.end instanceof RegExp &&
  value.end.source === "\\}" &&
  "contains" in value &&
  Array.isArray(value.contains) &&
  value.contains.includes(hljs.APOS_STRING_MODE) &&
  !value.contains.some(isComment);

/**
 * A copy of a JavaScript-family grammar with comments recognised inside every
 * `{ … }` pairing mode, and without the JSX mode when `jsx` is false.
 * A copy, because highlight.js freezes its grammars; memoised, because modes
 * are shared and self-referencing.
 */
const patched = (language: Language, { jsx }: { jsx: boolean }): Language => {
  const memo = new Map<object, unknown>();
  const copy = (value: unknown): unknown => {
    if (typeof value !== "object" || value === null || value instanceof RegExp) return value;
    const known = memo.get(value);
    if (known !== undefined) return known;
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      memo.set(value, items);
      for (const item of value) if (jsx || !isJsx(item)) items.push(copy(item));
      return items;
    }
    const fields: Record<string, unknown> = {};
    memo.set(value, fields);
    for (const [key, field] of Object.entries(value)) fields[key] = copy(field);
    if (isBraceWithoutComments(value) && Array.isArray(fields.contains))
      fields.contains = [hljs.C_LINE_COMMENT_MODE, hljs.C_BLOCK_COMMENT_MODE, ...fields.contains];
    return fields;
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a field-for-field copy of a Language, with modes added or dropped
  return copy(language) as Language;
};

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("csharp", csharp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("go", go);
hljs.registerLanguage("graphql", graphql);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", (api) => patched(javascript(api), { jsx: true }));
hljs.registerLanguage("json", json);
hljs.registerLanguage("kotlin", kotlin);
hljs.registerLanguage("makefile", makefile);
hljs.registerLanguage("markdown", markdownLang);
hljs.registerLanguage("php", php);
// HTML with embedded PHP; reads plain PHP files the same as "php".
hljs.registerLanguage("php-template", phpTemplate);
hljs.registerLanguage("python", python);
hljs.registerLanguage("ruby", ruby);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("scss", scss);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("swift", swift);
// highlight.js has one TypeScript grammar for .ts and .tsx, with JSX on: a
// `<` in value position opens a JSX tag unless the next characters rule it
// out. Angle-bracket casts like `<Foo['bar']>x` or `<A | B>x` (legal in .ts)
// get read as tags, and a tag that never closes leaves the rest of the file
// unhighlighted (highlight.js #4301). .tsx can't hold such casts, so it keeps
// the grammar's JSX mode; .ts gets the same grammar without it.
hljs.registerLanguage("tsx", (api) => patched(typescript(api), { jsx: true }));
hljs.registerLanguage("typescript", (api) => patched(typescript(api), { jsx: false }));
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

const LANGUAGES: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  css: "css",
  scss: "scss",
  html: "xml",
  htm: "xml",
  xml: "xml",
  md: "markdown",
  py: "python",
  rb: "ruby",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  c: "c",
  // C++ also reads C headers well; C's grammar misses C++ headers' classes and templates.
  h: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hh: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  cs: "csharp",
  swift: "swift",
  php: "php-template",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  mk: "makefile",
  yml: "yaml",
  yaml: "yaml",
  sql: "sql",
  graphql: "graphql",
  toml: "ini",
};

const FENCE_ALIASES: Record<string, string> = {
  ...LANGUAGES,
  typescript: "typescript",
  javascript: "javascript",
  jsonc: "json",
  xhtml: "xml",
  svg: "xml",
  markdown: "markdown",
  mkdown: "markdown",
  mkd: "markdown",
  python: "python",
  py3: "python",
  python3: "python",
  ruby: "ruby",
  golang: "go",
  rust: "rust",
  kotlin: "kotlin",
  kts: "kotlin",
  "c++": "cpp",
  "h++": "cpp",
  csharp: "csharp",
  "c#": "csharp",
  "php-template": "php-template",
  shell: "bash",
  console: "bash",
  makefile: "makefile",
  make: "makefile",
  mak: "makefile",
  dockerfile: "dockerfile",
  docker: "dockerfile",
  containerfile: "dockerfile",
  gql: "graphql",
  ini: "ini",
};

/** Files known by their whole name, not their extension. */
const FILE_NAMES: Record<string, string> = {
  makefile: "makefile",
  gnumakefile: "makefile",
  gemfile: "ruby",
  rakefile: "ruby",
  ".bashrc": "bash",
  ".bash_profile": "bash",
  ".zshrc": "bash",
  ".profile": "bash",
  // dotenv files are shell-style KEY=value lines.
  ".env": "bash",
};

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * A Dockerfile or Containerfile by name: `Dockerfile`, `Dockerfile.dev`,
 * `api.Dockerfile`, `Containerfile.dev`. Notes and backups beside one
 * (`Dockerfile.md`, `Dockerfile.bak`) are not.
 */
export const isDockerfile = (path: string): boolean => {
  const base = baseName(path);
  if (/\.(md|txt|bak|orig)$/.test(base)) return false;
  return (
    base === "Dockerfile" ||
    base === "Containerfile" ||
    base.startsWith("Dockerfile.") ||
    base.startsWith("Containerfile.") ||
    base.endsWith(".Dockerfile") ||
    base.endsWith(".dockerfile")
  );
};

/** Escapes markup-significant characters. */
export const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

export const languageFor = (path: string | null): string | null => {
  if (!path) return null;
  if (isDockerfile(path)) return "dockerfile";
  const base = baseName(path).toLowerCase();
  // Own keys only: "x.constructor" must not find Object.prototype.constructor.
  if (Object.hasOwn(FILE_NAMES, base)) return FILE_NAMES[base] ?? null;
  if (base.startsWith(".env.")) return "bash";
  const dot = base.lastIndexOf(".");
  if (dot === -1) return null;
  const ext = base.slice(dot + 1);
  return Object.hasOwn(LANGUAGES, ext) ? (LANGUAGES[ext] ?? null) : null;
};

/**
 * Resolves a Markdown code fence's info string (its first whitespace-separated
 * token) to purr's language name, or `null` when unknown.
 */
export const languageForFence = (info: string): string | null => {
  const token = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!token) return null;
  return Object.hasOwn(FENCE_ALIASES, token) ? (FENCE_ALIASES[token] ?? null) : null;
};

/** Returns highlighted HTML for one line of code; plain escaped text on failure. */
export const highlight = (text: string, language: string | null): string => {
  if (!language) return escapeHtml(text);
  try {
    return hljs.highlight(text, { language, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(text);
  }
};

/** Lines longer than this render as escaped text: highlight.js cost grows with line length. */
export const MAX_HIGHLIGHT_LINE = 2000;

/** Files longer than this many characters (UTF-16 units, as `text.length` counts) are not highlighted at all. */
export const MAX_HIGHLIGHT_CHARS = 2_000_000;

/** Changes whenever the output could change: part of every cache key. */
export const HIGHLIGHTER_VERSION = `hljs-${hljs.versionString}-lines-2`;

const TOKEN = /<span class="([^"]*)">|<\/span>|\n|[^<\n]+/g;

/**
 * Splits highlight.js's whole-file HTML into one self-contained HTML string
 * per line: scopes open across a line break are closed at the line's end and
 * reopened at the next line's start, so any line renders correctly alone.
 */
const splitLines = (html: string): string[] => {
  const lines: string[] = [];
  const open: string[] = [];
  let current = "";
  for (const match of html.matchAll(TOKEN)) {
    const [token, scope] = match;
    if (scope !== undefined) {
      open.push(scope);
      current += token;
    } else if (token === "</span>") {
      open.pop();
      current += token;
    } else if (token === "\n") {
      lines.push(current + "</span>".repeat(open.length));
      current = open.map((name) => `<span class="${name}">`).join("");
    } else {
      current += token;
    }
  }
  lines.push(current + "</span>".repeat(open.length));
  return lines;
};

/**
 * A whole file highlighted into one HTML string per line (line `i + 1` at
 * index `i`), so multi-line constructs — block comments, template strings —
 * colour correctly. Lines past `MAX_HIGHLIGHT_LINE` are left out of the
 * highlight pass (emptied, keeping the numbering) and render as escaped text.
 * `null` when the file has no language or exceeds `MAX_HIGHLIGHT_CHARS`.
 */
export const highlightLines = (text: string, language: string | null): string[] | null => {
  if (!language || text.length > MAX_HIGHLIGHT_CHARS) return null;
  const source = text.endsWith("\n") ? text.slice(0, -1) : text;
  const raw = source.split("\n");
  const long = new Set<number>();
  const input = raw
    .map((line, index) => {
      if (line.length <= MAX_HIGHLIGHT_LINE) return line;
      long.add(index);
      return "";
    })
    .join("\n");
  let html: string;
  try {
    html = hljs.highlight(input, { language, ignoreIllegals: true }).value;
  } catch {
    return raw.map(escapeHtml);
  }
  const lines = splitLines(html);
  return raw.map((line, index) =>
    long.has(index) ? escapeHtml(line) : (lines[index] ?? escapeHtml(line)),
  );
};
