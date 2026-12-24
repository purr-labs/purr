import type {
  DefinitionCandidateKind,
  RabbitHoleConfidence,
  RabbitHoleDirection,
  RabbitHoleEnclosingSymbol,
  RabbitHoleAppearanceRole,
  RabbitHoleEdgeKind,
} from "@purr/api-types";
import {
  decodeJsStringLiteral,
  hasAnonymousChild,
  nodeEndLine,
  normalizeJsNumberLiteral,
  unwrapSyntaxExpression,
} from "./identifiers.ts";
import type { OutlineSyntaxNode } from "./extract.ts";
import {
  importedPath,
  definingScope,
  isNodeWithin,
  memberPath,
  scopeAround,
  type ScopeNode,
  type ScopeSyntaxNode,
  type ScopeTree,
} from "./scopes.ts";

/** The `paramIndex` of a function's own name, for an argument that no parameter is found to take. */
export const NO_PARAMETER = -1;

export interface FlowSliceQuery {
  readonly line: number;
  readonly column: number;
  readonly direction?: RabbitHoleDirection;
  readonly paramIndex?: number;
  readonly memberName?: string;
  readonly elementCarrier?: boolean;
  readonly hasBlankedLines?: boolean;
}

/**
 * One part of a value made of several: `b` in `return a, b` is at index 1, and `y`
 * in `{ y: b }` at key "y". `isRun` and `exceptKeys` are what a spread or a rest
 * pattern stands for: any number of items, even none. So all that is known of an item
 * after one is the first index it can have, and `orLater` says so. `leaves` is how many
 * items after this part go elsewhere, as one does in Ruby's `def f(*rest, last)`. `isOne`
 * marks a single item whose key can't be read.
 */
export type ValuePart =
  | {
      readonly index: number;
      readonly orLater?: boolean;
      readonly isRun?: boolean;
      readonly leaves?: number;
    }
  | { readonly key: string }
  | { readonly exceptKeys: readonly string[]; readonly isOne?: boolean };

/**
 * What a name must be to give a value its type: in `x = f()` a type or a function that
 * returns one, in `x = F.create()` a type. Without it, any type or value will do.
 */
export type TypeSource = "call" | "factory" | "constructor";

/** The name in a file that says of what type a value is. */
export interface ValueType {
  readonly name: string;
  readonly line: number;
  readonly column: number;
  /** It isn't a type that the file declares, even if there is another of that name. */
  readonly elsewhere?: boolean;
  /** Only this folder can declare it: in Go, that is what an unqualified name means. */
  readonly isInFolder?: boolean;
  /** Where Go may import its package from. */
  readonly imported?: GoImport;
  readonly from?: TypeSource;
  /** Which of several results of the call it is, as in Go's `c, err := f()`. */
  readonly index?: number;
  /** The value is what these fields of that type hold, one in the other: `a.b` in `s.a.b.m()`. */
  readonly fields?: readonly string[];
  /** How sure it is, if a field holds it. */
  readonly field?: FieldEvidence;
}

/** What the file of a field shows about its type, besides that type. */
export interface FieldEvidence {
  /** The field is declared with it. Otherwise only assignments say so, and another file may have more. */
  readonly isDeclared: boolean;
  /** Something may set the field to what can't be told. */
  readonly isOpen: boolean;
  /** What else it is, or may be, given: that may have the same methods, or others. */
  readonly others: readonly ValueType[];
}

export interface GoImport {
  readonly paths: readonly string[];
  /** Which of them is meant: the one whose package is called so. An import may rename it instead. */
  readonly packageName?: string;
}

/** What a file says about its classes. */
export interface FileClasses {
  /** What Go's `package p` says. */
  readonly packageName?: string;
  readonly classes: readonly {
    readonly name: string;
    /** The types that it extends or implements, by the names they are declared with. */
    readonly bases: readonly ValueType[];
    /** It also extends what a call or a variable gives. */
    readonly isUnclear: boolean;
  }[];
  /** Other names that it gives to what has one: `from a import Client as Mixin`, `M = Client`. */
  readonly renames: readonly { readonly from: string; readonly to: string }[];
  /** The members that may hold another function: those assigned to, and getters. */
  readonly replaceable: readonly string[];
  /**
   * It also assigns to members whose names it doesn't say, as `api[key] = f` does. Of which
   * object isn't asked: a cast, an alias or a renamed import may stand for any.
   */
  readonly isOpen: boolean;
}

export interface FlowRawEdge {
  readonly kind: RabbitHoleEdgeKind;
  readonly direction: RabbitHoleDirection;
  readonly label: string;
  readonly qualifier?: string;
  readonly confidence: RabbitHoleConfidence;
  readonly targetKind: "call" | "local" | "field" | "return_out" | "param_callers" | "import_def";
  readonly calleeLine?: number;
  readonly calleeColumn?: number;
  readonly calleeName?: string;
  /** The type whose method is called, when the code says so. */
  readonly receiverType?: ValueType;
  readonly argIndex?: number;
  /** The place of each of the call's arguments. */
  readonly argParts?: readonly ValuePart[];
  /** The type the callee is named through: `Box` in `Box::plus(b, n)`. */
  readonly calleeTypeName?: string;
  readonly memberName?: string;
  readonly keywordName?: string;
  readonly targetElementCarrier?: boolean;
  readonly callReturnTo?: {
    readonly line: number;
    readonly column: number;
    readonly calleeName: string;
    readonly outerSymbol?: string;
  };
  readonly targetLine?: number;
  readonly targetColumn?: number;
  readonly targetSymbol?: string;
  readonly targetBindingName?: string;
  readonly targetMemberName?: string;
  readonly targetEnclosingStartLine?: number;
  readonly returnOrigin?: FlowReturnOrigin;
  /** The part of the result that is returned (`down`) or taken from it (`up`). */
  readonly resultPart?: ValuePart;
  /** Whether that part is itself a list holding the traced value. */
  readonly resultPartIsCarrier?: boolean;
  readonly paramOrigin?: FlowParamOrigin;
  readonly importOrigin?: {
    readonly localName: string;
    readonly line: number;
    readonly column: number;
  };
  readonly transferLabel?: string;
}

export interface FlowAppearance {
  readonly line: number;
  readonly col: number;
  readonly endCol: number;
  readonly ordinalOnLine?: number;
  readonly role: RabbitHoleAppearanceRole;
  readonly excerpt: string;
  readonly excerptSpan?: { readonly start: number; readonly end: number };
  readonly statementRange: { readonly startLine: number; readonly endLine: number };
  readonly inlineOrigin?: string;
  readonly inMethod?: string;
  readonly edges: FlowRawEdge[];
}

export interface FlowParamOrigin {
  readonly fnName: string;
  readonly fnLine: number;
  readonly fnColumn: number;
  readonly paramIndex: number;
  /** The arguments that it takes. */
  readonly takes: readonly ValuePart[];
  readonly memberName?: string;
  readonly isMethod: boolean;
  /** Whether the method declares its receiver, which `Type::method(receiver, …)` then passes. */
  readonly takesReceiver?: boolean;
  readonly className?: string;
}

export interface FlowReturnOrigin {
  readonly fnName: string;
  readonly fnLine: number;
  readonly fnColumn: number;
  readonly isMethod: boolean;
  readonly className?: string;
}

export interface FlowSliceResult {
  readonly focus: {
    readonly line: number;
    readonly column: number;
    readonly symbolName: string;
    readonly bindingName: string;
    readonly memberName?: string;
    readonly elementCarrier?: boolean;
    readonly kind: DefinitionCandidateKind;
    readonly expression: string;
    readonly paramIndex?: number;
    readonly scopeStartLine: number;
    readonly enclosingSymbol?: RabbitHoleEnclosingSymbol;
  };
  readonly appearances: FlowAppearance[];
  readonly initialAppearanceIndex: number;
  readonly hasBlankedLines?: boolean;
}

export interface VerifiedCallSiteObjectProp {
  readonly key: string;
  readonly line: number;
  readonly column: number;
  readonly expression: string;
  readonly identName?: string;
  readonly identLine?: number;
  readonly identColumn?: number;
}

export interface VerifiedCallSiteArg {
  readonly part: ValuePart;
  readonly expression: string;
  readonly line: number;
  readonly column: number;
  readonly identName?: string;
  readonly identLine?: number;
  readonly identColumn?: number;
  readonly objectProps?: readonly VerifiedCallSiteObjectProp[];
}

export interface VerifiedCallSiteCapture {
  readonly name: string;
  readonly line: number;
  readonly column: number;
  /** The part of the result it takes, if not all of it. */
  readonly part?: ValuePart;
  readonly memberName?: string;
}

export interface VerifiedCallSite {
  readonly callLine: number;
  readonly callColumn: number;
  readonly calleeName: string;
  readonly isMethodCall: boolean;
  readonly receiverName?: string;
  /** The type the callee is named through: `Box` in `Box::plus(b, n)`. */
  readonly calleeTypeName?: string;
  /** The type whose method is called, when the code says so. */
  readonly receiverType?: ValueType;
  readonly expression: string;
  readonly enclosingSymbol?: RabbitHoleEnclosingSymbol;
  readonly args: VerifiedCallSiteArg[];
  readonly captures: VerifiedCallSiteCapture[];
  readonly directReturn?: {
    readonly line: number;
    readonly column: number;
    readonly expression: string;
  };
  readonly directOuterCall?: {
    readonly calleeName: string;
    readonly calleeLine: number;
    readonly calleeColumn: number;
    readonly argIndex: number;
    readonly expression: string;
  };
}

export interface FunctionReturnEntry {
  readonly line: number;
  readonly column: number;
  readonly expression: string;
  /** Its place among a signature's named results. */
  readonly part?: ValuePart;
  /** Each part on its own, when the result is written part by part. */
  readonly parts?: readonly FunctionReturnEntry[];
  readonly identName?: string;
  readonly identLine?: number;
  readonly identColumn?: number;
}

/** A parameter as a call sees it. */
export interface FunctionParameter {
  /** Its index among the declared parameters; the receiver has none. */
  readonly index?: number;
  readonly line: number;
  readonly column: number;
  /** The arguments that it takes: `b` in `f(a, b)` the one at index 1, or the one called "b". */
  readonly takes: readonly ValuePart[];
}

export type HighlightFlowEngineQuery =
  | {
      mode: "slice";
      line: number;
      column: number;
      direction?: RabbitHoleDirection;
      paramIndex?: number;
      memberName?: string;
      elementCarrier?: boolean;
    }
  | {
      mode: "callsites";
      targetName: string;
      targetClassName?: string;
    }
  | {
      mode: "returns";
      line: number;
    }
  | {
      mode: "parameters";
      line: number;
      /** The type the callee was named through (`Box` in `Box::plus(b, n)`). */
      calleeTypeName?: string;
    }
  | {
      mode: "valueType";
      /** Where `name` is declared: a variable or a function. */
      line: number;
      name: string;
      /** Which of a function's results is asked for. */
      index?: number;
    }
  | {
      mode: "fieldType";
      className: string;
      name: string;
      /** Where the class is declared, or only named. */
      line: number;
    }
  | { mode: "classes" };

export type HighlightFlowEngineResult =
  | { mode: "slice"; slice: FlowSliceResult | null }
  | { mode: "callsites"; callsites: VerifiedCallSite[] }
  | { mode: "returns"; returns: FunctionReturnEntry[] }
  | { mode: "parameters"; parameters: FunctionParameter[] }
  | { mode: "valueType"; valueType: ValueType | null }
  | { mode: "fieldType"; valueType: ValueType | null }
  | { mode: "classes"; file: FileClasses | null };

/* ------------------------------------------------------------------ *
 * Declarative, language-agnostic AST classification tables            *
 * ------------------------------------------------------------------ */

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const FUNCTION_NODE_TYPES: ReadonlySet<string> = new Set([
  "function_declaration",
  "function_definition",
  "function_expression",
  "function_item",
  "function_signature_item",
  "function_signature",
  "generator_function_declaration",
  "generator_function",
  "method_definition",
  "method_declaration",
  "method_signature",
  "abstract_method_signature",
  "method",
  "singleton_method",
  "constructor_declaration",
  "init_declaration",
  "local_function_statement",
  "arrow_function",
  "lambda_expression",
  "lambda",
  "lambda_literal",
  "closure_expression",
  "func_literal",
  "anonymous_function",
  "do_block",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: standalone functions that rebind `this`
const REBINDS_THIS_FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "function_declaration",
  "function_expression",
  "generator_function",
  "generator_function_declaration",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const CLASS_CONTAINER_TYPES: ReadonlySet<string> = new Set([
  "class_declaration",
  "abstract_class_declaration",
  "class_definition",
  "class",
  "record_declaration",
  "struct_item",
  "impl_item",
  "trait_item",
  "struct_declaration",
  "object_declaration",
  "interface_declaration",
  "type_spec",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const TYPE_ARGUMENTS_TYPES: ReadonlySet<string> = new Set(["type_arguments", "type_argument_list"]);

/** Go's types that have no methods of their own, and get none. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const GO_PLAIN_TYPES: ReadonlySet<string> = new Set([
  "array_type",
  "channel_type",
  "function_type",
  "map_type",
  "slice_type",
]);
const GO_BASIC_TYPE_RE = /^(?:bool|byte|complex\d+|float\d+|rune|string|u?int\d*|uintptr)$/;

/** What may give a thing another name. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const RENAME_TYPES: ReadonlySet<string> = new Set([
  "aliased_import",
  "assignment",
  "export_specifier",
  "import_specifier",
  "namespace_use_clause",
  "type_alias",
  "type_alias_declaration",
  "type_item",
  "use_as_clause",
  "using_directive",
  "variable_declarator",
]);

/** What a renamed thing's name may be written in, besides a member's. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const RENAME_PART_TYPES: ReadonlySet<string> = new Set([
  "dotted_name",
  "namespace_name",
  "qualified_name",
]);

/** Functions that give their first argument the members of the objects after it. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: static function name set
const MEMBER_COPYING_CALLS: ReadonlySet<string> = new Set(["assign", "defineProperties"]);

/** Functions that give their first argument the member that the second one names. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: static function name set
const MEMBER_NAMING_CALLS: ReadonlySet<string> = new Set(["defineProperty", "setattr"]);

/** Where a class names the types it extends or implements. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const BASE_LIST_TYPES: ReadonlySet<string> = new Set([
  "class_heritage",
  "extends_type_clause",
  "superclass",
  "super_interfaces",
  "extends_interfaces",
  "base_list",
  "base_clause",
  "class_interface_clause",
  "base_class_clause",
  "delegation_specifiers",
  "delegation_specifier",
  "inheritance_specifier",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const BLOCK_SCOPE_TYPES: ReadonlySet<string> = new Set([
  "block",
  "statement_block",
  "compound_statement",
  "body_statement",
  "declaration_list",
  "block_expression",
  "for_statement",
  "for_in_statement",
  "for_of_statement",
  "for_range_statement",
  "for_expression",
  "enhanced_for_statement",
  "while_statement",
  "if_statement",
  "match_arm",
  "case_clause",
  "catch_clause",
  "except_clause",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const CALL_NODE_TYPES: ReadonlySet<string> = new Set([
  "call_expression",
  "call",
  "method_invocation",
  "invocation_expression",
  "function_call_expression",
  "member_call_expression",
  "scoped_call_expression",
  "nullsafe_member_call_expression",
  "new_expression",
  "object_creation_expression",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const NEW_EXPR_NODE_TYPES: ReadonlySet<string> = new Set([
  "new_expression",
  "object_creation_expression",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const MEMBER_NODE_TYPES: ReadonlySet<string> = new Set([
  "member_expression",
  "optional_chain",
  "subscript_expression",
  "attribute",
  "selector_expression",
  "field_expression",
  "field_access",
  "member_access_expression",
  "navigation_expression",
  "scoped_identifier",
  "qualified_identifier",
  "scope_resolution",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const RETURN_NODE_TYPES: ReadonlySet<string> = new Set(["return_statement", "return_expression"]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const DECLARATION_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  "decorated_definition",
  "export_statement",
  "ambient_declaration",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const PARAM_LIST_NODE_TYPES: ReadonlySet<string> = new Set([
  "formal_parameters",
  "parameters",
  "parameter_list",
  "block_parameters",
  "function_value_parameters",
  "lambda_parameters",
  "closure_parameters",
  "method_parameters",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const PARAM_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  "required_parameter",
  "optional_parameter",
  "rest_parameter",
  "parameter_declaration",
  "parameter",
  "formal_parameter",
  "spread_parameter",
  "typed_parameter",
  "default_parameter",
  "typed_default_parameter",
  "list_splat_parameter",
  "dictionary_splat_parameter",
  "variadic_parameter_declaration",
  "self_parameter",
  "closure_parameter",
  "simple_parameter",
  "block_parameter",
  "keyword_parameter",
  "optional_keyword_parameter",
  "variadic_parameter",
  "splat_parameter",
  "hash_splat_parameter",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const PATTERN_CONTAINER_TYPES: ReadonlySet<string> = new Set([
  "object_pattern",
  "array_pattern",
  "tuple_pattern",
  "list_pattern",
  "pattern_list",
  "expression_list",
  "tuple_struct_pattern",
  "struct_pattern",
  "rest_pattern",
  "list_splat_pattern",
  "dictionary_splat_pattern",
  "splat_pattern",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const OBJECT_PATTERN_TYPES: ReadonlySet<string> = new Set(["object_pattern", "struct_pattern"]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const ASSIGN_DECL_TYPES: ReadonlySet<string> = new Set([
  "variable_declarator",
  "short_var_declaration",
  "var_spec",
  "const_spec",
  "let_declaration",
  "init_declarator",
  "property_declaration",
  "assignment",
  "augmented_assignment",
  "assignment_expression",
  "augmented_assignment_expression",
  "assignment_statement",
  "compound_assignment_expr",
  "operator_assignment",
  "named_expression",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const IDENT_LEAF_TYPES: ReadonlySet<string> = new Set([
  "identifier",
  "type_identifier",
  "field_identifier",
  "shorthand_field_identifier",
  "property_identifier",
  "private_property_identifier",
  "shorthand_property_identifier",
  "shorthand_property_identifier_pattern",
  "simple_identifier",
  "variable_name",
  "name",
  "constant",
  "instance_variable",
  "class_variable",
  "self",
  "this",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const KEYWORD_ARG_TYPES: ReadonlySet<string> = new Set([
  "argument",
  "keyword_argument",
  "value_argument",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const OBJECT_PAIR_TYPES: ReadonlySet<string> = new Set([
  "pair",
  "keyed_element",
  "field_initializer",
  "shorthand_field_initializer",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const OBJECT_LITERAL_TYPES: ReadonlySet<string> = new Set([
  "object",
  "dictionary",
  "literal_value",
  "field_initializer_list",
  "struct_expression",
  "hash",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const NON_CODE_ANCESTOR_TYPES: ReadonlySet<string> = new Set([
  "comment",
  "line_comment",
  "block_comment",
  "string",
  "string_literal",
  "raw_string_literal",
  "interpreted_string_literal",
  "char_literal",
  "string_fragment",
  "string_content",
  "regex",
  "regex_pattern",
  "heredoc_body",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const INTERPOLATION_CONTAINER_TYPES: ReadonlySet<string> = new Set([
  "template_substitution",
  "interpolation",
  "string_interpolation",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const NON_VALUE_REFERENCE_PARENTS: ReadonlySet<string> = new Set([
  "type_annotation",
  "type_arguments",
  "type_parameters",
  "type_alias_declaration",
  "interface_declaration",
  "import_specifier",
  "import_clause",
  "import_statement",
  "import_from_statement",
  "export_specifier",
  "namespace_import",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const EXTRA_UNWRAP_TYPES: ReadonlySet<string> = new Set([
  "await_expression",
  "try_expression",
  "reference_expression",
  "pointer_expression",
  "spread_element",
  "splat_argument",
  "cast_expression",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST receiver identifier set
const RECEIVER_IDENT_NAMES: ReadonlySet<string> = new Set(["this", "self", "cls", "$this"]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static constructor name set
export const CONSTRUCTOR_METHOD_NAMES: ReadonlySet<string> = new Set([
  "constructor",
  "__init__",
  "new",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static parameter modifier token set
const RECEIVER_MODIFIER_TOKENS: ReadonlySet<string> = new Set([
  "public",
  "private",
  "protected",
  "readonly",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static comparison operator set
const COMPARISON_OPERATORS: ReadonlySet<string> = new Set([
  "===",
  "!==",
  "==",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "is",
  "is not",
  "in",
  "not in",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST comparison node set
const COMPARISON_NODE_TYPES: ReadonlySet<string> = new Set([
  "comparison_operator",
  "relational_expression",
  "equality_expression",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static logical-and operator set
const LOGICAL_AND_OPERATORS: ReadonlySet<string> = new Set(["&&", "and"]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static negation operator set
const NEGATION_OPERATORS: ReadonlySet<string> = new Set(["!", "not"]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static control condition container set
const IF_CONTROL_TYPES: ReadonlySet<string> = new Set([
  "if_statement",
  "elif_clause",
  "else_if_clause",
  "while_statement",
  "do_statement",
  "if_expression",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static ternary expression node set
const TERNARY_NODE_TYPES: ReadonlySet<string> = new Set([
  "ternary_expression",
  "conditional_expression",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static spread AST node set
const SPREAD_NODE_TYPES: ReadonlySet<string> = new Set([
  "spread_element",
  "jsx_spread_attribute",
  "dictionary_splat",
  "splat_argument",
  "list_splat",
  "rest_element",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static statement AST node set
const STATEMENT_NODE_TYPES: ReadonlySet<string> = new Set([
  "expression_statement",
  "lexical_declaration",
  "variable_declaration",
  "short_var_declaration",
  "var_declaration",
  "let_declaration",
  "const_declaration",
  "field_declaration",
  "property_declaration",
  "local_variable_declaration",
  "return_statement",
  "return_expression",
  "throw_statement",
  "yield_statement",
  "assignment_statement",
  "augmented_assignment_statement",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static control-flow header container set
const CONTROL_HEADER_CONTAINER_TYPES: ReadonlySet<string> = new Set([
  "if_statement",
  "elif_clause",
  "else_if_clause",
  "while_statement",
  "do_statement",
  "for_statement",
  "for_in_statement",
  "for_of_statement",
  "for_range_statement",
  "for_expression",
  "switch_statement",
  "match_expression",
  "match_statement",
  "catch_clause",
  "except_clause",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static binary/expression container set
const EXPRESSION_WRAP_TYPES: ReadonlySet<string> = new Set([
  "binary_expression",
  "unary_expression",
  "not_operator",
  "boolean_operator",
  "arithmetic_operator",
  "subscript_expression",
  "subscript",
  "element_access_expression",
  "index_expression",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static container mutator method set (value arg 0)
const CONTAINER_PUSH_METHODS: ReadonlySet<string> = new Set([
  "push",
  "unshift",
  "append",
  "add",
  "put",
  "offer",
  "enqueue",
  "send",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static keyed/indexed container mutator method set (value arg 1)
const CONTAINER_KEYED_MUTATORS: ReadonlySet<string> = new Set(["insert", "set", "put"]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static container/array literal AST node set
const ARRAY_LITERAL_TYPES: ReadonlySet<string> = new Set([
  "array",
  "list",
  "set",
  "tuple",
  "slice_literal",
  "array_expression",
  "array_creation_expression",
  "list_comprehension",
  "set_comprehension",
  "slice_expression",
  "composite_literal",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static subscript AST node set
const SUBSCRIPT_NODE_TYPES: ReadonlySet<string> = new Set([
  "subscript_expression",
  "subscript",
  "element_access_expression",
  "index_expression",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static for-loop AST node set
const FOR_LOOP_NODE_TYPES: ReadonlySet<string> = new Set([
  "for_in_statement",
  "for_of_statement",
  "for_statement",
  "for_range_statement",
  "for_expression",
  "enhanced_for_statement",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static higher-order iteration callback method set
const ITERATION_CALLBACK_METHODS: ReadonlySet<string> = new Set([
  "map",
  "filter",
  "forEach",
  "find",
  "findLast",
  "some",
  "every",
  "flatMap",
  "tap",
  "each",
  "select",
  "reject",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static reduce/fold callback method set (element param index 1)
const REDUCE_CALLBACK_METHODS: ReadonlySet<string> = new Set([
  "reduce",
  "reduceRight",
  "fold",
  "inject",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static iterator adapter method set
const ITERATOR_ADAPTER_METHODS: ReadonlySet<string> = new Set([
  "iter",
  "into_iter",
  "iter_mut",
  "values",
  "keys",
  "entries",
  "enumerate",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static free-function iterable wrapper set
const ITERABLE_WRAPPER_FNS: ReadonlySet<string> = new Set(["enumerate", "values", "keys", "list"]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static container element read method set
const CONTAINER_READ_METHODS: ReadonlySet<string> = new Set([
  "at",
  "pop",
  "shift",
  "get",
  "first",
  "last",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static array/tuple destructuring pattern set
const ARRAY_PATTERN_TYPES: ReadonlySet<string> = new Set([
  "array_pattern",
  "tuple_pattern",
  "list_pattern",
  "pattern_list",
  "tuple_struct_pattern",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static promise continuation method set
const PROMISE_THEN_METHODS: ReadonlySet<string> = new Set(["then"]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static transparent result/option unwrap method set
const UNWRAP_CALL_METHODS: ReadonlySet<string> = new Set([
  "unwrap",
  "expect",
  "unwrap_or",
  "unwrap_or_default",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static transparent wrapper constructor set
const WRAPPER_CALL_NAMES: ReadonlySet<string> = new Set(["Ok", "Some"]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static generic wrapper type names to unwrap
const UNWRAP_TYPE_WRAPPERS: ReadonlySet<string> = new Set([
  "Arc",
  "Box",
  "Rc",
  "Mutex",
  "RwLock",
  "RefCell",
  "Cell",
  "Option",
  "Result",
  "Readonly",
  "Partial",
  "Required",
  "Promise",
  "Optional",
  "NonNull",
  "Pin",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static factory method names for constructor receiver inference
const FACTORY_METHOD_NAMES: ReadonlySet<string> = new Set(["new", "create", "default", "from"]);

const IDENT_TEXT_RE = /^(?:r#|[@$#])?[\p{L}_$][\p{L}\p{N}_$]*[?!]?$/u;

/* ------------------------------------------------------------------ *
 * Low-level AST navigation helpers                                   *
 * ------------------------------------------------------------------ */

const isPointWithinNode = (node: OutlineSyntaxNode, row: number, column: number): boolean => {
  const { startPosition, endPosition } = node;
  if (row < startPosition.row || row > endPosition.row) return false;
  if (row === startPosition.row && column < startPosition.column) return false;
  if (row === endPosition.row && column >= endPosition.column) return false;
  return true;
};

const findDeepestTokenAt = (
  root: OutlineSyntaxNode,
  row: number,
  column: number,
): OutlineSyntaxNode | null => {
  if (!isPointWithinNode(root, row, column)) return null;
  let cur: OutlineSyntaxNode = root;
  while (true) {
    let next: OutlineSyntaxNode | null = null;
    for (const child of cur.namedChildren) {
      if (child && isPointWithinNode(child, row, column)) {
        next = child;
        break;
      }
    }
    if (!next && cur.children) {
      for (const child of cur.children) {
        if (child && isPointWithinNode(child, row, column)) {
          next = child;
          break;
        }
      }
    }
    if (!next) break;
    cur = next;
  }
  return cur;
};

const isInNonCodeContext = (node: OutlineSyntaxNode): boolean => {
  let cur: OutlineSyntaxNode | null = node;
  while (cur) {
    if (INTERPOLATION_CONTAINER_TYPES.has(cur.type)) {
      return false;
    }
    if (NON_CODE_ANCESTOR_TYPES.has(cur.type)) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
};

const isInNonValuePosition = (node: OutlineSyntaxNode): boolean => {
  let cur: OutlineSyntaxNode | null = node.parent;
  while (cur) {
    if (NON_VALUE_REFERENCE_PARENTS.has(cur.type)) return true;
    if (FUNCTION_NODE_TYPES.has(cur.type) || CLASS_CONTAINER_TYPES.has(cur.type)) break;
    cur = cur.parent;
  }
  return false;
};

const singleLineSnippet = (raw: string, maxLen = 96): string => {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
};

const lineSnippetAt = (lines: readonly string[], line1Based: number, fallback: string): string => {
  const lineText = lines[line1Based - 1];
  if (lineText !== undefined) {
    const trimmed = lineText.trim();
    if (trimmed.length > 0) return singleLineSnippet(trimmed);
  }
  return singleLineSnippet(fallback);
};

const excerptWithSpanAt = (
  lines: readonly string[],
  line1Based: number,
  col: number,
  endCol: number,
  fallback: string,
): {
  readonly excerpt: string;
  readonly excerptSpan?: { readonly start: number; readonly end: number };
} => {
  const lineText = lines[line1Based - 1];
  if (lineText === undefined) {
    return { excerpt: singleLineSnippet(fallback) };
  }
  const leadingWs = lineText.length - lineText.trimStart().length;
  const trimmed = lineText.trim();
  if (trimmed.length === 0) {
    return { excerpt: singleLineSnippet(fallback) };
  }
  let excerpt = "";
  let spanStart = -1;
  let spanEnd = -1;
  let inWs = false;
  for (let i = leadingWs; i < leadingWs + trimmed.length; i++) {
    if (i === col) spanStart = excerpt.length;
    const ch = lineText[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (!inWs) {
        excerpt += " ";
        inWs = true;
      }
    } else {
      excerpt += ch;
      inWs = false;
    }
    if (i + 1 === endCol) spanEnd = excerpt.length;
  }
  if (spanStart >= 0 && spanEnd > spanStart && spanEnd <= excerpt.length) {
    if (excerpt.length <= 120) {
      return { excerpt, excerptSpan: { start: spanStart, end: spanEnd } };
    }
    const winStart = Math.max(0, Math.min(spanStart - 24, excerpt.length - 118));
    const winEnd = Math.min(excerpt.length, winStart + 118);
    const prefix = winStart > 0 ? "…" : "";
    const suffix = winEnd < excerpt.length ? "…" : "";
    return {
      excerpt: `${prefix}${excerpt.slice(winStart, winEnd)}${suffix}`,
      excerptSpan: {
        start: spanStart - winStart + prefix.length,
        end: spanEnd - winStart + prefix.length,
      },
    };
  }
  return { excerpt: singleLineSnippet(trimmed) };
};

const unwrapExpr = (node: OutlineSyntaxNode | null): OutlineSyntaxNode | null => {
  let cur = unwrapSyntaxExpression(node);
  while (cur) {
    if (EXTRA_UNWRAP_TYPES.has(cur.type)) {
      const inner =
        cur.childForFieldName("argument") ??
        cur.childForFieldName("value") ??
        cur.namedChildren[0] ??
        null;
      if (!inner || inner.id === cur.id) break;
      cur = unwrapSyntaxExpression(inner);
      continue;
    }
    if (CALL_NODE_TYPES.has(cur.type)) {
      const inner = unwrapTransparentCall(cur);
      if (inner && inner.id !== cur.id) {
        cur = unwrapSyntaxExpression(inner);
        continue;
      }
    }
    break;
  }
  return cur;
};

const unwrapSingleLhs = (node: OutlineSyntaxNode | null): OutlineSyntaxNode | null => {
  let cur = unwrapExpr(node);
  while (
    cur &&
    (cur.type === "expression_list" || cur.type === "pattern_list") &&
    cur.namedChildren.length === 1
  ) {
    cur = unwrapExpr(cur.namedChildren[0] ?? null);
  }
  return cur;
};
const isRubyClosureBlock = (node: OutlineSyntaxNode): boolean => {
  if (node.type !== "block") return false;
  const parent = node.parent;
  if (!parent || !CALL_NODE_TYPES.has(parent.type)) return false;
  return node.namedChildren.some((c) => c?.type === "block_parameters");
};

const isFunctionNode = (node: OutlineSyntaxNode): boolean =>
  FUNCTION_NODE_TYPES.has(node.type) || isRubyClosureBlock(node);

const findEnclosingFunction = (node: OutlineSyntaxNode): OutlineSyntaxNode | null => {
  let cur: OutlineSyntaxNode | null = node.parent;
  while (cur) {
    if (isFunctionNode(cur)) return cur;
    cur = cur.parent;
  }
  return null;
};

const findEnclosingClass = (node: OutlineSyntaxNode): OutlineSyntaxNode | null => {
  let cur: OutlineSyntaxNode | null = node.parent;
  while (cur) {
    if (CLASS_CONTAINER_TYPES.has(cur.type)) return cur;
    cur = cur.parent;
  }
  return null;
};

const getClassName = (classNode: OutlineSyntaxNode): string | undefined => {
  const nameNode =
    classNode.childForFieldName("name") ?? classNode.childForFieldName("type") ?? null;
  if (!nameNode) return undefined;
  const raw = nameNode.text.trim();
  // Strip generic args (`Foo<T>` -> `Foo`) or pointer markers (`*Foo` -> `Foo`)
  const m = /[\p{L}_$][\p{L}\p{N}_$]*/u.exec(raw);
  return m?.[0];
};

const getGoReceiverInfo = (
  fnNode: OutlineSyntaxNode,
): { receiverVar?: string; receiverType?: string } => {
  const recvField = fnNode.childForFieldName("receiver");
  if (!recvField) return {};
  // `receiver: (parameter_list (parameter_declaration name: (identifier) type: ...))`
  let receiverVar: string | undefined;
  let receiverType: string | undefined;
  const walk = (n: OutlineSyntaxNode): void => {
    if (n.type === "parameter_declaration") {
      const nameNode = n.childForFieldName("name");
      if (nameNode) receiverVar = nameNode.text.trim();
      const typeNode = n.childForFieldName("type");
      if (typeNode) {
        const m = /[\p{L}_$][\p{L}\p{N}_$]*/u.exec(typeNode.text.trim());
        if (m) receiverType = m[0];
      }
      return;
    }
    for (const c of n.namedChildren) {
      if (c) walk(c);
    }
  };
  walk(recvField);
  return { receiverVar, receiverType };
};

const getFunctionNameAndKind = (
  fnNode: OutlineSyntaxNode,
): {
  name: string;
  kind: DefinitionCandidateKind;
  nameNode: OutlineSyntaxNode | null;
  isMethod: boolean;
  className?: string;
} => {
  const enclosingClass = findEnclosingClass(fnNode);
  const goRecv = getGoReceiverInfo(fnNode);
  const className = enclosingClass ? getClassName(enclosingClass) : goRecv.receiverType;
  const isMethod =
    Boolean(enclosingClass) ||
    Boolean(goRecv.receiverType) ||
    fnNode.type === "method_definition" ||
    fnNode.type === "method_declaration" ||
    fnNode.type === "method" ||
    fnNode.type === "singleton_method" ||
    fnNode.type === "constructor_declaration" ||
    fnNode.type === "init_declaration";

  const directName = fnNode.childForFieldName("name");
  if (directName) {
    return {
      name: directName.text.trim(),
      kind: isMethod ? "method" : "function",
      nameNode: directName,
      isMethod,
      className,
    };
  }

  // Anonymous arrow/function assigned to variable or property (`const fn = () => {}`)
  const parent = fnNode.parent;
  if (parent) {
    if (
      parent.type === "variable_declarator" ||
      parent.type === "pair" ||
      parent.type === "assignment"
    ) {
      const lhs =
        parent.childForFieldName("name") ??
        parent.childForFieldName("key") ??
        parent.childForFieldName("left");
      if (lhs && IDENT_LEAF_TYPES.has(lhs.type)) {
        return {
          name: lhs.text.trim(),
          kind: isMethod ? "method" : "function",
          nameNode: lhs,
          isMethod,
          className,
        };
      }
    }
  }

  return {
    name: "<anonymous>",
    kind: isMethod ? "method" : "function",
    nameNode: null,
    isMethod,
    className,
  };
};

const extractEnclosingSymbol = (node: OutlineSyntaxNode): RabbitHoleEnclosingSymbol | undefined => {
  const fnNode = findEnclosingFunction(node);
  if (fnNode) {
    const info = getFunctionNameAndKind(fnNode);
    if (info.name !== "<anonymous>") {
      return {
        name: info.name,
        kind: info.kind,
        startLine: fnNode.startPosition.row + 1,
        endLine: Math.max(fnNode.startPosition.row + 1, nodeEndLine(fnNode)),
      };
    }
  }
  const classNode = findEnclosingClass(node);
  if (classNode) {
    const name = getClassName(classNode);
    if (name) {
      return {
        name,
        kind: "class",
        startLine: classNode.startPosition.row + 1,
        endLine: Math.max(classNode.startPosition.row + 1, nodeEndLine(classNode)),
      };
    }
  }
  return undefined;
};

/* ------------------------------------------------------------------ *
 * Function parameter & pattern binding extraction                    *
 * ------------------------------------------------------------------ */

interface ExtractedBinding {
  readonly name: string;
  readonly node: OutlineSyntaxNode;
  readonly propName?: string;
  readonly isRest?: boolean;
}

interface ExtractedParam {
  readonly index: number; // 0-based non-receiver parameter index
  readonly rawNode: OutlineSyntaxNode;
  readonly bindings: ExtractedBinding[];
  readonly isRest: boolean;
  readonly isObjectPattern: boolean;
  readonly isDictRest: boolean;
  /** Whether only a named argument reaches it. */
  readonly isKeywordOnly: boolean;
  /** Whether a named argument never reaches it. */
  readonly isPositionalOnly: boolean;
  readonly isConstructorProperty: boolean;
}

const isConstructorPropertyParam = (
  paramNode: OutlineSyntaxNode,
  fnNode: OutlineSyntaxNode,
): boolean => {
  const fnName = fnNode.childForFieldName("name")?.text.trim();
  if (fnName !== "constructor" && fnNode.type !== "constructor_declaration") return false;
  if (!paramNode.children) return false;
  for (const child of paramNode.children) {
    if (!child) continue;
    if (child.type === "accessibility_modifier" || child.type === "override_modifier") return true;
    if (child.isNamed === false && RECEIVER_MODIFIER_TOKENS.has(child.type)) return true;
  }
  return false;
};

const collectPatternBindings = (
  node: OutlineSyntaxNode,
  out: ExtractedBinding[],
  propName?: string,
  isRest = false,
): void => {
  if (
    node.type === "type_annotation" ||
    node.type === "type_parameters" ||
    node.type === "type_identifier"
  ) {
    return;
  }
  if (node.type === "variable_name") {
    out.push({
      name: node.text.trim(),
      node,
      ...(propName ? { propName } : {}),
      ...(isRest ? { isRest } : {}),
    });
    return;
  }
  if (IDENT_LEAF_TYPES.has(node.type)) {
    const name = node.text.trim();
    if (name && IDENT_TEXT_RE.test(name)) {
      out.push({ name, node, ...(propName ? { propName } : {}), ...(isRest ? { isRest } : {}) });
    }
    return;
  }
  if (node.type === "pair_pattern" || node.type === "field_pattern") {
    const keyNode = node.childForFieldName("key") ?? node.childForFieldName("name");
    const valNode = node.childForFieldName("value") ?? node.childForFieldName("pattern");
    const keyName = keyNode?.text.trim();
    if (valNode) {
      collectPatternBindings(valNode, out, keyName, isRest);
    } else if (keyNode) {
      collectPatternBindings(keyNode, out, keyName, isRest);
    }
    return;
  }
  if (node.type === "object_assignment_pattern" || node.type === "assignment_pattern") {
    const left = node.childForFieldName("left") ?? node.namedChildren[0];
    if (left) collectPatternBindings(left, out, propName, isRest);
    return;
  }
  if (
    node.type === "rest_pattern" ||
    node.type === "list_splat_pattern" ||
    node.type === "dictionary_splat_pattern" ||
    node.type === "splat_pattern"
  ) {
    for (const c of node.namedChildren) {
      if (c) collectPatternBindings(c, out, propName, true);
    }
    return;
  }
  if (OBJECT_PATTERN_TYPES.has(node.type)) {
    for (const c of node.namedChildren) {
      if (!c) continue;
      if (
        c.type === "shorthand_property_identifier_pattern" ||
        c.type === "field_identifier" ||
        c.type === "identifier"
      ) {
        const name = c.text.trim();
        out.push({ name, node: c, propName: name });
      } else {
        collectPatternBindings(c, out, undefined, isRest);
      }
    }
    return;
  }
  if (PATTERN_CONTAINER_TYPES.has(node.type)) {
    for (const c of node.namedChildren) {
      if (c) collectPatternBindings(c, out, undefined, isRest);
    }
    return;
  }
  if (PARAM_WRAPPER_TYPES.has(node.type)) {
    const patternOrName = node.childForFieldName("pattern") ?? node.childForFieldName("name");
    if (patternOrName) {
      collectPatternBindings(
        patternOrName,
        out,
        propName,
        isRest ||
          node.type.includes("rest") ||
          node.type.includes("splat") ||
          node.type.includes("variadic"),
      );
      return;
    }
    // Fallback for wrappers like Python `typed_parameter` (`x: int`) where name has no field name
    const typeField = node.childForFieldName("type");
    for (const c of node.namedChildren) {
      if (!c || (typeField && c.id === typeField.id)) continue;
      if (
        c.type === "type" ||
        c.type === "type_annotation" ||
        c.type === "accessibility_modifier" ||
        c.type === "override_modifier"
      ) {
        continue;
      }
      collectPatternBindings(
        // Java's `int... rest`
        c.type === "variable_declarator" ? (c.childForFieldName("name") ?? c) : c,
        out,
        propName,
        isRest ||
          node.type.includes("rest") ||
          node.type.includes("splat") ||
          node.type.includes("variadic"),
      );
      if (out.length > 0) return;
    }
    return;
  }
};

const isReceiverParameterNode = (
  paramNode: OutlineSyntaxNode,
  bindings: readonly ExtractedBinding[],
): boolean => {
  if (paramNode.type === "self_parameter") return true;
  if (bindings.length === 1 && RECEIVER_IDENT_NAMES.has(bindings[0]!.name)) return true;
  return false;
};

const hasPythonDecorator = (fnNode: OutlineSyntaxNode, name: string): boolean =>
  fnNode.parent?.type === "decorated_definition" &&
  fnNode.parent.namedChildren.some(
    (c) => c?.type === "decorator" && /^@\s*(?:\w+\s*\.\s*)*(\w+)/.exec(c.text)?.[1] === name,
  );

/** Python passes a class method its class, whatever the first parameter is called. */
const isPythonClassMethod = (fnNode: OutlineSyntaxNode): boolean =>
  hasPythonDecorator(fnNode, "classmethod");

/**
 * The name a method declares for a receiver that a call through its type passes:
 * `self` in Rust and Python, any name in Go.
 */
const declaredReceiver = (fnNode: OutlineSyntaxNode): OutlineSyntaxNode | null => {
  if (isPythonClassMethod(fnNode)) return null;
  const { receiverVar } = getGoReceiverInfo(fnNode);
  const container =
    receiverVar === undefined
      ? fnNode.childForFieldName("parameters")
      : fnNode.childForFieldName("receiver");
  const find = (n: OutlineSyntaxNode): OutlineSyntaxNode | null => {
    if (IDENT_LEAF_TYPES.has(n.type)) return n.text.trim() === (receiverVar ?? "self") ? n : null;
    for (const c of n.namedChildren) {
      const hit = c && find(c);
      if (hit) return hit;
    }
    return null;
  };
  // Without a receiver of its own, only a first parameter can be one.
  const first =
    receiverVar === undefined
      ? container?.namedChildren.find((c) => c !== null && !isTrivia(c))
      : container;
  return first ? find(first) : null;
};

/** Whether naming a callee through `typeName` names it through the type `className`. */
export const isCalleeType = (
  typeName: string | undefined,
  className: string | undefined,
): boolean =>
  typeName !== undefined &&
  className !== undefined &&
  (typeName === className || typeName === "Self");

/** Ruby's parameters take an argument by name only if they are declared as `name:`. */
const RUBY_PARAM_LIST_RE = /^(?:method|block|lambda)_parameters$/;

/** What a parameter's wrappers hold, from the outside in: `...rest`, then `rest`. */
const wrappedPatterns = (param: OutlineSyntaxNode): OutlineSyntaxNode[] => {
  if (
    !PARAM_WRAPPER_TYPES.has(param.type) &&
    param.type !== "assignment_pattern" &&
    param.type !== "object_assignment_pattern"
  ) {
    return [];
  }
  const inner =
    param.childForFieldName("pattern") ??
    param.childForFieldName("left") ??
    param.childForFieldName("name") ??
    param.namedChildren[0];
  return inner ? [inner, ...wrappedPatterns(inner)] : [];
};

const extractFunctionParams = (fnNode: OutlineSyntaxNode): ExtractedParam[] => {
  let paramsContainer =
    fnNode.childForFieldName("parameters") ??
    fnNode.childForFieldName("formal_parameters") ??
    fnNode.childForFieldName("parameter");

  if (!paramsContainer) {
    for (const c of fnNode.namedChildren) {
      if (c && PARAM_LIST_NODE_TYPES.has(c.type)) {
        paramsContainer = c;
        break;
      }
    }
  }
  if (!paramsContainer) return [];

  // Single-parameter arrow function without parens (`x => x + 1`)
  const rawNodes: OutlineSyntaxNode[] = PARAM_LIST_NODE_TYPES.has(paramsContainer.type)
    ? (paramsContainer.children ?? paramsContainer.namedChildren).filter(
        // `|_, x|` in Rust: `_` is no name, but takes an argument.
        (c): c is OutlineSyntaxNode => c !== null && (c.isNamed !== false || c.type === "_"),
      )
    : [paramsContainer];

  const classParam = isPythonClassMethod(fnNode) ? rawNodes.find((n) => !isTrivia(n)) : undefined;
  const result: ExtractedParam[] = [];
  let idx = 0;
  let isReceiverNext = true;
  let isKeywordOnly = false;
  // Python's parameters before `/`
  const positionalEnd = rawNodes.findIndex((n) => n.type === "positional_separator");

  for (const [at, rawNode] of rawNodes.entries()) {
    // Python's parameters after `*` or `*args`
    isKeywordOnly ||= rawNode.type === "keyword_separator";
    if (
      isTrivia(rawNode) ||
      rawNode.type === "positional_separator" ||
      rawNode.type === "keyword_separator"
    ) {
      continue;
    }
    // Handle multi-name parameter declarations (e.g. Go `func foo(a, b string)`)
    const nameField = rawNode.childForFieldName("name");
    if (rawNode.type === "parameter_declaration" && nameField) {
      const typeField = rawNode.childForFieldName("type");
      const multiNames = rawNode.namedChildren.filter(
        (c): c is OutlineSyntaxNode =>
          c !== null && IDENT_LEAF_TYPES.has(c.type) && (!typeField || !isNodeWithin(c, typeField)),
      );
      if (multiNames.length > 1) {
        for (const nameNode of multiNames) {
          const bindings: ExtractedBinding[] = [{ name: nameNode.text.trim(), node: nameNode }];
          if (isReceiverNext && idx === 0 && isReceiverParameterNode(rawNode, bindings)) {
            isReceiverNext = false;
            continue;
          }
          result.push({
            index: idx++,
            rawNode,
            bindings,
            isRest: false,
            isObjectPattern: false,
            isDictRest: false,
            isKeywordOnly: false,
            isPositionalOnly: false,
            isConstructorProperty: false,
          });
        }
        continue;
      }
    }

    const bindings: ExtractedBinding[] = [];
    collectPatternBindings(rawNode, bindings);
    if (
      bindings.length === 0 &&
      !PARAM_WRAPPER_TYPES.has(rawNode.type) &&
      !OBJECT_PATTERN_TYPES.has(rawNode.type) &&
      !ARRAY_PATTERN_TYPES.has(rawNode.type) &&
      rawNode.type !== "_"
    ) {
      continue;
    }
    const mayBeReceiver = isReceiverNext && idx === 0;
    isReceiverNext = false;
    if (
      mayBeReceiver &&
      (isReceiverParameterNode(rawNode, bindings) ||
        // `*args` takes the caller's arguments too.
        (rawNode === classParam && bindings.length === 1 && !bindings[0]!.isRest))
    ) {
      continue;
    }
    // `...args` in all its wrappers. A rest inside of a pattern (`[a, ...b]`) isn't the parameter's.
    const wrappers = [rawNode, ...wrappedPatterns(rawNode)];
    const isObjectPattern = OBJECT_PATTERN_TYPES.has(wrappers.at(-1)!.type);
    const isDictRest = wrappers.some((n) => /dictionary_splat|hash_splat/.test(n.type));
    const isRest = wrappers.some((n) => /rest|splat|variadic|^spread_/.test(n.type));
    result.push({
      index: idx++,
      rawNode,
      bindings,
      isRest,
      isObjectPattern,
      isDictRest,
      isKeywordOnly: isKeywordOnly || rawNode.type === "keyword_parameter",
      isPositionalOnly:
        at < positionalEnd ||
        (RUBY_PARAM_LIST_RE.test(paramsContainer.type) && rawNode.type !== "keyword_parameter"),
      isConstructorProperty: isConstructorPropertyParam(rawNode, fnNode),
    });
    isKeywordOnly ||= wrappers.some((n) => n.type === "list_splat_pattern");
  }

  return result;
};

/* ------------------------------------------------------------------ *
 * Member access & receiver field inspection                          *
 * ------------------------------------------------------------------ */

const getMemberParts = (
  memberNode: OutlineSyntaxNode,
): { objectNode: OutlineSyntaxNode | null; propNode: OutlineSyntaxNode | null } => {
  const objectNode =
    memberNode.childForFieldName("object") ??
    memberNode.childForFieldName("value") ??
    memberNode.childForFieldName("operand") ??
    memberNode.childForFieldName("argument") ??
    memberNode.childForFieldName("receiver") ??
    memberNode.childForFieldName("path") ??
    memberNode.childForFieldName("scope") ??
    memberNode.namedChildren[0] ??
    null;
  const propNode =
    memberNode.childForFieldName("property") ??
    memberNode.childForFieldName("field") ??
    memberNode.childForFieldName("attribute") ??
    memberNode.childForFieldName("name") ??
    memberNode.childForFieldName("index") ??
    memberNode.namedChildren[memberNode.namedChildren.length - 1] ??
    null;
  return { objectNode, propNode };
};

const getEnclosingReceiverNames = (node: OutlineSyntaxNode): ReadonlySet<string> => {
  const fnNode = isFunctionNode(node) ? node : findEnclosingFunction(node);
  if (!fnNode) return RECEIVER_IDENT_NAMES;
  const goRecv = getGoReceiverInfo(fnNode);
  if (!goRecv.receiverVar) return RECEIVER_IDENT_NAMES;
  return new Set([...RECEIVER_IDENT_NAMES, goRecv.receiverVar]);
};

interface ReceiverFieldAccess {
  readonly fieldName: string;
  readonly fieldNode: OutlineSyntaxNode;
  readonly accessNode: OutlineSyntaxNode;
  readonly isWrite: boolean;
  readonly writeAssignNode?: OutlineSyntaxNode;
}

const isAssignmentLhs = (
  node: OutlineSyntaxNode,
): { isWrite: boolean; assignNode?: OutlineSyntaxNode } => {
  let cur: OutlineSyntaxNode | null = node;
  while (cur && cur.parent) {
    const p: OutlineSyntaxNode = cur.parent;
    if (ASSIGN_DECL_TYPES.has(p.type)) {
      const lhs =
        p.childForFieldName("left") ??
        p.childForFieldName("name") ??
        p.childForFieldName("pattern") ??
        p.childForFieldName("declarator");
      if (lhs && (lhs.id === cur.id || isNodeWithin(node, lhs))) {
        return { isWrite: true, assignNode: p };
      }
      return { isWrite: false };
    }
    if (p.type === "pattern_list" || p.type === "expression_list") {
      cur = p;
      continue;
    }
    break;
  }
  return { isWrite: false };
};

const extractReceiverFieldAccess = (
  node: OutlineSyntaxNode,
  receiverNames: ReadonlySet<string>,
): ReceiverFieldAccess | null => {
  if (node.type === "instance_variable") {
    const fieldName = node.text.trim().replace(/^@+/, "");
    if (!fieldName) return null;
    const { isWrite, assignNode } = isAssignmentLhs(node);
    return {
      fieldName,
      fieldNode: node,
      accessNode: node,
      isWrite,
      writeAssignNode: assignNode,
    };
  }
  const parent = node.parent;
  if (!parent || !MEMBER_NODE_TYPES.has(parent.type)) return null;
  const { objectNode, propNode } = getMemberParts(parent);
  if (!objectNode || !propNode || propNode.id !== node.id) return null;
  const objText = objectNode.text.trim().replace(/^\$/, "");
  if (!receiverNames.has(objText)) return null;
  const fieldName = propNode.text.trim();
  if (!fieldName) return null;
  const { isWrite, assignNode } = isAssignmentLhs(parent);
  return {
    fieldName,
    fieldNode: propNode,
    accessNode: parent,
    isWrite,
    writeAssignNode: assignNode,
  };
};

/* ------------------------------------------------------------------ *
 * Call expression inspection                                         *
 * ------------------------------------------------------------------ */

interface CallParts {
  readonly calleeNode: OutlineSyntaxNode;
  readonly calleeIdentNode: OutlineSyntaxNode;
  readonly calleeName: string;
  readonly isMethodCall: boolean;
  readonly receiverNode: OutlineSyntaxNode | null;
  readonly argsContainer: OutlineSyntaxNode | null;
  readonly argNodes: OutlineSyntaxNode[];
}

const extractCalleeParts = (callNode: OutlineSyntaxNode): CallParts | null => {
  let calleeNode =
    callNode.childForFieldName("function") ??
    callNode.childForFieldName("constructor") ??
    callNode.childForFieldName("method") ??
    callNode.childForFieldName("name") ??
    callNode.childForFieldName("type") ??
    null;

  // Java `method_invocation` has `object` + `name` directly on `callNode`
  const directObject =
    callNode.childForFieldName("object") ?? callNode.childForFieldName("receiver");
  if (!calleeNode) {
    calleeNode = callNode.namedChildren[0] ?? null;
  }
  if (!calleeNode) return null;

  let calleeIdentNode: OutlineSyntaxNode = calleeNode;
  let receiverNode: OutlineSyntaxNode | null = directObject;
  let isMethodCall = Boolean(directObject);

  if (MEMBER_NODE_TYPES.has(calleeNode.type)) {
    const { objectNode, propNode } = getMemberParts(calleeNode);
    if (propNode) {
      calleeIdentNode = propNode;
      receiverNode = objectNode;
      isMethodCall = true;
    }
  } else if (calleeNode.type === "generic_type" || calleeNode.type === "scoped_type_identifier") {
    const base = calleeNode.namedChildren[0];
    if (base) calleeIdentNode = base;
  }

  const calleeName = calleeIdentNode.text.trim();
  if (!calleeName) return null;

  let argsContainer = callNode.childForFieldName("arguments");
  if (!argsContainer) {
    for (const c of callNode.namedChildren) {
      if (
        c &&
        (c.type === "arguments" || c.type === "argument_list" || c.type === "value_arguments")
      ) {
        argsContainer = c;
        break;
      }
    }
  }

  const argNodes: OutlineSyntaxNode[] = [];
  if (argsContainer) {
    for (const c of argsContainer.namedChildren) {
      if (c && !isTrivia(c)) argNodes.push(c);
    }
  }

  return {
    calleeNode,
    calleeIdentNode,
    calleeName,
    isMethodCall,
    receiverNode,
    argsContainer,
    argNodes,
  };
};

/** Whether the files of a folder share their names, as Go's `package p` says. */
const isFolderPackage = (node: OutlineSyntaxNode): boolean => {
  let root = node;
  while (root.parent) root = root.parent;
  // `import . "sdk"` adds the names of another one.
  const hasDotImport = (n: OutlineSyntaxNode): boolean =>
    n.type === "import_spec"
      ? n.childForFieldName("name")?.type === "dot"
      : /^import_(?:declaration|spec_list)$/.test(n.type) &&
        n.namedChildren.some((c) => c !== null && hasDotImport(c));
  return (
    root.namedChildren.some((c) => c?.type === "package_clause") &&
    !root.namedChildren.some((c) => c !== null && hasDotImport(c))
  );
};

/** What Go may import as `sdk`, for `Client` in `sdk.Client`. */
const goImportOf = (node: OutlineSyntaxNode): GoImport | null => {
  const packageName = qualifierOf(node).replace(/\.$/, "");
  let root = node;
  while (root.parent) root = root.parent;
  if (!packageName || !root.namedChildren.some((c) => c?.type === "package_clause")) return null;
  // In `url := parse(); url.Host()`, `url` is the variable.
  const qualifier = node.parent?.namedChildren[0];
  const local = qualifier && resolveLexicalFallback(root, qualifier);
  if (local && local.declNodes.length > 0) return null;
  const specs: OutlineSyntaxNode[] = [];
  const collect = (n: OutlineSyntaxNode): void => {
    if (n.type === "import_spec") specs.push(n);
    else if (/^import_(?:declaration|spec_list)$/.test(n.type))
      for (const c of n.namedChildren) if (c) collect(c);
  };
  for (const c of root.namedChildren) if (c) collect(c);
  const pathsNamed = (name?: string): string[] =>
    specs.flatMap((spec) =>
      spec.childForFieldName("name")?.text === name
        ? (spec.childForFieldName("path")?.text.slice(1, -1) ?? [])
        : [],
    );
  const renamed = pathsNamed(packageName);
  return renamed.length > 0 ? { paths: renamed } : { paths: pathsNamed(), packageName };
};

/** The name in Python's `[T]` or `[T: Base]`. */
const pythonParameterName = (p: OutlineSyntaxNode | null): OutlineSyntaxNode | null =>
  p && /^(?:type|constrained_type)$/.test(p.type)
    ? pythonParameterName(p.namedChildren[0] ?? null)
    : p;

/** Whether the name `at` stands for any type: `T` in `f[T any](c T)` or `(b *Box[T]) f(c T)`. */
const isTypeParameter = (at: OutlineSyntaxNode): boolean => {
  // `Client` in `sdk.Client` is the module's, but in Rust's `T::Client` it is any type's.
  let head = at.parent && isPathNode(at.parent) ? at.parent : at;
  while (!IDENT_LEAF_TYPES.has(head.type) && head.namedChildren[0]) head = head.namedChildren[0];
  if (head.id !== at.id) return isTypeParameter(head);
  const name = at.text.trim();
  const declares = (parameter: OutlineSyntaxNode | null): boolean => {
    const p = pythonParameterName(parameter);
    return (
      p !== null &&
      [p, ...p.namedChildren].some((n) => n && IDENT_LEAF_TYPES.has(n.type) && n.text === name)
    );
  };
  const isGiven = (n: OutlineSyntaxNode): boolean =>
    n.type === "type_arguments"
      ? n.namedChildren.some(declares)
      : n.namedChildren.some((c) => c !== null && isGiven(c));
  for (let n = at.parent; n; n = n.parent) {
    // Python has one kind of node for the list in `def f[T]()` and for the one in `Optional[T]`.
    const lists = [
      n.childForFieldName("type_parameters"),
      ...n.namedChildren.filter((c) => c && /^type_parameter(?:s|_list)$/.test(c.type)),
    ];
    if (lists.some((list) => list?.namedChildren.some(declares))) return true;
    const receiver = n.type === "method_declaration" ? n.childForFieldName("receiver") : null;
    if (receiver && isGiven(receiver)) return true;
  }
  return false;
};

/** Where to look for a type, or null for one that isn't any in particular. */
const toValueType = (type: NominalTypeInfo, elsewhere = false): ValueType | null => {
  if (isTypeParameter(type.node)) return null;
  const imported = goImportOf(type.node);
  return {
    name: type.name,
    line: type.node.startPosition.row + 1,
    column: type.node.startPosition.column,
    ...(elsewhere || imported ? { elsewhere: true } : {}),
    ...(!elsewhere && !imported && isFolderPackage(type.node) ? { isInFolder: true } : {}),
    ...(imported ? { imported } : {}),
    ...(type.from ? { from: type.from } : {}),
    ...(type.index ? { index: type.index } : {}),
  };
};

/** The fields of an edge that say which type's method a call reaches. */
const calleeOwnerFields = ({
  type,
  named,
  elsewhere,
  fields,
}: CalleeOwner): Pick<FlowRawEdge, "receiverType" | "calleeTypeName"> => {
  const receiverType = type && toValueType(type, elsewhere);
  return {
    ...(receiverType ? { receiverType: { ...receiverType, ...(fields ? { fields } : {}) } } : {}),
    ...(named ? { calleeTypeName: named } : {}),
  };
};

const extractKeywordArgParts = (
  argNode: OutlineSyntaxNode,
): { keywordName?: string; valueNode: OutlineSyntaxNode } => {
  if (KEYWORD_ARG_TYPES.has(argNode.type)) {
    const nameNode = argNode.childForFieldName("name");
    const valueNode =
      argNode.childForFieldName("value") ??
      argNode.childForFieldName("expression") ??
      argNode.namedChildren[argNode.namedChildren.length - 1] ??
      argNode;
    const keywordName = nameNode?.text.trim();
    return { ...(keywordName ? { keywordName } : {}), valueNode };
  }
  // Ruby's `key: value`, whose name `namedEntries` gives
  if (argNode.type === "pair" && argNode.parent?.type === "argument_list") {
    return { valueNode: argNode.childForFieldName("value") ?? argNode };
  }
  return { valueNode: argNode };
};

const unwrapTransparentCall = (callNode: OutlineSyntaxNode): OutlineSyntaxNode | null => {
  const parts = extractCalleeParts(callNode);
  if (!parts) return null;
  if (parts.isMethodCall) {
    if (UNWRAP_CALL_METHODS.has(parts.calleeName) && parts.receiverNode) {
      return parts.receiverNode;
    }
    if (
      parts.calleeName === "resolve" &&
      parts.receiverNode?.text.trim() === "Promise" &&
      parts.argNodes.length >= 1
    ) {
      return parts.argNodes[0]!;
    }
    return null;
  }
  if (WRAPPER_CALL_NAMES.has(parts.calleeName) && parts.argNodes.length >= 1) {
    return parts.argNodes[0]!;
  }
  return null;
};

interface ForLoopInfo {
  readonly loopNode: OutlineSyntaxNode;
  readonly lhs: OutlineSyntaxNode;
  readonly rhs: OutlineSyntaxNode;
  readonly allBindings: ExtractedBinding[];
  readonly valueBinding: ExtractedBinding | null;
}

const extractForLoopInfo = (node: OutlineSyntaxNode): ForLoopInfo | null => {
  let target: OutlineSyntaxNode = node;
  if (FOR_LOOP_NODE_TYPES.has(node.type)) {
    const rangeChild = node.namedChildren.find((c) => c?.type === "range_clause") ?? null;
    if (rangeChild) target = rangeChild;
  } else if (node.type !== "range_clause") {
    return null;
  }

  const lhs =
    target.childForFieldName("left") ??
    target.childForFieldName("pattern") ??
    target.childForFieldName("name");
  const rhs = target.childForFieldName("right") ?? target.childForFieldName("value");
  if (!lhs || !rhs) return null;

  const allBindings: ExtractedBinding[] = [];
  collectPatternBindings(lhs, allBindings);
  if (allBindings.length === 0) return null;

  const nonWildcard = allBindings.filter((b) => b.name !== "_");
  const valueBinding =
    nonWildcard.length >= 2 && allBindings.length >= 2
      ? nonWildcard[nonWildcard.length - 1]!
      : (nonWildcard[0] ?? null);

  return { loopNode: node, lhs, rhs, allBindings, valueBinding };
};

const unwrapIterableExpr = (exprNode: OutlineSyntaxNode | null): OutlineSyntaxNode | null => {
  let cur = unwrapExpr(exprNode);
  while (cur && CALL_NODE_TYPES.has(cur.type)) {
    const parts = extractCalleeParts(cur);
    if (!parts) break;
    if (
      parts.isMethodCall &&
      ITERATOR_ADAPTER_METHODS.has(parts.calleeName) &&
      parts.receiverNode
    ) {
      cur = unwrapExpr(parts.receiverNode);
      continue;
    }
    if (
      !parts.isMethodCall &&
      ITERABLE_WRAPPER_FNS.has(parts.calleeName) &&
      parts.argNodes.length >= 1
    ) {
      cur = unwrapExpr(parts.argNodes[0]!);
      continue;
    }
    if (
      parts.isMethodCall &&
      parts.receiverNode?.text.trim() === "Object" &&
      (parts.calleeName === "values" ||
        parts.calleeName === "keys" ||
        parts.calleeName === "entries") &&
      parts.argNodes.length >= 1
    ) {
      cur = unwrapExpr(parts.argNodes[0]!);
      continue;
    }
    break;
  }
  return cur;
};

interface NominalTypeInfo {
  readonly name: string;
  readonly node: OutlineSyntaxNode;
  readonly from?: TypeSource;
  readonly index?: number;
}

// oxlint-disable-next-line purr/no-adhoc-state -- constant: words that parse like a type's name, but name none to look for
const BUILT_IN_TYPES: ReadonlySet<string> = new Set(
  "any auto bool boolean byte bytes char complex128 complex64 dict error float float32 float64 frozenset int int16 int32 int64 int8 list object rune set str string tuple type uint uint16 uint32 uint64 uint8 uintptr var void".split(
    " ",
  ),
);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: types with no methods that a project declares
const METHODLESS_TYPES: ReadonlySet<string> = new Set([
  "array_type",
  "function_type",
  "literal_type",
  "null",
  "predefined_type",
  "primitive_type",
  "tuple_type",
]);

/** The types that `A | (B | C)` lists. */
const unionMembers = (node: OutlineSyntaxNode): OutlineSyntaxNode[] =>
  /^(?:union|parenthesized)_type$/.test(node.type)
    ? node.namedChildren.flatMap((c) => (c && !isTrivia(c) ? unionMembers(c) : []))
    : [node];

const extractNominalTypeInfo = (typeNode: OutlineSyntaxNode | null): NominalTypeInfo | null => {
  if (!typeNode) return null;
  if (
    typeNode.type === "type_annotation" ||
    typeNode.type === "type" ||
    typeNode.type === "pointer_type" ||
    typeNode.type === "reference_type" ||
    typeNode.type === "nullable_type" ||
    typeNode.type === "optional_type" ||
    typeNode.type === "parenthesized_type" ||
    typeNode.type === "type_arguments"
  ) {
    const inner =
      typeNode.childForFieldName("type") ??
      typeNode.namedChildren.find(
        (c) => c !== null && c.type !== "lifetime" && c.type !== "mutable_specifier",
      ) ??
      null;
    return extractNominalTypeInfo(inner);
  }
  if (
    typeNode.type === "generic_type" ||
    typeNode.type === "type_application" ||
    typeNode.type === "subscript" ||
    typeNode.type === "subscript_expression"
  ) {
    const base =
      typeNode.childForFieldName("name") ??
      typeNode.childForFieldName("type") ??
      typeNode.childForFieldName("value") ??
      typeNode.namedChildren[0] ??
      null;
    const args =
      typeNode.childForFieldName("type_arguments") ??
      typeNode.childForFieldName("subscript") ??
      typeNode.namedChildren[1] ??
      null;
    const baseInfo = extractNominalTypeInfo(base);
    if (baseInfo && UNWRAP_TYPE_WRAPPERS.has(baseInfo.name) && args) {
      const innerArg = args.namedChildren.find((c) => c !== null) ?? args;
      const unwrapped = extractNominalTypeInfo(innerArg);
      if (unwrapped) return unwrapped;
    }
    return baseInfo;
  }
  if (typeNode.type === "intersection_type") {
    return typeNode.namedChildren.flatMap((c) => extractNominalTypeInfo(c) ?? [])[0] ?? null;
  }
  if (typeNode.type === "union_type") {
    const members = unionMembers(typeNode).filter((m) => !METHODLESS_TYPES.has(m.type));
    // `A | B` doesn't tell which of them it is.
    return members.length === 1 ? extractNominalTypeInfo(members[0]!) : null;
  }
  if (
    typeNode.type === "scoped_type_identifier" ||
    typeNode.type === "nested_type_identifier" ||
    typeNode.type === "qualified_identifier" ||
    typeNode.type === "qualified_name" ||
    typeNode.type === "qualified_type" ||
    MEMBER_NODE_TYPES.has(typeNode.type)
  ) {
    const last =
      typeNode.childForFieldName("name") ??
      typeNode.childForFieldName("property") ??
      typeNode.namedChildren[typeNode.namedChildren.length - 1] ??
      null;
    return extractNominalTypeInfo(last);
  }
  if (IDENT_LEAF_TYPES.has(typeNode.type)) {
    const txt = typeNode.text.trim();
    if (IDENT_TEXT_RE.test(txt) && !BUILT_IN_TYPES.has(txt)) return { name: txt, node: typeNode };
  }
  return null;
};

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const WRITTEN_VALUE_TYPES: ReadonlySet<string> = new Set([
  "composite_literal",
  "struct_expression",
]);

/** The type that a parameter or variable is declared with. */
const declaredType = (declNode: OutlineSyntaxNode): NominalTypeInfo | null => {
  const parent = declNode.parent;
  const outer =
    parent?.parent && /^(?:local_variable|field|variable)_declaration$/.test(parent.parent.type)
      ? parent.parent
      : null;
  return (
    extractNominalTypeInfo(parent?.childForFieldName("type") ?? null) ??
    extractNominalTypeInfo(outer?.childForFieldName("type") ?? null)
  );
};

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const FIELD_DECL_TYPES: ReadonlySet<string> = new Set([
  "field_declaration",
  "field_definition",
  "property_declaration",
  "property_signature",
  "public_field_definition",
]);

/** The value that `target` is assigned, or "nothing" for `let c`. `index` is which result of a call it is. */
const assignedValue = (
  target: OutlineSyntaxNode,
): { value: OutlineSyntaxNode; index: number } | "nothing" | null => {
  const { parent } = target;
  const isListed = parent?.type === "expression_list" || parent?.type === "pattern_list";
  const assignNode = isListed ? parent.parent : parent;
  if (!parent || !assignNode) return null;
  if (!ASSIGN_DECL_TYPES.has(assignNode.type) && !FIELD_DECL_TYPES.has(assignNode.type))
    return null;
  const code = (n: OutlineSyntaxNode): OutlineSyntaxNode[] =>
    n.namedChildren.flatMap((c) => (c && !isTrivia(c) ? [c] : []));
  // `c, err := f()` and `a, b := x, y`. Go's `var a, b = f()` has its names in no list.
  const index =
    isListed || parent.type === "var_spec"
      ? Math.max(
          0,
          code(parent).findIndex((c) => c.id === target.id),
        )
      : 0;
  const rhs =
    assignNode.childForFieldName("value") ??
    assignNode.childForFieldName("right") ??
    code(assignNode).at(-1);
  const isTypeOnly = rhs?.id === assignNode.childForFieldName("type")?.id;
  if (!rhs || isTypeOnly || isNodeWithin(target, rhs)) return "nothing";
  let init = unwrapExpr(rhs);
  if (init?.type === "expression_list") {
    const values = code(init);
    init = unwrapExpr(values[values.length === 1 ? 0 : index] ?? null);
  }
  return init && { value: init, index };
};

/** Of what type a value is: "nothing" for `null`, and null if it can't be told. */
const typeOfValue = (
  value: OutlineSyntaxNode,
  index: number,
): NominalTypeInfo | "nothing" | null => {
  let init = value;
  if (init.namedChildren.length === 0 && /^(?:null|None|nil|undefined)$/.test(init.text.trim())) {
    return "nothing";
  }
  // `&Client{}`
  if (/^(?:unary|reference)_expression$/.test(init.type)) {
    const operand = unwrapExpr(init.namedChildren.at(-1) ?? null);
    if (operand && WRITTEN_VALUE_TYPES.has(operand.type)) init = operand;
  }
  if (WRITTEN_VALUE_TYPES.has(init.type)) {
    return extractNominalTypeInfo(init.childForFieldName("type") ?? init.childForFieldName("name"));
  }
  if (NEW_EXPR_NODE_TYPES.has(init.type)) {
    return extractNominalTypeInfo(
      init.childForFieldName("constructor") ??
        init.childForFieldName("type") ??
        init.namedChildren[0] ??
        null,
    );
  }
  const parts = CALL_NODE_TYPES.has(init.type) ? extractCalleeParts(init) : null;
  if (!parts) return null;
  const { calleeName, calleeIdentNode: node, receiverNode } = parts;
  const factory =
    receiverNode && FACTORY_METHOD_NAMES.has(calleeName)
      ? extractNominalTypeInfo(receiverNode)
      : null;
  return factory
    ? { ...factory, from: calleeName === "new" ? "constructor" : "factory" }
    : { name: calleeName, node, from: "call", index };
};

const assignedType = (target: OutlineSyntaxNode): NominalTypeInfo | "nothing" | null => {
  const given = assignedValue(target);
  return given === null || given === "nothing" ? given : typeOfValue(given.value, given.index);
};

/* ------------------------------------------------------------------ *
 * Scope resolution (ScopeTree when available, lexical fallback else) *
 * ------------------------------------------------------------------ */

interface ResolvedScopeBinding {
  readonly name: string;
  readonly declNodes: readonly OutlineSyntaxNode[];
  readonly searchRoot: OutlineSyntaxNode;
  /** Parts of `searchRoot` where the name means something else. */
  readonly outside?: readonly OutlineSyntaxNode[];
  /** Where in `searchRoot` the name begins, if not at its start. */
  readonly start?: number;
  readonly isParameter: boolean;
  readonly paramIndex?: number;
  readonly isConstructorProperty?: boolean;
  readonly isImport: boolean;
  /** The importing scope also gives the name another value. */
  readonly isReassigned?: boolean;
  /** An import of a whole module: `import sdk`, `import * as sdk`. */
  readonly isModule?: boolean;
  /** What the module that is imported from calls it. */
  readonly importedName?: string;
  readonly scopeNode?: ScopeNode;
  readonly scopeTree?: ScopeTree;
}

const findMatchingParamIndex = (
  fnNode: OutlineSyntaxNode,
  declNode: OutlineSyntaxNode,
): { paramIndex: number; isConstructorProperty: boolean } | null => {
  const params = extractFunctionParams(fnNode);
  for (const p of params) {
    if (
      p.rawNode.id === declNode.id ||
      isNodeWithin(declNode, p.rawNode) ||
      p.bindings.some((b) => b.node.id === declNode.id)
    ) {
      return { paramIndex: p.index, isConstructorProperty: p.isConstructorProperty };
    }
  }
  return null;
};

const resolveWithScopeTree = (
  scopeTree: ScopeTree,
  targetNode: OutlineSyntaxNode,
): ResolvedScopeBinding | null => {
  const identName = targetNode.text.trim();
  if (!identName || !IDENT_TEXT_RE.test(identName)) return null;

  const matchedScope = definingScope(scopeTree, targetNode, identName);
  const matchedEntries = matchedScope?.definitions.get(identName) ?? [];
  if (!matchedScope || matchedEntries.length === 0) return null;

  const primary = matchedEntries[0]!;
  const isParameter = matchedEntries.some((e) => e.isParameter);
  const isImport = matchedEntries.some((e) => e.isImportAlias || e.importMeta !== undefined);
  const imported = matchedEntries.find((e) => e.importMeta)?.importMeta?.imported;
  let paramIndex: number | undefined;
  let isConstructorProperty = false;

  if (isParameter) {
    const fnNode = findEnclosingFunction(primary.node);
    if (fnNode) {
      const matched = findMatchingParamIndex(fnNode, primary.node);
      if (matched) {
        paramIndex = matched.paramIndex;
        isConstructorProperty = matched.isConstructorProperty;
      }
    }
  }

  // Keep searchRoot strictly at matchedScope.syntaxNode so block-scoped declarations
  // never widen into an enclosing function and sweep outer references.
  const searchRoot = matchedScope.syntaxNode;

  return {
    name: identName,
    declNodes: matchedEntries.map((e) => e.node),
    searchRoot,
    isParameter,
    ...(paramIndex !== undefined ? { paramIndex } : {}),
    isConstructorProperty,
    isImport,
    isReassigned:
      isImport && matchedEntries.some((e) => !e.isImportAlias && e.importMeta === undefined),
    isModule: imported === "*",
    ...(imported && imported !== "*" ? { importedName: imported } : {}),
    scopeNode: matchedScope,
    scopeTree,
  };
};

/** The names a `match` arm or `if let` pattern binds. A capital says constant or variant. */
const collectMatchedNames = (pattern: OutlineSyntaxNode, out: OutlineSyntaxNode[]): void => {
  if (MEMBER_NODE_TYPES.has(pattern.type) || pattern.type === "type_identifier") return;
  if (IDENT_LEAF_TYPES.has(pattern.type)) {
    if (!/^\p{Lu}/u.test(pattern.text)) out.push(pattern);
    return;
  }
  const inner = pattern.childForFieldName("pattern") ?? pattern.childForFieldName("value");
  const label = inner
    ? (pattern.childForFieldName("name") ?? pattern.childForFieldName("key"))
    : null;
  const skipped = [
    pattern.childForFieldName("type"),
    pattern.childForFieldName("condition"),
    label,
  ].map((n) => n?.id);
  for (const c of pattern.namedChildren) {
    if (c && !skipped.includes(c.id)) collectMatchedNames(c, out);
  }
};

interface PatternScope {
  readonly decls: readonly OutlineSyntaxNode[];
  /** Where the names begin: a condition may test something else first. */
  readonly start: number;
  /** Parts of the node the names don't reach: what is matched, and the `else`. */
  readonly outside: readonly OutlineSyntaxNode[];
}

/** The scope `node` opens for `name` by matching a pattern, if it does. */
const patternScopeOf = (node: OutlineSyntaxNode, name: string): PatternScope | null => {
  const namesIn = (pattern: OutlineSyntaxNode | null): OutlineSyntaxNode[] => {
    const out: OutlineSyntaxNode[] = [];
    if (pattern) collectMatchedNames(pattern, out);
    return out.filter((n) => n.text.trim() === name);
  };
  if (node.type === "match_arm") {
    const decls = namesIn(node.childForFieldName("pattern"));
    return decls.length > 0 ? { decls, start: decls[0]!.startIndex, outside: [] } : null;
  }
  if (!IF_CONTROL_TYPES.has(node.type)) return null;
  const decls: OutlineSyntaxNode[] = [];
  const outside: OutlineSyntaxNode[] = [];
  const visit = (n: OutlineSyntaxNode): void => {
    if (isFunctionNode(n) || BLOCK_SCOPE_TYPES.has(n.type)) return;
    // Rust's `let P = x`, Blood's `x is P`.
    const pattern = n.childForFieldName("pattern");
    if (pattern) {
      const found = namesIn(pattern);
      const value = n.childForFieldName("value");
      decls.push(...found);
      if (found.length > 0 && value) outside.push(value);
      return;
    }
    for (const c of n.namedChildren) {
      if (c) visit(c);
    }
  };
  const condition = node.childForFieldName("condition");
  if (condition) visit(condition);
  if (decls.length === 0) return null;
  const alternative = node.childForFieldName("alternative");
  return {
    decls,
    start: decls[0]!.startIndex,
    outside: alternative ? [...outside, alternative] : outside,
  };
};

/**
 * Fallback lexical binding resolver for grammars without `ScopeTree` (Go, Rust,
 * Java, C, C++, C#, Ruby, PHP, Kotlin, Swift, …).
 */
const resolveLexicalFallback = (
  rootNode: OutlineSyntaxNode,
  targetNode: OutlineSyntaxNode,
): ResolvedScopeBinding | null => {
  const identName = targetNode.text.trim();
  if (!identName || !IDENT_TEXT_RE.test(identName)) return null;

  if (
    targetNode.parent &&
    (isFunctionNode(targetNode.parent) || CLASS_CONTAINER_TYPES.has(targetNode.parent.type))
  ) {
    const parentName = targetNode.parent.childForFieldName("name");
    if (parentName && parentName.id === targetNode.id) {
      const searchRoot =
        findEnclosingFunction(targetNode.parent) ??
        findEnclosingClass(targetNode.parent) ??
        rootNode;
      return {
        name: identName,
        declNodes: [targetNode],
        searchRoot,
        isParameter: false,
        isImport: false,
      };
    }
  }

  // Walk up through enclosing blocks and functions to see if a parameter or local declares `identName`.
  let cur: OutlineSyntaxNode | null = targetNode;
  while (cur) {
    if (isFunctionNode(cur)) {
      const params = extractFunctionParams(cur);
      for (const p of params) {
        const hit = p.bindings.find((b) => b.name === identName);
        if (hit) {
          return {
            name: identName,
            declNodes: [hit.node],
            searchRoot: cur,
            isParameter: true,
            paramIndex: p.index,
            isConstructorProperty: p.isConstructorProperty,
            isImport: false,
          };
        }
      }
      // Check local declarations directly inside this function (before hitting inner nested functions/blocks)
      const localDecls = findDeclNodesInContainer(cur, identName, targetNode.startIndex);
      if (localDecls.length > 0) {
        return {
          name: identName,
          declNodes: localDecls,
          searchRoot: cur,
          isParameter: false,
          isImport: false,
        };
      }
    }
    const matched = patternScopeOf(cur, identName);
    if (
      matched &&
      targetNode.startIndex >= matched.start &&
      !matched.outside.some((n) => isNodeWithin(targetNode, n))
    ) {
      return {
        name: identName,
        declNodes: matched.decls,
        searchRoot: cur,
        outside: matched.outside,
        start: matched.start,
        isParameter: false,
        isImport: false,
      };
    }
    if (BLOCK_SCOPE_TYPES.has(cur.type)) {
      const loopInfo = extractForLoopInfo(cur);
      if (loopInfo && !isNodeWithin(targetNode, loopInfo.rhs)) {
        const hit = loopInfo.allBindings.find((b) => b.name === identName);
        if (hit) {
          return {
            name: identName,
            declNodes: [hit.node],
            searchRoot: cur,
            isParameter: false,
            isImport: false,
          };
        }
      }
      const blockDecls = findDirectBlockDecls(cur, identName, targetNode.startIndex);
      if (blockDecls.length > 0) {
        return {
          name: identName,
          declNodes: blockDecls,
          searchRoot: cur,
          isParameter: false,
          isImport: false,
        };
      }
    }
    cur = cur.parent;
  }

  const fallbackContainer = findEnclosingFunction(targetNode) ?? rootNode;
  return {
    name: identName,
    declNodes: [],
    searchRoot: fallbackContainer,
    isParameter: false,
    isImport: false,
  };
};

const isDeclarationNodeForIdent = (
  node: OutlineSyntaxNode,
  identName: string,
): OutlineSyntaxNode | null => {
  if (ASSIGN_DECL_TYPES.has(node.type)) {
    // Only declarations (`var_spec`, `let_declaration`, `variable_declarator`, `short_var_declaration`, `init_declarator`, `property_declaration`)
    if (
      node.type === "assignment_expression" ||
      node.type === "augmented_assignment_expression" ||
      node.type === "assignment_statement" ||
      node.type === "augmented_assignment" ||
      node.type === "compound_assignment_expr" ||
      node.type === "operator_assignment"
    ) {
      return null;
    }
    // Python `assignment` can be a local declaration; allow if parent is a statement (`expression_statement`)
    const lhs =
      node.childForFieldName("name") ??
      node.childForFieldName("pattern") ??
      node.childForFieldName("left") ??
      node.childForFieldName("declarator");
    if (lhs) {
      const found = findIdentInPattern(lhs, identName);
      if (found) return found;
    }
  }
  return null;
};

const findIdentInPattern = (
  node: OutlineSyntaxNode,
  identName: string,
): OutlineSyntaxNode | null => {
  if (IDENT_LEAF_TYPES.has(node.type) && node.text.trim() === identName) return node;
  if (
    node.type === "expression_list" ||
    node.type === "pattern_list" ||
    PATTERN_CONTAINER_TYPES.has(node.type) ||
    node.type === "variable_declaration"
  ) {
    for (const c of node.namedChildren) {
      if (!c) continue;
      const hit = findIdentInPattern(c, identName);
      if (hit) return hit;
    }
  }
  return null;
};

const findDirectBlockDecls = (
  blockNode: OutlineSyntaxNode,
  identName: string,
  maxStartIndex: number,
): OutlineSyntaxNode[] => {
  const decls: OutlineSyntaxNode[] = [];
  const loopInfo = extractForLoopInfo(blockNode);
  if (loopInfo) {
    for (const b of loopInfo.allBindings) {
      if (b.name === identName && b.node.startIndex <= maxStartIndex) {
        decls.push(b.node);
      }
    }
  }
  const visit = (n: OutlineSyntaxNode): void => {
    if (n.startIndex > maxStartIndex) return;
    if (n.id !== blockNode.id && (isFunctionNode(n) || BLOCK_SCOPE_TYPES.has(n.type))) return;
    const hit = isDeclarationNodeForIdent(n, identName);
    if (hit) decls.push(hit);
    for (const c of n.namedChildren) {
      if (c) visit(c);
    }
  };
  for (const c of blockNode.namedChildren) {
    if (c) visit(c);
  }
  return decls;
};

const findDeclNodesInContainer = (
  fnNode: OutlineSyntaxNode,
  identName: string,
  maxStartIndex: number,
): OutlineSyntaxNode[] => {
  const decls: OutlineSyntaxNode[] = [];
  const fnBodyId =
    fnNode.childForFieldName("body")?.id ??
    fnNode.namedChildren.find(
      (c) =>
        c !== null &&
        BLOCK_SCOPE_TYPES.has(c.type) &&
        !IF_CONTROL_TYPES.has(c.type) &&
        !FOR_LOOP_NODE_TYPES.has(c.type),
    )?.id;
  const visit = (n: OutlineSyntaxNode): void => {
    if (n.startIndex > maxStartIndex) return;
    if (
      n.id !== fnNode.id &&
      n.id !== fnBodyId &&
      (isFunctionNode(n) || BLOCK_SCOPE_TYPES.has(n.type))
    ) {
      return;
    }
    const hit = isDeclarationNodeForIdent(n, identName);
    if (hit) decls.push(hit);
    for (const c of n.namedChildren) {
      if (c) visit(c);
    }
  };
  visit(fnNode);
  return decls;
};

const isIdentInReferencePosition = (node: OutlineSyntaxNode): boolean => {
  const parent = node.parent;
  if (!parent) return true;
  if (isInNonCodeContext(node) || isInNonValuePosition(node)) return false;

  // Skip member property side (`obj.prop` -> skip `prop` when tracking `obj`!)
  if (MEMBER_NODE_TYPES.has(parent.type)) {
    const { objectNode, propNode } = getMemberParts(parent);
    if (propNode && propNode.id === node.id && objectNode && objectNode.id !== node.id) {
      return false;
    }
  }

  // Skip object literal key (`{ key: value }`)
  if (OBJECT_PAIR_TYPES.has(parent.type)) {
    const keyNode = parent.childForFieldName("key") ?? parent.childForFieldName("field");
    if (keyNode && keyNode.id === node.id) {
      // Shorthand field initializer (`Config { token }`) IS a value reference!
      return parent.type === "shorthand_field_initializer";
    }
  }

  // Skip keyword argument name (`fn(key=value)`)
  if (KEYWORD_ARG_TYPES.has(parent.type)) {
    const nameNode = parent.childForFieldName("name");
    if (nameNode && nameNode.id === node.id) return false;
  }

  // Skip function/class declaration name itself unless it matches the tracked decl
  if (isFunctionNode(parent) || CLASS_CONTAINER_TYPES.has(parent.type)) {
    const nameNode = parent.childForFieldName("name");
    if (nameNode && nameNode.id === node.id) return false;
  }

  return true;
};

interface CalleeOwner {
  /** The type whose method is called, when the code says so. */
  readonly type: NominalTypeInfo | null;
  /** Set when the callee is named through its type, so that the receiver is an argument. */
  readonly named?: string;
  /** The type isn't one this file declares, even if it has another of that name. */
  readonly elsewhere?: boolean;
  /** The receiver is what these fields of the type hold. */
  readonly fields?: readonly string[];
}

/** A type or module: what a path such as `a.B.make()` can go through without a value. */
const isTypeDeclaration = (node: OutlineSyntaxNode): boolean =>
  CLASS_CONTAINER_TYPES.has(node.type) ||
  /^(?:interface|enum|union|type_alias|type_item|type_spec|mod_item|namespace|internal_module)/.test(
    node.type,
  );

const declaresType = (decl: OutlineSyntaxNode): boolean =>
  decl.parent !== null && isTypeDeclaration(decl.parent);

interface FileDeclarations {
  /** Every named type, with what it is declared in. */
  readonly types: readonly { readonly name: string; readonly scope: OutlineSyntaxNode }[];
  /** Variables declared outside functions: the file's own and its types' fields. */
  readonly values: readonly {
    readonly decl: OutlineSyntaxNode;
    readonly scope: OutlineSyntaxNode;
  }[];
}

// oxlint-disable-next-line purr/no-adhoc-state -- index: one walk serves every call in a tree, and is dropped with it
const declarationsByRoot = new WeakMap<OutlineSyntaxNode, FileDeclarations>();

/** What a file declares outside its functions' variables, for grammars without a `ScopeTree`. */
const fileDeclarations = (rootNode: OutlineSyntaxNode): FileDeclarations => {
  const known = declarationsByRoot.get(rootNode);
  if (known) return known;
  const types: { name: string; scope: OutlineSyntaxNode }[] = [];
  const values: { decl: OutlineSyntaxNode; scope: OutlineSyntaxNode }[] = [];
  const visit = (n: OutlineSyntaxNode, scope: OutlineSyntaxNode, inFunction: boolean): void => {
    const isType = isTypeDeclaration(n);
    const isFunction = isFunctionNode(n);
    const name = isType ? n.childForFieldName("name")?.text.trim() : undefined;
    if (name) types.push({ name, scope });
    if (!inFunction && ASSIGN_DECL_TYPES.has(n.type)) values.push({ decl: n, scope });
    const inner = isType || isFunction || BLOCK_SCOPE_TYPES.has(n.type) ? n : scope;
    for (const c of n.namedChildren) if (c) visit(c, inner, inFunction || isFunction);
  };
  for (const c of rootNode.namedChildren) if (c) visit(c, rootNode, false);
  const found = { types, values };
  declarationsByRoot.set(rootNode, found);
  return found;
};

/** The innermost variable or field declared outside functions that `at` names, if any. */
const visibleValue = (
  rootNode: OutlineSyntaxNode,
  at: OutlineSyntaxNode,
): OutlineSyntaxNode | null => {
  let nearest: { hit: OutlineSyntaxNode; scope: OutlineSyntaxNode } | null = null;
  for (const { decl, scope } of fileDeclarations(rootNode).values) {
    if (scope.id !== rootNode.id && !isNodeWithin(at, scope)) continue;
    if (nearest && !isNodeWithin(scope, nearest.scope)) continue;
    const hit = isDeclarationNodeForIdent(decl, at.text.trim());
    if (hit) nearest = { hit, scope };
  }
  return nearest?.hit ?? null;
};

/** Whether the file declares a type called as `at` says, and whether code there can see it. */
const typeVisibility = (
  rootNode: OutlineSyntaxNode,
  at: OutlineSyntaxNode,
): "visible" | "hidden" | "none" => {
  const name = at.text.trim();
  const found = fileDeclarations(rootNode).types.filter((t) => t.name === name);
  if (found.length === 0) return "none";
  return found.some((t) => t.scope.id === rootNode.id || isNodeWithin(at, t.scope))
    ? "visible"
    : "hidden";
};

/** `a.B` or `a::B`, in an expression or a type. */
const isPathNode = (node: OutlineSyntaxNode): boolean =>
  MEMBER_NODE_TYPES.has(node.type) || /^(?:scoped|qualified|nested)_/.test(node.type);

/** Whether a written type isn't one this file declares, even if it has another of that name. */
const isDeclaredElsewhere = (
  typeNode: OutlineSyntaxNode,
  rootNode: OutlineSyntaxNode,
  scopeTree: ScopeTree | null,
  from?: TypeSource,
): boolean => {
  // `Client` in `sdk.Client` means what the whole path does.
  let written = typeNode;
  while (
    written.parent &&
    isPathNode(written.parent) &&
    written.parent.namedChildren.at(-1)?.id === written.id
  ) {
    written = written.parent;
  }
  let head = written;
  let isQualified = false;
  while (!IDENT_LEAF_TYPES.has(head.type)) {
    const inner = head.namedChildren.find((c) => c !== null && !isTrivia(c));
    // `crate`, `self` and `super` start a path in this file.
    if (!inner) return false;
    isQualified ||= isPathNode(head);
    head = inner;
  }
  if (head.text.trim() === "Self") return false;
  if (scopeTree) {
    const binding = resolveWithScopeTree(scopeTree, head);
    if (!binding || binding.isImport) return true;
    // A variable may have the name of a class, and a function that of an interface.
    const { declNodes } = binding;
    return !(from === "call" ? declNodes.every(declaresType) : declNodes.some(declaresType));
  }
  const visibility = typeVisibility(rootNode, head);
  return isQualified ? visibility !== "visible" : visibility === "hidden";
};

/** What names things in Go, besides what is to the left of something. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const NAMING_TYPES: ReadonlySet<string> = new Set([
  "const_spec",
  "parameter_declaration",
  "type_arguments",
  "type_parameter_declaration",
  "var_spec",
  "variadic_parameter_declaration",
]);

/** Whether a Go import, or anything in the functions around `use`, gives its name to something. */
const isNamedAround = (use: OutlineSyntaxNode): boolean => {
  const name = use.text.trim();
  const isName = (n: OutlineSyntaxNode | null): boolean =>
    n !== null && (n.type === "expression_list" ? n.namedChildren.some(isName) : n.text === name);
  const names = (n: OutlineSyntaxNode): boolean => {
    if (n.type === "import_spec") {
      // The package of `math/rand/v2` is `rand`, and that of `gopkg.in/yaml.v3` is `yaml`.
      const words = n.childForFieldName("path")?.text.split(/\W+/);
      return isName(n.childForFieldName("name")) || words?.includes(name) === true;
    }
    // `(a, b int)` and `var a, b int` have several names, and `(c *Box[T])` names a type.
    if (NAMING_TYPES.has(n.type) && n.namedChildren.some(isName)) return true;
    return (
      (n.type !== "binary_expression" && isName(n.childForFieldName("left"))) ||
      isName(n.childForFieldName("alias")) ||
      n.namedChildren.some((c) => c !== null && names(c))
    );
  };
  let top = use;
  while (top.parent?.parent) top = top.parent;
  const imports = top.parent?.namedChildren.filter((c) => c?.type === "import_declaration") ?? [];
  return [...imports, top].some((n) => n !== null && names(n));
};

/**
 * Whose method a call reaches. `box.plus(n)` and `cfg.Client.fetch(n)` go through
 * a value; `Box::plus(b, n)` and `(*Pot).Plus(p, n)` go through a type. What the
 * first name is bound to decides: a capital alone doesn't make a type, and a
 * longer path whose first name is unknown says nothing.
 */
const resolveCalleeOwner = (
  parts: Pick<CallParts, "calleeNode" | "isMethodCall" | "receiverNode">,
  rootNode: OutlineSyntaxNode,
  scopeTree: ScopeTree | null,
): CalleeOwner => {
  let receiver = parts.isMethodCall ? unwrapExpr(parts.receiverNode) : null;
  if (receiver?.type === "unary_expression" && getOperatorText(receiver) === "*") {
    receiver = unwrapExpr(receiver.namedChildren[0] ?? null);
  }
  if (!receiver) return { type: null };

  let first: OutlineSyntaxNode | null = receiver;
  let last: OutlineSyntaxNode = receiver;
  const fields: string[] = [];
  let isEachNamed = true;
  while (first && MEMBER_NODE_TYPES.has(first.type)) {
    const { objectNode, propNode } = getMemberParts(first);
    // `s.clients[0]` isn't what a field holds.
    isEachNamed &&= first.type !== "subscript_expression" && propNode !== null;
    if (propNode) fields.unshift(propNode.text.trim());
    if (first.id === receiver.id && propNode) last = propNode;
    first = unwrapExpr(objectNode);
  }
  const isChain = first?.id !== receiver.id;
  const throughType = (importedName?: string, isBound = false): CalleeOwner => {
    const found = extractNominalTypeInfo(receiver);
    // A name that nothing here declares is worth looking for only if it's written like a type.
    const isLikely = isBound || typeVisibility(rootNode, last) === "visible";
    const type = found && (isLikely || /^\p{Lu}/u.test(found.name)) ? found : null;
    const name = last.type === "generic_type" ? (last.namedChildren[0] ?? last) : last;
    return {
      // A JavaScript default export has a name only where it is imported.
      type:
        type && importedName && importedName !== "default" ? { ...type, name: importedName } : type,
      named: importedName ?? name.text.trim(),
      elsewhere: isDeclaredElsewhere(receiver, rootNode, scopeTree),
    };
  };
  // Rust's `a::b` is a path through modules and types, never through a value.
  if (parts.calleeNode.type === "scoped_identifier") return throughType();
  if (!first) return { type: null };
  const head = first.type === "generic_type" ? (first.namedChildren[0] ?? first) : first;
  if (!IDENT_LEAF_TYPES.has(head.type)) return { type: null };

  const ofType = (type: NominalTypeInfo | null): CalleeOwner =>
    type && isEachNamed
      ? {
          type,
          elsewhere: isDeclaredElsewhere(type.node, rootNode, scopeTree, type.from),
          ...(isChain ? { fields } : {}),
        }
      : { type: null };
  const throughValue = (binding: ResolvedScopeBinding): CalleeOwner =>
    ofType(typeOfVariable(binding, head));
  const fnNode = findEnclosingFunction(head);
  const own = fnNode ? declaredReceiver(fnNode) : null;
  if (RECEIVER_IDENT_NAMES.has(head.text.trim())) {
    const type = isChain ? ownClassOf(head, scopeTree) : null;
    // Outside a method, `self` is a name like others, and so is that of a Go receiver.
    if (type || !isChain || head.type !== "identifier") return ofType(type);
  }
  if (scopeTree) {
    const binding = resolveWithScopeTree(scopeTree, head);
    const values = binding?.isImport ? [] : (binding?.declNodes ?? []);
    if (binding && values.some((d) => !declaresType(d))) return throughValue(binding);
    // `from sdk import Client as api`, then `api = api()`: which one a call sees isn't known.
    if (binding?.isReassigned) return { type: null };
    // `sdk.Client` names a type if `sdk` is a module; an imported `settings` may hold anything.
    const isKnown =
      binding !== null &&
      (!binding.isImport ||
        (binding.isModule && unwrapExpr(getMemberParts(receiver).objectNode)?.id === first.id));
    if (isChain) return isKnown ? throughType(undefined, true) : { type: null };
    // `import { Pot as Client }` names `Pot`, whatever this file calls it.
    return throughType(binding?.importedName, binding !== null);
  }
  const local = resolveLexicalFallback(rootNode, head);
  if (local?.declNodes.some((d) => !declaresType(d))) return throughValue(local);
  if (own?.text.trim() === head.text.trim())
    return throughValue(bindingOf(own, fnNode ?? rootNode));
  const outer = visibleValue(rootNode, head);
  if (outer) return throughValue(bindingOf(outer, rootNode));
  if (isChain) return typeVisibility(rootNode, head) === "visible" ? throughType() : { type: null };
  // In Go, `api` may be a variable of another file of the folder.
  return throughType(undefined, isFolderPackage(rootNode) && !isNamedAround(head));
};

const collectBindingOccurrences = (binding: ResolvedScopeBinding): OutlineSyntaxNode[] => {
  const out: OutlineSyntaxNode[] = [];
  const seenIds = new Set<number>();
  const declIdSet = new Set(binding.declNodes.map((n) => n.id));
  const { name, scopeTree, scopeNode, searchRoot } = binding;
  const outsideIds = new Set(binding.outside?.map((n) => n.id));

  const visit = (node: OutlineSyntaxNode): void => {
    if (isInNonCodeContext(node) || outsideIds.has(node.id)) return;
    if (binding.start !== undefined && node.endIndex <= binding.start) return;

    // Respect lexical shadowing. A scope tree tells it for each reference instead: Python's
    // `global` and methods look past the names of a scope around them.
    if (node.id !== searchRoot.id && !scopeTree) {
      const matched = patternScopeOf(node, name);
      if (matched && !matched.decls.some((d) => declIdSet.has(d.id))) {
        const visitOutside = (n: OutlineSyntaxNode): void => {
          if (n.endIndex <= matched.start || matched.outside.some((o) => o.id === n.id)) {
            visit(n);
            return;
          }
          for (const c of n.namedChildren) {
            if (c) visitOutside(c);
          }
        };
        visitOutside(node);
        return;
      }
      if (isFunctionNode(node)) {
        const params = extractFunctionParams(node);
        if (params.some((p) => p.bindings.some((b) => b.name === name))) return;
        if (findDeclNodesInContainer(node, name, Number.MAX_SAFE_INTEGER).length > 0) return;
      } else if (BLOCK_SCOPE_TYPES.has(node.type)) {
        const blockDecls = findDirectBlockDecls(node, name, Number.MAX_SAFE_INTEGER);
        if (blockDecls.length > 0 && !blockDecls.some((d) => declIdSet.has(d.id))) {
          return;
        }
      }
    }

    if (IDENT_LEAF_TYPES.has(node.type) && node.text.trim() === name) {
      if (
        declIdSet.has(node.id) ||
        (isIdentInReferencePosition(node) &&
          (!scopeTree || !scopeNode || definingScope(scopeTree, node, name)?.id === scopeNode.id))
      ) {
        if (!seenIds.has(node.id)) {
          seenIds.add(node.id);
          out.push(node);
        }
      }
    }

    for (const c of node.namedChildren) {
      if (c) visit(c);
    }
  };

  visit(searchRoot);
  out.sort((a, b) => a.startIndex - b.startIndex);
  return out;
};

const bindingOf = (
  decl: OutlineSyntaxNode,
  searchRoot: OutlineSyntaxNode,
): ResolvedScopeBinding => ({
  name: decl.text.trim(),
  declNodes: [decl],
  searchRoot,
  isParameter: false,
  isImport: false,
});

// oxlint-disable-next-line purr/no-adhoc-state -- constant: nodes whose children run one after another
const STATEMENT_LIST_TYPES: ReadonlySet<string> = new Set([
  "block",
  "body_statement",
  "compound_statement",
  "module",
  "program",
  "source_file",
  "statement_block",
  "statement_list",
]);

const isLoop = (node: OutlineSyntaxNode): boolean =>
  FOR_LOOP_NODE_TYPES.has(node.type) || /^(?:while|do|loop|until)_/.test(node.type);

/** The statement `c = …;` or `let c = …;` that `target` is assigned in, if it does only that. */
const assigningStatement = (target: OutlineSyntaxNode): OutlineSyntaxNode | null => {
  let cur = target.parent;
  while (cur && (cur.type === "expression_list" || cur.type === "pattern_list")) cur = cur.parent;
  // `c ??= …` may leave it as it is.
  if (!cur || !ASSIGN_DECL_TYPES.has(cur.type) || /augmented|compound|operator/.test(cur.type)) {
    return null;
  }
  while (cur?.parent && /_declaration$|^expression_statement$/.test(cur.parent.type)) {
    cur = cur.parent;
  }
  return cur?.parent && STATEMENT_LIST_TYPES.has(cur.parent.type) ? cur : null;
};

/**
 * The assignments that may have given a variable the value it has at `use`: those since the
 * last statement on the way there that assigns to it. All of them, if a function that may
 * run at any other time is involved.
 */
const assignmentsReaching = (
  writes: readonly OutlineSyntaxNode[],
  use: OutlineSyntaxNode,
): readonly OutlineSyntaxNode[] => {
  const fnId = findEnclosingFunction(use)?.id;
  if (writes.some((w) => findEnclosingFunction(w)?.id !== fnId)) return writes;
  const last = writes.findLastIndex((w) => {
    const statement = assigningStatement(w);
    return (
      statement !== null &&
      statement.endIndex <= use.startIndex &&
      isNodeWithin(use, statement.parent)
    );
  });
  const since = writes.slice(Math.max(0, last));
  const block = last < 0 ? null : assigningStatement(writes[last]!)?.parent;
  for (let n = use.parent; n && n.id !== fnId && n.id !== block?.id; n = n.parent) {
    if (isLoop(n)) return since;
  }
  // `c = f(c.m())` calls the method before it assigns, but `let a = f(), b = a` assigns `a` first.
  return since.filter(
    (w) => (isAssignmentLhs(w).assignNode ?? assigningStatement(w) ?? w).endIndex <= use.startIndex,
  );
};

/** What qualifies a name: `sdk` in `sdk.connect()`. */
const qualifierOf = (node: OutlineSyntaxNode): string => {
  const path = node.parent;
  return path && isPathNode(path) && path.namedChildren.at(-1)?.id === node.id
    ? path.text.slice(0, node.startIndex - path.startIndex)
    : "";
};

/** Where a name is declared or assigned, in the order of the code. */
const writesTo = (binding: ResolvedScopeBinding): OutlineSyntaxNode[] => {
  const { name, declNodes, scopeNode, scopeTree } = binding;
  // The scope whose variable `name` is in `scope`.
  const ownerOf = (scope: ScopeNode): ScopeNode | null => {
    if (!scopeTree || !scope.outerNames.has(name)) return scope;
    let cur = scopeAround(scope, name, scopeTree);
    while (cur?.parent && !cur.definitions.has(name)) cur = scopeAround(cur, name, scopeTree);
    return cur && ownerOf(cur);
  };
  if (!scopeNode) {
    const declIds = new Set(declNodes.map((d) => d.id));
    return collectBindingOccurrences(binding).filter(
      (n) => declIds.has(n.id) || isAssignmentLhs(n).isWrite,
    );
  }
  // Python's `global c` lets a function assign to the `c` of another scope.
  const owner = ownerOf(scopeNode)?.id;
  const sharing =
    scopeTree && scopeNode.scopeChangedNames.has(name)
      ? [...scopeTree.scopeBySyntaxId.values()].filter(
          (s) => s.definitions.has(name) && ownerOf(s)?.id === owner,
        )
      : [];
  const all = [
    ...declNodes,
    ...(scopeNode.reassignedNames.get(name) ?? []),
    ...sharing.flatMap((s) => s.definitions.get(name)?.map((d) => d.node) ?? []),
  ];
  return [...new Map(all.map((w) => [w.id, w])).values()].toSorted(
    (a, b) => a.startIndex - b.startIndex,
  );
};

/** The function that is declared as `decl`, or that it is assigned: `const f = () => …`. */
const functionOf = (decl: OutlineSyntaxNode): OutlineSyntaxNode | null =>
  [decl.parent, decl.parent?.childForFieldName("value")].find((n) => n && isFunctionNode(n)) ??
  null;

/** What the first name of `sdk.connect` or `connect` is bound to. */
const bindingOfHead = (
  node: OutlineSyntaxNode,
  { scopeTree, searchRoot }: Pick<ResolvedScopeBinding, "scopeTree" | "searchRoot">,
): ResolvedScopeBinding | null => {
  let head = qualifierOf(node) === "" ? node : node.parent!;
  while (!IDENT_LEAF_TYPES.has(head.type) && head.namedChildren[0]) head = head.namedChildren[0];
  return scopeTree
    ? resolveWithScopeTree(scopeTree, head)
    : resolveLexicalFallback(searchRoot, head);
};

/**
 * Whether the name of a called function can be looked up. It can't if it is a parameter's, or
 * that of a variable whose function isn't written there, which may hide a function of the name.
 * Nor can an imported one that this file replaces: `sdk.connect = fake`.
 */
const callsDeclaration = (
  callee: OutlineSyntaxNode,
  called: ResolvedScopeBinding | null,
): boolean => {
  const isQualified = qualifierOf(callee) !== "";
  if (called?.isImport) {
    const { name, scopeNode, scopeTree } = called;
    if (called.isReassigned || scopeNode?.scopeChangedNames.has(name)) return false;
    const members = isQualified ? memberPath(callee.parent!) : "";
    return !scopeNode?.definitions.get(name)?.some(({ importMeta, node }) => {
      if (!importMeta || !scopeTree) return false;
      const path = importedPath(importMeta) + members;
      return [...scopeTree.mutatedMembers].some(
        ([changed, at]) =>
          `${path}.`.startsWith(`${changed}.`) &&
          // `from sdk import connect` keeps the function that it finds.
          (isQualified || at < node.startIndex),
      );
    });
  }
  if (!called || isQualified) return true;
  // Only a scope tree finds a function in a local variable.
  const isFound = (d: OutlineSyntaxNode): boolean =>
    declaresType(d) ||
    (called.scopeTree ? functionOf(d) !== null : functionOf(d)?.id === d.parent?.id);
  return !called.isParameter && called.declNodes.every(isFound);
};

/**
 * Of what type a variable is: the one it is declared with, or else the one that all it is
 * assigned agrees on. `use` is where it is read; without it, any assignment counts.
 */
const typeOfVariable = (
  binding: ResolvedScopeBinding,
  use?: OutlineSyntaxNode,
): NominalTypeInfo | null => {
  // An interface may have the variable's name.
  const decls = binding.declNodes.filter((d) => !declaresType(d));
  for (const decl of decls) {
    const type = declaredType(decl);
    if (type) return type;
  }
  const writes = writesTo(binding).filter((w) => !declaresType(w));
  const types = (use ? assignmentsReaching(writes, use) : writes)
    .map(assignedType)
    .filter((t) => t !== "nothing");
  return agreedType(types, binding);
};

type NameScope = Pick<ResolvedScopeBinding, "scopeTree" | "searchRoot">;

const isSameType = (a: NominalTypeInfo, b: NominalTypeInfo, scope: NameScope): boolean =>
  a.name === b.name &&
  a.index === b.index &&
  qualifierOf(a.node) === qualifierOf(b.node) &&
  bindingOfHead(a.node, scope)?.declNodes[0]?.id === bindingOfHead(b.node, scope)?.declNodes[0]?.id;

/** Whether it is what a call gives whose function can't be looked up. */
const isUnfound = (type: NominalTypeInfo, scope: NameScope): boolean =>
  type.from === "call" && !callsDeclaration(type.node, bindingOfHead(type.node, scope));

/** The one type that all of `types` name, if they do. */
const agreedType = (
  types: readonly (NominalTypeInfo | null)[],
  scope: NameScope,
): NominalTypeInfo | null => {
  const [first] = types;
  if (!first || !types.every((t) => t && isSameType(t, first, scope) && !isUnfound(t, scope))) {
    return null;
  }
  // The type is no surer than the least sure of them.
  return types.find((t) => t?.from === "factory") ?? first;
};

/* ------------------------------------------------------------------ *
 * Class-wide receiver field search (this.foo / self.foo / @foo)      *
 * ------------------------------------------------------------------ */

const findAllClassFieldAccesses = (
  rootNode: OutlineSyntaxNode,
  enclosingClass: OutlineSyntaxNode | null,
  goReceiverType: string | undefined,
  fieldName: string,
): { access: ReceiverFieldAccess; enclosingFn: OutlineSyntaxNode | null }[] => {
  const results: { access: ReceiverFieldAccess; enclosingFn: OutlineSyntaxNode | null }[] = [];
  const containers: OutlineSyntaxNode[] = [];

  if (enclosingClass) {
    const className = getClassName(enclosingClass);
    containers.push(enclosingClass);
    // Include other `impl` blocks for the same Rust struct in the same file
    if (enclosingClass.type === "impl_item" && className) {
      for (const c of rootNode.namedChildren) {
        if (
          c &&
          c.id !== enclosingClass.id &&
          c.type === "impl_item" &&
          getClassName(c) === className
        ) {
          containers.push(c);
        }
      }
    }
  } else if (goReceiverType) {
    for (const c of rootNode.namedChildren) {
      if (
        c &&
        c.type === "method_declaration" &&
        getGoReceiverInfo(c).receiverType === goReceiverType
      ) {
        containers.push(c);
      }
    }
  } else {
    containers.push(rootNode);
  }

  for (const container of containers) {
    const visit = (n: OutlineSyntaxNode, currentFn: OutlineSyntaxNode | null): void => {
      if (isInNonCodeContext(n)) return;
      if (
        n.id !== container.id &&
        (CLASS_CONTAINER_TYPES.has(n.type) || REBINDS_THIS_FUNCTION_TYPES.has(n.type))
      ) {
        return;
      }
      const nextFn = isFunctionNode(n) ? n : currentFn;
      const recvNames = nextFn ? getEnclosingReceiverNames(nextFn) : RECEIVER_IDENT_NAMES;
      if (n.type === "instance_variable") {
        const acc = extractReceiverFieldAccess(n, recvNames);
        if (acc && acc.fieldName === fieldName) {
          results.push({ access: acc, enclosingFn: nextFn });
        }
        return;
      }
      if (MEMBER_NODE_TYPES.has(n.type)) {
        const { propNode } = getMemberParts(n);
        if (propNode && propNode.text.trim() === fieldName) {
          const acc = extractReceiverFieldAccess(propNode, recvNames);
          if (acc && acc.fieldName === fieldName) {
            results.push({ access: acc, enclosingFn: nextFn });
          }
        }
      }
      for (const c of n.namedChildren) {
        if (c) visit(c, nextFn);
      }
    };
    visit(container, isFunctionNode(container) ? container : null);
  }

  results.sort((a, b) => a.access.fieldNode.startIndex - b.access.fieldNode.startIndex);
  return results;
};

const getAccessorMethodKind = (
  fnNode: OutlineSyntaxNode,
): { kind: "getter" | "setter"; propName: string } | null => {
  const nameNode = fnNode.childForFieldName("name");
  const propName = nameNode?.text.trim();
  if (!propName) return null;

  if (hasAnonymousChild(fnNode, "get")) {
    return { kind: "getter", propName };
  }
  if (hasAnonymousChild(fnNode, "set")) {
    return { kind: "setter", propName };
  }

  const parent = fnNode.parent;
  if (parent && parent.type === "decorated_definition") {
    for (const c of parent.namedChildren) {
      if (!c || !isAttributeOrDecoratorNode(c)) continue;
      const decBody = c.namedChildren[0] ?? null;
      if (!decBody) continue;
      if (IDENT_LEAF_TYPES.has(decBody.type)) {
        const dName = decBody.text.trim();
        if (dName === "property" || dName === "cached_property") {
          return { kind: "getter", propName };
        }
      } else if (MEMBER_NODE_TYPES.has(decBody.type)) {
        const { objectNode, propNode } = getMemberParts(decBody);
        if (propNode?.text.trim() === "setter" && objectNode?.text.trim() === propName) {
          return { kind: "setter", propName };
        }
      }
    }
  }
  return null;
};

const findClassAccessors = (
  enclosingClass: OutlineSyntaxNode | null,
  propName: string,
): { getters: OutlineSyntaxNode[]; setters: OutlineSyntaxNode[] } => {
  const getters: OutlineSyntaxNode[] = [];
  const setters: OutlineSyntaxNode[] = [];
  if (!enclosingClass) return { getters, setters };

  const visit = (n: OutlineSyntaxNode): void => {
    if (n.id !== enclosingClass.id && CLASS_CONTAINER_TYPES.has(n.type)) return;
    if (isFunctionNode(n)) {
      const acc = getAccessorMethodKind(n);
      if (acc && acc.propName === propName) {
        if (acc.kind === "getter") getters.push(n);
        else setters.push(n);
      }
      return;
    }
    for (const c of n.namedChildren) {
      if (c) visit(c);
    }
  };
  visit(enclosingClass);
  return { getters, setters };
};

interface ResolvedContainerTarget {
  readonly targetKind: "local" | "field";
  readonly targetLine: number;
  readonly targetColumn: number;
  readonly targetSymbol: string;
  readonly targetBindingName: string;
  readonly targetMemberName?: string;
  readonly targetEnclosingStartLine: number;
  readonly displayName: string;
}

const computeTargetScopeStartLine = (
  node: OutlineSyntaxNode,
  rootNode: OutlineSyntaxNode,
  scopeTree: ScopeTree | null,
): number => {
  const binding = scopeTree
    ? resolveWithScopeTree(scopeTree, node)
    : resolveLexicalFallback(rootNode, node);
  if (binding) {
    return binding.searchRoot.id === rootNode.id ? 0 : binding.searchRoot.startPosition.row + 1;
  }
  const fnNode = findEnclosingFunction(node);
  if (fnNode) return fnNode.startPosition.row + 1;
  const classNode = findEnclosingClass(node);
  if (classNode) return classNode.startPosition.row + 1;
  return 0;
};

const resolveContainerTarget = (
  exprNode: OutlineSyntaxNode | null,
  rootNode: OutlineSyntaxNode,
  scopeTree: ScopeTree | null,
): ResolvedContainerTarget | null => {
  const expr = unwrapExpr(exprNode);
  if (!expr) return null;
  const recvNames = getEnclosingReceiverNames(expr);
  if (expr.type === "instance_variable") {
    const fieldAcc = extractReceiverFieldAccess(expr, recvNames);
    if (fieldAcc) {
      return {
        targetKind: "field",
        targetLine: fieldAcc.fieldNode.startPosition.row + 1,
        targetColumn: fieldAcc.fieldNode.startPosition.column,
        targetSymbol: `this.${fieldAcc.fieldName}[]`,
        targetBindingName: `this.${fieldAcc.fieldName}`,
        targetMemberName: fieldAcc.fieldName,
        targetEnclosingStartLine: getEnclosingClassStartLine(fieldAcc.fieldNode),
        displayName: `this.${fieldAcc.fieldName}`,
      };
    }
  }
  if (MEMBER_NODE_TYPES.has(expr.type)) {
    const { propNode } = getMemberParts(expr);
    if (propNode) {
      const fieldAcc = extractReceiverFieldAccess(propNode, recvNames);
      if (fieldAcc) {
        return {
          targetKind: "field",
          targetLine: fieldAcc.fieldNode.startPosition.row + 1,
          targetColumn: fieldAcc.fieldNode.startPosition.column,
          targetSymbol: `this.${fieldAcc.fieldName}[]`,
          targetBindingName: `this.${fieldAcc.fieldName}`,
          targetMemberName: fieldAcc.fieldName,
          targetEnclosingStartLine: getEnclosingClassStartLine(fieldAcc.fieldNode),
          displayName: `this.${fieldAcc.fieldName}`,
        };
      }
    }
  }
  if (IDENT_LEAF_TYPES.has(expr.type)) {
    const name = expr.text.trim();
    if (name && IDENT_TEXT_RE.test(name) && !RECEIVER_IDENT_NAMES.has(name)) {
      return {
        targetKind: "local",
        targetLine: expr.startPosition.row + 1,
        targetColumn: expr.startPosition.column,
        targetSymbol: `${name}[]`,
        targetBindingName: name,
        targetEnclosingStartLine: computeTargetScopeStartLine(expr, rootNode, scopeTree),
        displayName: name,
      };
    }
  }
  return null;
};

/* ------------------------------------------------------------------ *
 * Appearance-first role & edge classification                         *
 * ------------------------------------------------------------------ */

const extractObjectPackingKey = (
  occ: OutlineSyntaxNode,
  argNode: OutlineSyntaxNode,
): string | undefined => {
  let cur: OutlineSyntaxNode | null = occ.parent;
  while (cur && cur.id !== argNode.id) {
    if (
      cur.type === "shorthand_property_identifier" ||
      cur.type === "shorthand_field_initializer"
    ) {
      return cur.text.trim();
    }
    if (OBJECT_PAIR_TYPES.has(cur.type)) {
      const valNode =
        cur.childForFieldName("value") ?? cur.namedChildren[cur.namedChildren.length - 1];
      if (valNode && (valNode.id === occ.id || isNodeWithin(occ, valNode))) {
        const keyNode =
          cur.childForFieldName("key") ?? cur.childForFieldName("field") ?? cur.namedChildren[0];
        if (keyNode) {
          const raw = keyNode.text.trim();
          return raw.startsWith('"') || raw.startsWith("'") ? decodeJsStringLiteral(raw) : raw;
        }
      }
    }
    if (CALL_NODE_TYPES.has(cur.type) || isFunctionNode(cur)) break;
    cur = cur.parent;
  }
  if (OBJECT_LITERAL_TYPES.has(argNode.type) && occ.parent?.id === argNode.id) {
    if (
      occ.type === "shorthand_property_identifier" ||
      occ.type === "shorthand_field_initializer"
    ) {
      return occ.text.trim();
    }
  }
  return undefined;
};

/** What may stand between any two nodes: a comment, or Python's `\` before a new line. */
const isTrivia = (node: OutlineSyntaxNode): boolean =>
  node.type.includes("comment") || node.type === "line_continuation";

const lastCodeChild = (block: OutlineSyntaxNode): OutlineSyntaxNode | null =>
  block.namedChildren.findLast((c) => c !== null && !isTrivia(c)) ?? null;

/** Expressions whose value is that of the branch taken. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const BRANCH_VALUE_TYPES: ReadonlySet<string> = new Set(["if_expression", "match_expression"]);

const isRustTailReturn = (exprNode: OutlineSyntaxNode): boolean => {
  // Go's whole body is one list in a block, not a value.
  if (exprNode.type === "statement_list") return false;
  if (exprNode.type.endsWith("_statement")) {
    // Rust wraps a trailing `if` or `match` in a statement all the same.
    const inner = exprNode.type === "expression_statement" ? exprNode.namedChildren[0] : null;
    if (!inner || !BRANCH_VALUE_TYPES.has(inner.type)) return false;
  }
  const parent = exprNode.parent;
  if (!parent || parent.type !== "block" || !parent.parent || !isFunctionNode(parent.parent)) {
    return false;
  }
  if (!hasAnonymousChild(parent, "{")) return false;
  if (lastCodeChild(parent)?.id !== exprNode.id) return false;
  if (ASSIGN_DECL_TYPES.has(exprNode.type) || RETURN_NODE_TYPES.has(exprNode.type)) return false;
  return !exprNode.text.trimEnd().endsWith(";");
};

/** Where each kind of `match` arm keeps its value; what is matched may stand beside the arms. */
const MATCH_ARM_VALUE_FIELDS: Readonly<Record<string, string>> = {
  match_arm: "value",
  match_conditional_expression: "return_expression",
  match_default_expression: "return_expression",
};

/**
 * The expressions `expr` may evaluate to: each branch of an `if`, `match` or
 * ternary, never what picks one. A branch that itself returns gives none.
 */
const possibleValues = (expr: OutlineSyntaxNode): OutlineSyntaxNode[] => {
  const node = unwrapExpr(expr) ?? expr;
  if (RETURN_NODE_TYPES.has(node.type)) return [];
  const code = node.namedChildren.filter((c): c is OutlineSyntaxNode => c !== null && !isTrivia(c));
  // Go wraps even one returned value in a list.
  if (node.type === "expression_list" && code.length === 1) return possibleValues(code[0]!);
  if (node.type === "block" || node.type === "else_clause") {
    const last = code.at(-1);
    return last && !last.text.trimEnd().endsWith(";") ? possibleValues(last) : [];
  }
  if (node.type === "expression_statement") return code[0] ? possibleValues(code[0]) : [];
  if (node.type === "match_expression") {
    return (node.childForFieldName("body") ?? node).namedChildren.flatMap((c) => {
      const field = c ? MATCH_ARM_VALUE_FIELDS[c.type] : undefined;
      const value = field ? c?.childForFieldName(field) : null;
      return value ? possibleValues(value) : [];
    });
  }
  const isIf = node.type === "if_expression";
  if (isIf || TERNARY_NODE_TYPES.has(node.type)) {
    // Python's `a if c else b` names no fields.
    const [first, , third] = node.childForFieldName("condition") ? [] : code;
    const then = node.childForFieldName("consequence") ?? node.childForFieldName("body") ?? first;
    const otherwise = node.childForFieldName("alternative") ?? third;
    if (then && otherwise) return [then, otherwise].flatMap(possibleValues);
    // Without an `else` there is no value.
    if (isIf) return [];
  }
  return [expr];
};

/** Whether `node` is part of what `expr` evaluates to, not of what picks it. */
const suppliesValue = (expr: OutlineSyntaxNode, node: OutlineSyntaxNode): boolean =>
  possibleValues(expr).some((v) => v.id === node.id || isNodeWithin(node, v));

const returnedExpr = (statement: OutlineSyntaxNode): OutlineSyntaxNode | null =>
  statement.childForFieldName("argument") ??
  statement.namedChildren.find((c) => c !== null && !isTrivia(c)) ??
  null;

interface FunctionResult {
  readonly value: OutlineSyntaxNode;
  /** The `return`, or the last expression, it is part of. */
  readonly statement: OutlineSyntaxNode;
  /** Its place among a signature's named results. */
  readonly part?: ValuePart;
}

/** Every expression a function may return, in source order. */
const functionResults = (fnNode: OutlineSyntaxNode): FunctionResult[] => {
  const results: FunctionResult[] = [];
  const push = (expr: OutlineSyntaxNode, statement: OutlineSyntaxNode): void => {
    for (const value of possibleValues(expr)) results.push({ value, statement });
  };

  // Single-expression arrow function (`(x) => wrap(x)`)
  const body = fnNode.type === "arrow_function" ? fnNode.childForFieldName("body") : null;
  if (body && body.type !== "statement_block") {
    push(body, body);
    return results;
  }

  let hasBareReturn = false;
  const visit = (n: OutlineSyntaxNode): void => {
    if (isInNonCodeContext(n)) return;
    if (n.id !== fnNode.id && isFunctionNode(n)) return;
    // The walk goes on inside a result: its branches may hold `return`s of their own.
    if (RETURN_NODE_TYPES.has(n.type)) {
      const expr = returnedExpr(n);
      if (expr) push(expr, n);
      else hasBareReturn = true;
    } else if (isRustTailReturn(n)) {
      push(n, n);
    }
    for (const c of n.namedChildren) {
      if (c) visit(c);
    }
  };
  visit(fnNode);

  // Go's bare `return` returns the results named in the signature.
  const signature = hasBareReturn ? fnNode.childForFieldName("result") : null;
  if (signature?.type === "parameter_list") {
    let index = 0;
    for (const p of signature.namedChildren) {
      const type = p?.childForFieldName("type");
      for (const c of p?.childForFieldName("name") ? p.namedChildren : []) {
        if (c && c.id !== type?.id && IDENT_LEAF_TYPES.has(c.type)) {
          results.push({ value: c, statement: c, part: { index: index++ } });
        }
      }
    }
  }
  return results.toSorted((a, b) => a.value.startIndex - b.value.startIndex);
};

const extractLhsBindings = (lhsNode: OutlineSyntaxNode): ExtractedBinding[] => {
  const out: ExtractedBinding[] = [];
  collectPatternBindings(lhsNode, out);
  return out;
};

const computeStatementRange = (
  occ: OutlineSyntaxNode,
): { readonly startLine: number; readonly endLine: number } => {
  const occStart = occ.startPosition.row + 1;
  const occEnd = Math.max(occStart, nodeEndLine(occ));
  const enclosingFn = findEnclosingFunction(occ);
  const minLine = enclosingFn ? enclosingFn.startPosition.row + 1 : 1;
  const maxLine = enclosingFn
    ? Math.max(minLine, nodeEndLine(enclosingFn))
    : Number.MAX_SAFE_INTEGER;
  const clamp = (start: number, end: number) => ({
    startLine: Math.max(minLine, start),
    endLine: Math.min(maxLine, Math.max(start, end)),
  });

  // Parameter declaration inside parameter list
  let pCheck: OutlineSyntaxNode | null = occ;
  let paramWrapper: OutlineSyntaxNode | null = null;
  let inObjPattern = false;
  while (pCheck) {
    if (OBJECT_PATTERN_TYPES.has(pCheck.type)) inObjPattern = true;
    if (PARAM_WRAPPER_TYPES.has(pCheck.type)) paramWrapper = pCheck;
    if (PARAM_LIST_NODE_TYPES.has(pCheck.type)) {
      if (inObjPattern) {
        return { startLine: occStart, endLine: occEnd };
      }
      const target = paramWrapper ?? occ;
      return {
        startLine: target.startPosition.row + 1,
        endLine: Math.max(target.startPosition.row + 1, nodeEndLine(target)),
      };
    }
    if (isFunctionNode(pCheck) || BLOCK_SCOPE_TYPES.has(pCheck.type)) break;
    pCheck = pCheck.parent;
  }

  let cur: OutlineSyntaxNode | null = occ;
  while (cur) {
    if (enclosingFn && cur.id === enclosingFn.id) break;
    const parent: OutlineSyntaxNode | null = cur.parent;

    // Header/condition child of control-flow container (do NOT expand to the whole if/while body)
    if (
      parent &&
      CONTROL_HEADER_CONTAINER_TYPES.has(parent.type) &&
      !BLOCK_SCOPE_TYPES.has(cur.type) &&
      !STATEMENT_NODE_TYPES.has(cur.type)
    ) {
      const cond = parent.childForFieldName("condition");
      if (!cond || cond.id === cur.id || isNodeWithin(cur, cond)) {
        return clamp(cur.startPosition.row + 1, nodeEndLine(cur));
      }
    }

    if (
      STATEMENT_NODE_TYPES.has(cur.type) ||
      (cur.type.endsWith("_statement") &&
        !BLOCK_SCOPE_TYPES.has(cur.type) &&
        !CONTROL_HEADER_CONTAINER_TYPES.has(cur.type) &&
        cur.type !== "try_statement") ||
      (cur.type === "assignment" &&
        parent !== null &&
        (parent.type === "expression_statement" ||
          BLOCK_SCOPE_TYPES.has(parent.type) ||
          parent.type === "module"))
    ) {
      return clamp(cur.startPosition.row + 1, nodeEndLine(cur));
    }

    if (parent && parent.type === "arrow_function") {
      const body = parent.childForFieldName("body");
      if (body && body.id === cur.id && body.type !== "statement_block") {
        return clamp(cur.startPosition.row + 1, nodeEndLine(cur));
      }
    }

    if (parent && BLOCK_SCOPE_TYPES.has(parent.type)) {
      return clamp(cur.startPosition.row + 1, nodeEndLine(cur));
    }

    cur = parent;
  }

  return clamp(occStart, occEnd);
};

const getOperatorText = (node: OutlineSyntaxNode): string => {
  const opNode =
    node.childForFieldName("operator") ??
    node.children?.find((c) => c !== null && c.isNamed === false);
  return opNode?.text.trim() ?? "";
};

const getConditionChild = (node: OutlineSyntaxNode): OutlineSyntaxNode | null =>
  node.childForFieldName("condition") ??
  (node.type === "conditional_expression" ? (node.namedChildren[1] ?? null) : null);

const isSingleReturnBranch = (branchNode: OutlineSyntaxNode | null): boolean => {
  if (!branchNode) return false;
  if (RETURN_NODE_TYPES.has(branchNode.type)) return true;
  if (BLOCK_SCOPE_TYPES.has(branchNode.type)) {
    const named = branchNode.namedChildren.filter(
      (c): c is OutlineSyntaxNode => c !== null && !isTrivia(c),
    );
    return named.length === 1 && RETURN_NODE_TYPES.has(named[0]!.type);
  }
  return false;
};

type GuardContext =
  | { readonly kind: "block_guard" }
  | { readonly kind: "return_guard"; readonly fnNode: OutlineSyntaxNode | null }
  | { readonly kind: "value_guard"; readonly guardExprNode: OutlineSyntaxNode };

const inspectGuardContext = (effectiveOcc: OutlineSyntaxNode): GuardContext | null => {
  let cur: OutlineSyntaxNode | null = effectiveOcc;
  let sawComparisonOrNegation = false;

  while (cur && cur.parent) {
    const parent: OutlineSyntaxNode = cur.parent;

    if (IF_CONTROL_TYPES.has(parent.type)) {
      const cond = getConditionChild(parent);
      if (cond && (cond.id === cur.id || isNodeWithin(cur, cond))) {
        if (
          parent.type === "if_statement" ||
          parent.type === "elif_clause" ||
          parent.type === "else_if_clause"
        ) {
          const cons = parent.childForFieldName("consequence");
          const alt = parent.childForFieldName("alternative");
          if (isSingleReturnBranch(cons) && (!alt || isSingleReturnBranch(alt))) {
            return { kind: "return_guard", fnNode: findEnclosingFunction(parent) };
          }
        }
        return { kind: "block_guard" };
      }
      break;
    }

    if (TERNARY_NODE_TYPES.has(parent.type)) {
      const cond = getConditionChild(parent);
      if (cond && (cond.id === cur.id || isNodeWithin(cur, cond))) {
        return { kind: "value_guard", guardExprNode: parent };
      }
      break;
    }

    if (COMPARISON_NODE_TYPES.has(parent.type)) {
      sawComparisonOrNegation = true;
      cur = parent;
      continue;
    }

    if (parent.type === "binary_expression" || parent.type === "boolean_operator") {
      const op = getOperatorText(parent);
      if (COMPARISON_OPERATORS.has(op)) {
        sawComparisonOrNegation = true;
        cur = parent;
        continue;
      }
      if (LOGICAL_AND_OPERATORS.has(op)) {
        const left = parent.childForFieldName("left") ?? parent.namedChildren[0];
        if (left && (left.id === cur.id || isNodeWithin(cur, left))) {
          // Walk up to see if this `&&` is inside an `if`/`ternary` condition or directly selects a value
          let up: OutlineSyntaxNode | null = parent.parent;
          let insideIfOrTernaryCond = false;
          while (up && !isFunctionNode(up)) {
            if (IF_CONTROL_TYPES.has(up.type) || TERNARY_NODE_TYPES.has(up.type)) {
              const cond = getConditionChild(up);
              if (cond && (cond.id === parent.id || isNodeWithin(parent, cond))) {
                insideIfOrTernaryCond = true;
              }
              break;
            }
            if (
              CALL_NODE_TYPES.has(up.type) ||
              ASSIGN_DECL_TYPES.has(up.type) ||
              RETURN_NODE_TYPES.has(up.type)
            ) {
              break;
            }
            up = up.parent;
          }
          if (insideIfOrTernaryCond) {
            cur = parent;
            continue;
          }
          return { kind: "value_guard", guardExprNode: parent };
        }
      }
      break;
    }

    if (parent.type === "not_operator") {
      sawComparisonOrNegation = true;
      cur = parent;
      continue;
    }

    if (parent.type === "unary_expression") {
      const op = getOperatorText(parent);
      if (NEGATION_OPERATORS.has(op)) {
        sawComparisonOrNegation = true;
        cur = parent;
        continue;
      }
      break;
    }

    if (
      parent.type === "parenthesized_expression" ||
      parent.type === "non_null_expression" ||
      parent.type === "as_expression" ||
      parent.type === "satisfies_expression"
    ) {
      cur = parent;
      continue;
    }

    if (RETURN_NODE_TYPES.has(parent.type) || parent.type === "arrow_function") {
      if (sawComparisonOrNegation) {
        return {
          kind: "return_guard",
          fnNode: findEnclosingFunction(parent) ?? (isFunctionNode(parent) ? parent : null),
        };
      }
      break;
    }

    if (ASSIGN_DECL_TYPES.has(parent.type)) {
      if (sawComparisonOrNegation) {
        return { kind: "value_guard", guardExprNode: cur };
      }
      break;
    }

    if (CALL_NODE_TYPES.has(parent.type) || parent.type === "jsx_expression") {
      if (sawComparisonOrNegation) {
        return { kind: "value_guard", guardExprNode: cur };
      }
      break;
    }

    break;
  }

  return null;
};

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const LISTED_PATTERN_TYPES: ReadonlySet<string> = new Set([
  "array_pattern",
  "tuple_pattern",
  "list_pattern",
  "pattern_list",
  "expression_list",
  "left_assignment_list",
  "list_literal",
  "tuple_expression",
]);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const LISTED_VALUE_TYPES: ReadonlySet<string> = new Set([
  "array",
  "list",
  "tuple",
  "tuple_expression",
  "array_expression",
  "array_creation_expression",
  "expression_list",
  "argument_list",
]);

interface HeldPart {
  readonly part: ValuePart;
  readonly node: OutlineSyntaxNode;
}

const SPREAD_ARG_RE = /spread|splat|variadic/;

const isSpreadLike = (node: OutlineSyntaxNode): boolean =>
  /spread|splat|^rest_|^remaining_|^base_field/.test(node.type) ||
  // Rust's `rest @ ..`
  (node.type === "captured_pattern" &&
    node.namedChildren.some((c) => c?.type === "remaining_field_pattern"));

/**
 * The items of a list, each with its part. An empty slot (`[, y]`) takes a place too.
 * Items are counted, not commas: Blood also separates them by new lines.
 */
const listedItems = (list: OutlineSyntaxNode): HeldPart[] | null => {
  const items: HeldPart[] = [];
  let index = 0;
  let afterRun = false;
  let isSlotEmpty = true;
  let hasComma = false;
  for (const c of list.children ?? list.namedChildren) {
    if (!c || isTrivia(c)) continue;
    if (c.type === ",") {
      if (isSlotEmpty) index++;
      isSlotEmpty = true;
      hasComma = true;
    }
    // Rust's `[x; 3]` repeats one value.
    else if (c.type === ";") return null;
    // Rust's `(#[allow(unused)] a, b)`. What `#[cfg(…)]` is on may not be there at all.
    else if (c.type === "attribute_item") {
      if (/\bcfg/.test(c.text)) return null;
    } else if (c.isNamed !== false) {
      // PHP's `['k' => $v]` goes by key.
      if (c.children?.some((k) => k?.type === "=>")) return null;
      const isRun = isSpreadLike(c);
      afterRun ||= isRun;
      items.push({
        node: c,
        part: { index, ...(afterRun ? { orLater: true } : {}), ...(isRun ? { isRun } : {}) },
      });
      if (!isRun) index++;
      isSlotEmpty = false;
    }
  }
  // Go wraps even one value in an `expression_list`.
  return !hasComma && /^(?:expression|argument)_list$/.test(list.type) ? null : items;
};

/** The key a field is written with, however it is spelled; null if it can't be read. */
const fieldKey = (field: OutlineSyntaxNode): string | null => {
  const key =
    field.childForFieldName("key") ??
    field.childForFieldName("field") ??
    field.childForFieldName("name") ??
    field.childForFieldName("left") ??
    field.namedChildren[0] ??
    field;
  if (key.type.startsWith("computed")) return null;
  // Rust and Blood write a name that is also a keyword as `r#type`.
  if (key.type.includes("identifier")) return decodeJsStringLiteral(key.text.replace(/^r#/, ""));
  if (key.type !== "number") return decodeJsStringLiteral(key.text);
  const number = normalizeJsNumberLiteral(key.text);
  return Number.isNaN(Number(number)) ? null : number;
};

/** The part of the assigned value that `binding` takes in `pattern`; null for all of it, or unknown. */
const partTaken = (binding: OutlineSyntaxNode, pattern: OutlineSyntaxNode): ValuePart | null => {
  let node = pattern;
  while (node.id !== binding.id) {
    const inner = node.namedChildren.find(
      (c) => c !== null && (c.id === binding.id || isNodeWithin(binding, c)),
    );
    if (!inner) return null;
    if (OBJECT_PATTERN_TYPES.has(node.type)) {
      if (isSpreadLike(inner)) {
        const others = node.namedChildren.filter(
          (c): c is OutlineSyntaxNode => c !== null && c.id !== inner.id && !isTrivia(c),
        );
        return { exceptKeys: others.flatMap((c) => fieldKey(c) ?? []) };
      }
      const key = fieldKey(inner);
      return key === null ? null : { key };
    }
    const items = LISTED_PATTERN_TYPES.has(node.type) ? listedItems(node) : null;
    if (items) return items.find((i) => i.node.id === inner.id)?.part ?? null;
    // `Pair(x, y)` holds what `Pair` does, which isn't a list of its own.
    if (node.type === "tuple_struct_pattern" && node.namedChildren.length > 2) return null;
    node = inner;
  }
  return null;
};

/** The value of an entry of a dictionary. Ruby's `{a:}` is `{a: a}`. */
const entryValue = (pair: OutlineSyntaxNode): OutlineSyntaxNode =>
  pair.childForFieldName("value") ?? pair.childForFieldName("key") ?? pair;

/** The key of an entry of a dictionary, or of Ruby's `f(key: value)`; null if it can't be read. */
const dictKey = (pair: OutlineSyntaxNode): string | null => {
  const key = pair.childForFieldName("key");
  // Python's `{key: value}` takes the key from a variable.
  if (!key || !/string|symbol/.test(key.type)) return null;
  if (key.namedChildren.some((c) => c?.type === "interpolation")) return null;
  // Ruby's `"b" => x` isn't `b: x`.
  if (key.type === "string" && pair.children?.some((c) => c?.type === "=>")) return null;
  return decodeJsStringLiteral(key.text.trim().replace(/^:/, "").replace(/:$/, ""));
};

/** The parts of a value written as a list or as an object, else null. */
const partsOfValue = (value: OutlineSyntaxNode): HeldPart[] | null => {
  const node = unwrapExpr(value) ?? value;
  if (LISTED_VALUE_TYPES.has(node.type)) return listedItems(node);
  const isStruct = node.type === "struct_expression";
  const fields = isStruct
    ? node.namedChildren.find((c) => c?.type === "field_initializer_list")
    : node.type === "object"
      ? node
      : null;
  if (!fields) return null;
  const parts: HeldPart[] = [];
  // Fields replace what a spread before them gives. `..base` comes last, and gives only the rest.
  const keysOver: string[] = [];
  for (const f of isStruct ? fields.namedChildren : fields.namedChildren.toReversed()) {
    if (!f || isTrivia(f)) continue;
    const key = isSpreadLike(f) ? null : fieldKey(f);
    if (key === null) {
      parts.push({ node: f, part: { exceptKeys: [...keysOver] } });
    } else {
      const isPair = OBJECT_PAIR_TYPES.has(f.type);
      const held = isPair ? (f.childForFieldName("value") ?? f.namedChildren.at(-1) ?? f) : f;
      parts.push({ node: held, part: { key } });
      keysOver.push(key);
    }
  }
  return isStruct ? parts : parts.toReversed();
};

/** The part of `value` that `node` is written in, if `value` is written part by part. */
const partHolding = (value: OutlineSyntaxNode, node: OutlineSyntaxNode): HeldPart | null => {
  for (const v of possibleValues(value)) {
    if (v.id !== node.id && !isNodeWithin(node, v)) continue;
    const held = partsOfValue(v)?.find((p) => p.node.id === node.id || isNodeWithin(node, p.node));
    if (held) return held;
  }
  return null;
};

/** What reaches `part` of a value written part by part, else null. */
const sourcesOfPart = (value: OutlineSyntaxNode, part: ValuePart): HeldPart[] | null => {
  const values = possibleValues(value).map(partsOfValue);
  // A branch that isn't written part by part (`c ? [a, b] : f()`) needs the whole.
  if (values.length === 0 || values.some((v) => v === null)) return null;
  return values.flatMap((v) => v ?? []).filter((h) => partsMeet(h.part, part));
};

/** Whether what is held at one part can reach what takes the other. Unknown parts always can. */
export const partsMeet = (
  held: ValuePart | null | undefined,
  taken: ValuePart | null | undefined,
): boolean => {
  if (!held || !taken) return true;
  if ("index" in held && "index" in taken) {
    return (
      held.index === taken.index ||
      (held.orLater === true && taken.index > held.index) ||
      (taken.orLater === true && held.index > taken.index)
    );
  }
  if ("key" in held && "key" in taken) return held.key === taken.key;
  if ("key" in held && "exceptKeys" in taken) return !taken.exceptKeys.includes(held.key);
  if ("exceptKeys" in held && "key" in taken) return !held.exceptKeys.includes(taken.key);
  return true;
};

/**
 * What happens to an item between the part it is held in and the part that takes it:
 * `x` in `[x] = [a]` gets just what was written there, in `[...x] = [a]` it gets a list
 * around it, and in `[x] = [...items]` it is an item out of one. Null when the parts
 * don't tell.
 */
export const partTransfer = (
  held: ValuePart | null | undefined,
  taken: ValuePart | null | undefined,
): "same" | "packed" | "unpacked" | null => {
  if (!held || !taken) return null;
  if ("key" in held && "key" in taken) return "same";
  if (!("index" in held && "index" in taken)) return null;
  if (taken.isRun) return "packed";
  return held.isRun ? "unpacked" : "same";
};

/** Whether `node`, written in `part`, is an item of a list there, or in another of `types`. */
const isListedWithin = (
  node: OutlineSyntaxNode,
  part: OutlineSyntaxNode,
  types = ARRAY_LITERAL_TYPES,
): boolean => {
  for (let cur: OutlineSyntaxNode | null = node; cur && cur.id !== part.id; cur = cur.parent) {
    if (cur.parent && types.has(cur.parent.type)) return true;
  }
  return false;
};

/** Ruby passes a block (`&b`) aside from all other arguments. */
const BLOCK_KEY = "&";

// oxlint-disable-next-line purr/no-adhoc-state -- constant: static AST node type set
const DICT_LITERAL_TYPES: ReadonlySet<string> = new Set(["dictionary", "hash"]);

/** The spread that an argument is, and what it spreads. PHP wraps each argument, a spread one too. */
const spreadOf = (
  arg: OutlineSyntaxNode,
): { isDict: boolean; value: OutlineSyntaxNode | null } | null => {
  const { type, namedChildren } = arg.type === "argument" ? (arg.namedChildren[0] ?? arg) : arg;
  if (!SPREAD_ARG_RE.test(type)) return null;
  const value = namedChildren.find((c) => c !== null && !isTrivia(c)) ?? null;
  return { isDict: /dictionary|hash/.test(type), value: unwrapExpr(value) };
};

/** A value passed by name. The key is null if it can't be read, or for all of a spread. */
interface NamedEntry {
  readonly node: OutlineSyntaxNode;
  readonly key: string | null;
  readonly isSpread: boolean;
}

/** What `key: value` or `**dict` passes, in order: the entries by themselves if they are written out. */
const namedEntries = (arg: OutlineSyntaxNode): NamedEntry[] => {
  const spread = spreadOf(arg);
  if (!spread) return [{ node: entryValue(arg), key: dictKey(arg), isSpread: false }];
  const { value } = spread;
  if (!value || !DICT_LITERAL_TYPES.has(value.type)) {
    return [{ node: arg, key: null, isSpread: true }];
  }
  return value.namedChildren.flatMap((c) => (c && !isTrivia(c) ? namedEntries(c) : []));
};

/**
 * The values that a call passes, each with its place or its name. What is written out in
 * a spread is passed by itself: `f(...[a, b])` is `f(a, b)`, `f(**{"k": v})` is `f(k=v)`.
 */
const passedArguments = (call: CallParts): HeldPart[] => {
  let index = 0;
  let named = 0;
  let afterRun = false;
  const passedByPlace = (node: OutlineSyntaxNode, isFromSpread: boolean): HeldPart[] => {
    const spread = spreadOf(node);
    const list = spread?.value;
    const items = list && LISTED_VALUE_TYPES.has(list.type) ? listedItems(list) : null;
    if (items) {
      let next = 0;
      return items.flatMap(({ node: item, part }) => {
        if ("index" in part) {
          // An empty slot (`[, a]`) takes a place too.
          index += part.index - next;
          next = part.isRun ? part.index : part.index + 1;
        }
        return passedByPlace(item, true);
      });
    }
    const isRun = spread !== null;
    afterRun ||= isRun;
    // A named argument takes a place in C#'s `f(a: 1, x)`, but none in Python's `f(b=1, *rest)`.
    const before = isRun || isFromSpread ? 0 : named;
    const part = {
      index: index + before,
      ...(afterRun ? { orLater: true } : {}),
      ...(isRun ? { isRun } : {}),
    };
    if (!isRun) index++;
    return [{ node, part }];
  };
  const passed = call.argNodes.flatMap((arg): (HeldPart | (NamedEntry & { arg: typeof arg }))[] => {
    if (arg.type === "block_argument") return [{ node: arg, part: { key: BLOCK_KEY } }];
    if (arg.type === "pair" || spreadOf(arg)?.isDict) {
      return namedEntries(arg).map((entry) => ({ ...entry, arg }));
    }
    const { keywordName: key, valueNode: node } = extractKeywordArgParts(arg);
    if (key === undefined) return passedByPlace(arg, false);
    named++;
    return [{ node, key, isSpread: false, arg }];
  });
  // Later entries replace earlier ones, so they are read from the last one on.
  const keysOver: string[] = [];
  const held = passed.toReversed().flatMap((p): HeldPart[] => {
    if ("part" in p) return [p];
    const { node, key, isSpread, arg } = p;
    if (key !== null) {
      if (keysOver.includes(key)) return [];
      keysOver.push(key);
      return [{ node, part: { key } }];
    }
    // Python refuses a name that two arguments give, whatever their order.
    const refused =
      arg.type === "dictionary_splat"
        ? passed.flatMap((o) => ("part" in o || o.arg === arg ? [] : (o.key ?? [])))
        : [];
    const exceptKeys = [BLOCK_KEY, ...keysOver, ...refused];
    return [{ node, part: { exceptKeys, ...(isSpread ? {} : { isOne: true }) } }];
  });
  return held.toReversed();
};

/** The name that a named argument reaches the receiver by, if any: not before Python's `/`. */
const receiverKey = (fnNode: OutlineSyntaxNode): string | undefined =>
  fnNode
    .childForFieldName("parameters")
    ?.namedChildren.some((c) => c?.type === "positional_separator")
    ? undefined
    : declaredReceiver(fnNode)?.text.trim();

/** The arguments that each parameter takes, whatever their number and names. */
const parameterTakes = (
  fnNode: OutlineSyntaxNode,
  params: readonly ExtractedParam[],
): ValuePart[][] => {
  const nameOf = (p: ExtractedParam): string | undefined =>
    p.rawNode.type === "block_parameter"
      ? BLOCK_KEY
      : p.isObjectPattern || p.isRest || p.isPositionalOnly
        ? undefined
        : p.bindings[0]?.name.replace(/^\$/, "");
  const hasPlace = (p: ExtractedParam): boolean =>
    !p.isKeywordOnly && !p.isDictRest && p.rawNode.type !== "block_parameter";
  const rest = params.findIndex((p) => p.isRest && !p.isDictRest);
  return params.map((p, i): ValuePart[] => {
    if (p.isDictRest) {
      const names = [receiverKey(fnNode), ...params.map(nameOf)];
      return [{ exceptKeys: [BLOCK_KEY, ...names.filter((k) => k !== undefined)] }];
    }
    const name = nameOf(p);
    const named = name ? [{ key: name }] : [];
    if (!hasPlace(p)) return named;
    if (rest === -1 || i < rest) return [{ index: i }, ...named];
    // Ruby's parameters after a rest one take the last arguments.
    const leaves = params.slice(i + 1).filter(hasPlace).length;
    return i === rest
      ? [{ index: i, orLater: true, isRun: true, ...(leaves ? { leaves } : {}) }]
      : [{ index: i - 1, orLater: true, leaves }, ...named];
  });
};

/** What a parameter takes of a call that also passes the receiver, before all others. */
export const afterReceiver = (takes: readonly ValuePart[]): ValuePart[] =>
  takes.map((t) => ("index" in t ? { ...t, index: t.index + 1 } : t));

/** What is left of `takes` for a named argument, or one entry of `**named`, called `name`. */
export const takenByName = (takes: readonly ValuePart[], name: string): ValuePart[] =>
  takes.flatMap((t): ValuePart[] => {
    if ("index" in t) return [t];
    return partsMeet({ key: name }, t) ? [{ key: name }] : [];
  });

/** Whether it is a single item that may have any key. */
export const isOneOfAny = (part: ValuePart): boolean => "exceptKeys" in part && part.isOne === true;

/**
 * Where in `args` are the arguments that may reach a parameter which takes `takes`, and
 * how. `isSure` is false if another may reach it instead, or this one another parameter.
 */
export const argumentsTaken = (
  args: readonly ValuePart[],
  takes: readonly ValuePart[],
): { arg: number; taken: ValuePart; isSure: boolean }[] => {
  const placed = args.filter((a) => "index" in a);
  const hasRun = placed.some((a) => a.isRun);
  const reaching = args.flatMap((held, arg) => {
    // An argument with a name doesn't go by its place, and one without can't go by a name.
    const taken = takes.find((t) => "index" in t === "index" in held && partsMeet(held, t));
    if (!taken) return [];
    if ("index" in held && "index" in taken && taken.leaves !== undefined && !hasRun) {
      const left = placed.length - 1 - held.index;
      if (taken.isRun ? left < taken.leaves : left !== taken.leaves) return [];
    }
    return [{ arg, held, taken }];
  });
  if (!takes.some((t) => "exceptKeys" in t || ("index" in t && t.isRun))) {
    // It takes only one. What has a fixed place or a name comes before what a spread may hold.
    const byPlace = reaching.filter(({ held }) => "index" in held && !held.orLater);
    const byName = reaching.some(({ held }) => "key" in held)
      ? reaching.filter(({ held }) => !("index" in held))
      : reaching;
    const possible = byPlace.length > 0 ? byPlace : byName;
    return possible.map(({ arg, held, taken }) => ({
      arg,
      taken,
      isSure: possible.length === 1 && !isOneOfAny(held),
    }));
  }
  return reaching.map(({ arg, held, taken }) => {
    if (!("index" in held && "index" in taken)) return { arg, taken, isSure: !isOneOfAny(held) };
    const isSure =
      taken.leaves !== undefined
        ? !hasRun
        : !held.orLater ||
          // It takes all from its place on, and a spread fills all when nothing follows.
          taken.index <= held.index ||
          (held.isRun === true && placed.at(-1) === held && placed.at(-2)?.orLater !== true);
    return { arg, taken, isSure };
  });
};

/** Whether `call` gives all of `value`, so that a pattern takes the call's result apart. */
const isWholeValue = (value: OutlineSyntaxNode, calleeIdent: OutlineSyntaxNode): boolean =>
  possibleValues(value).some((v) => {
    const awaited = v.type === "await" ? v.namedChildren[0] : v;
    const node = unwrapExpr(awaited ?? v);
    return (
      node !== null &&
      CALL_NODE_TYPES.has(node.type) &&
      extractCalleeParts(node)?.calleeIdentNode.id === calleeIdent.id
    );
  });

const assignedPattern = (assign: OutlineSyntaxNode): OutlineSyntaxNode | null =>
  assign.childForFieldName("name") ??
  assign.childForFieldName("pattern") ??
  assign.childForFieldName("left") ??
  assign.childForFieldName("declarator");

const findCallReturnToContext = (
  callNode: OutlineSyntaxNode,
  occLine: number,
  occCol: number,
  calleeName: string,
): FlowRawEdge["callReturnTo"] => {
  let cur: OutlineSyntaxNode | null = callNode;
  while (cur && cur.parent) {
    const parent: OutlineSyntaxNode = cur.parent;
    if (CALL_NODE_TYPES.has(parent.type)) {
      const outerParts = extractCalleeParts(parent);
      if (outerParts && outerParts.argsContainer && isNodeWithin(cur, outerParts.argsContainer)) {
        return {
          line: occLine,
          column: occCol,
          calleeName,
          outerSymbol: outerParts.calleeName,
        };
      }
      if (
        outerParts &&
        outerParts.receiverNode &&
        isNodeWithin(callNode, outerParts.receiverNode) &&
        PROMISE_THEN_METHODS.has(outerParts.calleeName)
      ) {
        const cb = outerParts.argNodes[0];
        if (cb && isFunctionNode(cb)) {
          const cbBinding = extractFunctionParams(cb)[0]?.bindings[0];
          if (cbBinding) {
            return {
              line: cbBinding.node.startPosition.row + 1,
              column: cbBinding.node.startPosition.column,
              calleeName,
              outerSymbol: cbBinding.name,
            };
          }
        }
      }
      return { line: occLine, column: occCol, calleeName };
    }
    if (ASSIGN_DECL_TYPES.has(parent.type)) {
      const lhs = assignedPattern(parent);
      const rhs =
        parent.childForFieldName("value") ??
        parent.childForFieldName("right") ??
        parent.namedChildren[parent.namedChildren.length - 1];
      if (lhs && rhs && (rhs.id === cur.id || isNodeWithin(cur, rhs))) {
        const held = partHolding(rhs, callNode);
        const lb = extractLhsBindings(lhs).find((b) =>
          partsMeet(held?.part, partTaken(b.node, lhs)),
        );
        if (lb) {
          return {
            line: lb.node.startPosition.row + 1,
            column: lb.node.startPosition.column,
            calleeName,
            outerSymbol: lb.name,
          };
        }
      }
      return { line: occLine, column: occCol, calleeName };
    }
    if (RETURN_NODE_TYPES.has(parent.type) || isFunctionNode(parent)) {
      return { line: occLine, column: occCol, calleeName };
    }
    if (BLOCK_SCOPE_TYPES.has(parent.type) || STATEMENT_NODE_TYPES.has(parent.type)) {
      return { line: occLine, column: occCol, calleeName };
    }
    cur = parent;
  }
  return { line: occLine, column: occCol, calleeName };
};

const getEnclosingClassStartLine = (node: OutlineSyntaxNode): number => {
  const cls = findEnclosingClass(node);
  return cls ? cls.startPosition.row + 1 : 0;
};

const buildReturnOriginForFn = (fnNode: OutlineSyntaxNode | null): FlowReturnOrigin | undefined => {
  if (!fnNode) return undefined;
  const fnInfo = getFunctionNameAndKind(fnNode);
  if (fnInfo.name === "<anonymous>") return undefined;
  return {
    fnName: fnInfo.name,
    fnLine: fnNode.startPosition.row + 1,
    fnColumn: (fnInfo.nameNode ?? fnNode).startPosition.column,
    isMethod: fnInfo.isMethod,
    ...(fnInfo.className ? { className: fnInfo.className } : {}),
  };
};

const unwrapMemberTargetForMemberTrace = (
  occ: OutlineSyntaxNode,
  trackedMemberName: string | undefined,
): {
  readonly effectiveOcc: OutlineSyntaxNode;
  readonly effectiveMemberName: string | undefined;
  readonly skipped: boolean;
} => {
  if (!trackedMemberName) {
    return { effectiveOcc: occ, effectiveMemberName: undefined, skipped: false };
  }
  let unwrappedChild = occ;
  while (
    unwrappedChild.parent &&
    (unwrappedChild.parent.type === "parenthesized_expression" ||
      unwrappedChild.parent.type === "as_expression" ||
      unwrappedChild.parent.type === "satisfies_expression" ||
      unwrappedChild.parent.type === "type_assertion" ||
      unwrappedChild.parent.type === "non_null_expression")
  ) {
    unwrappedChild = unwrappedChild.parent;
  }
  const p = unwrappedChild.parent;
  if (p && MEMBER_NODE_TYPES.has(p.type)) {
    const { objectNode, propNode } = getMemberParts(p);
    if (
      objectNode &&
      (objectNode.id === unwrappedChild.id || isNodeWithin(unwrappedChild, objectNode))
    ) {
      const accessedProp = propNode?.text.trim();
      if (accessedProp !== trackedMemberName) {
        return { effectiveOcc: occ, effectiveMemberName: trackedMemberName, skipped: true };
      }
      return { effectiveOcc: p, effectiveMemberName: undefined, skipped: false };
    }
  } else if (
    p &&
    (p.type === "subscript_expression" ||
      p.type === "subscript" ||
      p.type === "element_access_expression" ||
      p.type === "index_expression")
  ) {
    const objNode =
      p.childForFieldName("object") ??
      p.childForFieldName("value") ??
      p.childForFieldName("operand") ??
      p.namedChildren[0];
    const idxNode =
      p.childForFieldName("index") ?? p.childForFieldName("subscript") ?? p.namedChildren[1];
    if (objNode && (objNode.id === unwrappedChild.id || isNodeWithin(unwrappedChild, objNode))) {
      const rawIdx = idxNode?.text.trim() ?? "";
      if (rawIdx.startsWith('"') || rawIdx.startsWith("'")) {
        const decodedIdx = decodeJsStringLiteral(rawIdx);
        if (decodedIdx !== trackedMemberName) {
          return { effectiveOcc: occ, effectiveMemberName: trackedMemberName, skipped: true };
        }
        return { effectiveOcc: p, effectiveMemberName: undefined, skipped: false };
      }
    }
  }
  return { effectiveOcc: occ, effectiveMemberName: trackedMemberName, skipped: false };
};

const findAssignedMappingTargetForCallback = (
  fnNode: OutlineSyntaxNode,
): ExtractedBinding[] | null => {
  let cur: OutlineSyntaxNode | null = fnNode.parent;
  let iterCall: OutlineSyntaxNode | null = null;
  while (cur) {
    if (CALL_NODE_TYPES.has(cur.type)) {
      const parts = extractCalleeParts(cur);
      if (
        parts &&
        (ITERATION_CALLBACK_METHODS.has(parts.calleeName) ||
          REDUCE_CALLBACK_METHODS.has(parts.calleeName)) &&
        ((parts.argNodes[0] &&
          (parts.argNodes[0].id === fnNode.id || isNodeWithin(fnNode, parts.argNodes[0]))) ||
          isRubyClosureBlock(fnNode))
      ) {
        iterCall = cur;
      }
      break;
    }
    if (
      cur.type === "arguments" ||
      cur.type === "argument_list" ||
      cur.type === "value_arguments" ||
      cur.type === "parenthesized_expression"
    ) {
      cur = cur.parent;
      continue;
    }
    break;
  }
  if (!iterCall) return null;

  let up: OutlineSyntaxNode | null = iterCall;
  while (up && up.parent) {
    const p: OutlineSyntaxNode = up.parent;
    if (ASSIGN_DECL_TYPES.has(p.type)) {
      const rhs =
        p.childForFieldName("value") ??
        p.childForFieldName("right") ??
        p.namedChildren[p.namedChildren.length - 1];
      const lhs =
        p.childForFieldName("name") ??
        p.childForFieldName("pattern") ??
        p.childForFieldName("left") ??
        p.childForFieldName("declarator");
      if (rhs && lhs && (rhs.id === up.id || isNodeWithin(up, rhs))) {
        const lbs = extractLhsBindings(lhs);
        return lbs.length > 0 ? lbs : null;
      }
      return null;
    }
    if (
      MEMBER_NODE_TYPES.has(p.type) ||
      CALL_NODE_TYPES.has(p.type) ||
      EXTRA_UNWRAP_TYPES.has(p.type) ||
      p.type === "parenthesized_expression"
    ) {
      up = p;
      continue;
    }
    break;
  }
  return null;
};

const emitDownwardFlowFromStart = (
  startNode: OutlineSyntaxNode,
  occ: OutlineSyntaxNode,
  trackedName: string,
  effectiveMemberName: string | undefined,
  rootNode: OutlineSyntaxNode,
  scopeTree: ScopeTree | null,
  lines: readonly string[],
  focusLine: number,
  focusCol: number,
  options: {
    readonly forceControls: boolean;
    readonly defaultRole: RabbitHoleAppearanceRole;
    readonly isElementCarrier?: boolean;
  },
  edges: FlowRawEdge[],
): RabbitHoleAppearanceRole => {
  const occLine = startNode.startPosition.row + 1;
  const occCol = startNode.startPosition.column;
  let inTemplate = false;
  let inExpression = false;
  let inSpread = false;
  let inArrayLiteral = false;
  let packingIntoCollection = false;
  let carrier = Boolean(options.isElementCarrier);
  const startedAsCarrier = Boolean(options.isElementCarrier);

  const isSpreadCtx = (): boolean => inSpread;
  const isDerivedCtx = (): boolean => inTemplate || inExpression;
  const qualifierForCtx = (): string | undefined => {
    if (options.forceControls) return "controls value";
    if (inSpread) return effectiveMemberName ? `carries .${effectiveMemberName}` : "spread";
    if (inTemplate) return "in template";
    if (inExpression) return "in expression";
    return undefined;
  };
  const roleForCall = (): RabbitHoleAppearanceRole => {
    if (options.forceControls) return "guard";
    if (isSpreadCtx()) return "spread";
    if (isDerivedCtx()) return "derived";
    return "arg";
  };

  const emitReturnBehavior = (
    fnNodeForRet: OutlineSyntaxNode | null,
    returnedValue: OutlineSyntaxNode,
  ): void => {
    if (fnNodeForRet) {
      const mappedTargets = findAssignedMappingTargetForCallback(fnNodeForRet);
      if (mappedTargets && mappedTargets.length > 0) {
        for (const lb of mappedTargets) {
          const lbLine = lb.node.startPosition.row + 1;
          const lbCol = lb.node.startPosition.column;
          edges.push({
            kind: options.forceControls ? "controls" : "element",
            direction: "down",
            label: `→ ${lb.name}[]`,
            confidence: "exact",
            targetKind: "local",
            targetLine: lbLine,
            targetColumn: lbCol,
            targetSymbol: `${lb.name}[]`,
            targetBindingName: lb.name,
            targetElementCarrier: true,
            targetEnclosingStartLine: computeTargetScopeStartLine(lb.node, rootNode, scopeTree),
            transferLabel: `mapped into ${lb.name}[]`,
          });
        }
        return;
      }

      const acc = getAccessorMethodKind(fnNodeForRet);
      if (acc && acc.kind === "getter") {
        const enclosingClass = findEnclosingClass(fnNodeForRet);
        const goRecv = getGoReceiverInfo(fnNodeForRet);
        const accesses = findAllClassFieldAccesses(
          rootNode,
          enclosingClass,
          goRecv.receiverType,
          acc.propName,
        );
        const reads = accesses.filter((a) => !a.access.isWrite);
        if (reads.length > 0) {
          const firstTarget = reads[0]!.access;
          edges.push({
            kind: options.forceControls ? "controls" : "field",
            direction: "down",
            label: `→ this.${acc.propName}`,
            confidence: "exact",
            targetKind: "field",
            targetLine: firstTarget.fieldNode.startPosition.row + 1,
            targetColumn: firstTarget.fieldNode.startPosition.column,
            targetSymbol: `this.${acc.propName}`,
            targetBindingName: `this.${acc.propName}`,
            targetMemberName: acc.propName,
            targetEnclosingStartLine: getEnclosingClassStartLine(firstTarget.fieldNode),
            transferLabel: `from get ${acc.propName}()`,
          });
        }
      }
    }

    const retOrigin = buildReturnOriginForFn(fnNodeForRet);
    const held = options.forceControls ? null : partHolding(returnedValue, startNode);
    const qualifier = options.forceControls
      ? "controls return"
      : inTemplate
        ? "in template"
        : inExpression
          ? "in expression"
          : undefined;
    edges.push({
      kind: options.forceControls ? "controls" : "return",
      direction: "down",
      label: "↩ return",
      ...(qualifier ? { qualifier } : {}),
      confidence: "exact",
      targetKind: "return_out",
      ...(carrier || inArrayLiteral ? { targetElementCarrier: true } : {}),
      ...(retOrigin ? { returnOrigin: retOrigin } : {}),
      ...(held
        ? {
            resultPart: held.part,
            resultPartIsCarrier: carrier || isListedWithin(startNode, held.node),
          }
        : {}),
    });
  };

  let cur: OutlineSyntaxNode | null = startNode;
  let prevCur: OutlineSyntaxNode = startNode;
  while (cur && cur.parent) {
    const parent: OutlineSyntaxNode = cur.parent;

    if (INTERPOLATION_CONTAINER_TYPES.has(parent.type) || parent.type === "template_string") {
      inTemplate = true;
    } else if (SPREAD_NODE_TYPES.has(parent.type)) {
      inSpread = true;
    } else if (
      ARRAY_LITERAL_TYPES.has(parent.type) ||
      (parent.type === "token_tree" &&
        parent.parent?.type === "macro_invocation" &&
        parent.parent.namedChildren[0]?.text.trim() === "vec")
    ) {
      inArrayLiteral = true;
    } else if (SUBSCRIPT_NODE_TYPES.has(parent.type)) {
      const objNode =
        parent.childForFieldName("object") ??
        parent.childForFieldName("value") ??
        parent.childForFieldName("operand") ??
        parent.namedChildren[0];
      if (
        carrier &&
        objNode &&
        (objNode.id === cur.id || isNodeWithin(cur, objNode)) &&
        !isAssignmentLhs(parent).isWrite
      ) {
        carrier = false;
      } else {
        inExpression = true;
      }
    } else if (
      EXPRESSION_WRAP_TYPES.has(parent.type) ||
      TERNARY_NODE_TYPES.has(parent.type) ||
      COMPARISON_NODE_TYPES.has(parent.type)
    ) {
      inExpression = true;
    }

    // For-each / range loops (`for (const item of items)`, `for _, item := range items`, etc.)
    if (carrier && (FOR_LOOP_NODE_TYPES.has(parent.type) || parent.type === "range_clause")) {
      const loopInfo = extractForLoopInfo(parent);
      if (
        loopInfo &&
        (cur.id === loopInfo.rhs.id || isNodeWithin(cur, loopInfo.rhs)) &&
        loopInfo.valueBinding
      ) {
        const vb = loopInfo.valueBinding;
        edges.push({
          kind: options.forceControls ? "controls" : "element",
          direction: "down",
          label: `→ each ${vb.name}`,
          confidence: "exact",
          targetKind: "local",
          targetLine: vb.node.startPosition.row + 1,
          targetColumn: vb.node.startPosition.column,
          targetSymbol: vb.name,
          targetBindingName: vb.name,
          targetElementCarrier: false,
          targetEnclosingStartLine: computeTargetScopeStartLine(vb.node, rootNode, scopeTree),
          transferLabel: `element of ${trackedName}[]`,
        });
        return "read";
      }
    }

    // 0. JSX attribute prop (`<Card label={val} />` or `<Card {...params} />`)
    if (parent.type === "jsx_opening_element" || parent.type === "jsx_self_closing_element") {
      const tagNode = parent.childForFieldName("name") ?? parent.namedChildren[0] ?? null;
      const attrNode =
        parent.namedChildren.find(
          (c) =>
            c !== null &&
            (c.type === "jsx_attribute" ||
              c.type === "jsx_spread_attribute" ||
              (c.type === "jsx_expression" &&
                c.namedChildren.some((ch) => ch !== null && SPREAD_NODE_TYPES.has(ch.type)))) &&
            (c.id === startNode.id || isNodeWithin(startNode, c)),
        ) ?? null;
      if (tagNode && attrNode) {
        const isSpread =
          attrNode.type === "jsx_spread_attribute" ||
          (attrNode.type === "jsx_expression" &&
            attrNode.namedChildren.some((ch) => ch !== null && SPREAD_NODE_TYPES.has(ch.type)));
        if (isSpread) inSpread = true;
        const propName = isSpread ? effectiveMemberName : attrNode.namedChildren[0]?.text.trim();
        let tagIdentNode: OutlineSyntaxNode = tagNode;
        if (MEMBER_NODE_TYPES.has(tagNode.type)) {
          const { propNode } = getMemberParts(tagNode);
          if (propNode) tagIdentNode = propNode;
        }
        const tagName = tagIdentNode.text.trim();
        if (propName && tagName && /^[A-Z_$]/.test(tagName)) {
          const qualifier = qualifierForCtx();
          edges.push({
            kind: options.forceControls ? "controls" : "call",
            direction: "down",
            label: `→ <${tagName}> · ${propName}`,
            ...(qualifier ? { qualifier } : {}),
            confidence: "exact",
            targetKind: "call",
            calleeLine: tagIdentNode.startPosition.row + 1,
            calleeColumn: tagIdentNode.startPosition.column,
            calleeName: tagName,
            argIndex: 0,
            memberName: propName,
            ...(carrier || inArrayLiteral ? { targetElementCarrier: true } : {}),
            callReturnTo: findCallReturnToContext(parent, occLine, occCol, tagName),
          });
        }
        return roleForCall();
      }
    }

    // 1. Call argument or receiver: `callee(..., arg, ...)` / `obj.method(...)`
    if (CALL_NODE_TYPES.has(parent.type)) {
      const parts = extractCalleeParts(parent);
      const argProbe = parts?.argsContainer && cur.id === parts.argsContainer.id ? prevCur : cur;
      if (
        parts &&
        parts.argsContainer &&
        (argProbe.id === parts.argsContainer.id || isNodeWithin(argProbe, parts.argsContainer))
      ) {
        // Transparent wrappers (`Ok(x)`, `Some(x)`, `Promise.resolve(x)`) pass value straight through
        if (unwrapTransparentCall(parent)) {
          prevCur = cur;
          cur = parent;
          continue;
        }
        const argIdx = parts.argNodes.findIndex(
          (a) => a.id === argProbe.id || isNodeWithin(argProbe, a),
        );
        if (argIdx !== -1) {
          // Go `append(list, x)`
          if (!parts.isMethodCall && parts.calleeName === "append" && parts.argNodes.length >= 2) {
            if (!carrier && argIdx >= 1) {
              packingIntoCollection = true;
              const enclosingAssign =
                parent.parent &&
                (ASSIGN_DECL_TYPES.has(parent.parent.type) ||
                  ((parent.parent.type === "expression_list" ||
                    parent.parent.type === "pattern_list") &&
                    parent.parent.parent &&
                    ASSIGN_DECL_TYPES.has(parent.parent.parent.type)));
              if (!enclosingAssign) {
                const target = resolveContainerTarget(parts.argNodes[0]!, rootNode, scopeTree);
                if (target) {
                  edges.push({
                    kind: options.forceControls ? "controls" : "element",
                    direction: "down",
                    label: `→ ${target.displayName}[]`,
                    confidence: "exact",
                    targetKind: target.targetKind,
                    targetLine: target.targetLine,
                    targetColumn: target.targetColumn,
                    targetSymbol: target.targetSymbol,
                    targetBindingName: target.targetBindingName,
                    ...(target.targetMemberName
                      ? { targetMemberName: target.targetMemberName }
                      : {}),
                    targetElementCarrier: true,
                    targetEnclosingStartLine: target.targetEnclosingStartLine,
                    transferLabel: `added to ${target.displayName}[]`,
                  });
                  return roleForCall();
                }
              }
              prevCur = cur;
              cur = parent;
              continue;
            }
            if (carrier && argIdx === 0) {
              prevCur = cur;
              cur = parent;
              continue;
            }
          }

          // Mutating container write calls (`list.push(x)`, `list.insert(i, x)`, `map.set(k, x)`)
          const isKeyedMutator =
            !carrier &&
            parts.isMethodCall &&
            CONTAINER_KEYED_MUTATORS.has(parts.calleeName) &&
            parts.argNodes.length >= 2 &&
            argIdx === 1;
          const isPushMutator =
            !carrier &&
            parts.isMethodCall &&
            CONTAINER_PUSH_METHODS.has(parts.calleeName) &&
            (!CONTAINER_KEYED_MUTATORS.has(parts.calleeName) || parts.argNodes.length === 1);
          if ((isKeyedMutator || isPushMutator) && parts.receiverNode) {
            const target = resolveContainerTarget(parts.receiverNode, rootNode, scopeTree);
            if (target) {
              const qualifier = qualifierForCtx();
              edges.push({
                kind: options.forceControls ? "controls" : "element",
                direction: "down",
                label: `→ ${target.displayName}[]`,
                ...(qualifier ? { qualifier } : {}),
                confidence: "exact",
                targetKind: target.targetKind,
                targetLine: target.targetLine,
                targetColumn: target.targetColumn,
                targetSymbol: target.targetSymbol,
                targetBindingName: target.targetBindingName,
                ...(target.targetMemberName ? { targetMemberName: target.targetMemberName } : {}),
                targetElementCarrier: true,
                targetEnclosingStartLine: target.targetEnclosingStartLine,
                transferLabel: `added to ${target.displayName}[]`,
              });
              return roleForCall();
            }
          }

          // Iterable wrappers (`enumerate(items)`, `Object.values(items)`) when tracing `items[]`
          if (
            carrier &&
            ((!parts.isMethodCall && ITERABLE_WRAPPER_FNS.has(parts.calleeName)) ||
              (parts.isMethodCall &&
                parts.receiverNode?.text.trim() === "Object" &&
                (parts.calleeName === "values" ||
                  parts.calleeName === "keys" ||
                  parts.calleeName === "entries")))
          ) {
            prevCur = cur;
            cur = parent;
            continue;
          }

          const args = passedArguments(parts);
          const passedIdx = args.findIndex(
            ({ node }) => node.id === startNode.id || isNodeWithin(startNode, node),
          );
          const passed = args[passedIdx];
          // It is replaced (`{"a": x, **{"a": y}}`), or only a key.
          if (!passed) return roleForCall();
          if (spreadOf(parts.argNodes[argIdx]!) && passed.node.id !== parts.argNodes[argIdx]!.id) {
            // An item of `...[a, b]` is passed by itself.
            inArrayLiteral = isListedWithin(startNode, passed.node);
            inSpread = isListedWithin(startNode, passed.node, SPREAD_NODE_TYPES);
          }
          const keywordName =
            "key" in passed.part && passed.part.key !== BLOCK_KEY ? passed.part.key : undefined;
          const packedKey =
            passed.node.id === startNode.id
              ? undefined
              : extractObjectPackingKey(startNode, passed.node);
          const resolvedMember = packedKey ?? effectiveMemberName;
          const qualifier = qualifierForCtx();
          const owner = resolveCalleeOwner(parts, rootNode, scopeTree);

          edges.push({
            kind: options.forceControls ? "controls" : "call",
            direction: "down",
            label: `→ ${parts.calleeName}`,
            ...(qualifier ? { qualifier } : {}),
            confidence: "exact",
            targetKind: "call",
            calleeLine: parts.calleeIdentNode.startPosition.row + 1,
            calleeColumn: parts.calleeIdentNode.startPosition.column,
            calleeName: parts.calleeName,
            ...calleeOwnerFields(owner),
            argIndex: passedIdx,
            argParts: args.map((a) => a.part),
            ...(keywordName ? { keywordName } : {}),
            ...(resolvedMember ? { memberName: resolvedMember } : {}),
            ...(carrier || inArrayLiteral ? { targetElementCarrier: true } : {}),
            callReturnTo: findCallReturnToContext(parent, occLine, occCol, parts.calleeName),
          });
          return roleForCall();
        }
      } else if (
        parts &&
        parts.receiverNode &&
        (parts.calleeNode && cur.id === parts.calleeNode.id
          ? prevCur.id === parts.receiverNode.id || isNodeWithin(prevCur, parts.receiverNode)
          : cur.id === parts.receiverNode.id || isNodeWithin(cur, parts.receiverNode))
      ) {
        // Transparent unwrap methods (`.unwrap()`, `.expect(...)`)
        if (unwrapTransparentCall(parent)) {
          prevCur = cur;
          cur = parent;
          continue;
        }
        // `.then((res) => ...)` continuation
        if (PROMISE_THEN_METHODS.has(parts.calleeName) && parts.argNodes.length >= 1) {
          const cb = parts.argNodes[0]!;
          if (isFunctionNode(cb)) {
            const cbBinding = extractFunctionParams(cb)[0]?.bindings[0];
            if (cbBinding) {
              edges.push({
                kind: options.forceControls ? "controls" : "alias",
                direction: "down",
                label: `→ .then(${cbBinding.name})`,
                confidence: "exact",
                targetKind: "local",
                targetLine: cbBinding.node.startPosition.row + 1,
                targetColumn: cbBinding.node.startPosition.column,
                targetSymbol: carrier ? `${cbBinding.name}[]` : cbBinding.name,
                targetBindingName: cbBinding.name,
                ...(carrier ? { targetElementCarrier: true } : {}),
                targetEnclosingStartLine: computeTargetScopeStartLine(
                  cbBinding.node,
                  rootNode,
                  scopeTree,
                ),
                transferLabel: `resolved from ${trackedName}`,
              });
              return "read";
            }
          } else {
            const cbIdent = pickArgIdentNode(cb);
            if (cbIdent) {
              edges.push({
                kind: options.forceControls ? "controls" : "call",
                direction: "down",
                label: `→ ${cbIdent.text.trim()} (.then)`,
                confidence: "exact",
                targetKind: "call",
                calleeLine: cbIdent.startPosition.row + 1,
                calleeColumn: cbIdent.startPosition.column,
                calleeName: cbIdent.text.trim(),
                argIndex: 0,
                ...(carrier ? { targetElementCarrier: true } : {}),
                callReturnTo: findCallReturnToContext(parent, occLine, occCol, cbIdent.text.trim()),
              });
              return "read";
            }
          }
        }

        if (carrier) {
          if (ITERATOR_ADAPTER_METHODS.has(parts.calleeName)) {
            prevCur = cur;
            cur = parent;
            continue;
          }
          if (
            ITERATION_CALLBACK_METHODS.has(parts.calleeName) ||
            REDUCE_CALLBACK_METHODS.has(parts.calleeName)
          ) {
            const isReduce = REDUCE_CALLBACK_METHODS.has(parts.calleeName);
            const cbParamIdx = isReduce ? 1 : 0;
            const rubyBlock = parent.namedChildren.find((c) => c !== null && isRubyClosureBlock(c));
            const cbNode = parts.argNodes[0] ?? rubyBlock ?? null;
            if (cbNode && isFunctionNode(cbNode)) {
              const cbBinding = extractFunctionParams(cbNode)[cbParamIdx]?.bindings[0];
              if (cbBinding) {
                edges.push({
                  kind: options.forceControls ? "controls" : "element",
                  direction: "down",
                  label: `→ ${parts.calleeName}(${cbBinding.name})`,
                  confidence: "exact",
                  targetKind: "local",
                  targetLine: cbBinding.node.startPosition.row + 1,
                  targetColumn: cbBinding.node.startPosition.column,
                  targetSymbol: cbBinding.name,
                  targetBindingName: cbBinding.name,
                  targetElementCarrier: false,
                  targetEnclosingStartLine: computeTargetScopeStartLine(
                    cbBinding.node,
                    rootNode,
                    scopeTree,
                  ),
                  transferLabel: `${parts.calleeName} element of ${trackedName}[]`,
                });
              }
            } else if (cbNode) {
              const cbIdent = pickArgIdentNode(cbNode);
              if (cbIdent) {
                const fnName = cbIdent.text.trim();
                edges.push({
                  kind: options.forceControls ? "controls" : "call",
                  direction: "down",
                  label: `→ ${fnName} (${parts.calleeName})`,
                  confidence: "exact",
                  targetKind: "call",
                  calleeLine: cbIdent.startPosition.row + 1,
                  calleeColumn: cbIdent.startPosition.column,
                  calleeName: fnName,
                  argIndex: cbParamIdx,
                  targetElementCarrier: false,
                  callReturnTo: findCallReturnToContext(parent, occLine, occCol, fnName),
                });
              }
            }
            if (
              parent.parent &&
              MEMBER_NODE_TYPES.has(parent.parent.type) &&
              parent.parent.parent &&
              CALL_NODE_TYPES.has(parent.parent.parent.type)
            ) {
              prevCur = cur;
              cur = parent;
              continue;
            }
            return "read";
          }
          if (CONTAINER_READ_METHODS.has(parts.calleeName)) {
            carrier = false;
            prevCur = cur;
            cur = parent;
            continue;
          }
        }

        // `raw.trim()` where `raw` is receiver -> transforms value (`inExpression = true`)
        inExpression = true;
        prevCur = cur;
        cur = parent;
        continue;
      }
      prevCur = cur;
      cur = parent;
      continue;
    }

    // 2. Assignment / variable declaration RHS (`const y = x`, `this.foo = x`, `bucket[k] = x`)
    if (ASSIGN_DECL_TYPES.has(parent.type)) {
      const rhs =
        parent.childForFieldName("value") ??
        parent.childForFieldName("right") ??
        parent.namedChildren[parent.namedChildren.length - 1];
      const lhs = assignedPattern(parent);

      if (rhs && lhs && (rhs.id === cur.id || isNodeWithin(cur, rhs))) {
        const recvNames = getEnclosingReceiverNames(parent);
        const lhsUnwrapped = unwrapSingleLhs(lhs);
        let handledAsSpecialTarget = false;

        // 2a. Subscript write (`bucket[k] = x`)
        if (lhsUnwrapped && SUBSCRIPT_NODE_TYPES.has(lhsUnwrapped.type) && !carrier) {
          const subObj =
            lhsUnwrapped.childForFieldName("object") ??
            lhsUnwrapped.childForFieldName("value") ??
            lhsUnwrapped.childForFieldName("operand") ??
            lhsUnwrapped.namedChildren[0] ??
            null;
          const target = resolveContainerTarget(subObj, rootNode, scopeTree);
          if (target) {
            handledAsSpecialTarget = true;
            const qualifier = qualifierForCtx();
            edges.push({
              kind: options.forceControls ? "controls" : "element",
              direction: "down",
              label: `→ ${target.displayName}[]`,
              ...(qualifier ? { qualifier } : {}),
              confidence: "exact",
              targetKind: target.targetKind,
              targetLine: target.targetLine,
              targetColumn: target.targetColumn,
              targetSymbol: target.targetSymbol,
              targetBindingName: target.targetBindingName,
              ...(target.targetMemberName ? { targetMemberName: target.targetMemberName } : {}),
              targetElementCarrier: true,
              targetEnclosingStartLine: target.targetEnclosingStartLine,
              transferLabel: `stored in ${target.displayName}[]`,
            });
          }
        }

        // 2b. Receiver field write (`this.foo = x` or setter `set foo(v)`)
        if (!handledAsSpecialTarget && lhsUnwrapped) {
          const checkTarget =
            lhsUnwrapped.type === "instance_variable"
              ? lhsUnwrapped
              : MEMBER_NODE_TYPES.has(lhsUnwrapped.type)
                ? getMemberParts(lhsUnwrapped).propNode
                : null;
          if (checkTarget) {
            const fieldAcc = extractReceiverFieldAccess(checkTarget, recvNames);
            if (fieldAcc) {
              handledAsSpecialTarget = true;
              const enclosingClass = findEnclosingClass(parent);
              const accessors = findClassAccessors(enclosingClass, fieldAcc.fieldName);
              if (accessors.setters.length > 0 && !carrier && !inArrayLiteral) {
                for (const setter of accessors.setters) {
                  const p0 = extractFunctionParams(setter)[0]?.bindings[0];
                  if (p0) {
                    edges.push({
                      kind: options.forceControls ? "controls" : "call",
                      direction: "down",
                      label: `→ set ${fieldAcc.fieldName}(${p0.name})`,
                      confidence: "exact",
                      targetKind: "local",
                      targetLine: p0.node.startPosition.row + 1,
                      targetColumn: p0.node.startPosition.column,
                      targetSymbol: p0.name,
                      targetBindingName: p0.name,
                      targetEnclosingStartLine: computeTargetScopeStartLine(
                        p0.node,
                        rootNode,
                        scopeTree,
                      ),
                      transferLabel: `setter ${fieldAcc.fieldName}`,
                    });
                  }
                }
              } else {
                const fnNode = findEnclosingFunction(parent);
                const goRecv = fnNode ? getGoReceiverInfo(fnNode) : {};
                const accesses = findAllClassFieldAccesses(
                  rootNode,
                  enclosingClass,
                  goRecv.receiverType,
                  fieldAcc.fieldName,
                );
                const classStartLine = getEnclosingClassStartLine(fieldAcc.fieldNode);
                const reads = accesses.filter((a) => !a.access.isWrite);
                const firstTarget = reads[0]?.access ?? fieldAcc;
                const fLine = firstTarget.fieldNode.startPosition.row + 1;
                const fCol = firstTarget.fieldNode.startPosition.column;
                const qualifier = qualifierForCtx();
                const becomesCarrier = carrier || inArrayLiteral || packingIntoCollection;
                edges.push({
                  kind: options.forceControls
                    ? "controls"
                    : !startedAsCarrier && becomesCarrier
                      ? "element"
                      : "field",
                  direction: "down",
                  label: becomesCarrier
                    ? `→ this.${fieldAcc.fieldName}[]`
                    : `→ this.${fieldAcc.fieldName}`,
                  ...(qualifier ? { qualifier } : {}),
                  confidence: "exact",
                  targetKind: "field",
                  targetLine: fLine,
                  targetColumn: fCol,
                  targetSymbol: becomesCarrier
                    ? `this.${fieldAcc.fieldName}[]`
                    : `this.${fieldAcc.fieldName}`,
                  targetBindingName: `this.${fieldAcc.fieldName}`,
                  targetMemberName: fieldAcc.fieldName,
                  ...(becomesCarrier ? { targetElementCarrier: true } : {}),
                  targetEnclosingStartLine: classStartLine,
                  transferLabel: `from ${trackedName}`,
                });
              }
            }
          }
        }

        if (!handledAsSpecialTarget) {
          const lhsBindings = extractLhsBindings(lhs);
          const isObjPattern = OBJECT_PATTERN_TYPES.has(lhs.type);
          const isArrPattern = ARRAY_PATTERN_TYPES.has(lhs.type);
          const packedRhsKey =
            !isObjPattern && !isArrPattern ? extractObjectPackingKey(startNode, rhs) : undefined;
          const hasExplicitDestructuredMatch =
            Boolean(effectiveMemberName) &&
            isObjPattern &&
            lhsBindings.some(
              (lb) => !lb.isRest && (lb.propName ?? lb.name) === effectiveMemberName,
            );

          const held = rhs ? partHolding(rhs, startNode) : null;
          for (const lb of lhsBindings) {
            // `x, y = a, b`: each name takes its own part.
            const taken = held ? partTaken(lb.node, lhs) : null;
            if (!partsMeet(held?.part, taken)) continue;
            const transfer = partTransfer(held?.part, taken);
            const isPaired = transfer === "same";
            const isListed =
              isPaired && held !== null
                ? isListedWithin(startNode, held.node)
                : transfer === null
                  ? inArrayLiteral
                  : transfer === "packed";

            let carryRestMember = false;
            if (effectiveMemberName && isObjPattern && !isPaired) {
              if (lb.isRest) {
                if (hasExplicitDestructuredMatch) continue;
                carryRestMember = true;
              } else {
                const propKey = lb.propName ?? lb.name;
                if (propKey !== effectiveMemberName) continue;
              }
            }
            const lbLine = lb.node.startPosition.row + 1;
            const lbCol = lb.node.startPosition.column;
            if (lbLine === focusLine && lbCol === focusCol) continue;

            // Unpacking array pattern (`const [first, ...rest] = items`)
            if (startedAsCarrier && isArrPattern && !isPaired) {
              const restCarrier = Boolean(lb.isRest);
              edges.push({
                kind: options.forceControls ? "controls" : "element",
                direction: "down",
                label: restCarrier ? `→ ${lb.name}[]` : `→ ${lb.name}`,
                confidence: "exact",
                targetKind: "local",
                targetLine: lbLine,
                targetColumn: lbCol,
                targetSymbol: restCarrier ? `${lb.name}[]` : lb.name,
                targetBindingName: lb.name,
                targetElementCarrier: restCarrier,
                targetEnclosingStartLine: computeTargetScopeStartLine(lb.node, rootNode, scopeTree),
                transferLabel: `from ${trackedName}[]`,
              });
              continue;
            }

            // Packing scalar into collection (`const arr = [x]` or `res := append(list, x)`)
            if (!startedAsCarrier && (packingIntoCollection || isListed)) {
              const qualifier = qualifierForCtx();
              edges.push({
                kind: options.forceControls ? "controls" : "element",
                direction: "down",
                label: `→ ${lb.name}[]`,
                ...(qualifier ? { qualifier } : {}),
                confidence: "exact",
                targetKind: "local",
                targetLine: lbLine,
                targetColumn: lbCol,
                targetSymbol: `${lb.name}[]`,
                targetBindingName: lb.name,
                targetElementCarrier: true,
                targetEnclosingStartLine: computeTargetScopeStartLine(lb.node, rootNode, scopeTree),
                transferLabel: `packed into ${lb.name}[]`,
              });
              continue;
            }

            // Unpacked from container (`const x = items[0]`, `const x = map.get(k)`)
            if (startedAsCarrier && !carrier) {
              const qualifier = qualifierForCtx();
              edges.push({
                kind: options.forceControls ? "controls" : "element",
                direction: "down",
                label: `→ ${lb.name}`,
                ...(qualifier ? { qualifier } : {}),
                confidence: "exact",
                targetKind: "local",
                targetLine: lbLine,
                targetColumn: lbCol,
                targetSymbol: lb.name,
                targetBindingName: lb.name,
                targetElementCarrier: false,
                targetEnclosingStartLine: computeTargetScopeStartLine(lb.node, rootNode, scopeTree),
                transferLabel: `element from ${trackedName}[]`,
              });
              continue;
            }

            const nextMember =
              packedRhsKey ??
              (effectiveMemberName && (!isObjPattern || carryRestMember || isPaired)
                ? effectiveMemberName
                : undefined);
            const targetSym = carrier
              ? nextMember
                ? `${lb.name}.${nextMember}[]`
                : `${lb.name}[]`
              : nextMember
                ? `${lb.name}.${nextMember}`
                : lb.name;
            const qualifier = qualifierForCtx();
            edges.push({
              kind: options.forceControls ? "controls" : "alias",
              direction: "down",
              label: `→ ${targetSym}`,
              ...(qualifier ? { qualifier } : {}),
              confidence: "exact",
              targetKind: "local",
              targetLine: lbLine,
              targetColumn: lbCol,
              targetSymbol: targetSym,
              targetBindingName: lb.name,
              ...(nextMember ? { targetMemberName: nextMember } : {}),
              ...(carrier ? { targetElementCarrier: true } : {}),
              targetEnclosingStartLine: computeTargetScopeStartLine(lb.node, rootNode, scopeTree),
              transferLabel: `from ${effectiveMemberName ? `${trackedName}.${effectiveMemberName}` : trackedName}`,
            });
          }
        }
      }
      if (options.forceControls) return "guard";
      if (isSpreadCtx()) return "spread";
      if (isDerivedCtx()) return "derived";
      return options.defaultRole;
    }

    // 3. Return statement (`return x`)
    const returned = RETURN_NODE_TYPES.has(parent.type) ? returnedExpr(parent) : null;
    if (returned && (options.forceControls || suppliesValue(returned, startNode))) {
      emitReturnBehavior(findEnclosingFunction(parent), returned);
      if (options.forceControls) return "guard";
      if (isSpreadCtx()) return "spread";
      if (isDerivedCtx()) return "derived";
      return "return";
    }

    // 4. Implicit arrow expression body (`x => ...`) or Rust tail return
    if (parent.type === "arrow_function") {
      const body = parent.childForFieldName("body");
      if (
        body &&
        body.type !== "statement_block" &&
        (body.id === cur.id || isNodeWithin(cur, body))
      ) {
        emitReturnBehavior(parent, body);
        if (options.forceControls) return "guard";
        if (isSpreadCtx()) return "spread";
        if (isDerivedCtx()) return "derived";
        return "return";
      }
    }

    if (isRustTailReturn(cur) && (options.forceControls || suppliesValue(cur, startNode))) {
      emitReturnBehavior(findEnclosingFunction(cur), cur);
      if (options.forceControls) return "guard";
      if (isSpreadCtx()) return "spread";
      if (isDerivedCtx()) return "derived";
      return "return";
    }

    if (isFunctionNode(parent)) break;
    prevCur = cur;
    cur = parent;
  }

  if (options.forceControls) return "guard";
  if (isSpreadCtx()) return "spread";
  if (isDerivedCtx()) return "derived";
  void occ;
  return options.defaultRole;
};

/* ------------------------------------------------------------------ *
 * Upward flow extraction from RHS / writes                           *
 * ------------------------------------------------------------------ */

const findRhsSourceComponents = (
  rhsNode: OutlineSyntaxNode,
): {
  calls: CallParts[];
  fieldAccesses: ReceiverFieldAccess[];
  idents: OutlineSyntaxNode[];
  containerUnpackSources: OutlineSyntaxNode[];
  appendCalls: { baseNode: OutlineSyntaxNode; valNodes: OutlineSyntaxNode[] }[];
} => {
  const calls: CallParts[] = [];
  const fieldAccesses: ReceiverFieldAccess[] = [];
  const idents: OutlineSyntaxNode[] = [];
  const containerUnpackSources: OutlineSyntaxNode[] = [];
  const appendCalls: { baseNode: OutlineSyntaxNode; valNodes: OutlineSyntaxNode[] }[] = [];
  const seenIdentIds = new Set<number>();
  const recvNames = getEnclosingReceiverNames(rhsNode);

  const visit = (n: OutlineSyntaxNode): void => {
    if (isInNonCodeContext(n) || isInNonValuePosition(n)) return;

    if (n.type === "macro_invocation") {
      for (let i = 1; i < n.namedChildren.length; i++) {
        const c = n.namedChildren[i];
        if (c) visit(c);
      }
      return;
    }

    if (CALL_NODE_TYPES.has(n.type)) {
      const parts = extractCalleeParts(n);
      const transparentInner = unwrapTransparentCall(n);
      if (transparentInner) {
        if (parts?.receiverNode) visit(parts.receiverNode);
        for (const arg of parts?.argNodes ?? []) {
          const kw = extractKeywordArgParts(arg);
          visit(kw.valueNode);
        }
        return;
      }
      if (
        parts &&
        !parts.isMethodCall &&
        parts.calleeName === "append" &&
        parts.argNodes.length >= 2
      ) {
        appendCalls.push({
          baseNode: parts.argNodes[0]!,
          valNodes: parts.argNodes.slice(1),
        });
        return;
      }
      if (
        parts &&
        parts.isMethodCall &&
        parts.receiverNode &&
        CONTAINER_READ_METHODS.has(parts.calleeName)
      ) {
        containerUnpackSources.push(parts.receiverNode);
        return;
      }
      if (parts) calls.push(parts);
      if (parts?.receiverNode) {
        visit(parts.receiverNode);
      }
      for (const arg of parts?.argNodes ?? []) {
        const kw = extractKeywordArgParts(arg);
        visit(kw.valueNode);
      }
      return;
    }

    if (SUBSCRIPT_NODE_TYPES.has(n.type)) {
      const objNode =
        n.childForFieldName("object") ??
        n.childForFieldName("value") ??
        n.childForFieldName("operand") ??
        n.namedChildren[0];
      if (objNode) {
        containerUnpackSources.push(objNode);
        return;
      }
    }

    if (n.type === "instance_variable") {
      const acc = extractReceiverFieldAccess(n, recvNames);
      if (acc) {
        fieldAccesses.push(acc);
        return;
      }
    }

    if (MEMBER_NODE_TYPES.has(n.type)) {
      const { objectNode, propNode } = getMemberParts(n);
      if (propNode) {
        const acc = extractReceiverFieldAccess(propNode, recvNames);
        if (acc) {
          fieldAccesses.push(acc);
          return;
        }
      }
      if (objectNode) {
        visit(objectNode);
        return;
      }
    }

    if (IDENT_LEAF_TYPES.has(n.type)) {
      const txt = n.text.trim();
      if (
        txt &&
        IDENT_TEXT_RE.test(txt) &&
        !RECEIVER_IDENT_NAMES.has(txt) &&
        isIdentInReferencePosition(n) &&
        !seenIdentIds.has(n.id)
      ) {
        seenIdentIds.add(n.id);
        idents.push(n);
      }
      return;
    }

    for (const c of n.namedChildren) {
      if (c) visit(c);
    }
  };

  visit(rhsNode);
  return { calls, fieldAccesses, idents, containerUnpackSources, appendCalls };
};

const emitElementUpFromTarget = (
  target: ResolvedContainerTarget,
  targetElementCarrier: boolean,
  trackedName: string,
  occLine: number,
  occCol: number,
  edges: FlowRawEdge[],
): void => {
  if (target.targetLine === occLine && target.targetColumn === occCol) return;
  const labelName = targetElementCarrier ? `${target.displayName}[]` : target.displayName;
  edges.push({
    kind: "element",
    direction: "up",
    label: `← ${labelName}`,
    confidence: "exact",
    targetKind: target.targetKind,
    targetLine: target.targetLine,
    targetColumn: target.targetColumn,
    targetSymbol: labelName,
    targetBindingName: target.targetBindingName,
    ...(target.targetMemberName ? { targetMemberName: target.targetMemberName } : {}),
    targetElementCarrier,
    targetEnclosingStartLine: target.targetEnclosingStartLine,
    transferLabel: targetElementCarrier
      ? `element into ${trackedName}`
      : `added to ${trackedName}[]`,
  });
};

const collectUpwardEdgesFromRhs = (
  rhsNode: OutlineSyntaxNode,
  trackedName: string,
  occLine: number,
  occCol: number,
  edges: FlowRawEdge[],
  rootNode: OutlineSyntaxNode,
  scopeTree: ScopeTree | null,
  destructuredMemberKey?: string,
  options?: {
    readonly forceElementFromValue?: boolean;
    readonly isArrayDestructured?: boolean;
    readonly isElementCarrier?: boolean;
    /** The part of the right side that the tracked name takes. */
    readonly part?: ValuePart | null;
  },
): void => {
  const { calls, fieldAccesses, idents, containerUnpackSources, appendCalls } =
    findRhsSourceComponents(rhsNode);

  for (const call of calls) {
    const cLine = call.calleeIdentNode.startPosition.row + 1;
    const cCol = call.calleeIdentNode.startPosition.column;
    const owner = resolveCalleeOwner(call, rootNode, scopeTree);
    edges.push({
      kind: "return",
      direction: "up",
      label: `← ${call.calleeName}()`,
      confidence: "exact",
      targetKind: "call",
      calleeLine: cLine,
      calleeColumn: cCol,
      calleeName: call.calleeName,
      ...calleeOwnerFields(owner),
      ...(options?.part && isWholeValue(rhsNode, call.calleeIdentNode)
        ? { resultPart: options.part }
        : {}),
      transferLabel: `returned into ${trackedName}`,
    });
  }

  for (const appCall of appendCalls) {
    const baseTarget = resolveContainerTarget(appCall.baseNode, rootNode, scopeTree);
    if (baseTarget && baseTarget.targetBindingName !== trackedName) {
      emitElementUpFromTarget(baseTarget, true, trackedName, occLine, occCol, edges);
    }
    for (const valNode of appCall.valNodes) {
      collectUpwardEdgesFromRhs(
        valNode,
        trackedName,
        occLine,
        occCol,
        edges,
        rootNode,
        scopeTree,
        undefined,
        {
          forceElementFromValue: true,
        },
      );
    }
  }

  for (const src of containerUnpackSources) {
    const target = resolveContainerTarget(src, rootNode, scopeTree);
    if (target) {
      emitElementUpFromTarget(target, true, trackedName, occLine, occCol, edges);
    }
  }

  for (const fa of fieldAccesses) {
    const fLine = fa.fieldNode.startPosition.row + 1;
    const fCol = fa.fieldNode.startPosition.column;
    const classStartLine = getEnclosingClassStartLine(fa.fieldNode);
    const isElementFromVal = Boolean(options?.forceElementFromValue);
    edges.push({
      kind: isElementFromVal ? "element" : "field",
      direction: "up",
      label: `← this.${fa.fieldName}`,
      confidence: "exact",
      targetKind: "field",
      targetLine: fLine,
      targetColumn: fCol,
      targetSymbol: `this.${fa.fieldName}`,
      targetBindingName: `this.${fa.fieldName}`,
      targetMemberName: fa.fieldName,
      ...(isElementFromVal ? { targetElementCarrier: false } : {}),
      targetEnclosingStartLine: classStartLine,
      transferLabel: `assigned to ${trackedName}`,
    });
  }

  const rhsUnwrapped = unwrapExpr(rhsNode);
  const directIdentMember =
    destructuredMemberKey && rhsUnwrapped && IDENT_LEAF_TYPES.has(rhsUnwrapped.type)
      ? destructuredMemberKey
      : undefined;
  const isArrLit =
    Boolean(options?.isElementCarrier) &&
    rhsUnwrapped !== null &&
    (ARRAY_LITERAL_TYPES.has(rhsUnwrapped.type) ||
      (rhsUnwrapped.type === "macro_invocation" &&
        rhsUnwrapped.namedChildren[0]?.text.trim() === "vec"));

  for (const id of idents) {
    const iLine = id.startPosition.row + 1;
    const iCol = id.startPosition.column;
    if (iLine === occLine && iCol === occCol) continue;
    const idName = id.text.trim();
    if (idName === trackedName && calls.length === 0 && fieldAccesses.length === 0) continue;

    if (options?.isArrayDestructured) {
      edges.push({
        kind: "element",
        direction: "up",
        label: `← ${idName}[]`,
        confidence: "exact",
        targetKind: "local",
        targetLine: iLine,
        targetColumn: iCol,
        targetSymbol: `${idName}[]`,
        targetBindingName: idName,
        targetElementCarrier: true,
        targetEnclosingStartLine: computeTargetScopeStartLine(id, rootNode, scopeTree),
        transferLabel: `element into ${trackedName}`,
      });
      continue;
    }

    if (options?.forceElementFromValue || isArrLit) {
      const inSpread =
        id.parent !== null &&
        (SPREAD_NODE_TYPES.has(id.parent.type) ||
          id.parent.parent?.type === "spread_element" ||
          id.parent.parent?.type === "list_splat");
      const targetCarrier = isArrLit ? inSpread : false;
      edges.push({
        kind: "element",
        direction: "up",
        label: targetCarrier ? `← ${idName}[]` : `← ${idName}`,
        confidence: "exact",
        targetKind: "local",
        targetLine: iLine,
        targetColumn: iCol,
        targetSymbol: targetCarrier ? `${idName}[]` : idName,
        targetBindingName: idName,
        targetElementCarrier: targetCarrier,
        targetEnclosingStartLine: computeTargetScopeStartLine(id, rootNode, scopeTree),
        transferLabel: `added to ${trackedName}[]`,
      });
      continue;
    }

    const targetMember =
      directIdentMember && id.id === rhsUnwrapped?.id ? directIdentMember : undefined;
    const targetSym = targetMember ? `${idName}.${targetMember}` : idName;
    edges.push({
      kind: "alias",
      direction: "up",
      label: `← ${targetSym}`,
      confidence: "exact",
      targetKind: "local",
      targetLine: iLine,
      targetColumn: iCol,
      targetSymbol: targetSym,
      targetBindingName: idName,
      ...(targetMember ? { targetMemberName: targetMember } : {}),
      targetEnclosingStartLine: computeTargetScopeStartLine(id, rootNode, scopeTree),
      transferLabel: `into ${trackedName}`,
    });
  }
};

const getDestructuredMemberKey = (occ: OutlineSyntaxNode): string | undefined => {
  const p = occ.parent;
  if (!p) return undefined;
  if (
    p.type === "shorthand_property_identifier_pattern" ||
    occ.type === "shorthand_property_identifier_pattern"
  ) {
    return occ.text.trim();
  }
  if (p.type === "pair_pattern" || p.type === "field_pattern") {
    const valNode = p.childForFieldName("value") ?? p.childForFieldName("pattern");
    const keyNode = p.childForFieldName("key") ?? p.childForFieldName("name");
    if (valNode && (valNode.id === occ.id || isNodeWithin(occ, valNode)) && keyNode) {
      return keyNode.text.trim();
    }
  }
  if (OBJECT_PATTERN_TYPES.has(p.type) && IDENT_LEAF_TYPES.has(occ.type)) {
    return occ.text.trim();
  }
  return undefined;
};

const findEnclosingAssignRhs = (
  occ: OutlineSyntaxNode,
): { assignNode: OutlineSyntaxNode; rhs: OutlineSyntaxNode } | null => {
  const { assignNode } = isAssignmentLhs(occ);
  let containerAssign = assignNode;
  if (!containerAssign) {
    let cur: OutlineSyntaxNode | null = occ.parent;
    while (cur && !isFunctionNode(cur)) {
      if (ASSIGN_DECL_TYPES.has(cur.type)) {
        containerAssign = cur;
        break;
      }
      cur = cur.parent;
    }
  }
  if (!containerAssign) return null;
  const rhs =
    containerAssign.childForFieldName("value") ?? containerAssign.childForFieldName("right");
  if (!rhs || isNodeWithin(occ, rhs)) return null;
  return { assignNode: containerAssign, rhs };
};

const formatInlineOriginFromRhs = (
  rhs: OutlineSyntaxNode,
  destructuredKey: string | undefined,
): string => {
  if (destructuredKey && (IDENT_LEAF_TYPES.has(rhs.type) || MEMBER_NODE_TYPES.has(rhs.type))) {
    return `← ${singleLineSnippet(rhs.text, 28)}.${destructuredKey}`;
  }
  return `← ${singleLineSnippet(rhs.text, 36)}`;
};

const extractContainerMutatorValueNodes = (occ: OutlineSyntaxNode): OutlineSyntaxNode[] | null => {
  let recvTarget: OutlineSyntaxNode = occ;
  if (
    occ.parent &&
    MEMBER_NODE_TYPES.has(occ.parent.type) &&
    getMemberParts(occ.parent).propNode?.id === occ.id
  ) {
    const { objectNode } = getMemberParts(occ.parent);
    if (objectNode && RECEIVER_IDENT_NAMES.has(objectNode.text.trim().replace(/^\$/, ""))) {
      recvTarget = occ.parent;
    }
  }
  const memberParent = recvTarget.parent;
  if (!memberParent || !MEMBER_NODE_TYPES.has(memberParent.type)) return null;
  const { objectNode } = getMemberParts(memberParent);
  if (!objectNode || (objectNode.id !== recvTarget.id && !isNodeWithin(recvTarget, objectNode))) {
    return null;
  }
  const callNode = memberParent.parent;
  if (!callNode || !CALL_NODE_TYPES.has(callNode.type)) return null;
  const parts = extractCalleeParts(callNode);
  if (!parts || !parts.isMethodCall) return null;
  if (CONTAINER_KEYED_MUTATORS.has(parts.calleeName) && parts.argNodes.length >= 2) {
    return [parts.argNodes[1]!];
  }
  if (CONTAINER_PUSH_METHODS.has(parts.calleeName) && parts.argNodes.length >= 1) {
    return parts.argNodes;
  }
  return null;
};

const isSubscriptWriteTarget = (occ: OutlineSyntaxNode): boolean => {
  let cur: OutlineSyntaxNode | null = occ.parent;
  while (cur && !isFunctionNode(cur)) {
    if (SUBSCRIPT_NODE_TYPES.has(cur.type)) {
      const objNode =
        cur.childForFieldName("object") ??
        cur.childForFieldName("value") ??
        cur.childForFieldName("operand") ??
        cur.namedChildren[0];
      if (objNode && (objNode.id === occ.id || isNodeWithin(occ, objNode))) {
        return isAssignmentLhs(cur).isWrite;
      }
      return false;
    }
    if (ASSIGN_DECL_TYPES.has(cur.type)) return false;
    cur = cur.parent;
  }
  return false;
};

const isInsideNonRestArrayPattern = (occ: OutlineSyntaxNode): boolean => {
  let cur: OutlineSyntaxNode | null = occ.parent;
  while (cur && !ASSIGN_DECL_TYPES.has(cur.type) && !isFunctionNode(cur)) {
    if (cur.type === "rest_pattern" || cur.type === "list_splat_pattern") return false;
    if (ARRAY_PATTERN_TYPES.has(cur.type)) return true;
    cur = cur.parent;
  }
  return false;
};

const findEnclosingForLoopRhs = (occ: OutlineSyntaxNode): OutlineSyntaxNode | null => {
  let cur: OutlineSyntaxNode | null = occ.parent;
  while (cur && !isFunctionNode(cur)) {
    if (FOR_LOOP_NODE_TYPES.has(cur.type) || cur.type === "range_clause") {
      const info = extractForLoopInfo(cur);
      if (info && (info.lhs.id === occ.id || isNodeWithin(occ, info.lhs))) {
        return info.rhs;
      }
      return null;
    }
    if (BLOCK_SCOPE_TYPES.has(cur.type)) return null;
    cur = cur.parent;
  }
  return null;
};

const findEnclosingCallbackCall = (
  occ: OutlineSyntaxNode,
): { parts: CallParts; callNode: OutlineSyntaxNode } | null => {
  let cur: OutlineSyntaxNode | null = occ.parent;
  let fnNode: OutlineSyntaxNode | null = null;
  while (cur) {
    if (isFunctionNode(cur)) {
      fnNode = cur;
      break;
    }
    cur = cur.parent;
  }
  if (!fnNode) return null;
  let up: OutlineSyntaxNode | null = fnNode.parent;
  while (up) {
    if (CALL_NODE_TYPES.has(up.type)) {
      const parts = extractCalleeParts(up);
      if (
        parts &&
        ((parts.argNodes[0] &&
          (parts.argNodes[0].id === fnNode.id || isNodeWithin(fnNode, parts.argNodes[0]))) ||
          isRubyClosureBlock(fnNode))
      ) {
        return { parts, callNode: up };
      }
      return null;
    }
    if (
      up.type === "arguments" ||
      up.type === "argument_list" ||
      up.type === "value_arguments" ||
      up.type === "parenthesized_expression"
    ) {
      up = up.parent;
      continue;
    }
    return null;
  }
  return null;
};

const buildAppearanceForOccurrence = (
  occ: OutlineSyntaxNode,
  trackedName: string,
  effectiveMemberName: string | undefined,
  rootNode: OutlineSyntaxNode,
  scopeTree: ScopeTree | null,
  lines: readonly string[],
  focusLine: number,
  focusCol: number,
  opts: {
    readonly isDef: boolean;
    readonly isWrite: boolean;
    readonly isElementCarrier?: boolean;
    readonly paramOrigin?: FlowParamOrigin;
    readonly isImport?: boolean;
    readonly isConstructorProperty?: boolean;
    readonly inMethod?: string;
    readonly rhsOverride?: OutlineSyntaxNode;
  },
): FlowAppearance => {
  const occLine = occ.startPosition.row + 1;
  const occCol = occ.startPosition.column;
  const occEndCol = occ.endPosition.column;
  const { excerpt, excerptSpan } = excerptWithSpanAt(
    lines,
    occLine,
    occCol,
    occEndCol,
    occ.parent?.text ?? occ.text,
  );
  const statementRange = computeStatementRange(occ);
  const edges: FlowRawEdge[] = [];
  let inlineOrigin: string | undefined;

  const mutatorValNodes = opts.isElementCarrier ? extractContainerMutatorValueNodes(occ) : null;
  if (mutatorValNodes && mutatorValNodes.length > 0) {
    inlineOrigin = `← ${singleLineSnippet(mutatorValNodes[0]!.text, 36)}`;
    for (const valNode of mutatorValNodes) {
      collectUpwardEdgesFromRhs(
        valNode,
        trackedName,
        occLine,
        occCol,
        edges,
        rootNode,
        scopeTree,
        undefined,
        {
          forceElementFromValue: true,
        },
      );
    }
    return {
      line: occLine,
      col: occCol,
      endCol: occEndCol,
      role: "write",
      excerpt,
      ...(excerptSpan ? { excerptSpan } : {}),
      statementRange,
      inlineOrigin,
      ...(opts.inMethod ? { inMethod: opts.inMethod } : {}),
      edges,
    };
  }

  if (opts.isDef || opts.isWrite) {
    const role: RabbitHoleAppearanceRole = opts.isDef ? "def" : "write";
    if (opts.isDef && opts.paramOrigin) {
      inlineOrigin = `← param ${opts.paramOrigin.paramIndex}`;
      edges.push({
        kind: "caller",
        direction: "up",
        label: "← callers",
        confidence: "exact",
        targetKind: "param_callers",
        paramOrigin: opts.paramOrigin,
      });
    } else if (opts.isDef && opts.isImport) {
      inlineOrigin = "← import";
      edges.push({
        kind: "alias",
        direction: "up",
        label: "← import",
        confidence: "exact",
        targetKind: "import_def",
        importOrigin: {
          localName: trackedName,
          line: occLine,
          column: occCol,
        },
      });
    } else {
      const assigned = opts.rhsOverride ? null : findEnclosingAssignRhs(occ);
      const rhs = opts.rhsOverride ?? assigned?.rhs;
      const pattern = assigned ? assignedPattern(assigned.assignNode) : null;
      const part = pattern ? partTaken(occ, pattern) : null;
      const sources = rhs && part ? sourcesOfPart(rhs, part) : null;
      if (sources) {
        if (sources.length > 0) {
          inlineOrigin = `← ${singleLineSnippet(sources.map((h) => h.node.text).join(", "), 36)}`;
        }
        for (const { node, part: held } of sources) {
          const transfer = partTransfer(held, part);
          const isListTraced = Boolean(opts.isElementCarrier);
          // The items of a rest pattern come from the items of what is spread into it.
          const isFromItems =
            transfer === "unpacked" ||
            (transfer === "packed" && isListTraced && isSpreadLike(node));
          collectUpwardEdgesFromRhs(
            node,
            trackedName,
            occLine,
            occCol,
            edges,
            rootNode,
            scopeTree,
            undefined,
            {
              isArrayDestructured: isFromItems,
              forceElementFromValue: transfer === "packed" && isListTraced,
              isElementCarrier: isListTraced,
            },
          );
        }
      } else if (rhs) {
        const destructuredKey = opts.isDef ? getDestructuredMemberKey(occ) : undefined;
        const isArrDestructured =
          opts.isDef && !opts.isElementCarrier && isInsideNonRestArrayPattern(occ);
        const forceElementFromValue = Boolean(opts.isElementCarrier && isSubscriptWriteTarget(occ));
        inlineOrigin = formatInlineOriginFromRhs(rhs, destructuredKey);
        collectUpwardEdgesFromRhs(
          rhs,
          trackedName,
          occLine,
          occCol,
          edges,
          rootNode,
          scopeTree,
          destructuredKey,
          {
            forceElementFromValue,
            isArrayDestructured: isArrDestructured,
            isElementCarrier: Boolean(opts.isElementCarrier),
            part,
          },
        );
      } else if (opts.isDef) {
        const forRhs = findEnclosingForLoopRhs(occ);
        if (forRhs) {
          const containerExpr = unwrapIterableExpr(forRhs);
          const target = resolveContainerTarget(containerExpr, rootNode, scopeTree);
          if (target) {
            inlineOrigin = `← ${target.displayName}[]`;
            emitElementUpFromTarget(target, true, trackedName, occLine, occCol, edges);
          }
        } else {
          const cbCall = findEnclosingCallbackCall(occ);
          if (cbCall && cbCall.parts.isMethodCall && cbCall.parts.receiverNode) {
            if (
              ITERATION_CALLBACK_METHODS.has(cbCall.parts.calleeName) ||
              REDUCE_CALLBACK_METHODS.has(cbCall.parts.calleeName)
            ) {
              const containerExpr = unwrapIterableExpr(cbCall.parts.receiverNode);
              const target = resolveContainerTarget(containerExpr, rootNode, scopeTree);
              if (target) {
                inlineOrigin = `← ${target.displayName}[]`;
                emitElementUpFromTarget(target, true, trackedName, occLine, occCol, edges);
              }
            } else if (PROMISE_THEN_METHODS.has(cbCall.parts.calleeName)) {
              inlineOrigin = `← ${singleLineSnippet(cbCall.parts.receiverNode.text, 36)}`;
              collectUpwardEdgesFromRhs(
                cbCall.parts.receiverNode,
                trackedName,
                occLine,
                occCol,
                edges,
                rootNode,
                scopeTree,
              );
            }
          }
        }
      }
    }

    if (opts.isDef && opts.isConstructorProperty) {
      const enclosingClass = findEnclosingClass(occ);
      const accesses = findAllClassFieldAccesses(rootNode, enclosingClass, undefined, trackedName);
      const reads = accesses.filter((a) => !a.access.isWrite);
      if (reads.length > 0) {
        const firstRead = reads[0]!;
        edges.push({
          kind: "field",
          direction: "down",
          label: `→ this.${trackedName}`,
          confidence: "exact",
          targetKind: "field",
          targetLine: firstRead.access.fieldNode.startPosition.row + 1,
          targetColumn: firstRead.access.fieldNode.startPosition.column,
          targetSymbol: `this.${trackedName}`,
          targetBindingName: `this.${trackedName}`,
          targetMemberName: trackedName,
          targetEnclosingStartLine: getEnclosingClassStartLine(firstRead.access.fieldNode),
          transferLabel: `assigned from ${trackedName}`,
        });
      }
    }

    return {
      line: occLine,
      col: occCol,
      endCol: occEndCol,
      role,
      excerpt,
      ...(excerptSpan ? { excerptSpan } : {}),
      statementRange,
      ...(inlineOrigin ? { inlineOrigin } : {}),
      ...(opts.inMethod ? { inMethod: opts.inMethod } : {}),
      edges,
    };
  }

  const { effectiveOcc, effectiveMemberName: resolvedMember } = unwrapMemberTargetForMemberTrace(
    occ,
    effectiveMemberName,
  );

  const guardCtx = inspectGuardContext(effectiveOcc);
  let role: RabbitHoleAppearanceRole = "read";

  if (guardCtx) {
    role = "guard";
    if (guardCtx.kind === "return_guard") {
      const mappedTargets = findAssignedMappingTargetForCallback(guardCtx.fnNode ?? occ);
      if (mappedTargets && mappedTargets.length > 0) {
        for (const lb of mappedTargets) {
          edges.push({
            kind: "controls",
            direction: "down",
            label: `→ ${lb.name}[]`,
            confidence: "exact",
            targetKind: "local",
            targetLine: lb.node.startPosition.row + 1,
            targetColumn: lb.node.startPosition.column,
            targetSymbol: `${lb.name}[]`,
            targetBindingName: lb.name,
            targetElementCarrier: true,
            targetEnclosingStartLine: computeTargetScopeStartLine(lb.node, rootNode, scopeTree),
            transferLabel: `controls ${lb.name}[]`,
          });
        }
      } else {
        const retOrigin = buildReturnOriginForFn(guardCtx.fnNode);
        edges.push({
          kind: "controls",
          direction: "down",
          label: "↩ controls return",
          qualifier: "controls return",
          confidence: "exact",
          targetKind: "return_out",
          ...(retOrigin ? { returnOrigin: retOrigin } : {}),
        });
      }
    } else if (guardCtx.kind === "value_guard") {
      emitDownwardFlowFromStart(
        guardCtx.guardExprNode,
        occ,
        trackedName,
        resolvedMember,
        rootNode,
        scopeTree,
        lines,
        focusLine,
        focusCol,
        {
          forceControls: true,
          defaultRole: "guard",
          ...(opts.isElementCarrier ? { isElementCarrier: true } : {}),
        },
        edges,
      );
    }
    // `block_guard` is strictly terminal: `edges` stays `[]`
  } else {
    role = emitDownwardFlowFromStart(
      effectiveOcc,
      occ,
      trackedName,
      resolvedMember,
      rootNode,
      scopeTree,
      lines,
      focusLine,
      focusCol,
      {
        forceControls: false,
        defaultRole: "read",
        ...(opts.isElementCarrier ? { isElementCarrier: true } : {}),
      },
      edges,
    );
  }

  return {
    line: occLine,
    col: occCol,
    endCol: occEndCol,
    role,
    excerpt,
    ...(excerptSpan ? { excerptSpan } : {}),
    statementRange,
    ...(opts.inMethod ? { inMethod: opts.inMethod } : {}),
    edges,
  };
};

const finalizeAppearances = (
  raw: FlowAppearance[],
  focusLine: number,
  focusCol: number,
): { readonly appearances: FlowAppearance[]; readonly initialAppearanceIndex: number } => {
  const sorted = raw.toSorted((a, b) => a.line - b.line || a.col - b.col);
  const lineCounts = new Map<number, number>();
  for (const app of sorted) {
    lineCounts.set(app.line, (lineCounts.get(app.line) ?? 0) + 1);
  }
  const lineOrdinals = new Map<number, number>();
  const appearances: FlowAppearance[] = sorted.map((app) => {
    const total = lineCounts.get(app.line) ?? 1;
    if (total < 2) return app;
    const nextOrdinal = (lineOrdinals.get(app.line) ?? 0) + 1;
    lineOrdinals.set(app.line, nextOrdinal);
    return { ...app, ordinalOnLine: nextOrdinal };
  });

  let initialAppearanceIndex = appearances.findIndex(
    (a) => a.line === focusLine && a.col === focusCol,
  );
  if (initialAppearanceIndex === -1) {
    initialAppearanceIndex = appearances.findIndex(
      (a) => a.line === focusLine && focusCol >= a.col && focusCol <= a.endCol,
    );
  }
  if (initialAppearanceIndex === -1) {
    initialAppearanceIndex = appearances.findIndex((a) => a.line === focusLine);
  }
  if (initialAppearanceIndex === -1) {
    initialAppearanceIndex = 0;
  }

  return { appearances, initialAppearanceIndex };
};

/* ------------------------------------------------------------------ *
 * Main intra-file flow slicer                                        *
 * ------------------------------------------------------------------ */

const findConstructorInClass = (classNode: OutlineSyntaxNode): OutlineSyntaxNode | null => {
  const className = getClassName(classNode);
  let ctor: OutlineSyntaxNode | null = null;
  const scanClass = (n: OutlineSyntaxNode): void => {
    if (ctor) return;
    if (isFunctionNode(n)) {
      const fnName = n.childForFieldName("name")?.text.trim();
      if (
        n.type === "constructor_declaration" ||
        n.type === "init_declaration" ||
        (fnName && (CONSTRUCTOR_METHOD_NAMES.has(fnName) || fnName === className))
      ) {
        ctor = n;
        return;
      }
    }
    for (const c of n.namedChildren) {
      if (c) scanClass(c);
    }
  };
  scanClass(classNode);
  return ctor;
};

const findFirstCallableInDeclaration = (declNode: OutlineSyntaxNode): OutlineSyntaxNode | null => {
  if (isFunctionNode(declNode)) return declNode;
  if (CLASS_CONTAINER_TYPES.has(declNode.type)) return findConstructorInClass(declNode);

  // BFS so we find the outermost callable inside `export const fn =\n (x) => ...`
  // or `const onAct = useCallback(\n (x) => ..., [])` rather than a deeply nested helper!
  const queue: OutlineSyntaxNode[] = [...declNode.namedChildren].filter(
    (c): c is OutlineSyntaxNode => c !== null,
  );
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (isFunctionNode(cur)) return cur;
    if (CLASS_CONTAINER_TYPES.has(cur.type)) {
      const ctor = findConstructorInClass(cur);
      if (ctor) return ctor;
    }
    for (const child of cur.namedChildren) {
      if (child) queue.push(child);
    }
  }
  return null;
};

const isAttributeOrDecoratorNode = (node: OutlineSyntaxNode): boolean =>
  node.type === "decorator" ||
  node.type === "attribute_item" ||
  node.type === "attribute_list" ||
  node.type === "attribute" ||
  node.type === "annotation" ||
  node.type === "marker_annotation";

const findTargetFunctionAtLine = (
  rootNode: OutlineSyntaxNode,
  targetLine: number,
): OutlineSyntaxNode | null => {
  const found: {
    exactLineFn: OutlineSyntaxNode | null;
    exactLineDecl: OutlineSyntaxNode | null;
    exactLineAttr: OutlineSyntaxNode | null;
    enclosingFn: OutlineSyntaxNode | null;
    enclosingClass: OutlineSyntaxNode | null;
  } = {
    exactLineFn: null,
    exactLineDecl: null,
    exactLineAttr: null,
    enclosingFn: null,
    enclosingClass: null,
  };

  const visit = (n: OutlineSyntaxNode): void => {
    const sLine = n.startPosition.row + 1;
    const eLine = nodeEndLine(n);
    if (eLine < targetLine || sLine > targetLine) return;

    if (sLine === targetLine) {
      if (isFunctionNode(n)) {
        // Outermost function starting on `targetLine` wins over default-param inner arrows
        if (!found.exactLineFn) found.exactLineFn = n;
      } else if (isAttributeOrDecoratorNode(n)) {
        if (!found.exactLineAttr) found.exactLineAttr = n;
      } else if (
        ASSIGN_DECL_TYPES.has(n.type) ||
        DECLARATION_WRAPPER_TYPES.has(n.type) ||
        CLASS_CONTAINER_TYPES.has(n.type) ||
        n.type === "lexical_declaration" ||
        n.type === "variable_declaration" ||
        n.type === "decorated_definition"
      ) {
        if (!found.exactLineDecl) found.exactLineDecl = n;
      }
    }

    if (isFunctionNode(n)) {
      if (!found.enclosingFn) {
        found.enclosingFn = n;
      } else {
        const prevS = found.enclosingFn.startPosition.row + 1;
        if (sLine > prevS || (sLine === prevS && n.endIndex < found.enclosingFn.endIndex)) {
          found.enclosingFn = n;
        }
      }
    } else if (
      CLASS_CONTAINER_TYPES.has(n.type) &&
      (sLine === targetLine || !found.enclosingClass)
    ) {
      found.enclosingClass = n;
    }

    for (const c of n.namedChildren) {
      if (c) visit(c);
    }
  };
  visit(rootNode);

  if (found.exactLineFn) return found.exactLineFn;

  if (found.exactLineDecl) {
    const fromDecl = findFirstCallableInDeclaration(found.exactLineDecl);
    if (fromDecl) return fromDecl;
  }

  const attrNode = found.exactLineAttr;
  if (attrNode) {
    // Check parent (`decorated_definition`) or subsequent named siblings (`#[inline]\npub fn foo`)
    const parent = attrNode.parent;
    if (parent) {
      if (parent.type === "decorated_definition" || DECLARATION_WRAPPER_TYPES.has(parent.type)) {
        const fromParent = findFirstCallableInDeclaration(parent);
        if (fromParent) return fromParent;
      }
      const siblings = parent.namedChildren;
      const idx = siblings.findIndex((s: OutlineSyntaxNode | null) => s?.id === attrNode.id);
      if (idx !== -1) {
        for (let i = idx + 1; i < siblings.length; i++) {
          const sib = siblings[i];
          if (!sib) continue;
          if (isAttributeOrDecoratorNode(sib) || isTrivia(sib)) continue;
          const fromSib = findFirstCallableInDeclaration(sib);
          if (fromSib) return fromSib;
          break;
        }
      }
    }
  }

  if (found.enclosingFn) return found.enclosingFn;
  if (found.enclosingClass) return findConstructorInClass(found.enclosingClass);
  return null;
};

const selectParamBinding = (
  matchedParam: ExtractedParam,
  memberName: string | undefined,
): { chosenBinding: ExtractedBinding | null; nextMemberName: string | undefined } => {
  if (!memberName) {
    return { chosenBinding: matchedParam.bindings[0] ?? null, nextMemberName: undefined };
  }
  const destructuredHit = matchedParam.bindings.find(
    (b) =>
      !b.isRest &&
      (b.propName === memberName ||
        (b.propName === undefined && matchedParam.isObjectPattern && b.name === memberName)),
  );
  if (destructuredHit) {
    return { chosenBinding: destructuredHit, nextMemberName: undefined };
  }
  if (matchedParam.isObjectPattern) {
    const restBinding = matchedParam.bindings.find((b) => b.isRest) ?? null;
    return { chosenBinding: restBinding, nextMemberName: restBinding ? memberName : undefined };
  }
  return { chosenBinding: matchedParam.bindings[0] ?? null, nextMemberName: memberName };
};

const extractClickedPropertyEntry = (
  node: OutlineSyntaxNode,
): {
  propName: string;
  entryNode: OutlineSyntaxNode;
  valueNode: OutlineSyntaxNode | null;
} | null => {
  const parent = node.parent;
  if (!parent) return null;

  // Object literal key (`foo({ a: "", b: 2 })` or `const x = { b: 2 }`)
  if (
    OBJECT_PAIR_TYPES.has(parent.type) &&
    parent.type !== "shorthand_property_identifier" &&
    parent.type !== "shorthand_field_initializer"
  ) {
    const keyNode =
      parent.childForFieldName("key") ??
      parent.childForFieldName("field") ??
      parent.namedChildren[0];
    if (keyNode && keyNode.id === node.id) {
      const rawKey = keyNode.text.trim();
      const propName =
        rawKey.startsWith('"') || rawKey.startsWith("'") ? decodeJsStringLiteral(rawKey) : rawKey;
      const valNode =
        parent.childForFieldName("value") ??
        parent.namedChildren[parent.namedChildren.length - 1] ??
        null;
      if (propName) {
        return {
          propName,
          entryNode: parent,
          valueNode: valNode && valNode.id !== keyNode.id ? valNode : null,
        };
      }
    }
  }

  // JSX attribute name (`<Card b={2} />`)
  if (parent.type === "jsx_attribute" && parent.namedChildren[0]?.id === node.id) {
    const propName = node.text.trim();
    const rawVal = parent.namedChildren[1] ?? null;
    const valNode =
      rawVal?.type === "jsx_expression" ? (rawVal.namedChildren[0] ?? rawVal) : rawVal;
    if (propName) {
      return { propName, entryNode: parent, valueNode: valNode };
    }
  }

  // Keyword argument name (`foo(a="", b=2)`)
  if (KEYWORD_ARG_TYPES.has(parent.type) && parent.childForFieldName("name")?.id === node.id) {
    const propName = node.text.trim();
    const valNode =
      parent.childForFieldName("value") ??
      parent.childForFieldName("expression") ??
      parent.namedChildren[parent.namedChildren.length - 1] ??
      null;
    if (propName) {
      return {
        propName,
        entryNode: parent,
        valueNode: valNode && valNode.id !== node.id ? valNode : null,
      };
    }
  }

  return null;
};

const extractClickedParamTypeProperty = (
  node: OutlineSyntaxNode,
): { fnNode: OutlineSyntaxNode; paramIndex: number; propName: string } | null => {
  const parent = node.parent;
  if (!parent || parent.type !== "property_signature") return null;
  const nameField = parent.childForFieldName("name") ?? parent.namedChildren[0];
  if (!nameField || nameField.id !== node.id) return null;
  const propName = node.text.trim();
  if (!propName) return null;

  let cur: OutlineSyntaxNode | null = parent.parent;
  let paramCandidate: OutlineSyntaxNode | null = null;
  while (cur) {
    if (PARAM_WRAPPER_TYPES.has(cur.type) || PARAM_LIST_NODE_TYPES.has(cur.type)) {
      if (PARAM_WRAPPER_TYPES.has(cur.type)) paramCandidate = cur;
      if (PARAM_LIST_NODE_TYPES.has(cur.type)) break;
    }
    if (isFunctionNode(cur)) break;
    cur = cur.parent;
  }
  const fnNode = cur ? (isFunctionNode(cur) ? cur : findEnclosingFunction(cur)) : null;
  if (!fnNode || !paramCandidate) return null;
  const params = extractFunctionParams(fnNode);
  const matched = params.find(
    (p) => p.rawNode.id === paramCandidate.id || isNodeWithin(paramCandidate, p.rawNode),
  );
  if (!matched) return null;
  return { fnNode, paramIndex: matched.index, propName };
};

const findFirstIdentOnRow = (node: OutlineSyntaxNode, row: number): OutlineSyntaxNode | null => {
  if (node.endPosition.row < row || node.startPosition.row > row) return null;
  if (isInNonCodeContext(node)) return null;
  if (IDENT_LEAF_TYPES.has(node.type) && node.startPosition.row === row) {
    return node;
  }
  for (const c of node.namedChildren) {
    if (!c) continue;
    const hit = findFirstIdentOnRow(c, row);
    if (hit) return hit;
  }
  return null;
};

const snapDeclarationTargetOnLine = (
  rootNode: OutlineSyntaxNode,
  row: number,
): OutlineSyntaxNode | null => {
  const visit = (n: OutlineSyntaxNode): OutlineSyntaxNode | null => {
    if (n.endPosition.row < row || n.startPosition.row > row) return null;
    if (isInNonCodeContext(n)) return null;

    if (n.startPosition.row === row) {
      if (isFunctionNode(n) || CLASS_CONTAINER_TYPES.has(n.type)) {
        const nameNode = n.childForFieldName("name") ?? n.childForFieldName("type") ?? null;
        if (nameNode) {
          const hit = findFirstIdentOnRow(nameNode, row);
          if (hit) return hit;
        }
      }
      if (ASSIGN_DECL_TYPES.has(n.type)) {
        const lhs =
          n.childForFieldName("name") ??
          n.childForFieldName("pattern") ??
          n.childForFieldName("left") ??
          n.childForFieldName("declarator");
        if (lhs) {
          const bindings = extractLhsBindings(lhs);
          const firstOnRow = bindings.find((b) => b.node.startPosition.row === row);
          if (firstOnRow) return firstOnRow.node;
          const hit = findFirstIdentOnRow(lhs, row);
          if (hit) return hit;
        }
      }
      const genericName = n.childForFieldName("name");
      if (
        genericName &&
        !CALL_NODE_TYPES.has(n.type) &&
        !MEMBER_NODE_TYPES.has(n.type) &&
        genericName.startPosition.row === row
      ) {
        const hit = findFirstIdentOnRow(genericName, row);
        if (hit) return hit;
      }
    }

    for (const c of n.namedChildren) {
      if (!c) continue;
      const hit = visit(c);
      if (hit) return hit;
    }
    return null;
  };

  return visit(rootNode) ?? findFirstIdentOnRow(rootNode, row);
};

export const sliceFlowInAst = (
  rootNode: ScopeSyntaxNode,
  text: string,
  scopeTree: ScopeTree | null,
  query: FlowSliceQuery,
): FlowSliceResult | null => {
  if (
    !Number.isInteger(query.line) ||
    query.line < 1 ||
    !Number.isInteger(query.column) ||
    query.column < 0
  ) {
    return null;
  }

  const lines = text.split(/\r?\n/);
  const isElementCarrier = Boolean(query.elementCarrier);

  // Case 1: Entered via `paramIndex` (e.g. expanding a `"call"` edge into a callee function)
  let targetNode: OutlineSyntaxNode | null = null;
  let effectiveMemberName = query.memberName;
  let resolvedParamIndex = query.paramIndex;

  if (query.paramIndex !== undefined) {
    let directParamHit = false;
    if (query.column > 0) {
      const candidateTok = findDeepestTokenAt(rootNode, query.line - 1, query.column);
      if (candidateTok && !isInNonCodeContext(candidateTok)) {
        const ownerFn = findEnclosingFunction(candidateTok);
        if (ownerFn) {
          const matched = findMatchingParamIndex(ownerFn, candidateTok);
          if (matched && matched.paramIndex === query.paramIndex) {
            targetNode = candidateTok;
            resolvedParamIndex = matched.paramIndex;
            directParamHit = true;
          }
        }
      }
    }

    if (!directParamHit) {
      const fnNode = findTargetFunctionAtLine(rootNode, query.line);
      if (!fnNode) return null;
      const params = extractFunctionParams(fnNode);
      const matchedParam = params[query.paramIndex];
      const selected = matchedParam
        ? selectParamBinding(matchedParam, effectiveMemberName)
        : { chosenBinding: null, nextMemberName: effectiveMemberName };
      resolvedParamIndex = matchedParam?.index;
      const chosenNode = selected.chosenBinding?.node;
      if (!chosenNode) {
        const fnInfo = getFunctionNameAndKind(fnNode);
        const focusNode = matchedParam?.rawNode ?? fnInfo.nameNode ?? fnNode;
        const focusLine = focusNode.startPosition.row + 1;
        const focusCol = focusNode.startPosition.column;
        return {
          focus: {
            line: focusLine,
            column: focusCol,
            symbolName: fnInfo.name,
            bindingName: fnInfo.name,
            ...(effectiveMemberName ? { memberName: effectiveMemberName } : {}),
            kind: "parameter",
            expression: lineSnippetAt(lines, focusLine, fnNode.text),
            ...(resolvedParamIndex !== undefined ? { paramIndex: resolvedParamIndex } : {}),
            scopeStartLine: fnNode.startPosition.row + 1,
            enclosingSymbol: {
              name: fnInfo.name,
              kind: fnInfo.kind,
              startLine: fnNode.startPosition.row + 1,
              endLine: Math.max(fnNode.startPosition.row + 1, nodeEndLine(fnNode)),
            },
          },
          appearances: [],
          initialAppearanceIndex: 0,
          ...(query.hasBlankedLines ? { hasBlankedLines: true } : {}),
        };
      }

      targetNode = chosenNode;
      effectiveMemberName = selected.nextMemberName;
    }
    if (!targetNode) return null;
  } else {
    targetNode = findDeepestTokenAt(rootNode, query.line - 1, query.column);
    if (
      query.column === 0 &&
      (!targetNode || isInNonCodeContext(targetNode) || !IDENT_LEAF_TYPES.has(targetNode.type))
    ) {
      const snapped = snapDeclarationTargetOnLine(rootNode, query.line - 1);
      if (snapped) targetNode = snapped;
    }
    if (!targetNode || isInNonCodeContext(targetNode)) return null;
    if (targetNode.parent?.type === "variable_name") {
      targetNode = targetNode.parent;
    }

    // Clicked directly on an inline parameter type property (`({ a, ...params }: { a: string; b: number })`)
    const paramTypeProp = extractClickedParamTypeProperty(targetNode);
    if (paramTypeProp) {
      const params = extractFunctionParams(paramTypeProp.fnNode);
      const matchedParam = params[paramTypeProp.paramIndex];
      if (matchedParam) {
        const selected = selectParamBinding(matchedParam, paramTypeProp.propName);
        if (selected.chosenBinding) {
          targetNode = selected.chosenBinding.node;
          effectiveMemberName = selected.nextMemberName;
          resolvedParamIndex = matchedParam.index;
        }
      }
    } else {
      // Clicked directly on an object-literal property key / JSX prop / keyword arg (`foo({ a: "", b: 2 })`)
      const propEntry = extractClickedPropertyEntry(targetNode);
      if (propEntry) {
        const focusLine = targetNode.startPosition.row + 1;
        const focusCol = targetNode.startPosition.column;
        const edges: FlowRawEdge[] = [];
        const startNode = propEntry.valueNode ?? propEntry.entryNode;
        emitDownwardFlowFromStart(
          startNode,
          targetNode,
          propEntry.propName,
          undefined,
          rootNode,
          scopeTree,
          lines,
          focusLine,
          focusCol,
          { forceControls: false, defaultRole: "arg" },
          edges,
        );
        if (propEntry.valueNode) {
          collectUpwardEdgesFromRhs(
            propEntry.valueNode,
            propEntry.propName,
            focusLine,
            focusCol,
            edges,
            rootNode,
            scopeTree,
          );
        }
        const propScopeFn = findEnclosingFunction(targetNode);
        const propScopeClass = findEnclosingClass(targetNode);
        return {
          focus: {
            line: focusLine,
            column: focusCol,
            symbolName: propEntry.propName,
            bindingName: propEntry.propName,
            kind: "property",
            expression: lineSnippetAt(lines, focusLine, propEntry.entryNode.text),
            scopeStartLine: propScopeFn
              ? propScopeFn.startPosition.row + 1
              : propScopeClass
                ? propScopeClass.startPosition.row + 1
                : 0,
            enclosingSymbol: extractEnclosingSymbol(targetNode),
          },
          appearances: [
            (() => {
              const { excerpt, excerptSpan } = excerptWithSpanAt(
                lines,
                focusLine,
                focusCol,
                targetNode.endPosition.column,
                propEntry.entryNode.text,
              );
              return {
                line: focusLine,
                col: focusCol,
                endCol: targetNode.endPosition.column,
                role: edges.some((e) => e.direction === "down" && e.kind === "call")
                  ? ("arg" as const)
                  : ("def" as const),
                excerpt,
                ...(excerptSpan ? { excerptSpan } : {}),
                statementRange: computeStatementRange(targetNode),
                edges,
              };
            })(),
          ],
          initialAppearanceIndex: 0,
          ...(query.hasBlankedLines ? { hasBlankedLines: true } : {}),
        };
      }
    }
  }

  const receiverNames = getEnclosingReceiverNames(targetNode);
  const receiverAccess = extractReceiverFieldAccess(targetNode, receiverNames);

  // If clicked on `b` in `params.b` (where `params` is a local/param object, NOT `this`/`self`),
  // bind to `params` with `effectiveMemberName = "b"`!
  if (
    !receiverAccess &&
    !effectiveMemberName &&
    targetNode.parent &&
    MEMBER_NODE_TYPES.has(targetNode.parent.type)
  ) {
    const { objectNode, propNode } = getMemberParts(targetNode.parent);
    const unwrappedObj = unwrapSyntaxExpression(objectNode);
    if (
      propNode &&
      propNode.id === targetNode.id &&
      unwrappedObj &&
      IDENT_LEAF_TYPES.has(unwrappedObj.type) &&
      !receiverNames.has(unwrappedObj.text.trim().replace(/^\$/, ""))
    ) {
      effectiveMemberName = propNode.text.trim();
      targetNode = unwrappedObj;
    }
  }

  // Case 2: Class field focus (`this.token`, `self.token`, `@token`, Go `s.token`)
  if (receiverAccess) {
    const fieldName = receiverAccess.fieldName;
    const enclosingClass = findEnclosingClass(receiverAccess.fieldNode);
    const enclosingFn = findEnclosingFunction(receiverAccess.fieldNode);
    const goRecv = enclosingFn ? getGoReceiverInfo(enclosingFn) : {};
    const accesses = findAllClassFieldAccesses(
      rootNode,
      enclosingClass,
      goRecv.receiverType,
      fieldName,
    );

    const focusLine = receiverAccess.fieldNode.startPosition.row + 1;
    const focusCol = receiverAccess.fieldNode.startPosition.column;
    const trackedName = `this.${fieldName}`;
    const rawAppearances: FlowAppearance[] = [];
    const accessors = findClassAccessors(enclosingClass, fieldName);

    for (const a of accesses) {
      const fnInfo = a.enclosingFn ? getFunctionNameAndKind(a.enclosingFn) : null;
      const inMethod = fnInfo && fnInfo.name !== "<anonymous>" ? `${fnInfo.name}()` : undefined;
      const rhs =
        a.access.isWrite && a.access.writeAssignNode
          ? (a.access.writeAssignNode.childForFieldName("right") ??
            a.access.writeAssignNode.childForFieldName("value") ??
            undefined)
          : undefined;
      const app = buildAppearanceForOccurrence(
        a.access.fieldNode,
        trackedName,
        undefined,
        rootNode,
        scopeTree,
        lines,
        focusLine,
        focusCol,
        {
          isDef: false,
          isWrite: a.access.isWrite,
          ...(isElementCarrier ? { isElementCarrier: true } : {}),
          ...(inMethod ? { inMethod } : {}),
          ...(rhs ? { rhsOverride: rhs } : {}),
        },
      );

      if (!a.access.isWrite && accessors.getters.length > 0) {
        for (const getter of accessors.getters) {
          const prevLen = app.edges.length;
          for (const { value } of functionResults(getter)) {
            collectUpwardEdgesFromRhs(
              value,
              trackedName,
              app.line,
              app.col,
              app.edges,
              rootNode,
              scopeTree,
            );
          }
          if (app.edges.length === prevLen) {
            const gInfo = getFunctionNameAndKind(getter);
            const gNode = gInfo.nameNode ?? getter;
            app.edges.push({
              kind: "return",
              direction: "up",
              label: `← get ${fieldName}()`,
              confidence: "exact",
              targetKind: "local",
              targetLine: gNode.startPosition.row + 1,
              targetColumn: gNode.startPosition.column,
              targetSymbol: `get ${fieldName}()`,
              targetBindingName: fieldName,
              targetEnclosingStartLine: getEnclosingClassStartLine(getter),
              transferLabel: `from get ${fieldName}()`,
            });
          }
        }
      }

      if (a.access.isWrite && accessors.setters.length > 0) {
        for (const setter of accessors.setters) {
          const p0 = extractFunctionParams(setter)[0]?.bindings[0];
          if (p0) {
            app.edges.push({
              kind: "call",
              direction: "down",
              label: `→ set ${fieldName}(${p0.name})`,
              confidence: "exact",
              targetKind: "local",
              targetLine: p0.node.startPosition.row + 1,
              targetColumn: p0.node.startPosition.column,
              targetSymbol: p0.name,
              targetBindingName: p0.name,
              targetEnclosingStartLine: computeTargetScopeStartLine(p0.node, rootNode, scopeTree),
              transferLabel: `setter ${fieldName}`,
            });
          }
        }
      }

      // Attach TS constructor parameter properties (`constructor(private readonly foo: string)`)
      // as `up` alias edges on writes or first access if applicable
      if (a.access.isWrite && enclosingClass) {
        const scanCtor = (n: OutlineSyntaxNode): void => {
          if (n.id !== enclosingClass.id && CLASS_CONTAINER_TYPES.has(n.type)) return;
          if (isFunctionNode(n)) {
            const params = extractFunctionParams(n);
            for (const p of params) {
              if (p.isConstructorProperty) {
                const match = p.bindings.find((b) => b.name === fieldName);
                if (match) {
                  const pLine = match.node.startPosition.row + 1;
                  const pCol = match.node.startPosition.column;
                  app.edges.push({
                    kind: "alias",
                    direction: "up",
                    label: `← ${match.name}`,
                    confidence: "exact",
                    targetKind: "local",
                    targetLine: pLine,
                    targetColumn: pCol,
                    targetSymbol: match.name,
                    targetBindingName: match.name,
                    targetEnclosingStartLine: getEnclosingClassStartLine(match.node),
                    transferLabel: `assigned to ${trackedName}`,
                  });
                }
              }
            }
          }
          for (const c of n.namedChildren) {
            if (c) scanCtor(c);
          }
        };
        scanCtor(enclosingClass);
      }

      rawAppearances.push(app);
    }

    // Also include TS constructor parameter property itself when no explicit `this.foo =` write exists
    if (enclosingClass && rawAppearances.every((a) => a.role !== "write")) {
      const scanCtor = (n: OutlineSyntaxNode): void => {
        if (n.id !== enclosingClass.id && CLASS_CONTAINER_TYPES.has(n.type)) return;
        if (isFunctionNode(n)) {
          const params = extractFunctionParams(n);
          for (const p of params) {
            if (p.isConstructorProperty) {
              const match = p.bindings.find((b) => b.name === fieldName);
              if (match) {
                const fnInfo = getFunctionNameAndKind(n);
                rawAppearances.push(
                  buildAppearanceForOccurrence(
                    match.node,
                    match.name,
                    undefined,
                    rootNode,
                    scopeTree,
                    lines,
                    focusLine,
                    focusCol,
                    {
                      isDef: true,
                      isWrite: false,
                      ...(isElementCarrier ? { isElementCarrier: true } : {}),
                      inMethod: `${fnInfo.name}()`,
                      paramOrigin: {
                        fnName: fnInfo.name,
                        fnLine: n.startPosition.row + 1,
                        fnColumn: (fnInfo.nameNode ?? n).startPosition.column,
                        paramIndex: p.index,
                        takes: parameterTakes(n, params)[p.index] ?? [],
                        isMethod: fnInfo.isMethod,
                        ...(fnInfo.className ? { className: fnInfo.className } : {}),
                      },
                    },
                  ),
                );
              }
            }
          }
        }
        for (const c of n.namedChildren) {
          if (c) scanCtor(c);
        }
      };
      scanCtor(enclosingClass);
    }

    const { appearances, initialAppearanceIndex } = finalizeAppearances(
      rawAppearances,
      focusLine,
      focusCol,
    );

    const className = enclosingClass ? getClassName(enclosingClass) : goRecv.receiverType;
    const classEnclosing: RabbitHoleEnclosingSymbol | undefined =
      enclosingClass && className
        ? {
            name: className,
            kind: "class",
            startLine: enclosingClass.startPosition.row + 1,
            endLine: Math.max(enclosingClass.startPosition.row + 1, nodeEndLine(enclosingClass)),
          }
        : extractEnclosingSymbol(receiverAccess.fieldNode);

    return {
      focus: {
        line: focusLine,
        column: focusCol,
        symbolName: isElementCarrier ? `${trackedName}[]` : trackedName,
        bindingName: trackedName,
        memberName: fieldName,
        ...(isElementCarrier ? { elementCarrier: true } : {}),
        kind: "field",
        expression: lineSnippetAt(lines, focusLine, receiverAccess.accessNode.text),
        scopeStartLine: classEnclosing?.startLine ?? 0,
        ...(classEnclosing ? { enclosingSymbol: classEnclosing } : {}),
      },
      appearances,
      initialAppearanceIndex,
      ...(query.hasBlankedLines ? { hasBlankedLines: true } : {}),
    };
  }

  // Case 3: Local / parameter / module variable binding
  let binding = scopeTree
    ? resolveWithScopeTree(scopeTree, targetNode)
    : resolveLexicalFallback(rootNode, targetNode);

  // Special case: clicked directly on a call expression's callee identifier (when not a local/param binding)
  if ((!binding || (!binding.isParameter && binding.declNodes.length === 0)) && targetNode.parent) {
    let callCandidate: OutlineSyntaxNode | null = targetNode.parent;
    if (MEMBER_NODE_TYPES.has(callCandidate.type)) callCandidate = callCandidate.parent;
    if (callCandidate && CALL_NODE_TYPES.has(callCandidate.type)) {
      const parts = extractCalleeParts(callCandidate);
      if (parts && parts.calleeIdentNode.id === targetNode.id) {
        const focusLine = targetNode.startPosition.row + 1;
        const focusCol = targetNode.startPosition.column;
        const edges: FlowRawEdge[] = [];
        collectUpwardEdgesFromRhs(
          callCandidate,
          parts.calleeName,
          focusLine,
          focusCol,
          edges,
          rootNode,
          scopeTree,
        );
        const callScopeFn = findEnclosingFunction(targetNode);
        const callScopeClass = findEnclosingClass(targetNode);
        return {
          focus: {
            line: focusLine,
            column: focusCol,
            symbolName: `${parts.calleeName}()`,
            bindingName: parts.calleeName,
            kind: "function",
            expression: lineSnippetAt(lines, focusLine, callCandidate.text),
            scopeStartLine: callScopeFn
              ? callScopeFn.startPosition.row + 1
              : callScopeClass
                ? callScopeClass.startPosition.row + 1
                : 0,
            enclosingSymbol: extractEnclosingSymbol(targetNode),
          },
          appearances: [
            (() => {
              const { excerpt, excerptSpan } = excerptWithSpanAt(
                lines,
                focusLine,
                focusCol,
                targetNode.endPosition.column,
                callCandidate.text,
              );
              return {
                line: focusLine,
                col: focusCol,
                endCol: targetNode.endPosition.column,
                role: "read" as const,
                excerpt,
                ...(excerptSpan ? { excerptSpan } : {}),
                statementRange: computeStatementRange(targetNode),
                edges,
              };
            })(),
          ],
          initialAppearanceIndex: 0,
          ...(query.hasBlankedLines ? { hasBlankedLines: true } : {}),
        };
      }
    }
  }

  if (!binding) {
    if (!IDENT_LEAF_TYPES.has(targetNode.type)) return null;
    binding = resolveLexicalFallback(rootNode, targetNode);
    if (!binding) return null;
  }

  const occurrences = collectBindingOccurrences(binding);
  const declIdSet = new Set(binding.declNodes.map((n) => n.id));
  const filteredOccurrences = effectiveMemberName
    ? occurrences.filter((occ) => {
        if (declIdSet.has(occ.id)) return true;
        const { skipped } = unwrapMemberTargetForMemberTrace(occ, effectiveMemberName);
        if (skipped) return false;
        // Skip `const { other } = params` when `other` does not match `effectiveMemberName` and has no `...rest`
        const p = occ.parent;
        if (p && ASSIGN_DECL_TYPES.has(p.type)) {
          const rhs =
            p.childForFieldName("value") ??
            p.childForFieldName("right") ??
            p.namedChildren[p.namedChildren.length - 1];
          const lhs =
            p.childForFieldName("name") ??
            p.childForFieldName("pattern") ??
            p.childForFieldName("left") ??
            p.childForFieldName("declarator");
          if (rhs && lhs && rhs.id === occ.id && OBJECT_PATTERN_TYPES.has(lhs.type)) {
            const lbs = extractLhsBindings(lhs);
            const hasMatch = lbs.some(
              (lb) => lb.isRest || (lb.propName ?? lb.name) === effectiveMemberName,
            );
            if (!hasMatch) return false;
          }
        }
        return true;
      })
    : occurrences;

  const focusAnchor = targetNode;
  const focusLine = focusAnchor.startPosition.row + 1;
  const focusCol = focusAnchor.startPosition.column;

  let paramOrigin: FlowParamOrigin | undefined;
  if (binding.isParameter && binding.paramIndex !== undefined) {
    const fnNode = findEnclosingFunction(binding.declNodes[0] ?? targetNode);
    if (fnNode) {
      const fnInfo = getFunctionNameAndKind(fnNode);
      if (fnInfo.name !== "<anonymous>") {
        let originMemberName = effectiveMemberName;
        const params = extractFunctionParams(fnNode);
        const matchedP = params[binding.paramIndex];
        if (!originMemberName && binding.declNodes[0]) {
          if (matchedP?.isObjectPattern) {
            const matchedB = matchedP.bindings.find(
              (b) => !b.isRest && b.node.id === binding.declNodes[0]!.id,
            );
            if (matchedB) {
              originMemberName = matchedB.propName ?? matchedB.name;
            }
          }
        }
        const takes = parameterTakes(fnNode, params)[binding.paramIndex] ?? [];
        paramOrigin = {
          fnName: fnInfo.name,
          fnLine: fnNode.startPosition.row + 1,
          fnColumn: (fnInfo.nameNode ?? fnNode).startPosition.column,
          paramIndex: binding.paramIndex,
          // One entry of `**named` is an argument by itself.
          ...(matchedP?.isDictRest && originMemberName
            ? { takes: takenByName(takes, originMemberName) }
            : { takes, ...(originMemberName ? { memberName: originMemberName } : {}) }),
          isMethod: fnInfo.isMethod,
          ...(declaredReceiver(fnNode) ? { takesReceiver: true } : {}),
          ...(fnInfo.className ? { className: fnInfo.className } : {}),
        };
      }
    }
  }

  const rawAppearances: FlowAppearance[] = filteredOccurrences.map((occ) => {
    const isDef = declIdSet.has(occ.id);
    const isWrite = !isDef && isAssignmentLhs(occ).isWrite;
    return buildAppearanceForOccurrence(
      occ,
      binding.name,
      effectiveMemberName,
      rootNode,
      scopeTree,
      lines,
      focusLine,
      focusCol,
      {
        isDef,
        isWrite,
        ...(isElementCarrier ? { isElementCarrier: true } : {}),
        ...(isDef && paramOrigin ? { paramOrigin } : {}),
        ...(isDef && binding.isImport ? { isImport: true } : {}),
        ...(isDef && binding.isConstructorProperty ? { isConstructorProperty: true } : {}),
      },
    );
  });

  const { appearances, initialAppearanceIndex } = finalizeAppearances(
    rawAppearances,
    focusLine,
    focusCol,
  );

  const baseSymbolName = effectiveMemberName
    ? `${binding.name}.${effectiveMemberName}`
    : binding.name;
  const scopeStartLine =
    binding.searchRoot.id === rootNode.id ? 0 : binding.searchRoot.startPosition.row + 1;
  return {
    focus: {
      line: focusLine,
      column: focusCol,
      symbolName: isElementCarrier ? `${baseSymbolName}[]` : baseSymbolName,
      bindingName: binding.name,
      ...(effectiveMemberName ? { memberName: effectiveMemberName } : {}),
      ...(isElementCarrier ? { elementCarrier: true } : {}),
      kind: binding.isParameter ? "parameter" : "variable",
      expression: lineSnippetAt(lines, focusLine, focusAnchor.parent?.text ?? focusAnchor.text),
      ...(resolvedParamIndex !== undefined ? { paramIndex: resolvedParamIndex } : {}),
      scopeStartLine,
      enclosingSymbol: extractEnclosingSymbol(focusAnchor),
    },
    appearances,
    initialAppearanceIndex,
    ...(query.hasBlankedLines ? { hasBlankedLines: true } : {}),
  };
};

/* ------------------------------------------------------------------ *
 * Verified AST Call Site Extractor (for cross-file `up` & `return`)  *
 * ------------------------------------------------------------------ */

const pickArgIdentNode = (exprNode: OutlineSyntaxNode): OutlineSyntaxNode | null => {
  const unwrapped = unwrapExpr(exprNode);
  if (!unwrapped) return null;

  if (CALL_NODE_TYPES.has(unwrapped.type)) {
    const parts = extractCalleeParts(unwrapped);
    return parts?.calleeIdentNode ?? null;
  }

  if (MEMBER_NODE_TYPES.has(unwrapped.type)) {
    const { objectNode, propNode } = getMemberParts(unwrapped);
    if (objectNode) {
      const objText = objectNode.text.trim().replace(/^\$/, "");
      if (getEnclosingReceiverNames(unwrapped).has(objText) && propNode) {
        return propNode;
      }
      return pickArgIdentNode(objectNode) ?? propNode;
    }
  }

  if (IDENT_LEAF_TYPES.has(unwrapped.type) && IDENT_TEXT_RE.test(unwrapped.text.trim())) {
    return unwrapped;
  }

  // Expression like `a + b` or `{ token: raw }` -> first non-receiver identifier inside
  let found: OutlineSyntaxNode | null = null;
  const walk = (n: OutlineSyntaxNode): void => {
    if (found || isInNonCodeContext(n) || isInNonValuePosition(n)) return;
    if (IDENT_LEAF_TYPES.has(n.type) && IDENT_TEXT_RE.test(n.text.trim())) {
      if (!RECEIVER_IDENT_NAMES.has(n.text.trim()) && isIdentInReferencePosition(n)) {
        found = n;
        return;
      }
    }
    for (const c of n.namedChildren) {
      if (c) walk(c);
    }
  };
  walk(unwrapped);
  return found;
};

const extractCallSiteContinuation = (
  callExprNode: OutlineSyntaxNode,
  lines: readonly string[],
): {
  readonly captures: VerifiedCallSiteCapture[];
  readonly directReturn?: VerifiedCallSite["directReturn"];
  readonly directOuterCall?: VerifiedCallSite["directOuterCall"];
} => {
  const captures: VerifiedCallSiteCapture[] = [];
  let directReturn: VerifiedCallSite["directReturn"];
  let directOuterCall: VerifiedCallSite["directOuterCall"];

  let cur: OutlineSyntaxNode | null = callExprNode;
  while (cur && cur.parent) {
    const parent: OutlineSyntaxNode = cur.parent;
    if (ASSIGN_DECL_TYPES.has(parent.type)) {
      const rhs = parent.childForFieldName("value") ?? parent.childForFieldName("right");
      const lhs = assignedPattern(parent);
      if (rhs && lhs && (rhs.id === cur.id || isNodeWithin(cur, rhs))) {
        const recvNames = getEnclosingReceiverNames(parent);
        const lhsUnwrapped = unwrapSingleLhs(lhs);
        const fieldCheck =
          lhsUnwrapped && lhsUnwrapped.type === "instance_variable"
            ? lhsUnwrapped
            : lhsUnwrapped && MEMBER_NODE_TYPES.has(lhsUnwrapped.type)
              ? getMemberParts(lhsUnwrapped).propNode
              : null;
        const fieldAcc = fieldCheck ? extractReceiverFieldAccess(fieldCheck, recvNames) : null;
        if (fieldAcc) {
          captures.push({
            name: `this.${fieldAcc.fieldName}`,
            line: fieldAcc.fieldNode.startPosition.row + 1,
            column: fieldAcc.fieldNode.startPosition.column,
            memberName: fieldAcc.fieldName,
          });
        } else {
          const held = partHolding(rhs, callExprNode);
          const callee = extractCalleeParts(callExprNode)?.calleeIdentNode;
          const isWhole = callee !== undefined && isWholeValue(rhs, callee);
          for (const lb of extractLhsBindings(lhs)) {
            const taken = partTaken(lb.node, lhs);
            if (!partsMeet(held?.part, taken)) continue;
            captures.push({
              name: lb.name,
              line: lb.node.startPosition.row + 1,
              column: lb.node.startPosition.column,
              ...(taken && isWhole && !held ? { part: taken } : {}),
            });
          }
        }
      }
      break;
    }
    if (RETURN_NODE_TYPES.has(parent.type)) {
      const retLine = parent.startPosition.row + 1;
      directReturn = {
        line: retLine,
        column: parent.startPosition.column,
        expression: lineSnippetAt(lines, retLine, parent.text),
      };
      break;
    }
    if (CALL_NODE_TYPES.has(parent.type)) {
      const outerParts = extractCalleeParts(parent);
      if (
        outerParts &&
        outerParts.argsContainer &&
        isNodeWithin(callExprNode, outerParts.argsContainer)
      ) {
        const argIndex = outerParts.argNodes.findIndex(
          (a) => a.id === callExprNode.id || isNodeWithin(callExprNode, a),
        );
        if (argIndex !== -1) {
          const outerLine = parent.startPosition.row + 1;
          directOuterCall = {
            calleeName: outerParts.calleeName,
            calleeLine: outerParts.calleeIdentNode.startPosition.row + 1,
            calleeColumn: outerParts.calleeIdentNode.startPosition.column,
            argIndex,
            expression: lineSnippetAt(lines, outerLine, parent.text),
          };
        }
      } else if (
        outerParts &&
        outerParts.receiverNode &&
        isNodeWithin(callExprNode, outerParts.receiverNode) &&
        PROMISE_THEN_METHODS.has(outerParts.calleeName)
      ) {
        const cb = outerParts.argNodes[0];
        if (cb && isFunctionNode(cb)) {
          const cbBinding = extractFunctionParams(cb)[0]?.bindings[0];
          if (cbBinding) {
            captures.push({
              name: cbBinding.name,
              line: cbBinding.node.startPosition.row + 1,
              column: cbBinding.node.startPosition.column,
            });
          }
        }
      }
      break;
    }
    if (isFunctionNode(parent)) break;
    cur = parent;
  }

  return { captures, directReturn, directOuterCall };
};

/** The class that `receiver`, a `this` or `self`, is of, if it is that of the method around it. */
const ownClassOf = (
  receiver: OutlineSyntaxNode,
  scopeTree: ScopeTree | null,
): NominalTypeInfo | null => {
  let from = receiver;
  if (receiver.type === "identifier") {
    // Python's `self` is a name like others, which any function may declare. As a method's
    // receiver it has no place among the parameters.
    const binding = scopeTree && resolveWithScopeTree(scopeTree, receiver);
    if (
      !binding?.isParameter ||
      binding.paramIndex !== undefined ||
      writesTo(binding).length !== 1
    ) {
      return null;
    }
    from = findEnclosingFunction(binding.declNodes[0]!) ?? receiver;
    if (from.type !== "function_definition" || hasPythonDecorator(from, "staticmethod"))
      return null;
  }
  for (let n = from.parent; n; n = n.parent) {
    if (CLASS_CONTAINER_TYPES.has(n.type)) {
      return extractNominalTypeInfo(n.childForFieldName("name") ?? n.childForFieldName("type"));
    }
    // TypeScript's `run(this: Target)` says what it is called on.
    const said = n
      .childForFieldName("parameters")
      ?.namedChildren.find((p) => p?.childForFieldName("pattern")?.type === "this");
    if (said) return extractNominalTypeInfo(said.childForFieldName("type"));
    const isOfObject = n.type === "method_definition" && n.parent?.type === "object";
    if (isOfObject || REBINDS_THIS_FUNCTION_TYPES.has(n.type)) return null;
    if (from !== receiver && isFunctionNode(n)) return null;
  }
  return null;
};

/** The two names in `Client as Mixin` or `Mixin = sdk.Client`. */
const renameIn = (node: OutlineSyntaxNode): { from: string; to: string } | null => {
  const parts = node.namedChildren.filter((c) => c !== null);
  const isNewFirst = node.children?.some((c) => c?.type === "=") === true;
  if (!isNewFirst && !node.children?.some((c) => c?.type === "as")) return null;
  // The rest may be a type: `Mixin: TypeAlias = Client`.
  const [to, from] = isNewFirst ? [parts[0], parts.at(-1)] : [parts.at(-1), parts[0]];
  const names: string[] = [];
  const visit = (n: OutlineSyntaxNode): boolean => {
    if (IDENT_LEAF_TYPES.has(n.type) && n.namedChildren.length === 0) names.push(n.text.trim());
    else if (!RENAME_PART_TYPES.has(n.type) && !MEMBER_NODE_TYPES.has(n.type)) return false;
    return n.namedChildren.every((c) => c === null || visit(c));
  };
  const old = unwrapExpr(from ?? null);
  // `self.kind = Client` gives a member a value.
  if (!to || !IDENT_LEAF_TYPES.has(to.type) || !old || !visit(old)) return null;
  const [oldName, newName] = [names.at(-1), to.text.trim()];
  return oldName && oldName !== newName ? { from: oldName, to: newName } : null;
};

/** The name in `"fetch"`, or undefined if it isn't written there. */
const nameInQuotes = (node: OutlineSyntaxNode | null | undefined): string | undefined =>
  /^(["'`])([\p{L}\p{N}_$]+)\1$/u.exec(node?.text.trim() ?? "")?.[2];

/**
 * The members that `Object.assign(api, { fetch })` or `setattr(api, "fetch", f)` sets: undefined
 * for one that it doesn't name.
 */
const membersSetByCall = (node: OutlineSyntaxNode): (string | undefined)[] => {
  const parts = CALL_NODE_TYPES.has(node.type) ? extractCalleeParts(node) : null;
  const isNaming = parts !== null && MEMBER_NAMING_CALLS.has(parts.calleeName);
  if (!parts || (!isNaming && !MEMBER_COPYING_CALLS.has(parts.calleeName))) return [];
  const [target, ...given] = passedArguments(parts).map((a) => a.node);
  // `Object.assign(...all)` doesn't say what it is given, but `location.assign(url)` changes nothing.
  if (target && spreadOf(target)) return [undefined];
  if (isNaming) return [nameInQuotes(unwrapExpr(given[0] ?? null))];
  return given.map(unwrapExpr).flatMap((o) =>
    o?.type === "object"
      ? o.namedChildren
          .filter((c) => c !== null && !isTrivia(c))
          .map((member) => {
            const key =
              member?.childForFieldName("key") ?? member?.childForFieldName("name") ?? member;
            return key && IDENT_LEAF_TYPES.has(key.type) ? key.text.trim() : nameInQuotes(key);
          })
      : [undefined],
  );
};

/**
 * The types that a Go type has without a name, whose methods it gets. Null for `type A B` and an
 * interface, whose methods may come from elsewhere.
 */
const embeddedIn = (spec: OutlineSyntaxNode): OutlineSyntaxNode[] | null => {
  const type = spec.childForFieldName("type");
  if (!type) return null;
  if (type.type === "type_identifier") return GO_BASIC_TYPE_RE.test(type.text) ? [] : null;
  if (type.type !== "struct_type") return GO_PLAIN_TYPES.has(type.type) ? [] : null;
  const fields = type.namedChildren.find((c) => c?.type === "field_declaration_list");
  return (fields?.namedChildren ?? []).flatMap((f) =>
    f?.type === "field_declaration" && !f.childForFieldName("name")
      ? (f.childForFieldName("type") ?? [])
      : [],
  );
};

/** What `get client() {}` or Python's `@property def client(self)` is called, if `node` is one. */
const getterName = (node: OutlineSyntaxNode): string | undefined => {
  const isGetter =
    node.children?.some((c) => c?.type === "get") === true ||
    (node.type === "decorated_definition" && /^@(?:\w+\.)*\w*property\b/m.test(node.text));
  const getter = isGetter ? (node.childForFieldName("definition") ?? node) : null;
  return getter?.childForFieldName("name")?.text.trim();
};

/** What the file says about its classes. */
export const findFileClasses = (
  rootNode: OutlineSyntaxNode,
  scopeTree: ScopeTree | null,
): FileClasses => {
  const classes: FileClasses["classes"][number][] = [];
  const renames: FileClasses["renames"][number][] = [];
  const replaceable = new Set<string>();
  let isOpen = false;
  const baseAt = (
    { startPosition: { row, column } }: OutlineSyntaxNode,
    name: string,
  ): ValueType => ({
    name,
    line: row + 1,
    column,
  });
  const basesIn = (node: OutlineSyntaxNode): { bases: ValueType[]; isUnclear: boolean } => {
    if (KEYWORD_ARG_TYPES.has(node.type) || TYPE_ARGUMENTS_TYPES.has(node.type)) {
      return { bases: [], isUnclear: false };
    }
    if (CALL_NODE_TYPES.has(node.type)) return { bases: [], isUnclear: true };
    if (IDENT_LEAF_TYPES.has(node.type)) {
      const binding = scopeTree && resolveWithScopeTree(scopeTree, node);
      const name = binding?.importedName ?? node.text.trim();
      return {
        bases: [baseAt(node, name)],
        isUnclear:
          binding !== null &&
          (binding.isReassigned === true ||
            (!binding.isImport && binding.declNodes.some((d) => !declaresType(d)))),
      };
    }
    // `sdk.Client` names `Client`, and `Base[T]` names `Base`.
    if (MEMBER_NODE_TYPES.has(node.type)) {
      const { objectNode, propNode } = getMemberParts(node);
      const { isUnclear } = objectNode ? basesIn(objectNode) : { isUnclear: true };
      return { bases: propNode ? [baseAt(propNode, propNode.text.trim())] : [], isUnclear };
    }
    const parts =
      node.type === "subscript" ? [node.childForFieldName("value")] : node.namedChildren;
    const found = parts.flatMap((child) => (child ? [basesIn(child)] : []));
    return { bases: found.flatMap((f) => f.bases), isUnclear: found.some((f) => f.isUnclear) };
  };
  const visit = (node: OutlineSyntaxNode): void => {
    const name = CLASS_CONTAINER_TYPES.has(node.type) && getClassName(node);
    if (name) {
      const lists = node.namedChildren.filter((c) => c && BASE_LIST_TYPES.has(c.type));
      const embedded = node.type === "type_spec" ? embeddedIn(node) : [];
      const found = [node.childForFieldName("superclasses"), ...lists, ...(embedded ?? [])].flatMap(
        (list) => (list ? [basesIn(list)] : []),
      );
      classes.push({
        name,
        bases: found.flatMap((f) => f.bases),
        isUnclear: embedded === null || found.some((f) => f.isUnclear),
      });
    }
    const rename = RENAME_TYPES.has(node.type) && renameIn(node);
    if (rename) renames.push(rename);
    const set = membersSetByCall(node);
    if (MEMBER_NODE_TYPES.has(node.type) && isAssignmentLhs(node).isWrite) {
      const key = node.childForFieldName("index");
      const isNumber = key !== null && /^\d+$/.test(key.text.trim());
      if (!isNumber) set.push(key ? nameInQuotes(key) : getMemberParts(node).propNode?.text.trim());
    }
    for (const member of set) {
      if (member) replaceable.add(member);
      else isOpen = true;
    }
    const getter = getterName(node);
    if (getter) replaceable.add(getter);
    for (const child of node.namedChildren) if (child) visit(child);
  };
  visit(rootNode);
  const clause = rootNode.namedChildren.find((c) => c?.type === "package_clause");
  const packageName = clause?.namedChildren.find((c) => c && !isTrivia(c))?.text.trim();
  return {
    ...(packageName ? { packageName } : {}),
    classes,
    renames,
    replaceable: [...replaceable],
    isOpen,
  };
};

const isConstructorCallSiteMatch = (
  node: OutlineSyntaxNode,
  parts: CallParts,
  targetClassName: string,
): boolean => {
  if (NEW_EXPR_NODE_TYPES.has(node.type)) {
    return parts.calleeName === targetClassName;
  }
  if (!parts.isMethodCall && parts.calleeName === targetClassName) {
    return true;
  }
  if (parts.isMethodCall && CONSTRUCTOR_METHOD_NAMES.has(parts.calleeName) && parts.receiverNode) {
    return extractNominalTypeInfo(parts.receiverNode)?.name === targetClassName;
  }
  return false;
};

export const findVerifiedCallSites = (
  rootNode: OutlineSyntaxNode,
  text: string,
  targetFnName: string,
  scopeTree: ScopeTree | null,
  targetClassName?: string,
): VerifiedCallSite[] => {
  if (!targetFnName) return [];
  const lines = text.split(/\r?\n/);
  const sites: VerifiedCallSite[] = [];
  const isCtorTarget = Boolean(targetClassName && CONSTRUCTOR_METHOD_NAMES.has(targetFnName));

  const visit = (node: OutlineSyntaxNode): void => {
    if (isInNonCodeContext(node)) return;

    if (CALL_NODE_TYPES.has(node.type)) {
      const parts = extractCalleeParts(node);
      const matched =
        parts &&
        (isCtorTarget
          ? isConstructorCallSiteMatch(node, parts, targetClassName!)
          : parts.calleeName === targetFnName ||
            (/^[A-Z]/.test(targetFnName) &&
              parts.isMethodCall &&
              CONSTRUCTOR_METHOD_NAMES.has(parts.calleeName) &&
              parts.receiverNode !== null &&
              extractNominalTypeInfo(parts.receiverNode)?.name === targetFnName));

      if (parts && matched) {
        const callLine = parts.calleeIdentNode.startPosition.row + 1;
        const callColumn = parts.calleeIdentNode.startPosition.column;
        const expression =
          singleLineSnippet(node.text) || lineSnippetAt(lines, callLine, node.text);
        let receiverName: string | undefined;
        if (parts.isMethodCall && parts.receiverNode) {
          const unwrappedRecv = unwrapExpr(parts.receiverNode);
          if (unwrappedRecv) {
            receiverName =
              IDENT_LEAF_TYPES.has(unwrappedRecv.type) ||
              unwrappedRecv.type === "this" ||
              unwrappedRecv.type === "self" ||
              unwrappedRecv.type === "variable_name"
                ? unwrappedRecv.text.trim()
                : singleLineSnippet(unwrappedRecv.text, 64);
          }
        }
        const args = passedArguments(parts).map(({ node: value, part }): VerifiedCallSiteArg => {
          // No one name stands for `*{"k": x}`, which passes the keys.
          const spread = spreadOf(value)?.value;
          const identNode =
            spread && DICT_LITERAL_TYPES.has(spread.type) ? null : pickArgIdentNode(value);
          const unwrappedVal = unwrapExpr(value);
          let objectProps: VerifiedCallSiteObjectProp[] | undefined;
          if (unwrappedVal && OBJECT_LITERAL_TYPES.has(unwrappedVal.type)) {
            objectProps = [];
            for (const child of unwrappedVal.namedChildren) {
              if (!child) continue;
              if (
                child.type === "shorthand_property_identifier" ||
                child.type === "shorthand_field_initializer"
              ) {
                const key = child.text.trim();
                objectProps.push({
                  key,
                  line: child.startPosition.row + 1,
                  column: child.startPosition.column,
                  expression: singleLineSnippet(child.text, 64),
                  identName: key,
                  identLine: child.startPosition.row + 1,
                  identColumn: child.startPosition.column,
                });
              } else if (OBJECT_PAIR_TYPES.has(child.type)) {
                const keyNode =
                  child.childForFieldName("key") ??
                  child.childForFieldName("field") ??
                  child.namedChildren[0];
                const valNode =
                  child.childForFieldName("value") ??
                  child.namedChildren[child.namedChildren.length - 1];
                if (keyNode && valNode) {
                  const rawKey = keyNode.text.trim();
                  const key =
                    rawKey.startsWith('"') || rawKey.startsWith("'")
                      ? decodeJsStringLiteral(rawKey)
                      : rawKey;
                  const propIdent = pickArgIdentNode(valNode);
                  objectProps.push({
                    key,
                    line: keyNode.startPosition.row + 1,
                    column: keyNode.startPosition.column,
                    expression: singleLineSnippet(child.text, 64),
                    ...(propIdent
                      ? {
                          identName: propIdent.text.trim(),
                          identLine: propIdent.startPosition.row + 1,
                          identColumn: propIdent.startPosition.column,
                        }
                      : {}),
                  });
                }
              } else if (child.type === "spread_element" || child.type === "dictionary_splat") {
                const spreadIdent = pickArgIdentNode(child);
                objectProps.push({
                  key: "*",
                  line: child.startPosition.row + 1,
                  column: child.startPosition.column,
                  expression: singleLineSnippet(child.text, 64),
                  ...(spreadIdent
                    ? {
                        identName: spreadIdent.text.trim(),
                        identLine: spreadIdent.startPosition.row + 1,
                        identColumn: spreadIdent.startPosition.column,
                      }
                    : {}),
                });
              }
            }
          }
          return {
            part,
            expression: singleLineSnippet(value.text, 64),
            line: value.startPosition.row + 1,
            column: value.startPosition.column,
            ...(identNode
              ? {
                  identName: identNode.text.trim(),
                  identLine: identNode.startPosition.row + 1,
                  identColumn: identNode.startPosition.column,
                }
              : {}),
            ...(objectProps && objectProps.length > 0 ? { objectProps } : {}),
          };
        });

        const { captures, directReturn, directOuterCall } = extractCallSiteContinuation(
          node,
          lines,
        );
        const owner = resolveCalleeOwner(parts, rootNode, scopeTree);
        const receiverNode = parts.isMethodCall ? unwrapExpr(parts.receiverNode) : null;
        const ownClass =
          receiverNode && RECEIVER_IDENT_NAMES.has(receiverNode.text.trim())
            ? ownClassOf(receiverNode, scopeTree)
            : null;

        sites.push({
          callLine,
          callColumn,
          calleeName: parts.calleeName,
          isMethodCall: parts.isMethodCall,
          ...(receiverName ? { receiverName } : {}),
          ...calleeOwnerFields(ownClass ? { ...owner, type: ownClass } : owner),
          expression,
          enclosingSymbol: extractEnclosingSymbol(node),
          args,
          captures,
          ...(directReturn ? { directReturn } : {}),
          ...(directOuterCall ? { directOuterCall } : {}),
        });
      }
    } else if (node.type === "jsx_opening_element" || node.type === "jsx_self_closing_element") {
      const tagNode = node.childForFieldName("name") ?? node.namedChildren[0] ?? null;
      if (tagNode) {
        let tagIdentNode = tagNode;
        if (MEMBER_NODE_TYPES.has(tagNode.type)) {
          const { propNode } = getMemberParts(tagNode);
          if (propNode) tagIdentNode = propNode;
        }
        if (tagIdentNode.text.trim() === targetFnName) {
          const callLine = tagIdentNode.startPosition.row + 1;
          const callColumn = tagIdentNode.startPosition.column;
          const objectProps: VerifiedCallSiteObjectProp[] = [];
          for (const c of node.namedChildren) {
            if (!c) continue;
            if (c.type === "jsx_attribute") {
              const nameNode = c.namedChildren[0];
              const rawVal = c.namedChildren[1] ?? null;
              const valNode =
                rawVal?.type === "jsx_expression" ? (rawVal.namedChildren[0] ?? rawVal) : rawVal;
              if (nameNode) {
                const propIdent = valNode ? pickArgIdentNode(valNode) : null;
                objectProps.push({
                  key: nameNode.text.trim(),
                  line: nameNode.startPosition.row + 1,
                  column: nameNode.startPosition.column,
                  expression: singleLineSnippet(c.text, 64),
                  ...(propIdent
                    ? {
                        identName: propIdent.text.trim(),
                        identLine: propIdent.startPosition.row + 1,
                        identColumn: propIdent.startPosition.column,
                      }
                    : {}),
                });
              }
            } else if (
              c.type === "jsx_spread_attribute" ||
              (c.type === "jsx_expression" &&
                c.namedChildren.some((ch) => ch !== null && SPREAD_NODE_TYPES.has(ch.type)))
            ) {
              const spreadNode =
                c.type === "jsx_expression"
                  ? (c.namedChildren.find((ch) => ch !== null && SPREAD_NODE_TYPES.has(ch.type)) ??
                    c)
                  : c;
              const spreadIdent = pickArgIdentNode(spreadNode);
              objectProps.push({
                key: "*",
                line: c.startPosition.row + 1,
                column: c.startPosition.column,
                expression: singleLineSnippet(c.text, 64),
                ...(spreadIdent
                  ? {
                      identName: spreadIdent.text.trim(),
                      identLine: spreadIdent.startPosition.row + 1,
                      identColumn: spreadIdent.startPosition.column,
                    }
                  : {}),
              });
            }
          }
          const jsxRoot = node.parent?.type === "jsx_element" ? node.parent : node;
          const { captures, directReturn, directOuterCall } = extractCallSiteContinuation(
            jsxRoot,
            lines,
          );
          sites.push({
            callLine,
            callColumn,
            calleeName: targetFnName,
            isMethodCall: false,
            expression: singleLineSnippet(node.text) || lineSnippetAt(lines, callLine, node.text),
            enclosingSymbol: extractEnclosingSymbol(node),
            args: [
              {
                part: { index: 0 },
                expression: singleLineSnippet(node.text, 64),
                line: callLine,
                column: callColumn,
                ...(objectProps.length > 0 ? { objectProps } : {}),
              },
            ],
            captures,
            ...(directReturn ? { directReturn } : {}),
            ...(directOuterCall ? { directOuterCall } : {}),
          });
        }
      }
    }

    for (const c of node.namedChildren) {
      if (c) visit(c);
    }
  };

  visit(rootNode);
  return sites;
};

/* ------------------------------------------------------------------ *
 * Function parameters (for `down` into callees)                      *
 * ------------------------------------------------------------------ */

/** The parameters of the function at `fnLine`, as a call through `calleeTypeName` sees them. */
export const findFunctionParameters = (
  rootNode: OutlineSyntaxNode,
  fnLine: number,
  calleeTypeName?: string,
): FunctionParameter[] => {
  const fnNode = findTargetFunctionAtLine(rootNode, fnLine);
  if (!fnNode) return [];
  const params = extractFunctionParams(fnNode);
  // `Box::plus(b, n)` passes the receiver first; the parameters start after it.
  const receiver = isCalleeType(calleeTypeName, getFunctionNameAndKind(fnNode).className)
    ? declaredReceiver(fnNode)
    : null;
  const takes = parameterTakes(fnNode, params);
  const key = receiverKey(fnNode);
  return [
    ...(receiver
      ? [
          {
            line: receiver.startPosition.row + 1,
            column: receiver.startPosition.column,
            takes: [{ index: 0 }, ...(key ? [{ key }] : [])],
          },
        ]
      : []),
    ...params.map(({ index, rawNode, bindings }, i) => {
      const { row, column } = (bindings[0]?.node ?? rawNode).startPosition;
      return {
        index,
        line: row + 1,
        column,
        takes: receiver ? afterReceiver(takes[i]!) : takes[i]!,
      };
    }),
  ];
};

/** The type of the result at `index` in Go's `(*client, error)` or `(a, b *client, err error)`. */
const resultType = (results: OutlineSyntaxNode, index: number): OutlineSyntaxNode | null =>
  results.namedChildren.flatMap((r) => {
    if (r && isTrivia(r)) return [];
    const type = r?.childForFieldName("type") ?? null;
    const names = r?.namedChildren.filter((c) => c && c.id !== type?.id && !isTrivia(c)) ?? [];
    return Array.from({ length: Math.max(1, names.length) }, () => type);
  })[index] ?? null;

/** Of what type the variable `name` declared at `line` is, or what the function there returns. */
export const findValueType = (
  rootNode: OutlineSyntaxNode,
  scopeTree: ScopeTree | null,
  line: number,
  name: string,
  index = 0,
): ValueType | null => {
  const find = (n: OutlineSyntaxNode): OutlineSyntaxNode | null => {
    if (n.startPosition.row > line - 1 || n.endPosition.row < line - 1) return null;
    if (IDENT_LEAF_TYPES.has(n.type)) {
      return n.startPosition.row === line - 1 && n.text.trim() === name ? n : null;
    }
    for (const c of n.namedChildren) {
      const hit = c && find(c);
      if (hit) return hit;
    }
    return null;
  };
  const decl = find(rootNode);
  if (!decl?.parent) return null;
  const binding = (scopeTree && resolveWithScopeTree(scopeTree, decl)) ?? bindingOf(decl, rootNode);
  const fnNode = functionOf(decl);
  let type: NominalTypeInfo | null;
  if (fnNode) {
    // After `f = g`, a call of `f` may return something else.
    const declIds = new Set(binding.declNodes.map((d) => d.id));
    const isReplaced = writesTo(binding).some(
      (w) => w.id !== decl.id && (!declIds.has(w.id) || isAssignmentLhs(w).isWrite),
    );
    if (isReplaced) return null;
    const written =
      fnNode.childForFieldName("return_type") ??
      fnNode.childForFieldName("result") ??
      fnNode.childForFieldName("returns") ??
      fnNode.childForFieldName("type");
    type = extractNominalTypeInfo(
      written?.type === "parameter_list" ? resultType(written, index) : written,
    );
  } else {
    type = typeOfVariable(binding);
  }
  return type && toValueType(type, isDeclaredElsewhere(type.node, rootNode, scopeTree, type.from));
};

/** Where `container` declares its field `name`, not looking into its functions and inner types. */
const fieldDeclarations = (container: OutlineSyntaxNode, name: string): OutlineSyntaxNode[] => {
  const found: OutlineSyntaxNode[] = [];
  const visit = (n: OutlineSyntaxNode, fnNode: OutlineSyntaxNode | null): void => {
    const isParameter = n.type.endsWith("parameter");
    const isField =
      FIELD_DECL_TYPES.has(n.type) ||
      n.type === "variable_declarator" ||
      n.type === "assignment" ||
      // `constructor(private client: Client)`, and `record Service(Client client)`
      (isParameter &&
        (fnNode ? isConstructorPropertyParam(n, fnNode) : container.type === "record_declaration"));
    if (isField) {
      const others = ["type", "value", "right"].map((f) => n.childForFieldName(f)?.id);
      const names = n.namedChildren.filter((c) => c !== null && !others.includes(c.id));
      for (const c of names) {
        if (c && IDENT_LEAF_TYPES.has(c.type) && c.text.trim() === name) found.push(c);
        // Java's and C#'s have the names in a list of their own.
        else if (c && /^variable_declarat(?:or|ion)$/.test(c.type)) visit(c, fnNode);
      }
      return;
    }
    if (isParameter || (n.id !== container.id && CLASS_CONTAINER_TYPES.has(n.type))) return;
    const isFunction = isFunctionNode(n);
    const inner = isFunction ? [n.childForFieldName("parameters")] : n.namedChildren;
    for (const c of inner) if (c) visit(c, isFunction ? n : fnNode);
  };
  visit(container, null);
  return found;
};

/** Whether a member gets a part of a value, as in `({ a: this.a } = given)` or `for (this.a of all)`. */
const isInAssignedPattern = (node: OutlineSyntaxNode): boolean => {
  let cur = node;
  while (cur.parent && cur.parent.type.endsWith("_pattern")) cur = cur.parent;
  const isWhole = cur.id === node.id;
  if (!cur.parent || (isWhole && !FOR_LOOP_NODE_TYPES.has(cur.parent.type))) return false;
  return cur.parent.childForFieldName("left")?.id === cur.id;
};

/**
 * Whose field a write to `receiver.client` sets: that of the class in question, that of another,
 * or either, for all that can be told.
 */
type FieldOwner = "ours" | "another" | "either";

/** Tells whose member a receiver's is, for the class or struct in `container`. */
const fieldOwners = (
  rootNode: OutlineSyntaxNode,
  scopeTree: ScopeTree | null,
  container: OutlineSyntaxNode,
  types: readonly OutlineSyntaxNode[],
): {
  ownerOf: (receiver: OutlineSyntaxNode) => FieldOwner;
  isRelated: (type: OutlineSyntaxNode) => boolean;
  /** Whether a member of `type` may be there instead of the one of `container`. */
  mayReplace: (type: OutlineSyntaxNode) => boolean;
} => {
  const ourName = getClassName(container)!;
  let known: FileClasses["classes"] | undefined;
  /** A class with all that it extends in this file. */
  const lineOf = (name: string): { names: ReadonlySet<string>; isUnclear: boolean } => {
    known ??= findFileClasses(rootNode, scopeTree).classes;
    const names = new Set([name]);
    let isUnclear = false;
    for (const n of names) {
      for (const c of known) {
        if (c.name !== n) continue;
        isUnclear ||= c.isUnclear;
        for (const b of c.bases) names.add(b.name);
      }
    }
    return { names, isUnclear };
  };
  /** Whether one object may be of both classes: one extends the other, or a third extends both. */
  const isRelated = (type: OutlineSyntaxNode): boolean => {
    const name = getClassName(type);
    if (name === undefined) return true;
    known ??= findFileClasses(rootNode, scopeTree).classes;
    return known.some((c) => {
      const { names, isUnclear } = lineOf(c.name);
      const [isIts, isOurs] = [names.has(name), names.has(ourName)];
      return (isIts && isOurs) || (isUnclear && (isIts || isOurs));
    });
  };
  const mayReplace = (type: OutlineSyntaxNode): boolean =>
    // What it extends itself doesn't replace its fields.
    !lineOf(ourName).names.has(getClassName(type) ?? "") && isRelated(type);
  const ownerOf = (receiver: OutlineSyntaxNode): FieldOwner => {
    const node = unwrapExpr(receiver) ?? receiver;
    // `Object.assign({}, options)` fills a new object.
    if (node.type === "object") return "another";
    const isThis = RECEIVER_IDENT_NAMES.has(node.text.trim());
    const { type, fields, named, elsewhere } = isThis
      ? { type: ownClassOf(node, scopeTree) }
      : resolveCalleeOwner(
          { calleeNode: receiver, isMethodCall: true, receiverNode: receiver },
          rootNode,
          scopeTree,
        );
    if (!type || fields || named || elsewhere) return "either";
    // `this` leads to the class around it, and a type to all that have its name.
    const around = types.find((t) => t.childForFieldName("name")?.id === type.node.id);
    const meant = around ? [around] : types.filter((t) => getClassName(t) === type.name);
    if (meant.length === 1 && meant[0]!.id === container.id) return "ours";
    const isApart = (t: OutlineSyntaxNode): boolean =>
      t.id !== container.id &&
      // An alias or an interface may stand for ours.
      CLASS_CONTAINER_TYPES.has(t.type) &&
      !/^(?:interface|trait)_/.test(t.type) &&
      !isRelated(t);
    return meant.length > 0 && meant.every(isApart) ? "another" : "either";
  };
  return { ownerOf, isRelated, mayReplace };
};

/** Every place in a file that gives the member `name` of a class a value. */
const fieldWrites = (
  rootNode: OutlineSyntaxNode,
  name: string,
  ownerOf: (receiver: OutlineSyntaxNode) => FieldOwner,
): {
  ours: OutlineSyntaxNode[];
  either: OutlineSyntaxNode[];
  isOpen: boolean;
  /** Whether the file may set a part of what is passed to it as `name`: `options.client = …`. */
  isPartSet: (name: string, path: readonly AskedPart[]) => boolean;
} => {
  const ours: OutlineSyntaxNode[] = [];
  const either: OutlineSyntaxNode[] = [];
  let isOpen = false;
  // oxlint-disable-next-line purr/no-adhoc-state -- index: the members this one walk sees set, of any object
  const membersSet = new Set<string>();
  // oxlint-disable-next-line purr/no-adhoc-state -- index: the variables this one walk sees get members it can't name
  const filled = new Set<string>();
  const addSet = (object: OutlineSyntaxNode, member: string | undefined): void => {
    // `this.client = options.client` leaves `options` as it is.
    if (RECEIVER_IDENT_NAMES.has(object.text.trim())) return;
    if (member !== undefined) membersSet.add(member);
    else filled.add(/^[\p{L}\p{N}_$]+/u.exec(object.text.trim())?.[0] ?? "");
  };
  const visit = (n: OutlineSyntaxNode): void => {
    const set = membersSetByCall(n);
    const object = set.length > 0 ? passedArguments(extractCalleeParts(n)!)[0]?.node : null;
    if (object) for (const member of set) addSet(object, member);
    // `Object.assign(this, options)` may set any.
    if (!isOpen && (set.includes(name) || set.includes(undefined))) {
      isOpen = !object || ownerOf(object) !== "another";
    }
    const isInPattern = MEMBER_NODE_TYPES.has(n.type) && isInAssignedPattern(n);
    if (isInPattern || (MEMBER_NODE_TYPES.has(n.type) && isAssignmentLhs(n).isWrite)) {
      const { objectNode, propNode } = getMemberParts(n);
      const key = n.childForFieldName("index");
      const member = key ? nameInQuotes(key) : propNode?.text.trim();
      // `cache[key] = x` is too common to ask of what isn't known to be ours.
      const isUnsaid = key !== null && member === undefined && !/^\d+$/.test(key.text.trim());
      const owner = objectNode && (member === name || isUnsaid) ? ownerOf(objectNode) : "another";
      // `s.client = options.client` leaves `options` as it is too, if `s` is known not to be one.
      if (objectNode && (member !== name || owner === "either")) addSet(objectNode, member);
      if (isUnsaid) isOpen ||= owner === "ours";
      else if (isInPattern) isOpen ||= owner !== "another";
      else if (owner !== "another") (owner === "ours" ? ours : either).push(n);
    }
    for (const c of n.namedChildren) if (c) visit(c);
  };
  visit(rootNode);
  // Another variable may stand for the same object, so any that gets a member of the name counts.
  const isPartSet = (of: string, path: readonly AskedPart[]): boolean =>
    filled.has(of) || path.some((p) => p === "any" || !("key" in p) || membersSet.has(p.key));
  return { ours, either, isOpen, isPartSet };
};

/** All that a value may be: like `possibleValues`, and also either side of `a ?? b` or `a or b`. */
const heldValues = (value: OutlineSyntaxNode): OutlineSyntaxNode[] =>
  possibleValues(value).flatMap((v) => {
    const node = unwrapExpr(v) ?? v;
    const code = node.namedChildren.filter((c) => c !== null && !isTrivia(c));
    const has = (operator: RegExp): boolean =>
      node.children?.some((c) => c && operator.test(c.type)) === true;
    if (has(/^(?:\?\?|\|\||or)$/)) return code.flatMap((c) => (c ? heldValues(c) : []));
    // `isTest && fake`, and `a = b = c`
    const last = has(/^(?:&&|and)$/) ? code.at(-1) : null;
    const right = last ?? (isAssignment(node) ? node.childForFieldName("right") : null);
    return right ? heldValues(right) : [node];
  });

const isAssignment = (node: OutlineSyntaxNode): boolean =>
  /^assignment(?:_expression)?$/.test(node.type);

/** What a value is told to be, null for one that comes from outside of the file. */
interface HeldTypes {
  readonly types: (NominalTypeInfo | null)[];
  /** Not all of it could be followed. */
  readonly isOpen: boolean;
}

/** Which part of an object or list is asked for; "any" if the code computes it. */
type AskedPart = ValuePart | "any";

/** A value written in place: it is what it says, and no class of the project. */
const PLAIN_VALUE_RE =
  /^(?:array|object|dictionary|list|tuple|set|true|false|null|none|number|integer|float|regex|.*(?:string|literal|function|function_expression|lambda))$/i;

/** How many expressions to look at for one assignment. */
const MAX_VALUES_READ = 200;

/**
 * Follows what the assignment to `target` gives it, through variables, choices, patterns, defaults
 * and the parts of objects that the file writes out. What comes from a parameter or an import is
 * unknown. All that it can't follow to such an end leaves the answer open.
 */
const typesGivenTo = (
  target: OutlineSyntaxNode,
  scope: NameScope,
  isPartSet: (name: string, path: readonly AskedPart[]) => boolean,
): HeldTypes => {
  const types: HeldTypes["types"] = [];
  let isOpen = false;
  let valuesLeft = MAX_VALUES_READ;
  // oxlint-disable-next-line purr/no-adhoc-state -- index: what this one walk has looked at, so that cycles end
  const seen = new Set<string>();
  const leaveOpen = (): void => {
    isOpen = true;
    types.push(null);
  };
  // `isSaid`: a variable's written type says more than a value from outside.
  const addUnknown = (isSaid: boolean): void => {
    if (!isSaid) types.push(null);
  };

  const ofTarget = (to: OutlineSyntaxNode, path: readonly AskedPart[], isSaid: boolean): void => {
    let pattern = to;
    while (pattern.parent?.type.endsWith("_pattern")) pattern = pattern.parent;
    const holder = pattern.parent;
    const isParameter =
      holder !== null &&
      (/parameter(?:s|_declaration)?$/.test(holder.type) ||
        holder.childForFieldName("parameter")?.id === pattern.id);
    // A caller may give something else than the default.
    if (isParameter) addUnknown(isSaid);
    if (!isParameter && pattern.id === to.id) {
      const given = assignedValue(to);
      if (given === null) leaveOpen();
      else if (given !== "nothing") ofValue(given.value, path, isSaid, given.index);
      return;
    }
    const isGiven = holder && (isParameter || ASSIGN_DECL_TYPES.has(holder.type));
    const whole = isGiven
      ? (holder.childForFieldName("value") ?? holder.childForFieldName("right"))
      : null;
    if (!whole && !isParameter) leaveOpen();
    throughPattern(pattern, whole ? [{ value: whole, path: [] }] : [], to, path, isSaid);
  };

  /** `{ x: to = a } = { x: b }` gives `to` either `a` or `b`. */
  const throughPattern = (
    pattern: OutlineSyntaxNode,
    given: readonly { value: OutlineSyntaxNode; path: readonly AskedPart[] }[],
    to: OutlineSyntaxNode,
    path: readonly AskedPart[],
    isSaid: boolean,
  ): void => {
    if (pattern.id === to.id) {
      for (const g of given) ofValue(g.value, [...g.path, ...path], isSaid);
      return;
    }
    const inner = pattern.namedChildren.find(
      (c) => c !== null && (c.id === to.id || isNodeWithin(to, c)),
    );
    if (!inner) return leaveOpen();
    const into = (next: typeof given): void => throughPattern(inner, next, to, path, isSaid);
    const isDefaulted = pattern.type.endsWith("assignment_pattern");
    const right = isDefaulted ? pattern.childForFieldName("right") : null;
    if (right) return into([...given, { value: right, path: [] }]);
    if (pattern.type === "pair_pattern" || isSpreadLike(pattern)) return into(given);
    const part = partTaken(to, pattern);
    if (!part) {
      leaveOpen();
      return into([]);
    }
    // `...rest` has the parts of the whole by the same names.
    if ("exceptKeys" in part) return into(given);
    const asked = "index" in part && (part.orLater || part.isRun) ? "any" : part;
    into(given.map((g) => ({ ...g, path: [...g.path, asked] })));
  };

  const ofValue = (
    written: OutlineSyntaxNode,
    path: readonly AskedPart[],
    isSaid: boolean,
    index = 0,
  ): void => {
    for (const value of heldValues(written)) {
      const key = JSON.stringify([value.id, path, isSaid]);
      if (seen.has(key)) continue;
      seen.add(key);
      valuesLeft--;
      if (valuesLeft < 0) return leaveOpen();
      if (IDENT_LEAF_TYPES.has(value.type)) {
        ofVariable(value, path, isSaid);
        continue;
      }
      if (MEMBER_NODE_TYPES.has(value.type) || value.type === "subscript") {
        const object = getMemberParts(value).objectNode ?? value.childForFieldName("value") ?? null;
        if (object) ofValue(object, [partRead(value), ...path], isSaid);
        else leaveOpen();
        continue;
      }
      const type = typeOfValue(value, index);
      if (type === "nothing") continue;
      const [part, ...inside] = path;
      if (part === undefined) {
        if (type) types.push(type);
        else if (PLAIN_VALUE_RE.test(value.type)) addUnknown(isSaid);
        else leaveOpen();
        continue;
      }
      const sources = part === "any" ? partsOfValue(value) : sourcesOfPart(value, part);
      if (!sources) leaveOpen();
      for (const { node } of sources ?? []) {
        const spread = spreadOf(node);
        if (!spread) ofValue(node, inside, isSaid);
        else if (!spread.value) leaveOpen();
        // Where a list's items are isn't known once others come before them.
        else
          ofValue(
            spread.value,
            [part !== "any" && "index" in part ? "any" : part, ...inside],
            isSaid,
          );
      }
    }
  };

  const ofVariable = (
    use: OutlineSyntaxNode,
    path: readonly AskedPart[],
    isSaid: boolean,
  ): void => {
    const name = use.text.trim();
    if (RECEIVER_IDENT_NAMES.has(name)) return leaveOpen();
    const isWhole = path.length === 0;
    const binding = bindingOfHead(use, scope);
    // An object of this file may get other parts at any time, in more ways than can be told.
    const isFromOutside = !binding || binding.isImport || binding.isParameter;
    if (!isWhole && (!isFromOutside || isPartSet(name, path))) leaveOpen();
    if (!binding || binding.isImport) return addUnknown(isSaid);
    const declaring = binding.declNodes.filter((d) => !declaresType(d));
    const said = isWhole ? declaring.map(declaredType).find((t) => t !== null) : undefined;
    if (said) types.push(said);
    const reaching = assignmentsReaching(
      writesTo(binding).filter((w) => !declaresType(w)),
      use,
    );
    if (reaching.length === 0) leaveOpen();
    for (const w of reaching) ofTarget(w, path, isSaid || said !== undefined);
  };

  ofTarget(target, [], false);
  return { types, isOpen };
};

/** The part that `a.b`, `a["b"]` or `a[0]` reads. */
const partRead = (member: OutlineSyntaxNode): AskedPart => {
  const index = member.childForFieldName("index") ?? member.childForFieldName("subscript");
  if (index) {
    const key = nameInQuotes(index);
    if (key !== undefined) return { key };
    return /^\d+$/.test(index.text.trim()) ? { index: Number(index.text) } : "any";
  }
  const key = getMemberParts(member).propNode?.text.trim();
  return key ? { key } : "any";
};

/** More types than a field is likely to be given: then which one it holds isn't asked. */
const MAX_FIELD_TYPES = 4;

/**
 * Of what type the field `name` is, of the class or struct `className` that `line` declares or names.
 * Only its declaration and what is known to set it say so. All else that may set it, or replace it
 * in a class that extends this one, can only make that less sure.
 */
export const findFieldType = (
  rootNode: OutlineSyntaxNode,
  scopeTree: ScopeTree | null,
  className: string,
  name: string,
  line: number,
): ValueType | null => {
  const types: OutlineSyntaxNode[] = [];
  const collect = (n: OutlineSyntaxNode): void => {
    // A Rust `impl` declares no fields.
    if (n.type !== "impl_item" && isTypeDeclaration(n)) types.push(n);
    for (const c of n.namedChildren) if (c) collect(c);
  };
  collect(rootNode);
  const declared = types.filter((t) => getClassName(t) === className);
  const isAt = (n: OutlineSyntaxNode): boolean =>
    [n, n.childForFieldName("name")].some((c) => c?.startPosition.row === line - 1);
  const meant = declared.length === 1 ? declared : declared.filter(isAt);
  const [container] = meant;
  if (!container || meant.length > 1) return null;
  const hasGetter = (t: OutlineSyntaxNode): boolean =>
    t.childForFieldName("body")?.namedChildren.some((m) => m && getterName(m) === name) === true;
  if (hasGetter(container)) return null;

  const decls = fieldDeclarations(container, name);
  const isStatic = (d: OutlineSyntaxNode): boolean =>
    (d.parent?.children ?? []).some((c) => c?.type === "static");
  if (new Set(decls.map(isStatic)).size > 1) return null;

  const { ownerOf, isRelated, mayReplace } = fieldOwners(rootNode, scopeTree, container, types);
  const writes = fieldWrites(rootNode, name, ownerOf);
  const overriding = types.flatMap((t) => {
    const found = t.id === container.id ? [] : fieldDeclarations(t, name);
    // A static field leaves the one that each object inherits.
    const isBeside = found.length > 0 && decls.some(isStatic) && !found.some(isStatic);
    return found.length > 0 && (mayReplace(t) || (isBeside && isRelated(t))) ? found : [];
  });

  const scope = { searchRoot: rootNode, ...(scopeTree ? { scopeTree } : {}) };
  let isUnfollowed = false;
  const typesGiven = (target: OutlineSyntaxNode): HeldTypes["types"] => {
    const held = typesGivenTo(target, scope, writes.isPartSet);
    isUnfollowed ||= held.isOpen;
    return held.types;
  };
  const isTyped = (t: OutlineSyntaxNode): boolean =>
    [t.parent, t.parent?.parent].some((n) => Boolean(n?.childForFieldName("type")));

  const own = [...decls, ...writes.ours];
  const typed = own.filter(isTyped);
  const isDeclared = typed.length > 0;
  const given = own.flatMap(typesGiven);
  const type = agreedType(isDeclared ? typed.map(declaredType) : given, scope);
  if (!type) return null;

  const maybe = [...writes.either, ...overriding];
  const said = maybe.filter(isTyped).map(declaredType);
  const all = [...given, ...said, ...maybe.flatMap(typesGiven)];
  const others: NominalTypeInfo[] = [];
  for (const t of all) {
    // What `Client.create()` gives is only taken to be a `Client`.
    const says = (o: NominalTypeInfo): boolean =>
      isSameType(o, t!, scope) && (t!.from !== "factory" || o.from === "factory");
    if (t && ![type, ...others].some(says)) others.push(t);
  }
  const found = (t: NominalTypeInfo): ValueType | null =>
    isUnfound(t, scope)
      ? null
      : toValueType(t, isDeclaredElsewhere(t.node, rootNode, scopeTree, t.from));
  const foundOthers = others.map(found).filter((t) => t !== null);
  // A declared type says more than a value whose type can't be told: `this.client = options.client`.
  const isUntold = isDeclared ? said.includes(null) : all.includes(null);
  const isOpen =
    writes.isOpen ||
    isUnfollowed ||
    isUntold ||
    foundOthers.length < others.length ||
    types.some((t) => t.id !== container.id && hasGetter(t) && mayReplace(t));
  if ((isOpen && !isDeclared) || others.length > MAX_FIELD_TYPES) return null;
  const ours = found(type);
  return ours && { ...ours, field: { isDeclared, isOpen, others: foundOthers } };
};

/* ------------------------------------------------------------------ *
 * Function return expression extractor (for `up` into callee fns)    *
 * ------------------------------------------------------------------ */

export const findFunctionReturns = (
  rootNode: OutlineSyntaxNode,
  text: string,
  fnLine: number,
): FunctionReturnEntry[] => {
  const fnNode = findTargetFunctionAtLine(rootNode, fnLine);
  if (!fnNode) return [];
  const lines = text.split(/\r?\n/);
  const entryFor = (
    node: OutlineSyntaxNode,
    statement: OutlineSyntaxNode,
    part?: ValuePart,
  ): FunctionReturnEntry => {
    const line = node.startPosition.row + 1;
    const identNode = pickArgIdentNode(node);
    return {
      line,
      column: node.startPosition.column,
      expression: lineSnippetAt(lines, line, statement.text),
      ...(part ? { part } : {}),
      ...(identNode
        ? {
            identName: identNode.text.trim(),
            identLine: identNode.startPosition.row + 1,
            identColumn: identNode.startPosition.column,
          }
        : {}),
    };
  };
  return functionResults(fnNode).map(({ value, statement, part }) => {
    const parts = part ? null : partsOfValue(value);
    return {
      ...entryFor(value, statement, part),
      ...(parts?.length ? { parts: parts.map((h) => entryFor(h.node, statement, h.part)) } : {}),
    };
  });
};
