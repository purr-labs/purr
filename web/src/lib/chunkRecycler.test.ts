import { describe, expect, it, vi } from "vitest";

import { createBlockHeights, type BlockHeights } from "./blockHeights.ts";
import { chunkPinned, createChunkRecycler } from "./chunkRecycler.ts";
import { chunkRanges } from "./largeDiff.ts";
import type { CapturedContext } from "./panels.ts";

/** A layout key standing in for a real one (`lib/blockHeights.ts`'s `layoutKey`) — these
 * tests only care that a DIFFERENT string invalidates, not what the string contains. */
const LAYOUT_800 = "layout@800";
const LAYOUT_640 = "layout@640";

const ranges = chunkRanges(Array.from({ length: 100 }, (_, i) => ({ left: null, right: i + 101 }))); // RIGHT:101..200

const chunk = (html = "<tr><td>row</td></tr>"): HTMLElement => {
  const table = document.createElement("table");
  const body = document.createElement("tbody");
  body.innerHTML = html;
  table.append(body);
  document.body.append(table);
  return body;
};

const place = (partial: Partial<CapturedContext>): CapturedContext => ({
  focusLine: null,
  focusedOffsetTop: null,
  focusedInView: false,
  focusedSectionPath: null,
  anchors: [],
  ...partial,
});

// `chunkPinned` is `isPinned(element) || holdsReaderAnchor(...)` (lib/pin.ts):
// these tests cover the wiring; `pin.test.ts` covers each predicate and
// each `data-pin` source on its own.
describe("chunkPinned", () => {
  it("an idle chunk is not pinned", () => {
    expect(chunkPinned(chunk(), "a.ts", ranges, null)).toBe(false);
  });

  it("pins via isPinned: an element wearing data-pin, anywhere inside it", () => {
    expect(
      chunkPinned(chunk('<tr><td><div data-pin=""></div></td></tr>'), "a.ts", ranges, null),
    ).toBe(true);
  });

  it("pins via isPinned: focus held inside it", () => {
    const body = chunk('<tr><td><button id="b">x</button></td></tr>');
    body.querySelector<HTMLButtonElement>("#b")!.focus();
    expect(chunkPinned(body, "a.ts", ranges, null)).toBe(true);
  });

  it("pins via holdsReaderAnchor: the reader place's focus line, its anchors, its thread card", () => {
    expect(chunkPinned(chunk(), "a.ts", ranges, place({ focusLine: "RIGHT:140" }))).toBe(true);
    expect(
      chunkPinned(
        chunk(),
        "a.ts",
        ranges,
        place({ anchors: [{ key: "RIGHT:160", sectionPath: "a.ts", offsetTop: 0 }] }),
      ),
    ).toBe(true);
    expect(
      chunkPinned(
        chunk(),
        "a.ts",
        ranges,
        place({ anchors: [{ key: "RIGHT:160", sectionPath: "b.ts", offsetTop: 0 }] }),
      ),
    ).toBe(false);
    const withThread = chunk('<tr><td><div data-thread-id="T_1"></div></td></tr>');
    expect(
      chunkPinned(
        withThread,
        "a.ts",
        ranges,
        place({ thread: { id: "T_1", sectionPath: null, offsetTop: 0 } }),
      ),
    ).toBe(true);
  });
});

const setup = (overrides: Partial<{ inSession: () => boolean; heights: BlockHeights }> = {}) => {
  const frames: (() => void)[] = [];
  const timers: (() => void)[] = [];
  const heights = overrides.heights ?? createBlockHeights();
  const recycler = createChunkRecycler({
    onMounted: () => {},
    inSession: overrides.inSession ?? (() => false),
    place: { current: null },
    placeHere: () => null,
    heights,
    schedule: (callback) => frames.push(callback),
    later: (callback) => timers.push(callback),
  });
  const runFrame = (): void => {
    const due = frames.splice(0);
    due.forEach((callback) => callback());
  };
  const runTimers = (): void => {
    const due = timers.splice(0);
    due.forEach((callback) => callback());
  };
  return { recycler, runFrame, runTimers, frames, timers, heights };
};

describe("createChunkRecycler", () => {
  it("unmounts on the next frame and remembers the chunk's measured height", () => {
    const { recycler, runFrame } = setup();
    const unmount = vi.fn();
    recycler.requestUnmount(chunk(), {
      path: "a.ts",
      ranges,
      id: "k",
      layout: LAYOUT_800,
      height: 2345.5,
      unmount,
    });
    expect(unmount).not.toHaveBeenCalled();
    runFrame();
    expect(unmount).toHaveBeenCalledOnce();
    expect(recycler.heightOf("k", LAYOUT_800)).toBe(2345.5);
  });

  it("forgets a height measured at another layout (e.g. another pane width)", () => {
    const { recycler, runFrame } = setup();
    recycler.requestUnmount(chunk(), {
      path: "a.ts",
      ranges,
      id: "k",
      layout: LAYOUT_800,
      height: 100,
      unmount: () => {},
    });
    runFrame();
    expect(recycler.heightOf("k", LAYOUT_640)).toBeUndefined();
    expect(recycler.heightOf("k", LAYOUT_800)).toBe(100);
  });

  // The place keeper (lib/placeKeeper.ts) writes a chunk's latest height to
  // the registry whenever it changes, including after the chunk left the band
  // (its thread collapsed): the chunk recycles to that, not to its leaving height.
  it("recycles a chunk to the height the place keeper last recorded, not the height it left with", () => {
    const { recycler, runFrame, heights } = setup();
    heights.set("k", LAYOUT_800, 450);
    recycler.requestUnmount(chunk(), {
      path: "a.ts",
      ranges,
      id: "k",
      layout: LAYOUT_800,
      height: 600,
      unmount: () => {},
    });
    runFrame();
    expect(recycler.heightOf("k", LAYOUT_800)).toBe(450);
  });

  it("a chunk back in the near band before its frame stays mounted", () => {
    const { recycler, runFrame } = setup();
    const element = chunk();
    const unmount = vi.fn();
    recycler.requestUnmount(element, {
      path: "a.ts",
      ranges,
      id: "k",
      layout: LAYOUT_800,
      height: 1,
      unmount,
    });
    recycler.cancel(element);
    runFrame();
    expect(unmount).not.toHaveBeenCalled();
  });

  it("never unmounts during a correction session, and does once it ends", () => {
    let open = true;
    const { recycler, runFrame } = setup({ inSession: () => open });
    const unmount = vi.fn();
    recycler.requestUnmount(chunk(), {
      path: "a.ts",
      ranges,
      id: "k",
      layout: LAYOUT_800,
      height: 1,
      unmount,
    });
    runFrame();
    runFrame();
    expect(unmount).not.toHaveBeenCalled();
    open = false;
    runFrame();
    expect(unmount).toHaveBeenCalledOnce();
  });

  it("a pinned chunk's request stays parked and unmounts on a re-check once its pin clears", () => {
    const { recycler, runFrame, runTimers, timers } = setup();
    const element = chunk('<tr><td><div id="p" data-pin=""></div></td></tr>');
    const unmount = vi.fn();
    recycler.requestUnmount(element, {
      path: "a.ts",
      ranges,
      id: "k",
      layout: LAYOUT_800,
      height: 1,
      unmount,
    });
    runFrame();
    expect(unmount).not.toHaveBeenCalled();
    expect(timers).toHaveLength(1);
    runTimers();
    runFrame();
    expect(unmount).not.toHaveBeenCalled();
    element.querySelector("#p")!.remove();
    runTimers();
    runFrame();
    expect(unmount).toHaveBeenCalledOnce();
    expect(timers).toHaveLength(0);
  });

  it("a parked request is dropped when its chunk re-enters the band", () => {
    const { recycler, runFrame, runTimers } = setup();
    const element = chunk('<tr><td><div id="p" data-pin=""></div></td></tr>');
    const unmount = vi.fn();
    recycler.requestUnmount(element, {
      path: "a.ts",
      ranges,
      id: "k",
      layout: LAYOUT_800,
      height: 1,
      unmount,
    });
    runFrame();
    recycler.cancel(element);
    element.querySelector("#p")!.remove();
    runTimers();
    runFrame();
    expect(unmount).not.toHaveBeenCalled();
  });

  it("a pinned chunk is left mounted", () => {
    const { recycler, runFrame } = setup();
    const unmount = vi.fn();
    recycler.requestUnmount(chunk('<tr><td><div data-pin=""></div></td></tr>'), {
      path: "a.ts",
      ranges,
      id: "k",
      layout: LAYOUT_800,
      height: 1,
      unmount,
    });
    runFrame();
    expect(unmount).not.toHaveBeenCalled();
  });
});
