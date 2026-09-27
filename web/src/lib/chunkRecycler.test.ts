import { describe, expect, it, vi } from "vitest";

import { chunkPinned, createChunkRecycler, type PinState } from "./chunkRecycler.ts";
import { chunkRanges } from "./largeDiff.ts";
import type { CapturedContext } from "./panels.ts";

const ranges = chunkRanges(Array.from({ length: 100 }, (_, i) => ({ left: null, right: i + 101 }))); // RIGHT:101..200

const idle: PinState = {
  path: "a.ts",
  focusLine: null,
  flashLine: null,
  composer: null,
  noteForm: null,
  blamePanelOpen: false,
  blameTarget: null,
};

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

describe("chunkPinned", () => {
  it("an idle chunk is not pinned", () => {
    expect(chunkPinned(chunk(), "a.ts", ranges, idle, null)).toBe(false);
  });

  it("pins what is being typed into, focused, or anchored to an open popover", () => {
    expect(
      chunkPinned(chunk("<tr><td><textarea></textarea></td></tr>"), "a.ts", ranges, idle, null),
    ).toBe(true);
    expect(
      chunkPinned(chunk('<tr><td data-blame-open="true"></td></tr>'), "a.ts", ranges, idle, null),
    ).toBe(true);
    const body = chunk('<tr><td><button id="b">x</button></td></tr>');
    body.querySelector<HTMLButtonElement>("#b")!.focus();
    expect(chunkPinned(body, "a.ts", ranges, idle, null)).toBe(true);
  });

  it("pins the focused, flashed, composer, note-form and blame lines of THIS file only", () => {
    expect(chunkPinned(chunk(), "a.ts", ranges, { ...idle, focusLine: "RIGHT:150" }, null)).toBe(
      true,
    );
    expect(chunkPinned(chunk(), "b.ts", ranges, { ...idle, focusLine: "RIGHT:150" }, null)).toBe(
      false,
    );
    expect(chunkPinned(chunk(), "a.ts", ranges, { ...idle, flashLine: "RIGHT:101" }, null)).toBe(
      true,
    );
    expect(chunkPinned(chunk(), "a.ts", ranges, { ...idle, focusLine: "RIGHT:201" }, null)).toBe(
      false,
    );
    const composer = { path: "a.ts", side: "RIGHT" as const, line: 120 };
    expect(chunkPinned(chunk(), "a.ts", ranges, { ...idle, composer }, null)).toBe(true);
    expect(chunkPinned(chunk(), "b.ts", ranges, { ...idle, composer }, null)).toBe(false);
    expect(
      chunkPinned(
        chunk(),
        "a.ts",
        ranges,
        { ...idle, noteForm: { side: "RIGHT", line: 110 } },
        null,
      ),
    ).toBe(true);
    const blameTarget = { path: "a.ts", side: "RIGHT" as const, line: 130 };
    expect(
      chunkPinned(chunk(), "a.ts", ranges, { ...idle, blamePanelOpen: true, blameTarget }, null),
    ).toBe(true);
    expect(
      chunkPinned(chunk(), "a.ts", ranges, { ...idle, blamePanelOpen: false, blameTarget }, null),
    ).toBe(false);
  });

  it("pins the reader's place: its focus line, its anchors, its thread card", () => {
    expect(chunkPinned(chunk(), "a.ts", ranges, idle, place({ focusLine: "RIGHT:140" }))).toBe(
      true,
    );
    expect(
      chunkPinned(
        chunk(),
        "a.ts",
        ranges,
        idle,
        place({ anchors: [{ key: "RIGHT:160", sectionPath: "a.ts", offsetTop: 0 }] }),
      ),
    ).toBe(true);
    expect(
      chunkPinned(
        chunk(),
        "a.ts",
        ranges,
        idle,
        place({ anchors: [{ key: "RIGHT:160", sectionPath: "b.ts", offsetTop: 0 }] }),
      ),
    ).toBe(false);
    const withThread = chunk('<tr><td><div data-thread-id="T_1"></div></td></tr>');
    expect(
      chunkPinned(
        withThread,
        "a.ts",
        ranges,
        idle,
        place({ thread: { id: "T_1", sectionPath: null, offsetTop: 0 } }),
      ),
    ).toBe(true);
  });
});

describe("createChunkRecycler", () => {
  const setup = (
    overrides: Partial<{ inSession: () => boolean; state: PinState; width: number | null }> = {},
  ) => {
    const frames: (() => void)[] = [];
    const timers: (() => void)[] = [];
    const paneWidth = { current: overrides.width === undefined ? 800 : overrides.width };
    const state = { current: overrides.state ?? idle };
    const recycler = createChunkRecycler({
      inSession: overrides.inSession ?? (() => false),
      place: { current: null },
      paneWidth,
      getState: () => state.current,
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
    return { recycler, runFrame, runTimers, frames, timers, paneWidth, state };
  };

  it("unmounts on the next frame and remembers the chunk's measured height", () => {
    const { recycler, runFrame } = setup();
    const unmount = vi.fn();
    recycler.requestUnmount(chunk(), {
      path: "a.ts",
      ranges,
      heightKey: "k",
      height: 2345.5,
      unmount,
    });
    expect(unmount).not.toHaveBeenCalled();
    runFrame();
    expect(unmount).toHaveBeenCalledOnce();
    expect(recycler.heightOf("k")).toBe(2345.5);
  });

  it("forgets a height measured at another pane width", () => {
    const { recycler, runFrame, paneWidth } = setup();
    recycler.requestUnmount(chunk(), {
      path: "a.ts",
      ranges,
      heightKey: "k",
      height: 100,
      unmount: () => {},
    });
    runFrame();
    paneWidth.current = 640;
    expect(recycler.heightOf("k")).toBeUndefined();
  });

  it("a chunk back in the near band before its frame stays mounted", () => {
    const { recycler, runFrame } = setup();
    const element = chunk();
    const unmount = vi.fn();
    recycler.requestUnmount(element, { path: "a.ts", ranges, heightKey: "k", height: 1, unmount });
    recycler.cancel(element);
    runFrame();
    expect(unmount).not.toHaveBeenCalled();
  });

  it("never unmounts during a correction session, and does once it ends", () => {
    let open = true;
    const { recycler, runFrame } = setup({ inSession: () => open });
    const unmount = vi.fn();
    recycler.requestUnmount(chunk(), { path: "a.ts", ranges, heightKey: "k", height: 1, unmount });
    runFrame();
    runFrame();
    expect(unmount).not.toHaveBeenCalled();
    open = false;
    runFrame();
    expect(unmount).toHaveBeenCalledOnce();
  });

  it("a pinned chunk's request stays parked and unmounts on a re-check once its pin clears", () => {
    const { recycler, runFrame, runTimers, timers, state } = setup({
      state: { ...idle, focusLine: "RIGHT:150" },
    });
    const unmount = vi.fn();
    recycler.requestUnmount(chunk(), { path: "a.ts", ranges, heightKey: "k", height: 1, unmount });
    runFrame();
    expect(unmount).not.toHaveBeenCalled();
    expect(timers).toHaveLength(1);
    runTimers();
    runFrame();
    expect(unmount).not.toHaveBeenCalled();
    state.current = idle;
    runTimers();
    runFrame();
    expect(unmount).toHaveBeenCalledOnce();
    expect(timers).toHaveLength(0);
  });

  it("a parked request is dropped when its chunk re-enters the band", () => {
    const { recycler, runFrame, runTimers, state } = setup({
      state: { ...idle, focusLine: "RIGHT:150" },
    });
    const element = chunk();
    const unmount = vi.fn();
    recycler.requestUnmount(element, { path: "a.ts", ranges, heightKey: "k", height: 1, unmount });
    runFrame();
    recycler.cancel(element);
    state.current = idle;
    runTimers();
    runFrame();
    expect(unmount).not.toHaveBeenCalled();
  });

  it("a pinned chunk is left mounted", () => {
    const { recycler, runFrame } = setup({ state: { ...idle, focusLine: "RIGHT:150" } });
    const unmount = vi.fn();
    recycler.requestUnmount(chunk(), { path: "a.ts", ranges, heightKey: "k", height: 1, unmount });
    runFrame();
    expect(unmount).not.toHaveBeenCalled();
  });
});

/** The resize callback before the recycler hands the test its own. */
const noDelivery = (): void => {};

/**
 * A chunk above the reader changing height (a placeholder replaced by its
 * rows, a thread collapsing, a note arriving) moves everything the reader is
 * looking at. The browser's scroll anchoring does not correct changes inside
 * a diff table, so the pane does: before the frame paints, it scrolls by the
 * change.
 */
describe("createChunkRecycler height compensation", () => {
  type Box = { top: number; height: number };
  const boxes = new Map<Element, Box>();
  const setBox = (element: Element, box: Box): void => {
    boxes.set(element, box);
    element.getBoundingClientRect = () => new DOMRect(0, box.top, 800, box.height);
  };

  const setup = (overrides: { inSession?: () => boolean; sectioned?: boolean } = {}) => {
    document.body.innerHTML = "";
    const scroller = document.createElement("div");
    scroller.className = "diff";
    document.body.append(scroller);
    setBox(scroller, { top: 0, height: 800 });
    let parent: HTMLElement = scroller;
    const sections: HTMLElement[] = [];
    if (overrides.sectioned) {
      for (const [path, top] of [
        ["above.ts", -5000],
        ["here.ts", -1000],
      ] as const) {
        const section = document.createElement("section");
        section.dataset.sectionPath = path;
        scroller.append(section);
        setBox(section, { top, height: path === "above.ts" ? 4000 : 4000 });
        sections.push(section);
      }
      parent = sections[1]!;
    }
    let deliver: (entries: { target: Element; height: number }[]) => void = noDelivery;
    const observed = new Set<Element>();
    const frames: (() => void)[] = [];
    const runFrame = (): void => frames.splice(0).forEach((callback) => callback());
    const recycler = createChunkRecycler({
      inSession: overrides.inSession ?? (() => false),
      place: { current: null },
      paneWidth: { current: 800 },
      getState: () => idle,
      schedule: (callback) => frames.push(callback),
      later: () => {},
      scroller: () => scroller,
      observeResize: (callback) => {
        deliver = callback;
        return {
          observe: (element) => observed.add(element),
          unobserve: (element) => observed.delete(element),
        };
      },
    });
    const tbody = (box: Box, placeholder: boolean, into: HTMLElement = parent): HTMLElement => {
      const table = document.createElement("table");
      const body = document.createElement("tbody");
      if (placeholder) body.className = "row-chunk-placeholder";
      table.append(body);
      into.append(table);
      setBox(body, box);
      return body;
    };
    /** The observer reports `element` at its current box height. */
    const resize = (...elements: Element[]): void =>
      deliver(elements.map((target) => ({ target, height: boxes.get(target)!.height })));
    return { recycler, scroller, tbody, resize, observed, sections, runFrame };
  };

  it("scrolls by a placeholder's growth when it mounts above the viewport", () => {
    const { recycler, scroller, tbody, resize } = setup();
    const body = tbody({ top: -600, height: 280 }, true);
    recycler.track(body, "k");
    resize(body); // baseline: the placeholder
    body.className = "";
    setBox(body, { top: -600, height: 608 });
    resize(body);
    expect(scroller.scrollTop).toBe(328);
  });

  it("also for a placeholder straddling the viewport top: the reader reads below it", () => {
    const { recycler, scroller, tbody, resize } = setup();
    const body = tbody({ top: -100, height: 280 }, true);
    recycler.track(body, "k");
    resize(body);
    body.className = "";
    setBox(body, { top: -100, height: 608 });
    resize(body);
    expect(scroller.scrollTop).toBe(328);
  });

  it("leaves a mounted chunk straddling the viewport top alone: the change may be below the reader", () => {
    const { recycler, scroller, tbody, resize } = setup();
    const body = tbody({ top: -100, height: 600 }, false);
    recycler.track(body, "k");
    resize(body);
    setBox(body, { top: -100, height: 900 });
    resize(body);
    expect(scroller.scrollTop).toBe(0);
  });

  it("scrolls by a mounted chunk's change when it lies wholly above the viewport", () => {
    const { recycler, scroller, tbody, resize } = setup();
    const body = tbody({ top: -900, height: 600 }, false);
    recycler.track(body, "k");
    resize(body);
    setBox(body, { top: -900, height: 400 }); // a thread collapsed
    resize(body);
    expect(scroller.scrollTop).toBe(-200);
  });

  it("leaves chunks below the viewport top alone", () => {
    const { recycler, scroller, tbody, resize } = setup();
    const body = tbody({ top: 300, height: 280 }, true);
    recycler.track(body, "k");
    resize(body);
    body.className = "";
    setBox(body, { top: 300, height: 608 });
    resize(body);
    expect(scroller.scrollTop).toBe(0);
  });

  it("does nothing during a correction session: the session aligns the reader itself", () => {
    const { recycler, scroller, tbody, resize } = setup({ inSession: () => true });
    const body = tbody({ top: -600, height: 280 }, true);
    recycler.track(body, "k");
    resize(body);
    body.className = "";
    setBox(body, { top: -600, height: 608 });
    resize(body);
    expect(scroller.scrollTop).toBe(0);
  });

  it("leaves a chunk in a section above the reader's section to the browser, which anchors on sections", () => {
    const { recycler, scroller, tbody, resize, sections } = setup({ sectioned: true });
    const body = tbody({ top: -4500, height: 280 }, true, sections[0]);
    recycler.track(body, "k");
    resize(body);
    body.className = "";
    setBox(body, { top: -4500, height: 608 });
    resize(body);
    expect(scroller.scrollTop).toBe(0);
  });

  it("compensates a chunk above the reader inside the reader's own section", () => {
    const { recycler, scroller, tbody, resize } = setup({ sectioned: true });
    const body = tbody({ top: -600, height: 280 }, true);
    recycler.track(body, "k");
    resize(body);
    body.className = "";
    setBox(body, { top: -600, height: 608 });
    resize(body);
    expect(scroller.scrollTop).toBe(328);
  });

  it("recycles a chunk to its latest observed height, not the height it had when it left the band", () => {
    const { recycler, tbody, resize, runFrame } = setup();
    const body = tbody({ top: 2000, height: 600 }, false);
    recycler.track(body, "k");
    resize(body);
    setBox(body, { top: 2000, height: 450 }); // its thread collapsed after it left the band
    resize(body);
    recycler.requestUnmount(body, {
      path: "a.ts",
      ranges,
      heightKey: "k",
      height: 600,
      unmount: () => {},
    });
    runFrame();
    expect(recycler.heightOf("k")).toBe(450);
  });

  it("stops observing an untracked chunk", () => {
    const { recycler, tbody, observed } = setup();
    const body = tbody({ top: 0, height: 10 }, true);
    recycler.track(body, "k");
    expect(observed.has(body)).toBe(true);
    recycler.untrack(body);
    expect(observed.has(body)).toBe(false);
  });
});
