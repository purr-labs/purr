import { describe, expect, it, vi } from "vitest";

import { showRowsInList } from "./showInList.ts";

const ROW = 20;

/** A list 100 px high with 50 rows, scrolled by `from`: what it is scrolled by, and how often. */
const listAt = (from: number) => {
  const list = document.createElement("div");
  let top = from;
  const writes: number[] = [];
  const measured: string[] = [];
  Object.defineProperty(list, "scrollTop", {
    get: () => top,
    set: (next: number) => {
      top = next;
      writes.push(next);
    },
  });
  list.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
  const rows = Array.from({ length: 50 }, (_, index) => {
    const row = document.createElement("div");
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => {
      // A layout for each write between two of these.
      measured.push(String(writes.length));
      return new DOMRect(0, index * ROW - top, 100, ROW);
    });
    return row;
  });
  return { list, rows, writes, measured };
};

describe("showRowsInList", () => {
  it.each([
    ["down to the last of them", 0, [10, 12], [160]],
    ["up to the first", 400, [10, 12], [200]],
    ["to the first where not all of them fit", 0, [10, 30], [200]],
    ["not at all where they can be seen", 190, [10, 12], []],
  ])("scrolls %s, once and measured once", (_name, from, [first, last], scrolled) => {
    const { list, rows, writes, measured } = listAt(from);
    showRowsInList(list, rows[first!]!, rows[last!]!);
    expect(writes).toEqual(scrolled);
    expect(measured).toEqual(["0", "0"]);
  });
});
