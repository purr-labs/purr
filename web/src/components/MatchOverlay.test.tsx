import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { act, render, type RenderResult } from "@testing-library/react";
import type { ReactNode } from "react";

import type { MatchRanges } from "../lib/paneFind.ts";
import { MatchOverlay } from "./MatchOverlay.tsx";

const NONE: MatchRanges = { all: [], current: null };

let resized: (() => void) | null = null;
/** What is watched for its size. */
const sized = new Set<Element>();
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
      observe(element: Element): void {
        sized.add(element);
        if (this.frame !== 0) return;
        this.frame = requestAnimationFrame(() => {
          this.end = setTimeout(this.report, 0);
        });
      }
      disconnect(): void {
        sized.clear();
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
  sized.clear();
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

describe("MatchOverlay over many matches", () => {
  let paneHeight = 100;
  /** One line of 10px per match. */
  const LINE = 10;
  let reads = 0;
  let seen: (elements: readonly Element[], isIntersecting: boolean) => void;
  let observed: Set<Element>;
  let scroller: HTMLElement;

  beforeEach(() => {
    observed = new Set();
    paneHeight = 100;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: (entries: readonly object[]) => void) {
          seen = (elements, isIntersecting) =>
            callback(elements.map((target) => ({ target, isIntersecting })));
        }
        observe(element: Element): void {
          observed.add(element);
        }
        unobserve(element: Element): void {
          observed.delete(element);
        }
        disconnect(): void {
          observed.clear();
        }
      },
    );
    const boxOf = function (this: Range): DOMRect {
      reads++;
      const line = Number(this.startContainer.parentElement?.dataset.line ?? 0) + this.startOffset;
      return new DOMRect(0, line * LINE - scroller.scrollTop, 5, LINE);
    };
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(boxOf);
    readRects.mockImplementation(function (this: Range) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- read by iterating
      return [boxOf.call(this)] as unknown as DOMRectList;
    });
  });

  const readsOf = async (run: () => void): Promise<number> => {
    reads = 0;
    run();
    await nextFrame();
    return reads;
  };
  const show = (html: string, rangesIn: (root: Element) => Range[]): RenderResult => {
    const root: { current: HTMLDivElement | null } = { current: null };
    const Long = ({ ranges }: { ranges: MatchRanges }): ReactNode => (
      <div data-testid="scroller" style={{ overflowY: "auto" }}>
        <div ref={root} dangerouslySetInnerHTML={HTML} />
        <MatchOverlay root={root} ranges={ranges} />
      </div>
    );
    const HTML = { __html: html };
    const view = render(<Long ranges={NONE} />);
    scroller = view.getByTestId("scroller");
    vi.spyOn(scroller, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 0, 100, paneHeight),
    );
    vi.spyOn(scroller, "clientHeight", "get").mockImplementation(() => paneHeight);
    view.rerender(<Long ranges={{ all: rangesIn(root.current!), current: null }} />);
    return view;
  };
  const characters = (node: Node, count: number): Range[] =>
    Array.from({ length: count }, (_, i) => {
      const made = document.createRange();
      made.setStart(node, i);
      made.setEnd(node, i + 1);
      return made;
    });
  const scrollTo = (top: number) => (): void => {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event("scroll"));
  };
  /** The lines marked, wherever the pane is scrolled to. */
  const lines = (view: RenderResult): number[] =>
    boxes(view, "match")
      .map((box) => Number(/, (-?[\d.]+)px/.exec(box.style.transform)![1]) / LINE)
      .toSorted((a, b) => a - b);

  it("measures and draws only those around the pane in one long text, however many there are", async () => {
    const costs: number[][] = [];
    for (const count of [1_000, 10_000]) {
      const view = show(`<pre>${"x".repeat(count)}</pre>`, (root) =>
        characters(root.querySelector("pre")!.firstChild!, count),
      );
      await nextFrame();
      const shown = await readsOf(() => seen([...observed], true));
      // Ten lines, and five more on each side of the pane.
      expect(lines(view)).toEqual(Array.from({ length: 15 }, (_, i) => i));
      const near = await readsOf(scrollTo(10));
      const far = await readsOf(scrollTo(5_000));
      // The layer's own box doesn't move here, so places are the pane's.
      expect(lines(view)).toEqual(Array.from({ length: 20 }, (_, i) => i - 5));
      const resize = await readsOf(() => resized!());
      expect(near).toBe(0);
      costs.push([shown, far, resize]);
      view.unmount();
    }
    // A binary search's few more for ten times the matches.
    for (const cost of costs.flat()) expect(cost).toBeLessThan(75);
  });

  it("draws what a taller pane shows, though the text keeps its size", async () => {
    const view = show(`<pre>${"x".repeat(1_000)}</pre>`, (root) =>
      characters(root.querySelector("pre")!.firstChild!, 1_000),
    );
    await nextFrame();
    seen([...observed], true);
    expect(lines(view)).toHaveLength(15);
    paneHeight = 300;
    // As a browser reports it: to who watches the pane.
    if (sized.has(scroller)) resized!();
    expect(lines(view)).toHaveLength(45);
  });

  it("measures nothing again that a resize takes out of view, and leaves no box of it", async () => {
    const view = show(`<pre>${"x".repeat(1_000)}</pre>`, (root) =>
      characters(root.querySelector("pre")!.firstChild!, 1_000),
    );
    await nextFrame();
    seen([...observed], true);
    scroller.scrollTop = 5_000;
    resized!();
    expect(lines(view)).toEqual(Array.from({ length: 20 }, (_, i) => i - 5));
    scroller.scrollTop = 0;
    resized!();
    expect(lines(view)).toEqual(Array.from({ length: 15 }, (_, i) => i));
  });

  it("keeps a match across elements while any of what holds it is in view", async () => {
    const view = show("<pre><strong>re</strong>try</pre>", (root) => {
      const made = document.createRange();
      made.setStart(root.querySelector("strong")!.firstChild!, 0);
      made.setEnd(root.querySelector("pre")!.lastChild!, 3);
      return [made];
    });
    await nextFrame();
    const inView = (element: Element): boolean => element.tagName !== "STRONG";
    seen([...observed].filter(inView), true);
    expect(lines(view)).toEqual([0]);
  });

  it("draws the elements in view, in whatever order they are on the page", async () => {
    const view = show(
      '<table><tr><td data-line="0">x</td><td data-line="900">x</td><td data-line="1">x</td></tr></table>',
      (root) => [...root.querySelectorAll("td")].flatMap((cell) => characters(cell.firstChild!, 1)),
    );
    await nextFrame();
    expect(await readsOf(() => {})).toBe(0);
    const [first, , last] = [...observed];
    seen([first!, last!], true);
    expect(lines(view)).toEqual([0, 1]);
    seen([first!], false);
    expect(lines(view)).toEqual([1]);
  });

  it("watches no element, and hears no scroll, once unmounted", async () => {
    const view = show(`<pre>${"x".repeat(1_000)}</pre>`, (root) =>
      characters(root.querySelector("pre")!.firstChild!, 1_000),
    );
    await nextFrame();
    seen([...observed], true);
    expect(observed.size).toBe(1);
    view.unmount();
    expect(observed.size).toBe(0);
    expect(await readsOf(scrollTo(5_000))).toBe(0);
  });
});
