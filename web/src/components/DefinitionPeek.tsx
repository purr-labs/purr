// Definition peek and ⌘-hover / ⌘-click / F12 in code cells (spec §4): the PR
// diff, a file at a revision, and a commit's diff alike.
//
// Performance discipline (AGENTS.md §2):
// - `mousemove` does zero DOM traversal and zero React state updates unless ⌘/Ctrl
//   is held; while ⌘/Ctrl is held it marks the hovered identifier span in-place
//   with `data-def-hover` without calling `setState`, and checks token range
//   bounds at most once when the candidate token changes. A token ⌘ rests on is
//   fetched ahead of the click (`DefinitionPreload`), again without `setState`.

import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import type { DefinitionCandidate, Side } from "@purr/api-types";
import { escapeHtml } from "@purr/highlight";
import { identifierAt, type IdentifierSpan } from "@purr/symbols";
import { Route } from "lucide-react";

import { jumpToDefinition } from "../actions.ts";
import { caretFromPoint } from "../lib/caretFromPoint.ts";
import { useCandidateFileLines, usePreloadCandidateFileLines } from "../lib/candidateFileLines.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { isTypingTarget } from "../lib/keyTarget.ts";
import { pointerMoved } from "../lib/pointerMoved.ts";
import {
  canRunShortcutScope,
  formatChord,
  hasNonExclusiveModal,
  matchesShortcut,
  shortcutText,
  useDocumentShortcuts,
  withShortcut,
} from "../lib/shortcuts.ts";
import { sanitizeHtml } from "../lib/sanitizeHtml.ts";
import {
  cellAt,
  codeCellOf,
  isSelectionInCellAt,
  subscribeSettledSelection,
} from "../lib/selectionOccurrences.ts";
import { useDefinition, usePreloadDefinition } from "../queries/definition.ts";
import type { DefinitionParams } from "../queries.ts";
import {
  openFindUses,
  openRabbitHole,
  registerRabbitHoleTrigger,
  useUi,
  type OccurrenceAt,
  type OccurrenceState,
  type RabbitHoleAnchorRect,
  type RabbitHoleSeed,
} from "../store.ts";
import { css, cva } from "styled-system/css";
import { Button, Kbd, Tooltip } from "@/ui";
import { HoverSurface } from "./Hovercard.tsx";
import { LoadingLine } from "./Spinner.tsx";

const peekHeaderClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "4",
  minWidth: "[0]",
});

const peekHeaderMainClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  minWidth: "[0]",
  flexWrap: "wrap",
  fontSize: "caption",
});

const peekLabelClass = css({
  color: "text.muted",
  fontSize: "small",
});

const peekKindClass = css({
  color: "text.muted",
  fontFamily: "mono",
  fontSize: "small",
});

const peekPathClass = css({
  fontFamily: "mono",
  fontSize: "caption",
  fontWeight: "semibold",
  color: "text",
  wordBreak: "break-all",
});

const peekTitleClass = css({
  color: "text.muted",
  fontSize: "caption",
});

const peekIdentClass = css({
  fontFamily: "mono",
  fontWeight: "semibold",
  color: "text",
});

const peekActionsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  flexShrink: "[0]",
});

const peekBadgeRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "1",
    paddingBlock: "px",
    paddingInline: "3",
    borderRadius: "sm",
    fontSize: "small",
    fontWeight: "medium",
    lineHeight: "[16px]",
    whiteSpace: "nowrap",
  },
  variants: {
    status: {
      added: {
        background: "add.bg",
        color: "green",
      },
      modified: {
        background: "[color-mix(in srgb, {colors.yellow} 18%, transparent)]",
        color: "yellow",
      },
    },
  },
});

const peekSnippetClass = css({
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "control",
  background: "bg",
  overflowX: "auto",
  fontFamily: "mono",
  fontSize: "caption",
  lineHeight: "[18px]",
});

const peekSnippetRowRecipe = cva({
  base: {
    display: "flex",
    alignItems: "baseline",
    minWidth: "max-content",
  },
  variants: {
    target: {
      true: {
        background: "[color-mix(in srgb, {colors.accent} 12%, transparent)]",
      },
      false: {},
    },
  },
  defaultVariants: {
    target: false,
  },
});

const peekSnippetNumClass = css({
  flexShrink: "[0]",
  minWidth: "[3em]",
  paddingBlock: "px",
  paddingInline: "3",
  textAlign: "right",
  color: "text.muted",
  userSelect: "none",
  fontVariantNumeric: "tabular-nums",
  borderRightWidth: "1px",
  borderRightStyle: "solid",
  borderRightColor: "border.muted",
});

const peekSnippetCodeClass = css({
  flex: "[1]",
  paddingBlock: "px",
  paddingInline: "4",
  whiteSpace: "pre",
  color: "text",
});

const peekListClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
  maxHeight: "[240px]",
  overflowY: "auto",
});

const peekCandidateRecipe = cva({
  base: {
    display: "flex",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: "4",
    width: "full",
    paddingBlock: "2",
    paddingInline: "3",
    border: "none",
    borderRadius: "control",
    background: "transparent",
    color: "text",
    textAlign: "left",
    cursor: "pointer",
    fontFamily: "mono",
    fontSize: "caption",
    lineHeight: "[18px]",
  },
  variants: {
    active: {
      true: {
        background: "bg.sunken",
        boxShadow: "[inset 0 0 0 1px {colors.accent}]",
      },
      false: {},
    },
  },
  defaultVariants: {
    active: false,
  },
});

const peekCandidateLeftClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  flexShrink: "[0]",
});

const peekCandidateLocClass = css({
  fontFamily: "mono",
  color: "text",
});

const peekCandidatePreviewClass = css({
  flex: "[1]",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "text.muted",
});

const peekEmptyClass = css({
  color: "text.muted",
  fontSize: "caption",
  paddingBlock: "2",
  paddingInline: "0",
});

const peekFooterClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  paddingBlockStart: "2",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "border.muted",
  color: "text.muted",
  fontSize: "small",
});

const peekKeyClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
});

const selectionActionsClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
  whiteSpace: "nowrap",
});

const SNIPPET_LINES = 6;
export const MAX_LIST_HIGHLIGHT_REQUESTS = 8;
const PEEK_MAX_WIDTH = 680;
const PEEK_ESTIMATED_HEIGHT = 240;
const VIEWPORT_MARGIN = 12;
const PEEK_GAP = 4;

const BARE_RESERVED_KEYWORDS = new Set([
  "await",
  "break",
  "case",
  "class",
  "const",
  "continue",
  "debugger",
  "delete",
  "do",
  "else",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "let",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

/**
 * Where a code cell sits: a PR diff (`DiffPane`), a file at a revision
 * (`BlobPane`), or a commit's diff (`CommitViewer`). Each renders its table's
 * identity as attributes (see `cellLocationOf`).
 */
export type DefinitionSurface = "diff" | "blob" | "commit";

interface DefinitionLookup extends DefinitionParams {
  side: Side;
  surface: DefinitionSurface;
}

export interface DefinitionPeekTarget extends DefinitionLookup {
  name: string;
  position: { top?: number; bottom?: number; left: number; maxHeight?: number };
}

interface CodeCellText {
  textNodes: Text[];
  nodeStarts: number[];
  fullText: string;
}

const codeTextWalkerFilter: NodeFilter = {
  acceptNode(node: Node): number {
    if (node instanceof Element) {
      if (node.classList.contains("marker") || node.hasAttribute("data-chip-cluster")) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_SKIP;
    }
    if (node instanceof Text) {
      return node.data.length > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    }
    return NodeFilter.FILTER_SKIP;
  },
};

const codeBodyOf = (cell: HTMLElement): Element =>
  cell.firstElementChild?.classList.contains("code-body") ? cell.firstElementChild : cell;

const collectCellText = (cell: HTMLElement): CodeCellText => {
  const root = codeBodyOf(cell);
  const walker = cell.ownerDocument.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    codeTextWalkerFilter,
  );
  const textNodes: Text[] = [];
  const nodeStarts: number[] = [];
  let fullText = "";
  let current = walker.nextNode();
  while (current !== null) {
    if (current instanceof Text) {
      textNodes.push(current);
      nodeStarts.push(fullText.length);
      fullText += current.data;
    }
    current = walker.nextNode();
  }
  return { textNodes, nodeStarts, fullText };
};

const isExcludedSyntaxElement = (el: Element | null, stopAt: Element): boolean => {
  let cur: Element | null = el;
  while (cur && cur !== stopAt) {
    if (
      cur.classList.contains("hl-keyword") ||
      cur.classList.contains("hl-comment") ||
      cur.classList.contains("hl-string")
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
};

const isIdentifierEligible = (
  cell: HTMLElement,
  { textNodes, nodeStarts, fullText }: CodeCellText,
  ident: IdentifierSpan,
): boolean => {
  for (let i = 0; i < textNodes.length; i++) {
    const tNode = textNodes[i]!;
    const start = nodeStarts[i]!;
    const end = start + tNode.data.length;
    if (ident.start >= start && ident.start < end) {
      if (isExcludedSyntaxElement(tNode.parentElement, cell)) return false;
      break;
    }
  }
  if (/(?<!\.)\.\s*$/.test(fullText.slice(0, ident.start))) return true;
  return !BARE_RESERVED_KEYWORDS.has(ident.name);
};

const caretOffsetInCell = (
  cell: HTMLElement,
  { textNodes, nodeStarts }: CodeCellText,
  clientX: number,
  clientY: number,
): number | null => {
  if (clientX === 0 && clientY === 0) return null;
  const caret = caretFromPoint(cell, clientX, clientY);
  if (!caret) return null;
  const { node, offset } = caret;
  if (node instanceof Text) {
    const idx = textNodes.indexOf(node);
    if (idx === -1) return null;
    if (offset < 0 || offset > node.data.length) return null;
    return nodeStarts[idx]! + offset;
  }
  return null;
};

const firstEligibleIdentifierInRange = (
  cell: HTMLElement,
  cellText: CodeCellText,
  from: number,
  to: number,
): { column: number; ident: IdentifierSpan } | null => {
  const { fullText } = cellText;
  const end = Math.min(to, fullText.length);
  let i = Math.max(0, from);
  while (i < end) {
    const ident = identifierAt(fullText, i);
    if (ident) {
      if (isIdentifierEligible(cell, cellText, ident)) {
        return { column: ident.start, ident };
      }
      i = ident.end;
    } else {
      i++;
    }
  }
  return null;
};

/** A code cell's file, side, line and revision, and the repository and diff it belongs to. */
interface CellLocation {
  surface: DefinitionSurface;
  path: string;
  side: Side;
  line: number;
  commit: string;
  repoPath?: string;
  diffOid?: string;
  parent?: string;
}

interface ResolvedCellToken extends CellLocation {
  cell: HTMLElement;
  column: number;
  ident: IdentifierSpan;
  cellText: CodeCellText;
}

const positiveLine = (raw: string | null): number | null => {
  const line = Number(raw);
  return raw !== null && Number.isInteger(line) && line >= 1 ? line : null;
};

const repoOfTable = (table: HTMLElement): { repoPath?: string } =>
  table.dataset.repo ? { repoPath: table.dataset.repo } : {};

const cellLocationOf = (cell: HTMLElement): CellLocation | null => {
  if (cell.classList.contains("md-prose-cell")) return null;
  const table = cell.closest<HTMLElement>("table");
  if (!table || table.classList.contains("md-diff-table")) return null;

  const rev = table.dataset.rev;
  if (rev) {
    const line = positiveLine(cell.getAttribute("data-line"));
    const path = table.dataset.path ?? "";
    if (line === null || !path) return null;
    return { surface: "blob", path, side: "RIGHT", line, commit: rev, ...repoOfTable(table) };
  }

  const row = cell.closest("tr");
  if (!row || table.dataset.path === undefined) return null;
  const cellSide = cell.getAttribute("data-side");
  const lineKey =
    (cellSide === "LEFT"
      ? row.getAttribute("data-left-key")
      : cellSide === "RIGHT"
        ? row.getAttribute("data-right-key")
        : (row.getAttribute("data-right-key") ?? row.getAttribute("data-left-key"))) ?? null;
  if (!lineKey) return null;
  const side: Side = lineKey.startsWith("LEFT:") ? "LEFT" : "RIGHT";
  const line = Number(lineKey.slice(side.length + 1));
  if (!Number.isInteger(line) || line < 1) return null;
  const path =
    (side === "LEFT" ? table.dataset.oldPath || table.dataset.path : table.dataset.path) ?? "";
  if (!path) return null;
  const diffOid = table.dataset.diffOid || table.dataset.commit;
  if (diffOid) {
    const parent = table.dataset.parent || undefined;
    return {
      surface: "commit",
      path,
      side,
      line,
      commit: side === "LEFT" ? (parent ?? `${diffOid}^`) : diffOid,
      ...repoOfTable(table),
      diffOid,
      ...(parent ? { parent } : {}),
    };
  }
  const commit =
    side === "LEFT" ? table.dataset.revLeft || "base" : table.dataset.revRight || "head";
  return { surface: "diff", path, side, line, commit };
};

const tokenRangeRect = (token: ResolvedCellToken): DOMRect | null => {
  const { cell, ident, cellText } = token;
  const { textNodes, nodeStarts } = cellText;
  for (let i = 0; i < textNodes.length; i++) {
    const node = textNodes[i]!;
    const start = nodeStarts[i]!;
    const end = start + node.data.length;
    if (ident.start >= start && ident.start < end) {
      let endNode = node;
      let endOffset = Math.min(node.data.length, ident.end - start);
      if (ident.end > end) {
        for (let j = i + 1; j < textNodes.length; j++) {
          const jNode = textNodes[j]!;
          const jStart = nodeStarts[j]!;
          const jEnd = jStart + jNode.data.length;
          if (ident.end <= jEnd) {
            endNode = jNode;
            endOffset = Math.max(0, ident.end - jStart);
            break;
          }
        }
      }
      try {
        const range = cell.ownerDocument.createRange();
        range.setStart(node, ident.start - start);
        range.setEnd(endNode, endOffset);
        return range.getBoundingClientRect();
      } catch {
        return null;
      }
    }
  }
  return null;
};

export const pointInsideTokenRect = (
  rect: DOMRect | null,
  clientX: number,
  clientY: number,
): boolean => {
  if (clientX === 0 && clientY === 0) return true;
  if (!rect || (rect.width === 0 && rect.height === 0)) return true;
  return (
    clientX >= rect.left - 2 &&
    clientX <= rect.right + 2 &&
    clientY >= rect.top - 2 &&
    clientY <= rect.bottom + 2
  );
};

export const resolveTokenFromEventTarget = (
  target: EventTarget | null,
  clientX = 0,
  clientY = 0,
): ResolvedCellToken | null => {
  if (!(target instanceof Node)) return null;
  if (target instanceof Element && target.closest("a") !== null) return null;
  if (target instanceof Element && isExcludedSyntaxElement(target, target.ownerDocument.body)) {
    return null;
  }
  const cell = codeCellOf(target);
  if (!cell) return null;
  const loc = cellLocationOf(cell);
  if (!loc) return null;
  const cellText = collectCellText(cell);
  if (cellText.fullText.length === 0) return null;

  const caretCol = caretOffsetInCell(cell, cellText, clientX, clientY);
  if (caretCol !== null) {
    const direct = identifierAt(cellText.fullText, caretCol);
    const ident =
      direct && isIdentifierEligible(cell, cellText, direct)
        ? direct
        : caretCol > 0
          ? (() => {
              const prev = identifierAt(cellText.fullText, caretCol - 1);
              return prev && isIdentifierEligible(cell, cellText, prev) ? prev : null;
            })()
          : null;
    if (ident) {
      return {
        cell,
        ...loc,
        column: ident.start,
        ident,
        cellText,
      };
    }
    return null;
  }

  // When real pointer coordinates are present and caretPositionFromPoint returned null
  // (e.g. pointer is in blank space to the right of the line where target is the cell
  // or .code-body), do not fall back to scanning the whole cell from offset 0.
  const hasPoint = clientX !== 0 || clientY !== 0;
  if (
    hasPoint &&
    (target === cell || (target instanceof Element && target.classList.contains("code-body")))
  ) {
    return null;
  }

  const { textNodes, nodeStarts } = cellText;
  if (target instanceof Text) {
    const idx = textNodes.indexOf(target);
    if (idx !== -1) {
      const start = nodeStarts[idx]!;
      const hit = firstEligibleIdentifierInRange(cell, cellText, start, start + target.data.length);
      if (hit) return { cell, ...loc, ...hit, cellText };
    }
  } else if (target instanceof Element) {
    for (let i = 0; i < textNodes.length; i++) {
      const tNode = textNodes[i]!;
      if (target.contains(tNode)) {
        const start = nodeStarts[i]!;
        const hit = firstEligibleIdentifierInRange(
          cell,
          cellText,
          start,
          start + tNode.data.length,
        );
        if (hit) return { cell, ...loc, ...hit, cellText };
      }
    }
  }

  return null;
};

const resolveTokenFromSelection = (pane: HTMLElement): ResolvedCellToken | null => {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.anchorNode || !pane.contains(sel.anchorNode)) {
    return null;
  }
  const cell = codeCellOf(sel.anchorNode, sel.anchorOffset);
  if (!cell) return null;
  const loc = cellLocationOf(cell);
  if (!loc) return null;
  const cellText = collectCellText(cell);
  const { textNodes, nodeStarts, fullText } = cellText;
  if (sel.anchorNode instanceof Text) {
    const idx = textNodes.indexOf(sel.anchorNode);
    if (idx !== -1) {
      const offset = nodeStarts[idx]! + sel.anchorOffset;
      const ident =
        identifierAt(fullText, offset) ?? (offset > 0 ? identifierAt(fullText, offset - 1) : null);
      if (ident && isIdentifierEligible(cell, cellText, ident)) {
        return {
          cell,
          ...loc,
          column: ident.start,
          ident,
          cellText,
        };
      }
    }
  }
  return null;
};

const resolveTokenFromFocusedLine = (pane: HTMLElement): ResolvedCellToken | null => {
  const { focusLine } = useUi.getState();
  if (!focusLine) return null;
  const [side, lineStr] = focusLine.split(":");
  const attr = side === "LEFT" ? "data-left-key" : "data-right-key";
  const row = pane.querySelector<HTMLElement>(`tr[${attr}="${side}:${lineStr}"]`);
  const sideCell =
    side === "LEFT" || side === "RIGHT"
      ? `td[data-code-cell][data-side="${side}"], td[data-code-cell]:not([data-side])`
      : "td[data-code-cell]";
  // A blob or commit table numbers its cells (`data-line`) instead of its rows.
  const cell =
    row?.querySelector<HTMLElement>(sideCell) ??
    (positiveLine(lineStr ?? null) !== null
      ? pane.querySelector<HTMLElement>(
          `td[data-code-cell][data-line="${lineStr}"]:is(${sideCell})`,
        )
      : null);
  if (!cell) return null;
  const loc = cellLocationOf(cell);
  if (!loc) return null;
  const cellText = collectCellText(cell);
  const hit = firstEligibleIdentifierInRange(cell, cellText, 0, cellText.fullText.length);
  if (hit) return { cell, ...loc, ...hit, cellText };
  return null;
};

/**
 * Clamps the peek card's fixed position within the viewport, clamping `left`
 * so the card does not overflow the right edge and anchoring by `bottom`
 * above the token when there is insufficient room below (B6, F2).
 */
export const clampPeekPosition = (
  anchorRect: { top: number; bottom: number; left: number },
  viewport: { width: number; height: number },
  cardSize: { width: number; height: number } = {
    width: PEEK_MAX_WIDTH,
    height: PEEK_ESTIMATED_HEIGHT,
  },
): {
  top?: number;
  bottom?: number;
  left: number;
  maxHeight: number;
  placement: "below" | "above";
} => {
  const vw = viewport.width > 0 ? viewport.width : 1024;
  const vh = viewport.height > 0 ? viewport.height : 768;
  const cardWidth = Math.min(cardSize.width, Math.max(220, vw - 2 * VIEWPORT_MARGIN));
  const cardHeight = cardSize.height;

  const maxLeft = Math.max(VIEWPORT_MARGIN, vw - cardWidth - VIEWPORT_MARGIN);
  const left = Math.max(VIEWPORT_MARGIN, Math.min(anchorRect.left, maxLeft));

  const spaceBelow = vh - anchorRect.bottom - PEEK_GAP - VIEWPORT_MARGIN;
  const spaceAbove = anchorRect.top - PEEK_GAP - VIEWPORT_MARGIN;

  if (spaceBelow < cardHeight && spaceAbove > spaceBelow) {
    const bottom = Math.max(VIEWPORT_MARGIN, vh - anchorRect.top + PEEK_GAP);
    return {
      bottom,
      left,
      maxHeight: Math.max(120, vh - bottom - VIEWPORT_MARGIN),
      placement: "above",
    };
  }
  const top = Math.max(VIEWPORT_MARGIN, anchorRect.bottom + PEEK_GAP);
  return {
    top,
    left,
    maxHeight: Math.max(120, vh - top - VIEWPORT_MARGIN),
    placement: "below",
  };
};

const tokenPosition = (
  token: ResolvedCellToken,
): { top?: number; bottom?: number; left: number; maxHeight?: number } => {
  const rangeRect = tokenRangeRect(token);
  const baseRect =
    rangeRect && (rangeRect.width > 0 || rangeRect.height > 0)
      ? { top: rangeRect.top, bottom: rangeRect.bottom, left: rangeRect.left }
      : (() => {
          const cellRect = token.cell.getBoundingClientRect();
          return { top: cellRect.top, bottom: cellRect.bottom, left: cellRect.left + 16 };
        })();
  const vw =
    typeof window !== "undefined"
      ? window.innerWidth || document.documentElement.clientWidth || 1024
      : 1024;
  const vh =
    typeof window !== "undefined"
      ? window.innerHeight || document.documentElement.clientHeight || 768
      : 768;
  const clamped = clampPeekPosition(baseRect, { width: vw, height: vh });
  return {
    ...(clamped.bottom !== undefined ? { bottom: clamped.bottom } : { top: clamped.top }),
    left: clamped.left,
    maxHeight: clamped.maxHeight,
  };
};

export const PrStatusBadge = ({
  status,
  subject,
  compact = false,
}: {
  status: DefinitionCandidate["prStatus"];
  /** What `prStatus` answers for: the PR, or the commit a commit tab shows. */
  subject: "PR" | "commit";
  compact?: boolean;
}): ReactNode => {
  if (status === "none") return null;
  if (status === "added") {
    return (
      <span className={peekBadgeRecipe({ status: "added" })} data-pr-status="added">
        {compact ? "A" : `A added in this ${subject}`}
      </span>
    );
  }
  return (
    <span className={peekBadgeRecipe({ status: "modified" })} data-pr-status="modified">
      {compact ? "M" : `M modified in this ${subject}`}
    </span>
  );
};

const DefinitionSnippet = ({
  target,
  candidate,
}: {
  target: DefinitionPeekTarget;
  candidate: DefinitionCandidate;
}): ReactNode => {
  const { htmlLines, plainLines } = useCandidateFileLines(target, candidate.path, true);
  const rows = useMemo(() => {
    const total = htmlLines?.length ?? plainLines?.length ?? 0;
    if (total === 0) return null;
    const from = Math.max(1, candidate.line - 1);
    const to = Math.min(total, from + SNIPPET_LINES - 1);
    const slice: Array<{ line: number; html: string }> = [];
    for (let ln = from; ln <= to; ln++) {
      const rawHtml = htmlLines?.[ln - 1];
      const text = plainLines?.[ln - 1] ?? "";
      slice.push({
        line: ln,
        html: rawHtml !== undefined ? sanitizeHtml(rawHtml) : escapeHtml(text),
      });
    }
    return slice;
  }, [htmlLines, plainLines, candidate.line]);

  if (!rows) {
    return null;
  }

  return (
    <div className={peekSnippetClass} data-definition-snippet="">
      {rows.map((row) => (
        <div
          key={row.line}
          data-snippet-line={row.line}
          className={peekSnippetRowRecipe({ target: row.line === candidate.line })}
        >
          <span className={peekSnippetNumClass}>{row.line}</span>
          <span className={peekSnippetCodeClass} dangerouslySetInnerHTML={{ __html: row.html }} />
        </div>
      ))}
    </div>
  );
};

const CandidateLinePreview = ({
  target,
  candidate,
  fetchEnabled,
}: {
  target: DefinitionPeekTarget;
  candidate: DefinitionCandidate;
  fetchEnabled: boolean;
}): ReactNode => {
  const [latched, setLatched] = useState(fetchEnabled);
  if (fetchEnabled && !latched) {
    setLatched(true);
  }
  const { htmlLines, plainLines } = useCandidateFileLines(target, candidate.path, latched);
  const rawHtml = htmlLines?.[candidate.line - 1];
  const plainText = plainLines?.[candidate.line - 1];
  if (rawHtml !== undefined) {
    return (
      <span
        className={peekCandidatePreviewClass}
        dangerouslySetInnerHTML={{ __html: sanitizeHtml(rawHtml.trim()) }}
      />
    );
  }
  if (plainText !== undefined) {
    return <span className={peekCandidatePreviewClass}>{plainText.trim()}</span>;
  }
  return (
    <span className={peekCandidatePreviewClass}>
      {candidate.kind} {candidate.name}
    </span>
  );
};

const NOOP = (): void => {};

export const DefinitionPeekCard = ({
  target,
  onClose,
}: {
  target: DefinitionPeekTarget;
  onClose: () => void;
}): ReactNode => {
  const id = useId();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const query = useDefinition(target);
  const [activeIndex, setActiveIndex] = useState(0);
  const candidates = query.data?.candidates ?? [];
  const effectiveName = query.data?.name || target.name;

  useEffect(() => {
    setActiveIndex(0);
  }, [target.commit, target.path, target.line, target.column]);

  const handleOpen = useCallback(
    (candidate: DefinitionCandidate, split = false): void => {
      onClose();
      jumpToDefinition(candidate, {
        scope: target.scope,
        rev: target.commit,
        side: target.side,
        split,
        surface: target.surface,
      });
    },
    [onClose, target.scope, target.commit, target.side, target.surface],
  );

  const handleFindUses = useCallback((): void => {
    if (!effectiveName) return;
    onClose();
    openFindUses(effectiveName);
  }, [effectiveName, onClose]);

  const handleRabbitHole = useCallback((): void => {
    const cardRect = cardRef.current?.getBoundingClientRect();
    const vh = typeof window !== "undefined" ? window.innerHeight || 768 : 768;
    const top =
      target.position.top ??
      (cardRect ? cardRect.top : Math.max(24, vh - (target.position.bottom ?? 160) - 24));
    const anchorRect: RabbitHoleAnchorRect = {
      top,
      bottom: cardRect ? cardRect.bottom : top + 24,
      left: target.position.left,
    };
    onClose();
    openRabbitHole({
      commit: target.commit,
      scope: target.scope,
      path: target.path,
      line: target.line,
      column: target.column,
      side: target.side,
      surface: target.surface,
      ...(target.repoPath ? { repoPath: target.repoPath } : {}),
      ...(target.diffOid ? { diffOid: target.diffOid } : {}),
      ...(target.parent ? { parent: target.parent } : {}),
      ...(effectiveName ? { symbolHint: effectiveName } : {}),
      anchorRect,
    });
  }, [effectiveName, onClose, target]);

  useDismissible(true, onClose);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const node = cardRef.current;
      if (node && event.target instanceof Node && !node.contains(event.target)) {
        onClose();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [onClose]);

  useDocumentShortcuts(
    (event: KeyboardEvent): void => {
      const ui = useUi.getState();
      if (
        ui.activeModal !== null ||
        hasNonExclusiveModal({
          activeModal: ui.activeModal,
          drawerOpen: ui.drawerOpen,
          lightboxOpen: ui.lightboxImage !== null,
          prReady: true,
          hasPr: ui.pr !== null,
          inCommitTab: ui.activeCommit !== null,
          activePanelKind: "diff",
        })
      ) {
        return;
      }
      const el = event.target instanceof HTMLElement ? event.target : null;
      if (isTypingTarget(el)) return;
      if (matchesShortcut(event, "peek.rabbitHole")) {
        event.preventDefault();
        event.stopPropagation();
        handleRabbitHole();
        return;
      }
      if (matchesShortcut(event, "peek.findUses")) {
        event.preventDefault();
        event.stopPropagation();
        handleFindUses();
        return;
      }
      if (candidates.length === 0) return;
      if (event.key === "ArrowDown" && candidates.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex((idx) => Math.min(idx + 1, candidates.length - 1));
      } else if (event.key === "ArrowUp" && candidates.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex((idx) => Math.max(idx - 1, 0));
      } else if (matchesShortcut(event, "peek.openSplit")) {
        const chosen = candidates[activeIndex] ?? candidates[0];
        if (!chosen) return;
        event.preventDefault();
        event.stopPropagation();
        handleOpen(chosen, true);
      } else if (matchesShortcut(event, "peek.open")) {
        const chosen = candidates[activeIndex] ?? candidates[0];
        if (!chosen) return;
        event.preventDefault();
        event.stopPropagation();
        handleOpen(chosen, false);
      }
    },
    { capture: true },
  );

  const single = candidates.length === 1 ? candidates[0]! : null;
  const subject = target.surface === "commit" ? "commit" : "PR";
  const allNameMatches =
    candidates.length > 0 && candidates.every((cand) => (cand.match ?? "name") === "name");

  const rabbitHoleAction = (
    <Tooltip content={withShortcut("Trace value flow", "pr.rabbitHole")}>
      <Button variant="ghost" onClick={handleRabbitHole}>
        <Route size={13} aria-hidden="true" />
        Trace flow
      </Button>
    </Tooltip>
  );

  return (
    <HoverSurface
      id={id}
      role="dialog"
      aria-label={`Definition of ${effectiveName}`}
      position={target.position}
      variant="peek"
      onPointerEnter={NOOP}
      onPointerLeave={NOOP}
    >
      <div ref={cardRef} data-definition-peek="">
        {query.isPending ? (
          <div className={peekHeaderClass}>
            <LoadingLine text={`Looking up ${effectiveName}…`} size="sm" />
            <div className={peekActionsClass}>
              {rabbitHoleAction}
              <Button variant="ghost" onClick={handleFindUses}>
                Find uses
              </Button>
            </div>
          </div>
        ) : query.isError ? (
          <div className={peekHeaderClass}>
            <span className={peekEmptyClass}>Could not look up {effectiveName}</span>
            <div className={peekActionsClass}>
              <Button variant="ghost" onClick={() => void query.refetch()}>
                Retry
              </Button>
              {rabbitHoleAction}
              <Button variant="ghost" onClick={handleFindUses}>
                Find uses
              </Button>
            </div>
          </div>
        ) : single ? (
          <>
            <div className={peekHeaderClass}>
              <div className={peekHeaderMainClass}>
                <span className={peekLabelClass}>Definition</span>
                <span className={peekKindClass}>{single.kind}</span>
                <code className={peekPathClass}>
                  {single.path}:{single.line}
                </code>
                <PrStatusBadge status={single.prStatus} subject={subject} />
                {single.match === "name" && (
                  <span className={peekLabelClass}>· matched by name</span>
                )}
              </div>
              <div className={peekActionsClass}>
                <Button
                  variant="ghost"
                  onClick={(event) => handleOpen(single, event.metaKey || event.ctrlKey)}
                >
                  Open
                </Button>
                {rabbitHoleAction}
                <Button variant="ghost" onClick={handleFindUses}>
                  Find uses
                </Button>
              </div>
            </div>
            <DefinitionSnippet target={target} candidate={single} />
          </>
        ) : candidates.length > 1 ? (
          <>
            <div className={peekHeaderClass}>
              <div className={peekHeaderMainClass}>
                <span className={peekTitleClass}>
                  {candidates.length} definitions named{" "}
                  <code className={peekIdentClass}>{effectiveName}</code>
                  {allNameMatches ? " · matched by name" : ""}
                  {query.data && !query.data.complete
                    ? query.data.filesCapped
                      ? " · first 40 files"
                      : " · incomplete"
                    : ""}
                </span>
              </div>
              <div className={peekActionsClass}>
                {rabbitHoleAction}
                <Button variant="ghost" onClick={handleFindUses}>
                  Find uses
                </Button>
              </div>
            </div>
            <div className={peekListClass} role="listbox" aria-label="Definitions">
              {candidates.map((cand, idx) => (
                <button
                  key={`${cand.path}:${cand.line}:${cand.kind}:${idx}`}
                  type="button"
                  role="option"
                  aria-selected={idx === activeIndex}
                  data-candidate-index={idx}
                  className={peekCandidateRecipe({ active: idx === activeIndex })}
                  onMouseMove={(event) => {
                    if (pointerMoved(event)) setActiveIndex(idx);
                  }}
                  onClick={(event) => handleOpen(cand, event.metaKey || event.ctrlKey)}
                >
                  <span className={peekCandidateLeftClass}>
                    <code className={peekCandidateLocClass}>
                      {cand.path}:{cand.line}
                    </code>
                    <PrStatusBadge status={cand.prStatus} subject={subject} compact />
                    {!allNameMatches && (cand.match ?? "name") === "name" && (
                      <span className={peekLabelClass}>matched by name</span>
                    )}
                  </span>
                  <CandidateLinePreview
                    target={target}
                    candidate={cand}
                    fetchEnabled={idx < MAX_LIST_HIGHLIGHT_REQUESTS || idx === activeIndex}
                  />
                </button>
              ))}
            </div>
          </>
        ) : (
          <div className={peekHeaderClass}>
            <span className={peekEmptyClass}>
              No definition found for <code className={peekIdentClass}>{effectiveName}</code>
            </span>
            <div className={peekActionsClass}>
              {rabbitHoleAction}
              <Button variant="ghost" onClick={handleFindUses}>
                Find uses
              </Button>
            </div>
          </div>
        )}
        <div className={peekFooterClass}>
          {candidates.length > 1 && (
            <span className={peekKeyClass}>
              <Kbd>{`${formatChord({ key: "ArrowUp" })}${formatChord({ key: "ArrowDown" })}`}</Kbd>{" "}
              move
            </span>
          )}
          {candidates.length > 0 && (
            <>
              <span className={peekKeyClass}>
                <Kbd>{shortcutText("peek.open")}</Kbd>{" "}
                {target.surface === "blob" ? "open" : "open in diff"}
              </span>
              <span className={peekKeyClass}>
                <Kbd>{shortcutText("peek.openSplit")}</Kbd> open in split
              </span>
            </>
          )}
          <span className={peekKeyClass}>
            <Kbd>{shortcutText("peek.rabbitHole")}</Kbd> trace flow
          </span>
          <span className={peekKeyClass}>
            <Kbd>{shortcutText("peek.findUses")}</Kbd> find uses
          </span>
          <span className={peekKeyClass}>
            <Kbd>{formatChord({ key: "Escape" })}</Kbd> close
          </span>
        </div>
      </div>
    </HoverSurface>
  );
};

interface ActiveHoverUnderline {
  cell: HTMLElement;
  start: number;
  end: number;
  element: HTMLElement;
  synthetic: boolean;
}

const clearHoverRecord = (record: ActiveHoverUnderline | null): void => {
  if (!record) return;
  const { element, synthetic } = record;
  if (!element.isConnected) return;
  if (synthetic) {
    const parent = element.parentNode;
    const text = element.textContent ?? "";
    element.replaceWith(element.ownerDocument.createTextNode(text));
    parent?.normalize();
  } else {
    element.removeAttribute("data-def-hover");
  }
};

const applyHoverRecord = (token: ResolvedCellToken): ActiveHoverUnderline | null => {
  const { cell, ident, cellText } = token;
  const { textNodes, nodeStarts } = cellText;
  for (let i = 0; i < textNodes.length; i++) {
    const textNode = textNodes[i]!;
    const start = nodeStarts[i]!;
    const end = start + textNode.data.length;
    if (ident.start >= start && ident.end <= end) {
      const localStart = ident.start - start;
      const localEnd = ident.end - start;
      const parent = textNode.parentElement;
      if (
        localStart === 0 &&
        localEnd === textNode.data.length &&
        parent &&
        parent !== cell &&
        !parent.classList.contains("code-body")
      ) {
        parent.setAttribute("data-def-hover", "");
        return {
          cell,
          start: ident.start,
          end: ident.end,
          element: parent,
          synthetic: false,
        };
      }
      try {
        const doc = cell.ownerDocument;
        const range = doc.createRange();
        range.setStart(textNode, localStart);
        range.setEnd(textNode, localEnd);
        const span = doc.createElement("span");
        span.setAttribute("data-def-hover", "");
        span.setAttribute("data-def-hover-synthetic", "");
        range.surroundContents(span);
        return {
          cell,
          start: ident.start,
          end: ident.end,
          element: span,
          synthetic: true,
        };
      } catch {
        return null;
      }
    }
  }
  return null;
};

const lookupOfToken = (token: ResolvedCellToken): DefinitionLookup => ({
  surface: token.surface,
  commit: token.commit,
  scope: useUi.getState().scope,
  side: token.side,
  path: token.path,
  line: token.line,
  column: token.ident.start,
  ...(token.repoPath ? { repoPath: token.repoPath } : {}),
  ...(token.diffOid ? { diffOid: token.diffOid } : {}),
  ...(token.parent ? { parent: token.parent } : {}),
});

/** How long ⌘ rests on a token before its definition is fetched: a token only passed over asks nothing. */
const PRELOAD_REST_MS = 50;

interface DefinitionPreloader {
  /**
   * Fetches what a peek at `lookup` shows, after `delayMs`, in place of the
   * last one. The lookup already under way goes on.
   */
  start: (lookup: DefinitionLookup, delayMs: number) => void;
  /** Lets go of the preload; what an open peek waits for goes on. */
  drop: () => void;
}

const isSameLookup = (a: DefinitionLookup, b: DefinitionLookup): boolean =>
  a.line === b.line &&
  a.column === b.column &&
  a.path === b.path &&
  a.side === b.side &&
  a.commit === b.commit &&
  a.scope === b.scope;

/**
 * Has the peek ready for a ⌘-click while ⌘ rests on a token. A component of
 * its own, rendering nothing, so that what it reads (the session, the scope)
 * never re-renders the pane.
 */
const DefinitionPreload = ({ ref }: { ref: Ref<DefinitionPreloader> }): ReactNode => {
  const preloadDefinition = usePreloadDefinition();
  const preloadLines = usePreloadCandidateFileLines();
  const latest = useRef({ preloadDefinition, preloadLines });
  latest.current = { preloadDefinition, preloadLines };

  const [preloader] = useState((): DefinitionPreloader => {
    let current: { lookup: DefinitionLookup; drop: () => void } | null = null;
    const drop = (): void => {
      current?.drop();
      current = null;
    };
    return {
      start: (lookup, delayMs) => {
        if (current && isSameLookup(current.lookup, lookup)) return;
        drop();
        const at = latest.current;
        let release: (() => void) | null = null;
        let releaseLines: (() => void) | null = null;
        const timer = setTimeout(() => {
          release = at.preloadDefinition(lookup, ({ candidates }) => {
            // The snippet a peek at one definition shows; a list shows its rows without waiting.
            const [only, ...others] = candidates;
            if (only && others.length === 0) releaseLines = at.preloadLines(lookup, only.path);
          });
        }, delayMs);
        current = {
          lookup,
          drop: () => {
            clearTimeout(timer);
            release?.();
            releaseLines?.();
          },
        };
      },
      drop,
    };
  });
  useImperativeHandle(ref, () => preloader, [preloader]);
  // Another PR, snapshot or commit is shown (or none, any more): what was held was the last one's.
  useEffect(() => () => preloader.drop(), [preloader, preloadDefinition]);

  return null;
};

const SELECTION_ACTIONS_SIZE = { width: 264, height: 32 };

const selectionEndPosition = (
  token: ResolvedCellToken,
): { top?: number; bottom?: number; left: number; maxHeight?: number } => {
  const rangeRect = tokenRangeRect(token);
  const baseRect =
    rangeRect && (rangeRect.width > 0 || rangeRect.height > 0)
      ? { top: rangeRect.top, bottom: rangeRect.bottom, left: rangeRect.right }
      : (() => {
          const cellRect = token.cell.getBoundingClientRect();
          return { top: cellRect.top, bottom: cellRect.bottom, left: cellRect.left + 16 };
        })();
  const vw =
    typeof window !== "undefined"
      ? window.innerWidth || document.documentElement.clientWidth || 1024
      : 1024;
  const vh =
    typeof window !== "undefined"
      ? window.innerHeight || document.documentElement.clientHeight || 768
      : 768;
  const clamped = clampPeekPosition(baseRect, { width: vw, height: vh }, SELECTION_ACTIONS_SIZE);
  return {
    ...(clamped.bottom !== undefined ? { bottom: clamped.bottom } : { top: clamped.top }),
    left: clamped.left,
    maxHeight: clamped.maxHeight,
  };
};

const cssValue = (value: string): string =>
  typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");

/** The pane an occurrence was selected in. */
const occurrencePane = (at: OccurrenceAt): string => (at.kind === "blob" ? at.panelId : at.pane);

/** Whether `cell` is the cell an occurrence names: same surface, pane, file, side and line. */
const cellIsOccurrence = (cell: HTMLElement, at: OccurrenceAt): boolean => {
  const here = cellAt(cell);
  if (!here || here.kind !== at.kind || here.line !== at.line || here.path !== at.path) {
    return false;
  }
  if (occurrencePane(here) !== occurrencePane(at)) return false;
  if (here.kind === "blob" && at.kind === "blob") return here.rev === at.rev;
  return here.kind === "diff" && at.kind === "diff" && here.side === at.side;
};

const findOccurrenceCellInPane = (pane: HTMLElement, at: OccurrenceAt): HTMLElement | null => {
  const sel = (pane.ownerDocument.defaultView ?? window).getSelection();
  if (sel && !sel.isCollapsed && sel.anchorNode && pane.contains(sel.anchorNode)) {
    const directCell = codeCellOf(sel.anchorNode, sel.anchorOffset);
    if (directCell && cellIsOccurrence(directCell, at)) return directCell;
  }
  const escapedPath = cssValue(at.path);
  if (at.kind === "blob") {
    const table = `table[data-rev="${cssValue(at.rev)}"][data-path="${escapedPath}"]`;
    const direct = pane.querySelector<HTMLElement>(
      `${table} td[data-code-cell][data-line="${at.line}"]`,
    );
    return direct && cellIsOccurrence(direct, at) ? direct : null;
  }
  const attr = at.side === "LEFT" ? "data-left-key" : "data-right-key";
  const lineKey = `${at.side}:${at.line}`;
  const scopeRoot =
    pane.querySelector<HTMLElement>(`[data-section-path="${escapedPath}"]`) ??
    pane.querySelector<HTMLElement>(`table[data-path="${escapedPath}"]`) ??
    pane;
  const row = scopeRoot.querySelector<HTMLElement>(`tr[${attr}="${lineKey}"]`);
  if (!row) return null;
  return row.querySelector<HTMLElement>(
    `td[data-code-cell][data-side="${at.side}"], td[data-code-cell]:not([data-side])`,
  );
};

const resolveTokenFromOccurrence = (
  pane: HTMLElement,
  occurrence: OccurrenceState | null,
): ResolvedCellToken | null => {
  if (!occurrence || occurrence.slotKey === "" || !occurrence.wholeWord || !occurrence.at) {
    return null;
  }
  const paneId = pane.getAttribute("data-panel-id");
  if (paneId !== null && occurrencePane(occurrence.at) !== paneId) return null;

  const cell = findOccurrenceCellInPane(pane, occurrence.at);
  if (!cell) return null;
  const loc = cellLocationOf(cell);
  if (!loc) return null;
  const cellText = collectCellText(cell);
  const from = Math.min(occurrence.at.anchorOffset, occurrence.at.focusOffset);
  const to = Math.max(occurrence.at.anchorOffset, occurrence.at.focusOffset);
  if (from < 0 || to <= from || to > cellText.fullText.length) return null;

  const ident = identifierAt(cellText.fullText, from);
  if (!ident) return null;
  const exactSpan =
    (ident.start === from || (ident.start === from - 1 && cellText.fullText[from - 1] === "#")) &&
    ident.end === to;
  if (!exactSpan) return null;
  if (!isIdentifierEligible(cell, cellText, ident)) return null;

  return {
    cell,
    ...loc,
    column: ident.start,
    ident,
    cellText,
  };
};

const selectionOccurrenceKey = (occ: OccurrenceState | null): string | null => {
  if (!occ || occ.slotKey === "" || !occ.wholeWord || !occ.at) return null;
  const { at } = occ;
  const where = at.kind === "blob" ? `blob\0${at.rev}` : `diff\0${at.side}`;
  return `${occurrencePane(at)}\0${where}\0${at.path}\0${at.line}\0${at.anchorOffset}\0${at.focusOffset}`;
};

interface SelectionActionsTarget {
  key: string;
  token: ResolvedCellToken;
  anchorOffset: number;
  focusOffset: number;
  position: { top?: number; bottom?: number; left: number; maxHeight?: number };
}

const SelectionActionsBar = ({
  target,
  onDefinition,
  onFindUses,
  onRabbitHole,
}: {
  target: SelectionActionsTarget;
  onDefinition: () => void;
  onFindUses: () => void;
  onRabbitHole: () => void;
}): ReactNode => {
  const id = useId();
  return (
    <HoverSurface
      id={id}
      role="toolbar"
      aria-label={`Actions for ${target.token.ident.name}`}
      position={target.position}
      variant="selectionToolbar"
      onPointerEnter={NOOP}
      onPointerLeave={NOOP}
    >
      <div
        className={selectionActionsClass}
        data-selection-actions=""
        onMouseDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onMouseUp={(event) => {
          event.stopPropagation();
        }}
        onPointerDown={(event) => {
          event.stopPropagation();
        }}
        onPointerUp={(event) => {
          event.stopPropagation();
        }}
      >
        <Button variant="ghost" size="sm" onClick={onDefinition}>
          Definition
        </Button>
        <Button variant="ghost" size="sm" onClick={onFindUses}>
          Find uses
        </Button>
        <Button variant="ghost" size="sm" onClick={onRabbitHole}>
          <Route size={13} aria-hidden="true" />
          Trace flow
        </Button>
      </div>
    </HoverSurface>
  );
};

/** ⌘ or Ctrl alone: a click peeks at the definition. */
const isPeekModifier = (event: {
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): boolean => (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;

const isHoverModifier = (event: {
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): boolean => {
  const isAltShiftHover = event.altKey && event.shiftKey && !event.metaKey && !event.ctrlKey;
  return isPeekModifier(event) || isAltShiftHover;
};

/**
 * Delegated ⌘-hover / ⌥⇧-hover identifier underline, ⌘-click / F12 definition peek,
 * ⌥⇧-click / ⇧F12 Rabbit Hole trace, and settled single-identifier selection actions.
 */
export const useDefinitionPeek = (
  paneRef: RefObject<HTMLDivElement | null>,
  active: boolean,
): ReactNode => {
  const [peekTarget, setPeekTarget] = useState<DefinitionPeekTarget | null>(null);
  const [selectionTarget, setSelectionTarget] = useState<SelectionActionsTarget | null>(null);
  const dismissedSelectionKeyRef = useRef<string | null>(null);
  const peekOpenRef = useRef(false);
  peekOpenRef.current = peekTarget !== null;
  const selectionOpenRef = useRef(false);
  selectionOpenRef.current = selectionTarget !== null;
  const hoverRef = useRef<ActiveHoverUnderline | null>(null);
  const preloaderRef = useRef<DefinitionPreloader>(null);
  const lastCheckedCandidateRef = useRef<{
    cell: HTMLElement;
    start: number;
    end: number;
    rect: DOMRect | null;
  } | null>(null);
  const lastPointerRef = useRef<{
    target: EventTarget | null;
    clientX: number;
    clientY: number;
  } | null>(null);
  const pointerInsideRef = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;

  const occurrence = useUi((state) =>
    state.occurrence !== null &&
    state.occurrence.slotKey !== "" &&
    state.occurrence.wholeWord &&
    state.occurrence.at !== null
      ? state.occurrence
      : null,
  );

  const dismissCurrentSelectionTarget = useCallback((): void => {
    const curKey = selectionOccurrenceKey(useUi.getState().occurrence);
    if (curKey !== null) {
      dismissedSelectionKeyRef.current = curKey;
    }
    setSelectionTarget((prev) => {
      if (prev) dismissedSelectionKeyRef.current = prev.key;
      return null;
    });
  }, []);

  const clearHover = useCallback((): void => {
    if (hoverRef.current !== null) {
      clearHoverRecord(hoverRef.current);
      hoverRef.current = null;
    }
    lastCheckedCandidateRef.current = null;
  }, []);

  /** The pointer or ⌘ left the token: no click on it is coming. */
  const endHover = useCallback((): void => {
    preloaderRef.current?.drop();
    clearHover();
  }, [clearHover]);

  // Compute selection actions on settled occurrence state only (zero work per mousemove).
  useEffect(() => {
    const pane = paneRef.current;
    const key = selectionOccurrenceKey(occurrence);
    if (!pane || !occurrence || !occurrence.at || !key) {
      dismissedSelectionKeyRef.current = null;
      if (selectionOpenRef.current) setSelectionTarget(null);
      return;
    }
    if (dismissedSelectionKeyRef.current === key || peekOpenRef.current) {
      return;
    }
    const token = resolveTokenFromOccurrence(pane, occurrence);
    if (!token) {
      if (selectionOpenRef.current) setSelectionTarget(null);
      return;
    }
    setSelectionTarget({
      key,
      token,
      anchorOffset: occurrence.at.anchorOffset,
      focusOffset: occurrence.at.focusOffset,
      position: selectionEndPosition(token),
    });
  }, [paneRef, occurrence]);

  // Hide the selection toolbar as soon as a live selection ceases to be the settled
  // single-identifier selection (e.g. extended across cells or into multi-word text,
  // where `state.occurrence` intentionally retains the previous occurrence marks).
  useEffect(() => {
    // Close peek on file, scope, or folder-view change (F6).
    const unsubscribeUi = useUi.subscribe((state, prev) => {
      if (state.path !== prev.path || state.scope !== prev.scope || state.dir !== prev.dir) {
        if (peekOpenRef.current) setPeekTarget(null);
        dismissedSelectionKeyRef.current = null;
        if (selectionOpenRef.current) setSelectionTarget(null);
        endHover();
      }
    });

    const unsubscribeSettle = subscribeSettledSelection((settled) => {
      const pane = paneRef.current;
      const key = selectionOccurrenceKey(settled);
      if (!pane || !settled || !settled.at || !key) {
        dismissedSelectionKeyRef.current = null;
        if (selectionOpenRef.current) setSelectionTarget(null);
        return;
      }
      if (dismissedSelectionKeyRef.current === key || peekOpenRef.current) {
        return;
      }
      const token = resolveTokenFromOccurrence(pane, settled);
      if (!token) {
        if (selectionOpenRef.current) setSelectionTarget(null);
        return;
      }
      setSelectionTarget({
        key,
        token,
        anchorOffset: settled.at.anchorOffset,
        focusOffset: settled.at.focusOffset,
        position: selectionEndPosition(token),
      });
    });

    const onSelectionChange = (): void => {
      if (!selectionOpenRef.current) return;
      setSelectionTarget((current) => {
        if (!current) return null;
        if (
          !current.token.cell.isConnected ||
          !isSelectionInCellAt(current.token.cell, current.anchorOffset, current.focusOffset)
        ) {
          return null;
        }
        return current;
      });
    };

    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      unsubscribeUi();
      unsubscribeSettle();
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [paneRef, endHover]);

  const openForToken = useCallback(
    (token: ResolvedCellToken): void => {
      clearHover();
      dismissCurrentSelectionTarget();
      const position = tokenPosition(token);
      setPeekTarget({ ...lookupOfToken(token), name: token.ident.name, position });
    },
    [clearHover, dismissCurrentSelectionTarget],
  );

  const openRabbitHoleForToken = useCallback(
    (token: ResolvedCellToken): void => {
      clearHover();
      dismissCurrentSelectionTarget();
      setPeekTarget(null);
      const rangeRect = tokenRangeRect(token);
      const anchorRect: RabbitHoleAnchorRect =
        rangeRect && (rangeRect.width > 0 || rangeRect.height > 0)
          ? {
              top: rangeRect.top,
              bottom: rangeRect.bottom,
              left: rangeRect.left,
              right: rangeRect.right,
            }
          : (() => {
              const cellRect = token.cell.getBoundingClientRect();
              return {
                top: cellRect.top,
                bottom: cellRect.bottom,
                left: cellRect.left + 16,
                right: cellRect.right,
              };
            })();
      const seed: RabbitHoleSeed = {
        commit: token.commit,
        scope: useUi.getState().scope,
        path: token.path,
        line: token.line,
        column: token.ident.start,
        side: token.side,
        surface: token.surface,
        ...(token.repoPath ? { repoPath: token.repoPath } : {}),
        ...(token.diffOid ? { diffOid: token.diffOid } : {}),
        ...(token.parent ? { parent: token.parent } : {}),
        symbolHint: token.ident.name,
        anchorRect,
      };
      openRabbitHole(seed);
    },
    [clearHover, dismissCurrentSelectionTarget],
  );

  const verifyTokenAtPoint = useCallback(
    (token: ResolvedCellToken, clientX: number, clientY: number): boolean => {
      if (clientX === 0 && clientY === 0) return true;
      const prev = lastCheckedCandidateRef.current;
      let rect: DOMRect | null;
      if (
        prev &&
        prev.cell === token.cell &&
        prev.start === token.ident.start &&
        prev.end === token.ident.end
      ) {
        rect = prev.rect;
      } else {
        rect = tokenRangeRect(token);
        lastCheckedCandidateRef.current = {
          cell: token.cell,
          start: token.ident.start,
          end: token.ident.end,
          rect,
        };
      }
      return pointInsideTokenRect(rect, clientX, clientY);
    },
    [],
  );

  const attachedPaneRef = useRef<{ el: HTMLDivElement; cleanup: () => void } | null>(null);
  const updateHoverAt = useCallback(
    (
      target: EventTarget | null,
      clientX: number,
      clientY: number,
      /** When a click here would peek, how soon to fetch what it shows; else null. */
      preloadDelayMs: number | null,
    ): void => {
      const token = resolveTokenFromEventTarget(target, clientX, clientY);
      if (!token || !verifyTokenAtPoint(token, clientX, clientY)) {
        preloaderRef.current?.drop();
        clearHoverRecord(hoverRef.current);
        hoverRef.current = null;
        return;
      }
      if (preloadDelayMs === null) preloaderRef.current?.drop();
      else preloaderRef.current?.start(lookupOfToken(token), preloadDelayMs);
      const cur = hoverRef.current;
      if (
        cur &&
        cur.cell === token.cell &&
        cur.start === token.ident.start &&
        cur.end === token.ident.end &&
        cur.element.isConnected
      ) {
        return;
      }
      if (hoverRef.current !== null) {
        clearHoverRecord(hoverRef.current);
        hoverRef.current = null;
      }
      hoverRef.current = applyHoverRecord(token);
    },
    [verifyTokenAtPoint],
  );
  /** A modifier went down or up: what the token under the resting pointer is now hovered as. */
  const updateHoverForKeys = useCallback(
    (event: KeyboardEvent): void => {
      if (!isHoverModifier(event)) {
        endHover();
      } else if (pointerInsideRef.current && lastPointerRef.current) {
        const { target, clientX, clientY } = lastPointerRef.current;
        if (target instanceof Node && paneRef.current?.contains(target)) {
          updateHoverAt(target, clientX, clientY, isPeekModifier(event) ? 0 : null);
        }
      }
    },
    [paneRef, endHover, updateHoverAt],
  );
  const callbacksRef = useRef({
    clearHover,
    endHover,
    openForToken,
    openRabbitHoleForToken,
    verifyTokenAtPoint,
    updateHoverAt,
    updateHoverForKeys,
  });
  callbacksRef.current = {
    clearHover,
    endHover,
    openForToken,
    openRabbitHoleForToken,
    verifyTokenAtPoint,
    updateHoverAt,
    updateHoverForKeys,
  };

  // Syncs delegated listeners to `paneRef.current` whenever the host DOM node
  // mounts, swaps, or unmounts (e.g. after async detail loading in CommitViewer)
  // without triggering an extra React render pass.
  useEffect(() => {
    const pane = paneRef.current;
    if (attachedPaneRef.current?.el === pane) return;
    attachedPaneRef.current?.cleanup();
    attachedPaneRef.current = null;
    if (!pane) return;

    const onMouseMove = (event: MouseEvent): void => {
      pointerInsideRef.current = true;
      lastPointerRef.current = {
        target: event.target,
        clientX: event.clientX,
        clientY: event.clientY,
      };
      if (!isHoverModifier(event)) {
        callbacksRef.current.endHover();
        return;
      }
      callbacksRef.current.updateHoverAt(
        event.target,
        event.clientX,
        event.clientY,
        isPeekModifier(event) ? PRELOAD_REST_MS : null,
      );
    };

    const onMouseLeave = (): void => {
      pointerInsideRef.current = false;
      callbacksRef.current.endHover();
    };

    const onScroll = (): void => {
      callbacksRef.current.endHover();
      if (peekOpenRef.current) setPeekTarget(null);
      if (selectionOpenRef.current) setSelectionTarget(null);
    };

    const onClick = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      const isAltShift = event.altKey && event.shiftKey && !event.metaKey && !event.ctrlKey;
      const isModClick = (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey;
      if (!isAltShift && !isModClick) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      // A ⌘-click lands on the underline ⌘-hover drew. A synthetic underline
      // is our own span, and clearing it detaches it, so the token is
      // resolved from the element it sat in.
      const underline = hoverRef.current?.synthetic ? hoverRef.current.element : null;
      const target =
        underline && event.target instanceof Node && underline.contains(event.target)
          ? underline.parentNode
          : event.target;
      callbacksRef.current.clearHover();
      const token = resolveTokenFromEventTarget(target, event.clientX, event.clientY);
      if (!token || !callbacksRef.current.verifyTokenAtPoint(token, event.clientX, event.clientY)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (isAltShift) {
        callbacksRef.current.openRabbitHoleForToken(token);
      } else {
        callbacksRef.current.openForToken(token);
      }
    };

    const onKeyUp = (event: KeyboardEvent): void => {
      callbacksRef.current.updateHoverForKeys(event);
    };

    const onBlur = (): void => {
      pointerInsideRef.current = false;
      callbacksRef.current.endHover();
    };

    pane.addEventListener("mousemove", onMouseMove);
    pane.addEventListener("mouseleave", onMouseLeave);
    pane.addEventListener("scroll", onScroll, { capture: true, passive: true });
    pane.addEventListener("click", onClick, true);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);

    attachedPaneRef.current = {
      el: pane,
      cleanup: () => {
        pointerInsideRef.current = false;
        callbacksRef.current.endHover();
        pane.removeEventListener("mousemove", onMouseMove);
        pane.removeEventListener("mouseleave", onMouseLeave);
        pane.removeEventListener("scroll", onScroll, true);
        pane.removeEventListener("click", onClick, true);
        window.removeEventListener("keyup", onKeyUp);
        window.removeEventListener("blur", onBlur);
      },
    };
  });

  useEffect(
    () => () => {
      attachedPaneRef.current?.cleanup();
      attachedPaneRef.current = null;
    },
    [],
  );

  const resolveActiveToken = useCallback(
    (pane: HTMLElement): ResolvedCellToken | null => {
      let token: ResolvedCellToken | null = null;
      if (lastPointerRef.current) {
        const { target, clientX, clientY } = lastPointerRef.current;
        if (target instanceof Node && pane.contains(target)) {
          const candidate = resolveTokenFromEventTarget(target, clientX, clientY);
          if (candidate && verifyTokenAtPoint(candidate, clientX, clientY)) {
            token = candidate;
          }
        }
      }
      if (!token) {
        token = resolveTokenFromSelection(pane);
      }
      if (!token) {
        token = resolveTokenFromFocusedLine(pane);
      }
      return token;
    },
    [verifyTokenAtPoint],
  );

  useEffect(() => {
    return registerRabbitHoleTrigger(() => {
      const pane = paneRef.current;
      if (!pane || !activeRef.current) return false;
      const selToken = resolveTokenFromSelection(pane);
      const token = selToken ?? resolveActiveToken(pane);
      if (!token) return false;
      openRabbitHoleForToken(token);
      return true;
    });
  }, [paneRef, resolveActiveToken, openRabbitHoleForToken]);

  useDocumentShortcuts((event: KeyboardEvent): void => {
    const pane = paneRef.current;
    if (pane) updateHoverForKeys(event);
    const isPeek = matchesShortcut(event, "pr.definitionPeek");
    const isRabbit = matchesShortcut(event, "pr.rabbitHole");
    if (!pane || (!isPeek && !isRabbit) || !activeRef.current) {
      return;
    }
    const ui = useUi.getState();
    const activePanel = ui.panels.panels.find((p) => p.id === ui.panels.active);
    if (
      !canRunShortcutScope("code", event, {
        activeModal: ui.activeModal,
        drawerOpen: ui.drawerOpen,
        lightboxOpen: ui.lightboxImage !== null,
        sessionsMenuOpen: ui.sessionsMenuOpen,
        prReady: true,
        hasPr: ui.pr !== null || ui.activeCommit === null,
        inCommitTab: ui.activeCommit !== null,
        activePanelKind: activePanel ? (activePanel.kind ?? "diff") : "diff",
      })
    ) {
      return;
    }
    const targetEl = event.target instanceof HTMLElement ? event.target : null;
    if (isTypingTarget(targetEl)) return;

    clearHover();
    const token = resolveActiveToken(pane);
    if (!token) return;
    event.preventDefault();
    event.stopPropagation();
    if (isRabbit) {
      openRabbitHoleForToken(token);
    } else {
      openForToken(token);
    }
  });

  const closePeek = useCallback(() => setPeekTarget(null), []);

  const handleSelectionDefinition = useCallback(() => {
    if (!selectionTarget) return;
    const { token } = selectionTarget;
    setSelectionTarget(null);
    openForToken(token);
  }, [selectionTarget, openForToken]);

  const handleSelectionFindUses = useCallback(() => {
    if (!selectionTarget) return;
    const { name } = selectionTarget.token.ident;
    dismissCurrentSelectionTarget();
    openFindUses(name);
  }, [selectionTarget, dismissCurrentSelectionTarget]);

  const handleSelectionRabbitHole = useCallback(() => {
    if (!selectionTarget) return;
    const { token } = selectionTarget;
    setSelectionTarget(null);
    openRabbitHoleForToken(token);
  }, [selectionTarget, openRabbitHoleForToken]);

  return (
    <>
      <DefinitionPreload ref={preloaderRef} />
      {peekTarget ? (
        <DefinitionPeekCard target={peekTarget} onClose={closePeek} />
      ) : selectionTarget ? (
        <SelectionActionsBar
          target={selectionTarget}
          onDefinition={handleSelectionDefinition}
          onFindUses={handleSelectionFindUses}
          onRabbitHole={handleSelectionRabbitHole}
        />
      ) : null}
    </>
  );
};
