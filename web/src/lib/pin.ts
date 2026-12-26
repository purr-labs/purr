// A chunk or section is pinned when its DOM says so: it holds focus, or it
// contains an element wearing `data-pin` — the composer, the note form, an
// open edit draft, the reply box, the focused or flashed row, or an open
// blame popover's host. One predicate, read from the DOM that already has to
// render these things, instead of a store-derived list every new feature
// has to remember to join.

import { cssEscape } from "./cssEscape.ts";
import { keyInRanges, type ChunkRanges } from "./largeDiff.ts";
import { placeRows, type CapturedContext } from "./panels.ts";

export const isPinned = (element: Element): boolean => {
  const doc = element.ownerDocument;
  const focused = doc.activeElement;
  if (focused !== null && focused !== doc.body && element.contains(focused)) return true;
  return element.querySelector("[data-pin]") !== null;
};

/**
 * Whether the reader's place names a row of `path` within `ranges`: the line it is focused on, or
 * one of the rows that were on screen. Lines repeat in every file of a folder, so an anchor counts
 * only in its own section.
 */
export const placeNamesRow = (
  path: string,
  ranges: ChunkRanges,
  place: CapturedContext | null,
): boolean => {
  if (!place) return false;
  if (inFile(place.focusedSectionPath, path) && keyInRanges(place.focusLine, ranges)) return true;
  return placeRows(place).some(
    (anchor) => inFile(anchor.sectionPath, path) && keyInRanges(anchor.key, ranges),
  );
};

/** A place read in a document with no sections names no file: it is the pane's one file. */
const inFile = (sectionPath: string | null | undefined, path: string): boolean =>
  sectionPath === null || sectionPath === undefined || sectionPath === path;

/**
 * The reader-place machine's own anchors — the line it is focused on, the
 * anchors it tracks across a document, and an open thread card — stay
 * pinned by state, not the DOM: the place is the machine's idea of where the
 * reader is, which nothing in the DOM itself names. Kept as a small, named
 * second clause rather than folded into `isPinned`, exactly because it is
 * not DOM-derived.
 */
export const holdsReaderAnchor = (
  element: Element,
  path: string,
  ranges: ChunkRanges,
  place: CapturedContext | null,
): boolean => {
  if (!place) return false;
  if (placeNamesRow(path, ranges, place)) return true;
  if (
    place.thread &&
    inFile(place.thread.sectionPath, path) &&
    element.querySelector(`[data-thread-id="${cssEscape(place.thread.id)}"]`) !== null
  ) {
    return true;
  }
  return false;
};
