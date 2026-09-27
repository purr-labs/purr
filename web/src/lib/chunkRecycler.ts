// Row-chunk recycling, per diff pane. A chunk that leaves the near band
// unmounts back to a placeholder of its MEASURED height (as the observer saw
// it leave), so the content below it does not move and neither does the
// reader. Pinned chunks stay: anything being typed into, focused, or holding
// an open popover; the focused, flashed, composer, note-form and blame lines;
// and the reader place's own anchors. A pinned chunk's request stays parked
// and is re-checked on later flushes (at least every `RECHECK_MS` while any
// are parked), so it unmounts once its pin clears, unless it re-entered the
// band first. Unmounts are batched to one frame and wait out any open
// correction session: an unmount mid-correction could move the rows the
// alignment is reading.
//
// Every chunk's height is also watched (one ResizeObserver per pane), for two
// things. A chunk above the reader that changes height (a placeholder
// replaced by rows of another height, a thread collapsing, a note arriving)
// moves everything the reader is looking at, and the browser's scroll
// anchoring does not correct changes inside a diff table: the observer's
// callback runs after layout and before paint, and scrolls by the change
// there. And a chunk recycles to its latest observed height, not the one it
// had when it left the band.
// See docs/superpowers/specs/2026-09-25-diff-row-recycling-design.md §2.

import { cssEscape } from "./cssEscape.ts";
import { anchorInRanges, keyInRanges, type ChunkRanges } from "./largeDiff.ts";
import type { CapturedContext } from "./panels.ts";

type Side = "LEFT" | "RIGHT";

/** The store fields a pin decision reads (a structural subset of the UI state). */
export interface PinState {
  path: string | null;
  focusLine: string | null;
  flashLine: string | null;
  composer: { path: string | null; side: Side; line: number } | null;
  noteForm: { side: Side; line: number } | null;
  blamePanelOpen: boolean;
  blameTarget: { path: string; side: Side | null; line: number | null } | null;
}

/** Most measured heights kept per pane: bounded, oldest first out. */
const MAX_HEIGHTS = 5000;

/** How often parked (pinned) unmount requests are re-checked while any are parked (ms). */
export const RECHECK_MS = 500;

export const chunkPinned = (
  element: Element,
  path: string,
  ranges: ChunkRanges,
  state: PinState,
  place: CapturedContext | null,
): boolean => {
  if (element.querySelector("textarea, [contenteditable='true'], [data-blame-open]") !== null) {
    return true;
  }
  const focused = element.ownerDocument.activeElement;
  if (focused !== null && focused !== element.ownerDocument.body && element.contains(focused)) {
    return true;
  }
  const here = state.path === path;
  if (here && (keyInRanges(state.focusLine, ranges) || keyInRanges(state.flashLine, ranges))) {
    return true;
  }
  const { composer, noteForm, blameTarget } = state;
  if (composer && composer.path === path && anchorInRanges(composer.side, composer.line, ranges)) {
    return true;
  }
  if (here && noteForm && anchorInRanges(noteForm.side, noteForm.line, ranges)) return true;
  if (
    state.blamePanelOpen &&
    blameTarget &&
    blameTarget.path === path &&
    blameTarget.side !== null &&
    blameTarget.line !== null &&
    anchorInRanges(blameTarget.side, blameTarget.line, ranges)
  ) {
    return true;
  }
  if (place) {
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
  }
  return false;
};

export interface UnmountRequest {
  path: string;
  ranges: ChunkRanges;
  heightKey: string;
  /** The chunk's height as the observer saw it leave (layout is clean there). */
  height: number;
  unmount: () => void;
}

export interface ChunkRecycler {
  /** A recycled chunk's measured height, if it was measured at the pane's current width. */
  heightOf: (heightKey: string) => number | undefined;
  requestUnmount: (element: Element, request: UnmountRequest) => void;
  cancel: (element: Element) => void;
  /** Watch a chunk's height (placeholder or rows) for as long as it is in the document. */
  track: (element: Element, heightKey: string) => void;
  untrack: (element: Element) => void;
}

/** Outside a diff pane nothing recycles: chunks stay mounted once mounted. */
export const NO_RECYCLING: ChunkRecycler = {
  heightOf: () => undefined,
  requestUnmount: () => {},
  cancel: () => {},
  track: () => {},
  untrack: () => {},
};

/** One observed size change: the chunk and its new border-box height. */
export interface ChunkResize {
  target: Element;
  height: number;
}

export interface ResizeWatcher {
  observe: (element: Element) => void;
  unobserve: (element: Element) => void;
}

/** The browser's ResizeObserver, reporting border-box heights; none where there is none (jsdom). */
const browserResizeWatcher = (callback: (entries: ChunkResize[]) => void): ResizeWatcher | null => {
  if (typeof ResizeObserver === "undefined") return null;
  const observer = new ResizeObserver((entries) =>
    callback(
      entries.map((entry) => ({
        target: entry.target,
        height: entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height,
      })),
    ),
  );
  return {
    observe: (element) => observer.observe(element),
    unobserve: (element) => observer.unobserve(element),
  };
};

const PLACEHOLDER_CLASS = "row-chunk-placeholder";

export const createChunkRecycler = ({
  inSession,
  place,
  paneWidth,
  getState,
  schedule = (callback) => requestAnimationFrame(callback),
  later = (callback, ms) => setTimeout(callback, ms),
  scroller = () => null,
  observeResize = browserResizeWatcher,
}: {
  inSession: () => boolean;
  place: { readonly current: CapturedContext | null };
  paneWidth: { readonly current: number | null };
  getState: () => PinState;
  schedule?: (callback: () => void) => unknown;
  /** A low-frequency timer for re-checking parked requests. */
  later?: (callback: () => void, ms: number) => unknown;
  /** The pane's scroll container (`.diff`). */
  scroller?: () => HTMLElement | null;
  observeResize?: (callback: (entries: ChunkResize[]) => void) => ResizeWatcher | null;
}): ChunkRecycler => {
  const heights = new Map<string, { height: number; width: number | null }>();
  // What the observer last saw of each tracked chunk.
  const tracked = new Map<
    Element,
    { heightKey: string; height: number | undefined; placeholder: boolean }
  >();

  const remember = (heightKey: string, height: number): void => {
    heights.delete(heightKey);
    heights.set(heightKey, { height, width: paneWidth.current });
    if (heights.size > MAX_HEIGHTS) {
      const oldest = heights.keys().next().value;
      if (oldest !== undefined) heights.delete(oldest);
    }
  };

  // Runs after layout, before paint: every read here is free, and a scroll
  // written here is what the frame paints.
  const onResize = (entries: ChunkResize[]): void => {
    const pane = scroller();
    const viewTop = pane?.getBoundingClientRect().top ?? 0;
    const correcting = pane !== null && !inSession();
    let shift = 0;
    for (const { target, height } of entries) {
      const entry = tracked.get(target);
      if (!entry) continue;
      const previous = entry.height;
      const wasPlaceholder = entry.placeholder;
      const placeholder = target.classList.contains(PLACEHOLDER_CLASS);
      entry.height = height;
      entry.placeholder = placeholder;
      if (!placeholder) remember(entry.heightKey, height);
      if (!correcting || previous === undefined || previous === height) continue;
      const top = target.getBoundingClientRect().top;
      // A placeholder the reader could see held nothing to read; the reader
      // reads below it, so a mount that starts above the viewport top is
      // corrected. A change inside mounted rows is corrected only if the whole
      // chunk was above the viewport: otherwise it may be below the reader.
      const aboveReader =
        wasPlaceholder && !placeholder ? top < viewTop : top + previous <= viewTop;
      if (!aboveReader) continue;
      // In a folder, only the section the reader is in: the browser's scroll
      // anchoring does correct for sections above it (it anchors on sections),
      // and correcting those too would move the reader twice.
      const section = target.closest("[data-section-path]");
      if (section) {
        const box = section.getBoundingClientRect();
        if (box.top > viewTop || box.bottom <= viewTop) continue;
      }
      shift += height - previous;
    }
    if (pane && shift !== 0) pane.scrollTop += shift;
  };
  const watcher = observeResize(onResize);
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
    const state = getState();
    for (const [element, request] of pending) {
      if (!element.isConnected) {
        pending.delete(element);
        continue;
      }
      if (chunkPinned(element, request.path, request.ranges, state, place.current)) continue;
      pending.delete(element);
      // The observer's latest height, when it has one (it follows a collapse
      // or a note after the chunk left the band); else the leaving height.
      const seen = tracked.get(element);
      if (seen?.height === undefined || seen.placeholder)
        remember(request.heightKey, request.height);
      request.unmount();
    }
    if (pending.size > 0) armRecheck();
  };

  return {
    heightOf: (heightKey) => {
      const entry = heights.get(heightKey);
      return entry && entry.width === paneWidth.current ? entry.height : undefined;
    },
    requestUnmount: (element, request) => {
      pending.set(element, request);
      requestFlush();
    },
    cancel: (element) => {
      pending.delete(element);
    },
    track: (element, heightKey) => {
      const entry = tracked.get(element);
      if (entry) {
        entry.heightKey = heightKey;
        return;
      }
      tracked.set(element, {
        heightKey,
        height: undefined,
        placeholder: element.classList.contains(PLACEHOLDER_CLASS),
      });
      watcher?.observe(element);
    },
    untrack: (element) => {
      tracked.delete(element);
      watcher?.unobserve(element);
    },
  };
};
