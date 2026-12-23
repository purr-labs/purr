// jsdom has no layout: each test gives its text lines and elements their boxes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { captureTextAnchor, textAnchorDrift } from "./textAnchor.ts";

/** Where each character (by text node) and element is, in viewport px. */
const characterTops = new Map<Node, (offset: number) => number>();
const elementTops = new Map<Element, number>();
/** The caret the engine reports at a viewport y. */
let caretAt: (y: number) => { offsetNode: Node; offset: number } | null = () => null;
let hitAt: (y: number) => Element | null = () => null;

const box = (top: number, height = 20): DOMRect => new DOMRect(0, top, 300, height);
const PANE_TOP = 100;

const build = (): { pane: HTMLElement; root: HTMLElement; block: HTMLElement; line: Text } => {
  document.body.innerHTML =
    '<aside><div id="root"><div id="block" data-place-block="block"><p id="p"></p></div></div></aside>';
  const at = (selector: string): HTMLElement => document.querySelector<HTMLElement>(selector)!;
  const line = document.createTextNode("  one two");
  at("#p").append(line);
  elementTops.set(at("aside"), PANE_TOP);
  elementTops.set(at("#p"), 90);
  elementTops.set(at("#block"), 40);
  return { pane: at("aside"), root: at("#root"), block: at("#block"), line };
};

beforeEach(() => {
  characterTops.clear();
  elementTops.clear();
  hitAt = () => null;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return box(elementTops.get(this) ?? 0, 400);
  });
  Range.prototype.getBoundingClientRect = function (this: Range) {
    return box(characterTops.get(this.startContainer)?.(this.startOffset) ?? 0);
  };
  Object.assign(document, {
    caretPositionFromPoint: (_x: number, y: number) => caretAt(y),
    elementFromPoint: (_x: number, y: number) => hitAt(y),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  Reflect.deleteProperty(document, "caretPositionFromPoint");
  Reflect.deleteProperty(document, "elementFromPoint");
});

describe("captureTextAnchor", () => {
  it("takes the first non-whitespace character of the first line below the pane's top", () => {
    const { pane, root, line } = build();
    caretAt = () => ({ offsetNode: line, offset: 0 });
    characterTops.set(line, () => 112);
    expect(captureTextAnchor(pane, root)?.text).toEqual({ node: line, offset: 2, top: 12 });
  });

  it("skips a line the pane's top cuts, and takes one within a pixel of it", () => {
    const { pane, root, line } = build();
    // Two lines: "  one " and "two", the first cut by the pane's top.
    caretAt = (y) => ({ offsetNode: line, offset: y < 115 ? 0 : 6 });
    characterTops.set(line, (offset) => (offset < 6 ? 95 : 115));
    expect(captureTextAnchor(pane, root)?.text).toMatchObject({ offset: 6, top: 15 });
    characterTops.set(line, (offset) => (offset < 6 ? 99 : 119));
    expect(captureTextAnchor(pane, root)?.text).toMatchObject({ offset: 2, top: -1 });
  });

  it("holds the element where there is no text, and nothing outside the document", () => {
    const { pane, root, block } = build();
    const image = document.createElement("img");
    block.append(image);
    elementTops.set(image, 70);
    caretAt = () => ({ offsetNode: block, offset: 0 });
    hitAt = () => image;
    expect(captureTextAnchor(pane, root)).toEqual({
      text: null,
      fallbacks: [
        { element: image, top: -30 },
        { element: block, top: -60 },
      ],
    });
    hitAt = () => pane;
    expect(captureTextAnchor(pane, root)).toBeNull();
  });
});

describe("textAnchorDrift", () => {
  it("follows the character, then its element, then its block, each from its own place", () => {
    const { pane, root, block, line } = build();
    caretAt = () => ({ offsetNode: line, offset: 0 });
    characterTops.set(line, () => 112);
    const anchor = captureTextAnchor(pane, root)!;
    const paragraph = line.parentElement!;

    characterTops.set(line, () => 150);
    expect(textAnchorDrift(pane, anchor)).toBe(38);

    line.replaceWith("edited");
    elementTops.set(paragraph, 97);
    expect(textAnchorDrift(pane, anchor)).toBe(7);

    paragraph.remove();
    elementTops.set(block, 45);
    expect(textAnchorDrift(pane, anchor)).toBe(5);

    block.remove();
    expect(textAnchorDrift(pane, anchor)).toBeNull();
  });
});
