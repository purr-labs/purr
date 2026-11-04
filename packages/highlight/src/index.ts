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
  html: "html",
  htm: "html",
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
  toml: "toml",
};

export const ROLE_CLASSES = [
  "hl-keyword",
  "hl-fn",
  "hl-attr",
  "hl-string",
  "hl-builtin",
  "hl-comment",
  "hl-tag",
  "hl-section",
  "hl-strong",
  "hl-emphasis",
  "hl-bullet",
  "hl-quote",
  "hl-code",
  "hl-link",
  "hl-addition",
  "hl-deletion",
] as const;

export type RoleClass = (typeof ROLE_CLASSES)[number];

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

const HTML_ESCAPE_TEST = /[&<>"']/;
const HTML_ESCAPE_REPLACE = /[&<>"']/g;

const escapeHtmlChar = (char: string): string => {
  switch (char) {
    case "&":
      return "&amp;";
    case "<":
      return "&lt;";
    case ">":
      return "&gt;";
    case '"':
      return "&quot;";
    case "'":
      return "&#39;";
    default:
      return char;
  }
};

/** Escapes markup-significant characters. */
export const escapeHtml = (text: string): string =>
  HTML_ESCAPE_TEST.test(text) ? text.replace(HTML_ESCAPE_REPLACE, escapeHtmlChar) : text;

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
