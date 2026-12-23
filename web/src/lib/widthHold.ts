// Holds the reader's line in a prose pane (the Conversation) while the pane's
// width changes: a drag of its edge, a key on the handle, the window or the
// sidebar squeezing it. `lib/readerPlace.ts` has the rules, as for the diff
// pane; the place is a character of the line being read (`lib/textAnchor.ts`)
// rather than a diff row. Outside a width change the pane is its place
// keeper's, or the browser's own scroll anchoring's.

import { useEffect, useMemo, type RefObject } from "react";

import { INITIAL_PLACE, isPaneScrollKey, step, type PlaceEvent } from "./readerPlace.ts";
import { captureTextAnchor, holdsText, textAnchorDrift, type TextAnchor } from "./textAnchor.ts";
import { LAYOUT_CORRECTION_MS, now as monotonicNow } from "./useReaderPlace.ts";

/** A held character this close to its place has not moved (scroll positions round to half a pixel). */
const KEPT_PX = 0.5;

export interface WidthHold {
  /**
   * A width change is being held, or has reached layout and is about to be:
   * the place keeper stands aside, whichever observer runs first.
   */
  inSession: () => boolean;
  /** The pane's or its document's size changed (after layout, before paint). */
  resized: () => void;
  onScroll: () => void;
  /** The reader is driving: stop holding. */
  gesture: () => void;
  /** A jump is about to position the reader: stop holding. */
  release: () => void;
  /** Another PR's conversation: its place is captured on the next frame. */
  navigate: () => void;
}

export const createWidthHold = ({
  scroller,
  root,
  capture = captureTextAnchor,
  drift = textAnchorDrift,
  now = monotonicNow,
  schedule = requestAnimationFrame,
}: {
  scroller: () => HTMLElement | null;
  /** The pane's document: the part of it that is read. */
  root: () => Element | null;
  capture?: (pane: HTMLElement, root: Element) => TextAnchor | null;
  drift?: (pane: HTMLElement, anchor: TextAnchor) => number | null;
  now?: () => number;
  schedule?: (callback: () => void) => unknown;
}): WidthHold => {
  let state = INITIAL_PLACE;
  let anchor: TextAnchor | null = null;
  // The sizes last handled; null before the first measurement and while hidden.
  let width: number | null = null;
  let height: number | null = null;
  let captureDue = false;

  const visiblePane = (): HTMLElement | null => {
    const pane = scroller();
    return pane !== null && pane.clientHeight > 0 && pane.clientWidth > 0 ? pane : null;
  };
  const widthPending = (): boolean => {
    const pane = visiblePane();
    return pane !== null && width !== null && pane.clientWidth !== width;
  };

  /**
   * During a session, a scroll neither the hold nor the browser's anchoring
   * made (find in page, focus moving to a field): the held line is off its
   * place. Kept, it would pull the reader back at the next width change. A
   * pane clamped at its bottom is the hold's own last write, and stays held.
   */
  const movedByOthers = (pane: HTMLElement): boolean =>
    state.session !== null &&
    anchor !== null &&
    pane.scrollTop !== state.ownScrollTop &&
    !widthPending() &&
    Math.abs(drift(pane, anchor) ?? 0) > KEPT_PX;

  const captureNow = (): void => {
    const pane = visiblePane();
    const document = root();
    // With a width change pending the text has already re-wrapped: the line
    // captured before it is the reader's.
    if (pane === null || document === null || widthPending()) return;
    // Still where it was (the pane moved to keep it there): the same character
    // stays the reader's, not whichever starts the line at this width. One that
    // has left the document (an edited comment) is no longer what is read.
    const moved = anchor !== null && holdsText(pane, anchor) ? drift(pane, anchor) : null;
    if (moved === null || Math.abs(moved) > KEPT_PX) anchor = capture(pane, document);
    width = pane.clientWidth;
    dispatch({ kind: anchor === null ? "navigate" : "captured" });
  };

  const align = (): void => {
    const pane = visiblePane();
    if (pane === null || anchor === null) return;
    const moved = drift(pane, anchor);
    if (moved === null || moved === 0) return;
    pane.scrollTop += moved;
    dispatch({ kind: "aligned", scrollTop: pane.scrollTop });
  };

  const captureNextFrame = (): void => {
    if (captureDue) return;
    captureDue = true;
    schedule(() => {
      captureDue = false;
      dispatch({ kind: "settled" });
    });
  };

  const dispatch = (event: PlaceEvent): void => {
    const next = step(state, event, now());
    state = next.state;
    if (next.command === "align") align();
    else if (next.command === "capture" && event.kind === "content-resized") captureNextFrame();
    // The reader scrolled after the width changed but before it was handled:
    // the line from before is theirs no longer, and handling it captures anew.
    else if (next.command === "capture" && event.kind === "scroll" && widthPending()) forget();
    // An intent with no place yet has nothing to hold: the place is where the reader is now.
    else if (next.command === "capture" || next.command === "centre-focus") captureNow();
  };

  const forget = (): void => {
    anchor = null;
    dispatch({ kind: "navigate" });
  };

  return {
    inSession: () => (state.session !== null && now() <= state.session.until) || widthPending(),
    resized: () => {
      const pane = visiblePane();
      if (pane === null) {
        // What changes while the pane is hidden was never on screen.
        width = null;
        height = null;
        forget();
        return;
      }
      const from = { width, height };
      width = pane.clientWidth;
      height = pane.scrollHeight;
      if (from.width !== null && from.width !== width) {
        dispatch({ kind: "intent", windowMs: LAYOUT_CORRECTION_MS });
      } else if (from.height !== height) {
        dispatch({ kind: "content-resized" });
      }
    },
    onScroll: () => {
      const pane = visiblePane();
      if (pane === null) return;
      if (movedByOthers(pane)) dispatch({ kind: "release" });
      dispatch({ kind: "scroll", scrollTop: pane.scrollTop });
    },
    gesture: () => dispatch({ kind: "gesture" }),
    release: () => dispatch({ kind: "release" }),
    navigate: () => {
      forget();
      captureNextFrame();
    },
  };
};

/**
 * The pane's width hold, wired to its sizes and the reader's gestures. Its
 * document element (`rootSelector`) is watched from when `hasDocument` says it
 * has rendered.
 */
export const useWidthHold = (
  pane: RefObject<HTMLElement | null>,
  rootSelector: string,
  hasDocument: boolean,
): WidthHold => {
  const hold = useMemo(
    () =>
      createWidthHold({
        scroller: () => pane.current,
        root: () => pane.current?.querySelector(rootSelector) ?? null,
      }),
    [pane, rootSelector],
  );
  useEffect(() => {
    const node = pane.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(hold.resized);
    observer.observe(node);
    const root = node.querySelector(rootSelector);
    if (root) observer.observe(root);
    return () => observer.disconnect();
  }, [pane, rootSelector, hold, hasDocument]);
  useEffect(() => {
    const node = pane.current;
    if (!node) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (isPaneScrollKey(event.key, target)) hold.gesture();
    };
    const events = ["wheel", "touchstart", "pointerdown"] as const;
    for (const name of events) node.addEventListener(name, hold.gesture, { passive: true });
    node.addEventListener("keydown", onKey);
    return () => {
      for (const name of events) node.removeEventListener(name, hold.gesture);
      node.removeEventListener("keydown", onKey);
    };
  }, [pane, hold]);
  return hold;
};
