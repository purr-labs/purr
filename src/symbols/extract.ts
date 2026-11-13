import type { BlobOutline, OutlineSymbol, SymbolKind } from "@purr/api-types";
import {
  decodeIdentifierEscapes,
  decodeJsStringLiteral,
  hasAnonymousChild,
  nodeEndLine,
  normalizeJsNumberLiteral,
  unwrapSyntaxExpression,
} from "./identifiers.ts";
import {
  outlineConfigForGrammar,
  type DeclaratorUnwrapConfig,
  type InheritsGrammarConfig,
  type ObjectLiteralGrammarConfig,
  type OutlineGrammarConfig,
  type PatternBindingGrammarConfig,
  type StageSplitterConfig,
} from "./queries.ts";

/**
 * Version identifier for symbol outline extraction (`docs/superpowers/specs/2026-11-10-symbol-outline-design.md` §1.3).
 *
 * Bumped whenever a query file (`src/symbols/queries/*.scm`) or extraction rule
 * in `src/symbols/{extract,identifiers,queries,scm.d}.ts` changes. Guarded by `test/outlineVersion.test.ts`.
 */
export const OUTLINE_VERSION = "v21";

/**
 * Expected SHA-256 hash of `src/symbols/{extract,identifiers,queries,scm.d}.ts` and
 * `src/symbols/queries/*.scm` (excluding this constant's own declaration line).
 */
export const OUTLINE_SOURCE_HASH =
  "393720e6a7fece32c5de3b178483cb39ac377aa4490201cef48290ff5a90145c";

export const MAX_OUTLINE_DEPTH = 8;
export const MAX_OUTLINE_SYMBOLS = 5_000;
export const MAX_TEST_NAME_CHARS = 60;

export interface OutlineSyntaxPoint {
  readonly row: number;
  readonly column: number;
}

export interface OutlineSyntaxNode {
  readonly id: number;
  readonly type: string;
  readonly text: string;
  readonly isNamed?: boolean;
  readonly hasError?: boolean;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startPosition: OutlineSyntaxPoint;
  readonly endPosition: OutlineSyntaxPoint;
  readonly parent: OutlineSyntaxNode | null;
  readonly previousSibling: OutlineSyntaxNode | null;
  readonly previousNamedSibling: OutlineSyntaxNode | null;
  readonly children?: readonly (OutlineSyntaxNode | null)[];
  readonly namedChildren: readonly (OutlineSyntaxNode | null)[];
  childForFieldName(name: string): OutlineSyntaxNode | null;
}

export interface OutlineModifierRange {
  /** 1-based line number. */
  startLine: number;
  /** 0-based column offset in startLine. */
  startColumn: number;
  /** 1-based line number. */
  endLine: number;
  /** 0-based column offset in endLine (exclusive). */
  endColumn: number;
}

export interface OutlineImport {
  local: string;
  /** Imported symbol name, or `"default"` / `"*"`. */
  imported: string;
  source: string;
  /** Submodule path segments for dotted Python imports (`import a.b` binds `a` with `submoduleChain: ["b"]`). */
  submoduleChain?: string[];
}

export interface OutlineExport {
  /** Exported symbol name, or `"*"`. */
  exported: string;
  local?: string;
  source: string;
}

export interface ServerOutlineSymbol extends OutlineSymbol {
  /** Bare unqualified name when `name` includes a receiver or scope prefix (e.g. Go `(*Server) Run` -> `"Run"`, C++ `Foo::bar` -> `"bar"`). */
  bareName?: string;
  /** True when an object-literal symbol contains a `...spread` element, making its key set incomplete. */
  hasSpread?: boolean;
  /** True when this symbol is a `const` object literal (or nested object literal field inside one) with no `...spread`. */
  immutableObject?: boolean;
  /** True when the symbol carries a `static` modifier. */
  static?: boolean;
  /** Single static base class name(s) for a module-scope class (`@inherits`). */
  inherits?: string[];
  /** Bare identifier initializing a field on a module-scope class in a clean blob. */
  initializerIdent?: string;
  /** Visibility, export, and storage modifier ranges captured from the syntax tree. */
  modifiers?: OutlineModifierRange[];
  /** True when `[startLine, endLine]` covers the entire self-contained declaration statement. */
  standalone?: boolean;
  /** True when the declaration sits at module/file scope (wrapped only by transparent export/declare/decorator nodes). */
  moduleScope?: boolean;
  children: ServerOutlineSymbol[];
}

export interface ServerBlobOutline extends BlobOutline {
  symbols: ServerOutlineSymbol[];
  imports?: OutlineImport[];
  exports?: OutlineExport[];
}

export type OutlineWithBindings = ServerOutlineSymbol[] & {
  imports?: OutlineImport[];
  exports?: OutlineExport[];
};

export const toWireOutlineSymbol = (sym: ServerOutlineSymbol): OutlineSymbol => ({
  id: sym.id,
  kind: sym.kind,
  name: sym.name,
  startLine: sym.startLine,
  endLine: sym.endLine,
  headerEndLine: sym.headerEndLine,
  children: sym.children.map(toWireOutlineSymbol),
});

export const toWireBlobOutline = (outline: ServerBlobOutline | null): BlobOutline | null =>
  outline === null
    ? null
    : {
        blob: outline.blob,
        language: outline.language,
        symbols: outline.symbols.map(toWireOutlineSymbol),
      };

export interface OutlineQueryCapture {
  readonly name: string;
  readonly node: OutlineSyntaxNode;
}

export interface OutlineQueryMatch {
  readonly captures: readonly OutlineQueryCapture[];
  readonly setProperties?: Readonly<Record<string, string | null>>;
}

const SYMBOL_KINDS: Record<string, SymbolKind> = {
  class: "class",
  interface: "interface",
  type: "type",
  enum: "enum",
  enumMember: "enumMember",
  function: "function",
  method: "method",
  property: "property",
  field: "field",
  constant: "constant",
  namespace: "namespace",
  module: "module",
  test: "test",
  heading: "heading",
  key: "key",
  section: "section",
  selector: "selector",
  target: "target",
  stage: "stage",
  element: "element",
};

const parseSymbolKind = (captureName: string): SymbolKind | null => {
  if (!captureName.startsWith("definition.")) return null;
  const suffix = captureName.slice("definition.".length);
  return Object.hasOwn(SYMBOL_KINDS, suffix) ? (SYMBOL_KINDS[suffix] ?? null) : null;
};

const resolveOuterNode = (
  defNode: OutlineSyntaxNode,
  cfg: OutlineGrammarConfig | null,
): OutlineSyntaxNode => {
  let outer = defNode;
  const parent = outer.parent;
  const singleRule =
    parent && cfg?.singleChildWrappers && Object.hasOwn(cfg.singleChildWrappers, outer.type)
      ? cfg.singleChildWrappers[outer.type]
      : undefined;
  if (parent && singleRule && Object.hasOwn(singleRule.parentTypes, parent.type)) {
    const parentTokenForbid =
      singleRule.forbidParentToken && hasAnonymousChild(parent, singleRule.forbidParentToken);
    const sameTypeCount = parent.namedChildren.filter((c) => c?.type === outer.type).length;
    const hasForbiddenSibling = Boolean(
      singleRule.forbidChildTypes &&
      parent.namedChildren.some(
        (c) => c !== null && Object.hasOwn(singleRule.forbidChildTypes!, c.type),
      ),
    );
    const singleFieldOk =
      !singleRule.requireSingleChildOfType ||
      outer.namedChildren.filter((c) => c?.type === singleRule.requireSingleChildOfType).length ===
        1;
    const reqChildOk =
      !singleRule.requireChildType ||
      outer.namedChildren.some((c) => c?.type === singleRule.requireChildType);
    if (
      !parentTokenForbid &&
      sameTypeCount === 1 &&
      !hasForbiddenSibling &&
      singleFieldOk &&
      reqChildOk
    ) {
      outer =
        singleRule.promoteParentType && parent.parent?.type === singleRule.promoteParentType
          ? parent.parent
          : parent;
    }
  }
  while (outer.parent) {
    const pType = outer.parent.type;
    const isOuterWrapper = Boolean(cfg?.outerWrappers && Object.hasOwn(cfg.outerWrappers, pType));
    const guardedInner =
      cfg?.commaGuardedOuterWrappers && Object.hasOwn(cfg.commaGuardedOuterWrappers, pType)
        ? cfg.commaGuardedOuterWrappers[pType]
        : undefined;
    const isGuardedOuter = Boolean(
      guardedInner && !(Object.hasOwn(guardedInner, outer.type) && hasAnonymousChild(outer, ",")),
    );
    const isExprStmtOuter = Boolean(
      cfg?.expressionStatementWrapperType === pType &&
      cfg.expressionStatementInnerTypes &&
      Object.hasOwn(cfg.expressionStatementInnerTypes, outer.type),
    );
    if (!isOuterWrapper && !isGuardedOuter && !isExprStmtOuter) break;
    outer = outer.parent;
  }
  return outer;
};

const resolveStartRow = (outer: OutlineSyntaxNode, cfg: OutlineGrammarConfig | null): number => {
  let startRow = outer.startPosition.row;
  if (!cfg?.decoratorSiblingTypes) return startRow;
  let prev = outer.previousNamedSibling;
  while (prev && Object.hasOwn(cfg.decoratorSiblingTypes, prev.type)) {
    startRow = prev.startPosition.row;
    prev = prev.previousNamedSibling;
  }
  return startRow;
};

const findBodyChild = (
  node: OutlineSyntaxNode,
  cfg: OutlineGrammarConfig | null,
): OutlineSyntaxNode | null => {
  const byField = node.childForFieldName("body");
  if (byField) return byField;
  if (!cfg?.bodyNodeTypes) return null;
  for (const child of node.namedChildren) {
    if (child && Object.hasOwn(cfg.bodyNodeTypes, child.type)) {
      return child;
    }
  }
  return null;
};

const findFirstFunctionArg = (
  argsNode: OutlineSyntaxNode | null,
  fnTypes: Readonly<Record<string, true>>,
): OutlineSyntaxNode | null => {
  if (!argsNode) return null;
  for (const child of argsNode.namedChildren) {
    if (child && Object.hasOwn(fnTypes, child.type)) {
      return child;
    }
  }
  return null;
};

const resolveHeaderEndLine = (
  defNode: OutlineSyntaxNode,
  startLine: number,
  endLine: number,
  cfg: OutlineGrammarConfig | null,
  options?: {
    bodyNode?: OutlineSyntaxNode;
    targetNode?: OutlineSyntaxNode;
  },
): number => {
  if (startLine >= endLine) return startLine;

  if (cfg?.headerChildTypes) {
    for (const child of defNode.namedChildren) {
      if (child && Object.hasOwn(cfg.headerChildTypes, child.type)) {
        return Math.max(startLine, Math.min(endLine, nodeEndLine(child)));
      }
    }
    return startLine;
  }

  let target = options?.targetNode ?? defNode;
  if (!options?.targetNode && !options?.bodyNode) {
    const objCfg = cfg?.objectLiteral;
    if (objCfg && defNode.type === objCfg.callType) {
      target =
        findFirstFunctionArg(defNode.childForFieldName("arguments"), objCfg.functionTypes) ??
        defNode;
    } else {
      const val = defNode.childForFieldName("value") ?? defNode.childForFieldName("right");
      if (val) {
        target =
          objCfg && val.type === objCfg.callType
            ? (findFirstFunctionArg(val.childForFieldName("arguments"), objCfg.functionTypes) ??
              val)
            : val;
      }
    }
  }

  const bodyNode = options?.bodyNode ?? findBodyChild(target, cfg);
  if (!bodyNode) return startLine;

  let headerLine: number;
  if (
    cfg?.headerBeforeBodyToken &&
    Object.hasOwn(cfg.headerBeforeBodyToken, bodyNode.type) &&
    !bodyNode.text.startsWith("{")
  ) {
    let prev = bodyNode.previousSibling;
    while (prev && cfg.commentNodeType && prev.type === cfg.commentNodeType) {
      prev = prev.previousSibling;
    }
    headerLine = prev ? prev.endPosition.row + 1 : Math.max(startLine, bodyNode.startPosition.row);
  } else {
    headerLine = bodyNode.startPosition.row + 1;
  }

  return Math.max(startLine, Math.min(endLine, headerLine));
};

const computeStageSpans = (
  sourceFile: OutlineSyntaxNode,
  splitter: StageSplitterConfig,
): Map<number, { endIndex: number; endLine: number }> => {
  const spans = new Map<number, { endIndex: number; endLine: number }>();
  let currentStageId: number | null = null;
  let lastNode: OutlineSyntaxNode | null = null;
  for (const sib of sourceFile.namedChildren) {
    if (!sib) continue;
    if (sib.type === splitter.instructionType) {
      if (currentStageId !== null && lastNode !== null) {
        spans.set(currentStageId, {
          endIndex: lastNode.endIndex,
          endLine: nodeEndLine(lastNode),
        });
      }
      currentStageId = sib.id;
      lastNode = sib;
    } else if (currentStageId !== null && sib.type !== splitter.ignoreType) {
      lastNode = sib;
    }
  }
  if (currentStageId !== null && lastNode !== null) {
    spans.set(currentStageId, {
      endIndex: lastNode.endIndex,
      endLine: nodeEndLine(lastNode),
    });
  }
  return spans;
};

const isQuotedText = (raw: string): boolean =>
  raw.length >= 2 &&
  ((raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'")) ||
    (raw.startsWith("`") && raw.endsWith("`")));

const formatSymbolNameAndBare = (
  defNode: OutlineSyntaxNode,
  nameNode: OutlineSyntaxNode,
  kind: SymbolKind,
  cfg: OutlineGrammarConfig | null,
  options?: {
    bodyNode?: OutlineSyntaxNode;
    receiverNode?: OutlineSyntaxNode;
  },
): { name: string; bareName?: string } => {
  if (options?.bodyNode) {
    const rawHeader = defNode.text.slice(
      0,
      Math.max(0, options.bodyNode.startIndex - defNode.startIndex),
    );
    const cleaned = rawHeader.replace(/\s+/g, " ").trim();
    return { name: cleaned };
  }
  if (cfg?.numberNodeType && nameNode.type === cfg.numberNodeType) {
    return { name: normalizeJsNumberLiteral(nameNode.text) };
  }
  let raw = nameNode.text.trim();
  const quoteStyle = cfg?.quoteStyle ?? "strip";

  if (quoteStyle === "yaml") {
    if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
      raw = raw.slice(1, -1).replace(/''/g, "'");
    } else if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
      raw = decodeJsStringLiteral(raw);
    }
  } else if (quoteStyle === "toml") {
    if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
      raw = raw.slice(1, -1);
    } else if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
      raw = decodeJsStringLiteral(raw);
    }
  } else if (isQuotedText(raw)) {
    raw = quoteStyle === "js" ? decodeJsStringLiteral(raw) : raw.slice(1, -1);
  }
  if (
    cfg?.stripLeadingColonNodeType &&
    nameNode.type === cfg.stripLeadingColonNodeType &&
    raw.startsWith(":")
  ) {
    raw = raw.slice(1);
  }
  raw = raw.replace(/\s+/g, " ").trim();
  if (raw === "") return { name: "" };

  let bareName: string | undefined;
  const recvText = options?.receiverNode?.text.replace(/\s+/g, " ").trim();
  if (recvText) {
    bareName = raw;
    raw = `(${recvText}) ${raw}`;
  } else if (cfg?.scopeSeparator && raw.includes(cfg.scopeSeparator)) {
    const lastSeg = raw
      .slice(raw.lastIndexOf(cfg.scopeSeparator) + cfg.scopeSeparator.length)
      .trim();
    if (lastSeg !== "" && lastSeg !== raw) {
      bareName = lastSeg;
    }
  }

  if (kind === "test" && raw.length > MAX_TEST_NAME_CHARS) {
    raw = `${raw.slice(0, MAX_TEST_NAME_CHARS - 1)}…`;
  }
  return bareName && bareName !== raw ? { name: raw, bareName } : { name: raw };
};

const isStandaloneSymbol = (
  defNode: OutlineSyntaxNode,
  outer: OutlineSyntaxNode,
  match: OutlineQueryMatch,
  cfg: OutlineGrammarConfig | null,
): boolean => {
  if (match.setProperties && Object.hasOwn(match.setProperties, "outline.partial")) {
    return false;
  }
  if (
    outer.parent &&
    cfg?.unwrappedStatementParents &&
    Object.hasOwn(cfg.unwrappedStatementParents, outer.parent.type)
  ) {
    return false;
  }
  if (
    cfg?.commaPartialDefTypes &&
    Object.hasOwn(cfg.commaPartialDefTypes, defNode.type) &&
    hasAnonymousChild(defNode, ",")
  ) {
    return false;
  }
  if (
    cfg?.chainedAssignmentType &&
    defNode.type === cfg.chainedAssignmentType &&
    (defNode.parent?.type === cfg.chainedAssignmentType ||
      defNode.childForFieldName("right")?.type === cfg.chainedAssignmentType)
  ) {
    return false;
  }
  if (cfg?.multiArgCallType && defNode.type === cfg.multiArgCallType) {
    const args = defNode.childForFieldName("arguments");
    if (args && args.namedChildren.length > 1) return false;
  }
  return true;
};

const isModuleScopeNode = (
  defNode: OutlineSyntaxNode,
  outer: OutlineSyntaxNode,
  match: OutlineQueryMatch | null,
  cfg: OutlineGrammarConfig | null,
): boolean => {
  if (match?.setProperties && Object.hasOwn(match.setProperties, "outline.partial")) {
    return false;
  }
  if (cfg?.nonModuleScopeDefTypes && Object.hasOwn(cfg.nonModuleScopeDefTypes, defNode.type)) {
    return false;
  }
  let cur: OutlineSyntaxNode | null = outer.parent;
  if (!cur) return false;
  while (cur.parent !== null) {
    if (
      cfg?.rootContainerChild &&
      cur.type === cfg.rootContainerChild.childType &&
      cur.parent.type === cfg.rootContainerChild.rootType &&
      cur.parent.parent === null
    ) {
      cur = cur.parent;
      continue;
    }
    if (
      !cfg?.transparentModuleWrappers ||
      !Object.hasOwn(cfg.transparentModuleWrappers, cur.type)
    ) {
      return false;
    }
    cur = cur.parent;
  }
  return true;
};

interface CandidateItem {
  defNodeId?: number;
  defNode?: OutlineSyntaxNode;
  startIndex: number;
  endIndex: number;
  startLine: number;
  endLine: number;
  headerEndLine: number;
  kind: SymbolKind;
  name: string;
  bareName?: string;
  isMethodLikeFunction: boolean;
  standalone: boolean;
  moduleScope: boolean;
  hasSpread?: boolean;
  isConstObject?: boolean;
  isStatic?: boolean;
  rawInitializerIdent?: string;
  ctorParamNames?: ReadonlySet<string>;
  modifiers?: OutlineModifierRange[];
  suppressChildren?: boolean;
}

const toModifierRange = (node: OutlineSyntaxNode): OutlineModifierRange => ({
  startLine: node.startPosition.row + 1,
  startColumn: node.startPosition.column,
  endLine: node.endPosition.row + 1,
  endColumn: node.endPosition.column,
});

const collectCandidateModifiers = (
  defNode: OutlineSyntaxNode,
  outer: OutlineSyntaxNode,
  startLine: number,
  endLine: number,
  modifiersByOwnerId: ReadonlyMap<number, readonly OutlineSyntaxNode[]> | null,
  directModifiers?: readonly OutlineSyntaxNode[],
): OutlineModifierRange[] | undefined => {
  if (!modifiersByOwnerId && (!directModifiers || directModifiers.length === 0)) {
    return undefined;
  }
  let collected: OutlineModifierRange[] | null = null;
  const pushNode = (node: OutlineSyntaxNode): void => {
    if (node.startIndex < outer.startIndex || node.endIndex > outer.endIndex) return;
    const r = toModifierRange(node);
    if (r.startLine < startLine || r.endLine > endLine) return;
    collected ??= [];
    if (
      !collected.some(
        (e) =>
          e.startLine === r.startLine &&
          e.startColumn === r.startColumn &&
          e.endLine === r.endLine &&
          e.endColumn === r.endColumn,
      )
    ) {
      collected.push(r);
    }
  };

  if (directModifiers) {
    for (const node of directModifiers) pushNode(node);
  }
  if (modifiersByOwnerId) {
    for (let cur: OutlineSyntaxNode | null = defNode; cur; cur = cur.parent) {
      const owned = modifiersByOwnerId.get(cur.id);
      if (owned) {
        for (const node of owned) pushNode(node);
      }
      if (cur.id === outer.id) break;
    }
  }
  if (!collected) return undefined;
  const out = collected as OutlineModifierRange[];
  if (out.length > 1) {
    out.sort(
      (a, b) =>
        a.startLine - b.startLine ||
        a.startColumn - b.startColumn ||
        a.endLine - b.endLine ||
        a.endColumn - b.endColumn,
    );
  }
  return out;
};

const collectBindingNodes = (
  node: OutlineSyntaxNode,
  patCfg: PatternBindingGrammarConfig | undefined,
  out: OutlineSyntaxNode[],
): void => {
  if (!patCfg) return;
  const { type } = node;
  if (Object.hasOwn(patCfg.leafTypes, type)) {
    out.push(node);
    return;
  }
  if (Object.hasOwn(patCfg.containerTypes, type) || Object.hasOwn(patCfg.splatTypes, type)) {
    for (const child of node.namedChildren) {
      if (child) collectBindingNodes(child, patCfg, out);
    }
    return;
  }
  if (patCfg.pairType && type === patCfg.pairType) {
    const val = node.childForFieldName("value");
    if (val) collectBindingNodes(val, patCfg, out);
    return;
  }
  if (patCfg.assignmentTypes && Object.hasOwn(patCfg.assignmentTypes, type)) {
    const left = node.childForFieldName("left");
    if (left) collectBindingNodes(left, patCfg, out);
  }
};

const resolveBindingSpanNode = (
  boundNode: OutlineSyntaxNode,
  patCfg: PatternBindingGrammarConfig | undefined,
): OutlineSyntaxNode => {
  if (!patCfg) return boundNode;
  let span = boundNode;
  const parent = span.parent;
  if (
    parent &&
    ((patCfg.assignmentTypes && Object.hasOwn(patCfg.assignmentTypes, parent.type)) ||
      Object.hasOwn(patCfg.splatTypes, parent.type))
  ) {
    span = parent;
  }
  if (patCfg.pairType && span.parent?.type === patCfg.pairType) {
    span = span.parent;
  }
  return span;
};

const unwrapDeclaratorName = (
  node: OutlineSyntaxNode,
  kind: SymbolKind,
  declCfg: DeclaratorUnwrapConfig,
): OutlineSyntaxNode | null => {
  if (!Object.hasOwn(declCfg.wrapperTypes, node.type)) {
    return Object.hasOwn(declCfg.leafTypes, node.type) ? node : null;
  }
  let cur: OutlineSyntaxNode | null = node;
  let sawFunctionDeclarator = false;
  let sawIndirectionInsideFunction = false;
  while (cur && Object.hasOwn(declCfg.wrapperTypes, cur.type)) {
    if (cur.type === declCfg.functionDeclaratorType) {
      sawFunctionDeclarator = true;
      sawIndirectionInsideFunction = false;
    } else if (sawFunctionDeclarator && Object.hasOwn(declCfg.indirectionTypes, cur.type)) {
      sawIndirectionInsideFunction = true;
    }
    const byField = cur.childForFieldName("declarator");
    if (byField) {
      cur = byField;
      continue;
    }
    let next: OutlineSyntaxNode | null = null;
    for (const child of cur.namedChildren) {
      if (
        child &&
        (Object.hasOwn(declCfg.wrapperTypes, child.type) ||
          Object.hasOwn(declCfg.leafTypes, child.type))
      ) {
        next = child;
        break;
      }
    }
    cur = next;
  }
  if (
    sawFunctionDeclarator &&
    !sawIndirectionInsideFunction &&
    (kind === "field" || kind === "constant")
  ) {
    return null;
  }
  return cur && Object.hasOwn(declCfg.leafTypes, cur.type) ? cur : null;
};

const shouldUpgradeKind = (prevKind: SymbolKind, nextKind: SymbolKind): boolean =>
  (prevKind === "type" && (nextKind === "class" || nextKind === "interface")) ||
  (prevKind === "class" && (nextKind === "enum" || nextKind === "interface")) ||
  (prevKind === "field" &&
    (nextKind === "property" || nextKind === "constant" || nextKind === "enumMember")) ||
  (prevKind === "constant" && nextKind === "function");

const decodeObjectKeyNode = (
  rawKeyNode: OutlineSyntaxNode | null,
  objCfg: ObjectLiteralGrammarConfig,
): { name: string; node: OutlineSyntaxNode } | null => {
  if (!rawKeyNode) return null;
  const keyNode =
    rawKeyNode.type === objCfg.computedPropertyType
      ? (rawKeyNode.namedChildren[0] ?? null)
      : rawKeyNode;
  if (!keyNode) return null;
  const { type } = keyNode;
  const isLiteralKey =
    type === objCfg.stringType || type === objCfg.numberType || type === objCfg.templateStringType;
  if (rawKeyNode.type === objCfg.computedPropertyType && !isLiteralKey) return null;
  if (
    type === objCfg.templateStringType &&
    keyNode.namedChildren.some((c) => c?.type === objCfg.templateSubstitutionType)
  ) {
    return null;
  }
  const name =
    type === objCfg.numberType
      ? normalizeJsNumberLiteral(keyNode.text)
      : isLiteralKey
        ? decodeJsStringLiteral(keyNode.text)
        : Object.hasOwn(objCfg.keyIdentifierTypes, type)
          ? keyNode.text.trim()
          : "";
  return name !== "" ? { name, node: keyNode } : null;
};

const upsertObjectMemberCandidate = (
  member: OutlineSyntaxNode,
  nameNode: OutlineSyntaxNode,
  name: string,
  kind: SymbolKind,
  startLine: number,
  endLine: number,
  headerEndLine: number,
  byNodeKey: Map<string, number>,
  candidates: CandidateItem[],
  extra?: { isConstObject?: boolean; suppressChildren?: boolean },
): CandidateItem => {
  const key = `${member.id}:${nameNode.id}`;
  const existingIdx = byNodeKey.get(key);
  if (existingIdx !== undefined) {
    const existing = candidates[existingIdx]!;
    existing.name = name;
    existing.standalone = true;
    existing.moduleScope = false;
    if (shouldUpgradeKind(existing.kind, kind)) {
      existing.kind = kind;
    }
    if (extra?.isConstObject !== undefined) {
      existing.isConstObject = extra.isConstObject;
    }
    if (extra?.suppressChildren) {
      existing.suppressChildren = true;
    }
    return existing;
  }
  const created: CandidateItem = {
    startIndex: member.startIndex,
    endIndex: member.endIndex,
    startLine,
    endLine,
    headerEndLine,
    kind,
    name,
    isMethodLikeFunction: false,
    standalone: true,
    moduleScope: false,
    ...(extra?.isConstObject ? { isConstObject: true } : {}),
    ...(extra?.suppressChildren ? { suppressChildren: true } : {}),
  };
  byNodeKey.set(key, candidates.length);
  candidates.push(created);
  return created;
};

const collectObjectLiteralCandidates = (
  objNode: OutlineSyntaxNode,
  ownerCandidate: CandidateItem,
  byNodeKey: Map<string, number>,
  candidates: CandidateItem[],
  cfg: OutlineGrammarConfig,
  objCfg: ObjectLiteralGrammarConfig,
  depth = 1,
): void => {
  if (depth >= MAX_OUTLINE_DEPTH) return;
  for (const member of objNode.namedChildren) {
    if (!member) continue;
    if (member.type === objCfg.spreadType) {
      ownerCandidate.hasSpread = true;
      continue;
    }
    if (member.type === objCfg.shorthandType) {
      const decoded = decodeObjectKeyNode(member, objCfg);
      if (!decoded) continue;
      const startLine = member.startPosition.row + 1;
      const endLine = Math.max(startLine, nodeEndLine(member));
      upsertObjectMemberCandidate(
        member,
        decoded.node,
        decoded.name,
        "field",
        startLine,
        endLine,
        startLine,
        byNodeKey,
        candidates,
      );
      continue;
    }
    if (member.type === objCfg.methodType) {
      const decoded = decodeObjectKeyNode(member.childForFieldName("name"), objCfg);
      if (!decoded) continue;
      const startLine = resolveStartRow(member, cfg) + 1;
      const endLine = Math.max(startLine, nodeEndLine(member));
      const headerEndLine = resolveHeaderEndLine(member, startLine, endLine, cfg);
      upsertObjectMemberCandidate(
        member,
        decoded.node,
        decoded.name,
        "method",
        startLine,
        endLine,
        headerEndLine,
        byNodeKey,
        candidates,
      );
      continue;
    }
    if (member.type === objCfg.pairType) {
      const decoded = decodeObjectKeyNode(member.childForFieldName("key"), objCfg);
      if (!decoded) continue;
      const unwrappedVal = unwrapSyntaxExpression(member.childForFieldName("value"));
      const isFn = Boolean(unwrappedVal && Object.hasOwn(objCfg.functionTypes, unwrappedVal.type));
      const memberKind: SymbolKind = isFn ? "property" : "field";
      const isCall = unwrappedVal?.type === objCfg.callType;
      const isObj = unwrappedVal?.type === objCfg.objectType;
      const startLine = member.startPosition.row + 1;
      const endLine = Math.max(startLine, nodeEndLine(member));
      const headerEndLine =
        isFn && unwrappedVal
          ? resolveHeaderEndLine(member, startLine, endLine, cfg, { targetNode: unwrappedVal })
          : startLine;
      const memberCandidate = upsertObjectMemberCandidate(
        member,
        decoded.node,
        decoded.name,
        memberKind,
        startLine,
        endLine,
        headerEndLine,
        byNodeKey,
        candidates,
        {
          ...(isObj && ownerCandidate.isConstObject !== undefined
            ? { isConstObject: ownerCandidate.isConstObject }
            : {}),
          ...(isCall || Boolean(unwrappedVal && !isFn && !isObj) ? { suppressChildren: true } : {}),
        },
      );
      if (isObj && unwrappedVal) {
        collectObjectLiteralCandidates(
          unwrappedVal,
          memberCandidate,
          byNodeKey,
          candidates,
          cfg,
          objCfg,
          depth + 1,
        );
      }
    }
  }
};

const extractStaticBaseName = (
  node: OutlineSyntaxNode,
  inhCfg: InheritsGrammarConfig | undefined,
): string | null => {
  if (!inhCfg) return null;
  if (Object.hasOwn(inhCfg.baseIdentifierTypes, node.type)) {
    const text = node.text.trim();
    return text !== "" ? text : null;
  }
  if (Object.hasOwn(inhCfg.memberTypes, node.type)) {
    const obj = node.childForFieldName("object");
    const prop = node.childForFieldName("property") ?? node.childForFieldName("attribute");
    if (!obj || !prop || !Object.hasOwn(inhCfg.propertyTypes, prop.type)) return null;
    const left = extractStaticBaseName(obj, inhCfg);
    if (!left) return null;
    const right = prop.text.trim();
    return right !== "" ? `${left}.${right}` : null;
  }
  return null;
};

const collectConstructorParameterNames = (
  ctorNode: OutlineSyntaxNode,
  cfg: OutlineGrammarConfig | null,
): Set<string> => {
  const names = new Set<string>();
  const params = ctorNode.childForFieldName("parameters");
  if (!params) return names;
  for (const param of params.namedChildren) {
    if (!param) continue;
    const pat = param.childForFieldName("pattern") ?? param.childForFieldName("name") ?? param;
    const bound: OutlineSyntaxNode[] = [];
    collectBindingNodes(pat, cfg?.patternBinding, bound);
    for (const b of bound) {
      const decoded = decodeIdentifierEscapes(b.text);
      if (decoded) names.add(decoded);
    }
  }
  return names;
};

const decodeInitializerIdent = (
  valNode: OutlineSyntaxNode,
  cfg: OutlineGrammarConfig | null,
  ctorNode?: OutlineSyntaxNode,
): { ident: string; ctorParamNames?: ReadonlySet<string> } | null => {
  const decoded =
    cfg?.moduleBindings === "python" ? valNode.text.trim() : decodeIdentifierEscapes(valNode.text);
  if (
    !decoded ||
    (cfg?.nonInitializerIdentifiers && Object.hasOwn(cfg.nonInitializerIdentifiers, decoded))
  ) {
    return null;
  }
  const ctorParams = ctorNode ? collectConstructorParameterNames(ctorNode, cfg) : undefined;
  return { ident: decoded, ...(ctorParams ? { ctorParamNames: ctorParams } : {}) };
};

const decodeModuleSpecName = (node: OutlineSyntaxNode, isJs: boolean): string | null => {
  if (isQuotedText(node.text.trim())) {
    return decodeJsStringLiteral(node.text);
  }
  return isJs ? decodeIdentifierEscapes(node.text) : node.text.trim();
};

/**
 * Extracts module-level `imports` and re-export `exports` (with `source`) from
 * query matches (`@import.*` and `@export.*`) as candidate-ranking hints for
 * Rule 6 name matching. Export and binding proof is owned by `src/symbols/scopes.ts`.
 */
const extractModuleDataFromMatches = (
  matches: readonly OutlineQueryMatch[],
  cfg: OutlineGrammarConfig | null,
): {
  imports: OutlineImport[];
  exports: OutlineExport[];
} | null => {
  const mode = cfg?.moduleBindings;
  if (!mode) return null;
  const isJs = mode === "esm";

  const imports: OutlineImport[] = [];
  const exports: OutlineExport[] = [];
  const seenImports = new Set<string>();
  const seenExports = new Set<string>();

  const pushImport = (imp: OutlineImport): void => {
    const key = `${imp.local}:${imp.imported}:${imp.source}:${(imp.submoduleChain ?? []).join(".")}`;
    if (seenImports.has(key)) return;
    seenImports.add(key);
    imports.push(imp);
  };

  const pushExport = (exp: OutlineExport): void => {
    const key = `${exp.exported}:${exp.local ?? ""}:${exp.source}`;
    if (seenExports.has(key)) return;
    seenExports.add(key);
    exports.push(exp);
  };

  const decodeSource = (node: OutlineSyntaxNode): string =>
    isJs ? decodeJsStringLiteral(node.text) : node.text.trim();

  for (const match of matches) {
    const caps: Record<string, OutlineSyntaxNode> = {};
    for (const cap of match.captures) {
      if (cap.name.startsWith("import.") || cap.name.startsWith("export.")) {
        caps[cap.name] = cap.node;
      }
    }

    const impDotted = caps["import.dotted"];
    if (impDotted) {
      const segs = impDotted.namedChildren
        .filter((c): c is OutlineSyntaxNode => c !== null)
        .map((c) => c.text.trim())
        .filter(Boolean);
      if (segs.length >= 1) {
        pushImport({
          local: segs[0]!,
          imported: "*",
          source: segs[0]!,
          ...(segs.length > 1 ? { submoduleChain: segs.slice(1) } : {}),
        });
      }
      continue;
    }

    const impSource = caps["import.source"];
    if (impSource) {
      const source = decodeSource(impSource);
      if (!source && !isJs) continue;
      const impDefault = caps["import.default"];
      const impNs = caps["import.namespace"];
      const impName = caps["import.name"];
      const impAlias = caps["import.alias"];
      if (impDefault) {
        const local = decodeModuleSpecName(impDefault, isJs);
        if (local) pushImport({ local, imported: "default", source });
      } else if (impNs) {
        const local = decodeModuleSpecName(impNs, isJs);
        if (local) pushImport({ local, imported: "*", source });
      } else if (impName) {
        const imported = decodeModuleSpecName(impName, isJs);
        const local = impAlias ? decodeModuleSpecName(impAlias, isJs) : imported;
        if (imported && local) pushImport({ local, imported, source });
      }
      continue;
    }

    const expSource = caps["export.source"];
    if (expSource) {
      const source = decodeSource(expSource);
      const expName = caps["export.name"];
      const expAlias = caps["export.alias"];
      const expNs = caps["export.namespace"];
      if (expName) {
        const local = decodeModuleSpecName(expName, isJs);
        const exported = expAlias ? decodeModuleSpecName(expAlias, isJs) : local;
        if (local && exported) pushExport({ exported, local, source });
      } else if (expNs) {
        const exported = decodeModuleSpecName(expNs, isJs);
        if (exported) pushExport({ exported, local: "*", source });
      } else if (caps["export.star"]) {
        pushExport({ exported: "*", source });
      }
    }
  }

  return { imports, exports };
};

export const attachOutlineBindings = (
  symbols: ServerOutlineSymbol[],
  imports?: OutlineImport[],
  exports?: OutlineExport[],
): OutlineWithBindings => {
  const out: OutlineWithBindings = symbols;
  if (imports !== undefined) {
    Object.defineProperty(out, "imports", {
      value: imports,
      enumerable: false,
      configurable: true,
    });
  }
  if (exports !== undefined) {
    Object.defineProperty(out, "exports", {
      value: exports,
      enumerable: false,
      configurable: true,
    });
  }
  return out;
};

const collectKeySegments = (keyNode: OutlineSyntaxNode | null, out: string[]): void => {
  if (!keyNode) return;
  if (keyNode.namedChildren.length > 0) {
    for (const child of keyNode.namedChildren) {
      collectKeySegments(child, out);
    }
    return;
  }
  const raw = keyNode.text.trim();
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    out.push(raw.slice(1, -1));
  } else if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    out.push(decodeJsStringLiteral(raw));
  } else {
    out.push(raw);
  }
};

const hasKeyPathPrefix = (prefix: readonly string[], full: readonly string[]): boolean => {
  if (prefix.length === 0 || prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== full[i]) return false;
  }
  return true;
};

const hasExcludedAncestor = (
  node: OutlineSyntaxNode,
  excludedIds: ReadonlySet<number>,
): boolean => {
  let cur: OutlineSyntaxNode | null = node;
  while (cur) {
    if (excludedIds.has(cur.id)) return true;
    cur = cur.parent;
  }
  return false;
};

const pushToMapList = (
  map: Map<number, OutlineSyntaxNode[]>,
  key: number,
  node: OutlineSyntaxNode,
  dedupeById = false,
): void => {
  const list = map.get(key);
  if (!list) {
    map.set(key, [node]);
    return;
  }
  if (!dedupeById || !list.some((existing) => existing.id === node.id)) {
    list.push(node);
  }
};

/**
 * Builds the nested `OutlineSymbol[]` tree from tree-sitter outline query
 * matches on a parsed syntax tree (§1.1, §1.2, §3.4, §4).
 */
export const extractOutline = (
  matches: readonly OutlineQueryMatch[],
  rootNode?: OutlineSyntaxNode,
  grammarId?: string,
  options?: { hasElidedLines?: boolean },
): OutlineWithBindings => {
  const cfg = outlineConfigForGrammar(grammarId);
  const byNodeKey = new Map<string, number>();
  const candidates: CandidateItem[] = [];
  const objectLiteralConstants: { objNode: OutlineSyntaxNode; candidate: CandidateItem }[] = [];
  let stageSpans: Map<number, { endIndex: number; endLine: number }> | null = null;
  let modifiersByOwnerId: Map<number, OutlineSyntaxNode[]> | null = null;
  let staticOwnerIds: Set<number> | null = null;
  let inheritsByClassId: Map<number, OutlineSyntaxNode[]> | null = null;
  let initializersByOwnerId: Map<
    number,
    { valNode: OutlineSyntaxNode; ctorNode?: OutlineSyntaxNode }
  > | null = null;
  let excludeKeyPrefixes: string[][] | null = null;
  const sectionByNodeId = new Map<
    number,
    { sectionNode: OutlineSyntaxNode; nameNode: OutlineSyntaxNode }
  >();

  for (const match of matches) {
    const caps: Record<string, OutlineSyntaxNode> = {};
    for (const cap of match.captures) {
      caps[cap.name] ??= cap.node;
      if (cap.name === "outline.exclude_prefix") {
        const segs: string[] = [];
        collectKeySegments(cap.node, segs);
        if (segs.length > 0) (excludeKeyPrefixes ??= []).push(segs);
      }
    }

    const sec = caps["definition.section"];
    if (sec && caps.name) sectionByNodeId.set(sec.id, { sectionNode: sec, nameNode: caps.name });

    if (caps.initializer && caps["initializer.owner"]) {
      (initializersByOwnerId ??= new Map()).set(caps["initializer.owner"].id, {
        valNode: caps.initializer,
        ...(caps["initializer.ctor"] ? { ctorNode: caps["initializer.ctor"] } : {}),
      });
    }

    const modOwnerId = caps["modifier.owner"]?.id;
    const inheritsOwnerId = caps["inherits.owner"]?.id;
    for (const cap of match.captures) {
      if (cap.name === "modifier") {
        const ownerId = modOwnerId ?? cap.node.parent?.id;
        if (ownerId !== undefined) {
          pushToMapList((modifiersByOwnerId ??= new Map()), ownerId, cap.node);
        }
      } else if (cap.name === "static") {
        const ownerId = modOwnerId ?? cap.node.parent?.id;
        if (ownerId !== undefined) (staticOwnerIds ??= new Set()).add(ownerId);
      } else if (cap.name === "inherits" && inheritsOwnerId !== undefined) {
        pushToMapList((inheritsByClassId ??= new Map()), inheritsOwnerId, cap.node, true);
      }
    }
  }

  let excludedContainerIds: Set<number> | null = null;
  if (excludeKeyPrefixes && excludeKeyPrefixes.length > 0) {
    excludedContainerIds = new Set<number>();
    for (const { sectionNode, nameNode } of sectionByNodeId.values()) {
      const segs: string[] = [];
      collectKeySegments(nameNode, segs);
      if (excludeKeyPrefixes.some((prefix) => hasKeyPathPrefix(prefix, segs))) {
        excludedContainerIds.add(sectionNode.id);
      }
    }
  }

  for (const match of matches) {
    let defCap: OutlineQueryCapture | undefined;
    let nameCap: OutlineQueryCapture | undefined;
    let patternCap: OutlineSyntaxNode | undefined;
    let bodyCap: OutlineSyntaxNode | undefined;
    let endCap: OutlineSyntaxNode | undefined;
    let receiverCap: OutlineSyntaxNode | undefined;
    let directModifiers: OutlineSyntaxNode[] | undefined;
    let hasDirectStatic = false;
    for (const cap of match.captures) {
      if (!defCap && cap.name.startsWith("definition.")) {
        defCap = cap;
      } else if (!nameCap && cap.name === "name") {
        nameCap = cap;
      } else if (!patternCap && cap.name === "name.pattern") {
        patternCap = cap.node;
      } else if (cap.name === "outline.body") {
        bodyCap = cap.node;
      } else if (cap.name === "outline.end") {
        endCap = cap.node;
      } else if (cap.name === "receiver") {
        receiverCap = cap.node;
      } else if (cap.name === "modifier") {
        directModifiers ??= [];
        directModifiers.push(cap.node);
      } else if (cap.name === "static") {
        hasDirectStatic = true;
      }
    }
    if (!defCap || (!nameCap && !patternCap && !bodyCap)) continue;
    const defNode = defCap.node;
    const kind = parseSymbolKind(defCap.name);
    if (!kind) continue;

    if (excludedContainerIds && hasExcludedAncestor(defNode, excludedContainerIds)) {
      continue;
    }

    if (patternCap) {
      const boundNodes: OutlineSyntaxNode[] = [];
      collectBindingNodes(patternCap, cfg?.patternBinding, boundNodes);
      const patternOuter = resolveOuterNode(defNode, cfg);
      const patternModuleScope = isModuleScopeNode(defNode, patternOuter, match, cfg);
      for (const boundNode of boundNodes) {
        const key = `${defNode.id}:${boundNode.id}`;
        if (byNodeKey.has(key)) continue;
        const { name, bareName } = formatSymbolNameAndBare(boundNode, boundNode, kind, cfg);
        if (name === "") continue;
        const spanNode = resolveBindingSpanNode(boundNode, cfg?.patternBinding);
        const startLine = spanNode.startPosition.row + 1;
        const endLine = Math.max(startLine, nodeEndLine(spanNode));
        byNodeKey.set(key, candidates.length);
        candidates.push({
          defNodeId: defNode.id,
          defNode,
          startIndex: spanNode.startIndex,
          endIndex: spanNode.endIndex,
          startLine,
          endLine,
          headerEndLine: startLine,
          kind,
          name,
          ...(bareName ? { bareName } : {}),
          isMethodLikeFunction: false,
          standalone: false,
          moduleScope: patternModuleScope,
        });
      }
      continue;
    }

    const rawNameNode = (nameCap?.node ?? bodyCap)!;
    const resolvedNameNode =
      !bodyCap && cfg?.declarator
        ? unwrapDeclaratorName(rawNameNode, kind, cfg.declarator)
        : rawNameNode;
    if (!resolvedNameNode) continue;

    const key = `${defNode.id}:${resolvedNameNode.id}`;
    const existingIdx = byNodeKey.get(key);
    if (existingIdx !== undefined) {
      const prevKind = candidates[existingIdx]!.kind;
      if (shouldUpgradeKind(prevKind, kind)) {
        candidates[existingIdx]!.kind = kind;
        if (kind === "function") {
          candidates[existingIdx]!.suppressChildren = false;
        }
      }
      continue;
    }

    const { name, bareName } = formatSymbolNameAndBare(defNode, resolvedNameNode, kind, cfg, {
      ...(bodyCap ? { bodyNode: bodyCap } : {}),
      ...(receiverCap ? { receiverNode: receiverCap } : {}),
    });
    if (name === "") continue;

    const outer = resolveOuterNode(defNode, cfg);
    const startRow = resolveStartRow(outer, cfg);
    const startLine = startRow + 1;
    let customSpan: { endIndex: number; endLine: number } | null = null;
    const isStageNode = Boolean(
      cfg?.stageSplitter && defNode.type === cfg.stageSplitter.instructionType,
    );
    if (isStageNode && cfg?.stageSplitter && defNode.parent) {
      stageSpans ??= computeStageSpans(defNode.parent, cfg.stageSplitter);
      customSpan = stageSpans.get(defNode.id) ?? null;
    } else if (endCap) {
      customSpan = {
        endIndex: endCap.endIndex,
        endLine: Math.max(startLine, nodeEndLine(endCap)),
      };
    }
    const endLine = Math.max(startLine, customSpan ? customSpan.endLine : nodeEndLine(outer));
    const headerEndLine =
      isStageNode && customSpan
        ? Math.max(startLine, nodeEndLine(outer))
        : resolveHeaderEndLine(
            defNode,
            startLine,
            endLine,
            cfg,
            bodyCap ? { bodyNode: bodyCap } : undefined,
          );

    let suppressChildren = false;
    let objInitializer: OutlineSyntaxNode | null = null;
    let isConstObject = false;
    const objCfg = cfg?.objectLiteral;
    if (
      objCfg &&
      (kind === "constant" || kind === "field" || kind === "property") &&
      Object.hasOwn(objCfg.declaratorTypes, defNode.type)
    ) {
      const unwrappedVal = unwrapSyntaxExpression(defNode.childForFieldName("value"));
      if (kind === "constant" && unwrappedVal?.type === objCfg.objectType) {
        objInitializer = unwrappedVal;
        if (
          defNode.parent?.type === objCfg.constDeclarationType &&
          hasAnonymousChild(defNode.parent, objCfg.constKeywordToken)
        ) {
          isConstObject = true;
        }
      } else if (unwrappedVal?.type === objCfg.callType) {
        suppressChildren = true;
      }
    }

    const initEntry =
      (kind === "field" || kind === "property") && initializersByOwnerId
        ? initializersByOwnerId.get(defNode.id)
        : undefined;
    const rawInit = initEntry
      ? decodeInitializerIdent(initEntry.valNode, cfg, initEntry.ctorNode)
      : null;

    const modifiers = collectCandidateModifiers(
      defNode,
      outer,
      startLine,
      endLine,
      modifiersByOwnerId,
      directModifiers,
    );
    const isStatic = hasDirectStatic || Boolean(staticOwnerIds?.has(defNode.id));

    const standalone = isStandaloneSymbol(defNode, outer, match, cfg);
    const moduleScope = isModuleScopeNode(defNode, outer, match, cfg);
    const isMethodLikeFunction =
      kind === "function" &&
      Boolean(match.setProperties && Object.hasOwn(match.setProperties, "outline.methodLike"));

    const candidate: CandidateItem = {
      defNodeId: defNode.id,
      defNode,
      startIndex: outer.startIndex,
      endIndex: customSpan ? customSpan.endIndex : outer.endIndex,
      startLine,
      endLine,
      headerEndLine,
      kind,
      name,
      ...(bareName ? { bareName } : {}),
      isMethodLikeFunction,
      standalone,
      moduleScope,
      ...(suppressChildren ? { suppressChildren: true } : {}),
      ...(isConstObject ? { isConstObject: true } : {}),
      ...(isStatic ? { isStatic: true } : {}),
      ...(rawInit
        ? {
            rawInitializerIdent: rawInit.ident,
            ...(rawInit.ctorParamNames ? { ctorParamNames: rawInit.ctorParamNames } : {}),
          }
        : {}),
      ...(modifiers ? { modifiers } : {}),
    };

    byNodeKey.set(key, candidates.length);
    candidates.push(candidate);

    if (objInitializer) {
      objectLiteralConstants.push({ objNode: objInitializer, candidate });
    }
  }

  if (cfg?.objectLiteral) {
    for (const { objNode, candidate } of objectLiteralConstants) {
      if (candidate.kind === "constant") {
        collectObjectLiteralCandidates(
          objNode,
          candidate,
          byNodeKey,
          candidates,
          cfg,
          cfg.objectLiteral,
          1,
        );
      }
    }
  }

  const effectiveRoot =
    rootNode ??
    (() => {
      let cur = matches[0]?.captures[0]?.node ?? null;
      while (cur?.parent) cur = cur.parent;
      return cur;
    })();

  const isCleanBlob =
    Boolean(effectiveRoot) && !effectiveRoot?.hasError && !options?.hasElidedLines;

  candidates.sort((a, b) => a.startIndex - b.startIndex || b.endIndex - a.endIndex);

  const roots: ServerOutlineSymbol[] = [];
  const stack: {
    startIndex: number;
    endIndex: number;
    suppressChildren?: boolean;
    rootImmutableObject?: boolean;
    candidate: CandidateItem;
    symbol: ServerOutlineSymbol;
  }[] = [];
  let totalSymbols = 0;

  for (const item of candidates) {
    if (totalSymbols >= MAX_OUTLINE_SYMBOLS) break;

    while (
      stack.length > 0 &&
      (stack[stack.length - 1]!.endIndex < item.endIndex ||
        (stack[stack.length - 1]!.startIndex === item.startIndex &&
          stack[stack.length - 1]!.endIndex === item.endIndex))
    ) {
      stack.pop();
    }

    if (stack.length >= MAX_OUTLINE_DEPTH) {
      continue;
    }

    const top = stack[stack.length - 1];
    if (top?.suppressChildren && top.symbol.kind !== "function" && top.symbol.kind !== "method") {
      continue;
    }

    const parent = top?.symbol;
    const effectiveKind: SymbolKind =
      item.isMethodLikeFunction &&
      parent !== undefined &&
      (parent.kind === "class" || parent.kind === "interface")
        ? "method"
        : item.kind;

    // `inherits`: only on a module-scope class (`parent === undefined && item.moduleScope`) with a single static base (§4)
    let inherits: string[] | undefined;
    if (
      effectiveKind === "class" &&
      parent === undefined &&
      item.moduleScope &&
      item.defNodeId !== undefined &&
      inheritsByClassId
    ) {
      const baseNodes = inheritsByClassId.get(item.defNodeId);
      if (baseNodes && baseNodes.length === 1) {
        const staticBase = extractStaticBaseName(baseNodes[0]!, cfg?.inherits);
        if (staticBase) {
          inherits = [staticBase];
        }
      }
    }

    // `immutableObject`: local structure check — module-level `const` object literal (or nested object literal field) with no spread; mutation is owned by `scopes.ts`
    let immutableObject = false;
    if (parent === undefined && item.moduleScope) {
      if (effectiveKind === "constant" && item.isConstObject && !item.hasSpread) {
        immutableObject = true;
      }
    } else if (
      top?.rootImmutableObject &&
      effectiveKind === "field" &&
      item.isConstObject &&
      !item.hasSpread
    ) {
      immutableObject = true;
    }

    // `initializerIdent`: temporarily attached if inside a module-scope class in a clean blob;
    // validated against class-body attributes and constructor parameters below (§4).
    let rawInitializerIdent: string | undefined;
    if (
      isCleanBlob &&
      item.rawInitializerIdent &&
      stack[0]?.symbol.kind === "class" &&
      stack[0]?.symbol.moduleScope === true &&
      ((parent?.kind === "class" && stack.length === 1) ||
        (cfg?.constructorMethodName !== undefined &&
          parent?.kind === "method" &&
          parent.name === cfg.constructorMethodName &&
          stack.length === 2))
    ) {
      const enclosingClassSym = stack[0].symbol;
      if (
        item.rawInitializerIdent !== enclosingClassSym.name &&
        !item.ctorParamNames?.has(item.rawInitializerIdent)
      ) {
        rawInitializerIdent = item.rawInitializerIdent;
      }
    }

    const symbol: ServerOutlineSymbol = {
      id: `${item.startLine}:${effectiveKind}:${item.name}`,
      kind: effectiveKind,
      name: item.name,
      ...(item.bareName ? { bareName: item.bareName } : {}),
      startLine: item.startLine,
      endLine: item.endLine,
      headerEndLine: item.headerEndLine,
      standalone: item.standalone,
      moduleScope: parent ? false : item.moduleScope,
      ...(item.hasSpread ? { hasSpread: true } : {}),
      ...(immutableObject ? { immutableObject: true } : {}),
      ...(item.isStatic ? { static: true } : {}),
      ...(inherits ? { inherits } : {}),
      ...(rawInitializerIdent ? { initializerIdent: rawInitializerIdent } : {}),
      ...(item.modifiers ? { modifiers: item.modifiers } : {}),
      children: [],
    };

    if (parent) {
      parent.children.push(symbol);
    } else {
      roots.push(symbol);
    }
    totalSymbols++;
    stack.push({
      startIndex: item.startIndex,
      endIndex: item.endIndex,
      suppressChildren: item.suppressChildren,
      rootImmutableObject: immutableObject,
      candidate: item,
      symbol,
    });
  }

  // Post-filter `initializerIdent` on module-scope classes:
  // reject if the identifier matches a class-body attribute (in Python) or any parameter of `constructor`.
  if (cfg?.rejectClassBodyAttrInitializer) {
    for (const rootSym of roots) {
      if (rootSym.kind !== "class" || !rootSym.moduleScope || rootSym.children.length === 0) {
        continue;
      }
      const classBodyAttrNames = new Set<string>();
      for (const child of rootSym.children) {
        classBodyAttrNames.add(child.name);
      }
      for (const child of rootSym.children) {
        if (child.initializerIdent && classBodyAttrNames.has(child.initializerIdent)) {
          delete child.initializerIdent;
        }
      }
    }
  }

  const moduleData = effectiveRoot ? extractModuleDataFromMatches(matches, cfg) : null;
  return moduleData ? attachOutlineBindings(roots, moduleData.imports, moduleData.exports) : roots;
};
