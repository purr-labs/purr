import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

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

// Deliberately runs the exact shipped, non-user-controlled snippet extracted
// from index.html above (not arbitrary/untrusted input) — see the file
// comment for why this is worth executing rather than reimplementing.
const runPrePaintSnippet = (): void => {
  // oxlint-disable-next-line typescript/no-implied-eval
  new Function(scriptBody())();
};

describe("index.html pre-paint snippet — data-color-vision", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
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
