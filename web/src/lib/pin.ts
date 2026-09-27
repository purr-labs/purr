// A chunk or section is pinned when its DOM says so: it holds focus, or it
// contains an element wearing `data-pin` — the composer, the note form, an
// open edit draft, the reply box, the focused or flashed row, or an open
// blame popover's host. One predicate, read from the DOM that already has to
// render these things, instead of a store-derived list every new feature
// has to remember to join.
// See docs/superpowers/specs/2026-09-26-diff-place-keeping-design.md
// §"Pins derived from the DOM".

import { cssEscape } from "./cssEscape.ts";
import { keyInRanges, type ChunkRanges } from "./largeDiff.ts";
import type { CapturedContext } from "./panels.ts";

export const isPinned = (element: Element): boolean => {
  const doc = element.ownerDocument;
  const focused = doc.activeElement;
  if (focused !== null && focused !== doc.body && element.contains(focused)) return true;
  return element.querySelector("[data-pin]") !== null;
};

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
  const inThisFile = (sectionPath: string | null | undefined): boolean =>
    sectionPath === null || sectionPath === undefined || sectionPath === path;
  if (inThisFile(place.focusedSectionPath) && keyInRanges(place.focusLine, ranges)) return true;
  if (
    place.anchors.some(
      (anchor) => inThisFile(anchor.sectionPath) && keyInRanges(anchor.key, ranges),
    )
  ) {
    return true;
  }
  if (
    place.thread &&
    inThisFile(place.thread.sectionPath) &&
    element.querySelector(`[data-thread-id="${cssEscape(place.thread.id)}"]`) !== null
  ) {
    return true;
  }
  return false;
};
