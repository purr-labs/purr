import { describe, expect, it } from "vitest";
import type { DiffLine } from "@purr/api-types";

import { contextLabel, nextContext, splitPairs } from "./diff.ts";

const line = (
  type: DiffLine["type"],
  oldNumber: number | null,
  newNumber: number | null,
): DiffLine => ({
  type,
  oldNumber,
  newNumber,
  text: `${type} ${oldNumber ?? ""}:${newNumber ?? ""}`,
});

describe("splitPairs", () => {
  it("pairs a context line with itself", () => {
    const context = line("context", 1, 1);
    expect(splitPairs([context])).toEqual([{ left: context, right: context }]);
  });

  it("pairs deletions with additions in order", () => {
    const del1 = line("del", 1, null);
    const del2 = line("del", 2, null);
    const add1 = line("add", null, 1);
    expect(splitPairs([del1, del2, add1])).toEqual([
      { left: del1, right: add1 },
      { left: del2, right: null },
    ]);
  });

  it("pads the left column when additions outnumber deletions", () => {
    const del1 = line("del", 3, null);
    const add1 = line("add", null, 3);
    const add2 = line("add", null, 4);
    expect(splitPairs([del1, add1, add2])).toEqual([
      { left: del1, right: add1 },
      { left: null, right: add2 },
    ]);
  });

  it("drops meta lines and keeps surrounding pairs", () => {
    const context = line("context", 5, 5);
    const meta = line("meta", null, null);
    const add = line("add", null, 6);
    expect(splitPairs([context, meta, add])).toEqual([
      { left: context, right: context },
      { left: null, right: add },
    ]);
  });
});

describe("context cycling", () => {
  it("cycles 3 → 12 → full → 3", () => {
    expect(nextContext(3)).toBe(12);
    expect(nextContext(12)).toBe(100000);
    expect(nextContext(100000)).toBe(3);
  });

  it("labels the full-file step", () => {
    expect(contextLabel(3)).toBe("3 lines");
    expect(contextLabel(100000)).toBe("full file");
  });
});
