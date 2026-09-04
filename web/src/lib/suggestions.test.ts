import { describe, expect, it } from "vitest";
import type { DiffFile, DiffLine } from "@purr/api-types";

import {
  hasSuggestion,
  insertSuggestion,
  parseComment,
  rangeText,
  suggestionBlock,
} from "./suggestions.ts";

const row = (
  type: DiffLine["type"],
  oldNumber: number | null,
  newNumber: number | null,
  text: string,
): DiffLine => ({ type, oldNumber, newNumber, text });

const file = (lines: DiffLine[]): DiffFile => ({
  oldPath: "a.ts",
  path: "a.ts",
  status: "modified",
  binary: false,
  hunks: [{ header: "@@", oldStart: 1, newStart: 1, lines }],
  displayPath: "a.ts",
  additions: 0,
  deletions: 0,
});

describe("parseComment", () => {
  it("returns a lone text segment for a body with no suggestion", () => {
    expect(parseComment("just prose\nover two lines")).toEqual([
      { kind: "text", text: "just prose\nover two lines" },
    ]);
  });

  it("parses a single-line suggestion, dropping the fence's own trailing newline", () => {
    expect(parseComment("```suggestion\nconst x = 1;\n```")).toEqual([
      { kind: "suggestion", lines: ["const x = 1;"] },
    ]);
  });

  it("parses a multi-line suggestion", () => {
    expect(parseComment("```suggestion\nif (a) {\n  b();\n}\n```")).toEqual([
      { kind: "suggestion", lines: ["if (a) {", "  b();", "}"] },
    ]);
  });

  it("keeps a blank line before the closing fence as a real suggested line", () => {
    // The newline before ``` is the delimiter; the blank line above it is content.
    expect(parseComment("```suggestion\nfoo\n\n```")).toEqual([
      { kind: "suggestion", lines: ["foo", ""] },
    ]);
  });

  it("treats an empty suggestion as a deletion (zero replacement lines)", () => {
    expect(parseComment("```suggestion\n```")).toEqual([{ kind: "suggestion", lines: [] }]);
  });

  it("splits prose before and after a suggestion", () => {
    expect(parseComment("nit:\n\n```suggestion\nfoo\n```\n\nthanks!")).toEqual([
      { kind: "text", text: "nit:" },
      { kind: "suggestion", lines: ["foo"] },
      { kind: "text", text: "thanks!" },
    ]);
  });

  it("handles several suggestion blocks in one comment", () => {
    const segments = parseComment("a\n```suggestion\n1\n```\nb\n```suggestion\n2\n```");
    expect(segments).toEqual([
      { kind: "text", text: "a" },
      { kind: "suggestion", lines: ["1"] },
      { kind: "text", text: "b" },
      { kind: "suggestion", lines: ["2"] },
    ]);
  });

  it("leaves a plain code fence as prose (no false positives)", () => {
    const body = "look:\n```ts\nconst x = 1;\n```";
    expect(parseComment(body)).toEqual([{ kind: "text", text: body }]);
    expect(hasSuggestion(body)).toBe(false);
  });

  it("leaves an info-less fence and a `suggestion js` fence as prose", () => {
    for (const info of ["", "suggestion js", "suggested", "js suggestion"]) {
      const body = `\`\`\`${info}\nx\n\`\`\``;
      expect(hasSuggestion(body)).toBe(false);
    }
  });

  it("falls back to plain rendering for an unclosed suggestion fence", () => {
    const body = "oops\n```suggestion\nconst x = 1;";
    expect(parseComment(body)).toEqual([{ kind: "text", text: body }]);
    expect(hasSuggestion(body)).toBe(false);
  });

  it("accepts indentation, trailing spaces, tilde fences, and longer fences", () => {
    expect(parseComment("  ```suggestion  \nfoo\n  ```")).toEqual([
      { kind: "suggestion", lines: ["foo"] },
    ]);
    expect(parseComment("~~~suggestion\nfoo\n~~~")).toEqual([
      { kind: "suggestion", lines: ["foo"] },
    ]);
    expect(parseComment("````suggestion\nfoo\n````")).toEqual([
      { kind: "suggestion", lines: ["foo"] },
    ]);
  });

  it("does not close a backtick fence with a tilde fence", () => {
    expect(hasSuggestion("```suggestion\nfoo\n~~~")).toBe(false);
  });

  it("ignores a suggestion fence nested inside a longer outer fence", () => {
    const body = "````\n```suggestion\nfoo\n```\n````";
    expect(parseComment(body)).toEqual([{ kind: "text", text: body }]);
  });

  it("tolerates an empty body", () => {
    expect(parseComment("")).toEqual([]);
    expect(parseComment(null)).toEqual([]);
  });
});

describe("rangeText", () => {
  const sample = file([
    row("context", 1, 1, "one"),
    row("del", 2, null, "old two"),
    row("add", null, 2, "new two"),
    row("add", null, 3, "new three"),
    row("context", 3, 4, "four"),
  ]);

  it("returns one line for a single-line RIGHT anchor", () => {
    expect(rangeText(sample, "RIGHT", 2)).toEqual(["new two"]);
  });

  it("returns every line of a multi-line range, in file order", () => {
    expect(rangeText(sample, "RIGHT", 4, 2)).toEqual(["new two", "new three", "four"]);
  });

  it("reads old numbers on the LEFT side", () => {
    expect(rangeText(sample, "LEFT", 2)).toEqual(["old two"]);
  });

  it("normalizes a reversed range and tolerates a missing file or line", () => {
    expect(rangeText(sample, "RIGHT", 2, 4)).toEqual(["new two", "new three", "four"]);
    expect(rangeText(sample, "RIGHT", 99)).toEqual([]);
    expect(rangeText(null, "RIGHT", 1)).toEqual([]);
  });
});

describe("suggestionBlock", () => {
  it("wraps lines in a suggestion fence", () => {
    expect(suggestionBlock(["a", "b"])).toBe("```suggestion\na\nb\n```");
  });

  it("emits an empty (deletion) block for no lines", () => {
    expect(suggestionBlock([])).toBe("```suggestion\n```");
  });

  it("round-trips through the parser", () => {
    expect(parseComment(suggestionBlock(["a", "", "b"]))).toEqual([
      { kind: "suggestion", lines: ["a", "", "b"] },
    ]);
  });
});

describe("insertSuggestion", () => {
  it("prefills the range's exact current text and selects it", () => {
    const result = insertSuggestion("", 0, 0, ["  return 1;"]);
    expect(result.value).toBe("```suggestion\n  return 1;\n```\n");
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe("  return 1;");
  });

  it("selects every line of a multi-line prefill", () => {
    const result = insertSuggestion("", 0, 0, ["a", "b", "c"]);
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe("a\nb\nc");
  });

  it("puts the caret inside an empty (deletion) fence", () => {
    const result = insertSuggestion("", 0, 0, []);
    expect(result.value).toBe("```suggestion\n```\n");
    expect(result.selectionStart).toBe(result.selectionEnd);
    expect(result.value.slice(0, result.selectionStart)).toBe("```suggestion\n");
  });

  it("starts the fence on its own line, separated from prose above", () => {
    const result = insertSuggestion("nit:", 4, 4, ["x"]);
    expect(result.value).toBe("nit:\n\n```suggestion\nx\n```\n");
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe("x");
  });

  it("does not pile up newlines when the caret already sits on a blank line", () => {
    const result = insertSuggestion("nit:\n\n", 6, 6, ["x"]);
    expect(result.value).toBe("nit:\n\n```suggestion\nx\n```\n");
  });

  it("replaces the selection and keeps the text that follows", () => {
    const result = insertSuggestion("a\nDROP\nb", 2, 6, ["x"]);
    // A blank line always separates the fence from prose above it.
    expect(result.value).toBe("a\n\n```suggestion\nx\n```\nb");
    expect(result.value.slice(result.selectionStart, result.selectionEnd)).toBe("x");
    expect(parseComment(result.value)).toEqual([
      { kind: "text", text: "a" },
      { kind: "suggestion", lines: ["x"] },
      { kind: "text", text: "b" },
    ]);
  });
});
