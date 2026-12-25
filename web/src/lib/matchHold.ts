// Keeps what a find went to where the reader sees it, while content around it still arrives
// (images, diagrams, highlighting), until the reader's next input in the pane or `release`. A
// place without a match is held the same, past the end of its mark: content can take longer.
//
// Not the browser's scroll anchoring: WebKit has none, Chrome's does nothing at the very top of a
// scroller, and both lose their place when the text is rendered again. It is off meanwhile, so no
// change is corrected twice. Not the place keeper either: it corrects for blocks React renders,
// and a rendered document is one of those, however much changes in it.

/** A move smaller than this is rounding. */
const KEPT_PX = 0.5;

export interface MatchHold {
  /** Holds `range` where it is now; `again` finds it once its text has been replaced. */
  hold: (range: Range, again: () => Range | null) => void;
  release: () => void;
}

/** `subscribe` tells of each new answer of the find, which `again` may read. */
export const createMatchHold = (
  scroller: HTMLElement,
  subscribe: (listener: () => void) => () => void,
): MatchHold => {
  let held: { range: Range; readonly again: () => Range | null; readonly top: number } | null =
    null;
  let end: (() => void) | null = null;

  const keep = (): void => {
    if (!held) return;
    // Text that left the page leaves its range empty.
    if (held.range.collapsed || !held.range.startContainer.isConnected) {
      const range = held.again();
      if (!range || range.collapsed) return;
      held.range = range;
    }
    if (held.range.getClientRects().length === 0) return;
    const moved = held.range.getBoundingClientRect().top - held.top;
    if (Math.abs(moved) >= KEPT_PX) scroller.scrollTop += moved;
  };

  const release = (): void => {
    held = null;
    end?.();
    end = null;
  };

  const watch = (): (() => void) => {
    const input = new AbortController();
    const options = { passive: true, signal: input.signal };
    // A press or a key can also open something above the match: it is what the reader watches then.
    for (const type of ["wheel", "touchmove", "pointerdown", "keydown"]) {
      scroller.addEventListener(type, release, options);
    }
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(keep);
    for (const child of scroller.children) sizes?.observe(child);
    const unsubscribe = subscribe(keep);
    const { overflowAnchor } = scroller.style;
    scroller.style.overflowAnchor = "none";
    return () => {
      input.abort();
      sizes?.disconnect();
      unsubscribe();
      scroller.style.overflowAnchor = overflowAnchor;
    };
  };

  return {
    hold: (range, again) => {
      held = { range, again, top: range.getBoundingClientRect().top };
      end ??= watch();
    },
    release,
  };
};
