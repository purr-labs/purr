import { describe, expect, it } from "vitest";

import { isIntralineStylePref } from "./intralineStyle.ts";

describe("isIntralineStylePref", () => {
  it("accepts the two valid prefs and rejects anything else", () => {
    expect(isIntralineStylePref("background")).toBe(true);
    expect(isIntralineStylePref("outline")).toBe(true);
    expect(isIntralineStylePref("default")).toBe(false);
    expect(isIntralineStylePref("")).toBe(false);
  });
});
