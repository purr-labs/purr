import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { act, render, type RenderResult } from "@testing-library/react";
import type { ReactNode } from "react";

import type { MatchRanges } from "../lib/conversationFind.ts";
import { MatchOverlay } from "./MatchOverlay.tsx";

const NONE: MatchRanges = { all: [], current: null };

let resized: (() => void) | null = null;
let readRects: MockInstance<(this: Range) => DOMRectList>;
/** Each range's client rects; jsdom has no layout. */
const rects = new Map<Range, DOMRect[]>();

const nextFrame = (): Promise<void> =>
  act(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => setTimeout(resolve, 0));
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

beforeEach(() => {
  readRects = vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (
    this: Range,
  ) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read by iterating
    return (rects.get(this) ?? []) as unknown as DOMRectList;
  });
  vi.stubGlobal(
    "ResizeObserver",
    // As a browser does, it reports once after an `observe()`, at the end of the next frame:
    // after that frame's animation callbacks, whichever were asked for first.
    class {
      private frame = 0;
      private end: ReturnType<typeof setTimeout> | undefined;
      constructor(private readonly callback: () => void) {
        resized = callback;
      }
      observe(): void {
        if (this.frame !== 0) return;
        this.frame = requestAnimationFrame(() => {
          this.end = setTimeout(this.report, 0);
        });
      }
      disconnect(): void {
        cancelAnimationFrame(this.frame);
        clearTimeout(this.end);
        this.frame = 0;
      }
      private readonly report = (): void => {
        this.frame = 0;
        this.callback();
      };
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
  it("marks every match, and outlines the current one in a box of its own", async () => {
    const [a, b] = [range(new DOMRect(0, 0, 10, 10)), range(new DOMRect(20, 30, 40, 10))];
    const all = [a, b];
    const view = render(<Pane ranges={{ all, current: a }} />);
    await nextFrame();
    const drawn = boxes(view, "match");
    expect(drawn.map(placeOf)).toEqual([
      ["translate(0px, 0px)", "10px"],
      ["translate(20px, 30px)", "40px"],
    ]);
    expect(boxes(view, "current").map(placeOf)).toEqual([["translate(0px, 0px)", "10px"]]);
    expect(boxes(view, "current")[0]!.className).not.toBe(drawn[0]!.className);
    view.rerender(<Pane ranges={{ all, current: b }} />);
    await nextFrame();
    // A step moves the outline and leaves the other marks alone.
    expect(boxes(view, "match")).toEqual(drawn);
    expect(boxes(view, "current").map(placeOf)).toEqual([["translate(20px, 30px)", "40px"]]);
  });

  it("draws for two roots at once, and unmounting one leaves the other", async () => {
    const [a, b] = [range(new DOMRect(0, 0, 10, 10)), range(new DOMRect(20, 30, 40, 10))];
    const other: { current: HTMLDivElement | null } = { current: null };
    const Two = ({ first }: { first: boolean }): ReactNode => (
      <>
        {first && <Pane ranges={{ all: [a], current: a }} />}
        <div ref={other}>text</div>
        <MatchOverlay root={other} ranges={two} />
      </>
    );
    const two: MatchRanges = { all: [b], current: b };
    const view = render(<Two first />);
    await nextFrame();
    expect(boxes(view, "match").map(placeOf)).toEqual([
      ["translate(0px, 0px)", "10px"],
      ["translate(20px, 30px)", "40px"],
    ]);
    expect(boxes(view, "current")).toHaveLength(2);
    view.rerender(<Two first={false} />);
    await nextFrame();
    for (const kind of ["match", "current"] as const) {
      expect(boxes(view, kind).map(placeOf)).toEqual([["translate(20px, 30px)", "40px"]]);
    }
  });

  it("places thousands of matches in one read pass and one write pass, and a sideways scroll only its own", async () => {
    const log: string[] = [];
    const view = render(<Pane ranges={NONE} />);
    const pre = view.container.querySelector("pre")!;
    const inside = Array.from({ length: 3 }, () => range(new DOMRect(0, 0, 10, 10)));
    for (const made of inside) made.selectNodeContents(pre.firstChild!);
    const outside = Array.from({ length: 3_000 }, () => range(new DOMRect(0, 50, 10, 10)));
    vi.spyOn(pre, "clientWidth", "get").mockReturnValue(100);
    vi.spyOn(pre, "clientHeight", "get").mockReturnValue(100);
    readRects.mockImplementation(function (this: Range) {
      log.push("read");
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read by iterating
      return rects.get(this) as unknown as DOMRectList;
    });
    const style = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "style")!;
    vi.spyOn(HTMLElement.prototype, "style", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      log.push("write");
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the real getter's answer
      return style.get!.call(this) as CSSStyleDeclaration;
    });
    /** The log with its runs collapsed: three boxes are `["read 3", "write 9"]` (three styles each). */
    const passes = (): string[] => {
      const runs: [string, number][] = [];
      for (const entry of log.splice(0)) {
        const last = runs.at(-1);
        if (last?.[0] === entry) last[1]++;
        else runs.push([entry, 1]);
      }
      return runs.map(([entry, count]) => `${entry} ${count}`);
    };

    view.rerender(<Pane ranges={{ all: [...inside, ...outside], current: null }} />);
    log.length = 0; // React's own write to the pane's style.
    await nextFrame();
    await nextFrame();
    expect(passes()).toEqual(["read 3003", `write ${3003 * 3}`]);
    // Many scroll events in a frame are one placing.
    for (let i = 0; i < 5; i++) pre.dispatchEvent(new Event("scroll"));
    await nextFrame();
    expect(passes()).toEqual(["read 3", "write 9"]);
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

  it("draws nothing for text a closed details hides, whatever rects it has", async () => {
    const view = render(<Pane ranges={NONE} />);
    const pre = view.container.querySelector("pre")!;
    pre.innerHTML =
      "<details><summary>shown</summary><p>hidden</p>" +
      "<details open><summary>hidden too</summary></details>bare hidden</details>";
    const rangeIn = (selector: string): Range => {
      const made = range(new DOMRect(0, 40, 30, 10));
      made.selectNodeContents(pre.querySelector(selector)!.firstChild!);
      return made;
    };
    const paragraph = rangeIn("p");
    const bare = range(new DOMRect(0, 40, 30, 10));
    bare.selectNodeContents(pre.firstElementChild!.lastChild!);
    const all = [rangeIn("summary"), paragraph, rangeIn("details details summary"), bare];
    vi.spyOn(pre, "clientWidth", "get").mockReturnValue(100);
    vi.spyOn(pre, "clientHeight", "get").mockReturnValue(100);
    view.rerender(<Pane ranges={{ all, current: paragraph }} />);
    await nextFrame();
    expect(boxes(view, "match")).toHaveLength(1);
    expect(boxes(view, "current")).toHaveLength(0);
    pre.querySelector("details")!.open = true;
    resized!();
    expect(boxes(view, "match")).toHaveLength(4);
    expect(boxes(view, "current")).toHaveLength(1);
  });

  it("keeps the boxes of ranges a new match set still has", async () => {
    const [a, b, c] = [
      range(new DOMRect(0, 0, 10, 10)),
      range(new DOMRect(0, 20, 10, 10)),
      range(new DOMRect(0, 40, 10, 10)),
    ];
    const view = render(<Pane ranges={{ all: [a, b], current: b }} />);
    await nextFrame();
    const [first, second] = boxes(view, "match");
    const [outline] = boxes(view, "current");
    rects.set(b, [new DOMRect(5, 20, 10, 10)]);
    view.rerender(<Pane ranges={{ all: [b, c], current: b }} />);
    await nextFrame();
    expect(first!.isConnected).toBe(false);
    expect(boxes(view, "match")).toHaveLength(2);
    expect(boxes(view, "match")).toContain(second);
    expect(boxes(view, "current")).toEqual([outline]);
    // Kept, and moved to where the text is now.
    expect(placeOf(second)).toEqual(["translate(5px, 20px)", "10px"]);
    expect(placeOf(outline)).toEqual(["translate(5px, 20px)", "10px"]);
  });

  it("moves the marks when a part arrives in the root without resizing it", async () => {
    const a = range(new DOMRect(0, 0, 10, 10));
    const view = render(<Pane ranges={{ all: [a], current: null }} />);
    await nextFrame();
    rects.set(a, [new DOMRect(0, 60, 10, 10)]);
    rootRef.current!.prepend(document.createElement("div"));
    await nextFrame();
    await nextFrame();
    expect(boxes(view, "match").map(placeOf)).toEqual([["translate(0px, 60px)", "10px"]]);
  });

  it("renders and watches nothing without matches", () => {
    const view = render(<Pane ranges={NONE} />);
    expect(view.container.querySelector("[data-match-overlay]")).toBeNull();
    expect(resized).toBeNull();
  });
});
