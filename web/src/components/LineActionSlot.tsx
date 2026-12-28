/**
 * The hover strip's mount point inside an action host (see `PaneLineActions`).
 * The strip portals into this empty element, never into the host cell: React
 * owns the cell's own children, and a cell whose only child is its number
 * writes it through `textContent`, which wipes anything else inside it. It
 * generates no box (`display: contents`), so it changes nothing about the
 * cell's layout.
 */
export const ACTION_SLOT_ELEMENT = <span className="line-actions-slot" data-action-slot="" />;
