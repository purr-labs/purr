import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import go from "highlight.js/lib/languages/go";
import graphql from "highlight.js/lib/languages/graphql";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdownLang from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("css", css);
hljs.registerLanguage("go", go);
hljs.registerLanguage("graphql", graphql);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("kotlin", kotlin);
hljs.registerLanguage("markdown", markdownLang);
hljs.registerLanguage("python", python);
hljs.registerLanguage("ruby", ruby);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("scss", scss);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

const LANGUAGES: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  json: "json",
  css: "css",
  scss: "scss",
  html: "xml",
  xml: "xml",
  md: "markdown",
  py: "python",
  rb: "ruby",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  sh: "bash",
  yml: "yaml",
  yaml: "yaml",
  sql: "sql",
  graphql: "graphql",
  toml: "ini",
};

/** Escapes markup-significant characters. */
export const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

export const languageFor = (path: string | null): string | null => {
  const ext = path?.split(".").pop()?.toLowerCase() ?? "";
  // Own keys only: "x.constructor" must not find Object.prototype.constructor.
  return Object.hasOwn(LANGUAGES, ext) ? (LANGUAGES[ext] ?? null) : null;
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
export const HIGHLIGHTER_VERSION = `hljs-${hljs.versionString}-lines-1`;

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
