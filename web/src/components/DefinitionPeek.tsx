// Definition peek and ⌘-hover / ⌘-click / F12 in code cells (spec §4): the PR
// diff, a file at a revision, and a commit's diff alike.
//
// Performance discipline (AGENTS.md §2):
// - `mousemove` does zero DOM traversal and zero React state updates unless ⌘/Ctrl
//   is held; while ⌘/Ctrl is held it marks the hovered identifier span in-place
//   with `data-def-hover` without calling `setState`, and checks token range
//   bounds at most once when the candidate token changes.

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { DefinitionCandidate, Side } from "@purr/api-types";
import { escapeHtml } from "@purr/highlight";
import { identifierAt, type IdentifierSpan } from "@purr/symbols";

import { jumpToDefinition } from "../actions.ts";
import { cx } from "../lib/cx.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { fileInScope } from "../lib/files.ts";
import { isTypingTarget } from "../lib/keyTarget.ts";
import {
  canRunShortcutScope,
  formatChord,
  hasNonExclusiveModal,
  matchesShortcut,
  shortcutText,
  useDocumentShortcuts,
} from "../lib/shortcuts.ts";
import { sanitizeHtml } from "../lib/sanitizeHtml.ts";
import {
  cellAt,
  codeCellOf,
  isSelectionInCellAt,
  subscribeSettledSelection,
} from "../lib/selectionOccurrences.ts";
import { useBlobHighlight } from "../lib/useBlobHighlight.ts";
import { useDefinition } from "../queries/definition.ts";
import { useBlob, useConsumerSession, type DefinitionParams } from "../queries.ts";
import { openFindUses, useUi, type OccurrenceAt, type OccurrenceState } from "../store.ts";
import { Button } from "../ui/Button/Button.tsx";
import { Kbd } from "../ui/Kbd/Kbd.tsx";
import { HoverSurface } from "./Hovercard.tsx";
import { LoadingLine } from "./Spinner.tsx";
import styles from "./DefinitionPeek.module.css";

const SNIPPET_LINES = 6;
export const MAX_LIST_HIGHLIGHT_REQUESTS = 8;
const PEEK_MAX_WIDTH = 680;
const PEEK_ESTIMATED_HEIGHT = 240;
const VIEWPORT_MARGIN = 12;
const PEEK_GAP = 4;
const BACKGROUND_HIGHLIGHT = { priority: "background" } as const;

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

export interface DefinitionPeekTarget extends DefinitionParams {
  side: Side;
  name: string;
  surface: DefinitionSurface;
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
      if (node.classList.contains("marker") || node.classList.contains("chip-cluster")) {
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

interface CaretPointDoc {
  caretPositionFromPoint?: (
    x: number,
    y: number,
  ) => { offsetNode: Node | null; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
}

const caretOffsetInCell = (
  cell: HTMLElement,
  { textNodes, nodeStarts }: CodeCellText,
  clientX: number,
  clientY: number,
): number | null => {
  if (clientX === 0 && clientY === 0) return null;
  const doc = cell.ownerDocument as Document & CaretPointDoc;
  let node: Node | null = null;
  let offset = 0;
  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos?.offsetNode) {
      node = pos.offsetNode;
      offset = pos.offset;
    }
  } else if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  }
  if (!node || !cell.contains(node)) return null;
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
  owner?: string;
  repo?: string;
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

const repoOfTable = (table: HTMLElement): { owner?: string; repo?: string } => ({
  ...(table.dataset.owner ? { owner: table.dataset.owner } : {}),
  ...(table.dataset.repo ? { repo: table.dataset.repo } : {}),
});

const cellLocationOf = (cell: HTMLElement): CellLocation | null => {
  if (cell.classList.contains("md-prose-cell")) return null;
  const table = cell.closest<HTMLElement>("table");
  if (!table || table.classList.contains("md-diff-table")) return null;

  const commitOid = table.dataset.commit;
  if (commitOid) {
    const side: Side = cell.getAttribute("data-side") === "LEFT" ? "LEFT" : "RIGHT";
    const line = positiveLine(cell.getAttribute("data-line"));
    const path =
      (side === "LEFT" ? table.dataset.oldPath || table.dataset.path : table.dataset.path) ?? "";
    if (line === null || !path) return null;
    const parent = table.dataset.parent || undefined;
    return {
      surface: "commit",
      path,
      side,
      line,
      commit: side === "LEFT" ? (parent ?? `${commitOid}^`) : commitOid,
      ...repoOfTable(table),
      diffOid: commitOid,
      ...(parent ? { parent } : {}),
    };
  }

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
    (side === "LEFT" ? (table.dataset.oldPath ?? table.dataset.path) : table.dataset.path) ?? "";
  if (!path) return null;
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

const PrStatusBadge = ({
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
      <span className={cx(styles["peek-badge"], styles["peek-badge-added"])} data-pr-status="added">
        {compact ? "A" : `A added in this ${subject}`}
      </span>
    );
  }
  return (
    <span
      className={cx(styles["peek-badge"], styles["peek-badge-modified"])}
      data-pr-status="modified"
    >
      {compact ? "M" : `M modified in this ${subject}`}
    </span>
  );
};

/**
 * Resolves syntax-highlighted HTML lines (or plain-text fallback lines) for a
 * file at `commit` through the standard `useBlobHighlight` and `useBlob` queries,
 * in the target's repository (else the commit tab's, else the PR's).
 * Only a PR diff's RIGHT side names the scope file's blob: on `LEFT`, and on
 * a blob or commit surface (another revision than the scope's), `blob` is
 * `""`, so `useBlobHighlight` never mismatches it (F7).
 */
const useCandidateFileLines = (
  target: Pick<DefinitionPeekTarget, "commit" | "side" | "surface" | "owner" | "repo">,
  path: string,
  enabled = true,
): { htmlLines: readonly string[] | null; plainLines: readonly string[] | null } => {
  const { commit, side, surface } = target;
  const pr = useUi((state) => state.pr);
  const activeCommit = useUi((state) => state.activeCommit);
  const scope = useUi((state) => state.scope);
  const session = useConsumerSession();
  const owner = target.owner || activeCommit?.owner || pr?.owner || "";
  const repo = target.repo || activeCommit?.repo || pr?.repo || "";
  const repoRef = useMemo(() => (owner && repo ? { owner, repo } : undefined), [owner, repo]);

  const scopeFile = useMemo(
    () =>
      session && side === "RIGHT" && surface === "diff" ? fileInScope(session, scope, path) : null,
    [session, side, surface, scope, path],
  );
  const highlightSide = useMemo(
    () =>
      enabled
        ? {
            blob: side === "LEFT" ? "" : (scopeFile?.blob ?? ""),
            rev: commit,
            path,
          }
        : null,
    [enabled, side, scopeFile?.blob, commit, path],
  );
  const htmlLines = useBlobHighlight(highlightSide, repoRef, BACKGROUND_HIGHLIGHT);

  const blob = useBlob(owner, repo, path, commit, enabled && htmlLines === null);

  return {
    htmlLines,
    plainLines: blob.data?.lines ?? null,
  };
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
    <div className={styles["peek-snippet"]} data-definition-snippet="">
      {rows.map((row) => (
        <div
          key={row.line}
          data-snippet-line={row.line}
          className={cx(
            styles["peek-snippet-row"],
            row.line === candidate.line && styles["peek-snippet-row-target"],
          )}
        >
          <span className={styles["peek-snippet-num"]}>{row.line}</span>
          <span
            className={styles["peek-snippet-code"]}
            dangerouslySetInnerHTML={{ __html: row.html }}
          />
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
        className={styles["peek-candidate-preview"]}
        dangerouslySetInnerHTML={{ __html: sanitizeHtml(rawHtml.trim()) }}
      />
    );
  }
  if (plainText !== undefined) {
    return <span className={styles["peek-candidate-preview"]}>{plainText.trim()}</span>;
  }
  return (
    <span className={styles["peek-candidate-preview"]}>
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
          searchPanelOpen: ui.searchPanelOpen,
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

  return (
    <HoverSurface
      id={id}
      role="dialog"
      aria-label={`Definition of ${effectiveName}`}
      position={target.position}
      className={styles["peek-surface"]}
      onPointerEnter={NOOP}
      onPointerLeave={NOOP}
    >
      <div ref={cardRef} data-definition-peek="">
        {query.isPending ? (
          <div className={styles["peek-header"]}>
            <LoadingLine text={`Looking up ${effectiveName}…`} size="sm" />
            <div className={styles["peek-actions"]}>
              <Button variant="ghost" onClick={handleFindUses}>
                Find uses
              </Button>
            </div>
          </div>
        ) : query.isError ? (
          <div className={styles["peek-header"]}>
            <span className={styles["peek-empty"]}>Could not look up {effectiveName}</span>
            <div className={styles["peek-actions"]}>
              <Button variant="ghost" onClick={() => void query.refetch()}>
                Retry
              </Button>
              <Button variant="ghost" onClick={handleFindUses}>
                Find uses
              </Button>
            </div>
          </div>
        ) : single ? (
          <>
            <div className={styles["peek-header"]}>
              <div className={styles["peek-header-main"]}>
                <span className={styles["peek-label"]}>Definition</span>
                <span className={styles["peek-kind"]}>{single.kind}</span>
                <code className={styles["peek-path"]}>
                  {single.path}:{single.line}
                </code>
                <PrStatusBadge status={single.prStatus} subject={subject} />
                {single.match === "name" && (
                  <span className={styles["peek-label"]}>· matched by name</span>
                )}
              </div>
              <div className={styles["peek-actions"]}>
                <Button
                  variant="ghost"
                  onClick={(event) => handleOpen(single, event.metaKey || event.ctrlKey)}
                >
                  Open
                </Button>
                <Button variant="ghost" onClick={handleFindUses}>
                  Find uses
                </Button>
              </div>
            </div>
            <DefinitionSnippet target={target} candidate={single} />
          </>
        ) : candidates.length > 1 ? (
          <>
            <div className={styles["peek-header"]}>
              <div className={styles["peek-header-main"]}>
                <span className={styles["peek-title"]}>
                  {candidates.length} definitions named{" "}
                  <code className={styles["peek-ident"]}>{effectiveName}</code>
                  {allNameMatches ? " · matched by name" : ""}
                  {query.data && !query.data.complete
                    ? query.data.filesCapped
                      ? " · first 40 files"
                      : " · incomplete"
                    : ""}
                </span>
              </div>
              <div className={styles["peek-actions"]}>
                <Button variant="ghost" onClick={handleFindUses}>
                  Find uses
                </Button>
              </div>
            </div>
            <div className={styles["peek-list"]} role="listbox" aria-label="Definitions">
              {candidates.map((cand, idx) => (
                <button
                  key={`${cand.path}:${cand.line}:${cand.kind}:${idx}`}
                  type="button"
                  role="option"
                  aria-selected={idx === activeIndex}
                  data-candidate-index={idx}
                  className={cx(
                    styles["peek-candidate"],
                    idx === activeIndex && styles["peek-candidate-active"],
                  )}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={(event) => handleOpen(cand, event.metaKey || event.ctrlKey)}
                >
                  <span className={styles["peek-candidate-left"]}>
                    <code className={styles["peek-candidate-loc"]}>
                      {cand.path}:{cand.line}
                    </code>
                    <PrStatusBadge status={cand.prStatus} subject={subject} compact />
                    {!allNameMatches && (cand.match ?? "name") === "name" && (
                      <span className={styles["peek-label"]}>matched by name</span>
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
          <div className={styles["peek-header"]}>
            <span className={styles["peek-empty"]}>
              No definition found for <code className={styles["peek-ident"]}>{effectiveName}</code>
            </span>
            <div className={styles["peek-actions"]}>
              <Button variant="ghost" onClick={handleFindUses}>
                Find uses
              </Button>
            </div>
          </div>
        )}
        <div className={styles["peek-footer"]}>
          {candidates.length > 1 && (
            <span className={styles["peek-key"]}>
              <Kbd>{`${formatChord({ key: "ArrowUp" })}${formatChord({ key: "ArrowDown" })}`}</Kbd>{" "}
              move
            </span>
          )}
          {candidates.length > 0 && (
            <>
              <span className={styles["peek-key"]}>
                <Kbd>{shortcutText("peek.open")}</Kbd>{" "}
                {target.surface === "blob" ? "open" : "open in diff"}
              </span>
              <span className={styles["peek-key"]}>
                <Kbd>{shortcutText("peek.openSplit")}</Kbd> open in split
              </span>
            </>
          )}
          <span className={styles["peek-key"]}>
            <Kbd>{shortcutText("peek.findUses")}</Kbd> find uses
          </span>
          <span className={styles["peek-key"]}>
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

const SELECTION_ACTIONS_SIZE = { width: 168, height: 32 };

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
  if (here.kind === "commit" && at.kind === "commit") {
    return here.oid === at.oid && here.side === at.side;
  }
  return here.kind === "diff" && at.kind === "diff" && here.side === at.side;
};

const findOccurrenceCellInPane = (pane: HTMLElement, at: OccurrenceAt): HTMLElement | null => {
  const sel = (pane.ownerDocument.defaultView ?? window).getSelection();
  if (sel && !sel.isCollapsed && sel.anchorNode && pane.contains(sel.anchorNode)) {
    const directCell = codeCellOf(sel.anchorNode, sel.anchorOffset);
    if (directCell && cellIsOccurrence(directCell, at)) return directCell;
  }
  const escapedPath = cssValue(at.path);
  if (at.kind === "blob" || at.kind === "commit") {
    const table =
      at.kind === "blob"
        ? `table[data-rev="${cssValue(at.rev)}"][data-path="${escapedPath}"]`
        : `table[data-commit="${cssValue(at.oid)}"][data-path="${escapedPath}"]`;
    const side = at.kind === "commit" ? `[data-side="${at.side}"]` : "";
    const cell = pane.querySelector<HTMLElement>(
      `${table} td[data-code-cell][data-line="${at.line}"]${side}`,
    );
    return cell && cellIsOccurrence(cell, at) ? cell : null;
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
  const where =
    at.kind === "blob"
      ? `blob\0${at.rev}`
      : at.kind === "commit"
        ? `commit\0${at.oid}\0${at.side}`
        : `diff\0${at.side}`;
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
}: {
  target: SelectionActionsTarget;
  onDefinition: () => void;
  onFindUses: () => void;
}): ReactNode => {
  const id = useId();
  return (
    <HoverSurface
      id={id}
      role="toolbar"
      aria-label={`Actions for ${target.token.ident.name}`}
      position={target.position}
      className={styles["selection-actions-surface"]}
      onPointerEnter={NOOP}
      onPointerLeave={NOOP}
    >
      <div
        className={styles["selection-actions"]}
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
      </div>
    </HoverSurface>
  );
};

/**
 * Delegated ⌘-hover identifier underline, ⌘-click / F12 definition peek, and
 * settled single-identifier selection actions ("Definition" / "Find uses") for
 * a pane of code tables: a PR diff, a file at a revision, or a commit's diff.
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
        clearHover();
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
  }, [paneRef, clearHover]);

  const openForToken = useCallback(
    (token: ResolvedCellToken): void => {
      clearHover();
      dismissCurrentSelectionTarget();
      const position = tokenPosition(token);
      setPeekTarget({
        surface: token.surface,
        commit: token.commit,
        scope: useUi.getState().scope,
        side: token.side,
        path: token.path,
        line: token.line,
        column: token.ident.start,
        name: token.ident.name,
        ...(token.owner ? { owner: token.owner } : {}),
        ...(token.repo ? { repo: token.repo } : {}),
        ...(token.diffOid ? { diffOid: token.diffOid } : {}),
        ...(token.parent ? { parent: token.parent } : {}),
        position,
      });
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
  const callbacksRef = useRef({ clearHover, openForToken, verifyTokenAtPoint });
  callbacksRef.current = { clearHover, openForToken, verifyTokenAtPoint };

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
      lastPointerRef.current = {
        target: event.target,
        clientX: event.clientX,
        clientY: event.clientY,
      };
      if (!event.metaKey && !event.ctrlKey) {
        callbacksRef.current.clearHover();
        return;
      }
      const token = resolveTokenFromEventTarget(event.target, event.clientX, event.clientY);
      if (!token || !callbacksRef.current.verifyTokenAtPoint(token, event.clientX, event.clientY)) {
        if (hoverRef.current !== null) {
          clearHoverRecord(hoverRef.current);
          hoverRef.current = null;
        }
        return;
      }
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
    };

    const onMouseLeave = (): void => {
      callbacksRef.current.clearHover();
    };

    const onScroll = (): void => {
      callbacksRef.current.clearHover();
      if (peekOpenRef.current) setPeekTarget(null);
      if (selectionOpenRef.current) setSelectionTarget(null);
    };

    const onClick = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      callbacksRef.current.clearHover();
      const token = resolveTokenFromEventTarget(event.target, event.clientX, event.clientY);
      if (!token || !callbacksRef.current.verifyTokenAtPoint(token, event.clientX, event.clientY)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      callbacksRef.current.openForToken(token);
    };

    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.key === "Meta" || event.key === "Control" || (!event.metaKey && !event.ctrlKey)) {
        callbacksRef.current.clearHover();
      }
    };

    const onBlur = (): void => {
      callbacksRef.current.clearHover();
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
        callbacksRef.current.clearHover();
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

  useDocumentShortcuts((event: KeyboardEvent): void => {
    const pane = paneRef.current;
    if (!pane || !matchesShortcut(event, "pr.definitionPeek") || !activeRef.current) {
      return;
    }
    const ui = useUi.getState();
    const activePanel = ui.panels.panels.find((p) => p.id === ui.panels.active);
    if (
      !canRunShortcutScope("code", event, {
        activeModal: ui.activeModal,
        drawerOpen: ui.drawerOpen,
        searchPanelOpen: ui.searchPanelOpen,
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
    if (!token) return;
    event.preventDefault();
    event.stopPropagation();
    openForToken(token);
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

  if (peekTarget) {
    return <DefinitionPeekCard target={peekTarget} onClose={closePeek} />;
  }
  if (selectionTarget) {
    return (
      <SelectionActionsBar
        target={selectionTarget}
        onDefinition={handleSelectionDefinition}
        onFindUses={handleSelectionFindUses}
      />
    );
  }
  return null;
};
