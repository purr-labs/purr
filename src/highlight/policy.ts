import { languageForFence, type RoleClass } from "@purr/highlight";

export const GRAMMAR_IDS = [
  "bash",
  "blood",
  "c",
  "cpp",
  "csharp",
  "css",
  "dockerfile",
  "go",
  "graphql",
  "html",
  "ini",
  "java",
  "javascript",
  "json",
  "kotlin",
  "make",
  "markdown",
  "markdown_inline",
  "php",
  "php_only",
  "python",
  "ruby",
  "rust",
  "scss",
  "sql",
  "swift",
  "toml",
  "tsx",
  "typescript",
  "xml",
  "yaml",
] as const;

export type GrammarId = (typeof GRAMMAR_IDS)[number];

/** Maps each purr language name (as returned by `languageFor`) to its grammar id. */
export const LANGUAGE_GRAMMARS: Record<string, GrammarId> = {
  bash: "bash",
  blood: "blood",
  c: "c",
  cpp: "cpp",
  csharp: "csharp",
  css: "css",
  dockerfile: "dockerfile",
  go: "go",
  graphql: "graphql",
  html: "html",
  java: "java",
  javascript: "javascript",
  json: "json",
  kotlin: "kotlin",
  makefile: "make",
  markdown: "markdown",
  "php-template": "php",
  python: "python",
  ruby: "ruby",
  rust: "rust",
  scss: "scss",
  sql: "sql",
  swift: "swift",
  toml: "toml",
  tsx: "tsx",
  typescript: "typescript",
  xml: "xml",
  yaml: "yaml",
};

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static set of known tree-sitter grammar ids
const GRAMMAR_ID_SET: ReadonlySet<string> = new Set<string>(GRAMMAR_IDS);

/**
 * Resolves a purr language name, fence alias, extension alias, or grammar id
 * (`"typescript"`, `"ts"`, `"python3"`, `"shell"`, `"c++"`, `"php-template"`,
 * `"makefile"`, `"ini"`, …) to its tree-sitter grammar id, or `null` when
 * unsupported.
 */
export const grammarForLanguage = (language: string | null): GrammarId | null => {
  if (!language) return null;
  const key = language.trim().toLowerCase();
  const fenceLang = languageForFence(key);
  if (fenceLang) {
    if (Object.hasOwn(LANGUAGE_GRAMMARS, fenceLang)) {
      return LANGUAGE_GRAMMARS[fenceLang] ?? null;
    }
    if (GRAMMAR_ID_SET.has(fenceLang)) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- guarded by GRAMMAR_ID_SET.has(fenceLang)
      return fenceLang as GrammarId;
    }
  }
  if (Object.hasOwn(LANGUAGE_GRAMMARS, key)) {
    return LANGUAGE_GRAMMARS[key] ?? null;
  }
  if (GRAMMAR_ID_SET.has(key)) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- guarded by GRAMMAR_ID_SET.has(key)
    return key as GrammarId;
  }
  return null;
};

/**
 * Grammars whose value flow is not traced. `src/symbols/flow.ts` reads a tree by
 * node types it knows; with none of a grammar's function, call and declaration
 * types among them, a trace would mix same-named variables across functions.
 */
const FLOW_UNSUPPORTED_GRAMMARS: Partial<Record<GrammarId, true>> = { blood: true };

export const flowUnsupportedForLanguage = (language: string | null): boolean => {
  const id = grammarForLanguage(language);
  return id !== null && Object.hasOwn(FLOW_UNSUPPORTED_GRAMMARS, id);
};

/**
 * Maps tree-sitter capture names to purr role classes, matched by longest
 * dotted prefix (`function.method` -> `function` -> `hl-fn`).
 */
export const CAPTURE_ROLES: Record<string, RoleClass> = {
  // Keywords
  keyword: "hl-keyword",
  conditional: "hl-keyword",
  repeat: "hl-keyword",
  include: "hl-keyword",
  exception: "hl-keyword",
  storageclass: "hl-keyword",
  "type.qualifier": "hl-keyword",
  "punctuation.special": "hl-keyword",

  // Functions & methods
  function: "hl-fn",
  method: "hl-fn",

  // Types, constructors, namespaces, modules
  type: "hl-type",
  constructor: "hl-type",
  variant: "hl-type",
  namespace: "hl-type",
  module: "hl-type",

  // Numbers, constants, properties, attributes, labels
  number: "hl-attr",
  float: "hl-attr",
  boolean: "hl-attr",
  constant: "hl-attr",
  property: "hl-attr",
  field: "hl-attr",
  attribute: "hl-attr",
  label: "hl-attr",
  "variable.member": "hl-attr",
  "string.special.key": "hl-attr",

  // Strings, characters, escapes, regexes
  string: "hl-string",
  character: "hl-string",
  escape: "hl-string",
  "string.regex": "hl-string",

  // Built-ins & symbols
  "variable.builtin": "hl-builtin",
  "variable.special": "hl-builtin",
  "type.builtin": "hl-builtin",
  "function.builtin": "hl-builtin",
  "function.method.builtin": "hl-builtin",
  "constant.builtin": "hl-builtin",
  "module.builtin": "hl-builtin",
  "string.special.symbol": "hl-builtin",

  // Comments
  comment: "hl-comment",

  // Tags
  tag: "hl-tag",

  // Markdown & markup roles
  "markup.heading": "hl-section",
  "text.title": "hl-section",
  "markup.strong": "hl-strong",
  "markup.bold": "hl-strong",
  "text.strong": "hl-strong",
  "markup.italic": "hl-emphasis",
  "markup.emphasis": "hl-emphasis",
  "text.emphasis": "hl-emphasis",
  "markup.list": "hl-bullet",
  bullet: "hl-bullet",
  "markup.quote": "hl-quote",
  quote: "hl-quote",
  "markup.raw": "hl-code",
  "text.literal": "hl-code",
  "markup.link": "hl-link",
  "text.uri": "hl-link",
  "text.reference": "hl-link",

  // Diffs
  "diff.plus": "hl-addition",
  "diff.minus": "hl-deletion",
} as const;

export interface GrammarCaptureRule {
  readonly capture: string;
  readonly nodeTypes: readonly string[];
  readonly notParentType?: string;
  readonly role: RoleClass | null;
  /**
   * When set, a capture whose parent node has this syntax type also spans that
   * parent node with the resolved role (e.g. `block_quote_marker` -> `block_quote`
   * in Markdown).
   */
  readonly spanParentType?: string;
  /**
   * When true, the capture is ignored without emitting even an unstyled reset
   * span (e.g. `@none` on `code_fence_content` in Markdown, which would
   * otherwise strip `hl-code` from unknown-language fences).
   */
  readonly skip?: boolean;
}

/**
 * Per-grammar node-type overrides consulted before `CAPTURE_ROLES`, scoped to
 * the exact grammar whose highlight query emits the capture/node-type pair.
 */
export const GRAMMAR_CAPTURE_RULES: Partial<Record<GrammarId, readonly GrammarCaptureRule[]>> = {
  c: [{ capture: "number", nodeTypes: ["char_literal"], role: "hl-string" }],
  cpp: [{ capture: "number", nodeTypes: ["char_literal"], role: "hl-string" }],
  csharp: [
    { capture: "punctuation.bracket", nodeTypes: ["interpolation_brace"], role: "hl-keyword" },
  ],
  css: [
    { capture: "type", nodeTypes: ["unit"], role: "hl-attr" },
    { capture: "variable", nodeTypes: ["plain_value"], role: "hl-attr" },
    { capture: "operator", nodeTypes: ["and", "not", "only", "or"], role: "hl-keyword" },
  ],
  dockerfile: [{ capture: "punctuation.special", nodeTypes: [":", "@"], role: null }],
  graphql: [
    { capture: "variable", nodeTypes: ["variable"], role: "hl-attr" },
    { capture: "parameter", nodeTypes: ["variable"], role: "hl-attr" },
  ],
  kotlin: [
    { capture: "namespace", nodeTypes: ["package_header"], role: "hl-keyword" },
    { capture: "operator", nodeTypes: ["as", "as?", "in", "is"], role: "hl-keyword" },
  ],
  markdown: [
    {
      capture: "none",
      nodeTypes: ["code_fence_content"],
      role: null,
      skip: true,
    },
    {
      capture: "punctuation.special",
      nodeTypes: [
        "list_marker_plus",
        "list_marker_minus",
        "list_marker_star",
        "list_marker_dot",
        "list_marker_parenthesis",
      ],
      role: "hl-bullet",
    },
    {
      capture: "punctuation.special",
      nodeTypes: ["block_quote_marker"],
      role: "hl-quote",
      spanParentType: "block_quote",
    },
    {
      capture: "punctuation.special",
      nodeTypes: ["block_continuation"],
      role: "hl-quote",
    },
    {
      capture: "punctuation.special",
      nodeTypes: [
        "atx_h1_marker",
        "atx_h2_marker",
        "atx_h3_marker",
        "atx_h4_marker",
        "atx_h5_marker",
        "atx_h6_marker",
        "setext_h1_underline",
        "setext_h2_underline",
      ],
      role: "hl-section",
    },
  ],
  python: [
    {
      capture: "operator",
      nodeTypes: ["and", "in", "is", "is not", "not", "not in", "or"],
      role: "hl-keyword",
    },
  ],
  rust: [
    {
      capture: "constant.builtin",
      nodeTypes: ["integer_literal", "float_literal"],
      role: "hl-attr",
    },
  ],
  scss: [
    { capture: "type", nodeTypes: ["unit"], role: "hl-attr" },
    { capture: "variable", nodeTypes: ["variable", "plain_value"], role: "hl-attr" },
    { capture: "variable.parameter", nodeTypes: ["variable"], role: "hl-attr" },
    {
      capture: "string",
      nodeTypes: ["plain_value"],
      notParentType: "attribute_selector",
      role: null,
    },
    { capture: "operator", nodeTypes: ["and", "not", "only", "or"], role: "hl-keyword" },
  ],
  sql: [
    {
      capture: "attribute",
      nodeTypes: ["keyword_current_timestamp"],
      role: "hl-builtin",
    },
    {
      capture: "attribute",
      nodeTypes: [
        "keyword_asc",
        "keyword_desc",
        "keyword_terminated",
        "keyword_escaped",
        "keyword_unsigned",
        "keyword_nulls",
        "keyword_last",
        "keyword_delimited",
        "keyword_replication",
        "keyword_auto_increment",
        "keyword_default",
        "keyword_collate",
        "keyword_concurrently",
        "keyword_engine",
        "keyword_always",
        "keyword_generated",
        "keyword_preceding",
        "keyword_following",
        "keyword_first",
        "keyword_immutable",
        "keyword_atomic",
        "keyword_parallel",
        "keyword_leakproof",
        "keyword_safe",
        "keyword_cost",
        "keyword_strict",
      ],
      role: "hl-keyword",
    },
  ],
  yaml: [{ capture: "punctuation.delimiter", nodeTypes: ["-"], role: "hl-bullet" }],
};

export interface CaptureSyntaxNode {
  readonly type: string;
  readonly parent: CaptureSyntaxNode | null;
}

export interface CapturePolicy {
  readonly role: RoleClass | null;
  readonly spanParent: boolean;
  readonly skip: boolean;
}

const SKIP_POLICY: CapturePolicy = { role: null, spanParent: false, skip: true };
const UNSTYLED_POLICY: CapturePolicy = { role: null, spanParent: false, skip: false };
const ROLE_POLICIES: Record<RoleClass, CapturePolicy> = {
  "hl-keyword": { role: "hl-keyword", spanParent: false, skip: false },
  "hl-fn": { role: "hl-fn", spanParent: false, skip: false },
  "hl-type": { role: "hl-type", spanParent: false, skip: false },
  "hl-attr": { role: "hl-attr", spanParent: false, skip: false },
  "hl-string": { role: "hl-string", spanParent: false, skip: false },
  "hl-builtin": { role: "hl-builtin", spanParent: false, skip: false },
  "hl-comment": { role: "hl-comment", spanParent: false, skip: false },
  "hl-tag": { role: "hl-tag", spanParent: false, skip: false },
  "hl-section": { role: "hl-section", spanParent: false, skip: false },
  "hl-strong": { role: "hl-strong", spanParent: false, skip: false },
  "hl-emphasis": { role: "hl-emphasis", spanParent: false, skip: false },
  "hl-bullet": { role: "hl-bullet", spanParent: false, skip: false },
  "hl-quote": { role: "hl-quote", spanParent: false, skip: false },
  "hl-code": { role: "hl-code", spanParent: false, skip: false },
  "hl-link": { role: "hl-link", spanParent: false, skip: false },
  "hl-addition": { role: "hl-addition", spanParent: false, skip: false },
  "hl-deletion": { role: "hl-deletion", spanParent: false, skip: false },
};
const SPAN_PARENT_POLICIES: Record<RoleClass, CapturePolicy> = {
  "hl-keyword": { role: "hl-keyword", spanParent: true, skip: false },
  "hl-fn": { role: "hl-fn", spanParent: true, skip: false },
  "hl-type": { role: "hl-type", spanParent: true, skip: false },
  "hl-attr": { role: "hl-attr", spanParent: true, skip: false },
  "hl-string": { role: "hl-string", spanParent: true, skip: false },
  "hl-builtin": { role: "hl-builtin", spanParent: true, skip: false },
  "hl-comment": { role: "hl-comment", spanParent: true, skip: false },
  "hl-tag": { role: "hl-tag", spanParent: true, skip: false },
  "hl-section": { role: "hl-section", spanParent: true, skip: false },
  "hl-strong": { role: "hl-strong", spanParent: true, skip: false },
  "hl-emphasis": { role: "hl-emphasis", spanParent: true, skip: false },
  "hl-bullet": { role: "hl-bullet", spanParent: true, skip: false },
  "hl-quote": { role: "hl-quote", spanParent: true, skip: false },
  "hl-code": { role: "hl-code", spanParent: true, skip: false },
  "hl-link": { role: "hl-link", spanParent: true, skip: false },
  "hl-addition": { role: "hl-addition", spanParent: true, skip: false },
  "hl-deletion": { role: "hl-deletion", spanParent: true, skip: false },
};

const policyForRole = (role: RoleClass | null, spanParent = false): CapturePolicy =>
  role === null ? UNSTYLED_POLICY : spanParent ? SPAN_PARENT_POLICIES[role] : ROLE_POLICIES[role];

/**
 * Per-grammar set of capture names that have at least one rule in
 * `GRAMMAR_CAPTURE_RULES`, so `resolveCapturePolicy` skips reading `node.type`
 * from Wasm for captures that only use the node-type-free `CAPTURE_ROLES` table.
 */
const GRAMMAR_RULE_CAPTURES: Partial<Record<GrammarId, ReadonlySet<string>>> = Object.fromEntries(
  Object.entries(GRAMMAR_CAPTURE_RULES).map(([grammarId, rules]) => [
    grammarId,
    // oxlint-disable-next-line purr/no-adhoc-state -- constant: static set of rule-bearing capture names per grammar
    new Set(rules?.map((rule) => rule.capture)),
  ]),
);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: pure memoization of immutable CAPTURE_ROLES prefix table
const capturePolicyCache = new Map<string, CapturePolicy>();

/**
 * Resolves the complete capture policy (`role`, `spanParent`, `skip`) for a
 * capture in `grammarId`, consulting `GRAMMAR_CAPTURE_RULES` first (reading
 * `node.type` and `node.parent` lazily only when rules for that capture require
 * them) and then memoized `CAPTURE_ROLES` by longest dotted prefix.
 */
export const resolveCapturePolicy = (
  name: string,
  grammarId?: GrammarId,
  node?: CaptureSyntaxNode,
): CapturePolicy => {
  if (node && grammarId && GRAMMAR_RULE_CAPTURES[grammarId]?.has(name)) {
    const rules = GRAMMAR_CAPTURE_RULES[grammarId];
    if (rules) {
      const nodeType = node.type;
      let parentLoaded = false;
      let parentType: string | undefined;
      for (const rule of rules) {
        if (rule.capture !== name || !rule.nodeTypes.includes(nodeType)) continue;
        if (rule.notParentType !== undefined) {
          if (!parentLoaded) {
            parentType = node.parent?.type;
            parentLoaded = true;
          }
          if (rule.notParentType === parentType) continue;
        }
        if (rule.skip) return SKIP_POLICY;
        let spanParent = false;
        if (rule.spanParentType !== undefined) {
          if (!parentLoaded) {
            parentType = node.parent?.type;
            parentLoaded = true;
          }
          spanParent = rule.spanParentType === parentType;
        }
        return policyForRole(rule.role, spanParent);
      }
    }
  }

  const cached = capturePolicyCache.get(name);
  if (cached !== undefined) return cached;
  let cur = name;
  let resolved: CapturePolicy = UNSTYLED_POLICY;
  while (cur.length > 0) {
    if (Object.hasOwn(CAPTURE_ROLES, cur)) {
      resolved = policyForRole(CAPTURE_ROLES[cur] ?? null);
      break;
    }
    const dot = cur.lastIndexOf(".");
    if (dot === -1) break;
    cur = cur.slice(0, dot);
  }
  capturePolicyCache.set(name, resolved);
  return resolved;
};

/** Lines longer than this render as escaped text: parsing cost grows with line length. */
export const MAX_HIGHLIGHT_LINE = 2000;

/** Files longer than this many characters (UTF-16 units, as `text.length` counts) are not highlighted at all. */
export const MAX_HIGHLIGHT_CHARS = 2_000_000;

/** Changes whenever the output could change: part of every cache key. */
export const HIGHLIGHTER_VERSION = "ts-0.27.2-grammars-0.3.0-roles-4";
