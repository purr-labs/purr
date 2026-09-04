import { describe, expect, it } from "vitest";

import { applyLink, prefixLines, wrapSelection } from "./markdownEditing.ts";

describe("wrapSelection", () => {
  it("wraps a real selection and keeps it selected", () => {
    const result = wrapSelection("hello world", 6, 11, "**", "**", "bold text");
    expect(result.value).toBe("hello **world**");
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe("world");
  });

  it("an empty selection inserts the placeholder, selected", () => {
    const result = wrapSelection("hello ", 6, 6, "**", "**", "bold text");
    expect(result.value).toBe("hello **bold text**");
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe("bold text");
  });

  it("italic uses its own delimiter and placeholder", () => {
    const result = wrapSelection("", 0, 0, "_", "_", "italic text");
    expect(result.value).toBe("_italic text_");
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe("italic text");
  });

  it("code wraps a selection in backticks", () => {
    const result = wrapSelection("const x = 1", 6, 7, "`", "`", "code");
    expect(result.value).toBe("const `x` = 1");
  });
});

describe("applyLink", () => {
  it("an empty selection inserts placeholder link text, selected", () => {
    const result = applyLink("see ", 4, 4);
    expect(result.value).toBe("see [link text](url)");
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe("link text");
  });

  it("a real selection becomes the link text, with the url portion selected", () => {
    const result = applyLink("see docs", 4, 8);
    expect(result.value).toBe("see [docs](url)");
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe("url");
  });
});

describe("prefixLines", () => {
  it("prefixes a single line touched by the caret", () => {
    const result = prefixLines("hello", 2, 2, "> ");
    expect(result.value).toBe("> hello");
  });

  it("prefixes every line spanned by a multi-line selection", () => {
    const value = "one\ntwo\nthree";
    const result = prefixLines(value, 0, value.length, "- ");
    expect(result.value).toBe("- one\n- two\n- three");
  });

  it("expands a selection starting/ending mid-line to the whole line", () => {
    const value = "one\ntwo\nthree";
    // Selects just "wo" in the middle line.
    const start = value.indexOf("wo");
    const end = start + 2;
    const result = prefixLines(value, start, end, "> ");
    expect(result.value).toBe("one\n> two\nthree");
  });
});
