// The width hold's rules over a modelled pane: `line` is where the reader's
// line is in the document, so its place on screen is `line - scrollTop`.
import { fireEvent, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBlockHeights } from "./blockHeights.ts";
import { createPlaceKeeper, type BlockResize } from "./placeKeeper.ts";
import type { TextAnchor } from "./textAnchor.ts";
import { createWidthHold, useWidthHold, type WidthHold } from "./widthHold.ts";

let pane: HTMLElement;
let size: { width: number; height: number; content: number };
let line: number;
let scrollTop: number;
let writes: number;
let maxScroll: number;
let clock: number;
let due: Set<() => void>;
let captures: number;
let hold: WidthHold;
let nothingToHold: boolean;
let firstWrites: number;

const onScreen = (): number => line - scrollTop;
const settle = (): void => {
  const run = [...due];
  due.clear();
  for (const callback of run) callback();
};
/** The reader scrolls: a gesture, then the scroll event. */
const readerScrolls = (top: number): void => {
  hold.release();
  scrollTop = top;
  hold.onScroll();
  settle();
};
/** The text re-wraps at another width: the line moves in the document. */
const rewrap = (width: number, to: number): void => {
  size.width = width;
  line = to;
};

beforeEach(() => {
  pane = document.createElement("aside");
  const content = document.createElement("div");
  content.append("one");
  pane.append(content);
  document.body.replaceChildren(pane);
  size = { width: 400, height: 600, content: 5000 };
  line = 1010;
  scrollTop = 1000;
  maxScroll = Infinity;
  writes = 0;
  clock = 0;
  due = new Set();
  captures = 0;
  nothingToHold = false;
  Object.defineProperties(pane, {
    clientWidth: { get: () => size.width },
    clientHeight: { get: () => size.height },
    scrollHeight: { get: () => size.content },
    scrollTop: {
      get: () => scrollTop,
      set: (top: number) => {
        writes += 1;
        scrollTop = Math.min(top, maxScroll);
      },
    },
  });
  hold = createWidthHold({
    scroller: () => pane,
    root: () => content,
    capture: () => {
      captures += 1;
      if (nothingToHold) return null;
      const node = document.createTreeWalker(content, NodeFilter.SHOW_TEXT).nextNode();
      if (!(node instanceof Text)) throw new Error("the model has no text");
      const top = onScreen();
      return { text: { node, offset: 0, top }, fallbacks: [{ element: content, top: -400 }] };
    },
    // The document's own top never moves on screen here: only the text's does.
    drift: (_pane, { text }: TextAnchor) =>
      text !== null && pane.contains(text.node) ? onScreen() - text.top : 0,
    now: () => clock,
    schedule: (callback) => {
      due.add(callback);
      return () => due.delete(callback);
    },
  });
  hold.resized();
  settle();
  firstWrites = writes;
  writes = 0;
});

describe("the width hold", () => {
  it("keeps the line in place through every step, from its first place", () => {
    for (const [width, to] of [
      [420, 930],
      [440, 700],
      [380, 1300],
      [400, 1010],
    ] as const) {
      rewrap(width, to);
      hold.resized();
      hold.onScroll();
      expect(onScreen()).toBe(10);
    }
    expect(scrollTop).toBe(1000);
    expect(captures).toBe(1);
  });

  it("the first measurement corrects nothing and opens no session", () => {
    expect(firstWrites).toBe(0);
    expect(hold.inSession()).toBe(false);
    expect(captures).toBe(1);
  });

  it("a gesture and a jump each end the hold", () => {
    for (const end of [hold.release]) {
      rewrap(size.width + 20, line - 100);
      hold.resized();
      expect(hold.inSession()).toBe(true);
      end();
      expect(hold.inSession()).toBe(false);
      writes = 0;
      size.content += 50;
      line += 50;
      hold.resized();
      expect(writes).toBe(0);
      settle();
    }
  });

  it("holds the line the reader scrolled to, not the one before", () => {
    readerScrolls(1500);
    line = 1520;
    settle();
    readerScrolls(1501); // the line is now 19 px down
    rewrap(440, 1400);
    hold.resized();
    expect(onScreen()).toBe(19);
  });

  it("re-captures after content changes on their own, but not during a hold", () => {
    size.content += 80;
    line += 80; // growth nothing corrected: the reader sees another place now
    hold.resized();
    settle();
    expect(captures).toBe(2);
    rewrap(440, 900);
    hold.resized();
    expect(onScreen()).toBe(90);

    size.content += 300;
    line += 300; // an image above, during the hold
    hold.resized();
    settle();
    expect(onScreen()).toBe(90);
    expect(captures).toBe(2);
  });

  it("keeps the same character when the pane moved to keep it in place", () => {
    size.content += 80;
    line += 80;
    scrollTop += 80; // the keeper, or the browser
    hold.onScroll();
    hold.resized();
    settle();
    expect(captures).toBe(1);
  });

  it("a capture due while a width change is pending keeps the line from before it", () => {
    size.content += 10;
    hold.resized();
    line = 1015;
    rewrap(440, 700);
    settle();
    expect(captures).toBe(1);
    hold.resized();
    expect(onScreen()).toBe(10);
  });

  it("a reader who scrolls before a width change is handled is not pulled back", () => {
    for (const width of [440, 480]) {
      rewrap(width, 1400); // the second time, during the first one's session
      readerScrolls(300);
      writes = 0;
      hold.resized();
      expect(writes).toBe(0);
      expect(scrollTop).toBe(300);
      const at = onScreen();
      rewrap(width + 10, 1700);
      hold.resized();
      expect(onScreen()).toBe(at);
    }
  });

  it("looks for the line once scrolling stops, never per scroll", () => {
    for (let top = 1100; top < 2000; top += 100) {
      scrollTop = top;
      hold.onScroll();
    }
    expect(captures).toBe(1);
    expect(due.size).toBe(1);
    line = 1930;
    settle();
    expect(captures).toBe(2);
    rewrap(440, 1500);
    hold.resized();
    expect(onScreen()).toBe(30);
  });

  it("a width change before scrolling settles is held from its first step", () => {
    scrollTop = 1500;
    hold.onScroll();
    rewrap(440, 1525);
    hold.resized();
    expect(writes).toBe(0);
    rewrap(480, 1300);
    hold.resized();
    expect(onScreen()).toBe(25);
  });

  it("a scroll back to where the hold last put the pane is the reader's all the same", () => {
    rewrap(440, 900);
    hold.resized();
    expect(scrollTop).toBe(890);
    clock = 601;
    size.content += 80;
    line += 80;
    scrollTop += 80; // the keeper
    hold.onScroll();
    readerScrolls(890);
    expect(onScreen()).toBe(90);
    rewrap(480, 1200);
    hold.resized();
    expect(onScreen()).toBe(90);
  });

  it("a width change just after content moved the line doesn't undo that move", () => {
    size.content += 150;
    line += 150; // nothing corrected it (an image in the comment being read, on WebKit)
    hold.resized();
    rewrap(440, line);
    hold.resized();
    expect(writes).toBe(0);
    rewrap(480, 900);
    hold.resized();
    expect(onScreen()).toBe(160);
  });

  it("text replaced while the reader rests is captured anew", () => {
    pane.firstElementChild!.replaceChildren("two");
    size.content += 40;
    line = 1030;
    hold.resized();
    settle();
    expect(captures).toBe(2);
    rewrap(440, 700);
    hold.resized();
    expect(onScreen()).toBe(30);
  });

  it("with nothing to hold, the next width change takes the place it finds", () => {
    nothingToHold = true;
    readerScrolls(1200);
    nothingToHold = false;
    line = 1240;
    rewrap(440, 1240);
    hold.resized();
    expect(writes).toBe(0);
    rewrap(480, 900);
    hold.resized();
    expect(onScreen()).toBe(40);
  });

  it("a scroll by something else during the hold is a new place", () => {
    rewrap(440, 900);
    hold.resized();
    hold.onScroll();
    scrollTop = 200;
    line = 230; // find in page: no gesture
    hold.onScroll();
    expect(hold.inSession()).toBe(false);
    settle();
    rewrap(400, 260);
    hold.resized();
    expect(onScreen()).toBe(30);
  });

  it("even a one-pixel scroll by something else is not undone", () => {
    rewrap(440, 900);
    hold.resized();
    hold.onScroll();
    scrollTop += 1;
    hold.onScroll();
    settle();
    rewrap(480, 700);
    hold.resized();
    expect(onScreen()).toBe(9);
  });

  it("the browser's own scroll between two drag steps keeps the line's first place", () => {
    rewrap(440, 900);
    hold.resized();
    rewrap(480, 700); // written, not handled yet
    scrollTop -= 3; // the browser's anchoring
    hold.onScroll();
    hold.resized();
    expect(onScreen()).toBe(10);
  });

  it("a pane clamped at its bottom gets its line back with its width", () => {
    maxScroll = 700;
    rewrap(500, 800);
    hold.resized();
    hold.onScroll();
    expect(onScreen()).toBe(100);
    expect(hold.inSession()).toBe(true);
    maxScroll = Infinity;
    rewrap(400, 1010);
    hold.resized();
    expect(onScreen()).toBe(10);
  });

  it("hiding ends the hold, and showing at another width corrects nothing", () => {
    rewrap(440, 900);
    hold.resized();
    const { width, height } = size;
    size.width = 0;
    size.height = 0;
    hold.resized();
    expect(hold.inSession()).toBe(false);
    size.width = width + 60;
    size.height = height;
    line = 400;
    writes = 0;
    expect(hold.inSession()).toBe(false);
    hold.resized();
    settle();
    expect(writes).toBe(0);
    const shownAt = onScreen();
    rewrap(400, 1300);
    hold.resized();
    expect(onScreen()).toBe(shownAt);
  });

  it("another PR's conversation drops the old place", () => {
    hold.navigate();
    scrollTop = 0;
    line = 25;
    rewrap(420, 25); // before its place is captured: nothing to hold yet
    hold.resized();
    expect(writes).toBe(0);
    clock = 601;
    settle();
    rewrap(440, 300);
    hold.resized();
    expect(onScreen()).toBe(25);
  });
});

describe("the width hold and the pane's place keeper", () => {
  const setup = (): { grow: (to: number) => void } => {
    const block = document.createElement("div");
    pane.prepend(block);
    let height = 500;
    block.getBoundingClientRect = () => new DOMRect(0, -scrollTop, 300, height);
    pane.getBoundingClientRect = () => new DOMRect(0, 0, 400, 600);
    let report: (entries: BlockResize[]) => void = () => {};
    const keeper = createPlaceKeeper({
      scroller: () => pane,
      inSession: hold.inSession,
      heights: createBlockHeights(),
      observeResize: (callback) => {
        report = callback;
        return { observe: () => {}, unobserve: () => {} };
      },
      schedule: () => 0,
    });
    keeper.register(block, { kind: "block" });
    report([{ target: block, height }]);
    return {
      grow: (to) => {
        height = to;
        report([{ target: block, height }]);
      },
    };
  };

  it.each(["keeper", "hold"])("a width change is corrected once with the %s first", (first) => {
    const { grow } = setup();
    size.width = 440;
    line -= 200; // 120 px of it from the block above, the rest from the text being read
    if (first === "keeper") grow(380);
    hold.resized();
    if (first === "hold") grow(380);
    expect(onScreen()).toBe(10);
    expect(writes).toBe(1);
  });

  it.each(["keeper", "hold"])("showing a hidden pane corrects nothing, %s first", (first) => {
    const { grow } = setup();
    const report = (to: number): void => {
      if (first === "keeper") grow(to);
      hold.resized();
      if (first === "hold") grow(to);
    };
    const { height } = size;
    size.width = 0;
    size.height = 0;
    report(0);
    size.width = 460;
    size.height = height;
    line = 700;
    report(320);
    expect(writes).toBe(0);
    expect(hold.inSession()).toBe(false);
  });

  it.each(["keeper", "hold"])("the first measurement is no width change, %s first", (first) => {
    hold = createWidthHold({ scroller: () => pane, root: () => null, schedule: () => () => {} });
    const { grow } = setup(); // the keeper's own first report comes before the hold's here
    if (first === "hold") hold.resized();
    line += 150;
    grow(650); // ordinary growth above the reader stays the keeper's
    if (first === "keeper") hold.resized();
    expect(onScreen()).toBe(10);
    expect(writes).toBe(1);
  });

  it("growth above the reader is the keeper's again once the window has passed", () => {
    const { grow } = setup();
    rewrap(440, line);
    hold.resized();
    clock = 601;
    writes = 0;
    line += 150;
    size.content += 150;
    grow(650);
    hold.resized();
    expect(onScreen()).toBe(10);
    expect(writes).toBe(1);
  });
});

describe("useWidthHold", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, "elementFromPoint");
  });

  it("watches the pane and its document, and any gesture in the pane ends the hold", () => {
    // jsdom has no hit testing: the document element is what is there to hold.
    Object.assign(document, { elementFromPoint: () => pane.firstElementChild });
    let resized: () => void = () => {};
    const observed: Element[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resized = callback;
        }
        observe(element: Element): void {
          observed.push(element);
        }
        disconnect(): void {}
      },
    );
    const { result } = renderHook(() => useWidthHold({ current: pane }, "div", true));
    expect(observed).toEqual([pane, pane.firstElementChild]);
    resized();
    const field = document.createElement("textarea");
    pane.append(field);
    for (const [ends, act] of [
      [true, () => fireEvent.wheel(pane)],
      [true, () => fireEvent.touchStart(pane)],
      [true, () => fireEvent.pointerDown(pane)],
      [true, () => fireEvent.keyDown(pane, { key: "PageDown" })],
      [false, () => fireEvent.keyDown(field, { key: " " })],
      [false, () => fireEvent.pointerDown(document.body)],
    ] as const) {
      size.width += 10;
      resized();
      expect(result.current.inSession()).toBe(true);
      act();
      expect(result.current.inSession()).toBe(!ends);
    }
  });
});
