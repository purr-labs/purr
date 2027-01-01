import { act, render } from "@testing-library/react";
import { createElement, useRef, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { createBlockHeights, withWidth } from "./blockHeights.ts";
import {
  createPlaceKeeper,
  NO_PLACE_KEEPING,
  PLACEHOLDER_ATTRIBUTE,
  PlaceKeeperContext,
  usePlaceBlock,
  type PlaceBlockKind,
  type PlaceBlockOptions,
  type PlaceKeeper,
} from "./placeKeeper.ts";

/** A layout key standing in for a real one (`lib/blockHeights.ts`'s `layoutKey`). */
const LAYOUT = "layout@800";

/** The resize callback before the keeper hands the test its own. */
const noDelivery = (): void => {};

type Box = { top: number; height: number };

/** Swaps a block's placeholder for content (as a mount does); returns the removed placeholder. */
const fill = (element: Element): Element => {
  const stand = element.querySelector(`:scope > [${PLACEHOLDER_ATTRIBUTE}]`)!;
  stand.remove();
  element.append(document.createElement("p"));
  return stand;
};

/**
 * A pane whose viewport top is at 0, with blocks whose geometry the test
 * sets by hand (jsdom has no layout) and an observer the test fires.
 */
const setup = (overrides: { inSession?: () => boolean } = {}) => {
  document.body.innerHTML = "";
  const boxes = new Map<Element, Box>();
  const setBox = (element: Element, box: Box): void => {
    boxes.set(element, box);
    element.getBoundingClientRect = () => new DOMRect(0, box.top, 800, box.height);
  };
  const scroller = document.createElement("div");
  scroller.className = "diff";
  document.body.append(scroller);
  setBox(scroller, { top: 0, height: 800 });
  // A pane on screen; `hide` makes it 0px tall, as a hidden panel is.
  let paneHeight = 800;
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => paneHeight });
  Object.defineProperty(scroller, "clientWidth", { configurable: true, get: () => 800 });
  const hide = (hidden: boolean): void => {
    paneHeight = hidden ? 0 : 800;
  };
  const frames: (() => void)[] = [];
  /** One animation frame: what the keeper scheduled runs (its reports come after). */
  const runFrame = (): void => frames.splice(0).forEach((callback) => callback());
  let deliver: (entries: { target: Element; height: number }[]) => void = noDelivery;
  const observed = new Set<Element>();
  const heights = createBlockHeights();
  const keeper = createPlaceKeeper({
    scroller: () => scroller,
    inSession: overrides.inSession ?? (() => false),
    heights,
    schedule: (callback) => frames.push(callback),
    observeResize: (callback) => {
      deliver = callback;
      return {
        observe: (element) => observed.add(element),
        unobserve: (element) => observed.delete(element),
      };
    },
  });
  /** A registered block in `into`, at `box`; a placeholder-holding one if asked. */
  const block = (
    box: Box,
    {
      kind = "block",
      placeholder = false,
      into = scroller,
      tag = "div",
      id,
    }: {
      kind?: PlaceBlockKind;
      placeholder?: boolean;
      into?: Element;
      tag?: string;
      id?: string;
    } = {},
  ): HTMLElement => {
    const element = document.createElement(tag);
    if (placeholder) {
      const stand = document.createElement("div");
      stand.setAttribute(PLACEHOLDER_ATTRIBUTE, "");
      element.append(stand);
    }
    into.append(element);
    setBox(element, box);
    keeper.register(element, { kind, id, layout: id === undefined ? undefined : LAYOUT });
    return element;
  };
  /** The observer reports each element at its current box height (a removed one at 0). */
  const resize = (...elements: Element[]): void =>
    deliver(
      elements.map((target) => ({
        target,
        height: target.isConnected ? boxes.get(target)!.height : 0,
      })),
    );
  /** Takes `element` out of the document the way React does: unregistered, then removed. */
  const remove = (element: Element): void => {
    keeper.unregister(element);
    element.remove();
  };
  return {
    keeper,
    scroller,
    block,
    fill,
    setBox,
    resize,
    remove,
    observed,
    heights,
    hide,
    runFrame,
  };
};

type Pane = ReturnType<typeof setup>;

/** A row chunk (a `<tbody>` in its own table), placeholder or rows. */
const chunk = (context: Pane, box: Box, placeholder: boolean, into?: Element): HTMLElement => {
  const table = document.createElement("table");
  (into ?? context.scroller).append(table);
  return context.block(box, { kind: "chunk", placeholder, into: table, tag: "tbody", id: "k" });
};

/** A pane that, like a browser's, scrolls in whole pixels. */
const wholePixels = (scroller: HTMLElement): void => {
  let top = 0;
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = Math.round(value);
    },
  });
};

/** A section with a placeholder body (`section:a.ts`), both at their baseline. */
const sectionWithBody = (context: Pane, top: number) => {
  const section = context.block({ top, height: 537 });
  const body = context.block(
    { top: top + 37, height: 500 },
    { kind: "placeholder-capable", placeholder: true, into: section, id: "section:a.ts" },
  );
  context.resize(section, body);
  return { section, body };
};

const recording = () => {
  const calls: string[] = [];
  const keeper: PlaceKeeper = {
    register: (element, options) =>
      calls.push(
        `register ${element.id} ${options.kind} ${typeof options.layout === "string" ? options.layout : "-"}`,
      ),
    unregister: (element) => calls.push(`unregister ${element.id}`),
    owns: () => false,
    isOwnScroll: () => false,
    scrollPaneBy: () => {},
    scrollPaneTo: () => {},
    scrollPaneLeft: () => {},
    revealInPane: () => {},
  };
  return { calls, keeper };
};

const Block = ({ options, show = true }: { options: PlaceBlockOptions; show?: boolean }) => {
  const ref = useRef<HTMLDivElement>(null);
  usePlaceBlock(ref, options);
  return show ? createElement("div", { id: "b", ref }) : null;
};

const inPane = (keeper: PlaceKeeper, node: ReactNode): ReactNode =>
  createElement(PlaceKeeperContext.Provider, { value: keeper }, node);

/**
 * Ported from the recycler's height compensation: a chunk above the reader
 * changing height (a placeholder replaced by its rows, a thread collapsing, a
 * note arriving) moves everything the reader is looking at, so the pane
 * scrolls by the change before the frame paints.
 */
describe("createPlaceKeeper: row chunks", () => {
  it("scrolls by a placeholder's growth when it mounts above the viewport", () => {
    const context = setup();
    const body = chunk(context, { top: -600, height: 280 }, true);
    context.resize(body); // baseline: the placeholder
    const stand = context.fill(body);
    context.setBox(body, { top: -600, height: 608 });
    context.resize(body, stand);
    expect(context.scroller.scrollTop).toBe(328);
  });

  it("also for a placeholder straddling the viewport top: the reader reads below it", () => {
    const context = setup();
    const body = chunk(context, { top: -100, height: 280 }, true);
    context.resize(body);
    const stand = context.fill(body);
    context.setBox(body, { top: -100, height: 608 });
    context.resize(body, stand);
    expect(context.scroller.scrollTop).toBe(328);
  });

  it("leaves a mounted chunk straddling the viewport top alone: the change may be below the reader", () => {
    const context = setup();
    const body = chunk(context, { top: -100, height: 600 }, false);
    context.resize(body);
    context.setBox(body, { top: -100, height: 900 });
    context.resize(body);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("scrolls by a mounted chunk's change when it lies wholly above the viewport", () => {
    const context = setup();
    const body = chunk(context, { top: -900, height: 600 }, false);
    context.resize(body);
    context.setBox(body, { top: -900, height: 400 }); // a thread collapsed
    context.resize(body);
    expect(context.scroller.scrollTop).toBe(-200);
  });

  it("leaves chunks below the viewport top alone", () => {
    const context = setup();
    const body = chunk(context, { top: 300, height: 280 }, true);
    context.resize(body);
    const stand = context.fill(body);
    context.setBox(body, { top: 300, height: 608 });
    context.resize(body, stand);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("does nothing during a reader-place session: the session aligns the reader itself", () => {
    const context = setup({ inSession: () => true });
    const body = chunk(context, { top: -600, height: 280 }, true);
    context.resize(body);
    const stand = context.fill(body);
    context.setBox(body, { top: -600, height: 608 });
    context.resize(body, stand);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("a chunk in a section above the reader is counted once, at the section", () => {
    const context = setup();
    const section = context.block({ top: -5000, height: 4000 });
    const body = chunk(context, { top: -4500, height: 280 }, true, section);
    context.resize(section, body);
    const stand = context.fill(body);
    context.setBox(body, { top: -4500, height: 608 });
    context.setBox(section, { top: -5000, height: 4328 });
    context.resize(section, body, stand);
    expect(context.scroller.scrollTop).toBe(328);
  });

  it("corrects a chunk above the reader inside the reader's own section", () => {
    const context = setup();
    const section = context.block({ top: -1000, height: 4000 });
    const body = chunk(context, { top: -600, height: 280 }, true, section);
    context.resize(section, body);
    const stand = context.fill(body);
    context.setBox(body, { top: -600, height: 608 });
    context.setBox(section, { top: -1000, height: 4328 });
    context.resize(section, body, stand);
    expect(context.scroller.scrollTop).toBe(328);
  });

  it("stops observing an unregistered block and its placeholder", () => {
    const context = setup();
    const body = chunk(context, { top: 0, height: 10 }, true);
    const stand = body.firstElementChild!;
    expect(context.observed.has(body)).toBe(true);
    expect(context.observed.has(stand)).toBe(true);
    expect(body.getAttribute("data-place-block")).toBe("chunk");
    context.keeper.unregister(body);
    expect(context.observed.has(body)).toBe(false);
    expect(context.observed.has(stand)).toBe(false);
    expect(body.hasAttribute("data-place-block")).toBe(false);
  });
});

describe("createPlaceKeeper: the outermost rule", () => {
  it("counts a change nested in blocks wholly above the viewport once", () => {
    const context = setup();
    const section = context.block({ top: -3000, height: 1000 });
    const body = context.block({ top: -2963, height: 963 }, { into: section });
    const wrap = context.block({ top: -2900, height: 900 }, { into: body });
    const rows = context.block({ top: -2800, height: 300 }, { into: wrap, kind: "chunk" });
    context.resize(section, body, wrap, rows);
    for (const [element, box] of [
      [section, { top: -3000, height: 1100 }],
      [body, { top: -2963, height: 1063 }],
      [wrap, { top: -2900, height: 1000 }],
      [rows, { top: -2800, height: 400 }],
    ] as const) {
      context.setBox(element, box);
    }
    context.resize(rows, wrap, body, section);
    expect(context.scroller.scrollTop).toBe(100);
  });

  it("scrolls by a section's change when it lies wholly above the viewport", () => {
    const context = setup();
    const section = context.block({ top: -900, height: 48 });
    context.resize(section);
    context.setBox(section, { top: -900, height: 50_048 }); // its "Load diff" opened
    context.resize(section);
    expect(context.scroller.scrollTop).toBe(50_000);
  });

  it("leaves a section straddling the viewport top alone", () => {
    const context = setup();
    const section = context.block({ top: -900, height: 1000 });
    context.resize(section);
    context.setBox(section, { top: -900, height: 1500 });
    context.resize(section);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("changes that net out inside an unchanged block wholly above move nothing", () => {
    const context = setup();
    const section = context.block({ top: -3000, height: 1000 });
    const first = context.block({ top: -3000, height: 400 }, { into: section });
    const second = context.block({ top: -2600, height: 600 }, { into: section });
    context.resize(section, first, second);
    context.setBox(first, { top: -3000, height: 500 });
    context.setBox(second, { top: -2500, height: 500 });
    context.resize(first, second); // the section's own height did not change
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("judges a block by where it was before the changes above it in the same frame", () => {
    const context = setup();
    const upper = context.block({ top: -3000, height: 1000 });
    // Wholly above (bottom at -500) until `upper` grew by 1000 in this frame.
    const lower = context.block({ top: -2000, height: 1500 });
    context.resize(upper, lower);
    context.setBox(upper, { top: -3000, height: 2000 });
    context.setBox(lower, { top: -1000, height: 1800 });
    context.resize(upper, lower);
    expect(context.scroller.scrollTop).toBe(1300);
  });

  it("counts a change above a block once when it is nested in another change above it", () => {
    const context = setup();
    const upper = context.block({ top: -3000, height: 1000 });
    const rows = chunk(context, { top: -2900, height: 300 }, false, upper);
    // Straddling the viewport top (bottom at 100) before `upper` grew.
    const lower = context.block({ top: -2000, height: 2100 });
    context.resize(upper, rows, lower);
    context.setBox(rows, { top: -2900, height: 800 });
    context.setBox(upper, { top: -3000, height: 1500 });
    context.setBox(lower, { top: -1500, height: 2200 });
    context.resize(upper, rows, lower);
    // `upper`'s 500, counted once: `lower` straddled, so its 100 may be below the reader.
    expect(context.scroller.scrollTop).toBe(500);
  });

  it("a block's first report is its baseline, not a change", () => {
    const context = setup();
    const section = context.block({ top: -900, height: 500 });
    context.resize(section);
    expect(context.scroller.scrollTop).toBe(0);
  });
});

describe("createPlaceKeeper: whole-pixel scrolling", () => {
  it("carries what a correction could not scroll into the next one", () => {
    const context = setup();
    wholePixels(context.scroller);
    const section = context.block({ top: -3000, height: 1000 });
    context.resize(section);
    context.setBox(section, { top: -3000, height: 1100.5 });
    context.resize(section);
    expect(context.scroller.scrollTop).toBe(101);
    context.setBox(section, { top: -3000, height: 1201 });
    context.resize(section);
    // 201px of change in all, not 202: the second correction's rounding
    // does not add to the first's.
    expect(context.scroller.scrollTop).toBe(201);
  });

  it("starts afresh after anyone else scrolls", () => {
    const context = setup();
    wholePixels(context.scroller);
    const section = context.block({ top: -3000, height: 1000 });
    context.resize(section);
    context.setBox(section, { top: -3000, height: 1100.5 });
    context.resize(section);
    context.scroller.scrollTop = 500; // the reader scrolled
    context.setBox(section, { top: -3000, height: 1201 });
    context.resize(section);
    expect(context.scroller.scrollTop).toBe(601); // 500 + 100.5, rounded
  });
});

describe("createPlaceKeeper: a section body's placeholder", () => {
  it("corrects a body turning into content that started above the viewport, the section straddling", () => {
    const context = setup();
    const { section, body } = sectionWithBody(context, -300);
    const stand = context.fill(body);
    context.setBox(body, { top: -263, height: 900 });
    context.setBox(section, { top: -300, height: 937 });
    context.resize(section, body, stand);
    expect(context.scroller.scrollTop).toBe(400);
  });

  it("leaves a body turning into content below the viewport top alone", () => {
    const context = setup();
    const { section, body } = sectionWithBody(context, -30);
    const stand = context.fill(body);
    context.setBox(body, { top: 7, height: 900 });
    context.setBox(section, { top: -30, height: 937 });
    context.resize(section, body, stand);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("a body that turned into content at the same height is content at its next change", () => {
    const context = setup();
    const { section, body } = sectionWithBody(context, -300);
    // Same height: only the placeholder leaving is reported.
    const stand = context.fill(body);
    context.resize(stand);
    // Later, a change inside the body, which straddles the viewport top: it
    // may be below the reader, so nothing moves.
    context.setBox(body, { top: -263, height: 700 });
    context.setBox(section, { top: -300, height: 737 });
    context.resize(section, body);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("records a block's latest height at its layout, and never a placeholder's", () => {
    const context = setup();
    const { section, body } = sectionWithBody(context, 2000);
    expect(context.heights.get("section:a.ts", withWidth(LAYOUT, 800))).toBeUndefined();
    const stand = context.fill(body);
    context.setBox(body, { top: 2037, height: 900 });
    context.resize(section, body, stand);
    // At the pane's own width, read when the height is: the width chunks and sections key by.
    expect(context.heights.get("section:a.ts", withWidth(LAYOUT, 800))).toBe(900);
    context.setBox(body, { top: 2037, height: 750 }); // a thread collapsed
    context.resize(body);
    expect(context.heights.get("section:a.ts", withWidth(LAYOUT, 800))).toBe(750);
  });
});

/** A document block with three sections: two wholly above, one straddling. */
const sections = (context: Pane) => {
  const doc = context.block({ top: -3000, height: 4000 });
  const first = context.block({ top: -3000, height: 1000 }, { into: doc });
  const second = context.block({ top: -2000, height: 1000 }, { into: doc });
  const third = context.block({ top: -1000, height: 2000 }, { into: doc });
  context.resize(doc, first, second, third);
  return { doc, first, second, third };
};

/**
 * A block that arrives or leaves above the reader moves everything below it
 * by its whole height: a section filtered in or out, a banner appearing.
 */
describe("createPlaceKeeper: blocks arriving and leaving", () => {
  it("corrects a block that appears above the reader under a watched block, by its height", () => {
    const context = setup();
    const { doc, second, third } = sections(context);
    const banner = context.block({ top: -2000, height: 40 }, { into: doc });
    doc.insertBefore(banner, second);
    context.setBox(second, { top: -1960, height: 1000 });
    context.setBox(third, { top: -960, height: 2000 });
    context.setBox(doc, { top: -3000, height: 4040 });
    context.resize(banner, doc);
    expect(context.scroller.scrollTop).toBe(40);
  });

  it("leaves a block that appears at or below the viewport top alone", () => {
    const context = setup();
    const doc = context.block({ top: 0, height: 1000 });
    context.resize(doc);
    const banner = context.block({ top: 0, height: 40 }, { into: doc });
    doc.prepend(banner);
    context.setBox(doc, { top: 0, height: 1040 });
    context.resize(banner, doc);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("counts a block arriving with blocks of its own once, at the outermost", () => {
    const context = setup();
    const { doc } = sections(context);
    const section = context.block({ top: -3000, height: 500 }, { into: doc });
    const body = context.block({ top: -2963, height: 463 }, { into: section });
    doc.prepend(section);
    context.setBox(doc, { top: -3000, height: 4500 });
    context.resize(section, body, doc);
    expect(context.scroller.scrollTop).toBe(500);
  });

  // The pane's document root (DiffPane's `DocumentRoot`) is its only
  // top-level block: everything else arrives under it.
  it("a top-level block's first report is a baseline, whenever it comes", () => {
    const context = setup();
    const section = context.block({ top: -3000, height: 3500 });
    context.resize(section);
    const other = context.block({ top: -3040, height: 40 });
    context.resize(other);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("the blocks of a pane's first report are its baseline", () => {
    const context = setup();
    const doc = context.block({ top: -3000, height: 4000 });
    context.block({ top: -3000, height: 1000 }, { into: doc });
    context.resize(doc, doc.firstElementChild!);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("corrects a block removed above the reader, at the next report", () => {
    const context = setup();
    const { doc, first, second, third } = sections(context);
    context.remove(first);
    context.setBox(second, { top: -3000, height: 1000 });
    context.setBox(third, { top: -2000, height: 2000 });
    context.setBox(doc, { top: -3000, height: 3000 });
    context.resize(doc);
    expect(context.scroller.scrollTop).toBe(-1000);
  });

  it("places a removed block by the element after it, watched or not", () => {
    const context = setup();
    const doc = context.block({ top: -3000, height: 4000 });
    const first = context.block({ top: -3000, height: 1000 }, { into: doc });
    const last = context.block({ top: -2000, height: 1000 }, { into: doc });
    // Unwatched content after it, straddling the viewport top.
    const tail = document.createElement("div");
    doc.append(tail);
    context.resize(doc, first, last);
    context.remove(last);
    context.setBox(tail, { top: -2000, height: 2000 });
    context.setBox(doc, { top: -3000, height: 3000 });
    context.resize(doc);
    expect(context.scroller.scrollTop).toBe(-1000);
  });

  it("leaves a removed block that straddled the viewport top alone", () => {
    const context = setup();
    const { doc, third } = sections(context);
    context.remove(third);
    context.setBox(doc, { top: -3000, height: 2000 });
    context.resize(doc);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("counts a removed block's own blocks once, with it", () => {
    const context = setup();
    const { doc, first, second, third } = sections(context);
    const inner = context.block({ top: -2900, height: 300 }, { into: first });
    context.resize(inner);
    // React unmounts parents first: the section, then what it holds.
    context.keeper.unregister(first);
    context.keeper.unregister(inner);
    first.remove();
    context.setBox(second, { top: -3000, height: 1000 });
    context.setBox(third, { top: -2000, height: 2000 });
    context.setBox(doc, { top: -3000, height: 3000 });
    context.resize(doc);
    expect(context.scroller.scrollTop).toBe(-1000);
  });

  it("a block unregistered but still in the document moves nothing, and keeps its baseline", () => {
    const context = setup();
    const { first } = sections(context);
    context.keeper.unregister(first);
    context.keeper.register(first, { kind: "block" }); // a re-run effect
    context.setBox(first, { top: -3000, height: 1100 });
    context.resize(first);
    expect(context.scroller.scrollTop).toBe(100);
  });

  it("forgets a removal no report followed within a frame", () => {
    const context = setup();
    const { doc, first, second, third } = sections(context);
    context.remove(first);
    context.runFrame();
    context.runFrame();
    context.setBox(second, { top: -3000, height: 1000 });
    context.setBox(third, { top: -2000, height: 2000 });
    context.setBox(doc, { top: -3000, height: 3000 });
    context.resize(doc);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("an item arriving alone in its block takes the block's change, its margins included", () => {
    const context = setup();
    const doc = context.block({ top: -3000, height: 4000 });
    const above = context.block({ top: -3000, height: 2000 }, { into: doc });
    const third = context.block({ top: -1000, height: 2000 }, { into: doc });
    const list = context.block({ top: -1000, height: 2000 }, { into: third });
    const card = context.block({ top: -900, height: 100 }, { into: list });
    context.resize(doc, above, third, list, card);
    // A 100px card with 6px margins arrives above the first: the list grows 106px.
    const arrived = context.block({ top: -900, height: 100 }, { into: list });
    list.prepend(arrived);
    context.setBox(card, { top: -794, height: 100 });
    context.setBox(list, { top: -1000, height: 2106 });
    context.setBox(third, { top: -1000, height: 2106 });
    context.setBox(doc, { top: -3000, height: 4106 });
    context.resize(arrived, list, third, doc);
    expect(context.scroller.scrollTop).toBe(106);
  });
});

/**
 * The keeper is the one way to scroll the pane programmatically (a jump, a
 * restore, holdInView, the move-marker anchor): it scrolls, and takes the
 * changes of that frame as already placed, so it does not correct them again.
 */
describe("createPlaceKeeper: scrolling the pane", () => {
  it("a scroll by the keeper (move markers inserted above the reader) is not corrected again", () => {
    const context = setup();
    const body = chunk(context, { top: -900, height: 600 }, false);
    context.resize(body);
    // Marker rows landed in the chunk above; the anchor restore scrolls by them.
    context.keeper.scrollPaneBy(40);
    context.setBox(body, { top: -900, height: 640 });
    context.resize(body);
    expect(context.scroller.scrollTop).toBe(40);
    // The frames after are the keeper's again.
    context.runFrame();
    context.runFrame();
    context.setBox(body, { top: -900, height: 600 });
    context.resize(body);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("a jump into rows mounted in the same commit is not corrected again", () => {
    const context = setup();
    const body = chunk(context, { top: -900, height: 280 }, true);
    context.resize(body);
    const row = document.createElement("tr");
    body.append(row);
    let revealed: ScrollIntoViewOptions | boolean | undefined;
    row.scrollIntoView = (options) => {
      revealed = options;
    };
    context.keeper.revealInPane(row, { block: "center" });
    expect(revealed).toEqual({ block: "center" });
    const stand = context.fill(body);
    context.setBox(body, { top: -900, height: 608 });
    context.resize(body, stand);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("scrolls to a remembered place, and takes the frame's changes as placed", () => {
    const context = setup();
    const section = context.block({ top: -900, height: 500 });
    context.resize(section);
    context.keeper.scrollPaneTo(1234);
    expect(context.scroller.scrollTop).toBe(1234);
    context.setBox(section, { top: -900, height: 700 });
    context.resize(section);
    expect(context.scroller.scrollTop).toBe(1234);
  });

  it("knows its own scrolls from others", () => {
    const context = setup();
    const { keeper, scroller } = context;
    const body = chunk(context, { top: -900, height: 600 }, false);
    context.resize(body);
    expect(keeper.isOwnScroll(0)).toBe(false);
    context.setBox(body, { top: -900, height: 640 });
    context.resize(body);
    expect(keeper.isOwnScroll(40)).toBe(true);
    keeper.scrollPaneBy(10);
    expect(keeper.isOwnScroll(scroller.scrollTop)).toBe(true);
    keeper.scrollPaneTo(500);
    expect(keeper.isOwnScroll(500)).toBe(true);
    expect(keeper.isOwnScroll(510)).toBe(false);
  });

  it("scrolls horizontally, and takes the frame's changes as placed", () => {
    const context = setup();
    const section = context.block({ top: -900, height: 500 });
    context.resize(section);
    context.keeper.scrollPaneLeft(456);
    expect(context.scroller.scrollLeft).toBe(456);
    context.setBox(section, { top: -900, height: 700 });
    context.resize(section);
    expect(context.scroller.scrollLeft).toBe(456);
  });

  it("NO_PLACE_KEEPING scrollPaneLeft is a no-op", () => {
    expect(() => NO_PLACE_KEEPING.scrollPaneLeft(100)).not.toThrow();
  });

  it("knows its own pane", () => {
    const context = setup();
    expect(context.keeper.owns(context.scroller)).toBe(true);
    expect(context.keeper.owns(document.body)).toBe(false);
  });
});

/** 2000 row chunks in one section's table, all watched (a section about to be recycled). */
const bigSection = (context: Pane) => {
  const doc = context.block({ top: -300000, height: 400000 });
  const section = context.block({ top: -300000, height: 200000 }, { into: doc });
  const after = context.block({ top: -100000, height: 200000 }, { into: doc });
  const table = document.createElement("table");
  section.append(table);
  const chunks = Array.from({ length: 2000 }, (_, index) =>
    context.block({ top: -300000 + index * 100, height: 100 }, { kind: "chunk", into: table }),
  );
  context.resize(doc, section, after, ...chunks);
  return { doc, section, after, chunks };
};

/**
 * How much placing departures costs, by the work it does rather than the
 * time it takes (a timing bound flakes under a parallel run): the number of
 * `isConnected` reads during the callback, which is what placing reads per
 * departure and per neighbour it follows.
 */
const connectedReads = (run: () => void): number => {
  const spy = vi.spyOn(Node.prototype, "isConnected", "get");
  try {
    run();
    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
};

/** `count` sibling sections wholly above the reader, and the one being read after them. */
const siblingSections = (
  context: Pane,
  count: number,
  order: "forward" | "backward" = "forward",
) => {
  const doc = context.block({ top: -count * 100, height: count * 100 + 1000 });
  const siblings = Array.from({ length: count }, (_, index) =>
    context.block({ top: -count * 100 + index * 100, height: 100 }, { into: doc }),
  );
  const reading = context.block({ top: 0, height: 1000 }, { into: doc });
  context.resize(doc, reading, ...siblings);
  if (order === "forward") {
    for (const each of siblings) context.remove(each);
  } else {
    // All unregistered while still attached, last first; then all removed.
    for (const each of siblings.toReversed()) context.keeper.unregister(each);
    for (const each of siblings) each.remove();
  }
  context.setBox(reading, { top: -count * 100, height: 1000 });
  context.setBox(doc, { top: -count * 100, height: 1000 });
  return { doc };
};

describe("createPlaceKeeper: large departures", () => {
  it("places a departing section of 2000 chunks with work linear in the chunks", () => {
    const context = setup();
    const { doc, section, after, chunks } = bigSection(context);
    // React unmounts the section first, then what it holds, then removes it.
    context.keeper.unregister(section);
    for (const each of chunks) context.keeper.unregister(each);
    section.remove();
    context.setBox(after, { top: -300000, height: 200000 });
    context.setBox(doc, { top: -300000, height: 200000 });
    const reads = connectedReads(() => context.resize(doc));
    expect(reads).toBeLessThan(10 * chunks.length);
    expect(context.scroller.scrollTop).toBe(-200000);
  });

  it("places 2000 departing sibling sections (a filter emptying a folder) with work linear in them", () => {
    const context = setup();
    const { doc } = siblingSections(context, 2000);
    const reads = connectedReads(() => context.resize(doc));
    expect(reads).toBeLessThan(10 * 2000);
    expect(context.scroller.scrollTop).toBe(-200000);
  });

  it("places departures linearly in whatever order they left", () => {
    const context = setup();
    const { doc } = siblingSections(context, 2000, "backward");
    const reads = connectedReads(() => context.resize(doc));
    expect(reads).toBeLessThan(10 * 2000);
    expect(context.scroller.scrollTop).toBe(-200000);
  });

  it("places 20000 departing siblings without running out of stack", () => {
    const context = setup();
    const { doc } = siblingSections(context, 20000);
    expect(() => context.resize(doc)).not.toThrow();
    expect(context.scroller.scrollTop).toBe(-2000000);
  });

  // Departures whose recorded neighbours point at each other the same way (a
  // keyed reorder between their unregistrations, both still attached) form
  // a cycle. Placing them must end: a runaway walk would freeze the tab.
  it("places departures whose neighbours form a cycle without walking forever", () => {
    const context = setup();
    const doc = context.block({ top: -3000, height: 4000 });
    const a = context.block({ top: -3000, height: 1000 }, { into: doc });
    const b = context.block({ top: -2000, height: 1000 }, { into: doc });
    context.resize(doc, a, b);
    context.keeper.unregister(a); // a.next = b
    doc.insertBefore(b, a); // a keyed reorder: b before a
    context.keeper.unregister(b); // b.next = a
    a.remove();
    b.remove();
    context.setBox(doc, { top: -3000, height: 2000 });
    // Every walk step reads a neighbour's isConnected: a runaway walk fails
    // here instead of hanging the run.
    let reads = 0;
    const spy = vi.spyOn(Node.prototype, "isConnected", "get").mockImplementation(function (
      this: Node,
    ) {
      reads += 1;
      if (reads > 10000) throw new Error("placing departures did not end");
      // Connected is rooted in the document.
      return this.getRootNode() === document;
    });
    try {
      context.resize(doc);
    } finally {
      spy.mockRestore();
    }
    // Both were wholly above: placed at the document's start, they are corrected.
    expect(context.scroller.scrollTop).toBe(-2000);
  }, 5000);

  it("does not place departures a session will not correct", () => {
    let session = true;
    const context = setup({ inSession: () => session });
    const { doc } = siblingSections(context, 2000);
    const reads = connectedReads(() => context.resize(doc));
    expect(reads).toBeLessThan(10);
    expect(context.scroller.scrollTop).toBe(0);
    // Nor later: the session's frame took them as placed.
    session = false;
    context.setBox(doc, { top: -200000, height: 1000 });
    context.resize(doc);
    expect(context.scroller.scrollTop).toBe(0);
  });
});

describe("createPlaceKeeper: hidden panes and detached blocks", () => {
  it("ignores a hidden pane's reports: no 0px heights, and showing it again moves nothing", () => {
    const context = setup();
    const section = context.block({ top: -900, height: 500 }, { id: "section:a.ts" });
    context.resize(section);
    context.hide(true);
    context.setBox(section, { top: 0, height: 0 });
    context.resize(section);
    expect(context.heights.get("section:a.ts", withWidth(LAYOUT, 800))).toBe(500);
    context.hide(false);
    context.setBox(section, { top: -900, height: 500 });
    context.resize(section);
    expect(context.scroller.scrollTop).toBe(0);
  });

  it("the first frame a hidden pane is shown again is a baseline: what changed while hidden was never on screen", () => {
    const context = setup();
    const section = context.block({ top: -900, height: 500 });
    context.resize(section);
    context.hide(true);
    context.resize(section);
    context.hide(false);
    context.setBox(section, { top: -900, height: 800 }); // grew while hidden
    context.resize(section);
    expect(context.scroller.scrollTop).toBe(0);
    context.runFrame();
    context.runFrame();
    context.setBox(section, { top: -900, height: 900 });
    context.resize(section);
    expect(context.scroller.scrollTop).toBe(100);
  });

  it("never records a 0px height for a content block", () => {
    const context = setup();
    const host = context.block({ top: 100, height: 0 }, { id: "banner" });
    context.resize(host);
    expect(context.heights.get("banner", withWidth(LAYOUT, 800))).toBeUndefined();
  });

  it("ignores a report for a block no longer in the document", () => {
    const context = setup();
    const section = context.block({ top: -900, height: 500 });
    context.resize(section);
    section.remove();
    context.resize(section); // reported at 0, detached
    expect(context.scroller.scrollTop).toBe(0);
    context.scroller.append(section);
    context.setBox(section, { top: -900, height: 500 });
    context.resize(section);
    expect(context.scroller.scrollTop).toBe(0);
  });
});

describe("createPlaceKeeper: placeholders straddling the viewport top", () => {
  it("corrects a placeholder resizing while it straddles: nothing in it is being read", () => {
    const context = setup();
    const body = chunk(context, { top: -100, height: 280 }, true);
    context.resize(body);
    context.setBox(body, { top: -100, height: 400 }); // its estimate widened
    context.resize(body);
    expect(context.scroller.scrollTop).toBe(120);
  });
});

describe("usePlaceBlock", () => {
  it("registers on mount, follows its options, and unregisters on unmount", () => {
    const { calls, keeper } = recording();
    const view = render(inPane(keeper, createElement(Block, { options: { kind: "block" } })));
    expect(calls).toEqual(["register b block -"]);
    view.rerender(
      inPane(keeper, createElement(Block, { options: { kind: "chunk", id: "x", layout: "L2" } })),
    );
    expect(calls.at(-1)).toBe("register b chunk L2");
    act(() => view.unmount());
    expect(calls.at(-1)).toBe("unregister b");
  });

  it("registers nothing while disabled", () => {
    const { calls, keeper } = recording();
    render(inPane(keeper, createElement(Block, { options: { kind: "block", enabled: false } })));
    expect(calls).toEqual([]);
  });

  it("unregisters an element that is no longer rendered", () => {
    const { calls, keeper } = recording();
    const view = render(inPane(keeper, createElement(Block, { options: { kind: "block" } })));
    view.rerender(
      inPane(keeper, createElement(Block, { options: { kind: "block" }, show: false })),
    );
    expect(calls.at(-1)).toBe("unregister b");
  });
});

/**
 * A pane that scrolls like a browser's: `scrollTop` stays within
 * `[0, scrollHeight - clientHeight]`, and content shrinking at the bottom
 * clamps it at layout, before the observer reports (WebKit and Chrome both).
 */
const clampingPane = (scroller: HTMLElement, scrollHeight: number) => {
  let top = 0;
  let height = scrollHeight;
  const max = (): number => Math.max(0, height - scroller.clientHeight);
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = Math.min(Math.max(0, Math.round(value)), max());
    },
  });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => height });
  return {
    /** The reader scrolls to `value` (the browser fires a scroll event). */
    scrollTo: (value: number): void => {
      scroller.scrollTop = value;
      scroller.dispatchEvent(new Event("scroll"));
    },
    /** The document's height changes; layout clamps the pane to its new bottom. */
    layout: (next: number): void => {
      height = next;
      top = Math.min(top, max());
    },
  };
};

describe("createPlaceKeeper: a shrink the browser already clamped", () => {
  // The pane is 800px tall; the document 1800px, so the bottom is at 1000.
  const shrinkAbove = (from: number, { clampEventFirst = false } = {}): number => {
    const context = setup();
    const pane = clampingPane(context.scroller, 1800);
    const above = context.block({ top: -1500, height: 300 });
    context.resize(above);
    pane.scrollTo(from);
    // A comment wholly above the reader loses 100px on a refetch.
    context.setBox(above, { top: -1500, height: 200 });
    pane.layout(1700);
    if (clampEventFirst) context.scroller.dispatchEvent(new Event("scroll"));
    context.resize(above);
    return context.scroller.scrollTop;
  };

  it("at the bottom, moves the reader by the shrink once, not again on top of the clamp", () => {
    expect(shrinkAbove(1000)).toBe(900);
  });

  it("30px from the bottom, completes the part of the shrink the clamp did not take", () => {
    expect(shrinkAbove(970)).toBe(870);
  });

  it("also when the clamp's scroll event arrives before the observer's report", () => {
    expect(shrinkAbove(1000, { clampEventFirst: true })).toBe(900);
  });

  it("far from the bottom (no clamp), scrolls by the shrink as before", () => {
    expect(shrinkAbove(500)).toBe(400);
  });
});
