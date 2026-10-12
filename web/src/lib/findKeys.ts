import type { ReviewNavKeyState } from "./reviewNavKeys.ts";

export type FindKey = "open" | "next" | "prev";

export interface FindKeyEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing: boolean;
  defaultPrevented: boolean;
}

export interface FindKeyState extends ReviewNavKeyState {
  barOpen: boolean;
}

export const findKey = (event: FindKeyEvent, state: FindKeyState): FindKey | null => {
  if (event.defaultPrevented || event.isComposing) return null;
  if (state.activeModal !== null || state.searchPanelOpen) return null;
  if (!state.hasPr || state.inCommitTab || state.activePanelKind !== "diff") return null;

  const modifier = event.metaKey || event.ctrlKey;
  if (!modifier || event.altKey) return null;

  const key = event.key.toLowerCase();
  if (key === "f") {
    if (event.shiftKey) return null;
    return "open";
  }

  if (key === "g") {
    if (!state.barOpen) return null;
    return event.shiftKey ? "prev" : "next";
  }

  return null;
};

// One code cell: a split row holds two (left and right), and a drag
// across them would pick up gutter numbers and both sides' text.
const cellOf = (n: Node | null): Element | null =>
  (n instanceof Element ? n : (n?.parentElement ?? null))?.closest("td[data-code-cell]") ?? null;

export const selectionQuery = (
  selection: Selection | null,
  diffRoot: Element | null,
): string | null => {
  if (!selection || !diffRoot || selection.isCollapsed) return null;
  const { anchorNode, focusNode } = selection;
  if (!anchorNode || !focusNode || !diffRoot.contains(anchorNode) || !diffRoot.contains(focusNode))
    return null;
  const cell = cellOf(anchorNode);
  if (cell === null || cell !== cellOf(focusNode)) return null;
  const text = selection.toString(); // no trimming
  return text.length >= 1 && text.length <= 200 && !text.includes("\n") ? text : null;
};
