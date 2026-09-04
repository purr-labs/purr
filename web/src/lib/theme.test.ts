import { describe, expect, it } from "vitest";

import { isThemePref, resolveEffectiveTheme } from "./theme.ts";

describe("isThemePref", () => {
  it("accepts the three valid prefs and rejects anything else", () => {
    expect(isThemePref("light")).toBe(true);
    expect(isThemePref("dark")).toBe(true);
    expect(isThemePref("system")).toBe(true);
    expect(isThemePref("auto")).toBe(false);
    expect(isThemePref("")).toBe(false);
  });
});

describe("resolveEffectiveTheme", () => {
  it("pins light/dark regardless of the system preference", () => {
    expect(resolveEffectiveTheme("light", true)).toBe("light");
    expect(resolveEffectiveTheme("dark", false)).toBe("dark");
  });

  it("defers to the system preference for system", () => {
    expect(resolveEffectiveTheme("system", true)).toBe("dark");
    expect(resolveEffectiveTheme("system", false)).toBe("light");
  });
});
