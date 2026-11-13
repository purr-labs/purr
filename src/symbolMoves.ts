import { correspond } from "@purr/symbols";
import type {
  CodeMove,
  CodeMoveSymbol,
  CodeMoveSymbolChange,
  DiffFile,
  MoveLocation,
  OutlineSymbol,
  SymbolKind,
  SymbolPathSegment,
} from "@purr/api-types";
import type {
  OutlineModifierRange,
  ServerBlobOutline,
  ServerOutlineSymbol,
} from "./symbols/extract.ts";

export const SYMBOL_MOVE_MIN_SIMILARITY = 0.85;
export const SYMBOL_MOVE_ALL_CHANGED_MIN_SIMILARITY = 0.95;
export const MAX_PREPASS_LCS_EVALUATIONS = 10_000;
export const PREPASS_WALL_CLOCK_SHARE = 0.4;

/**
 * Minimum line span (`endLine - startLine + 1`) required for a symbol to sit
 * above the evidence floor for fuzzy/rename symbol move matching.
 */
export const SYMBOL_MOVE_MIN_LINES = 2;

/**
 * Minimum lexed token count required for a symbol to sit above the evidence floor
 * for fuzzy/rename symbol move matching.
 */
export const SYMBOL_MOVE_MIN_TOKENS = 12;

/**
 * Outline symbol kinds eligible to be matched as standalone symbol moves.
 * Excludes `field` (class fields and constructor parameter properties),
 * `enumMember`, and `heading` — member declarations move with their enclosing
 * container and never form standalone symbol moves.
 */
export const SYMBOL_MOVE_CANDIDATE_KINDS: readonly SymbolKind[] = Object.freeze([
  "function",
  "method",
  "property",
  "class",
  "interface",
  "type",
  "enum",
  "namespace",
  "module",
  "test",
  "constant",
]);

/**
 * Returns whether an outline symbol has a definition-like kind and valid line
 * span to be considered a symbol-move candidate.
 */
export function isEligibleSymbolMoveCandidate(sym: OutlineSymbol): boolean {
  if (sym.startLine < 1 || sym.endLine < sym.startLine) return false;
  return SYMBOL_MOVE_CANDIDATE_KINDS.includes(sym.kind);
}

/**
 * Normalizes a symbol's lines by stripping per-line leading indentation and
 * dropping any grammar-captured `@modifier` ranges (`sym.modifiers`).
 */
export function normalizeSymbolText(
  lines: readonly string[],
  startLine = 1,
  modifiers?: readonly OutlineModifierRange[],
): {
  trimmedText: string;
  normalizedText: string;
} {
  const trimmedText = lines
    .map((line) => line.replace(/^[ \t]+/, ""))
    .join("\n")
    .trim();

  if (!modifiers || modifiers.length === 0) {
    return { trimmedText, normalizedText: trimmedText };
  }

  const normalizedLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const lineNum = startLine + i;
    const rawLine = lines[i]!;
    let spans: Array<[number, number]> | null = null;

    for (const m of modifiers) {
      if (m.startLine <= lineNum && lineNum <= m.endLine) {
        const s =
          m.startLine === lineNum ? Math.max(0, Math.min(m.startColumn, rawLine.length)) : 0;
        const e =
          m.endLine === lineNum
            ? Math.max(0, Math.min(m.endColumn, rawLine.length))
            : rawLine.length;
        if (s < e) {
          spans ??= [];
          spans.push([s, e]);
        }
      }
    }

    if (!spans) {
      normalizedLines.push(rawLine.replace(/^[ \t]+/, ""));
      continue;
    }

    spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged: Array<[number, number]> = [];
    for (const [rawS, rawE] of spans) {
      let e = rawE;
      if (rawS === 0 || /[ \t(]/.test(rawLine[rawS - 1]!)) {
        while (e < rawLine.length && (rawLine[e] === " " || rawLine[e] === "\t")) {
          e++;
        }
      }
      const prev = merged[merged.length - 1];
      if (prev && rawS <= prev[1]) {
        if (e > prev[1]) prev[1] = e;
      } else {
        merged.push([rawS, e]);
      }
    }

    let out = "";
    let cursor = 0;
    for (const [s, e] of merged) {
      if (s > cursor) {
        out += rawLine.slice(cursor, s);
      }
      cursor = e;
    }
    if (cursor < rawLine.length) {
      out += rawLine.slice(cursor);
    }
    normalizedLines.push(out.replace(/^[ \t]+/, ""));
  }

  const normalizedText = normalizedLines.join("\n").trim();
  return { trimmedText, normalizedText };
}

export interface FileOutlinePair {
  oldOutline?: ServerBlobOutline | null;
  newOutline?: ServerBlobOutline | null;
  oldLines?: readonly string[] | null;
  newLines?: readonly string[] | null;
}

export type MoveOutlinesMap =
  | ReadonlyMap<string, FileOutlinePair>
  | Readonly<Record<string, FileOutlinePair>>;

export interface HunkLineSpan {
  hunkId: number;
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
}

export interface FileChangedLines {
  fileId: number;
  file: DiffFile;
  sourcePath: string;
  targetPath: string;
  removedLines: ReadonlySet<number>;
  addedLines: ReadonlySet<number>;
  oldDiffLines: ReadonlyMap<number, string>;
  newDiffLines: ReadonlyMap<number, string>;
  hunks: readonly HunkLineSpan[];
}

export interface SymbolCandidate {
  id: number;
  side: "LEFT" | "RIGHT";
  fileId: number;
  path: string;
  symbol: ServerOutlineSymbol;
  depth: number;
  qualifiedName: string;
  identityKey: string;
  lines: string[];
  trimmedText: string;
  normalizedText: string;
  tokens: string[];
  tokenKey: string;
  tokenCounts: ReadonlyMap<string, number>;
  aboveFloor: boolean;
  standalone: boolean;
  moduleScope: boolean;
  uniqueInContainer: boolean;
  singleOutlineBinding: boolean;
  containerWhollyChanged: boolean;
  allRowsChanged: boolean;
  hunkIds: ReadonlySet<number>;
}

interface SymbolCandidateMatch {
  left: SymbolCandidate;
  right: SymbolCandidate;
  exactTokens: boolean;
  exactLines: boolean;
  inPlace: boolean;
  similarity: number;
  nameEqual: boolean;
  qualifiedNameEqual: boolean;
  kindEqual: boolean;
}

const THREE_CHAR_OPERATORS: readonly string[] = [
  "===",
  "!==",
  "...",
  ">>>",
  "<<=",
  ">>=",
  "**=",
  "&&=",
  "||=",
  "??=",
];

const TWO_CHAR_OPERATORS: readonly string[] = [
  "=>",
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "??",
  "**",
  "++",
  "--",
  "?.",
  "::",
  "->",
  "<<",
  ">>",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
];

const isWhitespace = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";

const isIdentStart = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 || // _
    code === 36 || // $
    code > 127
  );
};

const isIdentContinue = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36 ||
    code > 127
  );
};

const isDigit = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
};

const isNumberContinue = (ch: string): boolean => isIdentContinue(ch) || ch === ".";

const scanPlainSegment = (text: string, start: number, end: number, out: string[]): void => {
  let i = start;
  while (i < end) {
    const ch = text[i]!;
    if (isWhitespace(ch)) {
      i++;
      continue;
    }
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < end && isIdentContinue(text[j]!)) j++;
      out.push(text.slice(i, j));
      i = j;
      continue;
    }
    if (isDigit(ch)) {
      let j = i + 1;
      while (j < end && isNumberContinue(text[j]!)) j++;
      out.push(text.slice(i, j));
      i = j;
      continue;
    }
    out.push(ch);
    i++;
  }
};

/**
 * Lexes symbol text into tokens (identifiers, numbers, strings, punctuation;
 * whitespace dropped; comments kept in v1).
 */
export function lexSymbolTokens(text: string): string[] {
  const tokens: string[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    const ch = text[i]!;
    if (isWhitespace(ch)) {
      i++;
      continue;
    }

    // Line comment // ...
    if (ch === "/" && text[i + 1] === "/") {
      tokens.push("//");
      i += 2;
      let lineEnd = text.indexOf("\n", i);
      if (lineEnd === -1) lineEnd = len;
      scanPlainSegment(text, i, lineEnd, tokens);
      i = lineEnd;
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && text[i + 1] === "*") {
      tokens.push("/*");
      i += 2;
      const closeIdx = text.indexOf("*/", i);
      if (closeIdx === -1) {
        scanPlainSegment(text, i, len, tokens);
        break;
      }
      scanPlainSegment(text, i, closeIdx, tokens);
      tokens.push("*/");
      i = closeIdx + 2;
      continue;
    }

    // String literal ("...", '...', `...`)
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < len) {
        const cur = text[j]!;
        if (cur === "\\") {
          j += 2;
          continue;
        }
        if (cur === ch) {
          j++;
          break;
        }
        if (ch !== "`" && cur === "\n") {
          break;
        }
        j++;
      }
      tokens.push(text.slice(i, j));
      i = j;
      continue;
    }

    // Identifier
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < len && isIdentContinue(text[j]!)) {
        j++;
      }
      tokens.push(text.slice(i, j));
      i = j;
      continue;
    }

    // Number
    if (isDigit(ch)) {
      let j = i + 1;
      while (j < len && isNumberContinue(text[j]!)) {
        j++;
      }
      tokens.push(text.slice(i, j));
      i = j;
      continue;
    }

    // Multi-char operators / punctuation
    if (i + 3 <= len) {
      const three = text.slice(i, i + 3);
      if (THREE_CHAR_OPERATORS.includes(three)) {
        tokens.push(three);
        i += 3;
        continue;
      }
    }
    if (i + 2 <= len) {
      const two = text.slice(i, i + 2);
      if (TWO_CHAR_OPERATORS.includes(two)) {
        tokens.push(two);
        i += 2;
        continue;
      }
    }

    tokens.push(ch);
    i++;
  }

  return tokens;
}

const MAX_TOKEN_DP_CELLS = 250_000;

/**
 * Computes Dice token-sequence similarity `2 * LCS(A, B) / (|A| + |B|)`.
 * Uses fast length and multiset upper-bound filters to reject pairs below `minSimilarity`
 * before running 1D LCS dynamic programming on the trimmed middle slice.
 * Invokes `onLcsRun` only when the LCS DP actually executes.
 */
export function computeTokenSimilarity(
  tokensA: readonly string[],
  tokensB: readonly string[],
  minSimilarity: number = SYMBOL_MOVE_MIN_SIMILARITY,
  onLcsRun?: () => void,
): number {
  const lenA = tokensA.length;
  const lenB = tokensB.length;
  if (lenA === 0 || lenB === 0) return 0;

  const total = lenA + lenB;
  const minLen = Math.min(lenA, lenB);
  if ((2 * minLen) / total < minSimilarity) {
    return 0;
  }

  let prefix = 0;
  while (prefix < minLen && tokensA[prefix] === tokensB[prefix]) {
    prefix++;
  }
  if (prefix === lenA && prefix === lenB) {
    return 1;
  }

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (suffix < maxSuffix && tokensA[lenA - 1 - suffix] === tokensB[lenB - 1 - suffix]) {
    suffix++;
  }

  const m = lenA - prefix - suffix;
  const n = lenB - prefix - suffix;
  if (m === 0 || n === 0) {
    return (2 * (prefix + suffix)) / total;
  }

  // O(m + n) multiset intersection upper bound
  const counts = new Map<string, number>();
  for (let i = 0; i < m; i++) {
    const tok = tokensA[prefix + i]!;
    counts.set(tok, (counts.get(tok) ?? 0) + 1);
  }
  let sharedMid = 0;
  for (let j = 0; j < n; j++) {
    const tok = tokensB[prefix + j]!;
    const c = counts.get(tok);
    if (c !== undefined && c > 0) {
      sharedMid++;
      counts.set(tok, c - 1);
    }
  }

  if ((2 * (prefix + suffix + sharedMid)) / total < minSimilarity) {
    return 0;
  }

  onLcsRun?.();

  if (m * n > MAX_TOKEN_DP_CELLS) {
    const maxUnmatched = Math.ceil((1 - minSimilarity) * total) + 2;
    const bandHalf = Math.max(Math.abs(m - n) + maxUnmatched, 32);
    const dp = new Uint32Array(n + 1);
    for (let i = 0; i < m; i++) {
      const tokA = tokensA[prefix + i]!;
      const jStart = Math.max(0, i - bandHalf);
      const jEnd = Math.min(n - 1, i + bandHalf);
      let prevDiag = jStart > 0 ? dp[jStart]! : 0;
      for (let j = jStart; j <= jEnd; j++) {
        const temp = dp[j + 1]!;
        if (tokA === tokensB[prefix + j]) {
          dp[j + 1] = prevDiag + 1;
        } else {
          const up = dp[j + 1]!;
          const left = dp[j]!;
          dp[j + 1] = up >= left ? up : left;
        }
        prevDiag = temp;
      }
    }
    return (2 * (prefix + suffix + dp[n]!)) / total;
  }

  const dp = new Uint32Array(n + 1);
  for (let i = 0; i < m; i++) {
    const tokA = tokensA[prefix + i]!;
    let prevDiag = 0;
    for (let j = 0; j < n; j++) {
      const temp = dp[j + 1]!;
      if (tokA === tokensB[prefix + j]) {
        dp[j + 1] = prevDiag + 1;
      } else {
        const up = dp[j + 1]!;
        const left = dp[j]!;
        dp[j + 1] = up >= left ? up : left;
      }
      prevDiag = temp;
    }
  }

  return (2 * (prefix + suffix + dp[n]!)) / total;
}

const isOutlineMap = (
  outlines: MoveOutlinesMap,
): outlines is ReadonlyMap<string, FileOutlinePair> =>
  "get" in outlines && typeof outlines.get === "function";

const lookupOutlinePair = (
  outlines: MoveOutlinesMap,
  key: string | null | undefined,
): FileOutlinePair | undefined => {
  if (!key) return undefined;
  if (isOutlineMap(outlines)) {
    return outlines.get(key);
  }
  return outlines[key];
};

export function resolveFileOutlines(
  file: DiffFile,
  outlines: MoveOutlinesMap | undefined,
): {
  oldOutline: ServerBlobOutline | null;
  newOutline: ServerBlobOutline | null;
  oldLines: readonly string[] | null;
  newLines: readonly string[] | null;
} {
  if (!outlines) {
    return { oldOutline: null, newOutline: null, oldLines: null, newLines: null };
  }

  const byOldPath = lookupOutlinePair(outlines, file.oldPath);
  const byNewPath = lookupOutlinePair(outlines, file.path);

  const oldOutline = byOldPath?.oldOutline ?? byNewPath?.oldOutline ?? null;
  const newOutline = byNewPath?.newOutline ?? byOldPath?.newOutline ?? null;
  const oldLines = byOldPath?.oldLines ?? byNewPath?.oldLines ?? null;
  const newLines = byNewPath?.newLines ?? byOldPath?.newLines ?? null;

  return { oldOutline, newOutline, oldLines, newLines };
}

/**
 * Formats a symbol's qualified display name from its ancestor chain.
 * Joins test-path segments (`describe`/`it`, `kind === "test"`) with `" › "`
 * and code container segments with `"."`.
 */
export function formatQualifiedSymbolName(
  ancestors: ReadonlyArray<{ kind: SymbolKind; name: string }>,
  sym: { kind: SymbolKind; name: string },
): string {
  if (ancestors.length === 0) return sym.name;
  let result = ancestors[0]!.name;
  for (let i = 1; i < ancestors.length; i++) {
    const prev = ancestors[i - 1]!;
    const cur = ancestors[i]!;
    const sep = prev.kind === "test" || cur.kind === "test" ? " › " : ".";
    result += `${sep}${cur.name}`;
  }
  const lastAncestor = ancestors[ancestors.length - 1]!;
  const finalSep = lastAncestor.kind === "test" || sym.kind === "test" ? " › " : ".";
  return `${result}${finalSep}${sym.name}`;
}

const formatSymbolPath = (path: readonly SymbolPathSegment[]): string => {
  if (path.length === 0) return "";
  if (path.length === 1) return path[0]!.name;
  return formatQualifiedSymbolName(path.slice(0, -1), path[path.length - 1]!);
};

const tokensEqual = (a: readonly string[], b: readonly string[]): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const splitSingleLineTokens = (tokens: readonly string[]): { header: string[]; body: string[] } => {
  const arrowIdx = tokens.indexOf("=>");
  const braceIdx = tokens.indexOf("{");
  let splitIdx = -1;
  if (arrowIdx !== -1 && (braceIdx === -1 || arrowIdx < braceIdx)) {
    splitIdx = arrowIdx;
  } else if (braceIdx !== -1) {
    splitIdx = braceIdx;
  }
  if (splitIdx !== -1) {
    return {
      header: tokens.slice(0, splitIdx + 1),
      body: tokens.slice(splitIdx + 1),
    };
  }
  return {
    header: tokens.slice(),
    body: [],
  };
};

const extractHeaderAndBodyTokens = (
  cand: Pick<SymbolCandidate, "lines" | "symbol">,
): { headerTokens: string[]; bodyTokens: string[] } => {
  if (cand.lines.length <= 1) {
    const allTokens = lexSymbolTokens(cand.lines[0] ?? "");
    const { header, body } = splitSingleLineTokens(allTokens);
    return { headerTokens: header, bodyTokens: body };
  }

  const rawHeaderCount = cand.symbol.headerEndLine - cand.symbol.startLine + 1;
  const headerLinesCount = Math.max(1, Math.min(cand.lines.length, rawHeaderCount));
  const headerText = cand.lines.slice(0, headerLinesCount).join("\n");
  const bodyText = cand.lines.slice(headerLinesCount).join("\n");
  return {
    headerTokens: lexSymbolTokens(headerText),
    bodyTokens: lexSymbolTokens(bodyText),
  };
};

const normalizeHeaderTokensForRename = (
  headerTokens: readonly string[],
  oldName: string,
  newName: string,
): string[] => {
  if (oldName === newName) return headerTokens.slice();
  return headerTokens.map((tok) => {
    if (tok === oldName) return newName;
    if (
      (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`")) &&
      tok.slice(1, -1) === oldName
    ) {
      return `${tok[0]}${newName}${tok[tok.length - 1]}`;
    }
    return tok;
  });
};

export function classifySymbolChanges(
  left: Pick<SymbolCandidate, "lines" | "symbol">,
  right: Pick<SymbolCandidate, "lines" | "symbol">,
  isExactLines: boolean,
): CodeMoveSymbolChange[] {
  const changes: CodeMoveSymbolChange[] = [];

  const renamed = left.symbol.name !== right.symbol.name;
  if (renamed) {
    changes.push("renamed");
  }

  const leftParts = extractHeaderAndBodyTokens(left);
  const rightParts = extractHeaderAndBodyTokens(right);

  const normalizedLeftHeader = normalizeHeaderTokensForRename(
    leftParts.headerTokens,
    left.symbol.name,
    right.symbol.name,
  );
  if (!tokensEqual(normalizedLeftHeader, rightParts.headerTokens)) {
    changes.push("signature");
  }

  if (!tokensEqual(leftParts.bodyTokens, rightParts.bodyTokens)) {
    changes.push("body");
  }

  if (changes.length === 0 && !isExactLines) {
    changes.push("reindented");
  }

  return changes;
}

/**
 * In-place guard: never pair a LEFT and RIGHT symbol in the same file whose
 * ranges overlap a common hunk (a rename or rewrite in place stays a normal diff).
 */
const overlapsSameFileHunk = (left: SymbolCandidate, right: SymbolCandidate): boolean => {
  const sameFile = left.fileId === right.fileId || left.path === right.path;
  if (!sameFile) return false;
  for (const hunkId of left.hunkIds) {
    if (right.hunkIds.has(hunkId)) {
      return true;
    }
  }
  return false;
};

const compareCandidateMatches = (a: SymbolCandidateMatch, b: SymbolCandidateMatch): number => {
  if (a.exactTokens !== b.exactTokens) return a.exactTokens ? -1 : 1;
  if (a.exactLines !== b.exactLines) return a.exactLines ? -1 : 1;
  if (b.similarity !== a.similarity) return b.similarity - a.similarity;
  if (a.inPlace !== b.inPlace) return a.inPlace ? -1 : 1;
  if (a.nameEqual !== b.nameEqual) return a.nameEqual ? -1 : 1;
  if (a.qualifiedNameEqual !== b.qualifiedNameEqual) return a.qualifiedNameEqual ? -1 : 1;
  if (a.kindEqual !== b.kindEqual) return a.kindEqual ? -1 : 1;
  const tokDiff =
    b.left.tokens.length + b.right.tokens.length - (a.left.tokens.length + a.right.tokens.length);
  if (tokDiff !== 0) return tokDiff;
  const srcPathCmp = a.left.path.localeCompare(b.left.path);
  if (srcPathCmp !== 0) return srcPathCmp;
  if (a.left.symbol.startLine !== b.left.symbol.startLine) {
    return a.left.symbol.startLine - b.left.symbol.startLine;
  }
  const tgtPathCmp = a.right.path.localeCompare(b.right.path);
  if (tgtPathCmp !== 0) return tgtPathCmp;
  return a.right.symbol.startLine - b.right.symbol.startLine;
};

export interface IdenticalSymbolMatch {
  source: MoveLocation;
  target: MoveLocation;
  symbol: CodeMoveSymbol;
}

export interface DeferredSymbolMove {
  leftFileId: number;
  rightFileId: number;
  move: CodeMove;
}

export interface SymbolMovePrepassResult {
  moves: CodeMove[];
  identicalSymbolMoves: IdenticalSymbolMatch[];
  deferredMoves: DeferredSymbolMove[];
  claimedOld: Map<number, Set<number>>;
  claimedNew: Map<number, Set<number>>;
  curtailed: boolean;
}

const isWholeSymbolRangeChanged = (
  sym: OutlineSymbol,
  changedLineSet: ReadonlySet<number>,
): boolean => {
  if (sym.startLine < 1 || sym.endLine < sym.startLine) return false;
  for (let line = sym.startLine; line <= sym.endLine; line++) {
    if (!changedLineSet.has(line)) return false;
  }
  return true;
};

const isRangeAccepted = (
  rangesByFile: ReadonlyMap<number, ReadonlySet<number>>,
  fileId: number,
  startLine: number,
  endLine: number,
): boolean => {
  const set = rangesByFile.get(fileId);
  if (!set) return false;
  for (let line = startLine; line <= endLine; line++) {
    if (set.has(line)) return true;
  }
  return false;
};

const containsSymbol = (nodes: readonly OutlineSymbol[], target: OutlineSymbol): boolean => {
  for (const node of nodes) {
    if (node === target || (node.children.length > 0 && containsSymbol(node.children, target))) {
      return true;
    }
  }
  return false;
};

const findContainerSiblings = (
  nodes: readonly OutlineSymbol[],
  target: OutlineSymbol,
): readonly OutlineSymbol[] | null => {
  for (const node of nodes) {
    if (node === target) {
      return nodes;
    }
    if (node.children.length > 0) {
      const found = findContainerSiblings(node.children, target);
      if (found) return found;
    }
  }
  return null;
};

/**
 * Checks whether `sym`'s `(kind, name)` is unique within its immediate outline
 * container.
 */
const isUniqueInOutlineContainer = (
  sym: OutlineSymbol,
  outline: ServerBlobOutline | null,
): boolean => {
  if (!outline) return false;
  const siblings = findContainerSiblings(outline.symbols, sym);
  if (!siblings) return false;
  let count = 0;
  for (const s of siblings) {
    if (s.kind === sym.kind && s.name === sym.name) {
      count++;
      if (count > 1) return false;
    }
  }
  return count === 1;
};

/**
 * Returns true only when `[sym.startLine, sym.endLine]` holds `sym` as the sole
 * candidate-kind outline binding in `outline`. Enclosing multi-line containers whose
 * header sits strictly above `sym.startLine` and nested children on lines below a
 * multi-line container's header are permitted; any sibling/cousin or same-line
 * parent/child candidate-kind symbol disqualifies the range.
 */
const hasSingleOutlineBindingInRange = (
  sym: OutlineSymbol,
  outline: ServerBlobOutline | null,
): boolean => {
  if (!outline) return false;
  let foundTarget = false;

  const visit = (
    nodes: readonly OutlineSymbol[],
    canContainTarget: boolean,
    inTargetSubtree: boolean,
  ): boolean => {
    for (const node of nodes) {
      const isTarget = node === sym;
      const hasTargetInSubtree =
        canContainTarget &&
        !isTarget &&
        node.children.length > 0 &&
        containsSymbol(node.children, sym);
      const childInTargetSubtree = inTargetSubtree || isTarget;

      if (isTarget) {
        foundTarget = true;
      } else if (
        SYMBOL_MOVE_CANDIDATE_KINDS.includes(node.kind) &&
        node.startLine <= sym.endLine &&
        sym.startLine <= node.endLine
      ) {
        if (hasTargetInSubtree) {
          const isStrictSurroundingContainer =
            node.startLine < sym.startLine &&
            node.endLine >= sym.endLine &&
            node.headerEndLine < sym.startLine;
          const isMultiLineEqualSpanContainer =
            sym.startLine < sym.endLine &&
            node.startLine <= sym.startLine &&
            node.endLine >= sym.endLine &&
            node.children.length === 1;
          if (!isStrictSurroundingContainer && !isMultiLineEqualSpanContainer) {
            return false;
          }
        } else if (inTargetSubtree) {
          const isNestedInMultiLineBody =
            sym.startLine < sym.endLine && node.endLine > sym.headerEndLine;
          if (!isNestedInMultiLineBody) {
            return false;
          }
        } else {
          return false;
        }
      }

      if (node.children.length > 0) {
        if (!visit(node.children, hasTargetInSubtree, childInTargetSubtree)) {
          return false;
        }
      }
    }
    return true;
  };

  return visit(outline.symbols, true, false) && foundTarget;
};

/**
 * Returns whether a symbol candidate has a non-anonymous, container-unique,
 * single-binding identity eligible for identity-based pairing.
 */
export function isIdentifyingSymbol(cand: SymbolCandidate): boolean {
  if (!cand.standalone) return false;
  if (cand.symbol.name === "" || cand.symbol.name === "default") return false;
  if (!cand.uniqueInContainer || !cand.singleOutlineBinding) return false;
  return true;
}

/**
 * Returns whether two candidates share a unique `(kind, qualifiedName)` identity
 * across the comparison and satisfy all identity-pairing invariants.
 */
export function canPairByIdentity(
  left: SymbolCandidate,
  right: SymbolCandidate,
  removedIdentityCounts: ReadonlyMap<string, number>,
  addedIdentityCounts: ReadonlyMap<string, number>,
): boolean {
  if (left.identityKey !== right.identityKey) return false;
  if (left.symbol.kind !== right.symbol.kind || left.qualifiedName !== right.qualifiedName) {
    return false;
  }
  if (!isIdentifyingSymbol(left) || !isIdentifyingSymbol(right)) return false;
  if (
    removedIdentityCounts.get(left.identityKey) !== 1 ||
    addedIdentityCounts.get(right.identityKey) !== 1
  ) {
    return false;
  }
  if (left.containerWhollyChanged && right.containerWhollyChanged) return false;
  return true;
}

/**
 * Returns whether two candidates can pair under Rule B (when one or both sides sit
 * below the evidence floor).
 */
export function canPairBelowFloorByIdentity(
  left: SymbolCandidate,
  right: SymbolCandidate,
  removedIdentityCounts: ReadonlyMap<string, number>,
  addedIdentityCounts: ReadonlyMap<string, number>,
): boolean {
  if (left.fileId === right.fileId || left.path === right.path) return false;
  if (!canPairByIdentity(left, right, removedIdentityCounts, addedIdentityCounts)) return false;
  if (!left.standalone || !right.standalone) return false;
  if (!left.moduleScope || !right.moduleScope) return false;
  if (!left.allRowsChanged || !right.allRowsChanged) return false;
  if (left.normalizedText !== right.normalizedText) return false;
  return true;
}

export function detectSymbolMoves(
  fileChanges: readonly FileChangedLines[],
  outlines: MoveOutlinesMap | undefined,
  options: {
    maxMoves: number;
    checkWallClock: () => boolean;
    computeMoveId: (source: MoveLocation, target: MoveLocation) => string;
  },
): SymbolMovePrepassResult {
  const claimedOld = new Map<number, Set<number>>();
  const claimedNew = new Map<number, Set<number>>();
  const acceptedOldRanges = new Map<number, Set<number>>();
  const acceptedNewRanges = new Map<number, Set<number>>();
  const moves: CodeMove[] = [];
  const identicalSymbolMoves: IdenticalSymbolMatch[] = [];
  const deferredMoves: DeferredSymbolMove[] = [];
  let curtailed = false;

  if (!outlines) {
    return {
      moves,
      identicalSymbolMoves,
      deferredMoves,
      claimedOld,
      claimedNew,
      curtailed,
    };
  }

  const allCandidatesLeft: SymbolCandidate[] = [];
  const allCandidatesRight: SymbolCandidate[] = [];
  const removedIdentityCounts = new Map<string, number>();
  const addedIdentityCounts = new Map<string, number>();
  let nextCandidateId = 1;

  const buildCandidate = (
    sym: ServerOutlineSymbol,
    symPath: readonly SymbolPathSegment[],
    outline: ServerBlobOutline | null,
    side: "LEFT" | "RIGHT",
    fileId: number,
    path: string,
    changedLineSet: ReadonlySet<number>,
    diffLines: ReadonlyMap<number, string>,
    blobLines: readonly string[] | null,
    hunks: readonly HunkLineSpan[],
    containerWhollyChanged: boolean,
  ): SymbolCandidate | null => {
    if (!isEligibleSymbolMoveCandidate(sym)) return null;
    if (changedLineSet.size === 0) return null;

    const standalone = sym.standalone ?? true;
    if (!standalone) return null;

    const singleOutlineBinding = hasSingleOutlineBindingInRange(sym, outline);
    if (!singleOutlineBinding) return null;

    let hasAnyChangedRow = false;
    let allRowsChanged = true;
    const lines: string[] = [];

    for (let line = sym.startLine; line <= sym.endLine; line++) {
      if (changedLineSet.has(line)) {
        hasAnyChangedRow = true;
      } else {
        allRowsChanged = false;
      }
      const text = blobLines ? blobLines[line - 1] : diffLines.get(line);
      if (text === undefined) {
        return null;
      }
      lines.push(text);
    }

    if (!hasAnyChangedRow) {
      return null;
    }

    const tokens = lexSymbolTokens(lines.join("\n"));
    if (tokens.length === 0) return null;

    const { trimmedText, normalizedText } = normalizeSymbolText(
      lines,
      sym.startLine,
      sym.modifiers,
    );
    if (normalizedText.length === 0) return null;

    const lineSpan = sym.endLine - sym.startLine + 1;
    const aboveFloor = lineSpan >= SYMBOL_MOVE_MIN_LINES && tokens.length >= SYMBOL_MOVE_MIN_TOKENS;
    const moduleScope = sym.moduleScope ?? symPath.length === 1;
    const uniqueInContainer = isUniqueInOutlineContainer(sym, outline);
    const qualifiedName = formatSymbolPath(symPath);
    const identityKey = `${sym.kind}\0${qualifiedName}`;

    const tokenCounts = new Map<string, number>();
    for (const tok of tokens) {
      tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1);
    }

    const hunkIds = new Set<number>();
    for (const h of hunks) {
      const hStart = side === "LEFT" ? h.oldStart : h.newStart;
      const hEnd = side === "LEFT" ? h.oldEnd : h.newEnd;
      if (sym.startLine <= hEnd && hStart <= sym.endLine) {
        hunkIds.add(h.hunkId);
      }
    }

    return {
      id: nextCandidateId++,
      side,
      fileId,
      path,
      symbol: sym,
      depth: symPath.length,
      qualifiedName,
      identityKey,
      lines,
      trimmedText,
      normalizedText,
      tokens,
      tokenKey: tokens.join("\0"),
      tokenCounts,
      aboveFloor,
      standalone,
      moduleScope,
      uniqueInContainer,
      singleOutlineBinding,
      containerWhollyChanged,
      allRowsChanged,
      hunkIds,
    };
  };

  for (const fc of fileChanges) {
    if (!options.checkWallClock()) {
      curtailed = true;
      return {
        moves,
        identicalSymbolMoves,
        deferredMoves,
        claimedOld,
        claimedNew,
        curtailed,
      };
    }
    const { oldOutline, newOutline, oldLines, newLines } = resolveFileOutlines(fc.file, outlines);
    if (!oldOutline && !newOutline) continue;

    // A LEFT symbol is a candidate when it has NO corresponding RIGHT symbol in the same file
    // per `correspond()`, and symmetrically a RIGHT symbol with no LEFT counterpart in its file.
    // Identity counts come from ALL removed and added symbols before any filtering.
    const corr = correspond(oldOutline, newOutline);

    for (const item of corr.removed) {
      const identityKey = `${item.symbol.kind}\0${formatSymbolPath(item.path)}`;
      removedIdentityCounts.set(identityKey, (removedIdentityCounts.get(identityKey) ?? 0) + 1);
    }

    for (const item of corr.added) {
      const identityKey = `${item.symbol.kind}\0${formatSymbolPath(item.path)}`;
      addedIdentityCounts.set(identityKey, (addedIdentityCounts.get(identityKey) ?? 0) + 1);
    }

    if (corr.removed.length > 0 && fc.removedLines.size > 0) {
      const whollyChangedContainers: Array<[number, number]> = [];
      for (const item of corr.removed) {
        if (
          item.symbol.children.length > 0 &&
          isWholeSymbolRangeChanged(item.symbol, fc.removedLines)
        ) {
          whollyChangedContainers.push([item.symbol.startLine, item.symbol.endLine]);
        }
        const containerWhollyChanged =
          item.path.length >= 2 &&
          whollyChangedContainers.some(
            ([start, end]) => start <= item.symbol.startLine && item.symbol.endLine <= end,
          );
        const cand = buildCandidate(
          item.symbol,
          item.path,
          oldOutline,
          "LEFT",
          fc.fileId,
          fc.sourcePath,
          fc.removedLines,
          fc.oldDiffLines,
          oldLines,
          fc.hunks,
          containerWhollyChanged,
        );
        if (cand) allCandidatesLeft.push(cand);
      }
    }

    if (corr.added.length > 0 && fc.addedLines.size > 0) {
      const whollyChangedContainers: Array<[number, number]> = [];
      for (const item of corr.added) {
        if (
          item.symbol.children.length > 0 &&
          isWholeSymbolRangeChanged(item.symbol, fc.addedLines)
        ) {
          whollyChangedContainers.push([item.symbol.startLine, item.symbol.endLine]);
        }
        const containerWhollyChanged =
          item.path.length >= 2 &&
          whollyChangedContainers.some(
            ([start, end]) => start <= item.symbol.startLine && item.symbol.endLine <= end,
          );
        const cand = buildCandidate(
          item.symbol,
          item.path,
          newOutline,
          "RIGHT",
          fc.fileId,
          fc.targetPath,
          fc.addedLines,
          fc.newDiffLines,
          newLines,
          fc.hunks,
          containerWhollyChanged,
        );
        if (cand) allCandidatesRight.push(cand);
      }
    }
  }

  const leftCandidates = allCandidatesLeft.filter((c) => c.aboveFloor);
  const rightCandidates = allCandidatesRight.filter((c) => c.aboveFloor);
  const usedLeft = new Set<number>();
  const usedRight = new Set<number>();

  if (leftCandidates.length > 0 && rightCandidates.length > 0) {
    // 1. O(L + R) exact token-sequence matching via raw tokenKey index (Rule A)
    const rightByTokenKey = new Map<string, SymbolCandidate[]>();
    for (const right of rightCandidates) {
      let list = rightByTokenKey.get(right.tokenKey);
      if (!list) {
        list = [];
        rightByTokenKey.set(right.tokenKey, list);
      }
      list.push(right);
    }

    const exactMatches: SymbolCandidateMatch[] = [];
    for (const left of leftCandidates) {
      const matchingRights = rightByTokenKey.get(left.tokenKey);
      if (!matchingRights) continue;
      for (const right of matchingRights) {
        const inPlace = overlapsSameFileHunk(left, right);
        const exactLines =
          left.lines.length === right.lines.length &&
          left.lines.every((line, idx) => line === right.lines[idx]);
        exactMatches.push({
          left,
          right,
          exactTokens: true,
          exactLines,
          inPlace,
          similarity: 1,
          nameEqual: left.symbol.name === right.symbol.name,
          qualifiedNameEqual: left.qualifiedName === right.qualifiedName,
          kindEqual: left.symbol.kind === right.symbol.kind,
        });
      }
    }

    exactMatches.sort(compareCandidateMatches);

    const paired: SymbolCandidateMatch[] = [];

    for (const m of exactMatches) {
      if (usedLeft.has(m.left.id) || usedRight.has(m.right.id)) continue;
      usedLeft.add(m.left.id);
      usedRight.add(m.right.id);
      if (!m.inPlace) {
        paired.push(m);
      }
    }

    // 2. Fuzzy token similarity matching ONLY for above-floor symbols without an exact partner,
    // bucketed by token count so pairs whose lengths cannot reach 0.85 are never visited.
    const unmatchedLeft = leftCandidates.filter((l) => !usedLeft.has(l.id));
    const unmatchedRight = rightCandidates.filter((r) => !usedRight.has(r.id));

    if (unmatchedLeft.length > 0 && unmatchedRight.length > 0) {
      const rightByTokenCount = new Map<number, SymbolCandidate[]>();
      for (const right of unmatchedRight) {
        const len = right.tokens.length;
        let bucket = rightByTokenCount.get(len);
        if (!bucket) {
          bucket = [];
          rightByTokenCount.set(len, bucket);
        }
        bucket.push(right);
      }

      let prepassLcsEvaluations = 0;
      const fuzzyMatches: SymbolCandidateMatch[] = [];
      const ratio = SYMBOL_MOVE_MIN_SIMILARITY / (2 - SYMBOL_MOVE_MIN_SIMILARITY);

      fuzzyLoop: for (const left of unmatchedLeft) {
        if (!options.checkWallClock()) {
          curtailed = true;
          break fuzzyLoop;
        }
        const leftLen = left.tokens.length;
        const minRightLen = Math.ceil(leftLen * ratio);
        const maxRightLen = Math.floor(leftLen / ratio);

        for (let len = minRightLen; len <= maxRightLen; len++) {
          const bucket = rightByTokenCount.get(len);
          if (!bucket) continue;
          for (const right of bucket) {
            if (prepassLcsEvaluations >= MAX_PREPASS_LCS_EVALUATIONS) {
              curtailed = true;
              break fuzzyLoop;
            }
            if (!options.checkWallClock()) {
              curtailed = true;
              break fuzzyLoop;
            }
            const inPlace = overlapsSameFileHunk(left, right);

            let sharedTokens = 0;
            for (const [tok, countL] of left.tokenCounts) {
              const countR = right.tokenCounts.get(tok);
              if (countR !== undefined) {
                sharedTokens += countL <= countR ? countL : countR;
              }
            }
            if ((2 * sharedTokens) / (leftLen + len) < SYMBOL_MOVE_MIN_SIMILARITY) {
              continue;
            }

            const similarity = computeTokenSimilarity(
              left.tokens,
              right.tokens,
              SYMBOL_MOVE_MIN_SIMILARITY,
              () => {
                prepassLcsEvaluations++;
              },
            );
            if (similarity < SYMBOL_MOVE_MIN_SIMILARITY) {
              continue;
            }

            // False-move guard: when a non-in-place pair would carry renamed AND signature AND body
            // all at once, require token similarity >= 0.95 (or an equal header, in which case
            // "signature" is not in changes).
            if (!inPlace && similarity < SYMBOL_MOVE_ALL_CHANGED_MIN_SIMILARITY) {
              const changes = classifySymbolChanges(left, right, false);
              if (
                changes.includes("renamed") &&
                changes.includes("signature") &&
                changes.includes("body")
              ) {
                continue;
              }
            }

            fuzzyMatches.push({
              left,
              right,
              exactTokens: false,
              exactLines: false,
              inPlace,
              similarity,
              nameEqual: left.symbol.name === right.symbol.name,
              qualifiedNameEqual: left.qualifiedName === right.qualifiedName,
              kindEqual: left.symbol.kind === right.symbol.kind,
            });
          }
        }
      }

      if (fuzzyMatches.length > 0) {
        fuzzyMatches.sort(compareCandidateMatches);
        for (const m of fuzzyMatches) {
          if (usedLeft.has(m.left.id) || usedRight.has(m.right.id)) continue;
          usedLeft.add(m.left.id);
          usedRight.add(m.right.id);
          if (!m.inPlace) {
            paired.push(m);
          }
        }
      }
    }

    if (paired.length > 0) {
      // Outermost symbols first so nested symbols moved with their parent are subsumed
      paired.sort((a, b) => {
        const spanA =
          a.left.symbol.endLine -
          a.left.symbol.startLine +
          (a.right.symbol.endLine - a.right.symbol.startLine);
        const spanB =
          b.left.symbol.endLine -
          b.left.symbol.startLine +
          (b.right.symbol.endLine - b.right.symbol.startLine);
        if (spanB !== spanA) return spanB - spanA;
        const depthDiff = a.left.depth + a.right.depth - (b.left.depth + b.right.depth);
        if (depthDiff !== 0) return depthDiff;
        if (b.similarity !== a.similarity) return b.similarity - a.similarity;
        const srcPathCmp = a.left.path.localeCompare(b.left.path);
        if (srcPathCmp !== 0) return srcPathCmp;
        return a.left.symbol.startLine - b.left.symbol.startLine;
      });

      for (const match of paired) {
        const { left, right } = match;
        const oldAccepted = acceptedOldRanges.get(left.fileId);
        const newAccepted = acceptedNewRanges.get(right.fileId);

        let overlapsAccepted = false;
        if (oldAccepted) {
          for (let line = left.symbol.startLine; line <= left.symbol.endLine; line++) {
            if (oldAccepted.has(line)) {
              overlapsAccepted = true;
              break;
            }
          }
        }
        if (!overlapsAccepted && newAccepted) {
          for (let line = right.symbol.startLine; line <= right.symbol.endLine; line++) {
            if (newAccepted.has(line)) {
              overlapsAccepted = true;
              break;
            }
          }
        }
        if (overlapsAccepted) {
          continue;
        }

        let targetOldAccepted = oldAccepted;
        if (!targetOldAccepted) {
          targetOldAccepted = new Set<number>();
          acceptedOldRanges.set(left.fileId, targetOldAccepted);
        }
        for (let line = left.symbol.startLine; line <= left.symbol.endLine; line++) {
          targetOldAccepted.add(line);
        }

        let targetNewAccepted = newAccepted;
        if (!targetNewAccepted) {
          targetNewAccepted = new Set<number>();
          acceptedNewRanges.set(right.fileId, targetNewAccepted);
        }
        for (let line = right.symbol.startLine; line <= right.symbol.endLine; line++) {
          targetNewAccepted.add(line);
        }

        const source: MoveLocation = {
          path: left.path,
          startLine: left.symbol.startLine,
          endLine: left.symbol.endLine,
        };
        const target: MoveLocation = {
          path: right.path,
          startLine: right.symbol.startLine,
          endLine: right.symbol.endLine,
        };

        const isExactLines = match.exactLines;
        const changes = classifySymbolChanges(left, right, isExactLines);

        const symbol: CodeMoveSymbol = {
          kind: right.symbol.kind,
          oldName: left.qualifiedName,
          newName: right.qualifiedName,
          changes,
        };

        const hasContextRows = !left.allRowsChanged || !right.allRowsChanged;

        // Byte-identical symbol pairs without interleaved context rows fall through to Pass 1
        // unchanged so block moves, fan-in consolidations, and fan-out copy groups are preserved;
        // if Pass 1 emits a non-group move with this exact source and target range, `symbol` is
        // attached afterwards. Unique-identity exact symbol pairs also go to `deferredMoves` so
        // they are emitted if Pass 1/2/3 leaves their lines unclaimed.
        if (isExactLines && !hasContextRows) {
          identicalSymbolMoves.push({ source, target, symbol });
          if (canPairByIdentity(left, right, removedIdentityCounts, addedIdentityCounts)) {
            deferredMoves.push({
              leftFileId: left.fileId,
              rightFileId: right.fileId,
              move: {
                id: options.computeMoveId(source, target),
                source,
                target,
                kind: "exact",
                symbol,
              },
            });
          }
          continue;
        }

        if (moves.length >= options.maxMoves) {
          curtailed = true;
          break;
        }

        let targetOldClaimed = claimedOld.get(left.fileId);
        if (!targetOldClaimed) {
          targetOldClaimed = new Set<number>();
          claimedOld.set(left.fileId, targetOldClaimed);
        }
        for (let line = left.symbol.startLine; line <= left.symbol.endLine; line++) {
          targetOldClaimed.add(line);
        }

        let targetNewClaimed = claimedNew.get(right.fileId);
        if (!targetNewClaimed) {
          targetNewClaimed = new Set<number>();
          claimedNew.set(right.fileId, targetNewClaimed);
        }
        for (let line = right.symbol.startLine; line <= right.symbol.endLine; line++) {
          targetNewClaimed.add(line);
        }

        moves.push({
          id: options.computeMoveId(source, target),
          source,
          target,
          kind: isExactLines ? "exact" : "edited",
          symbol,
        });
      }
    }
  }

  // Rule B & D: Below-floor (or floor-crossing) identity pairs are evaluated here and
  // deferred until after Pass 1/2/3 so multi-line block moves take precedence.
  const rightByIdentity = new Map<string, SymbolCandidate[]>();
  for (const right of allCandidatesRight) {
    if (usedRight.has(right.id)) continue;
    if (
      isRangeAccepted(acceptedNewRanges, right.fileId, right.symbol.startLine, right.symbol.endLine)
    ) {
      continue;
    }
    let list = rightByIdentity.get(right.identityKey);
    if (!list) {
      list = [];
      rightByIdentity.set(right.identityKey, list);
    }
    list.push(right);
  }

  for (const left of allCandidatesLeft) {
    if (usedLeft.has(left.id)) continue;
    if (
      isRangeAccepted(acceptedOldRanges, left.fileId, left.symbol.startLine, left.symbol.endLine)
    ) {
      continue;
    }
    const matchingRights = rightByIdentity.get(left.identityKey);
    if (!matchingRights || matchingRights.length !== 1) continue;
    const right = matchingRights[0]!;
    if (left.aboveFloor && right.aboveFloor) continue;
    if (!canPairBelowFloorByIdentity(left, right, removedIdentityCounts, addedIdentityCounts)) {
      continue;
    }

    const exactLines =
      left.lines.length === right.lines.length &&
      left.lines.every((line, idx) => line === right.lines[idx]);
    const changes: CodeMoveSymbolChange[] = exactLines
      ? []
      : left.trimmedText === right.trimmedText
        ? ["reindented"]
        : ["signature"];

    const source: MoveLocation = {
      path: left.path,
      startLine: left.symbol.startLine,
      endLine: left.symbol.endLine,
    };
    const target: MoveLocation = {
      path: right.path,
      startLine: right.symbol.startLine,
      endLine: right.symbol.endLine,
    };

    deferredMoves.push({
      leftFileId: left.fileId,
      rightFileId: right.fileId,
      move: {
        id: options.computeMoveId(source, target),
        source,
        target,
        kind: exactLines ? "exact" : "edited",
        symbol: {
          kind: right.symbol.kind,
          oldName: left.qualifiedName,
          newName: right.qualifiedName,
          changes,
        },
      },
    });
  }

  return {
    moves,
    identicalSymbolMoves,
    deferredMoves,
    claimedOld,
    claimedNew,
    curtailed,
  };
}
