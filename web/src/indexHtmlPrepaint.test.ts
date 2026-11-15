import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_DARK_FAMILY, DEFAULT_LIGHT_FAMILY } from "./lib/themeFamilies.ts";
import { DARK_THEME_STORAGE_KEY, LIGHT_THEME_STORAGE_KEY } from "./theme.ts";

// index.html's inline pre-paint snippet sets `data-theme`/`data-color-vision`
// before any module loads, so there's no flash on first paint — theme.ts /
// colorVision.ts re-derive the exact same values once they load (a no-op in
// the common case). This test doesn't import index.html (it isn't a
// module); it reads the raw file, pulls out the <script> body, and actually
// RUNS it against jsdom's real `document`/`localStorage` — exercising the
// same code that ships, rather than a reimplementation of its logic that
// could silently drift from it.
const html = readFileSync(join(dirname(__filename), "..", "index.html"), "utf-8");

const scriptBody = (): string => {
  const match = /<script>([\s\S]*?)<\/script>/.exec(html);
  if (!match?.[1]) throw new Error("index.html has no inline <script> block");
  return match[1];
};

// Compiled once at module scope: the snippet text never changes between
// cases, only the localStorage/matchMedia state it reads.
// Deliberately runs the exact shipped, non-user-controlled snippet extracted
// from index.html above (not arbitrary/untrusted input) — see the file
// comment for why this is worth executing rather than reimplementing.
// oxlint-disable-next-line typescript/no-implied-eval
const compiledSnippet = new Function(scriptBody());

const runPrePaintSnippet = (): void => {
  compiledSnippet();
};

describe("index.html pre-paint snippet — data-color-vision", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-theme-family");
    document.documentElement.removeAttribute("data-color-vision");
  });

  it("defaults to 'default' when nothing is stored", () => {
    runPrePaintSnippet();
    expect(document.documentElement.getAttribute("data-color-vision")).toBe("default");
  });

  it("applies a stored 'colorblind' pref", () => {
    localStorage.setItem("purr.colorVision", "colorblind");
    runPrePaintSnippet();
    expect(document.documentElement.getAttribute("data-color-vision")).toBe("colorblind");
  });

  it("falls back to 'default' for a stored value that isn't a valid pref", () => {
    localStorage.setItem("purr.colorVision", "garbage");
    runPrePaintSnippet();
    expect(document.documentElement.getAttribute("data-color-vision")).toBe("default");
  });

  it("also still applies data-theme (the pre-existing snippet), unaffected by the addition", () => {
    localStorage.setItem("purr.theme", "dark");
    runPrePaintSnippet();
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  });
});

describe("index.html pre-paint snippet — data-intraline", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-theme-family");
    document.documentElement.removeAttribute("data-color-vision");
    document.documentElement.removeAttribute("data-intraline");
  });

  it("defaults to 'background' when nothing is stored", () => {
    runPrePaintSnippet();
    expect(document.documentElement.getAttribute("data-intraline")).toBe("background");
  });

  it("applies a stored 'outline' pref", () => {
    localStorage.setItem("purr.intralineStyle", "outline");
    runPrePaintSnippet();
    expect(document.documentElement.getAttribute("data-intraline")).toBe("outline");
  });

  it("falls back to 'background' for a stored value that isn't a valid pref", () => {
    localStorage.setItem("purr.intralineStyle", "garbage");
    runPrePaintSnippet();
    expect(document.documentElement.getAttribute("data-intraline")).toBe("background");
  });
});

describe("index.html pre-paint snippet — data-theme-family", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-theme-family");
    document.documentElement.removeAttribute("data-color-vision");
  });

  it("defaults to github-light when nothing is stored and the effective theme is light", () => {
    runPrePaintSnippet();
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(document.documentElement.getAttribute("data-theme-family")).toBe(DEFAULT_LIGHT_FAMILY);
  });

  it("defaults to github-dark when nothing is stored and the effective theme is dark", () => {
    localStorage.setItem("purr.theme", "dark");
    runPrePaintSnippet();
    expect(document.documentElement.getAttribute("data-theme-family")).toBe(DEFAULT_DARK_FAMILY);
  });

  it("applies the stored light family when the effective theme is light", () => {
    localStorage.setItem(LIGHT_THEME_STORAGE_KEY, "frost");
    localStorage.setItem(DARK_THEME_STORAGE_KEY, "nord");
    runPrePaintSnippet();
    expect(document.documentElement.getAttribute("data-theme-family")).toBe("frost");
  });

  it("applies the stored dark family when the effective theme is dark", () => {
    localStorage.setItem("purr.theme", "dark");
    localStorage.setItem(LIGHT_THEME_STORAGE_KEY, "frost");
    localStorage.setItem(DARK_THEME_STORAGE_KEY, "nord");
    runPrePaintSnippet();
    expect(document.documentElement.getAttribute("data-theme-family")).toBe("nord");
  });

  // No whitelist by design (§3.1): an unrecognized id is passed through as-is
  // rather than falling back, since it simply matches no CSS block.
  it("passes an unrecognized stored family id through unchanged, rather than falling back", () => {
    localStorage.setItem(LIGHT_THEME_STORAGE_KEY, "not-a-real-family");
    runPrePaintSnippet();
    expect(document.documentElement.getAttribute("data-theme-family")).toBe("not-a-real-family");
  });

  it("reads server-stamped data-stored-theme and data-stored-dark-theme on a fresh ephemeral port", () => {
    document.documentElement.setAttribute("data-stored-theme", "dark");
    document.documentElement.setAttribute("data-stored-dark-theme", "mocha");
    try {
      runPrePaintSnippet();
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
      expect(document.documentElement.getAttribute("data-theme-family")).toBe("mocha");
    } finally {
      document.documentElement.removeAttribute("data-stored-theme");
      document.documentElement.removeAttribute("data-stored-dark-theme");
    }
  });
});
