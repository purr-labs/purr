import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Language,
  Parser,
  Query,
  type Node,
  type ParseCallback,
  type Point,
  type QueryMatch,
  type Range,
  type Tree,
} from "web-tree-sitter";

import type { CodeBlock, LineRun, OutlineSymbol } from "@purr/api-types";
import {
  escapeHtml,
  hasColorCandidate,
  languageForFence,
  scanLineColors,
  swatchSpanHtml,
  type ColorMatch,
  type RoleClass,
} from "@purr/highlight";

import { extractBlocks, isTooDeep } from "../blocks/extract.ts";
import { blockGrammarFor } from "../blocks/grammars.ts";
import { blockQueryForGrammar } from "../blocks/queries.ts";
import { classifyFormattingRuns, formattingGrammarForLanguage } from "./formatting.ts";
import { extractOutline, type OutlineWithBindings } from "../symbols/extract.ts";
import {
  findFunctionParameters,
  findValueType,
  findFunctionReturns,
  findFieldType,
  findFileClasses,
  findVerifiedCallSites,
  sliceFlowInAst,
  type HighlightFlowEngineQuery,
  type HighlightFlowEngineResult,
} from "../symbols/flow.ts";
import { referencesIn } from "../symbols/references.ts";
import { flowTreeFor } from "../symbols/flowTrees/index.ts";
import { outlineQueryForGrammar } from "../symbols/queries.ts";
import {
  buildScopeTree,
  localsQueryForGrammar,
  proveModuleBinding,
  proveModuleExport,
  resolveAstTokenOnly,
  resolveAt,
  SCOPE_GRAMMAR_TABLES,
  scopeGrammarForLanguage,
  type ScopeGrammarId,
  type ScopeResolveQuery,
  type ScopeResolveResult,
  type ScopeTree,
} from "../symbols/scopes.ts";
import {
  grammarForLanguage,
  MAX_HIGHLIGHT_CHARS,
  MAX_HIGHLIGHT_LINE,
  resolveCapturePolicy,
  type GrammarId,
} from "./policy.ts";

/**
 * Markdown documents larger than this threshold skip `markdown_inline`
 * injections: block structure (headings, lists, quotes, fenced code) keeps its
 * colour while inline emphasis and links stay plain text (§4.4).
 */
export const MARKDOWN_INLINE_MAX_CHARS = 256 * 1024;

/** UTF-16 code units returned per parse callback read. */
const PARSE_CHUNK_CHARS = 32768;

/**
 * How long the blocks query may match, in milliseconds: many times what the slowest real files take,
 * which is a quarter of a second for 1 MB, so that a slow and busy machine finishes them too. It is for
 * a pattern whose time grows much faster than the file, which would hold the worker for hours. Only
 * matching is limited, not parsing before it or making blocks of the matches after it, and the clock is
 * looked at now and then, so the stop can come about a second late.
 */
const BLOCKS_MATCH_MS = 5_000;

const WARMUP_LINE =
  'export const warm = (a: number, b?: string): string => { if (a > 0) return `${b ?? "x"}`; return ""; }; // comment';
const WARMUP_LINES: readonly string[] = Array.from({ length: 40 }, () => WARMUP_LINE);
const WARMUP_CODE = WARMUP_LINES.join("\n");

export type { HighlightFlowEngineQuery, HighlightFlowEngineResult };

export interface EngineOptions {
  grammarsDir: string;
  runtimeWasm?: string;
  outlineQueries?: Partial<Record<GrammarId, string>>;
  /** The clock for `BLOCKS_MATCH_MS`, in milliseconds. */
  now?: () => number;
}

export interface HighlightEngine {
  highlightLines(text: string, language: string | null): Promise<string[] | null>;
  highlightAndOutline(
    text: string,
    language: string | null,
    onLines: (lines: string[] | null) => void | Promise<void>,
  ): Promise<OutlineWithBindings | null>;
  extractOutline(text: string, language: string | null): Promise<OutlineWithBindings | null>;
  extractBlocks(text: string, language: string | null): Promise<CodeBlock[] | null>;
  resolve(
    text: string,
    language: string | null,
    line: number,
    column: number,
    query?: ScopeResolveQuery,
  ): Promise<ScopeResolveResult | null>;
  flow?(
    text: string,
    language: string | null,
    query: HighlightFlowEngineQuery,
  ): Promise<HighlightFlowEngineResult | null>;
  classifyFormatting?(
    oldText: string,
    newText: string,
    language: string | null,
    runs: readonly LineRun[],
  ): Promise<LineRun[] | null>;
  loadedGrammars(): GrammarId[];
  warmGrammars(ids: readonly GrammarId[]): Promise<void>;
}

export interface HighlightSpan {
  start: number;
  end: number;
  length: number;
  cls: RoleClass | null;
  index: number;
  injected?: boolean;
  /**
   * True when this span resets host styling over an injected range: clears host
   * captures on that range without competing against injected captures by node
   * length.
   */
  reset?: boolean;
}

interface LoadedGrammar {
  id: GrammarId;
  lang: Language;
  query: Query;
  injectionsQuery?: Query;
  outlineQuery?: Query | null;
  localsQuery?: Query | null;
  blocksQuery?: Query;
}

const createParseCallback =
  (code: string): ParseCallback =>
  (index) => {
    if (index >= code.length) return undefined;
    let end = Math.min(code.length, index + PARSE_CHUNK_CHARS);
    if (end < code.length) {
      const unit = code.charCodeAt(end - 1);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        end += 1;
      }
    }
    return code.slice(index, end);
  };

const resolveInjectedGrammarId = (rawLang: string): GrammarId | null => {
  const normalized = rawLang.trim().toLowerCase();
  if (normalized === "markdown_inline") return "markdown_inline";
  return grammarForLanguage(languageForFence(normalized) ?? normalized);
};

/**
 * Encodes a non-reset span's precedence into a single float64 integer key so
 * heap comparisons are a single numeric `<` check (§2.2):
 * 1. Narrowest node (shortest original length) wins.
 * 2. On equal width, injected captures beat host captures.
 * 3. On equal layer, a styled capture beats an unstyled one.
 * 4. On equal styledness, the later pattern/capture wins.
 */
const PRIO_INDEX_STRIDE = 0x100000;

const spanPriority = (sp: HighlightSpan): number =>
  (sp.length * 4 + (sp.injected ? 0 : 2) + (sp.cls ? 0 : 1)) * PRIO_INDEX_STRIDE - sp.index;

interface PriorityHeap {
  spans: HighlightSpan[];
  prios: number[];
}

const heapPush = (heap: PriorityHeap, sp: HighlightSpan, prio: number): void => {
  const { spans, prios } = heap;
  let idx = spans.length;
  spans.push(sp);
  prios.push(prio);
  while (idx > 0) {
    const parent = (idx - 1) >> 1;
    const parentPrio = prios[parent]!;
    if (prio >= parentPrio) break;
    spans[idx] = spans[parent]!;
    prios[idx] = parentPrio;
    idx = parent;
  }
  spans[idx] = sp;
  prios[idx] = prio;
};

const heapPop = (heap: PriorityHeap): void => {
  const { spans, prios } = heap;
  const lastSpan = spans.pop();
  const lastPrio = prios.pop();
  const len = spans.length;
  if (len === 0 || !lastSpan || lastPrio === undefined) return;
  let idx = 0;
  while (true) {
    const left = (idx << 1) + 1;
    if (left >= len) break;
    const right = left + 1;
    const leftPrio = prios[left]!;
    let bestChild = left;
    let childPrio = leftPrio;
    if (right < len) {
      const rightPrio = prios[right]!;
      if (rightPrio < leftPrio) {
        bestChild = right;
        childPrio = rightPrio;
      }
    }
    if (childPrio >= lastPrio) break;
    spans[idx] = spans[bestChild]!;
    prios[idx] = childPrio;
    idx = bestChild;
  }
  spans[idx] = lastSpan;
  prios[idx] = lastPrio;
};

const numHeapPush = (heap: number[], value: number): void => {
  let idx = heap.length;
  heap.push(value);
  while (idx > 0) {
    const parent = (idx - 1) >> 1;
    const parentVal = heap[parent]!;
    if (value >= parentVal) break;
    heap[idx] = parentVal;
    idx = parent;
  }
  heap[idx] = value;
};

const numHeapPop = (heap: number[]): void => {
  const last = heap.pop();
  const len = heap.length;
  if (len === 0 || last === undefined) return;
  let idx = 0;
  while (true) {
    const left = (idx << 1) + 1;
    if (left >= len) break;
    const right = left + 1;
    const bestChild = right < len && heap[right]! < heap[left]! ? right : left;
    const childVal = heap[bestChild]!;
    if (childVal >= last) break;
    heap[idx] = childVal;
    idx = bestChild;
  }
  heap[idx] = last;
};

const EMPTY_COLOR_MATCHES: readonly ColorMatch[] = [];
const HASH_HEX_CANDIDATE_RE = /#[0-9a-fA-F]{3,}/g;

type HashAstKind = "exclude" | "css-color" | "allow";

const isCssGrammar = (id: GrammarId): boolean => id === "css" || id === "scss";

const isMarkupOrConfigGrammar = (id: GrammarId): boolean => {
  switch (id) {
    case "html":
    case "xml":
    case "json":
    case "yaml":
    case "toml":
    case "ini":
    case "bash":
    case "dockerfile":
    case "make":
    case "markdown":
    case "markdown_inline":
      return true;
    default:
      return false;
  }
};
const COMMENT_NODE_RE = /comment/i;
const STRING_OR_TEXT_NODE_RE = /string|str_|literal|jsx_text/i;

const findCommentAncestor = (node: Node): Node | null => {
  let cur: Node | null = node;
  for (let depth = 0; cur && depth < 3; depth++) {
    if (COMMENT_NODE_RE.test(cur.type)) return cur;
    cur = cur.parent;
  }
  return null;
};

const HREF_ATTR_NAME_RE = /^(?:xlink:)?href$|^xlinkHref$/i;

const isHrefAttributeAncestor = (node: Node): boolean => {
  let cur: Node | null = node;
  for (let depth = 0; cur && depth < 4; depth++) {
    const t = cur.type;
    if (t === "attribute" || t === "Attribute" || t === "jsx_attribute") {
      const attrName = cur.namedChild(0)?.text;
      if (attrName !== undefined && HREF_ATTR_NAME_RE.test(attrName)) return true;
    }
    cur = cur.parent;
  }
  return false;
};

const hasStringOrTextAncestor = (node: Node): boolean => {
  let cur: Node | null = node;
  for (let depth = 0; cur && depth < 4; depth++) {
    if (STRING_OR_TEXT_NODE_RE.test(cur.type)) return true;
    cur = cur.parent;
  }
  return false;
};

const pointInRanges = (row: number, column: number, ranges: readonly Range[]): boolean => {
  for (const r of ranges) {
    const afterStart =
      row > r.startPosition.row ||
      (row === r.startPosition.row && column >= r.startPosition.column);
    if (!afterStart) continue;
    const beforeEnd =
      row < r.endPosition.row || (row === r.endPosition.row && column < r.endPosition.column);
    if (beforeEnd) return true;
  }
  return false;
};

const collectHashCandidateCols = (rawLines: readonly string[]): Map<number, number[]> | null => {
  let byRow: Map<number, number[]> | null = null;
  for (let r = 0; r < rawLines.length; r++) {
    const line = rawLines[r]!;
    if (line.length < 4 || !line.includes("#")) continue;
    HASH_HEX_CANDIDATE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = HASH_HEX_CANDIDATE_RE.exec(line)) !== null) {
      byRow ??= new Map();
      let list = byRow.get(r);
      if (!list) {
        list = [];
        byRow.set(r, list);
      }
      list.push(m.index);
    }
  }
  return byRow;
};

const classifyHashAt = (
  rootNode: Node,
  grammarId: GrammarId,
  row: number,
  hashCol: number,
  lineText: string,
): HashAstKind => {
  const node = rootNode.descendantForPosition(
    { row, column: hashCol },
    { row, column: hashCol + 1 },
  );
  if (!node) return "exclude";

  const commentNode = findCommentAncestor(node);
  if (commentNode) {
    return commentNode.startPosition.row === row && commentNode.startPosition.column === hashCol
      ? "exclude"
      : "allow";
  }

  const type = node.type;
  const parentType = node.parent?.type;

  // Stylesheets (`css`, `scss`): positively allow `(color_value)` (including
  // 3-digit `#123`) and strings; exclude selectors (`#bed {`, `#cab:hover`).
  if (isCssGrammar(grammarId)) {
    if (type === "color_value" || parentType === "color_value") return "css-color";
    if (hasStringOrTextAncestor(node)) return "allow";
    return "exclude";
  }

  // Markup, config, shell, and Markdown: allow attribute values, scalars, text,
  // and env assignments while excluding Bash `${#var}` length expansions and
  // HTML/XML/SVG `href` / `xlink:href` fragment targets.
  if (isMarkupOrConfigGrammar(grammarId)) {
    if (grammarId === "bash" && parentType === "expansion") return "exclude";
    if ((grammarId === "html" || grammarId === "xml") && isHrefAttributeAncestor(node)) {
      return "exclude";
    }
    return "allow";
  }

  // Programming languages: allow `#hex` exclusively inside string/template/JSX-text
  // literals (plus quoted strings inside C/C++ `#define` values), excluding JSX
  // `href` / `xlinkHref` fragment attributes and bare code tokens (`#fade`, SQL
  // `#temp`, Rust macro tokens, C `#param` stringification).
  if (hasStringOrTextAncestor(node)) {
    if ((grammarId === "tsx" || grammarId === "javascript") && isHrefAttributeAncestor(node)) {
      return "exclude";
    }
    return "allow";
  }
  if (
    (grammarId === "c" || grammarId === "cpp") &&
    type === "preproc_arg" &&
    parentType === "preproc_def" &&
    hashCol > 0 &&
    (lineText[hashCol - 1] === '"' || lineText[hashCol - 1] === "'")
  ) {
    return "allow";
  }

  return "exclude";
};

const lineSwatchesFor = (
  lineText: string,
  rowHashKinds: ReadonlyMap<number, "exclude" | "css-color"> | undefined,
): readonly ColorMatch[] => {
  if (!hasColorCandidate(lineText)) return EMPTY_COLOR_MATCHES;
  if (!rowHashKinds || rowHashKinds.size === 0) {
    return scanLineColors(lineText);
  }
  let excludedHashCols: Set<number> | undefined;
  let cssColorCols: Set<number> | undefined;
  for (const [col, kind] of rowHashKinds) {
    if (kind === "exclude") {
      excludedHashCols ??= new Set();
      excludedHashCols.add(col);
    } else {
      cssColorCols ??= new Set();
      cssColorCols.add(col);
    }
  }
  return scanLineColors(lineText, { excludedHashCols, cssColorCols });
};

/**
 * Resolves overlapping spans on a single line into flat `<span>` markup with
 * adjacent same-role spans merged, via an $O(N \log N)$ sweep over sorted
 * boundary coordinates.
 */
export const renderLine = (
  lineText: string,
  spans: readonly HighlightSpan[],
  swatches: readonly ColorMatch[] = EMPTY_COLOR_MATCHES,
): string => {
  const lineLen = lineText.length;
  if (lineLen === 0) return "";
  const spanCount = spans.length;
  const swatchCount = swatches.length;
  if (spanCount === 0) {
    if (swatchCount === 0) return escapeHtml(lineText);
    let out = "";
    let cursor = 0;
    for (let i = 0; i < swatchCount; i++) {
      const sw = swatches[i]!;
      if (sw.insertAt > cursor) {
        out += escapeHtml(lineText.slice(cursor, sw.insertAt));
        cursor = sw.insertAt;
      }
      out += swatchSpanHtml(sw.cssHex);
    }
    if (cursor < lineLen) {
      out += escapeHtml(lineText.slice(cursor));
    }
    return out;
  }

  const rawPoints = new Int32Array(spanCount * 2 + swatchCount + 2);
  let rawLen = 0;
  rawPoints[rawLen++] = 0;
  rawPoints[rawLen++] = lineLen;

  let alreadySorted = true;
  let hasResets = false;
  let prevStart = -Infinity;
  for (let i = 0; i < spanCount; i++) {
    const sp = spans[i]!;
    const s = sp.start;
    const e = sp.end;
    if (s < prevStart) alreadySorted = false;
    prevStart = s;
    if (sp.reset) hasResets = true;
    if (s > 0 && s < lineLen) rawPoints[rawLen++] = s;
    if (e > 0 && e < lineLen) rawPoints[rawLen++] = e;
  }
  for (let i = 0; i < swatchCount; i++) {
    const pos = swatches[i]!.insertAt;
    if (pos > 0 && pos < lineLen) rawPoints[rawLen++] = pos;
  }

  const pointsSlice = rawPoints.subarray(0, rawLen);
  pointsSlice.sort();

  const sortedSpans = alreadySorted ? spans : spans.toSorted((a, b) => a.start - b.start);

  const allHeap: PriorityHeap = { spans: [], prios: [] };
  const injectedHeap: PriorityHeap = { spans: [], prios: [] };
  const resetEnds: number[] = [];
  let spanCursor = 0;
  let swatchCursor = 0;
  let html = "";
  let openCls: RoleClass | null = null;
  let runStart = 0;
  let p1 = pointsSlice[0]!;

  for (let i = 1; i < rawLen; i++) {
    const p2 = pointsSlice[i]!;
    if (p2 <= p1) continue;

    while (spanCursor < spanCount) {
      const sp = sortedSpans[spanCursor]!;
      if (sp.start > p1) break;
      spanCursor++;
      if (sp.end >= p2) {
        if (sp.reset) {
          numHeapPush(resetEnds, sp.end);
        } else {
          const prio = spanPriority(sp);
          heapPush(allHeap, sp, prio);
          if (hasResets && sp.injected) {
            heapPush(injectedHeap, sp, prio);
          }
        }
      }
    }

    if (hasResets) {
      while (resetEnds.length > 0 && resetEnds[0]! < p2) {
        numHeapPop(resetEnds);
      }
      while (injectedHeap.spans.length > 0 && injectedHeap.spans[0]!.end < p2) {
        heapPop(injectedHeap);
      }
    }
    while (allHeap.spans.length > 0 && allHeap.spans[0]!.end < p2) {
      heapPop(allHeap);
    }

    const best =
      hasResets && resetEnds.length > 0
        ? (injectedHeap.spans[0] ?? null)
        : (allHeap.spans[0] ?? null);
    const activeCls = best?.cls ?? null;

    if (swatchCursor < swatchCount && swatches[swatchCursor]!.insertAt === p1) {
      if (p1 > runStart) {
        html += escapeHtml(lineText.slice(runStart, p1));
      }
      if (openCls) {
        html += "</span>";
        openCls = null;
      }
      while (swatchCursor < swatchCount && swatches[swatchCursor]!.insertAt === p1) {
        html += swatchSpanHtml(swatches[swatchCursor]!.cssHex);
        swatchCursor++;
      }
      if (activeCls) {
        html += `<span class="${activeCls}">`;
        openCls = activeCls;
      }
      runStart = p1;
    } else if (activeCls !== openCls) {
      if (p1 > runStart) {
        html += escapeHtml(lineText.slice(runStart, p1));
      }
      if (openCls) html += "</span>";
      if (activeCls) html += `<span class="${activeCls}">`;
      openCls = activeCls;
      runStart = p1;
    }
    p1 = p2;
  }

  if (lineLen > runStart) {
    html += escapeHtml(lineText.slice(runStart, lineLen));
  }
  if (openCls) html += "</span>";
  return html;
};

export interface SpanCollector {
  readonly lineSpans: HighlightSpan[][];
  pushSpan: (
    startPos: Point,
    endPos: Point,
    origLength: number,
    cls: RoleClass | null,
    injected: boolean,
    reset?: boolean,
  ) => void;
  applyCapture: (
    name: string,
    node: Node,
    grammarId: GrammarId,
    includedRanges?: readonly Range[],
  ) => void;
  resetParents: () => void;
}

export const createSpanCollector = (rawLines: readonly string[]): SpanCollector => {
  const lineSpans: HighlightSpan[][] = Array.from({ length: rawLines.length }, () => []);
  let nextSpanIndex = 0;
  // oxlint-disable-next-line purr/no-adhoc-state -- index: per-pass deduplication of spanned parent node ids
  const spannedParentIds = new Set<number>();

  const pushSpan = (
    startPos: Point,
    endPos: Point,
    origLength: number,
    cls: RoleClass | null,
    injected: boolean,
    reset = false,
  ): void => {
    if (origLength <= 0) return;
    const startRow = startPos.row;
    const endRow = endPos.row;
    const idx = nextSpanIndex++;

    if (startRow === endRow) {
      const rowSpans = lineSpans[startRow];
      const rawLine = rawLines[startRow];
      const lineLen = rawLine ? rawLine.length : 0;
      const s = Math.max(0, Math.min(startPos.column, lineLen));
      const e = Math.max(0, Math.min(endPos.column, lineLen));
      if (rowSpans && s < e) {
        rowSpans.push({
          start: s,
          end: e,
          length: origLength,
          cls,
          index: idx,
          injected,
          reset,
        });
      }
    } else {
      for (let r = startRow; r <= endRow && r < lineSpans.length; r++) {
        const rawLine = rawLines[r];
        const lineLen = rawLine ? rawLine.length : 0;
        const s = r === startRow ? Math.max(0, Math.min(startPos.column, lineLen)) : 0;
        const e = r === endRow ? Math.max(0, Math.min(endPos.column, lineLen)) : lineLen;
        const rowSpans = lineSpans[r];
        if (rowSpans && s < e) {
          rowSpans.push({
            start: s,
            end: e,
            length: origLength,
            cls,
            index: idx,
            injected,
            reset,
          });
        }
      }
    }
  };

  const pushHostNode = (node: Node, cls: RoleClass | null): void => {
    const origLength = node.endIndex - node.startIndex;
    pushSpan(node.startPosition, node.endPosition, origLength, cls, false, false);
  };

  /**
   * Clips an injected capture node to the injection's `includedRanges`, so a
   * capture crossing a gap between combined ranges (e.g. `${name}` in a TS
   * `html` template or `<?php ... ?>` inside an HTML attribute) never styles
   * the gap between ranges.
   */
  const pushInjectedNode = (
    node: Node,
    cls: RoleClass | null,
    includedRanges: readonly Range[],
  ): void => {
    const nodeStart = node.startIndex;
    const nodeEnd = node.endIndex;
    const origLength = nodeEnd - nodeStart;
    if (origLength <= 0) return;
    const nodeStartPos = node.startPosition;
    const nodeEndPos = node.endPosition;

    let lo = 0;
    let hi = includedRanges.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (includedRanges[mid]!.endIndex <= nodeStart) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    for (let i = lo; i < includedRanges.length; i++) {
      const r = includedRanges[i]!;
      if (r.startIndex >= nodeEnd) break;
      const startPos = nodeStart >= r.startIndex ? nodeStartPos : r.startPosition;
      const endPos = nodeEnd <= r.endIndex ? nodeEndPos : r.endPosition;
      pushSpan(startPos, endPos, origLength, cls, true, false);
    }
  };

  const applyCapture = (
    name: string,
    node: Node,
    grammarId: GrammarId,
    includedRanges?: readonly Range[],
  ): void => {
    const policy = resolveCapturePolicy(name, grammarId, node);
    if (policy.skip) return;
    if (policy.spanParent && policy.role) {
      const parent = node.parent;
      if (parent && !spannedParentIds.has(parent.id)) {
        spannedParentIds.add(parent.id);
        if (includedRanges) {
          pushInjectedNode(parent, policy.role, includedRanges);
        } else {
          pushHostNode(parent, policy.role);
        }
      }
    }
    if (includedRanges) {
      pushInjectedNode(node, policy.role, includedRanges);
    } else {
      pushHostNode(node, policy.role);
    }
  };

  return {
    lineSpans,
    pushSpan,
    applyCapture,
    resetParents: () => {
      spannedParentIds.clear();
    },
  };
};

const prepareInput = (
  text: string,
): { raw: string[]; inputLines: string[]; input: string; long: Set<number> | null } => {
  const source = text.endsWith("\n") ? text.slice(0, -1) : text;
  const raw = source.split("\n");
  let long: Set<number> | null = null;
  for (let index = 0; index < raw.length; index++) {
    if (raw[index]!.length > MAX_HIGHLIGHT_LINE) {
      long ??= new Set<number>();
      long.add(index);
    }
  }
  const inputLines = long ? raw.map((line, index) => (long.has(index) ? "" : line)) : raw;
  const input = long ? inputLines.join("\n") : source;
  return { raw, inputLines, input, long };
};

const getLocalsQuery = (grammar: LoadedGrammar, scopeId: ScopeGrammarId): Query | null => {
  if (grammar.localsQuery !== undefined) return grammar.localsQuery;
  const localsSource = localsQueryForGrammar(scopeId);
  if (!localsSource) {
    grammar.localsQuery = null;
    return null;
  }
  try {
    grammar.localsQuery = new Query(grammar.lang, localsSource);
    return grammar.localsQuery;
  } catch {
    grammar.localsQuery = null;
    return null;
  }
};

const MAX_PARSED_UNIT_CACHE = 6;

interface CachedParsedUnit {
  rawText: string;
  input: string;
  long: number[] | null;
  tree: Tree;
  scopeTreeComputed: boolean;
  scopeTree: ScopeTree | null;
  activeRefs: number;
  evicted: boolean;
}

const hashTextFnv1a = (text: string): number => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
};

const evictParsedUnit = (unit: CachedParsedUnit): void => {
  unit.evicted = true;
  if (unit.activeRefs <= 0) {
    unit.tree.delete();
  }
};

const releaseParsedUnit = (unit: CachedParsedUnit): void => {
  unit.activeRefs -= 1;
  if (unit.evicted && unit.activeRefs <= 0) {
    unit.tree.delete();
  }
};

export const createEngine = ({
  grammarsDir,
  runtimeWasm,
  outlineQueries,
  now = () => performance.now(),
}: EngineOptions): Required<HighlightEngine> => {
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: loaded tree-sitter grammars for this worker
  const loadedLanguages = new Map<GrammarId, LoadedGrammar>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: in-flight grammar load promises for this worker
  const loadingLanguages = new Map<GrammarId, Promise<LoadedGrammar>>();
  // oxlint-disable-next-line purr/no-adhoc-state -- index: bounded 6-entry per-worker LRU of parsed AST + ScopeTree for resolve/flow
  const parsedUnitCache = new Map<string, CachedParsedUnit>();
  let parserPromise: Promise<Parser> | null = null;

  const acquireParsedUnit = async (
    text: string,
    language: string,
    grammarId: GrammarId,
    hostGrammar: LoadedGrammar,
  ): Promise<CachedParsedUnit | null> => {
    const hash = hashTextFnv1a(text);
    const key = `${grammarId}\0${language}\0${text.length}\0${hash}`;
    const existing = parsedUnitCache.get(key);
    if (existing) {
      if (existing.rawText === text) {
        parsedUnitCache.delete(key);
        parsedUnitCache.set(key, existing);
        existing.activeRefs += 1;
        return existing;
      }
      parsedUnitCache.delete(key);
      evictParsedUnit(existing);
    }

    const { input, long } = prepareInput(text);
    const parser = await getParser();
    parser.setLanguage(hostGrammar.lang);
    const tree = parser.parse(createParseCallback(input));
    if (!tree) return null;

    const raceWinner = parsedUnitCache.get(key);
    if (raceWinner) {
      if (raceWinner.rawText === text) {
        tree.delete();
        parsedUnitCache.delete(key);
        parsedUnitCache.set(key, raceWinner);
        raceWinner.activeRefs += 1;
        return raceWinner;
      }
      parsedUnitCache.delete(key);
      evictParsedUnit(raceWinner);
    }

    while (parsedUnitCache.size >= MAX_PARSED_UNIT_CACHE) {
      const oldestKey = parsedUnitCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = parsedUnitCache.get(oldestKey);
      parsedUnitCache.delete(oldestKey);
      if (oldest) evictParsedUnit(oldest);
    }

    const unit: CachedParsedUnit = {
      rawText: text,
      input,
      long: long ? Array.from(long) : null,
      tree,
      scopeTreeComputed: false,
      scopeTree: null,
      activeRefs: 1,
      evicted: false,
    };
    parsedUnitCache.set(key, unit);
    return unit;
  };

  const ensureScopeTree = (
    unit: CachedParsedUnit,
    language: string,
    hostGrammar: LoadedGrammar,
  ): ScopeTree | null => {
    if (!unit.scopeTreeComputed) {
      let scopeTree: ScopeTree | null = null;
      const scopeId = scopeGrammarForLanguage(language);
      if (scopeId) {
        const localsQuery = getLocalsQuery(hostGrammar, scopeId);
        if (localsQuery) {
          const matches = localsQuery.matches(unit.tree.rootNode);
          scopeTree = buildScopeTree(unit.tree.rootNode, matches, SCOPE_GRAMMAR_TABLES[scopeId]);
        }
      }
      unit.scopeTree = scopeTree;
      unit.scopeTreeComputed = true;
    }
    return unit.scopeTree;
  };

  const getParser = (): Promise<Parser> => {
    if (!parserPromise) {
      parserPromise = (async () => {
        try {
          const wasmPath =
            runtimeWasm ??
            fileURLToPath(import.meta.resolve("web-tree-sitter/web-tree-sitter.wasm"));
          await Parser.init({ locateFile: () => wasmPath });
          return new Parser();
        } catch (err) {
          parserPromise = null;
          throw err;
        }
      })();
    }
    return parserPromise;
  };

  const loadGrammar = (id: GrammarId): Promise<LoadedGrammar> => {
    const existing = loadedLanguages.get(id);
    if (existing) return Promise.resolve(existing);
    const inflight = loadingLanguages.get(id);
    if (inflight) return inflight;

    const loadPromise = (async (): Promise<LoadedGrammar> => {
      try {
        await getParser();
        const dir = join(grammarsDir, id);
        const wasmPath = join(dir, `${id}.wasm`);
        const highlightsPath = join(dir, "highlights.scm");
        const injectionsPath = join(dir, "injections.scm");

        const [wasmBytes, highlightsSource] = await Promise.all([
          readFile(wasmPath),
          readFile(highlightsPath, "utf8"),
        ]);
        const lang = await Language.load(wasmBytes);
        const query = new Query(lang, highlightsSource);
        let injectionsQuery: Query | undefined;
        let candidate: Query | undefined;
        try {
          if (existsSync(injectionsPath)) {
            const injectionsSource = await readFile(injectionsPath, "utf8");
            candidate = new Query(lang, injectionsSource);
          }
        } catch (err) {
          query.delete();
          throw err;
        }
        if (candidate) {
          let activePatterns = 0;
          for (let p = 0; p < candidate.setProperties.length; p++) {
            const staticLang = candidate.setProperties[p]?.["injection.language"];
            if (typeof staticLang === "string" && !resolveInjectedGrammarId(staticLang)) {
              candidate.disablePattern(p);
            } else {
              activePatterns++;
            }
          }
          if (activePatterns > 0) {
            injectionsQuery = candidate;
          } else {
            candidate.delete();
          }
        }
        const loaded: LoadedGrammar = { id, lang, query, injectionsQuery };
        loadedLanguages.set(id, loaded);
        return loaded;
      } finally {
        loadingLanguages.delete(id);
      }
    })();

    loadingLanguages.set(id, loadPromise);
    return loadPromise;
  };

  const resolveOutlineSource = (id: GrammarId): string | null =>
    outlineQueries !== undefined
      ? Object.hasOwn(outlineQueries, id)
        ? (outlineQueries[id] ?? null)
        : null
      : outlineQueryForGrammar(id);

  /**
   * Lazily compiles the outline query for `grammar` on first outline extraction
   * (after highlight lines have already been posted), so highlight latency is
   * unaffected by outline query compilation and a broken outline query yields a
   * `null` outline without failing highlighting.
   */
  const getOutlineQuery = (grammar: LoadedGrammar): Query | null => {
    if (grammar.outlineQuery !== undefined) return grammar.outlineQuery;
    const outlineSource = resolveOutlineSource(grammar.id);
    if (!outlineSource) {
      grammar.outlineQuery = null;
      return null;
    }
    try {
      grammar.outlineQuery = new Query(grammar.lang, outlineSource);
      return grammar.outlineQuery;
    } catch {
      grammar.outlineQuery = null;
      return null;
    }
  };

  const extractOutlineFromRoot = (
    grammar: LoadedGrammar,
    rootNode: Node,
    hasElidedLines = false,
  ): OutlineWithBindings | null => {
    const outlineQuery = getOutlineQuery(grammar);
    if (!outlineQuery) return null;
    try {
      return extractOutline(
        outlineQuery.matches(rootNode),
        rootNode,
        grammar.id,
        hasElidedLines ? { hasElidedLines: true } : undefined,
      );
    } catch {
      return null;
    }
  };

  /**
   * Compiled on first use, so a broken one fails only blocks. A failure is thrown, never answered
   * as "no blocks": it can also come from a runtime another file broke, and `null` is cached.
   */
  const getBlocksQuery = (grammar: LoadedGrammar, source: string): Query =>
    (grammar.blocksQuery ??= new Query(grammar.lang, source));

  /** All matches, or an error past the time limit: what it found until then is not the answer. */
  const matchBlocks = (query: Query, root: Node): QueryMatch[] => {
    const end = now() + BLOCKS_MATCH_MS;
    let isStopped = false;
    // Matching stops when it returns `true`, though its type has no result. It must not throw: it would
    // then stay in place, and be called for the other queries too.
    const progressCallback = (): boolean => (isStopped = now() > end);
    const matches = query.matches(root, { progressCallback });
    if (isStopped) throw new Error("Matching the blocks query took too long");
    return matches;
  };

  const runHighlightAndOutline = async (
    code: string,
    rawLines: readonly string[],
    rawOriginal: readonly string[],
    long: ReadonlySet<number> | null,
    hostGrammar: LoadedGrammar,
    options: {
      skipMarkdownInline?: boolean;
      warmup?: boolean;
      onLines?: (lines: string[]) => void | Promise<void>;
      withOutline?: boolean;
    },
  ): Promise<{ lines: string[]; outline: OutlineSymbol[] | null }> => {
    const parser = await getParser();
    const parseInput = createParseCallback(code);
    const { lineSpans, pushSpan, applyCapture, resetParents } = createSpanCollector(rawLines);

    const combinedByLang = new Map<GrammarId, Range[]>();
    const singleInjections: { targetId: GrammarId; ranges: Range[] }[] = [];
    const hashCandidates = options.warmup ? null : collectHashCandidateCols(rawLines);
    const hashKindsByRow = hashCandidates
      ? new Map<number, Map<number, "exclude" | "css-color">>()
      : null;

    parser.setLanguage(hostGrammar.lang);
    const tree = parser.parse(parseInput);
    if (!tree) throw new Error(`Failed to parse ${hostGrammar.id}`);

    try {
      const captures = hostGrammar.query.captures(tree.rootNode);
      for (const c of captures) {
        applyCapture(c.name, c.node, hostGrammar.id);
      }

      if (hashCandidates && hashKindsByRow) {
        for (const [row, cols] of hashCandidates) {
          const lineText = rawLines[row]!;
          for (const col of cols) {
            const kind = classifyHashAt(tree.rootNode, hostGrammar.id, row, col, lineText);
            if (kind !== "allow") {
              let rowMap = hashKindsByRow.get(row);
              if (!rowMap) {
                rowMap = new Map();
                hashKindsByRow.set(row, rowMap);
              }
              rowMap.set(col, kind);
            }
          }
        }
      }

      if (!options.warmup && hostGrammar.injectionsQuery) {
        const matches = hostGrammar.injectionsQuery.matches(tree.rootNode);
        for (const m of matches) {
          let rawLang = m.setProperties?.["injection.language"] ?? undefined;
          let contentNode: Node | null = null;
          for (const c of m.captures) {
            if (c.name === "injection.language" && !rawLang) {
              rawLang = c.node.text;
            } else if (c.name === "injection.content") {
              contentNode = c.node;
            }
          }
          if (!rawLang || !contentNode) continue;
          if (contentNode.startIndex >= contentNode.endIndex) continue;

          const targetId = resolveInjectedGrammarId(rawLang);
          if (!targetId) continue;
          if (
            hostGrammar.id === "markdown" &&
            targetId === "markdown_inline" &&
            options.skipMarkdownInline
          ) {
            continue;
          }

          const range: Range = {
            startIndex: contentNode.startIndex,
            endIndex: contentNode.endIndex,
            startPosition: {
              row: contentNode.startPosition.row,
              column: contentNode.startPosition.column,
            },
            endPosition: {
              row: contentNode.endPosition.row,
              column: contentNode.endPosition.column,
            },
          };

          const isCombined = Boolean(m.setProperties && "injection.combined" in m.setProperties);
          if (isCombined) {
            let list = combinedByLang.get(targetId);
            if (!list) {
              list = [];
              combinedByLang.set(targetId, list);
            }
            list.push(range);
          } else {
            singleInjections.push({ targetId, ranges: [range] });
          }
        }
      }

      const injections: { targetId: GrammarId; ranges: Range[] }[] = [];
      for (const [targetId, ranges] of combinedByLang) {
        const sorted = ranges.toSorted((a, b) => a.startIndex - b.startIndex);
        const validRanges: Range[] = [];
        let lastEnd = -1;
        for (const r of sorted) {
          if (r.startIndex >= lastEnd && r.startIndex < r.endIndex) {
            validRanges.push(r);
            lastEnd = r.endIndex;
          }
        }
        if (validRanges.length > 0) {
          injections.push({ targetId, ranges: validRanges });
        }
      }
      injections.push(...singleInjections);

      if (injections.length > 0) {
        const needed = new Set<GrammarId>(injections.map((item) => item.targetId));
        await Promise.all(Array.from(needed, (id) => loadGrammar(id)));

        for (const { targetId, ranges } of injections) {
          const injectedGrammar = loadedLanguages.get(targetId)!;

          if (targetId !== "markdown_inline") {
            for (const r of ranges) {
              pushSpan(r.startPosition, r.endPosition, r.endIndex - r.startIndex, null, true, true);
            }
          }

          parser.setLanguage(injectedGrammar.lang);
          const injectedTree = parser.parse(parseInput, null, { includedRanges: ranges });
          if (!injectedTree) throw new Error(`Failed to parse injected ${targetId}`);
          resetParents();
          try {
            const injCaptures = injectedGrammar.query.captures(injectedTree.rootNode);
            for (const c of injCaptures) {
              applyCapture(c.name, c.node, targetId, ranges);
            }
            if (hashCandidates && hashKindsByRow && targetId !== "markdown_inline") {
              for (const [row, cols] of hashCandidates) {
                const lineText = rawLines[row]!;
                for (const col of cols) {
                  if (!pointInRanges(row, col, ranges)) continue;
                  const kind = classifyHashAt(injectedTree.rootNode, targetId, row, col, lineText);
                  if (kind === "allow") {
                    hashKindsByRow.get(row)?.delete(col);
                  } else {
                    let rowMap = hashKindsByRow.get(row);
                    if (!rowMap) {
                      rowMap = new Map();
                      hashKindsByRow.set(row, rowMap);
                    }
                    rowMap.set(col, kind);
                  }
                }
              }
            }
          } finally {
            injectedTree.delete();
          }
        }
      }

      const lines = rawLines.map((lineText, r) =>
        renderLine(
          lineText,
          lineSpans[r] ?? [],
          options.warmup ? EMPTY_COLOR_MATCHES : lineSwatchesFor(lineText, hashKindsByRow?.get(r)),
        ),
      );
      if (long) {
        for (const index of long) {
          lines[index] = escapeHtml(rawOriginal[index]!);
        }
      }

      if (options.onLines) {
        await options.onLines(lines);
      }

      const outline = options.withOutline
        ? extractOutlineFromRoot(hostGrammar, tree.rootNode, long !== null)
        : null;

      return { lines, outline };
    } finally {
      tree.delete();
    }
  };

  return {
    loadedGrammars: (): GrammarId[] => Array.from(loadedLanguages.keys()),
    warmGrammars: async (ids: readonly GrammarId[]): Promise<void> => {
      if (ids.length === 0) return;
      await getParser();
      const results = await Promise.allSettled(ids.map((id) => loadGrammar(id)));
      for (const res of results) {
        if (res.status === "fulfilled") {
          await runHighlightAndOutline(WARMUP_CODE, WARMUP_LINES, WARMUP_LINES, null, res.value, {
            warmup: true,
          });
        }
      }
      const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (rejected) throw rejected.reason;
    },
    highlightLines: async (text: string, language: string | null): Promise<string[] | null> => {
      if (!language || text.length > MAX_HIGHLIGHT_CHARS) return null;
      const grammarId = grammarForLanguage(language);
      if (!grammarId || grammarId === "markdown_inline") return null;

      const hostGrammar = await loadGrammar(grammarId);
      const { raw, inputLines, input, long } = prepareInput(text);

      const { lines } = await runHighlightAndOutline(input, inputLines, raw, long, hostGrammar, {
        skipMarkdownInline: text.length > MARKDOWN_INLINE_MAX_CHARS,
      });
      return lines;
    },
    highlightAndOutline: async (
      text: string,
      language: string | null,
      onLines: (lines: string[] | null) => void | Promise<void>,
    ): Promise<OutlineWithBindings | null> => {
      if (!language || text.length > MAX_HIGHLIGHT_CHARS) {
        await onLines(null);
        return null;
      }
      const grammarId = grammarForLanguage(language);
      if (!grammarId || grammarId === "markdown_inline") {
        await onLines(null);
        return null;
      }

      const hostGrammar = await loadGrammar(grammarId);
      const { raw, inputLines, input, long } = prepareInput(text);

      const { outline } = await runHighlightAndOutline(input, inputLines, raw, long, hostGrammar, {
        skipMarkdownInline: text.length > MARKDOWN_INLINE_MAX_CHARS,
        onLines,
        withOutline: true,
      });
      return outline;
    },
    extractOutline: async (
      text: string,
      language: string | null,
    ): Promise<OutlineWithBindings | null> => {
      if (!language || text.length > MAX_HIGHLIGHT_CHARS) return null;
      const grammarId = grammarForLanguage(language);
      if (!grammarId || grammarId === "markdown_inline" || !resolveOutlineSource(grammarId)) {
        return null;
      }

      const hostGrammar = await loadGrammar(grammarId);
      const outlineQuery = getOutlineQuery(hostGrammar);
      if (!outlineQuery) return null;

      const { input, long } = prepareInput(text);
      const parser = await getParser();
      parser.setLanguage(hostGrammar.lang);
      const tree = parser.parse(createParseCallback(input));
      if (!tree) return null;
      try {
        return extractOutlineFromRoot(hostGrammar, tree.rootNode, long !== null);
      } finally {
        tree.delete();
      }
    },
    extractBlocks: async (text: string, language: string | null): Promise<CodeBlock[] | null> => {
      if (!language || text.length > MAX_HIGHLIGHT_CHARS) return null;
      const grammarId = grammarForLanguage(language);
      const source = grammarId && blockQueryForGrammar(grammarId);
      if (!grammarId || !source) return null;

      const hostGrammar = await loadGrammar(grammarId);
      const blocksQuery = getBlocksQuery(hostGrammar, source);

      // A line too long to parse is left out of the input, so its blocks would be wrong.
      const { input, long } = prepareInput(text);
      if (long) return null;
      const parser = await getParser();
      parser.setLanguage(hostGrammar.lang);
      // The last line break is part of some languages' statements: without it that one is an error.
      const tree = parser.parse(createParseCallback(`${input}\n`));
      if (!tree) return null;
      try {
        if (isTooDeep(tree.rootNode)) return null;
        return extractBlocks(
          matchBlocks(blocksQuery, tree.rootNode),
          tree.rootNode,
          blockGrammarFor(grammarId),
        );
      } finally {
        tree.delete();
      }
    },
    resolve: async (
      text: string,
      language: string | null,
      line: number,
      column: number,
      query?: ScopeResolveQuery,
    ): Promise<ScopeResolveResult | null> => {
      if (!language || text.length > MAX_HIGHLIGHT_CHARS) return null;
      const grammarId = grammarForLanguage(language);
      if (!grammarId || grammarId === "markdown_inline") {
        return null;
      }

      const hostGrammar = await loadGrammar(grammarId);
      const unit = await acquireParsedUnit(text, language, grammarId, hostGrammar);
      if (!unit) return null;
      try {
        const scopeTree = ensureScopeTree(unit, language, hostGrammar);
        const resolveOpts = unit.long !== null ? { hasBlankedLines: true } : undefined;
        if (query?.referencesIn !== undefined) {
          const { rootNode } = unit.tree;
          return {
            identifier: "",
            chain: [],
            position: "value",
            binding: { kind: "unresolved" },
            references: referencesIn(
              flowTreeFor(grammarId, rootNode),
              text,
              query.referencesIn,
              (cursor) =>
                scopeTree
                  ? resolveAt(scopeTree, cursor, resolveOpts)
                  : resolveAstTokenOnly(rootNode, cursor),
            ),
          };
        }
        if (scopeTree) {
          if (query?.exportedName !== undefined) {
            const exportResolution = proveModuleExport(
              scopeTree,
              query.exportedName,
              query.position ?? "value",
              resolveOpts,
            );
            return {
              identifier: query.exportedName,
              chain: [query.exportedName],
              position: query.position ?? "value",
              binding: { kind: "unresolved" },
              exportResolution,
            };
          }
          if (query?.moduleBindingName !== undefined) {
            const moduleBinding = proveModuleBinding(
              scopeTree,
              query.moduleBindingName,
              query.position ?? "value",
              {
                ...resolveOpts,
                ...(query.requireConstForChain ? { requireConstForChain: true } : {}),
              },
            );
            return {
              identifier: query.moduleBindingName,
              chain: [query.moduleBindingName],
              position: query.position ?? "value",
              binding: { kind: "unresolved" },
              moduleBinding,
            };
          }
          return resolveAt(scopeTree, { line, column }, resolveOpts);
        }
        if (query?.exportedName !== undefined || query?.moduleBindingName !== undefined) {
          return null;
        }
        return resolveAstTokenOnly(unit.tree.rootNode, { line, column });
      } finally {
        releaseParsedUnit(unit);
      }
    },
    flow: async (
      text: string,
      language: string | null,
      query: HighlightFlowEngineQuery,
    ): Promise<HighlightFlowEngineResult | null> => {
      if (!language || text.length > MAX_HIGHLIGHT_CHARS) return null;
      const grammarId = grammarForLanguage(language);
      if (!grammarId || grammarId === "markdown_inline") {
        return null;
      }

      const hostGrammar = await loadGrammar(grammarId);
      const unit = await acquireParsedUnit(text, language, grammarId, hostGrammar);
      if (!unit) return null;
      try {
        const root = flowTreeFor(grammarId, unit.tree.rootNode);
        if (query.mode === "callsites") {
          const scopeTree = ensureScopeTree(unit, language, hostGrammar);
          return {
            mode: "callsites",
            callsites: findVerifiedCallSites(root, unit.input, query.targetName, scopeTree),
          };
        }
        if (query.mode === "returns") {
          return {
            mode: "returns",
            returns: findFunctionReturns(root, unit.input, query.line),
          };
        }
        if (query.mode === "parameters") {
          return {
            mode: "parameters",
            parameters: findFunctionParameters(root, query.line, query.calleeTypeName),
          };
        }
        const scopeTree = ensureScopeTree(unit, language, hostGrammar);
        /** Whether all of the file was read. What is in another part would seem not to be there. */
        const isWhole = (): boolean => {
          const { rootNode } = unit.tree;
          // Go's grammar misses the line break after a type at the end, which no node says.
          const isRead =
            !rootNode.hasError ||
            (grammarId === "go" &&
              rootNode.type === "source_file" &&
              rootNode.children.every(
                (c) => c && c.type !== "ERROR" && !c.hasError && !c.isMissing,
              ));
          return unit.long === null && isRead;
        };
        if (query.mode === "classes") {
          return { mode: "classes", file: isWhole() ? findFileClasses(root, scopeTree) : null };
        }
        if (query.mode === "valueType") {
          return {
            mode: "valueType",
            valueType: findValueType(root, scopeTree, query.line, query.name, query.index),
          };
        }
        if (query.mode === "fieldType") {
          return {
            mode: "fieldType",
            valueType: isWhole()
              ? findFieldType(root, scopeTree, query.className, query.name, query.line)
              : null,
          };
        }
        return {
          mode: "slice",
          slice: sliceFlowInAst(root, unit.input, scopeTree, {
            line: query.line,
            column: query.column,
            ...(query.direction !== undefined ? { direction: query.direction } : {}),
            ...(query.paramIndex !== undefined ? { paramIndex: query.paramIndex } : {}),
            ...(query.memberName !== undefined ? { memberName: query.memberName } : {}),
            ...(query.elementCarrier !== undefined ? { elementCarrier: query.elementCarrier } : {}),
            hasBlankedLines: unit.long !== null,
          }),
        };
      } finally {
        releaseParsedUnit(unit);
      }
    },
    classifyFormatting: async (
      oldText: string,
      newText: string,
      language: string | null,
      runs: readonly LineRun[],
    ): Promise<LineRun[] | null> => {
      if (
        !language ||
        oldText.length > MAX_HIGHLIGHT_CHARS ||
        newText.length > MAX_HIGHLIGHT_CHARS
      ) {
        return null;
      }
      const grammarId = formattingGrammarForLanguage(language);
      if (!grammarId) return null;
      if (runs.length === 0) return [];

      const hostGrammar = await loadGrammar(grammarId);
      const { input: oldInput, long: oldLong } = prepareInput(oldText);
      const { input: newInput, long: newLong } = prepareInput(newText);
      const parser = await getParser();
      parser.setLanguage(hostGrammar.lang);
      const oldTree = parser.parse(createParseCallback(oldInput));
      if (!oldTree) return null;
      try {
        const newTree = parser.parse(createParseCallback(newInput));
        if (!newTree) return null;
        try {
          return classifyFormattingRuns(
            oldInput,
            oldTree.rootNode,
            newInput,
            newTree.rootNode,
            grammarId,
            runs,
            oldLong,
            newLong,
          );
        } finally {
          newTree.delete();
        }
      } finally {
        oldTree.delete();
      }
    },
  };
};
