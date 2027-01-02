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
   * Kinds that an error right after a block puts in doubt, as the braces can be those of something
   * else: in Swift, those of `if a.b { … } els { … }` are read as an argument of `a.b`.
   */
  readonly inDoubtBeforeError: readonly BlockKind[];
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
  /**
   * Whether the code was read wrongly without an error, where no pattern of the query can tell: the
   * nodes that show it can be any number of levels apart. The file then has no blocks.
   */
  readonly isMisread?: (root: BlockSyntaxNode) => boolean;
}

/** A grammar that closes blocks with words adds them: `{ ...BRACKETS, do: "done" }`. */
const BRACKETS = { "(": ")", "[": "]", "{": "}", "${": "}", "{|": "|}" };

const DEFAULT: BlockGrammar = {
  exemptions: [],
  closers: BRACKETS,
  tags: [],
  inDoubtBeforeError: [],
  annotations: [],
  heredocs: [],
};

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
  },
  blood: { annotations: ["attribute", "pin"] },
  c: C_FAMILY,
  cpp: C_FAMILY,
  csharp: { annotations: ["attribute_list", "preproc_if_in_attribute_list"] },
  css: { exemptions: [cssStatement, cssHead, dottedLayer, nestingSelector] },
  // Brackets are in pairs in one argument only, and end nothing that a line does not.
  dockerfile: { exemptions: [instructionLine, bareOption], closers: {} },
  html: {
    tags: ["start_tag", "end_tag", "self_closing_tag", "erroneous_end_tag", "<", "</", "/>"],
    isMisread: hasLateEndTag,
  },
  graphql: { annotations: ["description"] },
  ini: { exemptions: [iniLine] },
  java: { annotations: ["annotation", "marker_annotation"] },
  javascript: {
    exemptions: [ampersandInText],
    tags: JSX_TAGS,
    annotations: ["decorator"],
  },
  json: { exemptions: [trailingComma] },
  kotlin: { annotations: ["annotation"] },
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
  php: { annotations: ["attribute_list"] },
  python: { annotations: ["decorator"] },
  ruby: {
    heredocs: ["heredoc_body"],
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
  swift: { exemptions: [emptyTuple], inDoubtBeforeError: ["callback"], annotations: ["attribute"] },
  tsx: {
    exemptions: [importType, typeofImportArgument, ampersandInText],
    tags: JSX_TAGS,
    annotations: ["decorator"],
  },
  typescript: {
    exemptions: [importType, typeofImportArgument],
    annotations: ["decorator"],
  },
  xml: { tags: ["STag", "ETag", "EmptyElemTag", "<", "</", "/>"] },
};

export const blockGrammarFor = (grammar: GrammarId): BlockGrammar => ({
  ...DEFAULT,
  ...GRAMMARS[grammar],
});
