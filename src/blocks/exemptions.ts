import type { BlockSyntaxNode } from "./syntax.ts";

/**
 * Whether an error is a known gap in the grammar, in code that is right. It is given every node with
 * an error in it, an ERROR or any other, with its parent and its place there: a node asked for its
 * neighbours searches the tree for itself. It goes by the types of nodes, never by their text, which
 * can be made to look like anything.
 */
export type Exemption = (error: BlockSyntaxNode, parent: BlockSyntaxNode, index: number) => boolean;

const typesOf = (node: BlockSyntaxNode): string => node.children.map((c) => c.type).join(" ");

/** `import("…")` */
const isImportCall = (node: BlockSyntaxNode | undefined): boolean =>
  node?.type === "call_expression" &&
  !node.hasError &&
  typesOf(node) === "import arguments" &&
  typesOf(node.lastChild!) === "( string )";

/** Whether `node` ends in `<typeof import("…")`, which the grammar reads as a comparison. */
const endsInTypeofImport = (node: BlockSyntaxNode | undefined): boolean => {
  let parent = node;
  for (let last = parent?.lastChild; last; parent = last, last = last.lastChild) {
    if (last.type !== "unary_expression" || parent?.type !== "binary_expression") continue;
    const operator = parent.child(parent.childCount - 2);
    return (
      operator?.type === "<" &&
      typesOf(last) === "typeof call_expression" &&
      isImportCall(last.lastChild!)
    );
  }
  return false;
};

const isEmptyParameters = (node: BlockSyntaxNode | undefined): boolean =>
  node?.type === "formal_parameters" && typesOf(node) === "( )";

/**
 * `load<typeof import("…")>()`: the error is the `>()`, or only the `()`, with or without its `;`,
 * when the statement after it was read as part of the comparison.
 */
export const typeofImportArgument: Exemption = (error, parent, index) => {
  if (!error.isError) return false;
  const siblings = parent.children;
  const types = typesOf(error);
  if (types === "> formal_parameters") {
    return isEmptyParameters(error.children[1]) && endsInTypeofImport(siblings[index - 1]);
  }
  const next = siblings[index + 1];
  const ended =
    types === "formal_parameters ;" ||
    (types === "formal_parameters" &&
      next !== undefined &&
      next.startPosition.row > error.endPosition.row);
  return (
    ended &&
    isEmptyParameters(error.children[0]) &&
    siblings[index - 1]?.type === ">" &&
    endsInTypeofImport(siblings[index - 2])
  );
};

/** `x: import("…").Name[]` or `["key"]`: the error is all of the type before the bracket. */
export const importType: Exemption = (error, parent, index) => {
  const member = error.children[0];
  return (
    error.isError &&
    parent.type === "type_annotation" &&
    parent.children[index - 1]?.type === ":" &&
    parent.children[index + 1]?.type === "tuple_type" &&
    typesOf(error) === "member_expression" &&
    typesOf(member!) === "call_expression . property_identifier" &&
    isImportCall(member!.children[0])
  );
};

/** `<p>Salt & pepper</p>`: the error is the `&` and the words after it. */
export const ampersandInText: Exemption = (error, parent, index) =>
  error.isError &&
  parent.children[index - 1]?.type === "jsx_text" &&
  parent.type === "jsx_element" &&
  error.childCount > 0 &&
  error.children.every((c, i) => c.type === (i === 0 ? "&" : "identifier"));

/** `()` as a value: Swift's grammar reads it as the operator `(!)`, with its `!` missing. */
export const emptyTuple: Exemption = (error, parent) => {
  if (error.type !== "bang" || parent.type !== "tuple_expression") return false;
  const parts = parent.children.filter((c) => !c.isExtra);
  return (
    parts.map((c) => c.type).join(" ") === "( bang )" &&
    !parts[0]!.isMissing &&
    !parts[2]!.isMissing
  );
};

/** Whether a token of one of these types is in `node`, outside any whole `#{…}`. */
const hasToken = (node: BlockSyntaxNode, types: RegExp): boolean => {
  const cursor = node.walk();
  try {
    for (;;) {
      if (types.test(cursor.nodeType)) return true;
      const isWhole = cursor.nodeType === "interpolation" && !cursor.currentNode.hasError;
      if (!isWhole && cursor.gotoFirstChild()) continue;
      while (!cursor.gotoNextSibling()) if (!cursor.gotoParent()) return false;
    }
  } finally {
    cursor.delete();
  }
};

// oxlint-disable-next-line purr/no-adhoc-state -- constant: statements
const CSS_STATEMENTS: ReadonlySet<string> = new Set([
  "declaration",
  "forward_statement",
  "import_statement",
  "include_statement",
  "return_statement",
  "use_statement",
]);

/**
 * `aspect-ratio: 1 / 1.5;`, `@use "a" as b;`, `@extend %c;`: only braces open and close a block, and
 * these have none but those of a `#{$d}`. The `)` of `url(../a.png)` can be in an error after the
 * declaration.
 */
export const cssStatement: Exemption = (error, parent, index) => {
  if (parent.type !== "block" && parent.type !== "stylesheet") return false;
  const siblings = parent.children;
  const next = siblings[index + 1];
  const last = error.lastChild;
  const isParenthesis = (node: BlockSyntaxNode | undefined): boolean =>
    node?.isError === true && typesOf(node) === ")";
  if (isParenthesis(error)) return siblings[index - 1]?.type === "declaration";
  if (!CSS_STATEMENTS.has(error.type) && !error.isError) return false;
  const isEnded =
    (last?.type === ";" && !last.isMissing) ||
    /^[;}]$/.test(next?.type ?? "") ||
    isParenthesis(next);
  return isEnded && !hasToken(error, /^#?[{}]$/);
};

// oxlint-disable-next-line purr/no-adhoc-state -- constant: what has a head before its braces
const CSS_HEADS: ReadonlySet<string> = new Set([
  "at_rule",
  "each_statement",
  "else_if_clause",
  "for_statement",
  "function_statement",
  "if_statement",
  "include_statement",
  "keyframe_block",
  "media_statement",
  "mixin_statement",
  "supports_statement",
  "while_statement",
]);

/** `@media (width >= 40rem) {`, `@container card (…) {`: what an at-rule has before its braces. */
export const cssHead: Exemption = (error, parent) =>
  CSS_HEADS.has(parent.type) &&
  error.type !== "block" &&
  /^(block|else_clause|else_if_clause)$/.test(parent.lastChild?.type ?? "") &&
  // With a `;` in it, it is a statement, and the braces are those of something after it. A quote
  // without its pair can hide one.
  !hasToken(error, /^(#?[{}]|;)$/) &&
  !error.children.some((c) => c.type === '"' || c.type === "'");

/** `> .item {` in another rule: the grammar reads the rule, and the `>` before it as an error. */
export const leadingCombinator: Exemption = (error, parent, index) =>
  error.isError &&
  parent.type === "block" &&
  /^[>+~]$/.test(typesOf(error)) &&
  parent.children[index + 1]?.type === "rule_set";

/** `> span {` in another rule: before a tag, the grammar wants an `&` in front of the combinator. */
export const missingAmpersand: Exemption = (error, parent, index) =>
  error.isMissing &&
  error.type === "nesting_selector" &&
  index === 0 &&
  ["child_selector", "sibling_selector", "adjacent_sibling_selector"].includes(parent.type) &&
  [">", "+", "~"].includes(parent.children[1]?.type ?? "");

/** `.item & {` in another rule: a `&` opens and closes nothing. */
export const nestingSelector: Exemption = (error, parent) =>
  error.isError &&
  (parent.type === "rule_set" || parent.type.endsWith("_selector")) &&
  typesOf(error) === "nesting_selector";

/** `@layer base.reset {`: read as `@layer base;` with its `;` missing, and a rule for `.reset`. */
export const dottedLayer: Exemption = (error, parent, index) => {
  const next = parent.children[index + 1];
  return (
    error.type === "at_rule" &&
    typesOf(error) === "at_keyword keyword_query ;" &&
    error.lastChild!.isMissing &&
    next?.type === "rule_set" &&
    next.startIndex === error.endIndex
  );
};

/** The comma after the last entry of a JSON file that can have comments: a `tsconfig.json`. */
export const trailingComma: Exemption = (error, parent, index) => {
  const siblings = parent.children;
  const isComment = (node: BlockSyntaxNode | undefined): boolean =>
    node !== undefined && node.isExtra && !node.isError;
  let last = index - 1;
  while (isComment(siblings[last])) last--;
  let next = index + 1;
  while (isComment(siblings[next])) next++;
  const before = siblings[last]?.type;
  const after = siblings[next]?.type;
  // In an array the grammar can take it for one before a value, which is then missing.
  if (error.isMissing) return before === "," && after === "]";
  const isLast = before === "pair" ? after === "}" : after === "]" && !/^[[,]$/.test(before ?? ",");
  return error.isError && typesOf(error) === "," && isLast;
};

/** A line without a `=`, as the lines of a longer value are: only a `[` before anything else counts. */
export const iniLine: Exemption = (error, parent, index) => {
  const next = parent.children[index + 1];
  return (
    error.isError &&
    !error.children.some((c) => c.type === "[" || c.type === "]") &&
    (next?.type !== "section" || next.startPosition.row > error.endPosition.row)
  );
};

/**
 * `LABEL maintainer "…"`: an old form of a Dockerfile's instruction, in an error that has all of its
 * line. Only a backslash or a heredoc takes an instruction past that. Without a word such as `LABEL`
 * the line could be one of a longer instruction. A `FROM` ends the stage before it, which must not go
 * on past one that can't be read.
 */
export const instructionLine: Exemption = (error, parent, index) => {
  const after = parent.children[index + 1];
  const { row } = error.endPosition;
  return (
    error.isError &&
    parent.type === "source_file" &&
    /^(?!FROM$)[A-Z]+$/.test(error.children[0]?.type ?? "") &&
    error.startPosition.row === row &&
    (!after || after.startPosition.row > row)
  );
};

/** `COPY --link a b`, `RUN --mount=type=bind,rw --mount=…`: an option without a value, before the rest. */
export const bareOption: Exemption = (error, parent, index) => {
  const before = parent.children[index - 1]?.type ?? "";
  const after = parent.children[index + 1];
  const isOption =
    (typesOf(error) === "--" && /^([A-Z]+|param)$/.test(before)) ||
    (typesOf(error) === "," && before === "mount_param");
  return error.isError && isOption && after?.startPosition.row === error.endPosition.row;
};

/**
 * Tokens that open and close no block, and that right code can be read as missing: the `;` after a C
 * macro. Any other missing token is one a block may need.
 */
export const missingToken =
  (...types: string[]): Exemption =>
  (error) =>
    error.isMissing && types.includes(error.type);

const DECLARATIONS = [
  "declaration",
  "field_declaration",
  "function_definition",
  "lambda_expression",
  "parameter_declaration",
  "parameter_list",
  "pointer_declarator",
];

/**
 * `static NORETURN void f(int a UNUSED)`: a name too many, which C's macros can be, or two before a
 * function: C++ reads `EXPORT struct a *f() {` so.
 */
export const macroInDeclaration: Exemption = (error, parent) => {
  const types = error.isError ? typesOf(error) : "";
  return (
    (types === "identifier" && DECLARATIONS.includes(parent.type)) ||
    (types === "identifier identifier" && parent.type === "function_definition")
  );
};

/** `case 1 ... 5:`, a range, which compilers take and the grammars of C and C++ don't. */
export const caseRange: Exemption = (error, parent, index) => {
  if (!error.isError || parent.type !== "case_statement") return false;
  const [first, second] = error.children;
  // The error is all of `...` and one end, or only the second end.
  return error.childCount === 1
    ? first!.type === "parameter_pack_expansion" ||
        parent.children[index - 1]?.type === "parameter_pack_expansion"
    : error.childCount === 2 &&
        (first!.type === "..." || (second!.type === "..." && first!.isNamed));
};

const DIRECTIVES = /^((#(if|ifdef|ifndef)( identifier)?|#(else|endif)|preproc_directive)( |$))+$/;

/** `#if`, `#else` and `#endif` between the parts of a condition or a call. */
export const directiveInCode: Exemption = (error) =>
  error.isError && DIRECTIVES.test(typesOf(error));

/**
 * `#if defined(A)` in a list or a call, as a second error has the `)`: that is `closingParenthesis`.
 */
export const definedInCode: Exemption = (error) =>
  error.isError &&
  /^((#endif|preproc_directive) )*(#if|preproc_directive) defined \($/.test(typesOf(error));

/**
 * The `)` of a call or a condition whose start the grammar took for something else, as in
 * `#if defined(A)`, `offsetof(struct a, b[c])` and `MACRO(struct a, b);`.
 */
export const closingParenthesis: Exemption = (error, parent, index) => {
  if (!error.isError || typesOf(error) !== ")") return false;
  const before = parent.children[index - 1]?.type;
  const after = parent.children[index + 1]?.type;
  return (
    (parent.type === "expression_statement" && after === ";") ||
    (parent.type === "initializer_list" && before === "initializer_pair" && after !== undefined) ||
    (["binary_expression", "field_expression"].includes(parent.type) &&
      index === 1 &&
      before === "identifier")
  );
};

/** `offsetof(struct a, b[c])`: the `[c]` is read as after it, and its `)` as missing. */
export const offsetofMember: Exemption = (error, parent) =>
  error.isMissing && error.type === ")" && parent.type === "offsetof_expression";

/** `MACRO(struct a, b);`: a type among the arguments, which makes them operands of a `,`. */
export const typeArgument: Exemption = (error, parent, index) =>
  error.isError &&
  parent.type === "comma_expression" &&
  index === 1 &&
  parent.children[0]!.type === "identifier" &&
  typesOf(error) === "( type_descriptor";

/**
 * `for_each(a) go(b);` and `module_init(a) MODULE_LICENSE("b");`: the macro is read as a type, and
 * the call after it as its name and an expression.
 */
export const macroBeforeCall: Exemption = (error, parent, index) => {
  const next = parent.children[index + 1];
  return (
    error.isError &&
    /^macro_type_specifier( function_declarator)* identifier \($/.test(typesOf(error)) &&
    next?.type === "expression_statement" &&
    typesOf(next).endsWith("ERROR ;")
  );
};
