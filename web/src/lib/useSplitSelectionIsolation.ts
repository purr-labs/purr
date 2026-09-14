import { type RefObject, useEffect } from "react";

/**
 * Isolates text/line selection to one side of a split diff table.
 *
 * In a split diff table where both sides share table rows (`<tr><td>left</td><td>right</td></tr>`),
 * browser text selection across multiple rows naturally includes intermediate DOM nodes from both
 * columns. When a selection gesture begins on one side (LEFT or RIGHT), this hook marks the table
 * with `data-selecting-side="<SIDE>"`. CSS rules then apply `user-select: none` to the opposite side's
 * code column, preventing the browser from selecting or copying lines across both views.
 *
 * Once the selection collapses or the user clicks elsewhere, the selecting side attribute is removed.
 */
export function useSplitSelectionIsolation(
  tableRef: RefObject<HTMLTableElement | null>,
  active: boolean,
): void {
  useEffect(() => {
    if (!active) return undefined;

    let isMouseDown = false;

    const onMouseDown = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      isMouseDown = true;

      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!tableRef.current || !tableRef.current.contains(target)) {
        if (tableRef.current) {
          delete tableRef.current.dataset.selectingSide;
        }
        return;
      }

      const cell = target?.closest<HTMLElement>("td[data-side]");
      const side = cell?.getAttribute("data-side");
      if (side === "LEFT" || side === "RIGHT") {
        tableRef.current.dataset.selectingSide = side;
      } else {
        delete tableRef.current.dataset.selectingSide;
      }
    };

    const onMouseUp = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      isMouseDown = false;

      // When the mouse is released after a plain click without dragging (selection is collapsed),
      // clear the selectingSide attribute. We defer slightly to allow the browser to finalize selection.
      setTimeout(() => {
        if (!isMouseDown && tableRef.current) {
          const sel = window.getSelection();
          if (!sel || sel.isCollapsed) {
            delete tableRef.current.dataset.selectingSide;
          }
        }
      }, 0);
    };

    const onSelectionChange = (): void => {
      if (isMouseDown) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        if (tableRef.current) {
          delete tableRef.current.dataset.selectingSide;
        }
      }
    };

    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mouseup", onMouseUp);
    document.addEventListener("selectionchange", onSelectionChange);

    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("selectionchange", onSelectionChange);
      if (tableRef.current) {
        delete tableRef.current.dataset.selectingSide;
      }
    };
  }, [active, tableRef]);
}
