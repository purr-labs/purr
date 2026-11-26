import { describe, expect, it } from "vitest";

import {
  diffSizeTier,
  diffTotal,
  formatCompactCount,
  sumDiffSizes,
  summarizeDiffSize,
} from "./diffSize.ts";

describe("diffTotal", () => {
  it("returns null when neither additions nor deletions is present", () => {
    expect(diffTotal({})).toBeNull();
    expect(diffTotal({ changedFiles: 3 })).toBeNull();
  });

  it("sums additions and deletions, treating a single present side as partial", () => {
    expect(diffTotal({ additions: 12, deletions: 4 })).toBe(16);
    expect(diffTotal({ additions: 0, deletions: 0 })).toBe(0);
    expect(diffTotal({ additions: 5 })).toBe(5);
    expect(diffTotal({ deletions: 9 })).toBe(9);
  });
});

describe("diffSizeTier", () => {
  it("buckets totals at standard PR size thresholds", () => {
    expect(diffSizeTier(0)).toBe("XS");
    expect(diffSizeTier(9)).toBe("XS");
    expect(diffSizeTier(10)).toBe("S");
    expect(diffSizeTier(99)).toBe("S");
    expect(diffSizeTier(100)).toBe("M");
    expect(diffSizeTier(499)).toBe("M");
    expect(diffSizeTier(500)).toBe("L");
    expect(diffSizeTier(999)).toBe("L");
    expect(diffSizeTier(1000)).toBe("XL");
    expect(diffSizeTier(25_000)).toBe("XL");
  });
});

describe("formatCompactCount", () => {
  it("keeps counts exact below 10k and compacts large counts", () => {
    expect(formatCompactCount(0)).toBe("0");
    expect(formatCompactCount(999)).toBe("999");
    expect(formatCompactCount(9999)).toBe("9999");
    expect(formatCompactCount(10_000)).toBe("10k");
    expect(formatCompactCount(12_450)).toBe("12.5k");
    expect(formatCompactCount(120_400)).toBe("120k");
  });
});

describe("summarizeDiffSize", () => {
  it("returns null when stats are absent", () => {
    expect(summarizeDiffSize({})).toBeNull();
  });

  it("builds compact, exact, and accessible strings", () => {
    const summary = summarizeDiffSize({ additions: 12_400, deletions: 82, changedFiles: 14 });
    expect(summary).toEqual({
      additions: 12_400,
      deletions: 82,
      total: 12_482,
      changedFiles: 14,
      tier: "XL",
      tierName: "Extra large",
      compactAdditions: "12.4k",
      compactDeletions: "82",
      exactAdditions: "12,400",
      exactDeletions: "82",
      exactTotal: "12,482",
      ariaLabel: "12,400 additions, 82 deletions, 14 files, Extra large diff",
    });
  });

  it("handles singular units cleanly", () => {
    const summary = summarizeDiffSize({ additions: 1, deletions: 1, changedFiles: 1 });
    expect(summary?.ariaLabel).toBe("1 addition, 1 deletion, 1 file, Extra small diff");
  });
});

describe("sumDiffSizes", () => {
  it("returns undefined when no member has additions or deletions", () => {
    expect(sumDiffSizes([])).toBeUndefined();
    expect(sumDiffSizes([{}, { changedFiles: 2 }])).toBeUndefined();
  });

  it("sums additions, deletions, and changedFiles across stack members", () => {
    expect(
      sumDiffSizes([
        { additions: 100, deletions: 20, changedFiles: 3 },
        { additions: 50, deletions: 10, changedFiles: 2 },
        {},
      ]),
    ).toEqual({ additions: 150, deletions: 30, changedFiles: 5 });
  });
});
