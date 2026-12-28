import { describe, expect, it } from "vitest";
import type { CarryOverEntry } from "@purr/api-types";

import { carryOverLine } from "./carryOver.ts";

const entry = (overrides: Partial<CarryOverEntry> = {}): CarryOverEntry => ({
  oldTips: ["a".repeat(40)],
  head: "b".repeat(40),
  mode: "commits",
  matched: 2,
  unmatched: 0,
  keptLines: 5,
  lostLines: 2,
  at: "2026-09-28T10:00:00.000Z",
  ...overrides,
});

describe("carryOverLine", () => {
  it("says how many lines were kept and how many changed", () => {
    expect(carryOverLine(entry())).toBe(
      "Carried your review across the rewrite: 5 lines kept, 2 changed or removed",
    );
    expect(carryOverLine(entry({ keptLines: 1, lostLines: 0 }))).toBe(
      "Carried your review across the rewrite: 1 line kept, 0 changed or removed",
    );
  });

  it("names the file checks a carry-over kept or dropped", () => {
    expect(carryOverLine(entry({ keptLines: 0, lostLines: 0, keptChecks: 1, lostChecks: 1 }))).toBe(
      "Carried your review across the rewrite: 1 file check kept, 1 dropped",
    );
    expect(carryOverLine(entry({ keptChecks: 2 }))).toBe(
      "Carried your review across the rewrite: 5 lines kept, 2 changed or removed; 2 file checks kept, 0 dropped",
    );
  });

  it("says why a carry-over went by content only", () => {
    const prefix = "Carried your review across the rewrite: 5 lines kept, 2 changed or removed";
    expect(carryOverLine(entry({ mode: "content", reason: "shallow" }))).toBe(
      `${prefix}, by content only, because the clone is shallow`,
    );
    expect(carryOverLine(entry({ mode: "content", reason: "offline" }))).toBe(
      `${prefix}, by content only, because purr is offline`,
    );
    expect(carryOverLine(entry({ mode: "content", reason: "fetch" }))).toBe(
      `${prefix}, by content only, because the old commits could not be fetched`,
    );
    expect(carryOverLine(entry({ mode: "content" }))).toBe(`${prefix}, by content only`);
  });
});
