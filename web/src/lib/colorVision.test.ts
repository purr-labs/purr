import { describe, expect, it } from "vitest";

import { isColorVisionPref } from "./colorVision.ts";

describe("isColorVisionPref", () => {
  it("accepts the two valid prefs and rejects anything else", () => {
    expect(isColorVisionPref("default")).toBe(true);
    expect(isColorVisionPref("colorblind")).toBe(true);
    expect(isColorVisionPref("system")).toBe(false);
    expect(isColorVisionPref("")).toBe(false);
  });
});
