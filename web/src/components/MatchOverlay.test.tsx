import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, type RenderResult } from "@testing-library/react";
import type { ReactNode } from "react";

import type { MatchRanges } from "../lib/conversationFind.ts";
import { MatchOverlay } from "./MatchOverlay.tsx";

const NONE: MatchRanges = { all: [], current: null };

let resized: (() => void) | null = null;
/** Each range's client rects; jsdom has no layout. */
const rects = new Map<Range, DOMRect[]>();

const nextFrame = (): Promise<void> =>
  act(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      }),
  );

const range = (...boxes: DOMRect[]): Range => {
  const made = document.createRange();
  rects.set(made, boxes);
  return made;
};

const rootRef: { current: HTMLDivElement | null } = { current: null };
const Pane = ({ ranges }: { ranges: MatchRanges }): ReactNode => (
  <div>
    <div ref={rootRef}>
      <pre style={{ overflowX: "auto" }}>code</pre>
    </div>
    <MatchOverlay root={rootRef} ranges={ranges} />
  </div>
);

const boxes = ({ container }: RenderResult, kind: "match" | "current"): HTMLElement[] => [
  ...container.querySelectorAll<HTMLElement>(`[data-match="${kind}"]`),
];
const placeOf = (box: HTMLElement | undefined): string[] => [
  box?.style.transform ?? "",
  box?.style.width ?? "",
];

const withHighlights = (): void => {
  vi.stubGlobal("Highlight", Set);
  vi.stubGlobal("CSS", { highlights: new Map() });
  vi.spyOn(navigator, "vendor", "get").mockReturnValue("Google Inc.");
};

beforeEach(() => {
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read by iterating
    return (rects.get(this) ?? []) as unknown as DOMRectList;
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe(): void {}
      disconnect(): void {
        // Each root has one observer; the test drives it by hand.
      }
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rects.clear();
  resized = null;
});

describe("MatchOverlay", () => {
  it("outlines only the current match where highlights paint the rest", async () => {
    withHighlights();
    const [a, b] = [range(new DOMRect(0, 0, 10, 10)), range(new DOMRect(20, 30, 40, 10))];
    const view = render(<Pane ranges={{ all: [a, b], current: b }} />);
    await nextFrame();
    expect(boxes(view, "match")).toHaveLength(0);
    expect(boxes(view, "current").map(placeOf)).toEqual([["translate(20px, 30px)", "40px"]]);
  });

  it("marks every match itself without highlights, the current one differently", async () => {
    const [a, b] = [range(new DOMRect(0, 0, 10, 10)), range(new DOMRect(20, 30, 40, 10))];
    const all = [a, b];
    const view = render(<Pane ranges={{ all, current: a }} />);
    await nextFrame();
    const drawn = boxes(view, "match");
    expect(drawn).toHaveLength(2);
    expect(boxes(view, "current")).toHaveLength(1);
    expect(boxes(view, "current")[0]!.className).not.toBe(drawn[0]!.className);
    view.rerender(<Pane ranges={{ all, current: b }} />);
    await nextFrame();
    expect(boxes(view, "match")).toEqual(drawn);
    expect(boxes(view, "current").map(placeOf)).toEqual([["translate(20px, 30px)", "40px"]]);
  });

  it("draws one box per line, however many elements the match crosses", async () => {
    const current = range(
      new DOMRect(0, 0, 10, 10),
      new DOMRect(10, 1, 12, 8),
      new DOMRect(12, 1, 8, 8),
      new DOMRect(0, 20, 30, 10),
    );
    const view = render(<Pane ranges={{ all: [current], current }} />);
    await nextFrame();
    expect(boxes(view, "current").map(placeOf)).toEqual([
      ["translate(0px, 0px)", "22px"],
      ["translate(0px, 20px)", "30px"],
    ]);
  });

  it("follows a nested scroller, cut to what it shows, and a resize", async () => {
    const view = render(<Pane ranges={NONE} />);
    const pre = view.container.querySelector("pre")!;
    vi.spyOn(pre, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 20));
    vi.spyOn(pre, "clientWidth", "get").mockReturnValue(100);
    vi.spyOn(pre, "clientHeight", "get").mockReturnValue(20);
    const current = range(new DOMRect(90, 0, 40, 10));
    current.selectNodeContents(pre.firstChild!);
    view.rerender(<Pane ranges={{ all: [current], current }} />);
    await nextFrame();
    expect(boxes(view, "current").map(placeOf)).toEqual([["translate(90px, 0px)", "10px"]]);

    rects.set(current, [new DOMRect(50, 0, 40, 10)]);
    pre.dispatchEvent(new Event("scroll"));
    await nextFrame();
    expect(boxes(view, "current").map(placeOf)).toEqual([["translate(50px, 0px)", "40px"]]);

    rects.set(current, [new DOMRect(-60, 0, 40, 10)]);
    pre.dispatchEvent(new Event("scroll"));
    await nextFrame();
    expect(boxes(view, "current")).toEqual([]);

    rects.set(current, [new DOMRect(5, 0, 40, 10)]);
    resized!();
    expect(boxes(view, "current").map(placeOf)).toEqual([["translate(5px, 0px)", "40px"]]);
  });

  it("renders and watches nothing without matches", () => {
    const view = render(<Pane ranges={NONE} />);
    expect(view.container.querySelector("[data-match-overlay]")).toBeNull();
    expect(resized).toBeNull();
  });
});
