import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { stubMatchMedia } from "./test/fixtures.tsx";
import {
  DARK_THEME_STORAGE_KEY,
  initTheme,
  LIGHT_THEME_STORAGE_KEY,
  setDarkFamily,
  setLightFamily,
  setThemePref,
  THEME_STORAGE_KEY,
  useTheme,
} from "./theme.ts";

describe("theme", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-theme-family");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("resolves the stored pref against the system preference and applies data-theme", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "system");
    stubMatchMedia(true);
    initTheme();
    expect(useTheme.getState()).toMatchObject({ pref: "system", effective: "dark" });
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("setThemePref persists the choice and reapplies data-theme", () => {
    stubMatchMedia(false);
    initTheme();
    setThemePref("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(useTheme.getState().effective).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("live-updates when the OS theme changes while pref is system", () => {
    const media = stubMatchMedia(false);
    localStorage.setItem(THEME_STORAGE_KEY, "system");
    initTheme();
    expect(document.documentElement.dataset.theme).toBe("light");

    media.fire(true);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(useTheme.getState().effective).toBe("dark");
  });

  it("ignores OS theme changes when pinned to light or dark", () => {
    const media = stubMatchMedia(false);
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    initTheme();
    media.fire(true);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(useTheme.getState().effective).toBe("light");
  });

  describe("theme families", () => {
    it("defaults to the two GitHub families and applies the one matching the effective mode", () => {
      stubMatchMedia(false); // light
      initTheme();
      expect(useTheme.getState()).toMatchObject({
        lightFamily: "github-light",
        darkFamily: "github-dark",
      });
      expect(document.documentElement.dataset.themeFamily).toBe("github-light");
    });

    it("reads stored family picks from the localStorage mirror and applies the light one in light mode", () => {
      stubMatchMedia(false); // light
      localStorage.setItem(LIGHT_THEME_STORAGE_KEY, "frost");
      localStorage.setItem(DARK_THEME_STORAGE_KEY, "nord");
      initTheme();
      expect(useTheme.getState()).toMatchObject({ lightFamily: "frost", darkFamily: "nord" });
      expect(document.documentElement.dataset.themeFamily).toBe("frost");
    });

    it("setLightFamily/setDarkFamily persist, mirror, and update the store", () => {
      stubMatchMedia(false); // light, so the light pick is the one applied
      initTheme();

      setLightFamily("paper");
      expect(localStorage.getItem(LIGHT_THEME_STORAGE_KEY)).toBe("paper");
      expect(useTheme.getState().lightFamily).toBe("paper");
      expect(document.documentElement.dataset.themeFamily).toBe("paper");

      setDarkFamily("nord");
      expect(localStorage.getItem(DARK_THEME_STORAGE_KEY)).toBe("nord");
      expect(useTheme.getState().darkFamily).toBe("nord");
      // Still light-effective, so data-theme-family is unaffected by the dark pick.
      expect(document.documentElement.dataset.themeFamily).toBe("paper");
    });

    it("a mode flip (setThemePref) swaps data-theme-family to the other mode's pick", () => {
      stubMatchMedia(false); // light
      initTheme();
      setLightFamily("paper");
      setDarkFamily("nord");
      expect(document.documentElement.dataset.themeFamily).toBe("paper");

      setThemePref("dark");
      expect(document.documentElement.dataset.themeFamily).toBe("nord");

      setThemePref("light");
      expect(document.documentElement.dataset.themeFamily).toBe("paper");
    });

    it("a mode flip via the OS (pref system) swaps data-theme-family too", () => {
      const media = stubMatchMedia(false); // light
      localStorage.setItem(THEME_STORAGE_KEY, "system");
      initTheme();
      setLightFamily("paper");
      setDarkFamily("nord");
      expect(document.documentElement.dataset.themeFamily).toBe("paper");

      media.fire(true); // OS switches to dark
      expect(document.documentElement.dataset.themeFamily).toBe("nord");

      media.fire(false); // back to light
      expect(document.documentElement.dataset.themeFamily).toBe("paper");
    });

    it("falls back to the default family when the stored id is unknown/garbage", () => {
      stubMatchMedia(false); // light
      localStorage.setItem(LIGHT_THEME_STORAGE_KEY, "not-a-real-family");
      localStorage.setItem(DARK_THEME_STORAGE_KEY, "also-garbage");
      initTheme();
      expect(useTheme.getState()).toMatchObject({
        lightFamily: "github-light",
        darkFamily: "github-dark",
      });
      expect(document.documentElement.dataset.themeFamily).toBe("github-light");
    });
  });
});
