// The identity of the rows a piece of UI sits on, from the diff response
// they came from: its revs (`DiffResponse.revs`) and the commit holding the
// file's left side (`DiffFile.leftCommit`). Everything drawn on or opened from those rows (the
// blame popover, the comment composer) reads its revs here, never the scope's
// current ones, which a push moves before the rows refetch. Provided by the
// file's diff body for what renders in its rows, and by the pane's hover
// strip for what it portals into them. Null outside any rows.
import { createContext } from "react";
import type { DiffFile, Side } from "@purr/api-types";

/** A file's rows' identity, from the one diff response they came from. */
export interface RowRevs {
  /** The revs the diff was computed between (`DiffResponse.revs`). */
  left: string;
  right: string;
  /** The commit holding the file's left-side blob (`DiffFile.leftCommit`), or null when none does. */
  leftCommit: string | null;
}

/** What a side of the rows reads (`UnfinishedPlace.content`) where the diff names no blob for it. */
export const commitContent = (side: Side, revs: RowRevs | null): string => {
  const commit = side === "LEFT" ? (revs?.leftCommit ?? revs?.left) : revs?.right;
  return `commit:${commit ?? ""}`;
};

/** Whether a side of the rows reads `content`, by the blob the diff names for it or its commit. */
export const rowsRead = (
  { side, content }: { readonly side: Side; readonly content: string },
  file: Pick<DiffFile, "oldBlob" | "newBlob"> | null,
  revs: RowRevs | null,
): boolean =>
  content === (side === "LEFT" ? file?.oldBlob : file?.newBlob) ||
  content === commitContent(side, revs);

export const RowRevsContext = createContext<RowRevs | null>(null);

/** What the line numbers of a file's rows count in: a version for each side. */
export type SideRevs = Pick<RowRevs, "left" | "right">;

export const isSameRevs = (
  one: SideRevs | null | undefined,
  other: SideRevs | null | undefined,
): boolean => one != null && one.left === other?.left && one.right === other.right;

const revsOfTable = (table: HTMLTableElement | null): SideRevs | null => {
  const { revLeft, revRight } = table?.dataset ?? {};
  return revLeft === undefined || revRight === undefined
    ? null
    : { left: revLeft, right: revRight };
};

/** The revs of the rows that `target`, a cell or something in one, is in now. */
export const revsAt = (target: EventTarget | null): SideRevs | null =>
  target instanceof Element ? revsOfTable(target.closest("table[data-path]")) : null;

/**
 * The revs of the row a panel shows for `line` ("SIDE:number") of `path` now; null when it shows
 * none. For what is asked about the focused line, which is the one that has the focus on screen:
 * after a push the store and the session are ahead of the rows.
 */
export const shownRevs = (panelId: string, path: string, line: string): SideRevs | null => {
  const tables = document.querySelectorAll<HTMLTableElement>("[data-panel-id] table[data-path]");
  for (const table of tables) {
    // An excerpt inside a pane is of a view of its own.
    const isShown =
      table.dataset.path === path &&
      table.closest("[data-diff-slice]") === null &&
      table.closest<HTMLElement>("[data-panel-id]")?.dataset.panelId === panelId &&
      table.querySelector(`[data-left-key="${line}"], [data-right-key="${line}"]`) !== null;
    if (isShown) return revsOfTable(table);
  }
  return null;
};
