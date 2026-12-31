import "./scm.d.ts";
import type { OutlineSyntaxNode } from "./extract.ts";

import vendorTsJavascriptQuery from "./queries/locals/vendor/tree-sitter-javascript/javascript.scm" with { type: "text" };
import vendorTsTypescriptQuery from "./queries/locals/vendor/tree-sitter-typescript/typescript.scm" with { type: "text" };
import vendorNvimEcmaQuery from "./queries/locals/vendor/nvim-treesitter/ecma.scm" with { type: "text" };
import vendorNvimJavascriptQuery from "./queries/locals/vendor/nvim-treesitter/javascript.scm" with { type: "text" };
import vendorNvimTypescriptQuery from "./queries/locals/vendor/nvim-treesitter/typescript.scm" with { type: "text" };
import vendorNvimTsxQuery from "./queries/locals/vendor/nvim-treesitter/tsx.scm" with { type: "text" };
import vendorNvimPythonQuery from "./queries/locals/vendor/nvim-treesitter/python.scm" with { type: "text" };

import javascriptOverlayQuery from "./queries/locals/javascript.scm" with { type: "text" };
import pythonOverlayQuery from "./queries/locals/python.scm" with { type: "text" };
import tsxOverlayQuery from "./queries/locals/tsx.scm" with { type: "text" };
import typescriptOverlayQuery from "./queries/locals/typescript.scm" with { type: "text" };

export type ScopeGrammarId = "typescript" | "tsx" | "javascript" | "python";
export type ScopePositionNamespace = "value" | "type";
export type DefinitionNamespace = "value" | "type" | "both" | "hoisted";

export interface ScopeSyntaxNode extends OutlineSyntaxNode {
  readonly hasError?: boolean;
}

export interface ScopeRange {
  readonly startLine: number; // 1-based
  readonly startColumn: number; // 0-based UTF-16 column
  readonly endLine: number; // 1-based
  readonly endColumn: number; // 0-based UTF-16 column
  readonly startIndex: number;
  readonly endIndex: number;
  readonly kind?: "parameter" | "variable";
}

export type ScopeBinding =
  | {
      readonly kind: "local";
      readonly ranges: ScopeRange[];
    }
  | {
      readonly kind: "module";
      readonly ranges: ScopeRange[];
      readonly outerStartLines?: readonly number[];
    }
  | {
      readonly kind: "import";
      readonly imported: string;
      readonly source: string;
      readonly typeOnly: boolean;
      readonly submoduleChain?: string[];
      readonly ranges: ScopeRange[];
    }
  | {
      readonly kind: "receiver";
      readonly classRange: ScopeRange;
      readonly className?: string | null;
      readonly isStatic: boolean;
      readonly receiverKind: "this" | "private";
    }
  | {
      readonly kind: "unresolved";
    };

export interface ScopeResolveQuery {
  readonly exportedName?: string;
  readonly moduleBindingName?: string;
  readonly position?: ScopePositionNamespace;
  readonly requireConstForChain?: boolean;
  /** Resolves every identifier of these lines (1-based, inclusive) in place of the one at the cursor. */
  readonly referencesIn?: { readonly from: number; readonly to: number };
}

/** An identifier the file's scopes bind, or that is called, at the position a click on it asks for. */
export interface ScopeReference {
  readonly line: number;
  readonly column: number;
  readonly resolved: ScopeResolveResult;
  /** It names what is called, constructed or rendered. */
  readonly called?: true;
}

export interface ScopeResolveResult {
  readonly identifier: string;
  readonly chain: string[];
  readonly position: ScopePositionNamespace;
  readonly binding: ScopeBinding;
  readonly exportResolution?: ModuleExportResolution;
  readonly moduleBinding?: ProvenModuleBinding | null;
  readonly references?: readonly ScopeReference[];
}

export type ScopeCursorPosition =
  | { readonly line: number; readonly column: number }
  | { readonly row: number; readonly column: number };

export interface ResolveAtOptions {
  /** Raw source text, used to verify the blob size and long-line guards. */
  readonly text?: string;
  /** Override for maximum line length before blanking (defaults to `MAX_HIGHLIGHT_LINE`). */
  readonly maxLineLength?: number;
  /** Override for maximum total character count (defaults to `MAX_HIGHLIGHT_CHARS`). */
  readonly maxChars?: number;
  /** True when `prepareInput` blanked at least one over-long line. */
  readonly hasBlankedLines?: boolean;
}

export interface ProvenModuleBinding {
  readonly name: string;
  readonly ranges: ScopeRange[];
  readonly outerStartLines: number[];
  readonly isConst: boolean;
  readonly isMutatedRoot: boolean;
  readonly isImportAlias: boolean;
  readonly importMeta?: {
    readonly imported: string;
    readonly source: string;
    readonly typeOnly: boolean;
    readonly submoduleChain?: string[];
  };
}

export type ModuleExportResolution =
  | {
      readonly status: "proven_symbol";
      readonly binding: ProvenModuleBinding;
    }
  | {
      readonly status: "proven_reexport";
      readonly source: string;
      readonly imported: string;
      readonly typeOnly: boolean;
      readonly submoduleChain?: string[];
    }
  | {
      readonly status: "proven_namespace_reexport";
      readonly source: string;
      readonly typeOnly: boolean;
    }
  | {
      readonly status: "star_fallback";
      readonly starSources: ReadonlyArray<{ readonly source: string; readonly typeOnly: boolean }>;
    }
  | {
      readonly status: "uninspectable";
    }
  | {
      readonly status: "not_found";
    };

export type VendorLocalsId =
  | "tree-sitter-javascript/javascript.scm"
  | "tree-sitter-typescript/typescript.scm"
  | "nvim-treesitter/ecma.scm"
  | "nvim-treesitter/javascript.scm"
  | "nvim-treesitter/typescript.scm"
  | "nvim-treesitter/tsx.scm"
  | "nvim-treesitter/python.scm";

export interface VendorLocalsSourceMeta {
  readonly id: VendorLocalsId;
  readonly repo: string;
  readonly commit: string;
  readonly upstreamPath: string;
  readonly license: string;
  readonly licenseFile: string;
  readonly licenseSha256: string;
  readonly sha256: string;
  readonly content: string;
  /**
   * When set, this upstream grammar-repo `locals.scm` is superseded at
   * concatenation time by the fuller `nvim-treesitter` query (`ecma.scm` or
   * `typescript.scm`) so identical `@local.scope` and `@local.reference`
   * patterns are never compiled twice.
   */
  readonly supersededBy?: VendorLocalsId;
}

export const VENDOR_LOCALS_SOURCES: Readonly<Record<VendorLocalsId, VendorLocalsSourceMeta>> = {
  "tree-sitter-javascript/javascript.scm": {
    id: "tree-sitter-javascript/javascript.scm",
    repo: "https://github.com/tree-sitter/tree-sitter-javascript",
    commit: "58404d8cf191d69f2674a8fd507bd5776f46cb11",
    upstreamPath: "queries/locals.scm",
    license: "MIT",
    licenseFile: "vendor/tree-sitter-javascript/LICENSE",
    licenseSha256: "2e0110e07abef7c2548b26ec9d6969775617ca539a0dc8dbeeb14d6452c711d1",
    sha256: "c1dd2cfa1400d397fa974208fc9edfe817be4a3c8b42bb99af5c8d193b1bb753",
    content: vendorTsJavascriptQuery,
    supersededBy: "nvim-treesitter/ecma.scm",
  },
  "tree-sitter-typescript/typescript.scm": {
    id: "tree-sitter-typescript/typescript.scm",
    repo: "https://github.com/tree-sitter/tree-sitter-typescript",
    commit: "75b3874edb2dc714fb1fd77a32013d0f8699989f",
    upstreamPath: "queries/locals.scm",
    license: "MIT",
    licenseFile: "vendor/tree-sitter-typescript/LICENSE",
    licenseSha256: "49bf33cf78ef5897e4e161ce1517df7de1ae5042a65b6bcfd44401e0fc606559",
    sha256: "c3680f9b56276fb2ccc9f1d5f4d03dbca5d64bdf3e6d52ce5a4ad342cec162d5",
    content: vendorTsTypescriptQuery,
    supersededBy: "nvim-treesitter/typescript.scm",
  },
  "nvim-treesitter/ecma.scm": {
    id: "nvim-treesitter/ecma.scm",
    repo: "https://github.com/nvim-treesitter/nvim-treesitter",
    commit: "d3b72927d068ca6d30a7e2abf2eea660a14414a9",
    upstreamPath: "runtime/queries/ecma/locals.scm",
    license: "Apache-2.0",
    licenseFile: "vendor/nvim-treesitter/LICENSE",
    licenseSha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
    sha256: "ef34af720ae42c4c04b7fbf1c28f5f2403b00eab524dc66e5264aff0eda8a819",
    content: vendorNvimEcmaQuery,
  },
  "nvim-treesitter/javascript.scm": {
    id: "nvim-treesitter/javascript.scm",
    repo: "https://github.com/nvim-treesitter/nvim-treesitter",
    commit: "d3b72927d068ca6d30a7e2abf2eea660a14414a9",
    upstreamPath: "runtime/queries/javascript/locals.scm",
    license: "Apache-2.0",
    licenseFile: "vendor/nvim-treesitter/LICENSE",
    licenseSha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
    sha256: "7eaa5782e942a7a335a033cc26976a37cdb677be65283ce8608fede6bffd3742",
    content: vendorNvimJavascriptQuery,
  },
  "nvim-treesitter/typescript.scm": {
    id: "nvim-treesitter/typescript.scm",
    repo: "https://github.com/nvim-treesitter/nvim-treesitter",
    commit: "d3b72927d068ca6d30a7e2abf2eea660a14414a9",
    upstreamPath: "runtime/queries/typescript/locals.scm",
    license: "Apache-2.0",
    licenseFile: "vendor/nvim-treesitter/LICENSE",
    licenseSha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
    sha256: "f1c37f388e906d56626469108f8cc0e1268291b9974501cf3479e9f06908405c",
    content: vendorNvimTypescriptQuery,
  },
  "nvim-treesitter/tsx.scm": {
    id: "nvim-treesitter/tsx.scm",
    repo: "https://github.com/nvim-treesitter/nvim-treesitter",
    commit: "d3b72927d068ca6d30a7e2abf2eea660a14414a9",
    upstreamPath: "runtime/queries/tsx/locals.scm",
    license: "Apache-2.0",
    licenseFile: "vendor/nvim-treesitter/LICENSE",
    licenseSha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
    sha256: "4005262cb792c982cc97218b384dbd4d41a1b8fdd08374a7c1e45ecf3cd49460",
    content: vendorNvimTsxQuery,
  },
  "nvim-treesitter/python.scm": {
    id: "nvim-treesitter/python.scm",
    repo: "https://github.com/nvim-treesitter/nvim-treesitter",
    commit: "d3b72927d068ca6d30a7e2abf2eea660a14414a9",
    upstreamPath: "runtime/queries/python/locals.scm",
    license: "Apache-2.0",
    licenseFile: "vendor/nvim-treesitter/LICENSE",
    licenseSha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
    sha256: "370635358588e6d66e6065dd9fb1e21d864e8eb125abbf4728e573bc06ef4921",
    content: vendorNvimPythonQuery,
  },
};

export interface DisabledVendorPattern {
  readonly vendorFile: VendorLocalsId;
  readonly pattern: string;
  readonly reason: string;
}

/**
 * Documented disable list of upstream vendor patterns that either use syntax
 * or `#set!` directives unsupported by the Tree-sitter WASM runtime, over-capture
 * non-lexical / RHS / tuple-label nodes, or are replaced by general container
 * patterns in the Purr overlay. Each pattern is asserted to match its vendor
 * file exactly once at load time without editing the byte-exact vendor files.
 */
export const DISABLED_VENDOR_PATTERNS: readonly DisabledVendorPattern[] = [
  {
    vendorFile: "tree-sitter-javascript/javascript.scm",
    pattern: "(pattern/identifier) @local.definition",
    reason:
      "Tree-sitter WASM runtime 0.27.1 rejects supertype/subtype slash syntax (pattern/identifier) when pattern is not a supertype in the compiled typescript/tsx WASM grammars.",
  },
  {
    vendorFile: "tree-sitter-javascript/javascript.scm",
    pattern: "(variable_declarator\n  name: (identifier) @local.definition)",
    reason:
      "Unqualified variable_declarator does not distinguish lexical (const/let) from var-hoisted declarations.",
  },
  {
    vendorFile: "tree-sitter-typescript/typescript.scm",
    pattern: "(required_parameter (identifier) @local.definition)",
    reason:
      "Without formal_parameters parent and pattern: field constraint, captures default-value RHS identifiers and tuple-type labels as parameter definitions.",
  },
  {
    vendorFile: "tree-sitter-typescript/typescript.scm",
    pattern: "(optional_parameter (identifier) @local.definition)",
    reason:
      "Without formal_parameters parent and pattern: field constraint, captures default-value RHS identifiers and tuple-type labels as parameter definitions.",
  },
  {
    vendorFile: "nvim-treesitter/ecma.scm",
    pattern: "(variable_declarator\n  name: (identifier) @local.definition.var)",
    reason:
      "Unqualified variable_declarator does not distinguish lexical (const/let) from var-hoisted declarations; the overlay captures lexical_declaration as @local.definition.value and variable_declaration as @local.definition.hoisted.",
  },
  {
    vendorFile: "nvim-treesitter/ecma.scm",
    pattern:
      "(variable_declarator\n  name: (object_pattern\n    (shorthand_property_identifier_pattern) @local.definition.var))",
    reason:
      "Unqualified variable_declarator does not distinguish lexical (const/let) from var-hoisted declarations.",
  },
  {
    vendorFile: "nvim-treesitter/ecma.scm",
    pattern:
      "(variable_declarator\n  (object_pattern\n    (pair_pattern\n      (identifier) @local.definition.var)))",
    reason:
      "Unqualified variable_declarator does not distinguish lexical vs var-hoisted declarations and pair_pattern without value: matches property keys.",
  },
  {
    vendorFile: "nvim-treesitter/ecma.scm",
    pattern: "(import_specifier\n  (identifier) @local.definition.import)",
    reason:
      "Unqualified import_specifier captures both the remote exported name and the local alias in import { orig as local }; the overlay captures !alias and alias: separately.",
  },
  {
    vendorFile: "nvim-treesitter/ecma.scm",
    pattern:
      "(function_declaration\n  (identifier) @local.definition.function\n  (#set! definition.var.scope parent))",
    reason:
      "Uses Neovim-only (#set! definition.var.scope parent) directive; parent-scope binding for function_declaration is handled via parentBoundScopeTypes in ScopeGrammarTable and (function_declaration name: (identifier) @local.definition.value) in the overlay.",
  },
  {
    vendorFile: "nvim-treesitter/ecma.scm",
    pattern:
      "(method_definition\n  (property_identifier) @local.definition.function\n  (#set! definition.var.scope parent))",
    reason:
      "Class and object-literal method names are member properties, not lexical variable bindings in the enclosing scope.",
  },
  {
    vendorFile: "nvim-treesitter/javascript.scm",
    pattern:
      "(field_definition\n  property: [\n    (property_identifier)\n    (private_property_identifier)\n  ] @local.definition.var)",
    reason:
      "Class field definitions are member properties accessed via this, not lexical bindings.",
  },
  {
    vendorFile: "nvim-treesitter/javascript.scm",
    pattern:
      "(assignment_expression\n  left: (member_expression\n    object: (this)\n    property: (property_identifier) @local.definition.var))",
    reason:
      "Assigning to this.prop mutates a member property rather than declaring a lexical variable.",
  },
  {
    vendorFile: "nvim-treesitter/javascript.scm",
    pattern: "(formal_parameters\n  (identifier) @local.definition.parameter)",
    reason:
      "Superseded by (formal_parameters [(identifier) (object_pattern) (array_pattern) (rest_pattern) (assignment_pattern)] @local.definition.value) in the overlay to avoid duplicate parameter matches.",
  },
  {
    vendorFile: "nvim-treesitter/javascript.scm",
    pattern:
      "(formal_parameters\n  (assignment_pattern\n    left: (identifier) @local.definition.parameter))",
    reason:
      "Superseded by (formal_parameters [...]) and (assignment_pattern left: (identifier) @local.definition.value) in the overlay to avoid duplicate matches.",
  },
  {
    vendorFile: "nvim-treesitter/javascript.scm",
    pattern:
      "(formal_parameters\n  (object_pattern\n    (shorthand_property_identifier_pattern) @local.definition.parameter))",
    reason:
      "Superseded by general pattern container rules in the overlay to avoid duplicate matches.",
  },
  {
    vendorFile: "nvim-treesitter/javascript.scm",
    pattern:
      "(formal_parameters\n  (object_pattern\n    (pair_pattern\n      value: (identifier) @local.definition.parameter)))",
    reason:
      "Superseded by general pattern container rules in the overlay to avoid duplicate matches.",
  },
  {
    vendorFile: "nvim-treesitter/javascript.scm",
    pattern: "(formal_parameters\n  (array_pattern\n    (identifier) @local.definition.parameter))",
    reason:
      "Superseded by general pattern container rules in the overlay to avoid duplicate matches.",
  },
  {
    vendorFile: "nvim-treesitter/javascript.scm",
    pattern: "(formal_parameters\n  (rest_pattern\n    (identifier) @local.definition.parameter))",
    reason:
      "Superseded by general pattern container rules in the overlay to avoid duplicate matches.",
  },
  {
    vendorFile: "nvim-treesitter/javascript.scm",
    pattern:
      "(method_definition\n  [\n    (property_identifier)\n    (private_property_identifier)\n  ] @local.definition.function\n  (#set! definition.var.scope parent))",
    reason:
      "Class and object-literal method names are member properties, not lexical variable bindings.",
  },
  {
    vendorFile: "nvim-treesitter/typescript.scm",
    pattern: "(required_parameter\n  (identifier) @local.definition)",
    reason:
      "Without formal_parameters parent and pattern: field constraint, captures default-value RHS identifiers and tuple-type labels as parameter definitions.",
  },
  {
    vendorFile: "nvim-treesitter/typescript.scm",
    pattern: "(optional_parameter\n  (identifier) @local.definition)",
    reason:
      "Without formal_parameters parent and pattern: field constraint, captures default-value RHS identifiers and tuple-type labels as parameter definitions.",
  },
  {
    vendorFile: "nvim-treesitter/typescript.scm",
    pattern:
      "(required_parameter\n  (object_pattern\n    (shorthand_property_identifier_pattern) @local.definition.parameter))",
    reason:
      "Unanchored required_parameter is superseded by (formal_parameters (required_parameter pattern: ...)) in the overlay.",
  },
  {
    vendorFile: "nvim-treesitter/typescript.scm",
    pattern:
      "(required_parameter\n  (object_pattern\n    (pair_pattern\n      value: (identifier) @local.definition.parameter)))",
    reason:
      "Unanchored required_parameter is superseded by (formal_parameters (required_parameter pattern: ...)) in the overlay.",
  },
  {
    vendorFile: "nvim-treesitter/typescript.scm",
    pattern:
      "(required_parameter\n  (array_pattern\n    (identifier) @local.definition.parameter))",
    reason:
      "Unanchored required_parameter is superseded by (formal_parameters (required_parameter pattern: ...)) in the overlay.",
  },
  {
    vendorFile: "nvim-treesitter/typescript.scm",
    pattern: "(required_parameter\n  (rest_pattern\n    (identifier) @local.definition.parameter))",
    reason:
      "Unanchored (required_parameter (rest_pattern (identifier))) falsely captures labeled variadic tuple types ([...z: string[]]) outside formal_parameters.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern:
      "(class_definition\n  body: (block\n    (expression_statement\n      (assignment\n        left: (identifier) @local.definition.field)))) @local.scope",
    reason:
      "In tree-sitter-python ABI 14, assignment is a direct child of block (not wrapped in expression_statement, which fails query validation), and class_definition must always be @local.scope.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern:
      "(class_definition\n  body: (block\n    (expression_statement\n      (assignment\n        left: (_\n          (identifier) @local.definition.field))))) @local.scope",
    reason:
      "In tree-sitter-python ABI 14, assignment is a direct child of block (not wrapped in expression_statement, which fails query validation), and class_definition must always be @local.scope.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(aliased_import\n  alias: (identifier) @local.definition.import) @local.scope",
    reason:
      "Marking aliased_import itself as @local.scope traps the imported alias inside the import node instead of the enclosing module or function scope.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern:
      "(import_statement\n  name: (dotted_name\n    (identifier) @local.definition.import)) @local.scope",
    reason:
      "Marking import_statement as @local.scope traps the binding inside the statement, and unanchored (dotted_name (identifier)) binds every segment of import pkg.sub instead of only the root segment pkg.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern:
      "(import_from_statement\n  name: (dotted_name\n    (identifier) @local.definition.import)) @local.scope",
    reason:
      "Marking import_from_statement as @local.scope traps the imported binding inside the import statement instead of the enclosing scope.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(default_parameter\n  (identifier) @local.definition.parameter)",
    reason:
      "Without name: field constraint, captures default-value RHS identifiers (e.g. default_x in def f(x=default_x)) as parameter definitions.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(typed_parameter\n  (identifier) @local.definition.parameter)",
    reason:
      "Replaced in the overlay by (typed_parameter (identifier) @local.definition.value) alongside splat patterns.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(typed_default_parameter\n  (identifier) @local.definition.parameter)",
    reason:
      "Without name: field constraint, captures type-annotation and default-value RHS identifiers as parameter definitions.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern:
      '((function_definition\n  name: (identifier) @local.definition.function) @local.scope\n  (#set! definition.function.scope "parent"))',
    reason:
      'Uses Neovim-only (#set! definition.function.scope "parent") directive; parent-scope binding for function_definition is handled via parentBoundScopeTypes in ScopeGrammarTable and (function_definition name: (identifier) @local.definition.value) in the overlay.',
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern:
      '((class_definition\n  name: (identifier) @local.definition.type) @local.scope\n  (#set! definition.type.scope "parent"))',
    reason:
      'Uses Neovim-only (#set! definition.type.scope "parent") directive and captures class_definition as type-only instead of both value and type.',
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern:
      "(class_definition\n  body: (block\n    (function_definition\n      name: (identifier) @local.definition.method)))",
    reason:
      "Python class methods are not visible as bare lexical names inside sibling method bodies.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(for_statement\n  left: (pattern_list\n    (identifier) @local.definition.var))",
    reason:
      "Superseded by (for_statement left: [(identifier) (pattern_list) (tuple_pattern) (list_pattern)] @local.definition.value) in the overlay to cover list_pattern and nested unpacking without duplicate matches.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(for_statement\n  left: (tuple_pattern\n    (identifier) @local.definition.var))",
    reason:
      "Superseded by (for_statement left: [(identifier) (pattern_list) (tuple_pattern) (list_pattern)] @local.definition.value) in the overlay.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(for_statement\n  left: (identifier) @local.definition.var)",
    reason:
      "Superseded by (for_statement left: [(identifier) (pattern_list) (tuple_pattern) (list_pattern)] @local.definition.value) in the overlay.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(for_in_clause\n  left: (identifier) @local.definition.var)",
    reason:
      "Superseded by (for_in_clause left: [(identifier) (pattern_list) (tuple_pattern) (list_pattern)] @local.definition.value) in the overlay.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(for_in_clause\n  left: (tuple_pattern\n    (identifier) @local.definition.var))",
    reason:
      "Superseded by (for_in_clause left: [(identifier) (pattern_list) (tuple_pattern) (list_pattern)] @local.definition.value) in the overlay.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(for_in_clause\n  left: (pattern_list\n    (identifier) @local.definition.var))",
    reason:
      "Superseded by (for_in_clause left: [(identifier) (pattern_list) (tuple_pattern) (list_pattern)] @local.definition.value) in the overlay.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(assignment\n  left: (identifier) @local.definition.var)",
    reason:
      "Superseded by (assignment left: [(identifier) (pattern_list) (tuple_pattern) (list_pattern)] @local.definition.value) in the overlay.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(assignment\n  left: (pattern_list\n    (identifier) @local.definition.var))",
    reason:
      "Superseded by (assignment left: [(identifier) (pattern_list) (tuple_pattern) (list_pattern)] @local.definition.value) in the overlay.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(assignment\n  left: (tuple_pattern\n    (identifier) @local.definition.var))",
    reason:
      "Superseded by (assignment left: [(identifier) (pattern_list) (tuple_pattern) (list_pattern)] @local.definition.value) in the overlay.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern:
      "(assignment\n  left: (attribute\n    (identifier)\n    (identifier) @local.definition.field))",
    reason:
      "Attribute assignment obj.attr = ... mutates an attribute rather than declaring a lexical variable in the current scope.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(named_expression\n  (identifier) @local.definition.var)",
    reason:
      "Without name: field constraint, captures RHS identifiers of (x := y) as definitions and does not hoist out of comprehension scopes; the overlay captures name: as @local.definition.hoisted.",
  },
  {
    vendorFile: "nvim-treesitter/python.scm",
    pattern: "(as_pattern\n  alias: (as_pattern_target) @local.definition.var)",
    reason:
      "Captures the as_pattern_target wrapper node rather than its inner identifier; the overlay captures (as_pattern alias: (as_pattern_target (identifier) @local.definition.value)).",
  },
];

export const applyVendorDisables = (vendorId: VendorLocalsId): string => {
  let text = VENDOR_LOCALS_SOURCES[vendorId].content.replace(/\r\n/g, "\n");
  for (const entry of DISABLED_VENDOR_PATTERNS) {
    if (entry.vendorFile !== vendorId) continue;
    const firstIdx = text.indexOf(entry.pattern);
    if (firstIdx === -1) {
      throw new Error(
        `Disabled vendor pattern not found in ${vendorId}: ${JSON.stringify(entry.pattern)}`,
      );
    }
    const secondIdx = text.indexOf(entry.pattern, firstIdx + entry.pattern.length);
    if (secondIdx !== -1) {
      throw new Error(
        `Disabled vendor pattern matched multiple times in ${vendorId}: ${JSON.stringify(entry.pattern)}`,
      );
    }
    text = text.slice(0, firstIdx) + text.slice(firstIdx + entry.pattern.length);
  }
  return text;
};

export const LOCALS_QUERIES: Record<ScopeGrammarId, string> = {
  javascript: [
    applyVendorDisables("nvim-treesitter/ecma.scm"),
    applyVendorDisables("nvim-treesitter/javascript.scm"),
    javascriptOverlayQuery,
  ].join("\n\n"),
  typescript: [
    applyVendorDisables("nvim-treesitter/ecma.scm"),
    applyVendorDisables("nvim-treesitter/typescript.scm"),
    typescriptOverlayQuery,
  ].join("\n\n"),
  tsx: [
    applyVendorDisables("nvim-treesitter/ecma.scm"),
    applyVendorDisables("nvim-treesitter/typescript.scm"),
    applyVendorDisables("nvim-treesitter/tsx.scm"),
    typescriptOverlayQuery,
    tsxOverlayQuery,
  ].join("\n\n"),
  python: [applyVendorDisables("nvim-treesitter/python.scm"), pythonOverlayQuery].join("\n\n"),
};

export interface DecoratorBoundaryTable {
  readonly decoratorTypes: ReadonlySet<string>;
  readonly computedPropertyTypes: ReadonlySet<string>;
  readonly classBodyMemberTypes: ReadonlySet<string>;
  readonly signatureMemberTypes: ReadonlySet<string>;
  readonly classContainerTypes: ReadonlySet<string>;
}

export interface ReceiverOwnerTable {
  readonly methodTypes: ReadonlySet<string>;
  readonly fieldTypes: ReadonlySet<string>;
  readonly staticBlockTypes: ReadonlySet<string>;
  readonly passthroughTypes: ReadonlySet<string>;
  readonly banTypes: ReadonlySet<string>;
  readonly allowedDecorators: ReadonlySet<string>;
  readonly allowedAttrDecorators: ReadonlySet<string>;
}

export interface ScopeGrammarTable {
  readonly id: ScopeGrammarId;
  readonly rootScopeTypes: ReadonlySet<string>;
  readonly parentBoundScopeTypes: ReadonlySet<string>;
  readonly implicitBindings: Readonly<Record<string, readonly string[]>>;
  readonly transparentScopeTypes: ReadonlySet<string>;
  readonly supportsMergedDeclarations: boolean;
  readonly decodeEscapes: boolean;
  readonly allBindingsConst: boolean;
  readonly receiverStrategy: "js" | "python";
  readonly hoistBlockParentTypes: ReadonlySet<string>;
  readonly comprehensionScopeTypes: ReadonlySet<string>;
  readonly declaringNodeTypes: ReadonlySet<string>;
  readonly patternContainerTypes: ReadonlySet<string>;
  readonly parameterContainers: ReadonlySet<string>;
  readonly parameterStopTypes: ReadonlySet<string>;
  readonly tupleTypeContainers: ReadonlySet<string>;
  readonly alwaysConstDeclTypes: ReadonlySet<string>;
  readonly selfNamedExpressionTypes: ReadonlySet<string>;
  readonly moduleScopeAncestors: ReadonlySet<string>;
  readonly outerDeclWrapperTypes: ReadonlySet<string>;
  readonly decoratorSiblingTypes: ReadonlySet<string>;
  readonly anonymousDefaultValueTypes: ReadonlySet<string>;
  readonly typeDeclarationTypes: ReadonlySet<string>;
  readonly bannedIdentifiers: ReadonlySet<string>;
  readonly bannedStatementTypes: ReadonlySet<string>;
  readonly memberWriteTargetTypes: ReadonlySet<string>;
  readonly clickableNodeTypes: ReadonlySet<string>;
  readonly nonReferencePositions: ReadonlySet<string>;
  readonly typePositionNodes: ReadonlySet<string>;
  readonly memberChainTypes: ReadonlySet<string>;
  readonly dottedChainParentTypes: ReadonlySet<string>;
  readonly jsxElementTypes: ReadonlySet<string>;
  readonly decoratorBoundaries: DecoratorBoundaryTable;
  readonly receiverOwners: ReceiverOwnerTable;
}

const nodeTypeSet = (items: readonly string[] = []): ReadonlySet<string> => new Set(items);

const EMPTY_SET: ReadonlySet<string> = nodeTypeSet();

const JS_ROOT_SCOPE_TYPES: ReadonlySet<string> = nodeTypeSet(["program"]);
const PY_ROOT_SCOPE_TYPES: ReadonlySet<string> = nodeTypeSet(["module"]);

const JS_PARENT_BOUND_SCOPE_TYPES: ReadonlySet<string> = nodeTypeSet([
  "function_declaration",
  "function_signature",
  "generator_function_declaration",
  "class_declaration",
  "abstract_class_declaration",
  "interface_declaration",
  "type_alias_declaration",
  "enum_declaration",
  "internal_module",
  "module",
]);

const PY_PARENT_BOUND_SCOPE_TYPES: ReadonlySet<string> = nodeTypeSet([
  "function_definition",
  "class_definition",
  "type_alias_statement",
]);

const JS_IMPLICIT_BINDINGS: Readonly<Record<string, readonly string[]>> = {
  function_declaration: ["arguments"],
  generator_function_declaration: ["arguments"],
  function_expression: ["arguments"],
  generator_function: ["arguments"],
  method_definition: ["arguments"],
};

const PY_TRANSPARENT_SCOPE_TYPES: ReadonlySet<string> = nodeTypeSet(["class_definition"]);

const JS_HOIST_BLOCK_PARENTS: ReadonlySet<string> = nodeTypeSet([
  "function_declaration",
  "generator_function_declaration",
  "function_expression",
  "generator_function",
  "arrow_function",
  "method_definition",
  "class_static_block",
  "internal_module",
  "module",
]);

const PY_COMPREHENSION_SCOPE_TYPES: ReadonlySet<string> = nodeTypeSet([
  "list_comprehension",
  "dictionary_comprehension",
  "set_comprehension",
  "generator_expression",
]);

const JS_DECLARING_NODE_TYPES: ReadonlySet<string> = nodeTypeSet([
  "variable_declarator",
  "function_declaration",
  "function_signature",
  "generator_function_declaration",
  "function_expression",
  "generator_function",
  "class_declaration",
  "abstract_class_declaration",
  "class",
  "interface_declaration",
  "type_alias_declaration",
  "enum_declaration",
  "enum_assignment",
  "enum_body",
  "internal_module",
  "module",
  "import_alias",
  "import_require_clause",
  "import_specifier",
  "namespace_import",
  "import_clause",
  "type_parameter",
  "infer_type",
  "mapped_type_clause",
  "required_parameter",
  "optional_parameter",
  "catch_clause",
  "for_in_statement",
]);

const PY_DECLARING_NODE_TYPES: ReadonlySet<string> = nodeTypeSet([
  "function_definition",
  "class_definition",
  "assignment",
  "augmented_assignment",
  "for_statement",
  "for_in_clause",
  "as_pattern",
  "case_pattern",
  "named_expression",
  "type_alias_statement",
  "type_parameter",
  "import_statement",
  "import_from_statement",
  "aliased_import",
]);

const JS_PATTERN_CONTAINERS: ReadonlySet<string> = nodeTypeSet([
  "object_pattern",
  "array_pattern",
  "rest_pattern",
]);

const PY_PATTERN_CONTAINERS: ReadonlySet<string> = nodeTypeSet([
  "pattern_list",
  "tuple_pattern",
  "list_pattern",
  "list_splat_pattern",
  "dictionary_splat_pattern",
  "splat_pattern",
]);

const JS_PARAMETER_CONTAINERS: ReadonlySet<string> = nodeTypeSet([
  "formal_parameters",
  "required_parameter",
  "optional_parameter",
]);

const PY_PARAMETER_CONTAINERS: ReadonlySet<string> = nodeTypeSet([
  "parameters",
  "lambda_parameters",
  "default_parameter",
  "typed_parameter",
  "typed_default_parameter",
]);

const JS_PARAMETER_STOP_TYPES: ReadonlySet<string> = nodeTypeSet([
  "statement_block",
  "function_declaration",
  "function_expression",
  "arrow_function",
  "method_definition",
  "program",
]);

const PY_PARAMETER_STOP_TYPES: ReadonlySet<string> = nodeTypeSet(["block", "function_definition"]);

const TS_TUPLE_TYPE_CONTAINERS: ReadonlySet<string> = nodeTypeSet(["tuple_type"]);

const JS_ALWAYS_CONST_DECL_TYPES: ReadonlySet<string> = nodeTypeSet([
  "class_declaration",
  "abstract_class_declaration",
  "class",
  "enum_declaration",
  "internal_module",
  "module",
  "function_declaration",
  "generator_function_declaration",
  "interface_declaration",
  "type_alias_declaration",
]);

const JS_SELF_NAMED_EXPR_TYPES: ReadonlySet<string> = nodeTypeSet([
  "function_expression",
  "generator_function",
]);

const JS_MODULE_SCOPE_ANCESTORS: ReadonlySet<string> = nodeTypeSet([
  "program",
  "export_statement",
  "ambient_declaration",
  "expression_statement",
  "lexical_declaration",
  "variable_declaration",
  "using_declaration",
  "import_statement",
  "import_clause",
  "named_imports",
  "import_specifier",
  "namespace_import",
  "sequence_expression",
]);

const PY_MODULE_SCOPE_ANCESTORS: ReadonlySet<string> = nodeTypeSet([
  "module",
  "decorated_definition",
  "expression_statement",
  "assignment",
  "augmented_assignment",
  "import_statement",
  "import_from_statement",
  "aliased_import",
]);

const OUTER_DECL_WRAPPER_TYPES: ReadonlySet<string> = nodeTypeSet([
  "variable_declarator",
  "lexical_declaration",
  "variable_declaration",
  "using_declaration",
  "decorated_definition",
  "export_statement",
  "ambient_declaration",
]);

const DECORATOR_SIBLING_SET: ReadonlySet<string> = nodeTypeSet([
  "decorator",
  "attribute_item",
  "attribute",
  "outer_attribute_item",
]);

const JS_ANONYMOUS_DEFAULT_TYPES: ReadonlySet<string> = nodeTypeSet([
  "arrow_function",
  "function_expression",
  "generator_function",
  "function_declaration",
  "generator_function_declaration",
  "class",
  "class_declaration",
  "abstract_class_declaration",
]);

const JS_TYPE_DECL_TYPES: ReadonlySet<string> = nodeTypeSet([
  "interface_declaration",
  "type_alias_declaration",
]);

const JS_BANNED_IDENTIFIERS: ReadonlySet<string> = nodeTypeSet(["eval"]);
const PY_BANNED_IDENTIFIERS: ReadonlySet<string> = nodeTypeSet(["eval", "exec"]);

const JS_BANNED_STATEMENTS: ReadonlySet<string> = nodeTypeSet(["with_statement"]);
const PY_BANNED_STATEMENTS: ReadonlySet<string> = nodeTypeSet([
  "wildcard_import",
  "exec_statement",
]);

const JS_MEMBER_WRITE_TARGETS: ReadonlySet<string> = nodeTypeSet([
  "member_expression",
  "subscript_expression",
]);
const PY_MEMBER_WRITE_TARGETS: ReadonlySet<string> = nodeTypeSet(["attribute", "subscript"]);

const CLICKABLE_NODE_TYPES: ReadonlySet<string> = nodeTypeSet([
  "identifier",
  "type_identifier",
  "shorthand_property_identifier",
  "shorthand_property_identifier_pattern",
  "property_identifier",
  "private_property_identifier",
  "this",
  "super",
  "statement_identifier",
]);

const NON_REFERENCE_POSITIONS: ReadonlySet<string> = nodeTypeSet(["statement_identifier", "super"]);

const TS_TYPE_POSITION_NODES: ReadonlySet<string> = nodeTypeSet([
  "type_identifier",
  "nested_type_identifier",
]);

const JS_MEMBER_CHAIN_TYPES: ReadonlySet<string> = nodeTypeSet([
  "member_expression",
  "nested_identifier",
  "nested_type_identifier",
]);
const PY_MEMBER_CHAIN_TYPES: ReadonlySet<string> = nodeTypeSet(["attribute"]);

const PY_DOTTED_CHAIN_PARENTS: ReadonlySet<string> = nodeTypeSet([
  "case_pattern",
  "keyword_pattern",
  "class_pattern",
  "import_statement",
]);

const JSX_ELEMENT_TYPES: ReadonlySet<string> = nodeTypeSet([
  "jsx_opening_element",
  "jsx_closing_element",
  "jsx_self_closing_element",
]);

const JS_DECORATOR_BOUNDARIES: DecoratorBoundaryTable = {
  decoratorTypes: nodeTypeSet(["decorator"]),
  computedPropertyTypes: nodeTypeSet(["computed_property_name"]),
  classBodyMemberTypes: nodeTypeSet([
    "method_definition",
    "public_field_definition",
    "field_definition",
  ]),
  signatureMemberTypes: nodeTypeSet([
    "property_signature",
    "method_signature",
    "abstract_method_signature",
  ]),
  classContainerTypes: nodeTypeSet(["class_declaration", "abstract_class_declaration", "class"]),
};

const PY_DECORATOR_BOUNDARIES: DecoratorBoundaryTable = {
  decoratorTypes: nodeTypeSet(["decorator"]),
  computedPropertyTypes: EMPTY_SET,
  classBodyMemberTypes: EMPTY_SET,
  signatureMemberTypes: EMPTY_SET,
  classContainerTypes: nodeTypeSet(["class_definition"]),
};

const JS_RECEIVER_OWNERS: ReceiverOwnerTable = {
  methodTypes: nodeTypeSet(["method_definition"]),
  fieldTypes: nodeTypeSet(["public_field_definition", "field_definition"]),
  staticBlockTypes: nodeTypeSet(["class_static_block"]),
  passthroughTypes: nodeTypeSet(["arrow_function"]),
  banTypes: nodeTypeSet([
    "decorator",
    "computed_property_name",
    "class_heritage",
    "extends_clause",
    "implements_clause",
    "formal_parameters",
    "class_body",
    "class_declaration",
    "abstract_class_declaration",
    "class",
    "interface_declaration",
    "interface_body",
    "object_type",
    "method_signature",
    "abstract_method_signature",
    "property_signature",
    "call_signature",
    "construct_signature",
    "index_signature",
    "function_declaration",
    "generator_function_declaration",
    "function_expression",
    "generator_function",
  ]),
  allowedDecorators: EMPTY_SET,
  allowedAttrDecorators: EMPTY_SET,
};

const PY_RECEIVER_OWNERS: ReceiverOwnerTable = {
  methodTypes: nodeTypeSet(["function_definition"]),
  fieldTypes: EMPTY_SET,
  staticBlockTypes: EMPTY_SET,
  passthroughTypes: EMPTY_SET,
  banTypes: nodeTypeSet(["function_definition", "class_definition", "decorator"]),
  allowedDecorators: nodeTypeSet(["classmethod", "property"]),
  allowedAttrDecorators: nodeTypeSet(["setter", "deleter", "classmethod", "property"]),
};

const BASE_JS_GRAMMAR_TABLE: Omit<
  ScopeGrammarTable,
  "id" | "supportsMergedDeclarations" | "tupleTypeContainers"
> = {
  rootScopeTypes: JS_ROOT_SCOPE_TYPES,
  parentBoundScopeTypes: JS_PARENT_BOUND_SCOPE_TYPES,
  implicitBindings: JS_IMPLICIT_BINDINGS,
  transparentScopeTypes: EMPTY_SET,
  decodeEscapes: true,
  allBindingsConst: false,
  receiverStrategy: "js",
  hoistBlockParentTypes: JS_HOIST_BLOCK_PARENTS,
  comprehensionScopeTypes: EMPTY_SET,
  declaringNodeTypes: JS_DECLARING_NODE_TYPES,
  patternContainerTypes: JS_PATTERN_CONTAINERS,
  parameterContainers: JS_PARAMETER_CONTAINERS,
  parameterStopTypes: JS_PARAMETER_STOP_TYPES,
  alwaysConstDeclTypes: JS_ALWAYS_CONST_DECL_TYPES,
  selfNamedExpressionTypes: JS_SELF_NAMED_EXPR_TYPES,
  moduleScopeAncestors: JS_MODULE_SCOPE_ANCESTORS,
  outerDeclWrapperTypes: OUTER_DECL_WRAPPER_TYPES,
  decoratorSiblingTypes: DECORATOR_SIBLING_SET,
  anonymousDefaultValueTypes: JS_ANONYMOUS_DEFAULT_TYPES,
  typeDeclarationTypes: JS_TYPE_DECL_TYPES,
  bannedIdentifiers: JS_BANNED_IDENTIFIERS,
  bannedStatementTypes: JS_BANNED_STATEMENTS,
  memberWriteTargetTypes: JS_MEMBER_WRITE_TARGETS,
  clickableNodeTypes: CLICKABLE_NODE_TYPES,
  nonReferencePositions: NON_REFERENCE_POSITIONS,
  typePositionNodes: TS_TYPE_POSITION_NODES,
  memberChainTypes: JS_MEMBER_CHAIN_TYPES,
  dottedChainParentTypes: EMPTY_SET,
  jsxElementTypes: JSX_ELEMENT_TYPES,
  decoratorBoundaries: JS_DECORATOR_BOUNDARIES,
  receiverOwners: JS_RECEIVER_OWNERS,
};

export const SCOPE_GRAMMAR_TABLES: Record<ScopeGrammarId, ScopeGrammarTable> = {
  typescript: {
    ...BASE_JS_GRAMMAR_TABLE,
    id: "typescript",
    supportsMergedDeclarations: true,
    tupleTypeContainers: TS_TUPLE_TYPE_CONTAINERS,
  },
  tsx: {
    ...BASE_JS_GRAMMAR_TABLE,
    id: "tsx",
    supportsMergedDeclarations: true,
    tupleTypeContainers: TS_TUPLE_TYPE_CONTAINERS,
  },
  javascript: {
    ...BASE_JS_GRAMMAR_TABLE,
    id: "javascript",
    supportsMergedDeclarations: false,
    tupleTypeContainers: EMPTY_SET,
  },
  python: {
    id: "python",
    rootScopeTypes: PY_ROOT_SCOPE_TYPES,
    parentBoundScopeTypes: PY_PARENT_BOUND_SCOPE_TYPES,
    implicitBindings: {},
    transparentScopeTypes: PY_TRANSPARENT_SCOPE_TYPES,
    supportsMergedDeclarations: false,
    decodeEscapes: false,
    allBindingsConst: true,
    receiverStrategy: "python",
    hoistBlockParentTypes: EMPTY_SET,
    comprehensionScopeTypes: PY_COMPREHENSION_SCOPE_TYPES,
    declaringNodeTypes: PY_DECLARING_NODE_TYPES,
    patternContainerTypes: PY_PATTERN_CONTAINERS,
    parameterContainers: PY_PARAMETER_CONTAINERS,
    parameterStopTypes: PY_PARAMETER_STOP_TYPES,
    tupleTypeContainers: EMPTY_SET,
    alwaysConstDeclTypes: EMPTY_SET,
    selfNamedExpressionTypes: EMPTY_SET,
    moduleScopeAncestors: PY_MODULE_SCOPE_ANCESTORS,
    outerDeclWrapperTypes: OUTER_DECL_WRAPPER_TYPES,
    decoratorSiblingTypes: DECORATOR_SIBLING_SET,
    anonymousDefaultValueTypes: EMPTY_SET,
    typeDeclarationTypes: EMPTY_SET,
    bannedIdentifiers: PY_BANNED_IDENTIFIERS,
    bannedStatementTypes: PY_BANNED_STATEMENTS,
    memberWriteTargetTypes: PY_MEMBER_WRITE_TARGETS,
    clickableNodeTypes: CLICKABLE_NODE_TYPES,
    nonReferencePositions: NON_REFERENCE_POSITIONS,
    typePositionNodes: EMPTY_SET,
    memberChainTypes: PY_MEMBER_CHAIN_TYPES,
    dottedChainParentTypes: PY_DOTTED_CHAIN_PARENTS,
    jsxElementTypes: EMPTY_SET,
    decoratorBoundaries: PY_DECORATOR_BOUNDARIES,
    receiverOwners: PY_RECEIVER_OWNERS,
  },
};
