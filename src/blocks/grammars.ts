import type { BlockKind } from "@purr/api-types";
import type { GrammarId } from "../highlight/policy.ts";
import {
  ampersandInText,
  bareOption,
  caseRange,
  closingParenthesis,
  cssHead,
  cssStatement,
  definedInCode,
  directiveInCode,
  dottedLayer,
  emptyTuple,
  importType,
  iniLine,
  instructionLine,
  leadingCombinator,
  macroBeforeCall,
  macroInDeclaration,
  missingAmpersand,
  missingToken,
  nestingSelector,
  offsetofMember,
  trailingComma,
  typeArgument,
  typeofImportArgument,
  type Exemption,
} from "./exemptions.ts";
import { hasLateEndTag } from "./htmlTags.ts";
import type { BlockSyntaxNode } from "./syntax.ts";

/** What the block code has to know of a grammar besides its query, all of it by node type. */
export interface BlockGrammar {
  /** Only these errors are left out of the reckoning; any other counts. */
  readonly exemptions: readonly Exemption[];
  /**
   * What opens a block, a list or a value, with what closes it. An error with one and not the other
   * in it can put the rest of the file out of step.
   */
  readonly closers: Readonly<Record<string, string>>;
  /** Tags, or tokens only they have: an error with one in it does the same. */
  readonly tags: readonly string[];
  /**
   * Kinds that an error right after a block puts in doubt though it has a closer. The braces of a
   * `case` don't end it, as more statements can follow them. Others can be those of something else:
   * in Swift, those of `if a.b { … } els { … }` are read as an argument of `a.b`.
   */
  readonly inDoubtBeforeError: readonly BlockKind[];
  /**
   * An `else` starts in the column its statement does. One that doesn't is another's, whose own line
   * could not be read.
   */
  readonly alignsElse: boolean;
  /** What can be written before a declaration, on lines of its own. A block starts after them. */
  readonly annotations: readonly string[];
  /**
   * Whether `part`, which starts the node of a block, is not of the block after all, by what comes
   * `next` in it: a macro on a line of its own can be read as the type of the function below it.
   */
  readonly isApart?: (part: BlockSyntaxNode, next: BlockSyntaxNode) => boolean;
  /**
   * Text that a literal has on the lines after it, where the grammar puts that between other nodes as
   * it does a comment. A block without a closer can end with it.
   */
  readonly heredocs: readonly string[];
  /** Strings and the like, which can have other nodes in them. What is one token needs no name. */
  readonly literals: readonly string[];
  /**
   * What holds statements that a line break alone can end: `a b` on one line is something else than
   * `a` and `b` on two.
   */
  readonly lists: readonly string[];
  /** Words and brackets that only a line break or a `;` can part from a statement before them. */
  readonly afterEnd: readonly string[];
  /** What has its line to itself wherever it is, such as a directive. */
  readonly ownLines: readonly string[];
  /** Text over several lines in which a line break is the same as a space. */
  readonly flowing: readonly string[];
  /**
   * Whether the code was read wrongly without an error, where no pattern of the query can tell: the
   * nodes that show it can be any number of levels apart. The file then has no blocks.
   */
  readonly isMisread?: (root: BlockSyntaxNode) => boolean;
}

/** A grammar that closes blocks with words adds them: `{ ...BRACKETS, do: "done" }`. */
const BRACKETS = { "(": ")", "[": "]", "{": "}", "${": "}", "{|": "|}" };

/** By what the grammars call them: one that means something else by a name has a list of its own. */
const LITERALS = [
  "AttValue",
  "ansi_c_string",
  "block_string",
  "bytes_string",
  "c_string",
  "char_literal",
  "character_literal",
  // Words written beside one another, such as a shell's `"$a"b`.
  "concatenation",
  "delimited_symbol",
  "double_quote_scalar",
  "double_quoted_string",
  "encapsed_string",
  "expansion",
  "heredoc",
  "heredoc_block",
  "heredoc_body",
  "heredoc_redirect",
  "interpolated_string_expression",
  "interpreted_string_literal",
  "json_string",
  "line_string_literal",
  "multi_line_string_literal",
  "nowdoc",
  "quoted_attribute_value",
  "quoted_key",
  "raw_string",
  "raw_string_literal",
  "regex",
  "regex_literal",
  "rune_literal",
  "shell_command_expression",
  "single_quote_scalar",
  "single_quoted_string",
  "string",
  "string_literal",
  "string_value",
  "template_literal_type",
  "template_string",
  "translated_string",
  "verbatim_string_literal",
];

const DEFAULT: BlockGrammar = {
  exemptions: [],
  closers: BRACKETS,
  tags: [],
  inDoubtBeforeError: ["case"],
  alignsElse: false,
  annotations: [],
  heredocs: [],
  literals: LITERALS,
  lists: [],
  afterEnd: [],
  ownLines: [],
  flowing: [],
};

const DIRECTIVES = [
  "#define",
  "#elif",
  "#elifdef",
  "#elifndef",
  "#else",
  "#endif",
  "#if",
  "#ifdef",
  "#ifndef",
  "#include",
  "preproc_directive",
  "preproc_if",
  "preproc_ifdef",
  "preproc_elif",
  "preproc_elifdef",
  "preproc_else",
  "preproc_def",
  "preproc_function_def",
  "preproc_include",
  "preproc_call",
];

const ECMASCRIPT_LISTS = ["statement_block", "class_body", "switch_case", "switch_default"];

const ECMASCRIPT_AFTER_END = ["case", "default", "else", "while"];

const JSX_TAGS = ["jsx_opening_element", "jsx_self_closing_element", "</"];

/**
 * `A_MACRO` above a function, read as the type of it. It is no type when anything but lines of space
 * or comments, or another type, comes before the name: `a_type` above `go() {` is one.
 */
const macroOnItsLine = (part: BlockSyntaxNode, next: BlockSyntaxNode): boolean => {
  const rows = next.startPosition.row - part.endPosition.row;
  return (
    ["type_identifier", "macro_type_specifier"].includes(part.type) &&
    (rows > 1 || (rows === 1 && !next.type.endsWith("declarator")))
  );
};

const C_FAMILY: Partial<BlockGrammar> = {
  exemptions: [
    missingToken(";", "::", "#endif"),
    macroInDeclaration,
    macroBeforeCall,
    caseRange,
    directiveInCode,
    definedInCode,
    closingParenthesis,
    offsetofMember,
    typeArgument,
  ],
  isApart: macroOnItsLine,
  annotations: ["attribute_declaration", "attribute_specifier"],
  ownLines: DIRECTIVES,
};

const GRAMMARS: Partial<Record<GrammarId, Partial<BlockGrammar>>> = {
  bash: {
    closers: {
      ...BRACKETS,
      "$(": ")",
      "((": "))",
      "$((": "))",
      "[[": "]]",
      if: "fi",
      do: "done",
      case: "esac",
    },
    lists: [
      "if_statement",
      "elif_clause",
      "else_clause",
      "while_statement",
      "do_group",
      "case_item",
      "compound_statement",
      "subshell",
      "command_substitution",
      "process_substitution",
    ],
    afterEnd: ["then", "do", "elif", "else", "fi", "done", "esac", "}"],
  },
  blood: { annotations: ["attribute", "pin"], lists: ["block"] },
  c: C_FAMILY,
  cpp: C_FAMILY,
  csharp: {
    annotations: ["attribute_list", "preproc_if_in_attribute_list"],
    ownLines: [
      "preproc_if_in_attribute_list",
      "preproc_if",
      "preproc_elif",
      "preproc_else",
      "preproc_region",
      "preproc_endregion",
      "preproc_pragma",
      "preproc_nullable",
      "preproc_line",
    ],
  },
  css: { exemptions: [cssStatement, cssHead, dottedLayer, nestingSelector] },
  // Brackets are in pairs in one argument only, and end nothing that a line does not.
  dockerfile: { exemptions: [instructionLine, bareOption], closers: {} },
  html: {
    tags: ["start_tag", "end_tag", "self_closing_tag", "erroneous_end_tag", "<", "</", "/>"],
    isMisread: hasLateEndTag,
  },
  go: { lists: ["statement_list"], afterEnd: ["case", "default"] },
  graphql: { annotations: ["description"] },
  ini: { exemptions: [iniLine] },
  java: { annotations: ["annotation", "marker_annotation"] },
  javascript: {
    exemptions: [ampersandInText],
    tags: JSX_TAGS,
    annotations: ["decorator"],
    lists: ECMASCRIPT_LISTS,
    afterEnd: ECMASCRIPT_AFTER_END,
    flowing: ["jsx_text"],
  },
  json: { exemptions: [trailingComma] },
  kotlin: { annotations: ["annotation"], lists: ["statements"] },
  // A line ends whatever bracket is open in it, so only words are in pairs over several.
  make: {
    closers: {
      ifdef: "endif",
      ifndef: "endif",
      ifeq: "endif",
      ifneq: "endif",
      define: "endef",
    },
  },
  markdown: { flowing: ["inline"], ownLines: ["block_continuation"] },
  php: { annotations: ["attribute_list"] },
  python: { alignsElse: true, annotations: ["decorator"] },
  ruby: {
    heredocs: ["heredoc_body"],
    // In backticks.
    literals: [...LITERALS, "subshell"],
    lists: [
      "parenthesized_statements",
      "block_body",
      "body_statement",
      "begin",
      "then",
      "else",
      "do",
      "ensure",
      "interpolation",
      // What these start with ends with its line too: `if a`, `def b`.
      "if",
      "elsif",
      "unless",
      "while",
      "until",
      "for",
      "when",
      "in_clause",
      "method",
      "singleton_method",
      "class",
      "module",
    ],
    // With or without an error's name after it.
    ownLines: ["rescue"],
    closers: {
      ...BRACKETS,
      "%w(": ")",
      "%i(": ")",
      ...Object.fromEntries(
        [
          "def",
          "class",
          "module",
          "do",
          "if",
          "unless",
          "while",
          "until",
          "for",
          "case",
          "begin",
        ].map((word) => [word, "end"]),
      ),
    },
  },
  rust: { annotations: ["attribute_item"] },
  // Parentheses open and close no block, and the grammar loses count of them in maps.
  scss: {
    exemptions: [cssStatement, cssHead, leadingCombinator, missingAmpersand, missingToken(")")],
    closers: { "{": "}", "#{": "}" },
  },
  sql: { closers: { ...BRACKETS, keyword_begin: "keyword_end", keyword_case: "keyword_end" } },
  swift: {
    exemptions: [emptyTuple],
    inDoubtBeforeError: ["case", "callback"],
    annotations: ["attribute"],
    lists: ["statements"],
  },
  tsx: {
    exemptions: [importType, typeofImportArgument, ampersandInText],
    tags: JSX_TAGS,
    annotations: ["decorator"],
    lists: ECMASCRIPT_LISTS,
    afterEnd: ECMASCRIPT_AFTER_END,
    flowing: ["jsx_text"],
  },
  typescript: {
    exemptions: [importType, typeofImportArgument],
    annotations: ["decorator"],
    lists: ECMASCRIPT_LISTS,
    afterEnd: ECMASCRIPT_AFTER_END,
  },
  xml: { tags: ["STag", "ETag", "EmptyElemTag", "<", "</", "/>"] },
  yaml: { lists: ["block_mapping", "block_sequence"] },
};

export const blockGrammarFor = (grammar: GrammarId): BlockGrammar => ({
  ...DEFAULT,
  ...GRAMMARS[grammar],
});
