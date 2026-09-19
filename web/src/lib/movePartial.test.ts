import { describe, expect, it } from "vitest";
import { splitLineForMove } from "./movePartial.ts";

describe("splitLineForMove", () => {
  it("returns whole line unchanged when no columns are specified", () => {
    const res = splitLineForMove("const foo = 1;", 5, {
      path: "test.ts",
      startLine: 5,
      endLine: 10,
    });
    expect(res).toEqual({
      isPartial: false,
      isStartPartial: false,
      isEndPartial: false,
      prefix: "",
      moved: "const foo = 1;",
      suffix: "",
    });
  });

  it("splits start line with startColumn into surviving prefix and moved slice", () => {
    // 1-based column 13 is '[' (index 12)
    const line = "const arr = [{ foo: 1,";
    const res = splitLineForMove(line, 5, {
      path: "test.ts",
      startLine: 5,
      endLine: 8,
      startColumn: 13,
    });
    expect(res).toEqual({
      isPartial: true,
      isStartPartial: true,
      isEndPartial: false,
      prefix: "const arr = ",
      moved: "[{ foo: 1,",
      suffix: "",
    });
  });

  it("splits end line with endColumn into moved slice and surviving suffix", () => {
    // 1-based column 11 is ']' (index 10, slice(0, 11))
    const line = "  baz: 5 }].map(a => {";
    const res = splitLineForMove(line, 8, {
      path: "test.ts",
      startLine: 5,
      endLine: 8,
      endColumn: 11,
    });
    expect(res).toEqual({
      isPartial: true,
      isStartPartial: false,
      isEndPartial: true,
      prefix: "",
      moved: "  baz: 5 }]",
      suffix: ".map(a => {",
    });
  });

  it("splits single-line move with both startColumn and endColumn", () => {
    const line = "const arr = [{ foo: 1 }];";
    // startColumn 13 ('['), endColumn 24 (']')
    const res = splitLineForMove(line, 5, {
      path: "test.ts",
      startLine: 5,
      endLine: 5,
      startColumn: 13,
      endColumn: 24,
    });
    expect(res).toEqual({
      isPartial: true,
      isStartPartial: true,
      isEndPartial: true,
      prefix: "const arr = ",
      moved: "[{ foo: 1 }]",
      suffix: ";",
    });
  });

  it("does not split lines between startLine and endLine even if columns are configured on endpoints", () => {
    const line = "  midLine: true,";
    const res = splitLineForMove(line, 6, {
      path: "test.ts",
      startLine: 5,
      endLine: 7,
      startColumn: 10,
      endColumn: 15,
    });
    expect(res).toEqual({
      isPartial: false,
      isStartPartial: false,
      isEndPartial: false,
      prefix: "",
      moved: line,
      suffix: "",
    });
  });
});
