import { afterEach, describe, expect, it, vi } from "vitest";

import { nestedHunk } from "../test/nestedDiff.ts";
import { EVERY_HUNK, hunkStart, NO_HUNK } from "./pinRoom.ts";
import { roomBelow } from "./useLateRooms.ts";

const COUNT = 1000;
const HEIGHT = 100;
const hunks = Array.from({ length: COUNT }, (_, index) => ({
  ...nestedHunk(5, 6),
  oldStart: index * 10 + 1,
  newStart: index * 10 + 1,
}));

afterEach(() => vi.restoreAllMocks());

/** A pane with one file, whose hunks are 100 px each from `top` on, each in two chunks. */
const layOut = (top: number) => {
  const root = document.createElement("div");
  const chunks = hunks.map(() => "<tbody><tr data-hunk-head></tr></tbody><tbody></tbody>").join("");
  root.innerHTML = `<table data-path="src/a.ts">${chunks}</table>`;
  const bodies = [...root.querySelectorAll("tbody")];
  const places = new Map<Element, number>(bodies.map((body, index) => [body, index]));
  const reads = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element,
  ) {
    return new DOMRect(0, top + (places.get(this)! * HEIGHT) / 2, 800, HEIGHT / 2);
  });
  return { root, reads };
};
const file = { path: "src/a.ts", hunks };

describe("the hunks that late room is given to", () => {
  it.each([
    ["the pane ends in a hunk's first chunk", 1010, hunkStart(hunks[10]!)],
    ["the pane ends in a hunk's second chunk", 1060, hunkStart(hunks[10]!)],
    ["a hunk starts at the pane's end", 1000, hunkStart(hunks[9]!)],
    ["the file is below the pane", 0, EVERY_HUNK],
    ["the last hunk is in view", COUNT * HEIGHT - 60, NO_HUNK],
    ["the file is above the pane", COUNT * HEIGHT + 500, NO_HUNK],
  ])("are those that start below it when %s", (_, bottom, after) => {
    expect(roomBelow(layOut(0).root, file, bottom)).toBe(after);
  });

  it("are found without measuring each header", () => {
    const { root, reads } = layOut(-COUNT * HEIGHT);
    expect(roomBelow(root, file, 800)).toBe(NO_HUNK);
    expect(reads.mock.calls.length).toBeLessThan(15);
  });
});
