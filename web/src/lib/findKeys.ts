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
