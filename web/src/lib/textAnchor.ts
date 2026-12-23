// Which text the reader is on, and how far it has moved. Holding an element's
// edge is not enough when a width change re-wraps text: the lines above the
// reader's line in the same paragraph change too, so the anchor is one
// character of the line.

import { caretFromPoint } from "./caretFromPoint.ts";
import { PLACE_BLOCK_ATTRIBUTE } from "./placeKeeper.ts";

/** An element and where its top was, in px below the pane's top. */
interface ElementPlace {
  element: Element;
  top: number;
}

export interface TextAnchor {
  /** The held character; null where the pane's top shows no text (an image, a diagram). */
  text: { node: Text; offset: number; top: number } | null;
  /** What holds the place once the character has left the document, nearest first. */
  fallbacks: ElementPlace[];
}

/** A line whose top is this close to the pane's top still counts as fully visible. */
const LINE_TOP_TOLERANCE_PX = 1;
/** How far below the pane's top a text line is looked for, and in what steps. */
const PROBE_DEPTH_PX = 160;
const PROBE_STEP_PX = 16;

/**
 * The top of one character's box. A range is built for each read: one kept
 * from the capture would move to its node's old parent when the node leaves.
 */
const characterTop = (node: Text, offset: number): number => {
  const range = node.ownerDocument.createRange();
  range.setStart(node, offset);
  range.setEnd(node, offset + 1);
  return range.getBoundingClientRect().top;
};

/**
 * The reader's line in `pane`: the first non-whitespace character of the first
 * text line of `root` (the pane's document) that starts at or below the pane's
 * top. A fixed number of hit tests, whatever the text's length.
 */
export const captureTextAnchor = (pane: HTMLElement, root: Element): TextAnchor | null => {
  const rect = pane.getBoundingClientRect();
  // Just inside the pane's left edge: the caret snaps to the line's first character.
  const x = rect.left + 2;
  const middle = rect.left + rect.width / 2;
  const depth = Math.min(PROBE_DEPTH_PX, rect.height);
  let text: TextAnchor["text"] = null;
  for (let down = 1; down < depth && text === null; down += PROBE_STEP_PX) {
    const caret = caretFromPoint(root, x, rect.top + down);
    if (!(caret?.node instanceof Text)) continue;
    const skipped = caret.node.data.slice(caret.offset).search(/\S/);
    if (skipped === -1) continue;
    const offset = caret.offset + skipped;
    const top = characterTop(caret.node, offset) - rect.top;
    if (top >= -LINE_TOP_TOLERANCE_PX) text = { node: caret.node, offset, top };
  }
  const hit =
    text?.node.parentElement ?? pane.ownerDocument.elementFromPoint?.(middle, rect.top + 1) ?? null;
  if (hit === null || !root.contains(hit)) return null;
  const block = hit.closest(`[${PLACE_BLOCK_ATTRIBUTE}]`);
  const place = (element: Element): ElementPlace => ({
    element,
    top: element.getBoundingClientRect().top - rect.top,
  });
  return {
    text,
    fallbacks: block === null || block === hit ? [place(hit)] : [place(hit), place(block)],
  };
};

/** Whether the held character itself is still in the pane, not only a fallback for it. */
export const holdsText = (pane: HTMLElement, { text }: TextAnchor): boolean =>
  text !== null && pane.contains(text.node) && text.offset < text.node.data.length;

/**
 * How far the anchor is below where it was captured, in px; null when nothing
 * of it is in the document any more.
 */
export const textAnchorDrift = (pane: HTMLElement, anchor: TextAnchor): number | null => {
  const paneTop = pane.getBoundingClientRect().top;
  const { text } = anchor;
  if (text !== null && holdsText(pane, anchor)) {
    return characterTop(text.node, text.offset) - paneTop - text.top;
  }
  const kept = anchor.fallbacks.find(({ element }) => pane.contains(element));
  return kept ? kept.element.getBoundingClientRect().top - paneTop - kept.top : null;
};
