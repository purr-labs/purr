interface CaretPointDoc {
  caretPositionFromPoint?: (
    x: number,
    y: number,
  ) => { offsetNode: Node | null; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
}

/**
 * The caret position nearest a viewport point, through whichever of the two
 * browser APIs the engine has; null when it has neither, or when the position
 * is outside `root`.
 */
export const caretFromPoint = (
  root: Element,
  x: number,
  y: number,
): { node: Node; offset: number } | null => {
  const doc = root.ownerDocument as Document & CaretPointDoc;
  let node: Node | null = null;
  let offset = 0;
  if (typeof doc.caretPositionFromPoint === "function") {
    const position = doc.caretPositionFromPoint(x, y);
    node = position?.offsetNode ?? null;
    offset = position?.offset ?? 0;
  } else if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(x, y);
    node = range?.startContainer ?? null;
    offset = range?.startOffset ?? 0;
  }
  return node && root.contains(node) ? { node, offset } : null;
};
