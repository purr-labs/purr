import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initTheme, setThemePref, THEME_STORAGE_KEY, useTheme } from "./theme.ts";

/** A minimal MediaQueryList stand-in — jsdom does not implement matchMedia. */
class FakeMediaQueryList {
  matches: boolean;
  private readonly listeners: Array<(event: { matches: boolean }) => void> = [];

  constructor(matches: boolean) {
    this.matches = matches;
  }

  addEventListener(_type: string, listener: (event: { matches: boolean }) => void): void {
    this.listeners.push(listener);
  }

  removeEventListener(): void {
    // unused by theme.ts, present to satisfy the MediaQueryList shape
  }

  fire(matches: boolean): void {
    this.matches = matches;
    for (const listener of this.listeners) listener({ matches });
  }
}

const stubMatchMedia = (prefersDark: boolean): FakeMediaQueryList => {
  const media = new FakeMediaQueryList(prefersDark);
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => media),
  );
  return media;
};

describe("theme", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    for (const link of document.head.querySelectorAll("link[rel=stylesheet]")) link.remove();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("resolves the stored pref against the system preference and applies data-theme", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "system");
    stubMatchMedia(true);
    initTheme();
    expect(useTheme.getState()).toEqual({ pref: "system", effective: "dark" });
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("injects both hljs stylesheets and disables all but the effective one", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    stubMatchMedia(true);
    initTheme();
    const links = [...document.head.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]")];
    expect(links).toHaveLength(2);
    expect(links.filter((link) => !link.disabled)).toHaveLength(1);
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
});
