// Row-chunk recycling, per diff pane. A chunk that leaves the near band
// unmounts back to a placeholder of its MEASURED height, so the content below
// it does not move and neither does the reader. Pinned chunks stay: anything
// holding focus, or wearing a `data-pin` element — the composer, the note
// form, an edit draft, the reply box, the focused or flashed row, or an open
// blame popover's host (`lib/pin.ts`'s `isPinned`) — and the reader place's
// own anchors (`holdsReaderAnchor`, kept as its own clause: the place is the
// reader-place machine's own idea of where the reader is, not something the
// DOM names). A pinned chunk's request stays parked and is re-checked on
// later flushes (at least every `RECHECK_MS` while any are parked), so it
// unmounts once its pin clears, unless it re-entered the band first.
// Unmounts are batched to one frame and wait out any open correction
// session: an unmount mid-correction could move the rows the alignment is
// reading.
//
// The measured heights live in the pane's shared registry
// (`lib/blockHeights.ts`), keyed by the chunk's identity and the pane's
// current layout. The place keeper (`lib/placeKeeper.ts`) watches every
// chunk and writes its latest height there, so a chunk recycles to its
// latest height (after a thread collapsed or a note arrived out of the
// band), and it corrects the scroll for a chunk above the reader changing
// height. This module only decides when a chunk unmounts.

import type { BlockHeights } from "./blockHeights.ts";
import type { ChunkRanges } from "./largeDiff.ts";
import type { CapturedContext } from "./panels.ts";
import { holdsReaderAnchor, isPinned, placeNamesRow } from "./pin.ts";

/** How often parked (pinned) unmount requests are re-checked while any are parked (ms). */
export const RECHECK_MS = 500;

export const chunkPinned = (
  element: Element,
  path: string,
  ranges: ChunkRanges,
  place: CapturedContext | null,
): boolean => isPinned(element) || holdsReaderAnchor(element, path, ranges, place);

export interface UnmountRequest {
  path: string;
  ranges: ChunkRanges;
  /** The chunk's identity: its scope, file and line span (`lib/blockHeights.ts`'s `chunkId`), not its layout. */
  id: string;
  /** The chunk's layout: its prefs key at the pane's width (`lib/blockHeights.ts`'s `withWidth`). */
  layout: string;
  /** The chunk's height as the observer saw it leave (layout is clean there). */
  height: number;
  unmount: () => void;
}

export interface ChunkRecycler {
  /** A recycled chunk's measured height, if it was measured at this exact layout. */
  heightOf: (id: string, layout: string) => number | undefined;
  requestUnmount: (element: Element, request: UnmountRequest) => void;
  cancel: (element: Element) => void;
  /**
   * Whether the reader's place in this document is on one of these rows, so a chunk new to it
   * starts out mounted: alignment can only aim at a row that is in the document.
   */
  holdsPlace: (path: string, ranges: ChunkRanges) => boolean;
  /** A chunk's rows took its placeholder's place. */
  mounted: () => void;
}

/** Outside a diff pane nothing recycles: chunks stay mounted once mounted. */
export const NO_RECYCLING: ChunkRecycler = {
  heightOf: () => undefined,
  requestUnmount: () => {},
  cancel: () => {},
  holdsPlace: () => false,
  mounted: () => {},
};

export const createChunkRecycler = ({
  inSession,
  place,
  placeHere,
  heights,
  onMounted,
  schedule = (callback) => requestAnimationFrame(callback),
  later = (callback, ms) => setTimeout(callback, ms),
}: {
  inSession: () => boolean;
  place: { readonly current: CapturedContext | null };
  /** That place, but null while the document being drawn is not the one it was read in. */
  placeHere: () => CapturedContext | null;
  /** The pane's height registry (`lib/blockHeights.ts`), shared with the place keeper and `FolderDiff`. */
  heights: BlockHeights;
  onMounted: () => void;
  schedule?: (callback: () => void) => unknown;
  /** A low-frequency timer for re-checking parked requests. */
  later?: (callback: () => void, ms: number) => unknown;
}): ChunkRecycler => {
  // Requests waiting for their frame, and pinned ones parked until their pin clears.
  const pending = new Map<Element, UnmountRequest>();
  let scheduled = false;
  let recheckArmed = false;

  const requestFlush = (): void => {
    if (scheduled) return;
    scheduled = true;
    schedule(flush);
  };

  const armRecheck = (): void => {
    if (recheckArmed) return;
    recheckArmed = true;
    later(() => {
      recheckArmed = false;
      if (pending.size > 0) requestFlush();
    }, RECHECK_MS);
  };

  const flush = (): void => {
    scheduled = false;
    if (pending.size === 0) return;
    if (inSession()) {
      requestFlush();
      return;
    }
    for (const [element, request] of pending) {
      if (!element.isConnected) {
        pending.delete(element);
        continue;
      }
      if (chunkPinned(element, request.path, request.ranges, place.current)) continue;
      pending.delete(element);
      // The place keeper's latest height, when it has one at this layout (it
      // follows a collapse or a note after the chunk left the band); else the
      // height the chunk left with.
      if (heights.get(request.id, request.layout) === undefined)
        heights.set(request.id, request.layout, request.height);
      request.unmount();
    }
    if (pending.size > 0) armRecheck();
  };

  return {
    heightOf: (id, layout) => heights.get(id, layout),
    requestUnmount: (element, request) => {
      pending.set(element, request);
      requestFlush();
    },
    cancel: (element) => {
      pending.delete(element);
    },
    holdsPlace: (path, ranges) => placeNamesRow(path, ranges, placeHere()),
    mounted: onMounted,
  };
};
