import { describe, expect, it } from "vitest";

import type { LineMapHunk } from "@purr/api-types";

import { mapLine, parseDiffHunk } from "./lineMap.ts";

// `git diff -U0 A B` for: B deletes A's lines 5-6, inserts two lines after
// A's line 10 (B's 11-12), and rewrites A's line 20 as B's 22-23.
const HUNKS: LineMapHunk[] = [
  { fromStart: 5, fromCount: 2, toStart: 4, toCount: 0 },
  { fromStart: 10, fromCount: 0, toStart: 11, toCount: 2 },
  { fromStart: 20, fromCount: 1, toStart: 22, toCount: 2 },
];

describe("mapLine", () => {
  it("maps lines before the first hunk to themselves", () => {
    expect(mapLine(HUNKS, 1)).toBe(1);
    expect(mapLine(HUNKS, 4)).toBe(4);
  });

  it("has no answer for a deleted or rewritten line", () => {
    expect(mapLine(HUNKS, 5)).toBeNull();
    expect(mapLine(HUNKS, 6)).toBeNull();
    expect(mapLine(HUNKS, 20)).toBeNull();
  });

  it("shifts unchanged lines by the net growth of the hunks before them", () => {
    expect(mapLine(HUNKS, 7)).toBe(5);
    // Line 10 is the line a pure insertion follows: unchanged, still before it.
    expect(mapLine(HUNKS, 10)).toBe(8);
    expect(mapLine(HUNKS, 11)).toBe(11);
    expect(mapLine(HUNKS, 19)).toBe(19);
    expect(mapLine(HUNKS, 21)).toBe(22);
  });

  it("with no hunks every line maps to itself", () => {
    expect(mapLine([], 42)).toBe(42);
  });

  it("a hunk with a count of 1 (git omits `,1`) covers exactly one line", () => {
    const one: LineMapHunk[] = [{ fromStart: 3, fromCount: 1, toStart: 3, toCount: 1 }];
    expect(mapLine(one, 2)).toBe(2);
    expect(mapLine(one, 3)).toBeNull();
    expect(mapLine(one, 4)).toBe(4);
  });
});

describe("parseDiffHunk", () => {
  it("numbers GitHub's diffHunk snippet like the server's parseDiff would", () => {
    // Verbatim from cli/cli#14104 thread PRRT_kwDODKw3uc6ZPgys (LEFT-side).
    const hunk = [
      "@@ -26,11 +30,6 @@ import (",
      ' \t"github.com/cli/cli/v2/pkg/iostreams"',
      " )",
      " ",
      "-type httpClient interface {",
      "-\tDo(*http.Request) (*http.Response, error)",
      "-}",
    ].join("\n");
    const lines = parseDiffHunk(hunk);
    expect(lines.map((line) => [line.type, line.oldNumber, line.newNumber])).toEqual([
      ["context", 26, 30],
      ["context", 27, 31],
      ["context", 28, 32],
      ["del", 29, null],
      ["del", 30, null],
      ["del", 31, null],
    ]);
    expect(lines.at(-1)?.text).toBe("}");
  });

  it("is empty for text with no hunk header", () => {
    expect(parseDiffHunk("")).toEqual([]);
    expect(parseDiffHunk("just some text")).toEqual([]);
  });
});
