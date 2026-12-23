import {
  decodeIdentifierEscapes,
  decodeJsStringLiteral,
  extractMutationRootNode,
  hasAnonymousChild,
  nodeEndLine,
  unwrapSyntaxExpression,
} from "./identifiers.ts";
import type { OutlineQueryMatch, OutlineSyntaxNode } from "./extract.ts";
import {
  grammarForLanguage,
  MAX_HIGHLIGHT_CHARS,
  MAX_HIGHLIGHT_LINE,
} from "../highlight/policy.ts";
import {
  LOCALS_QUERIES,
  type DefinitionNamespace,
  type ModuleExportResolution,
  type ProvenModuleBinding,
  type ResolveAtOptions,
  type ScopeBinding,
  type ScopeCursorPosition,
  type ScopeGrammarId,
  type ScopeGrammarTable,
  type ScopePositionNamespace,
  type ScopeRange,
  type ScopeResolveResult,
  type ScopeSyntaxNode,
} from "./scopeTables.ts";

export * from "./scopeTables.ts";

export const scopeGrammarForLanguage = (language: string | null): ScopeGrammarId | null => {
  const id = grammarForLanguage(language);
  if (id === "typescript" || id === "tsx" || id === "javascript" || id === "python") {
    return id;
  }
  return null;
};

export const localsQueryForGrammar = (id: ScopeGrammarId): string => LOCALS_QUERIES[id];

const BINDING_PARENT_TYPE_RE =
  /declaration|declarator|parameter|pattern|alias|clause|signature|_import|import_|namespace|module|enum|infer|mapped|type_parameter|using/;

const NON_BINDING_CLAUSE_OR_SIG_TYPES: Readonly<Record<string, true>> = {
  extends_clause: true,
  implements_clause: true,
  extends_type_clause: true,
  export_clause: true,
  default_clause: true,
  if_clause: true,
  with_clause: true,
  except_clause: true,
  case_clause: true,
  method_signature: true,
  property_signature: true,
  call_signature: true,
  construct_signature: true,
  index_signature: true,
};

const ALL_PATTERN_CONTAINER_TYPES: Readonly<Record<string, true>> = {
  object_pattern: true,
  array_pattern: true,
  pattern_list: true,
  tuple_pattern: true,
  list_pattern: true,
  rest_pattern: true,
  list_splat_pattern: true,
  dictionary_splat_pattern: true,
  splat_pattern: true,
};

const parentOf = (
  node: OutlineSyntaxNode,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): OutlineSyntaxNode | null => (parentById ? (parentById.get(node.id) ?? null) : node.parent);

export const isIdentifierLikeNode = (node: OutlineSyntaxNode): boolean => {
  const { type } = node;
  return (
    type === "identifier" ||
    type === "type_identifier" ||
    type === "shorthand_property_identifier_pattern" ||
    type === "shorthand_property_identifier" ||
    type === "property_identifier" ||
    type === "private_property_identifier"
  );
};

export const isNodeWithin = (
  node: OutlineSyntaxNode,
  container: OutlineSyntaxNode | null | undefined,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  if (!container) return false;
  const cStart = container.startIndex;
  const cEnd = container.endIndex;
  if (node.startIndex < cStart || node.endIndex > cEnd) return false;
  const cId = container.id;
  let cur: OutlineSyntaxNode | null = node;
  while (cur) {
    if (cur.id === cId && cur.startIndex === cStart && cur.endIndex === cEnd) {
      return true;
    }
    cur = parentOf(cur, parentById);
  }
  return false;
};

export const isUsingAssignmentExpression = (
  node: OutlineSyntaxNode,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  if (node.type !== "assignment_expression") return false;
  if (hasAnonymousChild(node, "using")) return true;
  const p = parentOf(node, parentById);
  if (p?.type === "sequence_expression") {
    const first = p.namedChildren[0];
    if (first?.type === "assignment_expression" && hasAnonymousChild(first, "using")) {
      return true;
    }
  }
  return false;
};

/**
 * Structural declaration over-approximation safety net:
 * walks up through pattern, type, wrapper, splat (`*Ts`, `**P`), constraint
 * (`T: int`), tuple-label, rest, and default nodes to detect whether `node`
 * sits in any declaration-like position in the AST. Over-counting is safe.
 */
export const isStructuralCatchAllBinding = (
  node: OutlineSyntaxNode,
  inErrorSubtree?: boolean,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  const { type } = node;
  if (
    type !== "identifier" &&
    type !== "type_identifier" &&
    type !== "shorthand_property_identifier_pattern" &&
    type !== "shorthand_property_identifier" &&
    type !== "property_identifier" &&
    type !== "private_property_identifier"
  ) {
    return false;
  }
  if (type === "shorthand_property_identifier_pattern") return true;
  if (inErrorSubtree === true) return true;

  const parent = parentOf(node, parentById);
  if (!parent) return false;
  const pType = parent.type;

  // Segments of a `nested_identifier` or `member_expression` occupying the `name`
  // field of a `namespace` / `module` declaration (`namespace Outer.Inner`, `namespace A.B.C`).
  if (pType === "nested_identifier" || pType === "member_expression") {
    let chainTop: OutlineSyntaxNode = parent;
    while (true) {
      const next = parentOf(chainTop, parentById);
      if (!next || (next.type !== "nested_identifier" && next.type !== "member_expression")) {
        break;
      }
      chainTop = next;
    }
    const outerParent = parentOf(chainTop, parentById);
    if (
      outerParent &&
      (outerParent.type === "internal_module" || outerParent.type === "module") &&
      isNodeWithin(chainTop, outerParent.childForFieldName("name"), parentById)
    ) {
      return true;
    }
  }

  if (inErrorSubtree === undefined) {
    let errCur: OutlineSyntaxNode | null = parent;
    while (errCur) {
      if (errCur.type === "ERROR") return true;
      errCur = parentOf(errCur, parentById);
    }
  }

  // Python `case y:` or `case Point(x=y):` single-identifier capture pattern inside `dotted_name`
  if (pType === "dotted_name") {
    const grand = parentOf(parent, parentById);
    if (!grand) return false;
    const gType = grand.type;
    if (gType === "case_pattern" || gType === "keyword_pattern") {
      const named = parent.namedChildren.filter((c): c is OutlineSyntaxNode => c !== null);
      return named.length === 1 && named[0]?.id === node.id;
    }
    if (gType === "import_statement") {
      const named = parent.namedChildren.filter((c): c is OutlineSyntaxNode => c !== null);
      return named[0]?.id === node.id;
    }
    if (gType === "import_from_statement") {
      const modField = grand.childForFieldName("module_name");
      if (isNodeWithin(parent, modField, parentById)) return false;
      const named = parent.namedChildren.filter((c): c is OutlineSyntaxNode => c !== null);
      return named.length === 1 && named[0]?.id === node.id;
    }
    return false;
  }

  // Python PEP 695 type parameters (`def f[T, *Ts, **P, U: int]`, `class C[T]`, `type Alias[T] = ...`)
  if (
    pType === "type" ||
    pType === "splat_type" ||
    pType === "constrained_type" ||
    pType === "generic_type"
  ) {
    let curType: OutlineSyntaxNode | null = node;
    while (curType) {
      const cp = parentOf(curType, parentById);
      if (
        !cp ||
        (cp.type !== "type" && cp.type !== "splat_type" && cp.type !== "constrained_type")
      ) {
        break;
      }
      if (cp.type === "constrained_type") {
        if (cp.namedChildren[0]?.id !== curType.id) {
          return false;
        }
      }
      curType = cp;
    }
    const container = curType ? parentOf(curType, parentById) : null;
    if (container?.type === "type_alias_statement") {
      return isNodeWithin(node, container.childForFieldName("left"), parentById);
    }
    if (container?.type === "generic_type") {
      const cp = parentOf(container, parentById);
      const cpp = cp ? parentOf(cp, parentById) : null;
      if (
        cp?.type === "type" &&
        cpp?.type === "type_alias_statement" &&
        isNodeWithin(node, cpp.childForFieldName("left"), parentById)
      ) {
        return container.namedChildren[0]?.id === node.id;
      }
      return false;
    }
    if (container?.type === "type_parameter") {
      const owner = parentOf(container, parentById);
      const op = owner ? parentOf(owner, parentById) : null;
      const opp = op ? parentOf(op, parentById) : null;
      if (
        owner?.type === "function_definition" ||
        owner?.type === "class_definition" ||
        (owner?.type === "generic_type" &&
          op?.type === "type" &&
          opp?.type === "type_alias_statement" &&
          isNodeWithin(node, opp.childForFieldName("left"), parentById))
      ) {
        return true;
      }
      return false;
    }
    return false;
  }

  if (pType === "assignment_expression" && isUsingAssignmentExpression(parent, parentById)) {
    return isNodeWithin(node, parent.childForFieldName("left"), parentById);
  }
  if (pType === "pair_pattern") {
    return isNodeWithin(node, parent.childForFieldName("value"), parentById);
  }
  if (pType === "assignment_pattern" || pType === "object_assignment_pattern") {
    return isNodeWithin(node, parent.childForFieldName("left"), parentById);
  }
  if (Object.hasOwn(ALL_PATTERN_CONTAINER_TYPES, pType) || pType === "as_pattern_target") {
    return true;
  }
  if (pType === "as_pattern") {
    if (parentOf(parent, parentById)?.type === "case_pattern") {
      const named = parent.namedChildren.filter((c): c is OutlineSyntaxNode => c !== null);
      return named.length >= 2 && named[named.length - 1]?.id === node.id;
    }
    const aliasField = parent.childForFieldName("alias");
    return isNodeWithin(node, aliasField, parentById);
  }
  if (pType === "keyword_pattern") {
    return false;
  }
  if (pType === "typed_parameter") {
    return !isNodeWithin(node, parent.childForFieldName("type"), parentById);
  }

  if (!BINDING_PARENT_TYPE_RE.test(pType)) {
    return false;
  }
  if (Object.hasOwn(NON_BINDING_CLAUSE_OR_SIG_TYPES, pType)) {
    return false;
  }
  if (pType === "import_specifier" || pType === "aliased_import") {
    const target = parent.childForFieldName("alias") ?? parent.childForFieldName("name");
    return isNodeWithin(node, target, parentById);
  }
  if (pType === "enum_body") {
    return true;
  }

  const nameField = parent.childForFieldName("name");
  const patternField = parent.childForFieldName("pattern");
  const leftField = parent.childForFieldName("left");
  const paramField = parent.childForFieldName("parameter");
  if (nameField || patternField || leftField || paramField) {
    return (
      isNodeWithin(node, nameField, parentById) ||
      isNodeWithin(node, patternField, parentById) ||
      isNodeWithin(node, leftField, parentById) ||
      isNodeWithin(node, paramField, parentById)
    );
  }

  if (pType === "infer_type") {
    return isNodeWithin(node, parent.namedChildren[0], parentById);
  }

  const eqTok =
    parent.children?.find((c) => c !== null && c.isNamed === false && c.type === "=") ?? null;
  if (eqTok) {
    return node.endIndex <= eqTok.startIndex;
  }

  return true;
};

export interface ImportBindingMetadata {
  readonly imported: string;
  readonly source: string;
  readonly typeOnly: boolean;
  readonly submoduleChain?: string[];
}

/** What an import names: `pkg.prod` for both `import pkg.prod as p` and `from pkg import prod`. */
export const importedPath = ({ source, imported }: ImportBindingMetadata): string =>
  imported === "*" ? source : `${source}${source.endsWith(".") ? "" : "."}${imported}`;

/** `.prod.connect` for `pkg.prod.connect`; as far as only names are written, so `.a` for `x.a[i].b`. */
export const memberPath = (node: OutlineSyntaxNode): string => {
  const read = (n: OutlineSyntaxNode | null): { path: string; isWhole: boolean } => {
    const inner = unwrapSyntaxExpression(n);
    const member = inner?.childForFieldName("attribute") ?? inner?.childForFieldName("property");
    const object = inner?.childForFieldName("object");
    if (inner && object && member) {
      const { path, isWhole } = read(object);
      return isWhole ? { path: `${path}.${member.text.trim()}`, isWhole } : { path, isWhole };
    }
    const first = inner?.namedChildren[0];
    return first ? { path: read(first).path, isWhole: false } : { path: "", isWhole: true };
  };
  return read(node).path;
};

export interface ScopeDefinitionEntry {
  readonly name: string;
  readonly node: OutlineSyntaxNode;
  readonly declNode: OutlineSyntaxNode;
  readonly namespace: "value" | "type" | "both";
  readonly hoisted: boolean;
  readonly isParameter: boolean;
  readonly isConst: boolean;
  readonly isRequireInitialized: boolean;
  readonly isImportAlias: boolean;
  readonly importMeta?: ImportBindingMetadata;
  readonly range: ScopeRange;
}

export interface ScopeNode {
  readonly id: number;
  readonly syntaxNode: OutlineSyntaxNode;
  readonly parent: ScopeNode | null;
  readonly children: ScopeNode[];
  readonly definitions: Map<string, ScopeDefinitionEntry[]>;
  /** Where each name is assigned again, for those that are. */
  readonly reassignedNames: Map<string, OutlineSyntaxNode[]>;
  readonly scopeChangedNames: Set<string>;
  /** The names that this scope says are of an outer one, by Python's `global` or `nonlocal`. */
  readonly outerNames: Map<string, "global" | "nonlocal">;
  readonly transparent: boolean;
  readonly implicitNames: ReadonlySet<string>;
}

/** Where to look for `name` next if `scope` doesn't define it. */
export const scopeAround = (
  scope: ScopeNode,
  name: string,
  { rootScope, grammar }: ScopeTree,
): ScopeNode | null => {
  if (scope.outerNames.get(name) === "global" && scope !== rootScope) return rootScope;
  let outer = scope.parent;
  // What a Python class defines isn't seen by the functions in it.
  while (
    outer &&
    grammar.receiverStrategy === "python" &&
    outer.syntaxNode.type === "class_definition"
  ) {
    outer = outer.parent;
  }
  return outer;
};

export interface UncapturedStructuralBinding {
  readonly name: string | null;
  readonly nodeScopeId: number;
  readonly targetScopeId: number;
}

export interface ScopeTree {
  readonly grammar: ScopeGrammarTable;
  readonly rootNode: ScopeSyntaxNode;
  readonly rootScope: ScopeNode;
  readonly scopeBySyntaxId: ReadonlyMap<number, ScopeNode>;
  readonly parentById: ReadonlyMap<number, OutlineSyntaxNode>;
  readonly capturedDefinitionIds: ReadonlySet<number>;
  readonly uncapturedStructuralBindings: readonly UncapturedStructuralBinding[];
  readonly declarationCounts: ReadonlyMap<string, number>;
  readonly mutatedModuleRoots: ReadonlySet<string>;
  /** The members of imported modules that the file assigns to, and where it first does. */
  readonly mutatedMembers: ReadonlyMap<string, number>;
  readonly globalScopeChangedNames: ReadonlySet<string>;
  readonly hasFileWideBan: boolean;
  readonly hasDecodeError: boolean;
}

const resolveOuterClassNode = (
  classNode: OutlineSyntaxNode,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): OutlineSyntaxNode => {
  let outer = classNode;
  const parent = parentOf(outer, parentById);
  if (parent) {
    if (parent.type === "decorated_definition" || parent.type === "export_statement") {
      outer = parent;
    } else if (parent.type === "ambient_declaration") {
      const gp = parentOf(parent, parentById);
      outer = gp?.type === "export_statement" ? gp : parent;
    }
  }
  return outer;
};

const resolveClassRange = (
  classNode: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): ScopeRange => {
  const outer = resolveOuterClassNode(classNode, parentById);
  let startRow = outer.startPosition.row;
  let startCol = outer.startPosition.column;
  let startIdx = outer.startIndex;
  let prev = outer.previousNamedSibling;
  while (prev && grammar.decoratorSiblingTypes.has(prev.type)) {
    startRow = prev.startPosition.row;
    startCol = prev.startPosition.column;
    startIdx = prev.startIndex;
    prev = prev.previousNamedSibling;
  }
  return {
    startLine: startRow + 1,
    startColumn: startCol,
    endLine: Math.max(startRow + 1, nodeEndLine(outer)),
    endColumn: outer.endPosition.column,
    startIndex: startIdx,
    endIndex: outer.endIndex,
  };
};

const toNodeRange = (node: OutlineSyntaxNode, kind?: "parameter" | "variable"): ScopeRange => ({
  startLine: node.startPosition.row + 1,
  startColumn: node.startPosition.column,
  endLine: Math.max(node.startPosition.row + 1, nodeEndLine(node)),
  endColumn: node.endPosition.column,
  startIndex: node.startIndex,
  endIndex: node.endIndex,
  ...(kind ? { kind } : {}),
});

const decodeNodeName = (node: OutlineSyntaxNode, grammar: ScopeGrammarTable): string | null => {
  const raw = node.text.trim();
  if (!raw) return "";
  if (!grammar.decodeEscapes) return raw;
  if (raw.startsWith('"') || raw.startsWith("'")) {
    return decodeJsStringLiteral(raw);
  }
  if (!raw.includes("\\")) return raw;
  if (raw.startsWith("#")) {
    const rest = decodeIdentifierEscapes(raw.slice(1));
    return rest === null ? null : `#${rest}`;
  }
  return decodeIdentifierEscapes(raw);
};

const isRequireCallOrMember = (
  node: OutlineSyntaxNode | null,
  grammar: ScopeGrammarTable,
): boolean => {
  const unwrapped = unwrapSyntaxExpression(node);
  if (!unwrapped) return false;
  if (unwrapped.type === "call_expression") {
    const fn = unwrapSyntaxExpression(unwrapped.childForFieldName("function"));
    return fn?.type === "identifier" && decodeNodeName(fn, grammar) === "require";
  }
  if (grammar.memberWriteTargetTypes.has(unwrapped.type)) {
    return isRequireCallOrMember(unwrapped.childForFieldName("object"), grammar);
  }
  return false;
};

const collectPatternLeafNodes = (
  node: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  out: OutlineSyntaxNode[],
): void => {
  const { type } = node;
  if (
    type === "identifier" ||
    type === "type_identifier" ||
    type === "shorthand_property_identifier_pattern" ||
    type === "property_identifier"
  ) {
    out.push(node);
    return;
  }
  if (grammar.patternContainerTypes.has(type)) {
    for (const child of node.namedChildren) {
      if (child) collectPatternLeafNodes(child, grammar, out);
    }
    return;
  }
  if (type === "pair_pattern") {
    const val = node.childForFieldName("value");
    if (val) collectPatternLeafNodes(val, grammar, out);
    return;
  }
  if (type === "assignment_pattern" || type === "object_assignment_pattern") {
    const left = node.childForFieldName("left");
    if (left) collectPatternLeafNodes(left, grammar, out);
  }
};

const isInsideTupleType = (
  node: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  if (grammar.tupleTypeContainers.size === 0) return false;
  const p = parentOf(node, parentById);
  const pType = p?.type;
  if (
    pType !== "required_parameter" &&
    pType !== "optional_parameter" &&
    pType !== "rest_pattern"
  ) {
    return false;
  }
  let cur: OutlineSyntaxNode | null = p ?? null;
  while (cur) {
    const { type } = cur;
    if (grammar.tupleTypeContainers.has(type)) return true;
    if (type === "formal_parameters" || grammar.parameterStopTypes.has(type)) {
      return false;
    }
    cur = parentOf(cur, parentById);
  }
  return false;
};

const isParameterNode = (
  node: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  if (isInsideTupleType(node, grammar, parentById)) return false;
  let cur: OutlineSyntaxNode | null = parentOf(node, parentById);
  while (cur) {
    const { type } = cur;
    if (grammar.parameterContainers.has(type)) {
      if (
        (type === "default_parameter" ||
          type === "typed_default_parameter" ||
          type === "required_parameter" ||
          type === "optional_parameter") &&
        isNodeWithin(node, cur.childForFieldName("value"), parentById)
      ) {
        return false;
      }
      if (
        (type === "typed_parameter" ||
          type === "typed_default_parameter" ||
          type === "required_parameter" ||
          type === "optional_parameter") &&
        isNodeWithin(node, cur.childForFieldName("type"), parentById)
      ) {
        return false;
      }
      return true;
    }
    if (type === "arrow_function" && cur.childForFieldName("parameter")?.id === node.id) {
      return true;
    }
    if (
      type === "catch_clause" &&
      isNodeWithin(node, cur.childForFieldName("parameter"), parentById)
    ) {
      return true;
    }
    if (grammar.parameterStopTypes.has(type)) {
      break;
    }
    cur = parentOf(cur, parentById);
  }
  return false;
};

const findDeclaringAncestor = (
  node: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): OutlineSyntaxNode => {
  let cur: OutlineSyntaxNode | null = node;
  while (cur) {
    const p = parentOf(cur, parentById);
    if (!p) break;
    if (grammar.declaringNodeTypes.has(p.type) || isUsingAssignmentExpression(p, parentById)) {
      return p;
    }
    cur = p;
  }
  return parentOf(node, parentById) ?? node;
};

const isInsidePlainJsAssignmentPattern = (
  node: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  if (grammar.receiverStrategy !== "js") return false;
  let cur: OutlineSyntaxNode | null = parentOf(node, parentById);
  while (cur) {
    const { type } = cur;
    if (grammar.declaringNodeTypes.has(type) || grammar.parameterStopTypes.has(type)) {
      return false;
    }
    if (type === "assignment_expression" && !isUsingAssignmentExpression(cur, parentById)) {
      return isNodeWithin(node, cur.childForFieldName("left"), parentById);
    }
    cur = parentOf(cur, parentById);
  }
  return false;
};

const isInsideVarDeclaration = (
  node: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  if (grammar.receiverStrategy !== "js") return false;
  let cur: OutlineSyntaxNode | null = parentOf(node, parentById);
  while (cur) {
    const { type } = cur;
    if (type === "variable_declaration") return true;
    if (type === "lexical_declaration" || type === "using_declaration") return false;
    if (type === "for_in_statement") {
      return (
        hasAnonymousChild(cur, "var") &&
        isNodeWithin(node, cur.childForFieldName("left"), parentById)
      );
    }
    if (grammar.parameterStopTypes.has(type)) {
      return false;
    }
    cur = parentOf(cur, parentById);
  }
  return false;
};

const isConstOrImmutableBinding = (
  leafNode: OutlineSyntaxNode,
  declNode: OutlineSyntaxNode,
  isParam: boolean,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  if (grammar.allBindingsConst) return true;
  if (isParam) return false;
  if (grammar.alwaysConstDeclTypes.has(declNode.type)) return true;
  if (isUsingAssignmentExpression(declNode, parentById)) return true;
  let cur: OutlineSyntaxNode | null = parentOf(leafNode, parentById);
  while (cur) {
    const { type } = cur;
    if (type === "using_declaration") return true;
    if (type === "variable_declaration") return false;
    if (type === "lexical_declaration") {
      return hasAnonymousChild(cur, "const");
    }
    if (type === "for_in_statement") {
      return hasAnonymousChild(cur, "const") || hasAnonymousChild(cur, "using");
    }
    if (grammar.parameterStopTypes.has(type)) break;
    cur = parentOf(cur, parentById);
  }
  return false;
};

const isVarRequiringResolveUnresolved = (
  leafNode: OutlineSyntaxNode,
  declNode: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  if (grammar.receiverStrategy !== "js") return false;
  const dType = declNode.type;
  if (dType === "import_require_clause") return true;
  if (dType === "variable_declarator") {
    if (isNodeWithin(leafNode, declNode.childForFieldName("name"), parentById)) {
      return isRequireCallOrMember(declNode.childForFieldName("value"), grammar);
    }
  }
  return false;
};

const extractImportMetadata = (
  leafNode: OutlineSyntaxNode,
  declNode: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): ImportBindingMetadata | undefined => {
  const dType = declNode.type;
  if (
    dType !== "import_specifier" &&
    dType !== "namespace_import" &&
    dType !== "import_clause" &&
    dType !== "import_statement" &&
    dType !== "import_from_statement" &&
    dType !== "aliased_import"
  ) {
    return undefined;
  }
  if (grammar.receiverStrategy === "python") {
    let cur: OutlineSyntaxNode | null = parentOf(leafNode, parentById);
    let aliasedNode: OutlineSyntaxNode | null = null;
    while (cur) {
      const { type } = cur;
      if (type === "aliased_import") {
        aliasedNode = cur;
      } else if (type === "import_statement") {
        if (aliasedNode) {
          const dotted = aliasedNode.childForFieldName("name");
          return dotted
            ? { imported: "*", source: dotted.text.trim(), typeOnly: false }
            : undefined;
        }
        const dotted = parentOf(leafNode, parentById);
        if (dotted?.type === "dotted_name") {
          const segs = dotted.namedChildren
            .filter((c): c is OutlineSyntaxNode => c !== null && c.type === "identifier")
            .map((c) => c.text.trim())
            .filter(Boolean);
          if (segs.length === 1) {
            return { imported: "*", source: segs[0]!, typeOnly: false };
          }
          if (segs.length > 1) {
            return {
              imported: "*",
              source: segs[0]!,
              submoduleChain: segs.slice(1),
              typeOnly: false,
            };
          }
        }
        return undefined;
      } else if (type === "import_from_statement") {
        const modNode = cur.childForFieldName("module_name");
        const source = modNode ? modNode.text.trim() : "";
        if (!source) return undefined;
        if (aliasedNode) {
          const origNode = aliasedNode.childForFieldName("name");
          const imported = origNode ? origNode.text.trim() : leafNode.text.trim();
          return { imported, source, typeOnly: false };
        }
        return { imported: leafNode.text.trim(), source, typeOnly: false };
      } else if (grammar.rootScopeTypes.has(type) || grammar.parentBoundScopeTypes.has(type)) {
        break;
      }
      cur = parentOf(cur, parentById);
    }
    return undefined;
  }

  let cur: OutlineSyntaxNode | null = parentOf(leafNode, parentById);
  let specNode: OutlineSyntaxNode | null = null;
  let nsImportNode: OutlineSyntaxNode | null = null;
  let clauseNode: OutlineSyntaxNode | null = null;

  while (cur) {
    const { type } = cur;
    if (type === "import_specifier") specNode = cur;
    else if (type === "namespace_import") nsImportNode = cur;
    else if (type === "import_clause") clauseNode = cur;
    else if (type === "import_statement") {
      const srcNode = cur.childForFieldName("source");
      if (!srcNode) return undefined;
      const source = decodeJsStringLiteral(srcNode.text);
      const stmtTypeOnly = hasAnonymousChild(cur, "type");
      if (specNode) {
        const nameNode = specNode.childForFieldName("name");
        const imported = nameNode
          ? (decodeNodeName(nameNode, grammar) ?? decodeJsStringLiteral(nameNode.text))
          : leafNode.text.trim();
        const specTypeOnly = stmtTypeOnly || hasAnonymousChild(specNode, "type");
        return { imported, source, typeOnly: specTypeOnly };
      }
      if (nsImportNode) {
        return { imported: "*", source, typeOnly: stmtTypeOnly };
      }
      if (clauseNode) {
        return { imported: "default", source, typeOnly: stmtTypeOnly };
      }
      return undefined;
    } else if (grammar.rootScopeTypes.has(type) || type === "statement_block") {
      break;
    }
    cur = parentOf(cur, parentById);
  }
  return undefined;
};

const isHoistTargetScope = (
  scope: ScopeNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  if (scope.parent === null) return true;
  const { type } = scope.syntaxNode;
  if (grammar.rootScopeTypes.has(type)) return true;
  if (grammar.receiverStrategy === "python") {
    return !grammar.comprehensionScopeTypes.has(type);
  }
  if (type === "statement_block") {
    const parentType = parentOf(scope.syntaxNode, parentById)?.type;
    return parentType !== undefined && grammar.hoistBlockParentTypes.has(parentType);
  }
  return false;
};

const resolveTargetScopeForDefinition = (
  leafNode: OutlineSyntaxNode,
  declNode: OutlineSyntaxNode,
  hoisted: boolean,
  innermostScope: ScopeNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): ScopeNode => {
  let targetScope = innermostScope;

  if (
    targetScope.syntaxNode.id === declNode.id &&
    grammar.parentBoundScopeTypes.has(declNode.type) &&
    targetScope.parent !== null
  ) {
    const leafParentType = parentOf(leafNode, parentById)?.type;
    const isOwnName =
      declNode.type === "type_alias_statement"
        ? leafParentType === "type" || leafParentType === "generic_type"
        : isNodeWithin(leafNode, declNode.childForFieldName("name"), parentById);
    if (isOwnName) {
      targetScope = targetScope.parent;
    }
  }

  if (hoisted) {
    let cur: ScopeNode = targetScope;
    while (cur.parent !== null && !isHoistTargetScope(cur, grammar, parentById)) {
      cur = cur.parent;
    }
    targetScope = cur;
  }

  return targetScope;
};

const isSameNamedFunctionExpression = (
  leafNode: OutlineSyntaxNode,
  declNode: OutlineSyntaxNode,
  decodedName: string,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  if (!grammar.selfNamedExpressionTypes.has(declNode.type)) {
    return false;
  }
  if (!isNodeWithin(leafNode, declNode.childForFieldName("name"), parentById)) return false;
  const parent = parentOf(declNode, parentById);
  if (parent?.type !== "variable_declarator") return false;
  const varNameNode = parent.childForFieldName("name");
  if (!varNameNode || varNameNode.type !== "identifier") return false;
  const outerDecoded = decodeNodeName(varNameNode, grammar);
  return outerDecoded === decodedName;
};

/**
 * Builds the `ScopeTree` for `rootNode` from `matches` of the grammar's
 * `locals.scm` query and `grammar` table.
 */
export const buildScopeTree = (
  rootNode: ScopeSyntaxNode,
  matches: readonly OutlineQueryMatch[],
  grammar: ScopeGrammarTable,
): ScopeTree => {
  const scopeSyntaxNodes = new Map<number, OutlineSyntaxNode>();
  scopeSyntaxNodes.set(rootNode.id, rootNode);

  const rawDefCaptures: Array<{
    readonly node: OutlineSyntaxNode;
    readonly namespace: DefinitionNamespace;
  }> = [];

  for (const match of matches) {
    for (const cap of match.captures) {
      switch (cap.name) {
        case "local.scope":
          scopeSyntaxNodes.set(cap.node.id, cap.node);
          break;
        case "local.definition":
        case "local.definition.var":
        case "local.definition.parameter":
        case "local.definition.value":
          rawDefCaptures.push({ node: cap.node, namespace: "value" });
          break;
        case "local.definition.type":
          rawDefCaptures.push({ node: cap.node, namespace: "type" });
          break;
        case "local.definition.import":
        case "local.definition.both":
          rawDefCaptures.push({ node: cap.node, namespace: "both" });
          break;
        case "local.definition.hoisted":
          rawDefCaptures.push({ node: cap.node, namespace: "hoisted" });
          break;
        default:
          break;
      }
    }
  }

  const scopeBySyntaxId = new Map<number, ScopeNode>();
  const parentById = new Map<number, OutlineSyntaxNode>();

  const makeScopeNode = (syntaxNode: OutlineSyntaxNode, parent: ScopeNode | null): ScopeNode => {
    const implicitList = grammar.implicitBindings[syntaxNode.type] ?? [];
    const scopeNode: ScopeNode = {
      id: syntaxNode.id,
      syntaxNode,
      parent,
      children: [],
      definitions: new Map<string, ScopeDefinitionEntry[]>(),
      reassignedNames: new Map<string, OutlineSyntaxNode[]>(),
      scopeChangedNames: new Set<string>(),
      outerNames: new Map<string, "global" | "nonlocal">(),
      transparent: grammar.transparentScopeTypes.has(syntaxNode.type),
      implicitNames: new Set<string>(implicitList),
    };
    scopeBySyntaxId.set(syntaxNode.id, scopeNode);
    if (parent) {
      parent.children.push(scopeNode);
    }
    return scopeNode;
  };

  const rootScope = makeScopeNode(rootNode, null);

  const walkScopes = (node: OutlineSyntaxNode, currentScope: ScopeNode): void => {
    let nextScope = currentScope;
    if (node.id !== rootNode.id && scopeSyntaxNodes.has(node.id)) {
      nextScope = makeScopeNode(node, currentScope);
    }
    for (const child of node.namedChildren) {
      if (child) {
        parentById.set(child.id, node);
        walkScopes(child, nextScope);
      }
    }
  };
  walkScopes(rootNode, rootScope);

  const findInnermostScope = (node: OutlineSyntaxNode): ScopeNode => {
    let cur: OutlineSyntaxNode | null = node;
    while (cur) {
      const found = scopeBySyntaxId.get(cur.id);
      if (found) return found;
      cur = parentById.get(cur.id) ?? null;
    }
    return rootScope;
  };

  const capturedDefinitionIds = new Set<number>();
  let hasDecodeError = false;
  let hasFileWideBan = false;

  const leafKindByNodeId = new Map<
    number,
    { readonly node: OutlineSyntaxNode; readonly namespace: DefinitionNamespace }
  >();

  const registerLeafCapture = (leaf: OutlineSyntaxNode, namespace: DefinitionNamespace): void => {
    if (
      isInsidePlainJsAssignmentPattern(leaf, grammar, parentById) ||
      isInsideTupleType(leaf, grammar, parentById)
    ) {
      return;
    }
    const existing = leafKindByNodeId.get(leaf.id);
    if (!existing) {
      leafKindByNodeId.set(leaf.id, { node: leaf, namespace });
      return;
    }
    if (
      (namespace === "type" && existing.namespace === "both") ||
      (namespace === "hoisted" && existing.namespace === "value")
    ) {
      leafKindByNodeId.set(leaf.id, { node: leaf, namespace });
    }
  };

  for (const { node: capNode, namespace } of rawDefCaptures) {
    if (capNode.type === "nested_identifier") {
      const segments: OutlineSyntaxNode[] = [];
      const collectSegments = (n: OutlineSyntaxNode): void => {
        if (n.type === "identifier" || n.type === "property_identifier") {
          segments.push(n);
          return;
        }
        for (const c of n.namedChildren) {
          if (c) collectSegments(c);
        }
      };
      collectSegments(capNode);
      for (const seg of segments) {
        capturedDefinitionIds.add(seg.id);
        registerLeafCapture(seg, namespace);
      }
      continue;
    }

    if (grammar.patternContainerTypes.has(capNode.type)) {
      const leaves: OutlineSyntaxNode[] = [];
      collectPatternLeafNodes(capNode, grammar, leaves);
      for (const leaf of leaves) {
        registerLeafCapture(leaf, namespace);
      }
      continue;
    }

    registerLeafCapture(capNode, namespace);
  }

  for (const { node: leafNode, namespace } of leafKindByNodeId.values()) {
    capturedDefinitionIds.add(leafNode.id);
    const decoded = decodeNodeName(leafNode, grammar);
    if (decoded === null) {
      hasDecodeError = true;
      continue;
    }
    if (!decoded) continue;

    const declNode = findDeclaringAncestor(leafNode, grammar, parentById);
    if (isSameNamedFunctionExpression(leafNode, declNode, decoded, grammar, parentById)) {
      continue;
    }

    const innermost = findInnermostScope(leafNode);
    const leafParent = parentById.get(leafNode.id);
    let targetScope: ScopeNode;
    if (
      (declNode.type === "internal_module" || declNode.type === "module") &&
      leafParent?.type === "nested_identifier"
    ) {
      const moduleScope = scopeBySyntaxId.get(declNode.id) ?? innermost;
      const isRootSegment =
        leafParent.childForFieldName("object")?.id === leafNode.id &&
        parentById.get(leafParent.id)?.id === declNode.id;
      targetScope = isRootSegment && moduleScope.parent ? moduleScope.parent : moduleScope;
    } else {
      targetScope = resolveTargetScopeForDefinition(
        leafNode,
        declNode,
        namespace === "hoisted",
        innermost,
        grammar,
        parentById,
      );
    }

    const isParam = isParameterNode(leafNode, grammar, parentById);
    const isConst = isConstOrImmutableBinding(leafNode, declNode, isParam, grammar, parentById);
    const isRequireInit = isVarRequiringResolveUnresolved(leafNode, declNode, grammar, parentById);
    const isImportAlias = declNode.type === "import_alias";
    const importMeta = extractImportMetadata(leafNode, declNode, grammar, parentById);

    let effectiveNs: "value" | "type" | "both" = namespace === "hoisted" ? "value" : namespace;
    if (importMeta?.typeOnly) {
      effectiveNs = "type";
    }

    const entry: ScopeDefinitionEntry = {
      name: decoded,
      node: leafNode,
      declNode,
      namespace: effectiveNs,
      hoisted: namespace === "hoisted",
      isParameter: isParam,
      isConst,
      isRequireInitialized: isRequireInit,
      isImportAlias,
      ...(importMeta ? { importMeta } : {}),
      range: toNodeRange(leafNode, isParam ? "parameter" : "variable"),
    };

    const list = targetScope.definitions.get(decoded);
    if (list) {
      list.push(entry);
    } else {
      targetScope.definitions.set(decoded, [entry]);
    }
  }

  // Second pass over AST:
  // 1. Structural declaration counter (`declarationCounts`) and `uncapturedStructuralBindings`;
  // 2. File-wide bans (`eval`, `exec`, `with_statement`, `wildcard_import`);
  // 3. Reassignments, member mutations (`mutatedModuleRoots`), and `global`/`nonlocal`.
  const declarationCounts = new Map<string, number>();
  const countedDeclNodeIds = new Set<number>();
  const mutatedModuleRoots = new Set<string>();
  const mutatedMembers = new Map<string, number>();
  const globalScopeChangedNames = new Set<string>();
  const uncapturedStructuralBindings: UncapturedStructuralBinding[] = [];

  const incrementDeclarationCount = (node: OutlineSyntaxNode, name: string): void => {
    if (!name || countedDeclNodeIds.has(node.id)) return;
    countedDeclNodeIds.add(node.id);
    declarationCounts.set(name, (declarationCounts.get(name) ?? 0) + 1);
  };

  for (const sc of scopeBySyntaxId.values()) {
    for (const entries of sc.definitions.values()) {
      for (const entry of entries) {
        incrementDeclarationCount(entry.node, entry.name);
      }
    }
  }

  const findNearestValueBindingScope = (startScope: ScopeNode, name: string): ScopeNode => {
    let cur: ScopeNode | null = startScope;
    while (cur) {
      const defs = cur.definitions.get(name);
      if (defs?.some((d) => d.namespace === "value" || d.namespace === "both")) {
        return cur;
      }
      cur = cur.parent;
    }
    return rootScope;
  };

  const extractRootMemberTarget = (lhs: OutlineSyntaxNode | null): string | null => {
    const rootNodeMatch = extractMutationRootNode(lhs, { requireMemberOrSubscript: true });
    if (!rootNodeMatch) return null;
    return decodeNodeName(rootNodeMatch, grammar);
  };

  const recordWriteTargetTree = (
    rawTarget: OutlineSyntaxNode | null,
    scope: ScopeNode,
    isReassignment: boolean,
  ): void => {
    const target = unwrapSyntaxExpression(rawTarget);
    if (!target) return;
    if (grammar.memberWriteTargetTypes.has(target.type)) {
      const memberRoot = extractRootMemberTarget(target);
      if (memberRoot) {
        const targetScope = findNearestValueBindingScope(scope, memberRoot);
        for (const { importMeta } of targetScope.definitions.get(memberRoot) ?? []) {
          if (!importMeta) continue;
          const path = importedPath(importMeta) + memberPath(target);
          const known = mutatedMembers.get(path) ?? Infinity;
          mutatedMembers.set(path, Math.min(known, target.startIndex));
        }
        if (targetScope === rootScope) {
          mutatedModuleRoots.add(memberRoot);
        }
      }
      return;
    }
    if (target.type === "identifier" || target.type === "shorthand_property_identifier_pattern") {
      const name = decodeNodeName(target, grammar);
      if (!name) return;
      const targetScope = findNearestValueBindingScope(scope, name);
      if (isReassignment) {
        const targets = targetScope.reassignedNames.get(name);
        if (targets) targets.push(target);
        else targetScope.reassignedNames.set(name, [target]);
        incrementDeclarationCount(target, name);
      }
      return;
    }
    if (target.type === "pair_pattern") {
      recordWriteTargetTree(target.childForFieldName("value"), scope, isReassignment);
      return;
    }
    if (target.type === "assignment_pattern" || target.type === "object_assignment_pattern") {
      recordWriteTargetTree(target.childForFieldName("left"), scope, isReassignment);
      return;
    }
    if (target.type === "as_pattern") {
      recordWriteTargetTree(target.childForFieldName("alias"), scope, isReassignment);
      return;
    }
    if (
      grammar.patternContainerTypes.has(target.type) ||
      target.type === "parenthesized_expression" ||
      target.type === "as_pattern_target"
    ) {
      for (const child of target.namedChildren) {
        if (child) recordWriteTargetTree(child, scope, isReassignment);
      }
    }
  };

  const walkAstMetadata = (
    node: OutlineSyntaxNode,
    currentScope: ScopeNode,
    inErrorSubtree: boolean,
  ): void => {
    const { type } = node;
    const nodeScope = scopeBySyntaxId.get(node.id) ?? currentScope;
    const nextInError = inErrorSubtree || type === "ERROR";
    const isIdentLike =
      type === "identifier" ||
      type === "type_identifier" ||
      type === "shorthand_property_identifier_pattern" ||
      type === "shorthand_property_identifier" ||
      type === "property_identifier" ||
      type === "private_property_identifier";

    if (grammar.decodeEscapes) {
      if (type === "ERROR" && node.namedChildren.length === 0 && node.text.includes("\\")) {
        if (decodeIdentifierEscapes(node.text) === null) {
          hasDecodeError = true;
        }
      } else if (isIdentLike && !capturedDefinitionIds.has(node.id) && node.text.includes("\\")) {
        if (decodeNodeName(node, grammar) === null) {
          hasDecodeError = true;
        }
      }
    }

    if (
      isIdentLike &&
      !capturedDefinitionIds.has(node.id) &&
      isStructuralCatchAllBinding(node, inErrorSubtree, parentById)
    ) {
      const decoded = decodeNodeName(node, grammar);
      if (decoded === null) {
        hasDecodeError = true;
        uncapturedStructuralBindings.push({
          name: null,
          nodeScopeId: nodeScope.id,
          targetScopeId: nodeScope.id,
        });
      } else if (decoded) {
        const declNode = findDeclaringAncestor(node, grammar, parentById);
        if (!isSameNamedFunctionExpression(node, declNode, decoded, grammar, parentById)) {
          incrementDeclarationCount(node, decoded);
          const targetScope = resolveTargetScopeForDefinition(
            node,
            declNode,
            isInsideVarDeclaration(node, grammar, parentById),
            nodeScope,
            grammar,
            parentById,
          );
          uncapturedStructuralBindings.push({
            name: decoded,
            nodeScopeId: nodeScope.id,
            targetScopeId: targetScope.id,
          });
        }
      }
    }

    if (type === "identifier") {
      const decoded = decodeNodeName(node, grammar);
      if (decoded !== null && grammar.bannedIdentifiers.has(decoded)) {
        hasFileWideBan = true;
      }
    } else if (grammar.bannedStatementTypes.has(type)) {
      hasFileWideBan = true;
    }

    if (grammar.receiverStrategy === "python") {
      if (type === "global_statement") {
        for (const child of node.namedChildren) {
          if (child?.type === "identifier") {
            const name = child.text.trim();
            if (name) {
              nodeScope.outerNames.set(name, "global");
              nodeScope.scopeChangedNames.add(name);
              rootScope.scopeChangedNames.add(name);
              globalScopeChangedNames.add(name);
              incrementDeclarationCount(child, name);
            }
          }
        }
      } else if (type === "nonlocal_statement") {
        for (const child of node.namedChildren) {
          if (child?.type === "identifier") {
            const name = child.text.trim();
            if (name) {
              nodeScope.outerNames.set(name, "nonlocal");
              let cur: ScopeNode | null = nodeScope;
              while (cur && cur !== rootScope) {
                cur.scopeChangedNames.add(name);
                cur = cur.parent;
              }
              incrementDeclarationCount(child, name);
            }
          }
        }
      } else if (
        type === "assignment" ||
        type === "augmented_assignment" ||
        type === "for_statement"
      ) {
        recordWriteTargetTree(node.childForFieldName("left"), nodeScope, false);
      } else if (type === "with_item") {
        recordWriteTargetTree(node.childForFieldName("value"), nodeScope, false);
      } else if (type === "delete_statement") {
        for (const child of node.namedChildren) {
          if (child) recordWriteTargetTree(child, nodeScope, true);
        }
      } else if (type === "call") {
        const fn = node.childForFieldName("function");
        if (fn?.type === "attribute") {
          const obj = fn.childForFieldName("object");
          if (obj?.type === "identifier" && obj.text.trim() === "__all__") {
            mutatedModuleRoots.add("__all__");
          }
        }
      }
    } else {
      if (type === "assignment_expression" && !isUsingAssignmentExpression(node, parentById)) {
        recordWriteTargetTree(node.childForFieldName("left"), nodeScope, true);
      } else if (type === "augmented_assignment_expression") {
        recordWriteTargetTree(node.childForFieldName("left"), nodeScope, true);
      } else if (type === "update_expression") {
        recordWriteTargetTree(node.childForFieldName("argument"), nodeScope, true);
      } else if (type === "unary_expression" && hasAnonymousChild(node, "delete")) {
        recordWriteTargetTree(node.childForFieldName("argument"), nodeScope, false);
      } else if (type === "for_in_statement") {
        if (
          !hasAnonymousChild(node, "const") &&
          !hasAnonymousChild(node, "let") &&
          !hasAnonymousChild(node, "var") &&
          !hasAnonymousChild(node, "using")
        ) {
          recordWriteTargetTree(node.childForFieldName("left"), nodeScope, true);
        }
      }
    }

    for (const child of node.namedChildren) {
      if (child) walkAstMetadata(child, nodeScope, nextInError);
    }
  };

  walkAstMetadata(rootNode, rootScope, rootNode.type === "ERROR");

  return {
    grammar,
    rootNode,
    rootScope,
    scopeBySyntaxId,
    parentById,
    capturedDefinitionIds,
    uncapturedStructuralBindings,
    declarationCounts,
    mutatedModuleRoots,
    mutatedMembers,
    globalScopeChangedNames,
    hasFileWideBan,
    hasDecodeError,
  };
};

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
    if (!next) break;
    cur = next;
  }
  return cur;
};

const findDecoratorOrComputedOuterBoundary = (
  node: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): OutlineSyntaxNode | null => {
  const {
    decoratorTypes,
    computedPropertyTypes,
    classBodyMemberTypes,
    signatureMemberTypes,
    classContainerTypes,
  } = grammar.decoratorBoundaries;

  let cur: OutlineSyntaxNode | null = parentOf(node, parentById);
  let triggerNode: OutlineSyntaxNode | null = null;

  while (cur) {
    if (decoratorTypes.has(cur.type)) {
      triggerNode = cur;
    } else if (computedPropertyTypes.has(cur.type)) {
      const p = parentOf(cur, parentById);
      const pType = p?.type;
      const gpType = p ? parentOf(p, parentById)?.type : undefined;
      if (pType !== undefined && classBodyMemberTypes.has(pType) && gpType === "class_body") {
        triggerNode = cur;
      } else if (pType !== undefined && signatureMemberTypes.has(pType)) {
        triggerNode = cur;
      }
    }
    cur = parentOf(cur, parentById);
  }

  if (!triggerNode) return null;

  let anc: OutlineSyntaxNode | null = parentOf(triggerNode, parentById);
  while (anc) {
    if (classContainerTypes.has(anc.type)) {
      return anc;
    }
    anc = parentOf(anc, parentById);
  }
  return triggerNode;
};

const resolveLookupAnchorNode = (
  refNode: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): OutlineSyntaxNode => {
  if (grammar.receiverStrategy === "python") {
    let cur: OutlineSyntaxNode | null = refNode;
    while (cur) {
      const p = parentOf(cur, parentById);
      if (!p) break;
      if (grammar.decoratorBoundaries.decoratorTypes.has(p.type)) {
        const decDef = parentOf(p, parentById);
        const decParent = decDef ? parentOf(decDef, parentById) : null;
        if (decDef?.type === "decorated_definition" && decParent) {
          return decParent;
        }
      }
      if (
        (p.type === "default_parameter" || p.type === "typed_default_parameter") &&
        isNodeWithin(refNode, p.childForFieldName("value"), parentById)
      ) {
        let fnAnc: OutlineSyntaxNode | null = parentOf(p, parentById);
        while (fnAnc && fnAnc.type !== "function_definition" && fnAnc.type !== "lambda") {
          fnAnc = parentOf(fnAnc, parentById);
        }
        const fnParent = fnAnc ? parentOf(fnAnc, parentById) : null;
        if (fnParent) {
          return fnParent;
        }
      }
      if (
        ((p.type === "typed_parameter" || p.type === "typed_default_parameter") &&
          isNodeWithin(refNode, p.childForFieldName("type"), parentById)) ||
        (p.type === "function_definition" &&
          isNodeWithin(refNode, p.childForFieldName("return_type"), parentById))
      ) {
        let fnAnc: OutlineSyntaxNode | null = p;
        while (fnAnc && fnAnc.type !== "function_definition") {
          fnAnc = parentOf(fnAnc, parentById);
        }
        if (fnAnc) {
          const typeParams = fnAnc.childForFieldName("type_parameters");
          if (typeParams) {
            return fnAnc;
          }
          const fnParent = parentOf(fnAnc, parentById);
          if (fnParent) return fnParent;
        }
      }
      if (
        p.type === "class_definition" &&
        isNodeWithin(refNode, p.childForFieldName("superclasses"), parentById)
      ) {
        const typeParams = p.childForFieldName("type_parameters");
        if (typeParams) {
          return p;
        }
        const pParent = parentOf(p, parentById);
        if (pParent) return pParent;
      }
      if (
        p.type === "for_in_clause" &&
        isNodeWithin(refNode, p.childForFieldName("right"), parentById)
      ) {
        const pParent = parentOf(p, parentById);
        if (pParent && grammar.comprehensionScopeTypes.has(pParent.type)) {
          let comp: OutlineSyntaxNode = pParent;
          while (true) {
            const cp = parentOf(comp, parentById);
            const cpp = cp ? parentOf(cp, parentById) : null;
            if (
              cp?.type === "for_in_clause" &&
              isNodeWithin(comp, cp.childForFieldName("right"), parentById) &&
              cpp &&
              grammar.comprehensionScopeTypes.has(cpp.type) &&
              cpp.namedChildren.find((c) => c?.type === "for_in_clause")?.id === cp.id
            ) {
              comp = cpp;
            } else {
              break;
            }
          }
          const firstFor = pParent.namedChildren.find((c) => c?.type === "for_in_clause");
          const compParent = parentOf(comp, parentById);
          if (firstFor?.id === p.id && compParent) {
            return compParent;
          }
        }
      }
      if (p.type === "block") {
        break;
      }
      cur = p;
    }
    return refNode;
  }

  const boundary = findDecoratorOrComputedOuterBoundary(refNode, grammar, parentById);
  const boundaryParent = boundary ? parentOf(boundary, parentById) : null;
  if (boundaryParent) {
    return boundaryParent;
  }
  return refNode;
};

/** Whether a class body has given `name` a value by the time it reaches `node`. */
const isDefinedInClassBefore = (
  scope: ScopeNode,
  name: string,
  node: OutlineSyntaxNode,
  parentById: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean =>
  (scope.definitions.get(name) ?? []).some(({ node: defined, declNode }) => {
    if (defined.id === node.id) return true;
    // The value of `x = x`, and the defaults of `def x(a=x)`, are read before `x` is set.
    const readFirst = declNode.childForFieldName("name")
      ? declNode
      : declNode.childForFieldName("right");
    return defined.startIndex < node.startIndex && !isNodeWithin(node, readFirst, parentById);
  });

/** The scope whose definition of `name` is meant at `node`. */
export const definingScope = (
  scopeTree: ScopeTree,
  node: OutlineSyntaxNode,
  name: string,
): ScopeNode | null => {
  const { scopeBySyntaxId, parentById, rootScope, grammar } = scopeTree;
  let at: OutlineSyntaxNode | null = resolveLookupAnchorNode(node, grammar, parentById);
  while (at && !scopeBySyntaxId.has(at.id)) at = parentOf(at, parentById);
  let scope: ScopeNode | null = (at && scopeBySyntaxId.get(at.id)) ?? rootScope;
  // A Python class body reads the outer variable until it sets its own.
  if (
    grammar.receiverStrategy === "python" &&
    scope.syntaxNode.type === "class_definition" &&
    !isDefinedInClassBefore(scope, name, node, parentById)
  ) {
    scope = scopeAround(scope, name, scopeTree);
  }
  while (scope && !scope.definitions.get(name)?.length) scope = scopeAround(scope, name, scopeTree);
  return scope;
};

interface ExtractedChain {
  readonly eligible: boolean;
  readonly identifier: string;
  readonly chain: string[];
  readonly rootNode: OutlineSyntaxNode;
  readonly position: ScopePositionNamespace;
  readonly isTypeChain: boolean;
}

const isInsideNestedTypeIdentifier = (
  node: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  if (grammar.typePositionNodes.size === 0) return false;
  let cur: OutlineSyntaxNode | null = node;
  while (cur) {
    if (cur.type === "nested_type_identifier") return true;
    if (
      cur.type === "type_annotation" ||
      cur.type === "statement_block" ||
      grammar.rootScopeTypes.has(cur.type)
    ) {
      break;
    }
    cur = parentOf(cur, parentById);
  }
  return false;
};

const isTypeExportSpecifierNode = (
  node: OutlineSyntaxNode,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  const parent = parentOf(node, parentById);
  if (parent?.type !== "export_specifier") return false;
  if (hasAnonymousChild(parent, "type")) return true;
  const gp = parentOf(parent, parentById);
  const exportStmt = gp ? parentOf(gp, parentById) : null;
  return exportStmt?.type === "export_statement" && hasAnonymousChild(exportStmt, "type");
};

const extractChainAndEligibility = (
  clickedNode: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): ExtractedChain => {
  const { type } = clickedNode;
  const inTypeChain = isInsideNestedTypeIdentifier(clickedNode, grammar, parentById);
  const position: ScopePositionNamespace =
    grammar.typePositionNodes.has(type) ||
    inTypeChain ||
    isTypeExportSpecifierNode(clickedNode, parentById)
      ? "type"
      : "value";

  if (!grammar.clickableNodeTypes.has(type)) {
    return {
      eligible: false,
      identifier: "",
      chain: [],
      rootNode: clickedNode,
      position,
      isTypeChain: false,
    };
  }

  const decodedIdent =
    type === "this" ? "this" : type === "super" ? "super" : decodeNodeName(clickedNode, grammar);

  if (decodedIdent === null || decodedIdent === "") {
    return {
      eligible: false,
      identifier: "",
      chain: [],
      rootNode: clickedNode,
      position,
      isTypeChain: false,
    };
  }

  if (grammar.nonReferencePositions.has(type)) {
    return {
      eligible: false,
      identifier: decodedIdent,
      chain: [decodedIdent],
      rootNode: clickedNode,
      position,
      isTypeChain: false,
    };
  }

  const parent = parentOf(clickedNode, parentById);

  if (grammar.receiverStrategy === "python") {
    if (
      parent?.type === "keyword_argument" &&
      parent.childForFieldName("name")?.id === clickedNode.id
    ) {
      return {
        eligible: false,
        identifier: decodedIdent,
        chain: [decodedIdent],
        rootNode: clickedNode,
        position,
        isTypeChain: false,
      };
    }
    if (parent?.type === "keyword_pattern" && parent.namedChildren[0]?.id === clickedNode.id) {
      return {
        eligible: false,
        identifier: decodedIdent,
        chain: [decodedIdent],
        rootNode: clickedNode,
        position,
        isTypeChain: false,
      };
    }
    const grand = parent ? parentOf(parent, parentById) : null;
    if (
      parent?.type === "dotted_name" &&
      grand?.type === "import_from_statement" &&
      isNodeWithin(parent, grand.childForFieldName("module_name"), parentById)
    ) {
      return {
        eligible: false,
        identifier: decodedIdent,
        chain: [decodedIdent],
        rootNode: clickedNode,
        position,
        isTypeChain: false,
      };
    }
    if (
      parent?.type === "dotted_name" &&
      grand?.type === "aliased_import" &&
      isNodeWithin(parent, grand.childForFieldName("name"), parentById) &&
      grand.childForFieldName("alias") !== null
    ) {
      return {
        eligible: false,
        identifier: decodedIdent,
        chain: [decodedIdent],
        rootNode: clickedNode,
        position,
        isTypeChain: false,
      };
    }
    if (
      parent !== null &&
      grammar.memberChainTypes.has(parent.type) &&
      parent.childForFieldName("attribute")?.id === clickedNode.id
    ) {
      const segments: string[] = [decodedIdent];
      let curObj: OutlineSyntaxNode | null = parent.childForFieldName("object");
      while (curObj && grammar.memberChainTypes.has(curObj.type)) {
        const attrNode = curObj.childForFieldName("attribute");
        if (!attrNode) {
          return {
            eligible: false,
            identifier: decodedIdent,
            chain: [decodedIdent],
            rootNode: clickedNode,
            position,
            isTypeChain: false,
          };
        }
        segments.unshift(attrNode.text.trim());
        curObj = curObj.childForFieldName("object");
      }
      if (!curObj || curObj.type !== "identifier") {
        return {
          eligible: false,
          identifier: decodedIdent,
          chain: [decodedIdent],
          rootNode: clickedNode,
          position,
          isTypeChain: false,
        };
      }
      const rootName = curObj.text.trim();
      if (rootName === "super") {
        return {
          eligible: false,
          identifier: decodedIdent,
          chain: ["super", ...segments],
          rootNode: curObj,
          position,
          isTypeChain: false,
        };
      }
      segments.unshift(rootName);
      return {
        eligible: true,
        identifier: decodedIdent,
        chain: segments,
        rootNode: curObj,
        position,
        isTypeChain: false,
      };
    }
    if (parent?.type === "dotted_name") {
      if (grand && grammar.dottedChainParentTypes.has(grand.type)) {
        const children = parent.namedChildren.filter((c): c is OutlineSyntaxNode => c !== null);
        const idx = children.findIndex((c) => c.id === clickedNode.id);
        if (idx >= 0) {
          const prefix = children.slice(0, idx + 1).map((c) => c.text.trim());
          return {
            eligible: true,
            identifier: decodedIdent,
            chain: prefix,
            rootNode: children[0]!,
            position,
            isTypeChain: false,
          };
        }
      }
    }
    if (decodedIdent === "super") {
      return {
        eligible: false,
        identifier: decodedIdent,
        chain: [decodedIdent],
        rootNode: clickedNode,
        position,
        isTypeChain: false,
      };
    }

    return {
      eligible: true,
      identifier: decodedIdent,
      chain: [decodedIdent],
      rootNode: clickedNode,
      position,
      isTypeChain: false,
    };
  }

  // JS / TS / TSX eligibility checks
  if (
    parent &&
    grammar.jsxElementTypes.has(parent.type) &&
    parent.childForFieldName("name")?.id === clickedNode.id &&
    /^[a-z]/.test(decodedIdent)
  ) {
    return {
      eligible: false,
      identifier: decodedIdent,
      chain: [decodedIdent],
      rootNode: clickedNode,
      position,
      isTypeChain: false,
    };
  }

  if (
    parent?.type === "import_specifier" &&
    parent.childForFieldName("name")?.id === clickedNode.id &&
    parent.childForFieldName("alias") !== null
  ) {
    return {
      eligible: false,
      identifier: decodedIdent,
      chain: [decodedIdent],
      rootNode: clickedNode,
      position,
      isTypeChain: false,
    };
  }

  if (parent?.type === "export_specifier") {
    const gp = parentOf(parent, parentById);
    const exportStmt = gp ? parentOf(gp, parentById) : null;
    if (exportStmt?.childForFieldName("source") !== null) {
      return {
        eligible: false,
        identifier: decodedIdent,
        chain: [decodedIdent],
        rootNode: clickedNode,
        position,
        isTypeChain: false,
      };
    }
    if (parent.childForFieldName("alias")?.id === clickedNode.id) {
      return {
        eligible: false,
        identifier: decodedIdent,
        chain: [decodedIdent],
        rootNode: clickedNode,
        position,
        isTypeChain: false,
      };
    }
  }

  const isMemberProperty =
    parent !== null &&
    grammar.memberChainTypes.has(parent.type) &&
    (parent.type === "nested_type_identifier"
      ? parent.childForFieldName("name")?.id === clickedNode.id
      : parent.childForFieldName("property")?.id === clickedNode.id);

  if (isMemberProperty && parent) {
    let topChain: OutlineSyntaxNode = parent;
    while (true) {
      const next = parentOf(topChain, parentById);
      if (!next || (next.type !== "nested_identifier" && next.type !== "member_expression")) {
        break;
      }
      topChain = next;
    }
    const topParent = parentOf(topChain, parentById);
    if (
      topParent &&
      (topParent.type === "internal_module" || topParent.type === "module") &&
      isNodeWithin(topChain, topParent.childForFieldName("name"), parentById)
    ) {
      return {
        eligible: true,
        identifier: decodedIdent,
        chain: [decodedIdent],
        rootNode: clickedNode,
        position,
        isTypeChain: inTypeChain,
      };
    }

    const segments: string[] = [decodedIdent];
    let curObj: OutlineSyntaxNode | null =
      parent.type === "nested_type_identifier"
        ? parent.childForFieldName("module")
        : parent.childForFieldName("object");

    while (curObj && grammar.memberChainTypes.has(curObj.type)) {
      const propNode =
        curObj.type === "nested_type_identifier"
          ? curObj.childForFieldName("name")
          : curObj.childForFieldName("property");
      if (!propNode) {
        return {
          eligible: false,
          identifier: decodedIdent,
          chain: [decodedIdent],
          rootNode: clickedNode,
          position,
          isTypeChain: inTypeChain,
        };
      }
      const propDecoded = decodeNodeName(propNode, grammar);
      if (!propDecoded) {
        return {
          eligible: false,
          identifier: decodedIdent,
          chain: [decodedIdent],
          rootNode: clickedNode,
          position,
          isTypeChain: inTypeChain,
        };
      }
      segments.unshift(propDecoded);
      curObj =
        curObj.type === "nested_type_identifier"
          ? curObj.childForFieldName("module")
          : curObj.childForFieldName("object");
    }

    if (!curObj) {
      return {
        eligible: false,
        identifier: decodedIdent,
        chain: [decodedIdent],
        rootNode: clickedNode,
        position,
        isTypeChain: inTypeChain,
      };
    }

    if (curObj.type === "super") {
      return {
        eligible: false,
        identifier: decodedIdent,
        chain: ["super", ...segments],
        rootNode: curObj,
        position,
        isTypeChain: false,
      };
    }

    if (
      curObj.type !== "identifier" &&
      curObj.type !== "type_identifier" &&
      curObj.type !== "this"
    ) {
      return {
        eligible: false,
        identifier: decodedIdent,
        chain: [decodedIdent],
        rootNode: clickedNode,
        position,
        isTypeChain: inTypeChain,
      };
    }

    if (curObj.type !== "this" && segments.some((s) => s.startsWith("#"))) {
      return {
        eligible: false,
        identifier: decodedIdent,
        chain: [decodedIdent],
        rootNode: clickedNode,
        position,
        isTypeChain: false,
      };
    }

    const rootDecoded = curObj.type === "this" ? "this" : decodeNodeName(curObj, grammar);
    if (!rootDecoded) {
      return {
        eligible: false,
        identifier: decodedIdent,
        chain: [decodedIdent],
        rootNode: clickedNode,
        position,
        isTypeChain: inTypeChain,
      };
    }
    segments.unshift(rootDecoded);
    return {
      eligible: true,
      identifier: decodedIdent,
      chain: segments,
      rootNode: curObj,
      position,
      isTypeChain: inTypeChain,
    };
  }

  if (type === "property_identifier") {
    const isEnumMemberDef =
      parent?.type === "enum_body" ||
      (parent?.type === "enum_assignment" &&
        parent.childForFieldName("name")?.id === clickedNode.id);
    if (!isEnumMemberDef) {
      return {
        eligible: false,
        identifier: decodedIdent,
        chain: [decodedIdent],
        rootNode: clickedNode,
        position,
        isTypeChain: false,
      };
    }
  }

  if (type === "private_property_identifier") {
    return {
      eligible: false,
      identifier: decodedIdent,
      chain: [decodedIdent],
      rootNode: clickedNode,
      position,
      isTypeChain: false,
    };
  }

  return {
    eligible: true,
    identifier: decodedIdent,
    chain: [decodedIdent],
    rootNode: clickedNode,
    position,
    isTypeChain: inTypeChain,
  };
};

const hasExplicitThisParameter = (methodNode: OutlineSyntaxNode): boolean => {
  const params = methodNode.childForFieldName("parameters");
  if (!params) return false;
  for (const child of params.namedChildren) {
    if (!child) continue;
    if (child.type === "this") return true;
    if (child.type === "required_parameter" || child.type === "optional_parameter") {
      const pat = child.childForFieldName("pattern") ?? child.childForFieldName("name");
      if (pat?.type === "this" || pat?.text.trim() === "this") return true;
    }
  }
  return false;
};

const extractClassNodeName = (
  classNode: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
): string | null => {
  const nameNode = classNode.childForFieldName("name");
  if (!nameNode) return null;
  const decoded = decodeNodeName(nameNode, grammar);
  return decoded && decoded !== "" ? decoded : null;
};

/**
 * Receiver allowlist for JS/TS `this`:
 * `this` counts ONLY directly inside a class method or accessor body, or a class
 * field initializer, with no explicit `this` parameter. Never in decorators,
 * computed keys, heritage clauses, or parameter defaults.
 */
const resolveJsReceiverOnAst = (
  refNode: OutlineSyntaxNode,
  chain: readonly string[],
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): ScopeBinding => {
  if (chain[0] !== "this") {
    return { kind: "unresolved" };
  }
  const isPrivate = chain[1]?.startsWith("#") === true;
  const receiverKind: "this" | "private" = isPrivate ? "private" : "this";
  const { methodTypes, fieldTypes, staticBlockTypes, passthroughTypes, banTypes } =
    grammar.receiverOwners;

  let cur: OutlineSyntaxNode | null = parentOf(refNode, parentById);
  while (cur) {
    const { type } = cur;

    if (banTypes.has(type)) {
      return { kind: "unresolved" };
    }

    if (passthroughTypes.has(type)) {
      cur = parentOf(cur, parentById);
      continue;
    }

    if (methodTypes.has(type)) {
      const parent = parentOf(cur, parentById);
      const classNode = parent ? parentOf(parent, parentById) : null;
      if (
        parent?.type === "class_body" &&
        classNode &&
        isNodeWithin(refNode, cur.childForFieldName("body"), parentById) &&
        !hasExplicitThisParameter(cur)
      ) {
        const isStatic = hasAnonymousChild(cur, "static");
        return {
          kind: "receiver",
          classRange: resolveClassRange(classNode, grammar, parentById),
          className: extractClassNodeName(classNode, grammar),
          isStatic,
          receiverKind,
        };
      }
      return { kind: "unresolved" };
    }

    if (fieldTypes.has(type)) {
      const parent = parentOf(cur, parentById);
      const classNode = parent ? parentOf(parent, parentById) : null;
      if (
        parent?.type === "class_body" &&
        classNode &&
        isNodeWithin(refNode, cur.childForFieldName("value"), parentById)
      ) {
        const isStatic = hasAnonymousChild(cur, "static");
        return {
          kind: "receiver",
          classRange: resolveClassRange(classNode, grammar, parentById),
          className: extractClassNodeName(classNode, grammar),
          isStatic,
          receiverKind,
        };
      }
      return { kind: "unresolved" };
    }

    if (staticBlockTypes.has(type)) {
      const parent = parentOf(cur, parentById);
      const classNode = parent ? parentOf(parent, parentById) : null;
      if (parent?.type === "class_body" && classNode) {
        return {
          kind: "receiver",
          classRange: resolveClassRange(classNode, grammar, parentById),
          className: extractClassNodeName(classNode, grammar),
          isStatic: true,
          receiverKind,
        };
      }
      return { kind: "unresolved" };
    }

    cur = parentOf(cur, parentById);
  }

  return { kind: "unresolved" };
};

const extractFirstPythonParameterName = (fnNode: OutlineSyntaxNode): string | null => {
  const paramsNode = fnNode.childForFieldName("parameters");
  if (!paramsNode) return null;
  for (const child of paramsNode.namedChildren) {
    if (!child) continue;
    if (child.type === "positional_separator" || child.type === "keyword_separator") {
      return null;
    }
    if (child.type === "list_splat_pattern" || child.type === "dictionary_splat_pattern") {
      return null;
    }
    if (child.type === "identifier") {
      return child.text.trim();
    }
    if (child.type === "default_parameter" || child.type === "typed_default_parameter") {
      const nameNode = child.childForFieldName("name");
      return nameNode?.type === "identifier" ? nameNode.text.trim() : null;
    }
    if (child.type === "typed_parameter") {
      const first = child.namedChildren[0];
      return first?.type === "identifier" ? first.text.trim() : null;
    }
    return null;
  }
  return null;
};

const isPythonNameMangled = (memberName: string | undefined): boolean =>
  memberName !== undefined &&
  memberName.length > 2 &&
  memberName.startsWith("__") &&
  !memberName.endsWith("__");

/**
 * Receiver allowlist for Python `self` / `cls`:
 * Counts ONLY as the first parameter of a method directly in a class body
 * (undecorated, or decorated with `classmethod` or `property` / `*.setter` / `*.deleter`),
 * when the reference sits inside that method's body (not in decorators, parameter
 * defaults, annotations, or nested functions).
 */
const resolvePythonReceiverOnAst = (
  refNode: OutlineSyntaxNode,
  rootName: string,
  chain: readonly string[],
  scope: ScopeNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): ScopeBinding | null => {
  if (rootName !== "self" && rootName !== "cls") {
    return null;
  }
  const { methodTypes, banTypes, allowedDecorators, allowedAttrDecorators } =
    grammar.receiverOwners;
  const fnNode = scope.syntaxNode;
  if (!methodTypes.has(fnNode.type)) return null;

  const firstParam = extractFirstPythonParameterName(fnNode);
  if (firstParam !== rootName) return null;

  const bodyNode = fnNode.childForFieldName("body");
  if (!isNodeWithin(refNode, bodyNode, parentById)) {
    return { kind: "unresolved" };
  }

  let cur: OutlineSyntaxNode | null = parentOf(refNode, parentById);
  while (cur && cur.id !== fnNode.id) {
    if (banTypes.has(cur.type)) {
      return { kind: "unresolved" };
    }
    cur = parentOf(cur, parentById);
  }

  let outer: OutlineSyntaxNode = fnNode;
  const decorators: OutlineSyntaxNode[] = [];
  const fnParent = parentOf(fnNode, parentById);
  if (fnParent?.type === "decorated_definition") {
    outer = fnParent;
    for (const child of outer.namedChildren) {
      if (child && grammar.decoratorBoundaries.decoratorTypes.has(child.type)) {
        decorators.push(child);
      }
    }
  }

  const block = parentOf(outer, parentById);
  const classNode = block ? parentOf(block, parentById) : null;
  if (
    block?.type !== "block" ||
    !classNode ||
    !grammar.decoratorBoundaries.classContainerTypes.has(classNode.type)
  ) {
    return null;
  }

  let isStatic = false;
  for (const dec of decorators) {
    const expr = dec.namedChildren[0];
    if (!expr) return { kind: "unresolved" };
    if (expr.type === "identifier") {
      const name = expr.text.trim();
      if (!allowedDecorators.has(name)) {
        return { kind: "unresolved" };
      }
      if (name === "classmethod") {
        isStatic = true;
      }
    } else if (expr.type === "attribute") {
      const attrNode = expr.childForFieldName("attribute");
      const attrName = attrNode?.text.trim() ?? "";
      if (!allowedAttrDecorators.has(attrName)) {
        return { kind: "unresolved" };
      }
      if (attrName === "classmethod") {
        isStatic = true;
      }
    } else {
      return { kind: "unresolved" };
    }
  }

  const isPrivate = isPythonNameMangled(chain[1]);
  const receiverKind: "this" | "private" = isPrivate ? "private" : "this";
  return {
    kind: "receiver",
    classRange: resolveClassRange(classNode, grammar, parentById),
    className: classNode.childForFieldName("name")?.text.trim() ?? null,
    isStatic,
    receiverKind,
  };
};

const areValidMergedDeclarations = (
  entries: readonly ScopeDefinitionEntry[],
  grammar: ScopeGrammarTable,
): boolean => {
  if (!grammar.supportsMergedDeclarations) return false;
  if (entries.length <= 1) return true;

  if (entries.some((e) => e.isParameter || e.importMeta !== undefined || e.isImportAlias)) {
    return false;
  }

  const declTypes = entries.map((e) => e.declNode.type);

  if (declTypes.every((t) => t === "interface_declaration")) {
    return true;
  }
  if (declTypes.every((t) => t === "enum_declaration")) {
    return true;
  }
  if (declTypes.every((t) => t === "internal_module" || t === "module")) {
    return true;
  }
  if (
    declTypes.every((t) => t === "function_signature" || t === "function_declaration") &&
    declTypes.filter((t) => t === "function_declaration").length <= 1
  ) {
    return true;
  }

  if (
    declTypes.every(
      (t) =>
        t === "class_declaration" ||
        t === "abstract_class_declaration" ||
        t === "interface_declaration" ||
        t === "internal_module" ||
        t === "module",
    ) &&
    declTypes.filter((t) => t === "class_declaration" || t === "abstract_class_declaration")
      .length <= 1
  ) {
    return true;
  }

  if (
    declTypes.every((t) => t === "enum_declaration" || t === "internal_module" || t === "module")
  ) {
    return true;
  }

  if (
    declTypes.every(
      (t) =>
        t === "function_declaration" ||
        t === "function_signature" ||
        t === "internal_module" ||
        t === "module",
    ) &&
    declTypes.filter((t) => t === "function_declaration").length <= 1
  ) {
    return true;
  }

  const hasTypeDecl = declTypes.some((t) => grammar.typeDeclarationTypes.has(t));
  const hasValueDecl = declTypes.some((t) => t === "variable_declarator");
  if (
    hasTypeDecl &&
    hasValueDecl &&
    entries.filter((e) => e.declNode.type === "variable_declarator").length === 1 &&
    entries.filter((e) => e.declNode.type === "type_alias_declaration").length <= 1 &&
    declTypes.every((t) => grammar.typeDeclarationTypes.has(t) || t === "variable_declarator")
  ) {
    return true;
  }

  return false;
};

const matchesNamespace = (
  entryNs: "value" | "type" | "both",
  queryPosition: ScopePositionNamespace,
  isNamespacePrefix: boolean,
): boolean => {
  if (isNamespacePrefix) {
    return entryNs === "both" || entryNs === "type";
  }
  if (entryNs === "both") return true;
  return entryNs === queryPosition;
};

const hasUncapturedBindingInEnclosingScopes = (
  scopeTree: ScopeTree,
  enclosingScopeIds: ReadonlySet<number>,
  rootName: string,
): boolean => {
  for (const u of scopeTree.uncapturedStructuralBindings) {
    if (
      (u.name === null || u.name === rootName) &&
      (enclosingScopeIds.has(u.targetScopeId) || enclosingScopeIds.has(u.nodeScopeId))
    ) {
      return true;
    }
  }
  return false;
};

const isAstModuleScopeDeclaration = (
  declNode: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  let cur: OutlineSyntaxNode | null = parentOf(declNode, parentById);
  while (cur) {
    if (!grammar.moduleScopeAncestors.has(cur.type)) {
      return false;
    }
    cur = parentOf(cur, parentById);
  }
  return true;
};

const resolveOuterDeclStartLine = (
  declNode: OutlineSyntaxNode,
  grammar: ScopeGrammarTable,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): number => {
  let outer = declNode;
  while (true) {
    const p = parentOf(outer, parentById);
    if (!p || !grammar.outerDeclWrapperTypes.has(p.type)) break;
    outer = p;
  }
  let startRow = outer.startPosition.row;
  let prev = outer.previousNamedSibling;
  while (prev && grammar.decoratorSiblingTypes.has(prev.type)) {
    startRow = prev.startPosition.row;
    prev = prev.previousNamedSibling;
  }
  return startRow + 1;
};

const isDefinitionVisibleAtRef = (
  entry: ScopeDefinitionEntry,
  refNode: OutlineSyntaxNode,
  parentById?: ReadonlyMap<number, OutlineSyntaxNode>,
): boolean => {
  if (entry.declNode.type === "infer_type") {
    let cond: OutlineSyntaxNode | null = parentOf(entry.declNode, parentById);
    while (cond && cond.type !== "conditional_type") {
      cond = parentOf(cond, parentById);
    }
    if (!cond) return false;
    return isNodeWithin(refNode, cond.childForFieldName("consequence"), parentById);
  }
  return true;
};

const checkBlobAndTreeGuards = (scopeTree: ScopeTree, options?: ResolveAtOptions): boolean => {
  if (options?.hasBlankedLines) return false;
  if (options?.text !== undefined) {
    const maxChars = options.maxChars ?? MAX_HIGHLIGHT_CHARS;
    const maxLine = options.maxLineLength ?? MAX_HIGHLIGHT_LINE;
    if (options.text.length > maxChars) return false;
    const lines = options.text.split("\n");
    for (const line of lines) {
      const len = line.endsWith("\r") ? line.length - 1 : line.length;
      if (len > maxLine) return false;
    }
  }
  if (scopeTree.rootNode.hasError || scopeTree.hasDecodeError || scopeTree.hasFileWideBan) {
    return false;
  }
  return true;
};

/**
 * Verifies that `name` is a proven module-scope binding in `scopeTree`:
 * - Clean AST without blanked lines, parse errors, decode errors, or file-wide bans;
 * - Structural catch-all cross-check at root scope;
 * - Not scope-changed (`global`/`nonlocal`) or reassigned;
 * - Not initialized from CommonJS `require(...)`;
 * - Bound once across the entire file (or valid TypeScript merged declarations);
 * - Every matching declaration sits at AST module scope (never hoisted out of a block/branch).
 */
export const proveModuleBinding = (
  scopeTree: ScopeTree,
  name: string,
  position: ScopePositionNamespace = "value",
  options?: ResolveAtOptions & {
    readonly isNamespacePrefix?: boolean;
    readonly requireConstForChain?: boolean;
  },
): ProvenModuleBinding | null => {
  if (!name || !checkBlobAndTreeGuards(scopeTree, options)) {
    return null;
  }

  const { rootScope, grammar, parentById } = scopeTree;
  if (hasUncapturedBindingInEnclosingScopes(scopeTree, new Set([rootScope.id]), name)) {
    return null;
  }

  if (rootScope.scopeChangedNames.has(name) || scopeTree.globalScopeChangedNames.has(name)) {
    return null;
  }

  if (position === "value" && rootScope.implicitNames.has(name)) {
    return null;
  }

  const allEntries = rootScope.definitions.get(name);
  if (!allEntries || allEntries.length === 0) {
    return null;
  }

  const isNamespacePrefix = Boolean(options?.isNamespacePrefix);
  const matchingEntries = allEntries.filter((e) =>
    matchesNamespace(e.namespace, position, isNamespacePrefix),
  );
  if (matchingEntries.length === 0) {
    return null;
  }

  if (position === "value" && rootScope.reassignedNames.has(name)) {
    return null;
  }

  if (matchingEntries.some((e) => e.isRequireInitialized)) {
    return null;
  }

  const fileDeclCount = scopeTree.declarationCounts.get(name) ?? 0;
  const isMergedModuleDecl =
    areValidMergedDeclarations(allEntries, grammar) && fileDeclCount === allEntries.length;

  if (fileDeclCount !== 1 && !isMergedModuleDecl) {
    return null;
  }

  if (matchingEntries.length > 1 && !areValidMergedDeclarations(matchingEntries, grammar)) {
    return null;
  }

  if (!matchingEntries.every((e) => isAstModuleScopeDeclaration(e.declNode, grammar, parentById))) {
    return null;
  }

  const primary = matchingEntries[0]!;
  if (primary.importMeta && matchingEntries.length > 1) {
    return null;
  }

  const isConst = matchingEntries.every((e) => e.isConst);
  const isMutatedRoot = scopeTree.mutatedModuleRoots.has(name);
  const isImportAlias = primary.isImportAlias;

  if (options?.requireConstForChain && !primary.importMeta) {
    if (isImportAlias || !isConst || isMutatedRoot) {
      return null;
    }
  }

  return {
    name,
    ranges: matchingEntries.map((e) => e.range),
    outerStartLines: matchingEntries.map((e) =>
      resolveOuterDeclStartLine(e.declNode, grammar, parentById),
    ),
    isConst,
    isMutatedRoot,
    isImportAlias,
    ...(primary.importMeta ? { importMeta: primary.importMeta } : {}),
  };
};

const parsePythonStringLiteralContent = (node: OutlineSyntaxNode): string | null => {
  if (node.type !== "string") return null;
  for (const child of node.namedChildren) {
    if (child?.type === "interpolation") return null;
  }
  const startNode = node.namedChildren.find((c) => c?.type === "string_start");
  const prefix = startNode ? startNode.text.replace(/['"]+$/, "").toLowerCase() : "";
  if (prefix.includes("f") || prefix.includes("b")) return null;
  const contentNodes = node.namedChildren.filter(
    (c): c is OutlineSyntaxNode => c !== null && c.type === "string_content",
  );
  if (contentNodes.length === 0) {
    const raw = node.text.trim();
    if (raw === '""' || raw === "''" || raw === '""""""' || raw === "''''''") {
      return "";
    }
    return null;
  }
  return contentNodes.map((c) => c.text).join("");
};

const parsePythonLiteralAllSet = (rhs: OutlineSyntaxNode | null): Set<string> | null => {
  if (!rhs || (rhs.type !== "list" && rhs.type !== "tuple")) return null;
  const names = new Set<string>();
  for (const elem of rhs.namedChildren) {
    if (!elem || elem.type !== "string") return null;
    const str = parsePythonStringLiteralContent(elem);
    if (str === null) return null;
    names.add(str);
  }
  return names;
};

/**
 * Resolves `exportedName` through `scopeTree`'s module export statements and
 * proves the underlying declaration via `proveModuleBinding`.
 */
export const proveModuleExport = (
  scopeTree: ScopeTree,
  exportedName: string,
  position: ScopePositionNamespace = "value",
  options?: ResolveAtOptions,
): ModuleExportResolution => {
  if (!exportedName || !checkBlobAndTreeGuards(scopeTree, options)) {
    return { status: "uninspectable" };
  }

  const { rootNode, grammar, parentById } = scopeTree;

  if (grammar.receiverStrategy === "python") {
    if (exportedName === "__all__") {
      return { status: "not_found" };
    }
    const allDeclCount = scopeTree.declarationCounts.get("__all__") ?? 0;
    if (
      allDeclCount > 1 ||
      scopeTree.mutatedModuleRoots.has("__all__") ||
      scopeTree.globalScopeChangedNames.has("__all__")
    ) {
      return { status: "uninspectable" };
    }
    if (allDeclCount === 1) {
      let literalAll: Set<string> | null = null;
      for (const child of rootNode.namedChildren) {
        if (!child) continue;
        const assign =
          child.type === "expression_statement" ? (child.namedChildren[0] ?? null) : child;
        if (assign?.type === "assignment") {
          const left = assign.childForFieldName("left");
          if (left?.type === "identifier" && left.text.trim() === "__all__") {
            literalAll = parsePythonLiteralAllSet(assign.childForFieldName("right"));
          }
        }
      }
      if (!literalAll) {
        return { status: "uninspectable" };
      }
      if (!literalAll.has(exportedName)) {
        return { status: "not_found" };
      }
    } else if (exportedName.startsWith("_")) {
      return { status: "not_found" };
    }

    const proven = proveModuleBinding(scopeTree, exportedName, position, options);
    if (!proven) {
      return { status: "not_found" };
    }
    if (proven.importMeta) {
      if (proven.importMeta.imported === "*") {
        return { status: "not_found" };
      }
      return {
        status: "proven_reexport",
        source: proven.importMeta.source,
        imported: proven.importMeta.imported,
        typeOnly: false,
        ...(proven.importMeta.submoduleChain
          ? { submoduleChain: proven.importMeta.submoduleChain }
          : {}),
      };
    }
    return { status: "proven_symbol", binding: proven };
  }

  type JsExportCandidate =
    | { readonly kind: "local"; readonly localName: string; readonly typeOnly: boolean }
    | {
        readonly kind: "anonymous_default";
        readonly stmtNode: OutlineSyntaxNode;
        readonly typeOnly: boolean;
      }
    | {
        readonly kind: "reexport";
        readonly source: string;
        readonly imported: string;
        readonly typeOnly: boolean;
      }
    | {
        readonly kind: "ns_reexport";
        readonly source: string;
        readonly typeOnly: boolean;
      };

  const candidates: JsExportCandidate[] = [];
  const starSources: Array<{ readonly source: string; readonly typeOnly: boolean }> = [];

  for (const child of rootNode.namedChildren) {
    if (!child) continue;
    if (child.type === "export_statement") {
      const stmtTypeOnly = hasAnonymousChild(child, "type");
      const sourceNode = child.childForFieldName("source");
      const source = sourceNode ? decodeJsStringLiteral(sourceNode.text) : undefined;

      if (hasAnonymousChild(child, "default")) {
        if (exportedName !== "default") continue;
        const decl = child.childForFieldName("declaration") ?? child.childForFieldName("value");
        if (!decl) return { status: "not_found" };
        if (decl.type === "identifier" || decl.type === "type_identifier") {
          const localName = decodeNodeName(decl, grammar);
          if (!localName) return { status: "uninspectable" };
          candidates.push({ kind: "local", localName, typeOnly: stmtTypeOnly });
        } else {
          const nameNode = decl.childForFieldName("name");
          if (nameNode) {
            const localName = decodeNodeName(nameNode, grammar);
            if (!localName) return { status: "uninspectable" };
            const isTypeDecl = stmtTypeOnly || grammar.typeDeclarationTypes.has(decl.type);
            candidates.push({ kind: "local", localName, typeOnly: isTypeDecl });
          } else {
            const unwrappedDecl = unwrapSyntaxExpression(decl);
            if (unwrappedDecl && grammar.anonymousDefaultValueTypes.has(unwrappedDecl.type)) {
              candidates.push({
                kind: "anonymous_default",
                stmtNode: child,
                typeOnly: stmtTypeOnly,
              });
            } else {
              return { status: "not_found" };
            }
          }
        }
        continue;
      }

      const decl = child.childForFieldName("declaration");
      if (decl && source === undefined) {
        if (
          decl.type === "lexical_declaration" ||
          decl.type === "variable_declaration" ||
          decl.type === "using_declaration"
        ) {
          for (const declarator of decl.namedChildren) {
            if (declarator?.type !== "variable_declarator") continue;
            const nameField = declarator.childForFieldName("name");
            if (!nameField) continue;
            const leaves: OutlineSyntaxNode[] = [];
            collectPatternLeafNodes(nameField, grammar, leaves);
            for (const leaf of leaves) {
              const decoded = decodeNodeName(leaf, grammar);
              if (decoded === null) return { status: "uninspectable" };
              if (decoded === exportedName) {
                candidates.push({ kind: "local", localName: decoded, typeOnly: false });
              }
            }
          }
        } else {
          const nameNode = decl.childForFieldName("name");
          if (nameNode) {
            const decoded = decodeNodeName(nameNode, grammar);
            if (decoded === null) return { status: "uninspectable" };
            if (decoded === exportedName) {
              const isTypeDecl = stmtTypeOnly || grammar.typeDeclarationTypes.has(decl.type);
              candidates.push({ kind: "local", localName: decoded, typeOnly: isTypeDecl });
            }
          }
        }
        continue;
      }

      const exportClause = child.namedChildren.find((c) => c?.type === "export_clause");
      if (exportClause) {
        for (const spec of exportClause.namedChildren) {
          if (spec?.type !== "export_specifier") continue;
          const nameNode = spec.childForFieldName("name");
          const aliasNode = spec.childForFieldName("alias");
          if (!nameNode) continue;
          const origName = decodeNodeName(nameNode, grammar);
          const expName = aliasNode ? decodeNodeName(aliasNode, grammar) : origName;
          if (origName === null || expName === null) {
            return { status: "uninspectable" };
          }
          if (expName !== exportedName) continue;
          const specTypeOnly = stmtTypeOnly || hasAnonymousChild(spec, "type");
          if (source === undefined) {
            candidates.push({ kind: "local", localName: origName, typeOnly: specTypeOnly });
          } else {
            candidates.push({
              kind: "reexport",
              source,
              imported: origName,
              typeOnly: specTypeOnly,
            });
          }
        }
        continue;
      }

      if (source !== undefined) {
        const nsExport = child.namedChildren.find((c) => c?.type === "namespace_export");
        if (nsExport) {
          const nsNameNode = nsExport.namedChildren[0] ?? null;
          if (!nsNameNode) continue;
          const nsName = decodeNodeName(nsNameNode, grammar);
          if (nsName === null) return { status: "uninspectable" };
          if (nsName === exportedName) {
            candidates.push({ kind: "ns_reexport", source, typeOnly: stmtTypeOnly });
          }
        } else if (hasAnonymousChild(child, "*")) {
          starSources.push({ source, typeOnly: stmtTypeOnly });
        }
      }
    }
  }

  const compatible = candidates.filter((c) => !(c.typeOnly && position === "value"));

  if (compatible.length > 0) {
    const locals = compatible.filter(
      (c): c is Extract<JsExportCandidate, { kind: "local" }> => c.kind === "local",
    );
    const anonDefaults = compatible.filter(
      (c): c is Extract<JsExportCandidate, { kind: "anonymous_default" }> =>
        c.kind === "anonymous_default",
    );
    const reexports = compatible.filter(
      (c): c is Extract<JsExportCandidate, { kind: "reexport" }> => c.kind === "reexport",
    );
    const nsReexports = compatible.filter(
      (c): c is Extract<JsExportCandidate, { kind: "ns_reexport" }> => c.kind === "ns_reexport",
    );

    const activeGroups =
      (locals.length > 0 ? 1 : 0) +
      (anonDefaults.length > 0 ? 1 : 0) +
      (reexports.length > 0 ? 1 : 0) +
      (nsReexports.length > 0 ? 1 : 0);
    if (activeGroups !== 1) {
      return { status: "not_found" };
    }

    if (anonDefaults.length === 1) {
      const anon = anonDefaults[0]!;
      return {
        status: "proven_symbol",
        binding: {
          name: "default",
          ranges: [toNodeRange(anon.stmtNode, "variable")],
          outerStartLines: [resolveOuterDeclStartLine(anon.stmtNode, grammar, parentById)],
          isConst: true,
          isMutatedRoot: false,
          isImportAlias: false,
        },
      };
    }

    if (locals.length > 0) {
      const localName = locals[0]!.localName;
      if (!locals.every((l) => l.localName === localName)) {
        return { status: "not_found" };
      }
      const allTypeOnly = locals.every((l) => l.typeOnly);
      const effectivePos: ScopePositionNamespace = allTypeOnly ? "type" : position;
      const proven = proveModuleBinding(scopeTree, localName, effectivePos, options);
      if (!proven) {
        return { status: "not_found" };
      }
      if (proven.importMeta) {
        if ((proven.importMeta.typeOnly || allTypeOnly) && position === "value") {
          return { status: "not_found" };
        }
        if (proven.importMeta.imported === "*") {
          return {
            status: "proven_namespace_reexport",
            source: proven.importMeta.source,
            typeOnly: proven.importMeta.typeOnly || allTypeOnly,
          };
        }
        return {
          status: "proven_reexport",
          source: proven.importMeta.source,
          imported: proven.importMeta.imported,
          typeOnly: proven.importMeta.typeOnly || allTypeOnly,
        };
      }
      return { status: "proven_symbol", binding: proven };
    }

    if (reexports.length === 1) {
      const r = reexports[0]!;
      return {
        status: "proven_reexport",
        source: r.source,
        imported: r.imported,
        typeOnly: r.typeOnly,
      };
    }

    if (nsReexports.length === 1) {
      const n = nsReexports[0]!;
      return {
        status: "proven_namespace_reexport",
        source: n.source,
        typeOnly: n.typeOnly,
      };
    }

    return { status: "not_found" };
  }

  if (candidates.length === 0 && exportedName !== "default") {
    const validStars = starSources.filter((s) => !(s.typeOnly && position === "value"));
    if (validStars.length > 0) {
      return { status: "star_fallback", starSources: validStars };
    }
  }

  return { status: "not_found" };
};

const unresolvedResult = (
  identifier = "",
  chain: string[] = [],
  position: ScopePositionNamespace = "value",
): ScopeResolveResult => ({
  identifier,
  chain,
  position,
  binding: { kind: "unresolved" },
});

const NON_REFERENCE_AST_TYPES: Readonly<Record<string, true>> = {
  comment: true,
  line_comment: true,
  block_comment: true,
  string: true,
  string_literal: true,
  interpreted_string_literal: true,
  raw_string_literal: true,
  string_content: true,
  string_fragment: true,
  char_literal: true,
  number: true,
  integer: true,
  integer_literal: true,
  float: true,
  float_literal: true,
};

const GENERIC_IDENT_RE = /^[@$#]?[\p{L}_$][\p{L}\p{N}_$]*[?!]?$/u;

/**
 * Extracts `identifier` and `.` / `?.` / `::` `chain` from the tree-sitter AST at
 * `cursor` with `binding: { kind: "unresolved" }` for grammars without a `locals.scm`
 * scope query (e.g. Go, C++, Rust, Ruby, Java).
 */
export const resolveAstTokenOnly = (
  rootNode: ScopeSyntaxNode,
  cursor: ScopeCursorPosition,
): ScopeResolveResult => {
  const row = "line" in cursor ? cursor.line - 1 : cursor.row;
  const { column } = cursor;
  if (!Number.isInteger(row) || row < 0 || !Number.isInteger(column) || column < 0) {
    return unresolvedResult();
  }
  const clickedNode = findDeepestTokenAt(rootNode, row, column);
  if (!clickedNode) return unresolvedResult();

  let anc: OutlineSyntaxNode | null = clickedNode;
  while (anc) {
    if (Object.hasOwn(NON_REFERENCE_AST_TYPES, anc.type)) {
      return unresolvedResult();
    }
    anc = anc.parent;
  }

  const ident = clickedNode.text.trim();
  if (!ident || !GENERIC_IDENT_RE.test(ident)) {
    return unresolvedResult();
  }

  const chain: string[] = [ident];
  const parent = clickedNode.parent;
  if (
    parent &&
    (parent.type === "selector_expression" ||
      parent.type === "field_expression" ||
      parent.type === "member_expression" ||
      parent.type === "attribute" ||
      parent.type === "scoped_identifier" ||
      parent.type === "qualified_identifier" ||
      parent.type === "scope_resolution" ||
      parent.type === "navigation_expression" ||
      parent.type === "member_access_expression")
  ) {
    const rightChild =
      parent.childForFieldName("field") ??
      parent.childForFieldName("property") ??
      parent.childForFieldName("attribute") ??
      parent.childForFieldName("name") ??
      parent.namedChildren[parent.namedChildren.length - 1];
    if (rightChild?.id === clickedNode.id) {
      let curLeft: OutlineSyntaxNode | null =
        parent.childForFieldName("operand") ??
        parent.childForFieldName("argument") ??
        parent.childForFieldName("object") ??
        parent.childForFieldName("value") ??
        parent.childForFieldName("path") ??
        parent.childForFieldName("scope") ??
        parent.namedChildren[0] ??
        null;
      while (curLeft && curLeft.id !== clickedNode.id) {
        if (GENERIC_IDENT_RE.test(curLeft.text.trim())) {
          chain.unshift(curLeft.text.trim());
          break;
        }
        const subRight =
          curLeft.childForFieldName("field") ??
          curLeft.childForFieldName("property") ??
          curLeft.childForFieldName("attribute") ??
          curLeft.childForFieldName("name") ??
          curLeft.namedChildren[curLeft.namedChildren.length - 1];
        if (!subRight || !GENERIC_IDENT_RE.test(subRight.text.trim())) {
          break;
        }
        chain.unshift(subRight.text.trim());
        curLeft =
          curLeft.childForFieldName("operand") ??
          curLeft.childForFieldName("argument") ??
          curLeft.childForFieldName("object") ??
          curLeft.childForFieldName("value") ??
          curLeft.childForFieldName("path") ??
          curLeft.childForFieldName("scope") ??
          curLeft.namedChildren[0] ??
          null;
      }
    }
  }

  return unresolvedResult(ident, chain, "value");
};

/**
 * Resolves the identifier and member chain at `cursor` in `scopeTree`.
 */
export const resolveAt = (
  scopeTree: ScopeTree,
  cursor: ScopeCursorPosition,
  options?: ResolveAtOptions,
): ScopeResolveResult => {
  const row = "line" in cursor ? cursor.line - 1 : cursor.row;
  const { column } = cursor;
  if (!Number.isInteger(row) || row < 0 || !Number.isInteger(column) || column < 0) {
    return unresolvedResult();
  }

  const { rootNode, grammar, parentById } = scopeTree;
  const clickedNode = findDeepestTokenAt(rootNode, row, column);
  const extracted = clickedNode
    ? extractChainAndEligibility(clickedNode, grammar, parentById)
    : null;
  const fallbackIdent = extracted?.identifier ?? "";
  const fallbackChain = extracted?.chain ?? [];
  const fallbackPos = extracted?.position ?? "value";

  if (!checkBlobAndTreeGuards(scopeTree, options)) {
    return unresolvedResult(fallbackIdent, fallbackChain, fallbackPos);
  }

  if (!clickedNode || !extracted) {
    return unresolvedResult();
  }

  if (!extracted.eligible || extracted.chain.length === 0) {
    return unresolvedResult(extracted.identifier, extracted.chain, extracted.position);
  }

  const { identifier, chain, rootNode: chainRootNode, position, isTypeChain } = extracted;
  const rootName = chain[0]!;

  if (grammar.receiverStrategy === "js" && rootName === "this") {
    const receiverBinding = resolveJsReceiverOnAst(clickedNode, chain, grammar, parentById);
    return {
      identifier,
      chain,
      position,
      binding: receiverBinding,
    };
  }

  const anchorNode = resolveLookupAnchorNode(chainRootNode, grammar, parentById);
  let startScope: ScopeNode = scopeTree.rootScope;
  let curSyntax: OutlineSyntaxNode | null = anchorNode;
  while (curSyntax) {
    const found = scopeTree.scopeBySyntaxId.get(curSyntax.id);
    if (found) {
      startScope = found;
      break;
    }
    curSyntax = parentOf(curSyntax, parentById);
  }

  const enclosingScopes: ScopeNode[] = [];
  const enclosingScopeIds = new Set<number>();
  {
    let cur: ScopeNode | null = startScope;
    while (cur) {
      enclosingScopes.push(cur);
      enclosingScopeIds.add(cur.id);
      cur = cur.parent;
    }
  }

  if (hasUncapturedBindingInEnclosingScopes(scopeTree, enclosingScopeIds, rootName)) {
    return unresolvedResult(identifier, chain, position);
  }

  const isNamespacePrefix = isTypeChain && chain.length > 1;
  const fileDeclCount = scopeTree.declarationCounts.get(rootName) ?? 0;

  for (let i = 0; i < enclosingScopes.length; i++) {
    const scope = enclosingScopes[i]!;

    if (i > 0 && scope.transparent) {
      continue;
    }

    if (
      scope.scopeChangedNames.has(rootName) ||
      (scope === scopeTree.rootScope && scopeTree.globalScopeChangedNames.has(rootName))
    ) {
      return unresolvedResult(identifier, chain, position);
    }

    if (position === "value" && scope.implicitNames.has(rootName)) {
      return unresolvedResult(identifier, chain, position);
    }

    const allEntries = scope.definitions.get(rootName);
    if (!allEntries || allEntries.length === 0) {
      continue;
    }

    const visibleEntries = allEntries.filter((e) =>
      isDefinitionVisibleAtRef(e, clickedNode, parentById),
    );
    if (visibleEntries.length === 0) {
      continue;
    }

    const matchingEntries = visibleEntries.filter((e) =>
      matchesNamespace(e.namespace, position, isNamespacePrefix),
    );
    if (matchingEntries.length === 0) {
      continue;
    }

    if (scope === scopeTree.rootScope) {
      const proven = proveModuleBinding(scopeTree, rootName, position, {
        ...options,
        isNamespacePrefix,
        requireConstForChain: chain.length > 1,
      });
      if (!proven) {
        return unresolvedResult(identifier, chain, position);
      }
      if (proven.importMeta) {
        return {
          identifier,
          chain,
          position,
          binding: {
            kind: "import",
            imported: proven.importMeta.imported,
            source: proven.importMeta.source,
            typeOnly: proven.importMeta.typeOnly,
            ...(proven.importMeta.submoduleChain
              ? { submoduleChain: proven.importMeta.submoduleChain }
              : {}),
            ranges: proven.ranges,
          },
        };
      }
      return {
        identifier,
        chain,
        position,
        binding: {
          kind: "module",
          ranges: proven.ranges,
          outerStartLines: proven.outerStartLines,
        },
      };
    }

    if (position === "value" && scope.reassignedNames.has(rootName)) {
      return unresolvedResult(identifier, chain, position);
    }

    if (matchingEntries.some((e) => e.isRequireInitialized)) {
      return unresolvedResult(identifier, chain, position);
    }

    const primary = matchingEntries[0]!;

    if (grammar.receiverStrategy === "python" && primary.isParameter) {
      const pyReceiver = resolvePythonReceiverOnAst(
        clickedNode,
        rootName,
        chain,
        scope,
        grammar,
        parentById,
      );
      if (pyReceiver !== null) {
        if (matchingEntries.length > 1 || scope.reassignedNames.has(rootName)) {
          return unresolvedResult(identifier, chain, position);
        }
        return {
          identifier,
          chain,
          position,
          binding: pyReceiver,
        };
      }
    }

    if (fileDeclCount !== 1 || matchingEntries.length > 1) {
      return unresolvedResult(identifier, chain, position);
    }

    if (primary.isImportAlias && chain.length > 1) {
      return unresolvedResult(identifier, chain, position);
    }

    return {
      identifier,
      chain,
      position,
      binding: {
        kind: "local",
        ranges: matchingEntries.map((e) => e.range),
      },
    };
  }

  return unresolvedResult(identifier, chain, position);
};
