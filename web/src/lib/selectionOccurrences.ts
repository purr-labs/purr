// Highlights every occurrence of the reader's selected text across all code
// currently rendered on screen (single-file diff, folder view, both sides of
// split view, commit view, and blob snapshots).
//
// Why the CSS Custom Highlight API (`CSS.highlights` + `::highlight(purr-occurrence)`):
// rows' HTML is re-rendered by React (`dangerouslySetInnerHTML`), so marking
// occurrences in row HTML would destroy the reader's own selection and cost
// React commits; Highlight ranges leave the DOM untouched. No React state is
// involved at all.
//
// Ranges are live `Range`s, not `StaticRange`s: WebKit (the desktop app's
// engine) paints StaticRange highlights wrongly or not at all, while live
// Ranges paint exactly. Live Ranges are fixed up on every DOM mutation, so a
// rebuild keeps at most MAX_OCCURRENCES of them.

import { useEffect } from "react";

export const HIGHLIGHT_NAME = "purr-occurrence";
export const SELECTION_DEBOUNCE_MS = 150;
export const MIN_TERM_LENGTH = 2;
export const MAX_TERM_LENGTH = 200;
/** The most occurrences one rebuild highlights (live Ranges cost per DOM mutation). */
export const MAX_OCCURRENCES = 2000;

const IDENTIFIER_RE = /^[\p{L}\p{N}_$]+$/u;
const WORD_CHAR_RE = /[\p{L}\p{N}_$]/u;
const NON_WHITESPACE_RE = /\S/;

export interface QualifiedTerm {
  readonly term: string;
  readonly wholeWord: boolean;
}

export interface OccurrenceOffset {
  readonly start: number;
  readonly end: number;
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
): OccurrenceOffset[] => {
  if (term.length === 0 || text.length < term.length) return [];
  const matches: OccurrenceOffset[] = [];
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

/**
 * Checks whether the selection endpoints `(startNode, startOffset)` and
 * `(endNode, endOffset)` sit on word boundaries within `cell`'s concatenated
 * code text.
 */
export const isSelectionWordBounded = (
  cell: Element,
  startNode: Node,
  startOffset: number,
  endNode: Node,
  endOffset: number,
): boolean => {
  const walker = cell.ownerDocument.createTreeWalker(
    cell,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    codeTextWalkerFilter,
  );
  let fullText = "";
  let selStart = -1;
  let selEnd = -1;
  let current = walker.nextNode();
  while (current !== null) {
    if (current instanceof Text) {
      if (current === startNode) selStart = fullText.length + startOffset;
      if (current === endNode) selEnd = fullText.length + endOffset;
      fullText += current.data;
    }
    current = walker.nextNode();
  }
  if (selStart === -1 || selEnd === -1) return true;
  const from = Math.min(selStart, selEnd);
  const to = Math.max(selStart, selEnd);
  return !hasWordCharBefore(fullText, from) && !hasWordCharAfter(fullText, to);
};

/**
 * Walks a code cell's text nodes with a `TreeWalker`, concatenates their text
 * (so matches spanning syntax-highlight `<span>`s or `<mark>`s are found), and
 * maps each match back to a layout-free live `Range`.
 */
export const collectCellOccurrenceRanges = (
  cell: Element,
  term: string,
  wholeWord: boolean = isIdentifierTerm(term),
): Range[] => {
  if (term.length === 0) return [];
  const rawContent = cell.textContent;
  if (!rawContent || !rawContent.includes(term)) return [];

  const doc = cell.ownerDocument;
  const walker = doc.createTreeWalker(
    cell,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    codeTextWalkerFilter,
  );

  const textNodes: Text[] = [];
  const nodeStarts: number[] = [];
  let fullText = "";
  let current = walker.nextNode();
  while (current !== null) {
    if (current instanceof Text) {
      const data = current.data;
      textNodes.push(current);
      nodeStarts.push(fullText.length);
      fullText += data;
    }
    current = walker.nextNode();
  }

  if (fullText.length < term.length) return [];
  const offsets = findOccurrenceOffsets(fullText, term, wholeWord);
  if (offsets.length === 0) return [];

  const ranges: Range[] = [];
  let nodeIdx = 0;
  const nodeCount = textNodes.length;

  for (const { start, end } of offsets) {
    while (nodeIdx + 1 < nodeCount && nodeStarts[nodeIdx + 1]! <= start) {
      nodeIdx++;
    }
    const startNode = textNodes[nodeIdx]!;
    const startOffset = start - nodeStarts[nodeIdx]!;

    let endIdx = nodeIdx;
    while (endIdx + 1 < nodeCount && nodeStarts[endIdx + 1]! < end) {
      endIdx++;
    }
    const endNode = textNodes[endIdx]!;
    const endOffset = end - nodeStarts[endIdx]!;

    const range = doc.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    ranges.push(range);
  }

  return ranges;
};

const supportsHighlightApi = (): boolean =>
  typeof CSS !== "undefined" &&
  "highlights" in CSS &&
  CSS.highlights !== undefined &&
  CSS.highlights !== null &&
  typeof Highlight !== "undefined";

interface SettledSelection {
  readonly qualified: QualifiedTerm;
  readonly range: Range;
}

/**
 * Settle-only reader: validates the DOM selection and reads `Selection.toString()`
 * once when the selection settles (never on scroll/mutation frames, since
 * `Selection.toString()` forces style and layout in Blink/WebKit).
 */
const readSettledSelection = (): SettledSelection | null => {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;

  const range = sel.getRangeAt(0);
  if (range.collapsed) return null;
  const anchorNode = sel.anchorNode ?? range.startContainer;
  const focusNode = sel.focusNode ?? range.endContainer;
  const anchorOffset = sel.anchorNode ? sel.anchorOffset : range.startOffset;
  const focusOffset = sel.focusNode ? sel.focusOffset : range.endOffset;

  const anchorCell = codeCellOf(anchorNode, anchorOffset);
  const focusCell = codeCellOf(focusNode, focusOffset);

  if (anchorCell === null || anchorCell !== focusCell || !anchorCell.isConnected) {
    return null;
  }

  const rawText = sel.toString() || range.toString();
  const wordBounded = isSelectionWordBounded(
    anchorCell,
    anchorNode,
    anchorOffset,
    focusNode,
    focusOffset,
  );
  const qualified = qualifySelectionTerm(rawText, wordBounded);
  if (qualified === null) return null;
  return { qualified, range };
};

const isTargetInCodePane = (target: Node): boolean => {
  const el = target instanceof Element ? target : target.parentElement;
  return el?.closest("[data-code-pane]") !== null;
};

const hasCodePaneMutation = (records: readonly MutationRecord[]): boolean => {
  for (const record of records) {
    if (isTargetInCodePane(record.target)) return true;
    for (const added of record.addedNodes) {
      if (
        added instanceof Element &&
        (added.matches("[data-code-pane]") || added.querySelector("[data-code-pane]") !== null)
      ) {
        return true;
      }
    }
  }
  return false;
};

export interface SelectionOccurrencesOptions {
  readonly debounceMs?: number;
}

/**
 * Imperatively wires selection-occurrence highlighting for the document and
 * returns a cleanup function that removes all listeners, timers, observers,
 * and active highlights.
 */
export const setupSelectionOccurrences = (
  options: SelectionOccurrencesOptions = {},
): (() => void) => {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  const debounceMs = options.debounceMs ?? SELECTION_DEBOUNCE_MS;
  let isMouseDown = false;
  let activeTerm: QualifiedTerm | null = null;
  let settledRange: Range | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let mouseUpFrame: number | null = null;
  let rebuildFrame: number | null = null;
  let observer: MutationObserver | null = null;

  const cancelPendingTimers = (): void => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (mouseUpFrame !== null) {
      cancelAnimationFrame(mouseUpFrame);
      mouseUpFrame = null;
    }
    if (rebuildFrame !== null) {
      cancelAnimationFrame(rebuildFrame);
      rebuildFrame = null;
    }
  };

  const disconnectObserver = (): void => {
    if (observer !== null) {
      observer.disconnect();
      observer = null;
    }
  };

  const clear = (): void => {
    cancelPendingTimers();
    disconnectObserver();
    activeTerm = null;
    settledRange = null;
    if (supportsHighlightApi()) {
      CSS.highlights.delete(HIGHLIGHT_NAME);
    }
  };

  const rebuildFromActiveTerm = (): void => {
    if (!supportsHighlightApi() || activeTerm === null) return;
    if (
      settledRange === null ||
      settledRange.collapsed ||
      !settledRange.startContainer.isConnected ||
      !settledRange.endContainer.isConnected
    ) {
      clear();
      return;
    }
    const cells = document.querySelectorAll("td[data-code-cell]");
    const highlight = new Highlight();
    let count = 0;
    // Fill outward from the selected line (i, i+1, i-1, i+2, …) so that when
    // the cap is reached, the occurrences dropped are the farthest ones, not
    // the ones the reader is looking at.
    const selected = codeCellOf(settledRange.startContainer);
    let origin = 0;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] === selected) {
        origin = i;
        break;
      }
    }
    for (let step = 0; step < 2 * cells.length && count < MAX_OCCURRENCES; step++) {
      const index = origin + (step % 2 === 0 ? step / 2 : -(step + 1) / 2);
      const cell = cells[index];
      if (cell === undefined) continue;
      const cellRanges = collectCellOccurrenceRanges(cell, activeTerm.term, activeTerm.wholeWord);
      for (const range of cellRanges) {
        if (count >= MAX_OCCURRENCES) break;
        highlight.add(range);
        count++;
      }
    }
    if (count > 0) {
      CSS.highlights.set(HIGHLIGHT_NAME, highlight);
    } else {
      CSS.highlights.delete(HIGHLIGHT_NAME);
    }
  };

  const onMutation = (records: MutationRecord[]): void => {
    if (activeTerm === null || rebuildFrame !== null) return;
    if (!hasCodePaneMutation(records)) return;
    rebuildFrame = requestAnimationFrame(() => {
      rebuildFrame = null;
      if (activeTerm === null) return;
      rebuildFromActiveTerm();
    });
  };

  const ensureObserver = (): void => {
    if (observer !== null || typeof MutationObserver === "undefined" || !document.body) return;
    observer = new MutationObserver(onMutation);
    observer.observe(document.body, { childList: true, subtree: true });
  };

  const settleSelection = (): void => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (!supportsHighlightApi()) return;

    const settled = readSettledSelection();
    if (settled === null) {
      clear();
      return;
    }

    activeTerm = settled.qualified;
    settledRange = settled.range;
    ensureObserver();
    rebuildFromActiveTerm();
  };

  const onMouseDown = (event: MouseEvent): void => {
    if (event.button !== 0) return;
    isMouseDown = true;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (mouseUpFrame !== null) {
      cancelAnimationFrame(mouseUpFrame);
      mouseUpFrame = null;
    }
  };

  const onMouseUp = (event: MouseEvent): void => {
    if (event.button !== 0) return;
    isMouseDown = false;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (mouseUpFrame !== null) {
      cancelAnimationFrame(mouseUpFrame);
    }
    mouseUpFrame = requestAnimationFrame(() => {
      mouseUpFrame = null;
      if (!isMouseDown) {
        settleSelection();
      }
    });
  };

  const onSelectionChange = (): void => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      if (activeTerm !== null || debounceTimer !== null) {
        clear();
      }
      return;
    }
    if (isMouseDown || mouseUpFrame !== null) return;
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
    if (event.key === "Escape") {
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
 * Mounts selection-occurrence highlighting once at the app root.
 */
export const useSelectionOccurrences = (): void => {
  useEffect(() => setupSelectionOccurrences(), []);
};
