import { describe, expect, it, vi } from "vitest";

import { linesInSight } from "./linesInSight.ts";
import { PLACEHOLDER_ATTRIBUTE } from "./placeKeeper.ts";

const ROW = 20;

/** A pane that shows 500 pixels of one file, scrolled to the row `at`; a row is a line or a fold. */
const paneAt = (
  at: number,
  numbers: readonly (number | null)[],
): { page: HTMLElement; section: HTMLElement; reads: () => number } => {
  const page = document.createElement("div");
  const section = document.createElement("section");
  const table = document.createElement("table");
  page.append(section);
  section.append(table);
  vi.spyOn(page, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 500));
  let reads = 0;
  for (const [index, number] of numbers.entries()) {
    const row = table.insertRow();
    if (number !== null) row.dataset.rightKey = `RIGHT:${String(number)}`;
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => {
      reads++;
      return new DOMRect(0, (index - at) * ROW, 800, ROW);
    });
  }
  return { page, section, reads: () => reads };
};

describe("the lines on screen", () => {
  it("are read of the rows that are there, not of the whole file", () => {
    const lines = Array.from({ length: 3000 }, (_, index) => index + 1);
    const { page, section, reads } = paneAt(1000, lines);
    expect(linesInSight(page, section)).toEqual({
      before: [],
      after: [{ from: 1001, to: 1025, middle: 1013 }],
    });
    expect(reads()).toBeLessThan(100);
  });

  it("are read by their borders, however many are there", { timeout: 30_000 }, () => {
    const lines = Array.from({ length: 3000 }, (_, index) => index + 1);
    const readsAt = (height: number): number => {
      const { page, section, reads } = paneAt(1000, lines);
      vi.spyOn(page, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, height));
      const rows = height / ROW;
      expect(linesInSight(page, section)?.after).toMatchObject([{ from: 1001, to: 1000 + rows }]);
      return reads();
    };
    expect(readsAt(10_000)).toBeLessThan(readsAt(500) + 20);
  });

  it("leave out what a fold between them has", () => {
    const { page, section } = paneAt(0, [1, 2, 3, null, 40, 41]);
    expect(linesInSight(page, section)?.after).toMatchObject([
      { from: 1, to: 3 },
      { from: 40, to: 41 },
    ]);
  });

  it("are not known while the rows of some are not there yet", () => {
    const { page, section } = paneAt(0, [1, 2, null, 40]);
    const [, , room] = section.querySelectorAll("tr");
    room!.setAttribute(PLACEHOLDER_ATTRIBUTE, "");
    expect(linesInSight(page, section)).toBeNull();
    vi.spyOn(page, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 2 * ROW));
    expect(linesInSight(page, section)?.after).toMatchObject([{ from: 1, to: 2 }]);
  });
});
