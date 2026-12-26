import { describe, expect, it } from "vitest";
import type { DiffHunk } from "@purr/api-types";

import { nearestLeft } from "./nearestPlace.ts";
import type { CapturedContext } from "./panels.ts";

const drawn = (...lines: number[]): DiffHunk[] => [
  {
    header: "",
    oldStart: 1,
    newStart: 1,
    lines: lines.map((line) => ({
      type: "context",
      oldNumber: line + 1000,
      newNumber: line,
      text: "",
    })),
  },
];
const at = (line: number, offsetTop: number, sectionPath: string | null = "a") => ({
  key: `RIGHT:${line}`,
  sectionPath,
  offsetTop,
});
const place = (over: Partial<CapturedContext>): CapturedContext => ({
  focusLine: null,
  focusedOffsetTop: null,
  focusedInView: false,
  focusedSectionPath: null,
  anchors: [],
  ...over,
});

describe("nearestLeft", () => {
  const seen = place({ anchors: [at(23, 70), at(24, 90)] });

  it("is the nearest line to the reader's, at its offset", () => {
    expect(nearestLeft(seen, "a", drawn(18, 19, 20, 74, 75))).toEqual(at(20, 70));
    const focused = place({
      focusLine: "RIGHT:60",
      focusedInView: true,
      focusedOffsetTop: 300,
      anchors: [at(23, 70, null)],
    });
    expect(nearestLeft(focused, "a", drawn(20, 74))).toEqual(at(74, 300, null));
  });

  it("is on the reader's own side, unless that side has no line", () => {
    const left = place({ anchors: [{ key: "LEFT:21", sectionPath: "a", offsetTop: 70 }] });
    expect(nearestLeft(left, "a", drawn(20, 30))?.key).toBe("LEFT:1020");
    const added = drawn(20, 30).map((hunk) => ({
      ...hunk,
      lines: hunk.lines.map((line) => ({ ...line, oldNumber: null })),
    }));
    expect(nearestLeft(left, "a", added)?.key).toBe("RIGHT:20");
  });

  it("is none while something the reader saw is still there", () => {
    expect(nearestLeft(seen, "a", drawn(20, 24, 74))).toBeNull();
    expect(nearestLeft(seen, "b", drawn(20))).toBeNull();
    expect(nearestLeft(seen, "a", [])).toBeNull();
    for (const more of [
      { anchors: [...seen.anchors, at(1, 300, "b")] },
      { nextSection: { path: "b", offsetTop: 90 } },
      { thread: { id: "T", sectionPath: "a", offsetTop: 40 } },
      { sectionOffsetTop: 0 },
      { anchors: [] },
    ]) {
      expect(nearestLeft({ ...seen, ...more }, "a", drawn(20))).toBeNull();
    }
  });
});
