import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Language, Parser, type Tree } from "web-tree-sitter";

import type { GrammarProvider } from "./schema.ts";

export type SupportedOpsLanguage =
  | "typescript"
  | "tsx"
  | "javascript"
  | "python"
  | "rust"
  | "go"
  | "java"
  | "c"
  | "cpp"
  | "csharp"
  | "ruby";

const EXT_TO_LANGUAGE: Readonly<Record<string, SupportedOpsLanguage>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  py: "python",
  pyi: "python",
  pyw: "python",
  rs: "rust",
  go: "go",
  java: "java",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hh: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  cs: "csharp",
  rb: "ruby",
};

const IDENTIFIER_NODE_TYPES: Readonly<Record<SupportedOpsLanguage, ReadonlySet<string>>> = {
  typescript: new Set([
    "identifier",
    "type_identifier",
    "property_identifier",
    "shorthand_property_identifier",
    "shorthand_property_identifier_pattern",
  ]),
  tsx: new Set([
    "identifier",
    "type_identifier",
    "property_identifier",
    "shorthand_property_identifier",
    "shorthand_property_identifier_pattern",
  ]),
  javascript: new Set([
    "identifier",
    "property_identifier",
    "shorthand_property_identifier",
    "shorthand_property_identifier_pattern",
  ]),
  python: new Set(["identifier"]),
  rust: new Set(["identifier", "type_identifier", "field_identifier"]),
  go: new Set(["identifier", "type_identifier", "field_identifier", "package_identifier"]),
  java: new Set(["identifier", "type_identifier"]),
  c: new Set(["identifier", "type_identifier", "field_identifier"]),
  cpp: new Set(["identifier", "type_identifier", "field_identifier", "namespace_identifier"]),
  csharp: new Set(["identifier"]),
  ruby: new Set(["identifier", "constant"]),
};

const JS_TS_KEYWORDS = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
]);

const RESERVED_KEYWORDS: Readonly<Record<SupportedOpsLanguage, ReadonlySet<string>>> = {
  typescript: JS_TS_KEYWORDS,
  tsx: JS_TS_KEYWORDS,
  javascript: JS_TS_KEYWORDS,
  python: new Set([
    "False",
    "None",
    "True",
    "and",
    "as",
    "assert",
    "async",
    "await",
    "break",
    "class",
    "continue",
    "def",
    "del",
    "elif",
    "else",
    "except",
    "finally",
    "for",
    "from",
    "global",
    "if",
    "import",
    "in",
    "is",
    "lambda",
    "nonlocal",
    "not",
    "or",
    "pass",
    "raise",
    "return",
    "try",
    "while",
    "with",
    "yield",
  ]),
  rust: new Set([
    "as",
    "async",
    "await",
    "break",
    "const",
    "continue",
    "crate",
    "dyn",
    "else",
    "enum",
    "extern",
    "false",
    "fn",
    "for",
    "if",
    "impl",
    "in",
    "let",
    "loop",
    "match",
    "mod",
    "move",
    "mut",
    "pub",
    "ref",
    "return",
    "self",
    "Self",
    "static",
    "struct",
    "super",
    "trait",
    "true",
    "type",
    "unsafe",
    "use",
    "where",
    "while",
  ]),
  go: new Set([
    "break",
    "case",
    "chan",
    "const",
    "continue",
    "default",
    "defer",
    "else",
    "fallthrough",
    "for",
    "func",
    "go",
    "goto",
    "if",
    "import",
    "interface",
    "map",
    "package",
    "range",
    "return",
    "select",
    "struct",
    "switch",
    "type",
    "var",
  ]),
  java: new Set([
    "abstract",
    "assert",
    "boolean",
    "break",
    "byte",
    "case",
    "catch",
    "char",
    "class",
    "const",
    "continue",
    "default",
    "do",
    "double",
    "else",
    "enum",
    "extends",
    "false",
    "final",
    "finally",
    "float",
    "for",
    "goto",
    "if",
    "implements",
    "import",
    "instanceof",
    "int",
    "interface",
    "long",
    "native",
    "new",
    "null",
    "package",
    "private",
    "protected",
    "public",
    "return",
    "short",
    "static",
    "strictfp",
    "super",
    "switch",
    "synchronized",
    "this",
    "throw",
    "throws",
    "transient",
    "true",
    "try",
    "void",
    "volatile",
    "while",
  ]),
  c: new Set([
    "auto",
    "break",
    "case",
    "char",
    "const",
    "continue",
    "default",
    "do",
    "double",
    "else",
    "enum",
    "extern",
    "float",
    "for",
    "goto",
    "if",
    "inline",
    "int",
    "long",
    "register",
    "restrict",
    "return",
    "short",
    "signed",
    "sizeof",
    "static",
    "struct",
    "switch",
    "typedef",
    "union",
    "unsigned",
    "void",
    "volatile",
    "while",
  ]),
  cpp: new Set([
    "alignas",
    "alignof",
    "and",
    "asm",
    "auto",
    "bool",
    "break",
    "case",
    "catch",
    "char",
    "class",
    "const",
    "constexpr",
    "continue",
    "decltype",
    "default",
    "delete",
    "do",
    "double",
    "else",
    "enum",
    "explicit",
    "export",
    "extern",
    "false",
    "float",
    "for",
    "friend",
    "goto",
    "if",
    "inline",
    "int",
    "long",
    "mutable",
    "namespace",
    "new",
    "noexcept",
    "nullptr",
    "operator",
    "private",
    "protected",
    "public",
    "register",
    "return",
    "short",
    "signed",
    "sizeof",
    "static",
    "struct",
    "switch",
    "template",
    "this",
    "throw",
    "true",
    "try",
    "typedef",
    "typename",
    "union",
    "unsigned",
    "using",
    "virtual",
    "void",
    "volatile",
    "while",
  ]),
  csharp: new Set([
    "abstract",
    "as",
    "base",
    "bool",
    "break",
    "byte",
    "case",
    "catch",
    "char",
    "checked",
    "class",
    "const",
    "continue",
    "decimal",
    "default",
    "delegate",
    "do",
    "double",
    "else",
    "enum",
    "event",
    "explicit",
    "extern",
    "false",
    "finally",
    "fixed",
    "float",
    "for",
    "foreach",
    "goto",
    "if",
    "implicit",
    "in",
    "int",
    "interface",
    "internal",
    "is",
    "lock",
    "long",
    "namespace",
    "new",
    "null",
    "object",
    "operator",
    "out",
    "override",
    "params",
    "private",
    "protected",
    "public",
    "readonly",
    "ref",
    "return",
    "sbyte",
    "sealed",
    "short",
    "sizeof",
    "stackalloc",
    "static",
    "string",
    "struct",
    "switch",
    "this",
    "throw",
    "true",
    "try",
    "typeof",
    "uint",
    "ulong",
    "unchecked",
    "unsafe",
    "ushort",
    "using",
    "virtual",
    "void",
    "volatile",
    "while",
  ]),
  ruby: new Set([
    "BEGIN",
    "END",
    "alias",
    "and",
    "begin",
    "break",
    "case",
    "class",
    "def",
    "defined?",
    "do",
    "else",
    "elsif",
    "end",
    "ensure",
    "false",
    "for",
    "if",
    "in",
    "module",
    "next",
    "nil",
    "not",
    "or",
    "redo",
    "rescue",
    "retry",
    "return",
    "self",
    "super",
    "then",
    "true",
    "undef",
    "unless",
    "until",
    "when",
    "while",
    "yield",
  ]),
};

/** Maps a repository-relative path to a supported Tree-sitter language id, or null. */
export const opsLanguageForPath = (path: string): SupportedOpsLanguage | null => {
  const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot === -1 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1);
  return Object.hasOwn(EXT_TO_LANGUAGE, ext) ? (EXT_TO_LANGUAGE[ext] ?? null) : null;
};

/**
 * Resolves the Tree-sitter WASM grammars directory in precedence order:
 * 1. Explicit `grammarsDir` argument
 * 2. `PURR_GRAMMARS_DIR` environment variable
 * 3. Repo-local `grammars/dist` (relative to package or cwd)
 */
export const resolveOpsGrammarsDir = (explicitDir?: string): string => {
  if (explicitDir) {
    if (!existsSync(explicitDir)) {
      throw new Error(`Tree-sitter grammars directory does not exist: ${explicitDir}`);
    }
    return explicitDir;
  }

  const envDir = process.env.PURR_GRAMMARS_DIR?.trim();
  if (envDir) {
    if (!existsSync(envDir)) {
      throw new Error(
        `Tree-sitter grammars directory from PURR_GRAMMARS_DIR does not exist: ${envDir}`,
      );
    }
    return envDir;
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../../../grammars/dist"),
    resolve(here, "../../grammars/dist"),
    resolve(process.cwd(), "grammars/dist"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "Unable to locate Tree-sitter grammars: set PURR_GRAMMARS_DIR or run `bun run build:grammars`",
  );
};

let parserInitPromise: Promise<void> | null = null;

const ensureParserInitialized = async (runtimeWasm?: string): Promise<void> => {
  if (!parserInitPromise) {
    parserInitPromise = (
      runtimeWasm ? Parser.init({ locateFile: () => runtimeWasm }) : Parser.init()
    ).catch((error: unknown) => {
      parserInitPromise = null;
      throw error;
    });
  }
  await parserInitPromise;
};

export interface WasmGrammarProviderOptions {
  /**
   * Absolute path to `web-tree-sitter.wasm`. Bundled hosts (the desktop sidecar) must pass it:
   * the runtime's default lookup is relative to its own module, which a bundle relocates.
   */
  readonly runtimeWasm?: string;
}

/** Creates a fail-closed WASM-backed Tree-sitter GrammarProvider. */
export const createWasmGrammarProvider = async (
  explicitDir?: string,
  options?: WasmGrammarProviderOptions,
): Promise<GrammarProvider> => {
  const grammarsDir = resolveOpsGrammarsDir(explicitDir);
  await ensureParserInitialized(options?.runtimeWasm);

  const parser = new Parser();
  const loaded = new Map<SupportedOpsLanguage, Language>();

  const loadLanguage = async (lang: SupportedOpsLanguage): Promise<Language> => {
    const existing = loaded.get(lang);
    if (existing) return existing;
    const wasmPath = join(grammarsDir, lang, `${lang}.wasm`);
    if (!existsSync(wasmPath)) {
      throw new Error(`Missing Tree-sitter grammar WASM for '${lang}': ${wasmPath}`);
    }
    const language = await Language.load(readFileSync(wasmPath));
    loaded.set(lang, language);
    return language;
  };

  return {
    languageForPath(path: string): string | null {
      return opsLanguageForPath(path);
    },

    identifierNodeTypes(language: string): ReadonlySet<string> | null {
      if (Object.hasOwn(IDENTIFIER_NODE_TYPES, language)) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- guarded by Object.hasOwn
        return IDENTIFIER_NODE_TYPES[language as SupportedOpsLanguage];
      }
      return null;
    },

    reservedKeywords(language: string): ReadonlySet<string> | null {
      if (Object.hasOwn(RESERVED_KEYWORDS, language)) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- guarded by Object.hasOwn
        return RESERVED_KEYWORDS[language as SupportedOpsLanguage];
      }
      return null;
    },

    parse(path: string, source: string): Tree | null {
      const lang = opsLanguageForPath(path);
      if (!lang) return null;
      const language = loaded.get(lang);
      if (!language) {
        throw new Error(
          `Grammar '${lang}' for '${path}' is not loaded; call grammars.warm(...) first`,
        );
      }
      parser.setLanguage(language);
      return parser.parse(source);
    },

    async warm(paths: readonly string[]): Promise<void> {
      const needed = new Set<SupportedOpsLanguage>();
      for (const path of paths) {
        const lang = opsLanguageForPath(path);
        if (lang && !loaded.has(lang)) {
          needed.add(lang);
        }
      }
      for (const lang of needed) {
        await loadLanguage(lang);
      }
    },
  };
};
