// Holds the reader's line in a prose pane (the Conversation) while the pane's
// width changes: a drag of its edge, a key on the handle, the window or the
// sidebar squeezing it. `lib/readerPlace.ts` has the rules, as for the diff
// pane; the place is a character of the line being read (`lib/textAnchor.ts`)
// rather than a diff row. Outside a width change the pane is its place
// keeper's, or the browser's own scroll anchoring's.

import { useEffect, useMemo, type RefObject } from "react";

import {
  INITIAL_PLACE,
  LAYOUT_CORRECTION_MS,
  isPaneScrollKey,
  step,
  type PlaceEvent,
} from "./readerPlace.ts";
import { captureTextAnchor, holdsText, textAnchorDrift, type TextAnchor } from "./textAnchor.ts";
import { now as monotonicNow } from "./useReaderPlace.ts";

/** A held character this close to its place has not moved (scroll positions round to half a pixel). */
const KEPT_PX = 0.5;

/** How long after the last scroll or content change the reader's line is looked for: never per scroll frame. */
const SETTLE_MS = 100;

export interface WidthHold {
  /**
   * A width change is being held, or has reached layout and is about to be:
   * the place keeper stands aside, whichever observer runs first.
   */
  inSession: () => boolean;
  /** The pane's or its document's size changed (after layout, before paint). */
  resized: () => void;
  onScroll: () => void;
  /** The reader is driving, or a jump is about to position them: stop holding. */
  release: () => void;
  /** Another PR's conversation: its place is captured once it settles. */
  navigate: () => void;
}

const afterSettling = (callback: () => void): (() => void) => {
  const timer = setTimeout(callback, SETTLE_MS);
  return () => clearTimeout(timer);
};

export const createWidthHold = ({
  scroller,
  root,
  capture = captureTextAnchor,
  drift = textAnchorDrift,
  now = monotonicNow,
  schedule = afterSettling,
}: {
  scroller: () => HTMLElement | null;
  /** The pane's document: the part of it that is read. */
  root: () => Element | null;
  capture?: (pane: HTMLElement, root: Element) => TextAnchor | null;
  drift?: (pane: HTMLElement, anchor: TextAnchor) => number | null;
  now?: () => number;
  /** Runs the callback once things settle; the result calls it off. */
  schedule?: (callback: () => void) => () => void;
}): WidthHold => {
  let state = INITIAL_PLACE;
  let anchor: TextAnchor | null = null;
  // The sizes last handled; null before the first measurement and while hidden.
  let width: number | null = null;
  let height: number | null = null;
  let callOffCapture = (): void => {};

  const visiblePane = (): HTMLElement | null => {
    const pane = scroller();
    return pane !== null && pane.clientHeight > 0 && pane.clientWidth > 0 ? pane : null;
  };
  const widthPending = (): boolean => {
    const pane = visiblePane();
    return pane !== null && width !== null && pane.clientWidth !== width;
  };

  const inSession = (): boolean => state.session !== null && now() <= state.session.until;
  /** Whether what is held is still where the reader had it. */
  const inPlace = (pane: HTMLElement): boolean =>
    anchor !== null && Math.abs(drift(pane, anchor) ?? Infinity) <= KEPT_PX;

  const captureNow = (): void => {
    const pane = visiblePane();
    const document = root();
    // With a width change pending the text has already re-wrapped: the line
    // captured before it is the reader's.
    if (pane === null || document === null || widthPending()) return;
    // A character still held is in its place (a scroll or a content change that
    // moved it dropped it) and stays the reader's, not whichever starts the line
    // at this width. One that has left the document (an edited comment) is no
    // longer what is read.
    if (anchor === null || !holdsText(pane, anchor)) anchor = capture(pane, document);
    width = pane.clientWidth;
    dispatch({ kind: anchor === null ? "navigate" : "captured" });
  };
  const captureOnceSettled = (): void => {
    callOffCapture();
    callOffCapture = schedule(() => dispatch({ kind: "settled" }));
  };

  const align = (): void => {
    const pane = visiblePane();
    if (pane === null || anchor === null) return;
    const moved = drift(pane, anchor);
    if (moved === null || moved === 0) return;
    pane.scrollTop += moved;
    dispatch({ kind: "aligned", scrollTop: pane.scrollTop });
  };

  const dispatch = (event: PlaceEvent): void => {
    const next = step(state, event, now());
    state = next.state;
    if (next.command === "align") align();
    else if (next.command === "capture" && event.kind === "content-resized") {
      const pane = visiblePane();
      if (pane !== null && !inPlace(pane)) forget();
      captureOnceSettled();
    }
    // An intent with no place yet has nothing to hold: the place is where the reader is now.
    else if (next.command === "capture" || next.command === "centre-focus") captureNow();
  };

  const forget = (): void => {
    anchor = null;
    dispatch({ kind: "navigate" });
  };

  return {
    inSession: () => inSession() || widthPending(),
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
      if (pane === null || pane.scrollTop === state.ownScrollTop) return;
      // Whoever scrolled, a scroll that left the held line in place kept it
      // there (the place keeper, the browser's anchoring), and any other has
      // taken the reader elsewhere. With a width change pending the line can't
      // tell: in a session the scroll is the hold's or the browser's.
      if (widthPending()) {
        if (inSession()) return;
      } else if (inPlace(pane)) {
        // The line's place is at this scroll position now, not at the hold's last one.
        dispatch({ kind: "aligned", scrollTop: pane.scrollTop });
        return;
      }
      forget();
      captureOnceSettled();
    },
    release: () => dispatch({ kind: "release" }),
    navigate: () => {
      forget();
      captureOnceSettled();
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
      if (isPaneScrollKey(event.key, target)) hold.release();
    };
    const events = ["wheel", "touchstart", "pointerdown"] as const;
    for (const name of events) node.addEventListener(name, hold.release, { passive: true });
    node.addEventListener("keydown", onKey);
    return () => {
      for (const name of events) node.removeEventListener(name, hold.release);
      node.removeEventListener("keydown", onKey);
    };
  }, [pane, hold]);
  return hold;
};
