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
