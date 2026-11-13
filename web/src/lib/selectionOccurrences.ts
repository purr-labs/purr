// Publishes the reader's settled code-cell text selection to the UI store so
// every rendered code row containing the term marks all occurrences in its HTML
// (the same `<mark>` path ⌘F uses, avoiding WebKit's broken CSS Custom Highlight
// API). When the selected cell itself re-renders with `<mark class="occurrence">`
// (or unmarks on Escape), its `RestoreSelection` layout effect restores the DOM
// Selection to its recorded plain-text anchor/focus offsets before paint. A
// non-collapsed selection that doesn't qualify leaves the current marks
// untouched until the selection collapses, on purpose (rewriting a line under a
// live selection moves it).

import { useEffect, useLayoutEffect, useRef } from "react";
import type { Side } from "@purr/api-types";

import {
  sameCell,
  setOccurrence,
  useUi,
  type CellIdentity,
  type OccurrenceAt,
  type OccurrenceState,
} from "../store.ts";
import { createSegmentCache, EMPTY_SEGMENTS } from "./findMarks.ts";
import type { Segment } from "./intraline.ts";

export const SELECTION_DEBOUNCE_MS = 150;
export const MIN_TERM_LENGTH = 2;
export const MAX_TERM_LENGTH = 200;
/** Sentinel returned for the `at` cell after Escape clears `slotKey`, keeping `RestoreSelection` mounted while unmarked. */
export const RESTORE_ONLY_KEY = "\t";

const IDENTIFIER_RE = /^[\p{L}\p{N}_$]+$/u;
const WORD_CHAR_RE = /[\p{L}\p{N}_$]/u;
const NON_WHITESPACE_RE = /\S/;

export interface QualifiedTerm {
  readonly term: string;
  readonly wholeWord: boolean;
}

const hasWordCharBefore = (text: string, index: number): boolean => {
  if (index <= 0) return false;
  const low = text.charCodeAt(index - 1);
  const start = low >= 0xdc00 && low <= 0xdfff && index >= 2 ? index - 2 : index - 1;
  const cp = text.codePointAt(start);
  return cp !== undefined && WORD_CHAR_RE.test(String.fromCodePoint(cp));
};

const hasWordCharAfter = (text: string, index: number): boolean => {
  if (index >= text.length) return false;
  const cp = text.codePointAt(index);
  return cp !== undefined && WORD_CHAR_RE.test(String.fromCodePoint(cp));
};

/** Whether `term` is a single identifier-ish word (`/^[\\p{L}\\p{N}_$]+$/u`). */
export const isIdentifierTerm = (term: string): boolean => IDENTIFIER_RE.test(term);

/**
 * Validates a raw selection string against the occurrence-highlight term rules:
 * not trimmed, contains a non-whitespace character, length 2–200, no newline.
 * Whole-word matching applies only when `raw` is a single identifier-ish word
 * AND `wordBounded` (whether the selection itself sits on word boundaries in
 * its cell) is true.
 */
export const qualifySelectionTerm = (
  raw: string,
  wordBounded: boolean = true,
): QualifiedTerm | null => {
  if (raw.length < MIN_TERM_LENGTH || raw.length > MAX_TERM_LENGTH) return null;
  if (raw.includes("\n") || raw.includes("\r")) return null;
  if (!NON_WHITESPACE_RE.test(raw)) return null;
  return {
    term: raw,
    wholeWord: wordBounded && IDENTIFIER_RE.test(raw),
  };
};

/**
 * Literal, case-sensitive match offsets of `term` inside `text`.
 * When `wholeWord` is true (defaulting to whether `term` is an identifier word),
 * matches must not border another `[\p{L}\p{N}_$]` character.
 */
export const findOccurrenceOffsets = (
  text: string,
  term: string,
  wholeWord: boolean = isIdentifierTerm(term),
): Segment[] => {
  if (term.length === 0 || text.length < term.length) return [];
  const matches: Segment[] = [];
  let pos = 0;
  const limit = text.length - term.length;
  while (pos <= limit) {
    const idx = text.indexOf(term, pos);
    if (idx === -1) break;
    const end = idx + term.length;
    if (!wholeWord || (!hasWordCharBefore(text, idx) && !hasWordCharAfter(text, end))) {
      matches.push({ start: idx, end });
      pos = end;
    } else {
      pos = idx + 1;
    }
  }
  return matches;
};

export const occurrenceSlotKey = (term: string, wholeWord: boolean): string =>
  `${wholeWord ? "1" : "0"}:${term}`;

const cachedOccurrenceSegments = createSegmentCache(
  (slotKey) => ({ wholeWord: slotKey[0] === "1", term: slotKey.slice(2) }),
  (text, { term, wholeWord }) =>
    text.includes(term) ? findOccurrenceOffsets(text, term, wholeWord) : [],
);

/**
 * Pure, reference-stable plain-text segments for every occurrence of `(term, wholeWord)`
 * in `text` (keyed like `findSegments` so `occurrenceMarkedHtml`'s WeakMap hits).
 */
export const occurrenceSegments = (
  text: string,
  term: string,
  wholeWord: boolean = isIdentifierTerm(term),
): readonly Segment[] => {
  if (term.length === 0 || text.length < term.length) return EMPTY_SEGMENTS;
  return cachedOccurrenceSegments(occurrenceSlotKey(term, wholeWord), text);
};

/** Resolves cached segments directly from a slot key (`"1:term"` / `"0:term"` / `""` / `RESTORE_ONLY_KEY`). */
export const occurrenceSegmentsForKey = (text: string, key: string): readonly Segment[] => {
  if (key.length <= 2) return EMPTY_SEGMENTS;
  return cachedOccurrenceSegments(key, text);
};

/**
 * Returns `occurrence.slotKey` when `occurrence` has an active term and `text`
 * contains at least one match for `(occurrence.term, occurrence.wholeWord)`, else `""`.
 */
export const occurrenceKeyForText = (occurrence: OccurrenceState | null, text: string): string => {
  if (
    occurrence === null ||
    occurrence.slotKey === "" ||
    text.length < occurrence.term.length ||
    !text.includes(occurrence.term)
  ) {
    return "";
  }
  if (occurrence.wholeWord && cachedOccurrenceSegments(occurrence.slotKey, text).length === 0) {
    return "";
  }
  return occurrence.slotKey;
};

/**
 * Per-cell occurrence key: returns `occurrenceKeyForText` when a term is active,
 * or `RESTORE_ONLY_KEY` for the `at` cell when Escape cleared the term (`slotKey === ""`)
 * so `RestoreSelection` stays mounted across the unmarked re-render.
 */
export const occurrenceKeyForCell = (
  occurrence: OccurrenceState | null,
  text: string,
  cell: CellIdentity,
): string => {
  if (occurrence === null) return "";
  if (occurrence.slotKey === "") {
    return sameCell(occurrence.at, cell) ? RESTORE_ONLY_KEY : "";
  }
  return occurrenceKeyForText(occurrence, text);
};

/**
 * Reads the structured identity of a selected code cell from the attributes its
 * pane, table, and row already render (layout-free attribute reads on settle only).
 */
export const cellAt = (
  cell: HTMLElement,
  textLength: number = 0,
  anchorOffset: number = 0,
  focusOffset: number = 0,
): OccurrenceAt | null => {
  const table = cell.closest("table");
  const pane =
    table?.getAttribute("data-panel-id") ??
    cell.closest("[data-panel-id]")?.getAttribute("data-panel-id") ??
    "main";
  const commitOid = table?.getAttribute("data-commit");
  if (commitOid) {
    const line = Number(cell.getAttribute("data-line"));
    if (!Number.isInteger(line)) return null;
    return {
      kind: "commit",
      pane,
      oid: commitOid,
      path: table?.getAttribute("data-path") ?? "",
      side: cell.getAttribute("data-side") === "LEFT" ? "LEFT" : "RIGHT",
      line,
      textLength,
      anchorOffset,
      focusOffset,
    };
  }
  const rev = table?.getAttribute("data-rev");
  if (rev) {
    const line = Number(cell.getAttribute("data-line"));
    if (!Number.isInteger(line)) return null;
    return {
      kind: "blob",
      panelId: pane,
      path: table?.getAttribute("data-path") ?? "",
      rev,
      line,
      textLength,
      anchorOffset,
      focusOffset,
    };
  }
  const cellSide = cell.getAttribute("data-side");
  const row = cell.closest("tr");
  const lineKey =
    (cellSide === "LEFT"
      ? row?.getAttribute("data-left-key")
      : cellSide === "RIGHT"
        ? row?.getAttribute("data-right-key")
        : (row?.getAttribute("data-right-key") ?? row?.getAttribute("data-left-key"))) ?? null;
  if (!lineKey) return null;
  const side: Side = lineKey.startsWith("LEFT:") ? "LEFT" : "RIGHT";
  const line = Number(lineKey.slice(side.length + 1));
  if (!Number.isInteger(line)) return null;
  const path =
    table?.getAttribute("data-path") ??
    cell.closest("[data-section-path]")?.getAttribute("data-section-path") ??
    "";
  return { kind: "diff", pane, path, side, line, textLength, anchorOffset, focusOffset };
};

const isFormControl = (el: Element): boolean => {
  const tag = el.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "BUTTON" ||
    tag === "SELECT" ||
    (el instanceof HTMLElement && el.isContentEditable)
  );
};

/**
 * Returns the enclosing `td[data-code-cell]` if `node` lies inside a code
 * line's text, rejecting form controls and `.marker` / `.chip-cluster` subtrees.
 */
export const codeCellOf = (node: Node | null, offset?: number): HTMLElement | null => {
  if (node === null) return null;
  if (node instanceof Element && offset !== undefined) {
    const childAtOffset = node.childNodes[offset];
    if (childAtOffset instanceof Element && isFormControl(childAtOffset)) {
      return null;
    }
  }
  let el: Element | null = node instanceof Element ? node : node.parentElement;
  while (el !== null) {
    if (
      isFormControl(el) ||
      el.classList.contains("marker") ||
      el.classList.contains("chip-cluster")
    ) {
      return null;
    }
    if (el instanceof HTMLElement && el.tagName === "TD" && el.hasAttribute("data-code-cell")) {
      return el;
    }
    el = el.parentElement;
  }
  return null;
};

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

const codeTextRoot = (cell: Element): Element =>
  cell.firstElementChild?.classList.contains("code-body") ? cell.firstElementChild : cell;

const collectCodeTextNodes = (
  cell: Element,
): { textNodes: Text[]; nodeStarts: number[]; fullText: string } => {
  const root = codeTextRoot(cell);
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

const textNodePrecedesElementBoundary = (
  textNode: Text,
  container: Element,
  offset: number,
): boolean => {
  if (offset <= 0) {
    return (
      !container.contains(textNode) &&
      Boolean(textNode.compareDocumentPosition(container) & Node.DOCUMENT_POSITION_FOLLOWING)
    );
  }
  const childCount = container.childNodes.length;
  if (offset >= childCount) {
    return (
      container.contains(textNode) ||
      Boolean(textNode.compareDocumentPosition(container) & Node.DOCUMENT_POSITION_FOLLOWING)
    );
  }
  const childAtOffset = container.childNodes[offset]!;
  return (
    !childAtOffset.contains(textNode) &&
    Boolean(textNode.compareDocumentPosition(childAtOffset) & Node.DOCUMENT_POSITION_FOLLOWING)
  );
};

const resolveEndpointOffset = (
  cell: Element,
  textNodes: readonly Text[],
  nodeStarts: readonly number[],
  totalLength: number,
  node: Node,
  offset: number,
): number => {
  if (!cell.contains(node)) return -1;
  let el: Element | null = node instanceof Element ? node : node.parentElement;
  while (el !== null && el !== cell) {
    if (el.classList.contains("marker") || el.classList.contains("chip-cluster")) {
      return -1;
    }
    el = el.parentElement;
  }
  if (node instanceof Text) {
    for (let i = 0; i < textNodes.length; i++) {
      if (textNodes[i] === node) {
        return nodeStarts[i]! + Math.max(0, Math.min(offset, node.data.length));
      }
    }
    return offset === 0 ? 0 : -1;
  }
  if (node instanceof Element) {
    if (offset < 0 || offset > node.childNodes.length) return -1;
    let mapped = 0;
    for (let i = 0; i < textNodes.length; i++) {
      const t = textNodes[i]!;
      if (textNodePrecedesElementBoundary(t, node, offset)) {
        mapped = nodeStarts[i]! + t.data.length;
      } else {
        break;
      }
    }
    return Math.min(mapped, totalLength);
  }
  return -1;
};

const inspectCellSelection = (
  cell: Element,
  startNode: Node,
  startOffset: number,
  endNode: Node,
  endOffset: number,
): {
  fullText: string;
  anchorOffset: number;
  focusOffset: number;
  wordBounded: boolean;
} => {
  const { textNodes, nodeStarts, fullText } = collectCodeTextNodes(cell);
  const anchorOffset = resolveEndpointOffset(
    cell,
    textNodes,
    nodeStarts,
    fullText.length,
    startNode,
    startOffset,
  );
  const focusOffset = resolveEndpointOffset(
    cell,
    textNodes,
    nodeStarts,
    fullText.length,
    endNode,
    endOffset,
  );
  if (anchorOffset === -1 || focusOffset === -1) {
    return { fullText, anchorOffset: -1, focusOffset: -1, wordBounded: true };
  }
  const from = Math.min(anchorOffset, focusOffset);
  const to = Math.max(anchorOffset, focusOffset);
  return {
    fullText,
    anchorOffset,
    focusOffset,
    wordBounded: !hasWordCharBefore(fullText, from) && !hasWordCharAfter(fullText, to),
  };
};

/** Whether `window.getSelection()` is currently non-collapsed inside `cell` at `(anchorOffset, focusOffset)`. */
export const isSelectionInCellAt = (
  cell: Element,
  anchorOffset: number,
  focusOffset: number,
): boolean => {
  const sel = (cell.ownerDocument.defaultView ?? window).getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  const anchorNode = sel.anchorNode ?? range.startContainer;
  const focusNode = sel.focusNode ?? range.endContainer;
  const anchorNodeOffset = sel.anchorNode ? sel.anchorOffset : range.startOffset;
  const focusNodeOffset = sel.focusNode ? sel.focusOffset : range.endOffset;
  if (!cell.contains(anchorNode) || !cell.contains(focusNode)) return false;
  const inspected = inspectCellSelection(
    cell,
    anchorNode,
    anchorNodeOffset,
    focusNode,
    focusNodeOffset,
  );
  return inspected.anchorOffset === anchorOffset && inspected.focusOffset === focusOffset;
};

const resolveTextEndpoint = (
  textNodes: readonly Text[],
  nodeStarts: readonly number[],
  targetOffset: number,
  preferNextAtBoundary: boolean,
): { node: Text; offset: number } | null => {
  const count = textNodes.length;
  if (count === 0) return null;
  for (let i = 0; i < count; i++) {
    const start = nodeStarts[i]!;
    const node = textNodes[i]!;
    const end = start + node.data.length;
    if (preferNextAtBoundary ? targetOffset < end : targetOffset <= end) {
      return { node, offset: Math.max(0, targetOffset - start) };
    }
  }
  const last = textNodes[count - 1]!;
  return { node: last, offset: last.data.length };
};

/**
 * Restores the DOM Selection inside `cell` to plain-text offsets `(anchorOffset, focusOffset)`
 * (preserving forwards vs backwards selection direction) if `cell`'s walked text length still
 * matches `expectedTextLength` and the selection is no longer at those offsets.
 */
export const restoreSelectionInCell = (
  cell: Element,
  anchorOffset: number,
  focusOffset: number,
  expectedTextLength?: number,
): void => {
  if (anchorOffset < 0 || focusOffset < 0 || anchorOffset === focusOffset) return;
  if (isSelectionInCellAt(cell, anchorOffset, focusOffset)) return;
  const doc = cell.ownerDocument;
  const sel = (doc.defaultView ?? window).getSelection();
  if (!sel) return;

  const { textNodes, nodeStarts, fullText } = collectCodeTextNodes(cell);
  if (textNodes.length === 0) return;
  if (expectedTextLength !== undefined && fullText.length !== expectedTextLength) return;

  const backward = anchorOffset > focusOffset;
  const from = Math.min(anchorOffset, focusOffset);
  const to = Math.max(anchorOffset, focusOffset);
  if (to > fullText.length) return;
  const startEp = resolveTextEndpoint(textNodes, nodeStarts, from, true);
  const endEp = resolveTextEndpoint(textNodes, nodeStarts, to, false);
  if (!startEp || !endEp) return;

  const anchorEp = backward ? endEp : startEp;
  const focusEp = backward ? startEp : endEp;

  if (typeof sel.setBaseAndExtent === "function") {
    sel.setBaseAndExtent(anchorEp.node, anchorEp.offset, focusEp.node, focusEp.offset);
  } else {
    const range = doc.createRange();
    range.setStart(startEp.node, startEp.offset);
    range.setEnd(endEp.node, endEp.offset);
    sel.removeAllRanges();
    sel.addRange(range);
  }
};

/** The `<td data-code-cell>` where the latest selection settled, for O(1) layout-effect restore. */
let settledCell: HTMLElement | null = null;
let liveSettledSelection: OccurrenceState | null = null;
const settledSelectionListeners: Array<(settled: OccurrenceState | null) => void> = [];

const sameSettledOccurrence = (a: OccurrenceState | null, b: OccurrenceState | null): boolean => {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (a.slotKey !== b.slotKey) return false;
  if (a.at === b.at) return true;
  if (a.at === null || b.at === null) return false;
  return (
    sameCell(a.at, b.at) &&
    a.at.textLength === b.at.textLength &&
    a.at.anchorOffset === b.at.anchorOffset &&
    a.at.focusOffset === b.at.focusOffset
  );
};

const notifySettledSelection = (next: OccurrenceState | null): void => {
  if (sameSettledOccurrence(liveSettledSelection, next)) return;
  liveSettledSelection = next;
  for (const listener of settledSelectionListeners) {
    listener(next);
  }
};

/** Returns the most recently settled selection state (or `null` when the live selection did not qualify). */
export const getSettledSelection = (): OccurrenceState | null => liveSettledSelection;

/** Subscribes to selection-settle outcomes (including `null` when a live selection ceases to qualify). */
export const subscribeSettledSelection = (
  listener: (settled: OccurrenceState | null) => void,
): (() => void) => {
  settledSelectionListeners.push(listener);
  return () => {
    const idx = settledSelectionListeners.indexOf(listener);
    if (idx !== -1) settledSelectionListeners.splice(idx, 1);
  };
};

const findCellInDom = (at: OccurrenceAt): HTMLElement | null => {
  if (typeof document === "undefined") return null;
  if (settledCell !== null && settledCell.isConnected && sameCell(cellAt(settledCell), at)) {
    return settledCell;
  }
  const cells = document.querySelectorAll<HTMLElement>("td[data-code-cell]");
  for (const candidate of cells) {
    if (sameCell(cellAt(candidate), at)) {
      settledCell = candidate;
      return candidate;
    }
  }
  return null;
};

/** Restores the selection if `useUi.getState().occurrence?.at` targets `identity`. */
export const restoreCellSelection = (identity: CellIdentity): void => {
  const at = useUi.getState().occurrence?.at ?? null;
  if (at === null || !sameCell(at, identity)) return;
  const cell = findCellInDom(at);
  if (cell) restoreSelectionInCell(cell, at.anchorOffset, at.focusOffset, at.textLength);
};

/**
 * Mounted only on cells with a non-empty occurrence key (`slotKey` or `RESTORE_ONLY_KEY`)
 * so idle rows pay zero hook overhead while scrolling.
 */
export const RestoreSelection = ({
  cell,
  html,
}: {
  readonly cell: CellIdentity;
  readonly html: string;
}): null => {
  // Restores only after this cell's html (or the line it shows) changes:
  // other re-renders of the row (focus, active panel) must not re-apply an
  // old selection over the reader's new click or drag.
  const restoredFor = useRef<string | null>(null);
  useLayoutEffect(() => {
    const key = `${cellIdentityKey(cell)}\u0000${html}`;
    if (restoredFor.current === key) return;
    restoredFor.current = key;
    restoreCellSelection(cell);
  });
  return null;
};

/** A cell identity as one string, for comparing renders of the same cell. */
const cellIdentityKey = (cell: CellIdentity): string => {
  const line = String(cell.line);
  if (cell.kind === "diff")
    return `d\u0000${cell.pane}\u0000${cell.path}\u0000${cell.side}\u0000${line}`;
  if (cell.kind === "commit") {
    return `c\u0000${cell.pane}\u0000${cell.oid}\u0000${cell.path}\u0000${cell.side}\u0000${line}`;
  }
  return `b\u0000${cell.panelId}\u0000${cell.path}\u0000${cell.rev}\u0000${line}`;
};

/**
 * Settle-only reader: validates the DOM selection and reads the walked code text
 * once when the selection settles.
 */
const readSettledSelection = (): OccurrenceState | null => {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;

  const range = sel.getRangeAt(0);
  if (range.collapsed) return null;
  const anchorNode = sel.anchorNode ?? range.startContainer;
  const focusNode = sel.focusNode ?? range.endContainer;
  const anchorNodeOffset = sel.anchorNode ? sel.anchorOffset : range.startOffset;
  const focusNodeOffset = sel.focusNode ? sel.focusOffset : range.endOffset;

  const anchorCell = codeCellOf(anchorNode, anchorNodeOffset);
  const focusCell = codeCellOf(focusNode, focusNodeOffset);

  if (anchorCell === null || anchorCell !== focusCell || !anchorCell.isConnected) {
    return null;
  }

  const { fullText, anchorOffset, focusOffset, wordBounded } = inspectCellSelection(
    anchorCell,
    anchorNode,
    anchorNodeOffset,
    focusNode,
    focusNodeOffset,
  );
  if (anchorOffset < 0 || focusOffset < 0 || anchorOffset === focusOffset) {
    return null;
  }
  const from = Math.min(anchorOffset, focusOffset);
  const to = Math.max(anchorOffset, focusOffset);
  const rawText = fullText.slice(from, to);
  const qualified = qualifySelectionTerm(rawText, wordBounded);
  if (qualified === null) return null;
  settledCell = anchorCell;
  const at = cellAt(anchorCell, fullText.length, anchorOffset, focusOffset);
  return {
    term: qualified.term,
    wholeWord: qualified.wholeWord,
    slotKey: occurrenceSlotKey(qualified.term, qualified.wholeWord),
    at,
  };
};

export interface SelectionOccurrencesOptions {
  readonly debounceMs?: number;
}

const isInsideSelectionActions = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest("[data-selection-actions]") !== null;

/**
 * Wires selection-settle listeners for the document and returns a cleanup
 * function that removes all listeners, timers, and active occurrence state.
 */
export const setupSelectionOccurrences = (
  options: SelectionOccurrencesOptions = {},
): (() => void) => {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  const debounceMs = options.debounceMs ?? SELECTION_DEBOUNCE_MS;
  let isMouseDown = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let mouseUpFrame: number | null = null;

  const cancelPendingTimers = (): void => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (mouseUpFrame !== null) {
      cancelAnimationFrame(mouseUpFrame);
      mouseUpFrame = null;
    }
  };

  const clear = (): void => {
    cancelPendingTimers();
    settledCell = null;
    notifySettledSelection(null);
    setOccurrence(null);
  };

  const settleSelection = (): void => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || sel.getRangeAt(0).collapsed) {
      clear();
      return;
    }
    const settled = readSettledSelection();
    if (settled === null) {
      notifySettledSelection(null);
      return;
    }
    notifySettledSelection(settled);
    setOccurrence(settled);
  };

  const onMouseDown = (event: MouseEvent): void => {
    if (event.button !== 0 || isInsideSelectionActions(event.target)) return;
    isMouseDown = true;
    cancelPendingTimers();
  };

  const onMouseUp = (event: MouseEvent): void => {
    if (event.button !== 0 || isInsideSelectionActions(event.target)) return;
    isMouseDown = false;
    cancelPendingTimers();
    mouseUpFrame = requestAnimationFrame(() => {
      mouseUpFrame = null;
      if (!isMouseDown) {
        settleSelection();
      }
    });
  };

  const onSelectionChange = (): void => {
    if (isMouseDown || mouseUpFrame !== null) return;
    const sel = window.getSelection();
    const currentOcc = useUi.getState().occurrence;
    if (currentOcc?.at) {
      const cell = findCellInDom(currentOcc.at);
      if (
        cell &&
        isSelectionInCellAt(cell, currentOcc.at.anchorOffset, currentOcc.at.focusOffset)
      ) {
        return;
      }
    }
    if (!sel || sel.isCollapsed) {
      if (currentOcc !== null || debounceTimer !== null) {
        clear();
      }
      return;
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!isMouseDown) {
        settleSelection();
      }
    }, debounceMs);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    cancelPendingTimers();
    const currentOcc = useUi.getState().occurrence;
    if (!currentOcc) return;
    const cell = currentOcc.at ? findCellInDom(currentOcc.at) : null;
    if (
      currentOcc.at &&
      cell &&
      isSelectionInCellAt(cell, currentOcc.at.anchorOffset, currentOcc.at.focusOffset)
    ) {
      notifySettledSelection(null);
      setOccurrence({ term: "", wholeWord: false, slotKey: "", at: currentOcc.at });
    } else {
      clear();
    }
  };

  document.addEventListener("mousedown", onMouseDown);
  window.addEventListener("mouseup", onMouseUp);
  document.addEventListener("selectionchange", onSelectionChange);
  document.addEventListener("keydown", onKeyDown);

  return () => {
    document.removeEventListener("mousedown", onMouseDown);
    window.removeEventListener("mouseup", onMouseUp);
    document.removeEventListener("selectionchange", onSelectionChange);
    document.removeEventListener("keydown", onKeyDown);
    clear();
  };
};

/**
 * Mounts selection-occurrence tracking once at the app root.
 */
export const useSelectionOccurrences = (): void => {
  useEffect(() => setupSelectionOccurrences(), []);
};
