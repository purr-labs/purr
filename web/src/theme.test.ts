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
    // The append-spy test below (`vi.spyOn(document.head, "append")`)
    // never restores it manually — without this, the mocked
    // implementation (and its closed-over `seenAtAppendTime` from that
    // one test) would leak into every test that runs after it in this
    // file, since `document` is shared jsdom state, not per-test.
    vi.restoreAllMocks();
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

  // Regression coverage for a real bug: a hljs `<link>`'s `.disabled` IDL
  // attribute can read back `true` while the effect never actually applies
  // (its `CSSStyleSheet.disabled` stays `false`) if `.disabled` is only set
  // AFTER the link is connected — confirmed live as dark hljs colors
  // rendering over the light theme. The fix sets `.disabled` before append
  // AND resyncs on `load`; these two tests pin each half so the ordering
  // can't silently regress.
  it("sets each injected link's disabled state before appending it, not after", () => {
    stubMatchMedia(false);
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    const seenAtAppendTime: boolean[] = [];
    const originalAppend = document.head.append.bind(document.head);
    vi.spyOn(document.head, "append").mockImplementation((...nodes) => {
      for (const node of nodes) {
        if (node instanceof HTMLLinkElement) seenAtAppendTime.push(node.disabled);
      }
      originalAppend(...nodes);
    });

    initTheme();

    // Injected in light-then-dark order (see initTheme); pref is "dark", so
    // the light link must already read disabled=true and the dark link
    // disabled=false AT THE MOMENT `append` is called — not after.
    expect(seenAtAppendTime).toEqual([true, false]);
  });

  it("re-syncs a link's disabled state on load, correcting drift from the live theme", () => {
    stubMatchMedia(false);
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    initTheme();
    // `?url` imports resolve to an empty string in this test environment,
    // so hrefs can't tell light/dark apart — injection order can (light
    // first, then dark; see initTheme).
    const [lightLink, darkLink] = [
      ...document.head.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]"),
    ];
    if (!lightLink || !darkLink) throw new Error("expected both hljs links to be injected");
    expect(darkLink.disabled).toBe(true);

    // Simulate exactly the observed drift: the link's own disabled flag
    // ends up wrong relative to the live theme (whatever internal race
    // caused the bug). A `load` event must correct it back regardless of
    // how it drifted.
    darkLink.disabled = false;
    darkLink.dispatchEvent(new Event("load"));
    expect(darkLink.disabled).toBe(true);

    lightLink.disabled = true;
    lightLink.dispatchEvent(new Event("load"));
    expect(lightLink.disabled).toBe(false);
  });
});
