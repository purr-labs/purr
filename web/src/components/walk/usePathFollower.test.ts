import { afterEach, describe, expect, it, vi } from "vitest";

import { sectionNow } from "./usePathFollower.ts";

const rect = (top: number, height: number): DOMRect => new DOMRect(0, top, 800, height);

/** A page of 600 px with `count` files of 100 px, scrolled down by `scrolled`. */
const pageOf = (count: number, scrolled: number, height = 600) => {
  const page = document.createElement("div");
  vi.spyOn(page, "getBoundingClientRect").mockReturnValue(rect(50, height));
  const measured = vi.fn<(index: number) => void>();
  const sections = Array.from({ length: count }, (_, index) => {
    const section = document.createElement("section");
    section.setAttribute("data-section-path", `src/${String(index)}.ts`);
    vi.spyOn(section, "getBoundingClientRect").mockImplementation(() => {
      measured(index);
      return rect(50 + index * 100 - scrolled, 100);
    });
    page.append(section);
    return section;
  });
  return { page, sections, measured };
};

afterEach(() => vi.restoreAllMocks());

describe("the file a reader has before them", () => {
  it.each([
    ["at the start", 0, 1],
    ["further down", 1000, 11],
    ["above the first one", -400, 0],
    ["at the end", 99_900, 999],
  ])("is the last that starts in the upper third, %s", (_, scrolled, index) => {
    const { page, sections, measured } = pageOf(1000, scrolled);
    // In whatever order they were mounted.
    expect(sectionNow(page, sections.toReversed())).toBe(sections[index]);
    // A key waits for this, however long the page is.
    expect(measured.mock.calls.length).toBeLessThanOrEqual(10);
  });

  it("is the first one where the page is not drawn, and none where there is none", () => {
    const { page, sections, measured } = pageOf(3, 0, 0);
    expect(sectionNow(page, sections)).toBe(sections[0]);
    expect(measured).not.toHaveBeenCalled();
    expect(sectionNow(page, [])).toBeNull();
  });

  it("is one of the sections it was given", () => {
    const { page, sections } = pageOf(3, 200);
    sections[1]!.remove();
    sections[2]!.append(sections[1]!.cloneNode());
    expect(sectionNow(page, sections)).toBe(sections[2]);
  });
});
