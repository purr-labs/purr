import { describe, expect, it } from "vitest";

import { applyLink, prefixLines, wrapCode, wrapSelection } from "./markdownEditing.ts";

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

describe("wrapCode", () => {
  it("a single-line selection wraps in inline backticks, same as wrapSelection", () => {
    const result = wrapCode("const x = 1", 6, 7);
    expect(result.value).toBe("const `x` = 1");
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe("x");
  });

  it("an empty selection inserts the inline placeholder, selected", () => {
    const result = wrapCode("hello ", 6, 6);
    expect(result.value).toBe("hello `code`");
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe("code");
  });

  // NIT: this app's own `markdown()` inline-code regex excludes newlines
  // (`` `([^`\n]+)` ``), so wrapping a multi-line selection in single
  // backticks would render as plain text with two literal backtick
  // characters — not code at all. A fence is the only wrapper this
  // pipeline actually renders as code for multi-line content.
  it("a multi-line selection becomes a fenced block instead of inline backticks", () => {
    const value = "before\nfunction f() {\n  return 1;\n}\nafter";
    const start = value.indexOf("function");
    const end = value.indexOf("after");
    const result = wrapCode(value, start, end);
    expect(result.value).toBe("before\n```\nfunction f() {\n  return 1;\n}\n\n```after");
    // The fenced content (excluding the fence markers) stays selected.
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe(
      "function f() {\n  return 1;\n}\n",
    );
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
