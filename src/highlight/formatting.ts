import type { LineRun } from "@purr/api-types";

import { grammarForLanguage, MAX_HIGHLIGHT_LINE, type GrammarId } from "./policy.ts";

/**
 * Version identifier for formatting-only block classification
 * (`docs/superpowers/specs/2026-11-10-symbol-outline-design.md` §6,
 * `docs/superpowers/specs/2026-11-11-symbol-scopes-moves-formatting-design.md` §2).
 *
 * Bumped whenever a classification rule in `src/highlight/formatting.ts` changes.
 * Guarded by `test/formattingVersion.test.ts`.
 */
export const FORMATTING_VERSION = "v10";

/**
 * Expected SHA-256 hash of `src/highlight/formatting.ts` (excluding this constant's own declaration line).
 */
export const FORMATTING_SOURCE_HASH =
  "9028f139dad878b848309a0b2bd03a48182b1f5d3e357bbc8810d5f3ba1b70f6";

export type FormattingGrammarId =
  | "typescript"
  | "tsx"
  | "javascript"
  | "json"
  | "java"
  | "csharp"
  | "c"
  | "cpp";

export interface ForbiddenNodeShape {
  readonly types: readonly string[];
  readonly childTypes?: readonly string[];
  readonly grandchildTypes?: readonly string[];
}

export interface OptionalSeparatorRule {
  readonly token: string;
  readonly parents: readonly string[];
  readonly forbidAfter?: readonly ForbiddenNodeShape[];
  readonly forbidInParent?: readonly ForbiddenNodeShape[];
}

export interface FormattingRejectRules {
  readonly directiveCommentPattern?: RegExp;
  readonly sameLineAfterKeywords?: boolean;
  readonly keywordContinuationStoppers?: readonly string[];
  readonly noLineBreakBefore?: readonly string[];
  readonly forbidNodePrefix?: string;
  readonly forbidLineTrailingBackslash?: boolean;
}

export interface FormattingGrammarEntry {
  readonly optionalSeparators: readonly OptionalSeparatorRule[];
  readonly strictAdjacencyParents?: readonly string[];
  readonly statementTerminators?: readonly string[];
  readonly rejectIf?: FormattingRejectRules;
}

// Universal opening delimiter tokens that bound bracketed/parenthesized/braced/angled lists.
const OPENING_BRACKETS: Record<string, true> = {
  "(": true,
  "[": true,
  "{": true,
  "<": true,
};

// Universal closing delimiter tokens that bound bracketed/parenthesized/braced/angled lists.
const CLOSING_BRACKETS: Record<string, true> = {
  ")": true,
  "]": true,
  "}": true,
  ">": true,
};

// Standard tree-sitter node type for syntax errors across all grammars.
const ERROR_NODE_TYPE = "ERROR";

// Standard tree-sitter leaf node type for comments across all configured grammars.
const COMMENT_NODE_TYPE = "comment";

const JS_TS_COMMON_COMMA_PARENTS: readonly string[] = [
  "object",
  "array",
  "arguments",
  "formal_parameters",
  "object_pattern",
  "array_pattern",
  "named_imports",
  "export_clause",
  "enum_body",
  "object_type",
  "interface_body",
  "tuple_type",
];

const JS_TS_FORBID_COMMA_AFTER: readonly ForbiddenNodeShape[] = [
  { types: ["rest_pattern", "rest_type"] },
  {
    types: ["required_parameter", "optional_parameter"],
    childTypes: ["rest_pattern", "..."],
  },
];

const JS_TS_FORBID_COMMA_IN_PARENT: readonly ForbiddenNodeShape[] = [
  {
    types: ["object_type"],
    childTypes: ["index_signature"],
    grandchildTypes: ["mapped_type_clause"],
  },
];

const NON_ASCII_EXOTIC_SPACE =
  /[\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;

const hasExoticSpace = (text: string, start: number, end: number): boolean => {
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code === 11 || code === 12) return true;
    if (code === 13 && text.charCodeAt(i + 1) !== 10) return true;
    if (code >= 0x85 && NON_ASCII_EXOTIC_SPACE.test(text[i]!)) return true;
  }
  return false;
};

const isAsciiWhitespaceSpan = (text: string, start: number, end: number): boolean => {
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code !== 32 && code !== 9 && code !== 10 && code !== 13) {
      return false;
    }
  }
  return true;
};

const LINE_DIRECTIVE_COMMENT =
  /@ts-(?:ignore|expect-error)\b|eslint-disable-(?:next-)?line\b|biome-ignore\b|prettier-ignore\b/;

const JS_TS_REJECT_RULES: FormattingRejectRules = {
  directiveCommentPattern: LINE_DIRECTIVE_COMMENT,
  sameLineAfterKeywords: true,
  keywordContinuationStoppers: [";", "}"],
  noLineBreakBefore: ["=>", ";"],
};

const C_CPP_OPTIONAL_SEPARATORS: readonly OptionalSeparatorRule[] = [
  {
    token: ",",
    parents: ["enumerator_list", "initializer_list"],
  },
];

const C_CPP_REJECT_RULES: FormattingRejectRules = {
  forbidNodePrefix: "preproc_",
  forbidLineTrailingBackslash: true,
};

/**
 * Per-grammar formatting classification table (`§2`).
 *
 * Grammars without an entry are never classified as formatting-only.
 * Excluded for now (each can come back later with its own rule):
 * - CSS and SCSS: whitespace presence between tokens is lexically significant
 *   in many CSS positions (math operators, `and(`, namespaces, descendant
 *   combinators, `url`), so a sound rule rejects most real reflows;
 * - YAML: block scalars have no leaves, and re-indentation changes structure;
 * - Python: INDENT/DEDENT produce no leaves, so block membership changes look
 *   like formatting, and the grammar accepts some invalid trailing commas;
 * - Go: tree-sitter accepts a missing mandatory trailing comma, and newline
 *   rules interact with semicolon insertion;
 * - Rust: the grammar accepts invalid trailing commas (`..base,`, `(a)` vs
 *   `(a,)` patterns), and macro token trees have arbitrary meaning;
 * - Ruby: `x + 1` vs `x +1` have the same AST but different meaning;
 * - Kotlin: newline-significant statements.
 */
export const FORMATTING_GRAMMARS: Record<FormattingGrammarId, FormattingGrammarEntry> = {
  typescript: {
    optionalSeparators: [
      {
        token: ",",
        parents: [...JS_TS_COMMON_COMMA_PARENTS, "type_parameters"],
        forbidAfter: JS_TS_FORBID_COMMA_AFTER,
        forbidInParent: JS_TS_FORBID_COMMA_IN_PARENT,
      },
    ],
    statementTerminators: [";"],
    rejectIf: JS_TS_REJECT_RULES,
  },
  tsx: {
    optionalSeparators: [
      {
        token: ",",
        parents: JS_TS_COMMON_COMMA_PARENTS,
        forbidAfter: JS_TS_FORBID_COMMA_AFTER,
        forbidInParent: JS_TS_FORBID_COMMA_IN_PARENT,
      },
    ],
    statementTerminators: [";"],
    rejectIf: JS_TS_REJECT_RULES,
  },
  javascript: {
    optionalSeparators: [
      {
        token: ",",
        parents: JS_TS_COMMON_COMMA_PARENTS,
        forbidAfter: JS_TS_FORBID_COMMA_AFTER,
        forbidInParent: JS_TS_FORBID_COMMA_IN_PARENT,
      },
    ],
    statementTerminators: [";"],
    rejectIf: JS_TS_REJECT_RULES,
  },
  json: {
    optionalSeparators: [],
  },
  java: {
    optionalSeparators: [
      {
        token: ",",
        parents: ["enum_body", "array_initializer", "element_value_array_initializer"],
      },
    ],
  },
  csharp: {
    optionalSeparators: [
      {
        token: ",",
        parents: [
          "initializer_expression",
          "enum_member_declaration_list",
          "anonymous_object_creation_expression",
          "switch_expression",
          "property_pattern_clause",
          "list_pattern",
          "collection_expression",
        ],
      },
    ],
    rejectIf: {
      forbidNodePrefix: "preproc_",
    },
  },
  c: {
    optionalSeparators: C_CPP_OPTIONAL_SEPARATORS,
    strictAdjacencyParents: ["operator_name"],
    rejectIf: C_CPP_REJECT_RULES,
  },
  cpp: {
    optionalSeparators: C_CPP_OPTIONAL_SEPARATORS,
    strictAdjacencyParents: ["operator_name"],
    rejectIf: C_CPP_REJECT_RULES,
  },
};

export interface FormattingSyntaxPoint {
  readonly row: number;
  readonly column: number;
}

export interface FormattingSyntaxNode {
  readonly type: string;
  readonly text: string;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startPosition: FormattingSyntaxPoint;
  readonly endPosition: FormattingSyntaxPoint;
  readonly isError: boolean;
  readonly isNamed: boolean;
  readonly isMissing: boolean;
  readonly hasError: boolean;
  readonly childCount: number;
  readonly namedChildCount: number;
  readonly children: readonly (FormattingSyntaxNode | null)[];
  readonly parent: FormattingSyntaxNode | null;
  readonly previousSibling: FormattingSyntaxNode | null;
  readonly nextSibling: FormattingSyntaxNode | null;
}

const isFormattingGrammarId = (id: string): id is FormattingGrammarId =>
  Object.hasOwn(FORMATTING_GRAMMARS, id);

export const formattingGrammarForLanguage = (
  language: string | null | undefined,
): FormattingGrammarId | null => {
  if (!language) return null;
  const grammarId: GrammarId | null = grammarForLanguage(language);
  if (!grammarId || !isFormattingGrammarId(grammarId)) return null;
  return grammarId;
};

export const isFormattingLanguage = (language: string | null | undefined): boolean =>
  formattingGrammarForLanguage(language) !== null;

interface IndexedLeaf {
  readonly node: FormattingSyntaxNode;
  readonly startIndex: number;
  readonly endIndex: number;
}

interface LineIndex {
  readonly text: string;
  readonly textLength: number;
  readonly hasOversizedLine: boolean;
  readonly hasDirectiveText: boolean;
  readonly lineStart: readonly number[];
  readonly lineContentEnd: readonly number[];
  readonly lineFullEnd: readonly number[];
  readonly getLeaves: () => readonly IndexedLeaf[];
}

const buildLineIndex = (
  text: string,
  root: FormattingSyntaxNode,
  directivePattern?: RegExp,
): LineIndex => {
  const lineStart: number[] = [];
  const lineContentEnd: number[] = [];
  const lineFullEnd: number[] = [];
  const len = text.length;
  let start = 0;
  let hasOversizedLine = false;

  for (let i = 0; i < len; i++) {
    if (text.charCodeAt(i) === 10) {
      const contentEnd = i > start && text.charCodeAt(i - 1) === 13 ? i - 1 : i;
      if (contentEnd - start > MAX_HIGHLIGHT_LINE) hasOversizedLine = true;
      lineStart.push(start);
      lineContentEnd.push(contentEnd);
      lineFullEnd.push(i + 1);
      start = i + 1;
    }
  }

  if (start < len || len === 0) {
    const contentEnd = len > start && text.charCodeAt(len - 1) === 13 ? len - 1 : len;
    if (contentEnd - start > MAX_HIGHLIGHT_LINE) hasOversizedLine = true;
    lineStart.push(start);
    lineContentEnd.push(contentEnd);
    lineFullEnd.push(len);
  }

  let indexedLeaves: IndexedLeaf[] | null = null;
  const getLeaves = (): readonly IndexedLeaf[] => {
    if (indexedLeaves !== null) return indexedLeaves;
    const leaves: IndexedLeaf[] = [];
    const stack: FormattingSyntaxNode[] = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.childCount === 0) {
        leaves.push({ node, startIndex: node.startIndex, endIndex: node.endIndex });
        continue;
      }
      const children = node.children;
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child) stack.push(child);
      }
    }
    indexedLeaves = leaves;
    return leaves;
  };

  return {
    text,
    textLength: len,
    hasOversizedLine,
    hasDirectiveText: directivePattern !== undefined && directivePattern.test(text),
    lineStart,
    lineContentEnd,
    lineFullEnd,
    getLeaves,
  };
};

interface StackEntry {
  readonly node: FormattingSyntaxNode;
  readonly parent: StackEntry | null;
}

const pushOverlappingChildren = (
  stack: StackEntry[],
  parentEntry: StackEntry,
  children: readonly (FormattingSyntaxNode | null)[],
  minEnd: number,
  maxStart: number,
): void => {
  const len = children.length;
  if (len === 0) return;
  if (len <= 8) {
    for (let i = len - 1; i >= 0; i--) {
      const child = children[i];
      if (child && child.startIndex <= maxStart && child.endIndex >= minEnd) {
        stack.push({ node: child, parent: parentEntry });
      }
    }
    return;
  }

  let hi = len;
  let lo = 0;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const c = children[mid];
    if (c && c.startIndex <= maxStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const end = lo;

  lo = 0;
  hi = end;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const next = mid + 1 < len ? children[mid + 1] : null;
    if (next && next.startIndex < minEnd) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  for (let i = end - 1; i >= lo; i--) {
    const child = children[i];
    if (child && child.startIndex <= maxStart && child.endIndex >= minEnd) {
      stack.push({ node: child, parent: parentEntry });
    }
  }
};

const matchesNodeShape = (
  node: FormattingSyntaxNode,
  shapes: readonly ForbiddenNodeShape[] | undefined,
): boolean => {
  if (!shapes) return false;
  for (const shape of shapes) {
    if (!shape.types.includes(node.type)) continue;
    if (!shape.childTypes) return true;
    for (const child of node.children) {
      if (!child || !shape.childTypes.includes(child.type)) continue;
      if (!shape.grandchildTypes) return true;
      for (const grandChild of child.children) {
        if (grandChild && shape.grandchildTypes.includes(grandChild.type)) {
          return true;
        }
      }
    }
  }
  return false;
};

const previousNonCommentSibling = (node: FormattingSyntaxNode): FormattingSyntaxNode | null => {
  let prev = node.previousSibling;
  while (prev && prev.type === COMMENT_NODE_TYPE) {
    prev = prev.previousSibling;
  }
  return prev;
};

const nextNonCommentSibling = (node: FormattingSyntaxNode): FormattingSyntaxNode | null => {
  let next = node.nextSibling;
  while (next && next.type === COMMENT_NODE_TYPE) {
    next = next.nextSibling;
  }
  return next;
};

const isOptionalSeparator = (
  node: FormattingSyntaxNode,
  parentNode: FormattingSyntaxNode | null,
  separators: readonly OptionalSeparatorRule[],
): boolean => {
  if (!parentNode || separators.length === 0) return false;
  for (const sep of separators) {
    if (node.type !== sep.token || node.text !== sep.token) continue;
    if (!sep.parents.includes(parentNode.type)) continue;
    if (matchesNodeShape(parentNode, sep.forbidInParent)) {
      continue;
    }
    const prev = previousNonCommentSibling(node);
    if (!prev || prev.type === sep.token || Object.hasOwn(OPENING_BRACKETS, prev.type)) {
      continue;
    }
    if (matchesNodeShape(prev, sep.forbidAfter)) {
      continue;
    }
    const next = nextNonCommentSibling(node);
    if (!next || !Object.hasOwn(CLOSING_BRACKETS, next.type)) {
      continue;
    }
    return true;
  }
  return false;
};

interface LeafSignature {
  readonly type: string;
  readonly text: string;
  readonly parentType: string;
  readonly localAncestors: string;
  readonly startRow: number;
  readonly endRow: number;
  readonly keyword: boolean;
  readonly spaceBefore: boolean;
}

const buildLeafSignature = (
  entry: StackEntry,
  blockStart: number,
  blockContentEnd: number,
  spaceBefore: boolean,
): LeafSignature => {
  const node = entry.node;
  const parentEntry = entry.parent;
  const parent = parentEntry ? parentEntry.node : node.parent;
  const parentType = parent?.type ?? "";

  let localAncestors = parentType;
  let ancEntry = parentEntry;
  while (
    ancEntry &&
    (ancEntry.node.startIndex >= blockStart || ancEntry.node.endIndex <= blockContentEnd)
  ) {
    const nextEntry = ancEntry.parent;
    const nextParent = nextEntry ? nextEntry.node : ancEntry.node.parent;
    if (!nextParent) break;
    localAncestors += `>${nextParent.type}`;
    ancEntry = nextEntry;
  }

  return {
    type: node.type,
    text: node.text,
    parentType,
    localAncestors,
    startRow: node.startPosition.row,
    endRow: node.endPosition.row,
    keyword: !node.isNamed && /^[a-z]+$/.test(node.type),
    spaceBefore,
  };
};

const lastLeafBefore = (index: LineIndex, blockStart: number): FormattingSyntaxNode | null => {
  if (blockStart <= 0 || !index.hasDirectiveText) return null;
  const leaves = index.getLeaves();
  if (leaves.length === 0) return null;
  let lo = 0;
  let hi = leaves.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const leaf = leaves[mid]!;
    if (leaf.endIndex <= blockStart && leaf.startIndex < blockStart) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best >= 0 ? leaves[best]!.node : null;
};

const hasLineTrailingBackslash = (index: LineIndex, startRow: number, endRow: number): boolean => {
  const from = startRow > 0 ? startRow - 1 : 0;
  for (let r = from; r <= endRow && r < index.lineContentEnd.length; r++) {
    const start = index.lineStart[r]!;
    let end = index.lineContentEnd[r]!;
    while (end > start) {
      const ch = index.text.charCodeAt(end - 1);
      if (ch === 32 || ch === 9) {
        end--;
      } else {
        break;
      }
    }
    if (end > start && index.text.charCodeAt(end - 1) === 92) {
      return true;
    }
  }
  return false;
};

const isRejectedNodeType = (
  nodeType: string,
  rejectIf: FormattingRejectRules | undefined,
): boolean => Boolean(rejectIf?.forbidNodePrefix && nodeType.startsWith(rejectIf.forbidNodePrefix));

const collectZeroLengthRange = (
  root: FormattingSyntaxNode,
  boundary: number,
  grammarEntry: FormattingGrammarEntry,
): readonly LeafSignature[] | null => {
  const { rejectIf } = grammarEntry;
  const stack: StackEntry[] = [{ node: root, parent: null }];
  while (stack.length > 0) {
    const entry = stack.pop()!;
    const node = entry.node;
    if (node.endIndex < boundary || node.startIndex > boundary) continue;
    if (node.type === ERROR_NODE_TYPE || node.isError || node.isMissing) {
      return null;
    }
    if (isRejectedNodeType(node.type, rejectIf)) {
      return null;
    }
    if (node.childCount === 0) {
      if (node.startIndex < boundary && node.endIndex > boundary) {
        return null;
      }
      continue;
    }
    pushOverlappingChildren(stack, entry, node.children, boundary, boundary);
  }
  return [];
};

const collectBlockLeaves = (
  root: FormattingSyntaxNode,
  index: LineIndex,
  startLine: number,
  endLine: number,
  grammarEntry: FormattingGrammarEntry,
): readonly LeafSignature[] | null => {
  const { optionalSeparators, rejectIf } = grammarEntry;
  const directivePattern = rejectIf?.directiveCommentPattern;

  if (startLine > endLine) {
    if (endLine !== startLine - 1) return null;
    if (
      rejectIf?.forbidLineTrailingBackslash &&
      hasLineTrailingBackslash(index, Math.max(0, startLine - 2), startLine - 1)
    ) {
      return null;
    }
    const boundary =
      startLine <= 1
        ? 0
        : startLine - 1 < index.lineStart.length
          ? index.lineStart[startLine - 1]!
          : index.textLength;
    if (directivePattern) {
      const prevLeaf = lastLeafBefore(index, boundary);
      if (prevLeaf && prevLeaf.type === COMMENT_NODE_TYPE && directivePattern.test(prevLeaf.text)) {
        return null;
      }
    }
    return collectZeroLengthRange(root, boundary, grammarEntry);
  }

  const startRow = startLine - 1;
  const endRow = endLine - 1;
  if (startRow < 0 || endRow >= index.lineStart.length) {
    return null;
  }

  if (rejectIf?.forbidLineTrailingBackslash && hasLineTrailingBackslash(index, startRow, endRow)) {
    return null;
  }

  const blockStart = index.lineStart[startRow]!;
  const blockContentEnd = index.lineContentEnd[endRow]!;
  const blockFullEnd = index.lineFullEnd[endRow]!;
  if (hasExoticSpace(index.text, blockStart, blockFullEnd)) return null;

  if (directivePattern) {
    const prevLeaf = lastLeafBefore(index, blockStart);
    if (prevLeaf && prevLeaf.type === COMMENT_NODE_TYPE && directivePattern.test(prevLeaf.text)) {
      return null;
    }
  }

  if (blockContentEnd === blockStart) {
    return collectZeroLengthRange(root, blockStart, grammarEntry);
  }

  const leaves: LeafSignature[] = [];
  const stack: StackEntry[] = [{ node: root, parent: null }];
  let coveredUntil = blockStart;
  let prevEmittedEnd = -1;
  const rejectTouchEnd =
    endRow + 1 < index.lineContentEnd.length ? index.lineContentEnd[endRow + 1]! : blockFullEnd;

  while (stack.length > 0) {
    const entry = stack.pop()!;
    const node = entry.node;
    if (node.endIndex < blockStart || node.startIndex > rejectTouchEnd) {
      continue;
    }
    if (isRejectedNodeType(node.type, rejectIf)) {
      return null;
    }
    if (node.startIndex > blockContentEnd) {
      continue;
    }

    const isZeroWidth = node.startIndex === node.endIndex;
    const overlaps = isZeroWidth
      ? node.startIndex >= blockStart && node.startIndex <= blockContentEnd
      : node.endIndex > blockStart && node.startIndex < blockContentEnd;

    if (!overlaps) continue;

    if (node.type === ERROR_NODE_TYPE || node.isError || node.isMissing) {
      return null;
    }

    if (node.childCount === 0) {
      if (node.startIndex < blockStart || node.endIndex > blockFullEnd) {
        return null;
      }
      const gapEnd = node.startIndex < blockContentEnd ? node.startIndex : blockContentEnd;
      if (gapEnd > coveredUntil && !isAsciiWhitespaceSpan(index.text, coveredUntil, gapEnd)) {
        return null;
      }
      if (node.endIndex > coveredUntil) {
        coveredUntil = node.endIndex;
      }
      if (directivePattern && node.type === COMMENT_NODE_TYPE && directivePattern.test(node.text)) {
        return null;
      }
      const parentNode = entry.parent ? entry.parent.node : node.parent;
      if (!isOptionalSeparator(node, parentNode, optionalSeparators)) {
        const spaceBefore = prevEmittedEnd >= 0 && node.startIndex > prevEmittedEnd;
        leaves.push(buildLeafSignature(entry, blockStart, blockContentEnd, spaceBefore));
        prevEmittedEnd = node.endIndex;
      }
      continue;
    }

    pushOverlappingChildren(stack, entry, node.children, blockStart, rejectTouchEnd);
  }

  if (
    coveredUntil < blockContentEnd &&
    !isAsciiWhitespaceSpan(index.text, coveredUntil, blockContentEnd)
  ) {
    return null;
  }

  return leaves;
};

const hasSameLineContinuation = (
  leaves: readonly LeafSignature[],
  index: number,
  stoppers: readonly string[] | undefined,
): boolean => {
  const cur = leaves[index]!;
  for (let j = index + 1; j < leaves.length; j++) {
    const next = leaves[j]!;
    if (next.type === COMMENT_NODE_TYPE) continue;
    if (stoppers !== undefined && stoppers.includes(next.type)) {
      return false;
    }
    return next.startRow === cur.endRow;
  }
  return false;
};

const breakBefore = (leaves: readonly LeafSignature[], index: number): boolean => {
  const cur = leaves[index]!;
  for (let j = index - 1; j >= 0; j--) {
    const prev = leaves[j]!;
    if (prev.type === COMMENT_NODE_TYPE) continue;
    return prev.endRow !== cur.startRow;
  }
  return false;
};

const equalLeafSequences = (
  oldLeaves: readonly LeafSignature[],
  newLeaves: readonly LeafSignature[],
  grammarEntry: FormattingGrammarEntry,
): boolean => {
  if (oldLeaves.length !== newLeaves.length) return false;
  const { strictAdjacencyParents, statementTerminators, rejectIf } = grammarEntry;
  const sameLineAfterKeywords = rejectIf?.sameLineAfterKeywords === true;
  const keywordContinuationStoppers = rejectIf?.keywordContinuationStoppers ?? statementTerminators;
  const noLineBreakBefore = rejectIf?.noLineBreakBefore;

  for (let i = 0; i < oldLeaves.length; i++) {
    const a = oldLeaves[i]!;
    const b = newLeaves[i]!;
    if (
      a.type !== b.type ||
      a.text !== b.text ||
      a.parentType !== b.parentType ||
      a.localAncestors !== b.localAncestors
    ) {
      return false;
    }
    if (
      i > 0 &&
      a.spaceBefore !== b.spaceBefore &&
      strictAdjacencyParents !== undefined &&
      strictAdjacencyParents.includes(a.parentType) &&
      strictAdjacencyParents.includes(oldLeaves[i - 1]!.parentType)
    ) {
      return false;
    }
    if (sameLineAfterKeywords && a.keyword) {
      if (
        hasSameLineContinuation(oldLeaves, i, keywordContinuationStoppers) !==
        hasSameLineContinuation(newLeaves, i, keywordContinuationStoppers)
      ) {
        return false;
      }
    }
    if (
      (noLineBreakBefore !== undefined && noLineBreakBefore.includes(a.type)) ||
      (statementTerminators !== undefined && statementTerminators.includes(a.type))
    ) {
      if (breakBefore(oldLeaves, i) !== breakBefore(newLeaves, i)) return false;
    }
  }
  return true;
};

/**
 * Classifies each candidate change block (`LineRun`) between `oldRoot` and
 * `newRoot`, returning the subset of `runs` that are formatting-only (§6).
 */
export const classifyFormattingRuns = (
  oldText: string,
  oldRoot: FormattingSyntaxNode,
  newText: string,
  newRoot: FormattingSyntaxNode,
  grammarId: FormattingGrammarId,
  runs: readonly LineRun[],
  oldLong?: ReadonlySet<number> | null,
  newLong?: ReadonlySet<number> | null,
): LineRun[] => {
  if (runs.length === 0 || (oldLong && oldLong.size > 0) || (newLong && newLong.size > 0)) {
    return [];
  }
  const grammarEntry = FORMATTING_GRAMMARS[grammarId];
  if (!grammarEntry) return [];
  const directivePattern = grammarEntry.rejectIf?.directiveCommentPattern;
  const oldIndex = buildLineIndex(oldText, oldRoot, directivePattern);
  if (oldIndex.hasOversizedLine) return [];
  const newIndex = buildLineIndex(newText, newRoot, directivePattern);
  if (newIndex.hasOversizedLine) return [];
  const formattingOnly: LineRun[] = [];

  for (const run of runs) {
    const oldLeaves = collectBlockLeaves(oldRoot, oldIndex, run.oldStart, run.oldEnd, grammarEntry);
    if (oldLeaves === null) continue;
    const newLeaves = collectBlockLeaves(newRoot, newIndex, run.newStart, run.newEnd, grammarEntry);
    if (newLeaves === null) continue;
    if (equalLeafSequences(oldLeaves, newLeaves, grammarEntry)) {
      formattingOnly.push(run);
    }
  }

  return formattingOnly;
};
