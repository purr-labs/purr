// The scope line's bracket marks in jsdom, which lays nothing out: a line's code is given 10 px a
// character on one row of 20 px, and a frame's layout is run by hand.
import { vi } from "vitest";

import { collectCodeTextNodes } from "../lib/selectionOccurrences.ts";

const CHAR = 10;

const rectList = (rects: DOMRect[]): DOMRectList =>
  Object.assign(rects, { item: (index: number) => rects[index] ?? null });

const cellOf = (node: Node): Element => node.parentElement!.closest("[data-code-cell]")!;

const offsetIn = (cell: Element, node: Node, offset: number): number => {
  const { textNodes, nodeStarts } = collectCodeTextNodes(cell);
  return nodeStarts[textNodes.findIndex((text) => text === node)]! + offset;
};

export interface FakeLayout {
  /** How often text was measured. */
  reads: () => number;
  /** What a range's boxes are, in place of those of its characters. */
  boxes: ((range: Range) => DOMRect[]) | null;
  /** Lays out what was newly observed, or all that is, as after a change of width. */
  frame: (all?: "resized") => void;
  /** The marked text of each bracket, as "RIGHT:2 {", after a frame. */
  brackets: () => string[];
}

/** Stubs `ResizeObserver` and the boxes of text. `vi.unstubAllGlobals()` undoes the first. */
export const fakeLayout = (): FakeLayout => {
  const observers = new Set<{ run: (all: boolean) => void }>();
  let count = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class implements ResizeObserver {
      private readonly targets = new Map<Element, boolean>();
      constructor(callback: ResizeObserverCallback) {
        observers.add({
          run: (all) => {
            if (![...this.targets.values()].some((seen) => all || !seen)) return;
            for (const target of this.targets.keys()) this.targets.set(target, true);
            callback([], this);
          },
        });
      }
      observe(target: Element): void {
        this.targets.set(target, false);
      }
      unobserve(target: Element): void {
        this.targets.delete(target);
      }
      disconnect(): void {
        this.targets.clear();
      }
    },
  );
  const layout: FakeLayout = {
    reads: () => count,
    boxes: null,
    frame: (all) => {
      for (const { run } of observers) run(all === "resized");
    },
    brackets: () => {
      layout.frame();
      return [...document.querySelectorAll<HTMLElement>("[data-scope-bracket]")].flatMap((cell) => {
        const { style } = cell;
        const row = cell.closest("tr")!;
        const { fullText } = collectCodeTextNodes(cell);
        // The second box is drawn only where the attribute says there are two.
        const names = cell.dataset.scopeBracket === "both" ? ["bracket", "bracket-2"] : ["bracket"];
        return names.map((name) => {
          const from = parseFloat(style.getPropertyValue(`--${name}-x`)) / CHAR;
          const length = parseFloat(style.getPropertyValue(`--${name}-size`)) / CHAR;
          return `${row.dataset.rightKey ?? row.dataset.leftKey} ${fullText.slice(from, from + length)}`;
        });
      });
    },
  };
  Range.prototype.getClientRects = function getClientRects(this: Range) {
    count += 1;
    if (layout.boxes) return rectList(layout.boxes(this));
    const cell = cellOf(this.startContainer);
    const from = offsetIn(cell, this.startContainer, this.startOffset);
    const to = offsetIn(cell, this.endContainer, this.endOffset);
    return rectList([new DOMRect(from * CHAR, 3, (to - from) * CHAR, 14)]);
  };
  return layout;
};
