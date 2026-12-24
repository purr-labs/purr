// Opening a rendered Markdown file on its first change. The view shows the whole document, where
// the raw diff starts at its first hunk. The pane asks (`OpenAtChangeContext`); the view answers
// once the change is drawn, however long its text takes to load.

import { createContext } from "react";

/**
 * Given by a pane that has yet to open its file: called with the first changed row once it is
 * drawn, or null when the document has none. Null everywhere else, folder view included.
 */
export const OpenAtChangeContext = createContext<((change: HTMLElement | null) => void) | null>(
  null,
);

/**
 * Documents a pane showed but hasn't opened on their change yet. The scroll position they
 * have meanwhile is the loading state's, not a place the reader left.
 */
export const unopened = new Set<string>();

/** The first of the rows drawn next to `change` that belong to its hunk. */
export const hunkTop = (change: HTMLElement): HTMLElement => {
  let top = change;
  for (
    let row = change.previousElementSibling;
    row instanceof HTMLElement && row.dataset.hunkId === change.dataset.hunkId;
    row = row.previousElementSibling
  ) {
    top = row;
  }
  return top;
};
