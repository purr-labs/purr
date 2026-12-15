import { describe, expect, it } from "vitest";
import type { DiffFile, DiffLine } from "@purr/api-types";

import {
  hasSuggestion,
  insertSuggestion,
  parseComment,
  rangeText,
  suggestionBlock,
  type CommentSegment,
} from "./suggestions.ts";

const row = (
  type: DiffLine["type"],
  oldNumber: number | null,
  newNumber: number | null,
  text: string,
): DiffLine => ({ type, oldNumber, newNumber, text });

const file = (lines: DiffLine[]): DiffFile => ({
  oldPath: "a.ts",
  oldBlob: null,
  newBlob: null,
  path: "a.ts",
  status: "modified",
  binary: false,
  hunks: [{ header: "@@", oldStart: 1, newStart: 1, lines }],
  displayPath: "a.ts",
  additions: 0,
  deletions: 0,
});

/**
 * Turns an LF fixture into the CRLF one github.com's comment box actually
 * submits. Every parse case below runs through BOTH endings, plus lone `\r`:
 * the blocker this suite missed the first time was a trailing `\r` riding along
 * on every line and defeating the fence regexes, so suggestions written on the
 * web rendered as raw backticks — and the whole suite stayed green, because
 * every fixture in it used LF.
 */
const crlf = (text: string): string => text.replace(/\n/g, "\r\n");
const cr = (text: string): string => text.replace(/\n/g, "\r");

const ENDINGS: { name: string; apply: (text: string) => string }[] = [
  { name: "LF", apply: (text) => text },
  { name: "CRLF", apply: crlf },
  { name: "CR", apply: cr },
];

/**
 * Body → segments, asserted identically under every line ending: the parser
 * normalizes endings at its one split, so no EXPECTATION here ever mentions
 * `\r` — including the text segments' own contents.
 */
const PARSE_CASES: { name: string; body: string; segments: CommentSegment[] }[] = [
  {
    name: "a body with no suggestion is one text segment",
    body: "just prose\nover two lines",
    segments: [{ kind: "text", text: "just prose\nover two lines" }],
  },
  {
    name: "a single-line suggestion drops the fence's own trailing newline",
    body: "```suggestion\nconst x = 1;\n```",
    segments: [{ kind: "suggestion", lines: ["const x = 1;"] }],
  },
  {
    name: "a multi-line suggestion keeps every line",
    body: "```suggestion\nif (a) {\n  b();\n}\n```",
    segments: [{ kind: "suggestion", lines: ["if (a) {", "  b();", "}"] }],
  },
  {
    // The newline before ``` is the delimiter; the blank line above it is content.
    name: "a blank line before the closing fence is a real suggested line",
    body: "```suggestion\nfoo\n\n```",
    segments: [{ kind: "suggestion", lines: ["foo", ""] }],
  },
  {
    name: "an empty suggestion is a deletion (zero replacement lines)",
    body: "```suggestion\n```",
    segments: [{ kind: "suggestion", lines: [] }],
  },
  {
    name: "prose before and after a suggestion splits around it",
    body: "nit:\n\n```suggestion\nfoo\n```\n\nthanks!",
    segments: [
      { kind: "text", text: "nit:" },
      { kind: "suggestion", lines: ["foo"] },
      { kind: "text", text: "thanks!" },
    ],
  },
  {
    name: "several suggestion blocks in one comment",
    body: "a\n```suggestion\n1\n```\nb\n```suggestion\n2\n```",
    segments: [
      { kind: "text", text: "a" },
      { kind: "suggestion", lines: ["1"] },
      { kind: "text", text: "b" },
      { kind: "suggestion", lines: ["2"] },
    ],
  },
  {
    name: "a plain code fence stays prose (no false positives)",
    body: "look:\n```ts\nconst x = 1;\n```",
    segments: [{ kind: "text", text: "look:\n```ts\nconst x = 1;\n```" }],
  },
  {
    name: "an unclosed suggestion fence falls back to plain prose",
    body: "oops\n```suggestion\nconst x = 1;",
    segments: [{ kind: "text", text: "oops\n```suggestion\nconst x = 1;" }],
  },
  {
    name: "an indented fence is accepted and its content dedented by the opener's indent",
    body: "   ```suggestion  \n   foo\n   ```",
    segments: [{ kind: "suggestion", lines: ["foo"] }],
  },
  {
    name: "a content line indented less than its opener keeps what it has",
    body: "   ```suggestion\n foo\n   ```",
    segments: [{ kind: "suggestion", lines: ["foo"] }],
  },
  {
    name: "indentation beyond the opener's is real content",
    body: "  ```suggestion\n      deep\n  ```",
    segments: [{ kind: "suggestion", lines: ["    deep"] }],
  },
  {
    name: "a tab-indented suggested line keeps its tabs (they are content, not indent)",
    body: "```suggestion\n\t\treturn nil, err\n```",
    segments: [{ kind: "suggestion", lines: ["\t\treturn nil, err"] }],
  },
  {
    name: "a tilde fence works",
    body: "~~~suggestion\nfoo\n~~~",
    segments: [{ kind: "suggestion", lines: ["foo"] }],
  },
  {
    name: "a longer fence works",
    body: "````suggestion\nfoo\n````",
    segments: [{ kind: "suggestion", lines: ["foo"] }],
  },
  {
    name: "a suggestion fence nested inside a longer outer fence is ignored",
    body: "````\n```suggestion\nfoo\n```\n````",
    segments: [{ kind: "text", text: "````\n```suggestion\nfoo\n```\n````" }],
  },
  {
    // CommonMark/GitHub match the info string case-sensitively: a shouty code
    // fence must not become a proposed change nobody wrote.
    name: "```SUGGESTION is an ordinary code block",
    body: "```SUGGESTION\nx\n```",
    segments: [{ kind: "text", text: "```SUGGESTION\nx\n```" }],
  },
  {
    name: "a suggestion-free body keeps its blank lines verbatim",
    body: "\n\nhello\n\n",
    segments: [{ kind: "text", text: "\n\nhello\n\n" }],
  },
  {
    // Blank lines inside an unclosed fence are an ordinary comment's content;
    // only prose ABUTTING a real suggestion gets its blank edges trimmed.
    name: "an unclosed fence's blank lines survive",
    body: "```\n\nstill open\n\n",
    segments: [{ kind: "text", text: "```\n\nstill open\n\n" }],
  },
];

for (const ending of ENDINGS) {
  describe(`parseComment (${ending.name} line endings)`, () => {
    for (const testCase of PARSE_CASES) {
      it(testCase.name, () => {
        expect(parseComment(ending.apply(testCase.body))).toEqual(testCase.segments);
      });
    }

    it("agrees with hasSuggestion on every case", () => {
      for (const testCase of PARSE_CASES) {
        const expected = testCase.segments.some((segment) => segment.kind === "suggestion");
        expect(hasSuggestion(ending.apply(testCase.body))).toBe(expected);
      }
    });

    it("rejects every non-`suggestion` info string", () => {
      for (const info of ["", "suggestion js", "suggested", "js suggestion", "Suggestion"]) {
        expect(hasSuggestion(ending.apply(`\`\`\`${info}\nx\n\`\`\``))).toBe(false);
      }
    });

    it("does not close a backtick fence with a tilde fence", () => {
      expect(hasSuggestion(ending.apply("```suggestion\nfoo\n~~~"))).toBe(false);
    });
  });
}

describe("parseComment line-ending edge cases", () => {
  it("tolerates an empty or blank body", () => {
    expect(parseComment("")).toEqual([]);
    expect(parseComment(null)).toEqual([]);
    expect(parseComment("\r\n\r\n")).toEqual([]);
  });

  it("handles a body mixing CRLF and LF endings", () => {
    expect(parseComment("nit:\r\n```suggestion\nfoo\r\n```")).toEqual([
      { kind: "text", text: "nit:" },
      { kind: "suggestion", lines: ["foo"] },
    ]);
  });

  it("never leaves a carriage return in a suggested line or in prose", () => {
    for (const segment of parseComment(crlf("nit:\n```suggestion\na\nb\n```"))) {
      const text = segment.kind === "suggestion" ? segment.lines.join("|") : segment.text;
      expect(text).not.toContain("\r");
    }
  });
});

/**
 * Real bodies, fetched read-only from public PRs with
 * `gh api repos/<owner>/<repo>/pulls/comments` — every suggestion github.com's
 * web UI produced in that sample (19 of 19) used CRLF, which is exactly what
 * the original LF-only suite could not see. Kept verbatim, tabs included.
 */
const PRODUCTION_BODIES: { source: string; body: string; lines: string[] }[] = [
  {
    source: "cli/cli comment 333030758",
    body: "It's fine to return nil in place of pointers when an error occurs:\r\n```suggestion\r\n\t\treturn nil, err\r\n```",
    lines: ["\t\treturn nil, err"],
  },
  {
    source: "cli/cli comment 335420325",
    body: 'Is this a typo?\r\n```suggestion\r\n\t\t\tUse:   "list",\r\n```',
    lines: ['\t\t\tUse:   "list",'],
  },
  {
    // A real EMPTY (deletion) suggestion, CRLF.
    source: "golang/go comment 225924481",
    body: "don't think this line is intended haha\r\n```suggestion\r\n```",
    lines: [],
  },
  {
    source: "golang/go comment 611245446 (fence only, no prose)",
    body: "```suggestion\r\n//go:build aix || darwin || dragonfly || freebsd || netbsd || openbsd || solaris\r\n```",
    lines: ["//go:build aix || darwin || dragonfly || freebsd || netbsd || openbsd || solaris"],
  },
  {
    source: "golang/go comment 225986414 (multi-line, tab-indented)",
    body: "Remember go.mod!\r\n```suggestion\r\n\t\t\t\tgo.mod        # our module file\r\n\t\t\t\thello.go      # command source\r\n```",
    lines: ["\t\t\t\tgo.mod        # our module file", "\t\t\t\thello.go      # command source"],
  },
];

describe("parseComment on real github.com bodies", () => {
  for (const sample of PRODUCTION_BODIES) {
    it(`parses ${sample.source}`, () => {
      expect(hasSuggestion(sample.body)).toBe(true);
      expect(parseComment(sample.body).filter((segment) => segment.kind === "suggestion")).toEqual([
        { kind: "suggestion", lines: sample.lines },
      ]);
    });
  }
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
    expect(rangeText(sample, "RIGHT", 2)).toEqual({ lines: ["new two"], complete: true });
  });

  it("returns every line of a multi-line range, in file order", () => {
    expect(rangeText(sample, "RIGHT", 4, 2)).toEqual({
      lines: ["new two", "new three", "four"],
      complete: true,
    });
  });

  it("reads old numbers on the LEFT side", () => {
    expect(rangeText(sample, "LEFT", 2)).toEqual({ lines: ["old two"], complete: true });
  });

  it("reads a re-indented context row's old text on the LEFT side, single- and multi-line", () => {
    // Hidden whitespace shows a re-indented line as context: its old side shows
    // the old indentation, so that is what a LEFT suggestion replaces.
    const reindented = file([
      { type: "context", oldNumber: 1, newNumber: 1, text: "    run();", oldText: "  run();" },
      row("context", 2, 2, "done();"),
    ]);
    expect(rangeText(reindented, "LEFT", 1)).toEqual({ lines: ["  run();"], complete: true });
    expect(rangeText(reindented, "LEFT", 2, 1)).toEqual({
      lines: ["  run();", "done();"],
      complete: true,
    });
    expect(rangeText(reindented, "RIGHT", 1)).toEqual({ lines: ["    run();"], complete: true });
  });

  it("normalizes a reversed range", () => {
    expect(rangeText(sample, "RIGHT", 2, 4)).toEqual({
      lines: ["new two", "new three", "four"],
      complete: true,
    });
  });

  it("reports no coverage for a missing file or line", () => {
    expect(rangeText(sample, "RIGHT", 99)).toEqual({ lines: [], complete: false });
    expect(rangeText(null, "RIGHT", 1)).toEqual({ lines: [], complete: false });
  });

  it("flags a range spanning a gap between hunks as INCOMPLETE", () => {
    // A gutter selection is constrained to one file and one side, but NOT to one
    // hunk: this is the shift-click-across-hunks case. Handing back the four
    // rows we hold as if they were the range is what let the composer prefill a
    // suggestion that would delete the 47 lines in between.
    const gappy: DiffFile = {
      ...file([]),
      hunks: [
        {
          header: "@@",
          oldStart: 1,
          newStart: 1,
          lines: [row("add", null, 1, "a"), row("add", null, 2, "b")],
        },
        {
          header: "@@",
          oldStart: 50,
          newStart: 50,
          lines: [row("add", null, 50, "y"), row("add", null, 51, "z")],
        },
      ],
    };
    const result = rangeText(gappy, "RIGHT", 51, 1);
    expect(result.complete).toBe(false);
    // The rows it holds still come back — for diagnostics, never as "the range".
    expect(result.lines).toEqual(["a", "b", "y", "z"]);
    // Each hunk on its own is fully covered.
    expect(rangeText(gappy, "RIGHT", 2, 1)).toEqual({ lines: ["a", "b"], complete: true });
    expect(rangeText(gappy, "RIGHT", 51, 50)).toEqual({ lines: ["y", "z"], complete: true });
  });

  it("flags a range running past the end of the loaded diff", () => {
    expect(rangeText(sample, "RIGHT", 6, 4)).toEqual({ lines: ["four"], complete: false });
  });

  it("never lets a duplicate row fake full coverage", () => {
    const duped = file([row("add", null, 1, "a"), row("add", null, 1, "a again")]);
    expect(rangeText(duped, "RIGHT", 2, 1)).toEqual({ lines: ["a"], complete: false });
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

  it("still parses when the draft it edits arrived with CRLF endings", () => {
    // A pasted-in draft can carry CRLF; the inserted fence must still be found.
    const result = insertSuggestion("quoted:\r\n> old\r\n", 16, 16, ["new"]);
    expect(hasSuggestion(result.value)).toBe(true);
    expect(parseComment(result.value).filter((segment) => segment.kind === "suggestion")).toEqual([
      { kind: "suggestion", lines: ["new"] },
    ]);
  });
});
