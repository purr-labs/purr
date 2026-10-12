import { describe, expect, it } from "vitest";

import {
  COLLAPSED_SECTION_HEIGHT,
  collapsedSectionHeight,
  estimateSectionHeight,
  MIN_SECTION_HEIGHT,
  nearIndices,
  OVERSCAN_PX,
  ROW_HEIGHT,
  sectionHeightEstimate,
} from "./sectionVirtualizer.ts";

describe("sectionHeightEstimate", () => {
  it("reserves only the gate bar for a collapsed (gated) section", () => {
    // A 20k-line collapsed lockfile is one gate bar tall, not 20k rows tall.
    expect(sectionHeightEstimate({ additions: 20_000, deletions: 0 }, true)).toBe(
      COLLAPSED_SECTION_HEIGHT,
    );
  });

  it("falls back to the churn estimate for an expanded section", () => {
    expect(sectionHeightEstimate({ additions: 6, deletions: 4 }, false)).toBe(
      estimateSectionHeight({ additions: 6, deletions: 4 }),
    );
  });
});

describe("estimateSectionHeight", () => {
  it("scales with the file's churn plus a hunk allowance", () => {
    // 10 changed lines + the 8-row hunk allowance.
    expect(estimateSectionHeight({ additions: 6, deletions: 4 })).toBe(18 * ROW_HEIGHT);
  });

  it("never goes below the minimum, even for a zero-churn file", () => {
    expect(estimateSectionHeight({ additions: 0, deletions: 0 })).toBeGreaterThanOrEqual(
      MIN_SECTION_HEIGHT,
    );
  });

  it("is monotonic in churn", () => {
    const small = estimateSectionHeight({ additions: 5, deletions: 5 });
    const big = estimateSectionHeight({ additions: 500, deletions: 500 });
    expect(big).toBeGreaterThan(small);
  });
});

describe("nearIndices", () => {
  // Five 1000px sections laid out contiguously: [0,1000) [1000,2000) … [4000,5000).
  const heights = [1000, 1000, 1000, 1000, 1000];

  it("includes exactly the sections intersecting viewport ± overscan", () => {
    // Viewport [0,500), overscan 600 → range [-600,1100): sections 0 and 1.
    expect(nearIndices(heights, 0, 500, 600)).toEqual(new Set([0, 1]));
  });

  it("moves the set with the scroll position", () => {
    // Viewport [2500,3000), overscan 600 → [1900,3600): sections 1, 2, 3.
    expect(nearIndices(heights, 2500, 500, 600)).toEqual(new Set([1, 2, 3]));
  });

  it("includes a section touching the boundary exactly", () => {
    // Range end 2000 is section 2's top → included.
    expect(nearIndices(heights, 0, 1000, 1000)).toEqual(new Set([0, 1, 2]));
  });

  it("handles the tail of the document", () => {
    expect(nearIndices(heights, 4800, 500, 100)).toEqual(new Set([4]));
  });

  it("returns the empty set for no sections", () => {
    expect(nearIndices([], 0, 800)).toEqual(new Set());
  });

  it("defaults to the production overscan", () => {
    // One tall section fills the first screen; the next starts within
    // OVERSCAN_PX of the viewport bottom, the third does not.
    const layout = [800, OVERSCAN_PX + 1, 10_000];
    expect(nearIndices(layout, 0, 800)).toEqual(new Set([0, 1]));
  });
});

it("a collapsed section with a summary reserves one more line", () => {
  expect(collapsedSectionHeight(false)).toBe(COLLAPSED_SECTION_HEIGHT);
  expect(collapsedSectionHeight(true)).toBe(COLLAPSED_SECTION_HEIGHT + ROW_HEIGHT);
});
