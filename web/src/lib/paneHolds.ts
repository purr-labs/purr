// The diff panes that hold the reader's place while the layout around them
// changes. Each pane registers itself; whoever is about to change the layout
// asks all of them at once, without knowing which are open. What stands above
// one pane asks that one alone.

import { LAYOUT_CORRECTION_MS } from "./readerPlace.ts";
import type { PlaceHold, ReaderPlace } from "./useReaderPlace.ts";

type Reader = Pick<ReaderPlace, "begin" | "shift">;

const readers = new Map<string, Reader>();

/** Registers a pane's reader; the returned call withdraws it (if still the one registered). */
export const registerPaneHold = (paneId: string, reader: Reader): (() => void) => {
  readers.set(paneId, reader);
  return () => {
    if (readers.get(paneId) === reader) readers.delete(paneId);
  };
};

/** Before a layout change: holds every registered pane. A drag keeps the answer and extends it per frame. */
export const holdPanes = (): PlaceHold => {
  const holds = [...readers.values()].map((reader) => reader.begin(LAYOUT_CORRECTION_MS));
  return {
    extend: () => {
      for (const hold of holds) hold.extend();
    },
  };
};

/** After what is above a pane grew by `by`, before the browser paints: its lines stay on screen. */
export const shiftPane = (paneId: string, by: number): void => readers.get(paneId)?.shift(by);
