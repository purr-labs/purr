import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMatchHold } from "./matchHold.ts";

let resized: () => void = () => {};
/** Where the held text is in the document, in px. */
let place = 300;
let scroller: HTMLElement;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const rangeOver = (element: Element): Range => {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range;
};
const paragraph = (): Element => scroller.querySelector("p")!;

beforeEach(() => {
  place = 300;
  scroller = document.createElement("div");
  scroller.innerHTML = "<article><details><summary>s</summary></details><p>retry</p></article>";
  document.body.append(scroller);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe(): void {}
      disconnect(): void {
        resized = () => {};
      }
    },
  );
  const box = (): DOMRect => new DOMRect(0, place - scroller.scrollTop, 10, 10);
  Object.assign(Range.prototype, { getBoundingClientRect: box, getClientRects: () => [box()] });
});
afterEach(() => {
  listeners.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("createMatchHold", () => {
  it.each([0, 250])("keeps the text in its place on the screen, from a scroll of %i", (top) => {
    scroller.scrollTop = top;
    createMatchHold(scroller, subscribe).hold(rangeOver(paragraph()), () => null);
    place += 120;
    resized();
    expect(scroller.scrollTop).toBe(top + 120);
    // Asked again with nothing changed, it moves nothing.
    resized();
    expect(scroller.scrollTop).toBe(top + 120);
    place -= 70;
    resized();
    expect(scroller.scrollTop).toBe(top + 50);
  });

  it("goes on with the text that replaced it", () => {
    createMatchHold(scroller, subscribe).hold(rangeOver(paragraph()), () => rangeOver(paragraph()));
    scroller.innerHTML = "<article><p>retry</p></article>";
    place += 90;
    listeners.forEach((listener) => listener());
    expect(scroller.scrollTop).toBe(90);
  });

  it.each([
    ["a wheel", new WheelEvent("wheel", { deltaY: 1, bubbles: true })],
    ["a touch", new Event("touchmove", { bubbles: true })],
    ["a press", new Event("pointerdown", { bubbles: true })],
    ["a key", new KeyboardEvent("keydown", { key: "PageDown", bubbles: true })],
  ])("leaves the pane to the reader after %s", (_name, event) => {
    createMatchHold(scroller, subscribe).hold(rangeOver(paragraph()), () => null);
    expect(scroller.style.overflowAnchor).toBe("none");
    scroller.querySelector("summary")!.dispatchEvent(event);
    place += 120;
    resized();
    listeners.forEach((listener) => listener());
    expect(scroller.scrollTop).toBe(0);
    expect(scroller.style.overflowAnchor).toBe("");
    expect(listeners.size).toBe(0);
  });
});
