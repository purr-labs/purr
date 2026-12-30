// The diff panes that hold the reader's place while the layout around them
// changes. Each pane registers itself; whoever is about to change the layout
// asks all of them at once, without knowing which are open. What stands above
// one pane asks that one alone.

import { LAYOUT_CORRECTION_MS } from "./readerPlace.ts";
import type { MakeRoom, PlaceHold, ReaderPlace } from "./useReaderPlace.ts";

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

const ends = new Map<string, MakeRoom>();

/** Registers what gives a pane room at its end, called before the pane is scrolled by `by` for it. */
export const registerPaneEnd = (paneId: string, makeRoom: MakeRoom): (() => void) => {
  ends.set(paneId, makeRoom);
  return () => {
    if (ends.get(paneId) === makeRoom) ends.delete(paneId);
  };
};

/**
 * After what is above a pane grew by `by`, or what it has over its own lines did, before the
 * browser paints: its lines stay on screen.
 */
export const shiftPane = (paneId: string, by: number): void => {
  readers.get(paneId)?.shift(by, ends.get(paneId));
};
