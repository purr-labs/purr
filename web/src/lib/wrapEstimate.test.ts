import { describe, expect, it } from "vitest";

import { charsPerLine, indentColumns, visualLength, wrappedLines } from "./wrapEstimate.ts";

describe("wrap estimate", () => {
  it("counts a tab to the next tab stop", () => {
    expect(visualLength("ab", 2)).toBe(2);
    expect(visualLength("\ta", 2)).toBe(3);
    expect(visualLength("a\tb", 2)).toBe(3);
    expect(visualLength("a\tb", 4)).toBe(5);
  });

  it("a line takes as many visual lines as its length needs, at least one", () => {
    expect(wrappedLines("", 10, 2)).toBe(1);
    expect(wrappedLines("x".repeat(10), 10, 2)).toBe(1);
    expect(wrappedLines("x".repeat(11), 10, 2)).toBe(2);
    expect(wrappedLines("x".repeat(31), 10, 2)).toBe(4);
  });

  it("fits whole characters into the code column, less its padding", () => {
    // 22px of padding (12 left, 10 right), 7.2px characters.
    expect(charsPerLine(742, 7.2)).toBe(100);
    expect(charsPerLine(10, 7.2)).toBe(1);
  });
});

describe("indentColumns", () => {
  it("counts leading indentation in columns, tabs reaching the next stop", () => {
    expect(indentColumns("foo")).toBe(0);
    expect(indentColumns("    foo")).toBe(4);
    expect(indentColumns("\t\tfoo")).toBe(4);
    // A space before a tab still ends at the tab's stop (2), not 1 + 2.
    expect(indentColumns(" \tfoo")).toBe(2);
    expect(indentColumns("\t foo")).toBe(3);
    expect(indentColumns("   ")).toBe(3);
  });
});
