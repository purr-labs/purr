import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

// Reads the raw stylesheet rather than importing it (vitest doesn't process
// CSS) — just enough to assert the intraline emphasis tokens exist in BOTH
// the light (`:root`) and dark (`:root[data-theme="dark"]`) blocks, and that
// `.intraline` actually consumes them.
const css = readFileSync(join(dirname(__filename), "styles.css"), "utf-8");

/**
 * Extracts one selector's rule BODY (between its `{` and matching `}`) by
 * regex instead of `indexOf` bracketing — `indexOf(":root {")` paired with
 * `indexOf("*")` (the next rule happened to start with a universal
 * selector) or `indexOf("}", ...)` (the first `}` after the selector,
 * assuming no other block sits in between) both silently break if the
 * stylesheet is reordered or a new rule is inserted between the two
 * anchors. Anchoring directly on the selector text and capturing up to its
 * own closing brace has no such positional dependency; it does assume
 * neither block below has any NESTED `{`/`}` of its own, which holds here —
 * both are flat custom-property declarations.
 */
const ruleBody = (selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`stylesheet has no rule for selector: ${selector}`);
  return match[1] ?? "";
};

/** Reads another source file (relative to this test file) as raw text — used
 * by the source-scan tests below, which pin that a glyph/text cue still
 * accompanies a --green/--red consumer (not this stylesheet's business, but
 * colocated with the color-vision CSS tests they complement). */
const read = (relPath: string): string => readFileSync(join(dirname(__filename), relPath), "utf-8");

const rootBlock = ruleBody(":root");
const darkBlock = ruleBody(':root[data-theme="dark"]');

describe("intraline emphasis theme tokens", () => {
  it("defines --add-emph and --del-emph in the light theme block", () => {
    expect(rootBlock).toContain("--add-emph:");
    expect(rootBlock).toContain("--del-emph:");
  });

  it("defines --add-emph and --del-emph in the dark theme block", () => {
    expect(darkBlock).toContain("--add-emph:");
    expect(darkBlock).toContain("--del-emph:");
  });

  it("gives the two themes different emphasis colors (not just copy-pasted)", () => {
    const lightAdd = /--add-emph:\s*([^;]+);/.exec(rootBlock)?.[1];
    const darkAdd = /--add-emph:\s*([^;]+);/.exec(darkBlock)?.[1];
    expect(lightAdd).toBeTruthy();
    expect(darkAdd).toBeTruthy();
    expect(lightAdd).not.toBe(darkAdd);
  });

  it("styles .intraline marks using the emphasis vars, scoped to add/del context", () => {
    expect(css).toMatch(/mark\.intraline\s*{/);
    expect(css).toContain("var(--add-emph)");
    expect(css).toContain("var(--del-emph)");
  });
});

// The header redesign (feature: header-v2): title/path shrink with an
// ellipsis, the action-button groups never do, and the theme switcher moved
// into row 1's settings slot beside the title. These pin the CSS, not the
// component markup — `Header.test.tsx`/`ContentHead.test.tsx` cover behavior.
describe("header-v2 layout", () => {
  it("shrinks the PR title with an ellipsis on one line, not a wrap", () => {
    const title = ruleBody(".pr-title");
    expect(title).toMatch(/text-overflow:\s*ellipsis/);
    expect(title).toMatch(/white-space:\s*nowrap/);
    expect(title).toMatch(/min-width:\s*0/);
  });

  it("keeps row 1 (status chip + title + settings slot) on a single line", () => {
    expect(ruleBody(".topbar-identity")).toMatch(/flex-wrap:\s*nowrap/);
  });

  it("never shrinks the icon-button group, so a long title yields before a button does", () => {
    expect(ruleBody(".btn-icon-btn")).toMatch(/flex:\s*none/);
  });

  it("pins the row-1 settings slot's no-shrink guarantee to the slot itself, not a child class", () => {
    expect(ruleBody(".header-settings-slot")).toMatch(/flex:\s*none/);
  });

  it("shrinks the content-head path with an ellipsis", () => {
    const path = ruleBody(".content-path");
    expect(path).toMatch(/text-overflow:\s*ellipsis/);
    expect(path).toMatch(/white-space:\s*nowrap/);
    expect(path).toMatch(/min-width:\s*0/);
  });

  // Regression pin for the document-level horizontal-scroll bug: an earlier
  // `.content-path-row { min-width: 0 }` let the path collapse to literal
  // zero width whenever `.content-actions` (then pinned `flex: none` at its
  // unwrapped ~824px content width) didn't fit either — confirmed live at
  // 760-780px, `document.body.scrollWidth` ran ~416px past `innerWidth`,
  // dragging the sidebar and header off-screen too. The fix has two parts:
  // the path row gets a real floor instead of zero, and the actions group
  // wraps its own children (same convention `.topbar-actions` already
  // uses) instead of insisting on its full unwrapped width.
  it("never lets the content-head path collapse to zero width or the actions force an overflow", () => {
    const pathRow = ruleBody(".content-path-row");
    expect(pathRow).toMatch(/min-width:\s*(?!0)\S/);
    const actions = ruleBody(".content-actions");
    expect(actions).toMatch(/flex-wrap:\s*wrap/);
    expect(actions).not.toMatch(/flex:\s*none/);
  });
});

/** Hex -> hue in degrees (0-360), the only HSL component that matters here:
 * red and green sit close in LIGHTNESS in this palette (that's exactly why
 * deuteranopes/protanopes struggle with them), so lightness/saturation
 * can't tell "recolored" from "not" — hue is the thing that has to move. */
const hue = (hex: string): number => {
  const n = Number.parseInt(hex.replace("#", ""), 16);
  const r = ((n >> 16) & 0xff) / 255;
  const g = ((n >> 8) & 0xff) / 255;
  const b = (n & 0xff) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta === 0) return 0;
  let h: number;
  if (max === r) h = ((g - b) / delta) % 6;
  else if (max === g) h = (b - r) / delta + 2;
  else h = (r - g) / delta + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
};

const hueDistance = (a: number, b: number): number => {
  const diff = Math.abs(a - b) % 360;
  return Math.min(diff, 360 - diff);
};

const readVar = (block: string, name: string): string => {
  const match = new RegExp(`${name}:\\s*([^;]+);`).exec(block);
  if (!match?.[1]) throw new Error(`no ${name} in block`);
  return match[1].trim();
};

const colorVisionBlock = ruleBody(':root[data-color-vision="colorblind"]');
const colorVisionDarkBlock = ruleBody(':root[data-theme="dark"][data-color-vision="colorblind"]');

/**
 * WCAG relative luminance (the sRGB -> linear -> weighted-sum formula from
 * the spec, https://www.w3.org/TR/WCAG21/#dfn-relative-luminance) and
 * contrast ratio. There was no such utility anywhere in the tree before
 * this — every prior "checked against WCAG AA" claim for this palette
 * (this file's own colorblind work included) was eyeballed/computed by
 * hand and never actually pinned by a test, which is exactly how the
 * `mark.intraline` gap went unnoticed: hue-distance tests (above) only
 * ever prove two colors differ, never that either one is legible against
 * its background.
 */
/** sRGB channel (0-255) -> linear-light value, the WCAG gamma-correction step. */
const linearChannel = (value: number): number => {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

const relativeLuminance = (hex: string): number => {
  const n = Number.parseInt(hex.replace("#", ""), 16);
  const r = linearChannel((n >> 16) & 0xff);
  const g = linearChannel((n >> 8) & 0xff);
  const b = linearChannel(n & 0xff);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrastRatio = (hexA: string, hexB: string): number => {
  const a = relativeLuminance(hexA);
  const b = relativeLuminance(hexB);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
};

const WCAG_AA_TEXT = 4.5;

/**
 * The four resolved palettes the app actually ships: `theme` supplies the
 * chrome tokens color-vision never overrides (`--bg-sunken`, `--text`);
 * `vision` supplies the ones it does (`--green`/`--red`/`--add-*`/
 * `--del-*`) — for the two default combos these are the same block, since
 * nothing is overridden.
 */
const palettes = [
  { name: "light / default", theme: rootBlock, vision: rootBlock },
  { name: "light / colorblind", theme: rootBlock, vision: colorVisionBlock },
  { name: "dark / default", theme: darkBlock, vision: darkBlock },
  { name: "dark / colorblind", theme: darkBlock, vision: colorVisionDarkBlock },
];

describe("WCAG AA contrast — real luminance, not hue distance", () => {
  it.each(palettes)(
    "$name: chip text (--green/--red) on --bg-sunken clears 4.5:1",
    ({ theme, vision }) => {
      const bgSunken = readVar(theme, "--bg-sunken");
      expect(contrastRatio(readVar(vision, "--green"), bgSunken)).toBeGreaterThanOrEqual(
        WCAG_AA_TEXT,
      );
      expect(contrastRatio(readVar(vision, "--red"), bgSunken)).toBeGreaterThanOrEqual(
        WCAG_AA_TEXT,
      );
    },
  );

  it.each(palettes)(
    "$name: --text on --add-emph/--del-emph/--add-bg/--del-bg clears 4.5:1",
    ({ theme, vision }) => {
      const text = readVar(theme, "--text");
      for (const token of ["--add-emph", "--del-emph", "--add-bg", "--del-bg"]) {
        const ratio = contrastRatio(text, readVar(vision, token));
        expect(ratio).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
      }
    },
  );
});

describe("color-vision (colorblind palette) overrides", () => {
  it("defines the diff + sign tokens in both the light and dark colorblind blocks", () => {
    for (const block of [colorVisionBlock, colorVisionDarkBlock]) {
      for (const token of [
        "--add-bg",
        "--add-gutter",
        "--add-emph",
        "--del-bg",
        "--del-gutter",
        "--del-emph",
        "--green",
        "--red",
      ]) {
        expect(block).toContain(`${token}:`);
      }
    }
  });

  it("recolors --green/--red away from red-vs-green, in both themes (an actual hue swap, not a lightness tweak)", () => {
    for (const [defaultBlock, cbBlock] of [
      [rootBlock, colorVisionBlock],
      [darkBlock, colorVisionDarkBlock],
    ] as const) {
      const defaultGreenHue = hue(readVar(defaultBlock, "--green"));
      const defaultRedHue = hue(readVar(defaultBlock, "--red"));
      const cbGreenHue = hue(readVar(cbBlock, "--green"));
      const cbRedHue = hue(readVar(cbBlock, "--red"));
      // Both hues must have genuinely moved (not a copy-paste / lightness-only
      // tweak) — green (~130°) shifts all the way to blue (~210°), a big
      // jump; red sits near the 0°/360° seam already, so orange (~30°) is a
      // smaller-looking wraparound distance even though it's a real, deliberate
      // hue change (red and orange were never the confusable pair — red and
      // GREEN are).
      expect(hueDistance(cbGreenHue, defaultGreenHue)).toBeGreaterThan(60);
      expect(hueDistance(cbRedHue, defaultRedHue)).toBeGreaterThan(20);
      // What actually matters for deuteranopia/protanopia: the colorblind
      // green (blue) and red (orange) must land far apart from EACH OTHER,
      // not just both drift to the same new hue.
      expect(hueDistance(cbGreenHue, cbRedHue)).toBeGreaterThan(90);
    }
  });

  it("keeps the add/del diff backgrounds distinguishable by hue, not just lightness, in colorblind mode", () => {
    for (const block of [colorVisionBlock, colorVisionDarkBlock]) {
      const addHue = hue(readVar(block, "--add-bg"));
      const delHue = hue(readVar(block, "--del-bg"));
      expect(hueDistance(addHue, delHue)).toBeGreaterThan(60);
    }
  });
});

// Every consumer of --green/--red carries a non-color cue too (a sign
// character, a checkmark/x glyph, or a text label) alongside the hue — so
// switching the hue (colorblind mode, above) never leaves a control
// distinguishable ONLY by color. Pinned here as a straight source scan: a
// future edit that strips one of these glyphs in favor of "the color says
// it" would silently regress accessibility for exactly the users this
// feature is for.
describe("red/green consumers keep a non-color (glyph/text) cue", () => {
  it("diff lines keep their leading +/− sign character (DiffPane.tsx)", () => {
    const diffPane = read("components/DiffPane.tsx");
    expect(diffPane).toMatch(/"\+"\s*:\s*line\.type === "del"\s*\?\s*"−"/);
  });

  it("the churn widget renders literal +/− text, not just colored numbers", () => {
    const churn = read("components/ChurnIndicator.tsx");
    expect(churn).toMatch(/[+＋]/);
  });

  it("the checks chip and reviewer glyphs use ✓/✗, not color alone", () => {
    expect(read("components/ChecksIndicator.tsx")).toContain("✓");
    expect(read("components/ChecksIndicator.tsx")).toContain("✗");
    expect(read("components/ReviewStatusPill.tsx")).toContain("✓");
    expect(read("components/ReviewStatusPill.tsx")).toContain("✗");
  });

  it("the PR status chip and file-status dot carry a text label/letter, not color alone", () => {
    const header = read("components/Header.tsx");
    expect(header).toMatch(/label:\s*"open"/);
    expect(header).toMatch(/label:\s*"closed"/);
    const filePane = read("components/FilePane.tsx");
    expect(filePane).toMatch(/statusLetter/);
  });
});

// The inbox queue is a scrolling column flexbox — flex children shrink by
// default, which squashed a long queue's cards into thin lines instead of
// scrolling. These pin the three declarations that make it scroll properly.
// #2: Write/Preview (left) and the formatting actions (right) share one
// toolbar row, split by `space-between` rather than stacked on two lines.
describe("markdown editor toolbar row", () => {
  const row = ruleBody(".md-editor-toolbar-row");

  it("lays the row out as a flex row split by space-between", () => {
    expect(row).toMatch(/display:\s*flex/);
    expect(row).toMatch(/justify-content:\s*space-between/);
  });

  // A ~220px split-diff column (nothing enforces a minimum column width) is
  // narrower than the Write/Preview group plus every formatting button on
  // one line — without wrap, that content doesn't shrink, it spills past
  // `.comment-card`'s border instead. Both this row AND the actions group
  // itself must wrap, since even the actions alone can outgrow a 220px card.
  it("wraps instead of overflowing a narrow card", () => {
    expect(row).toMatch(/flex-wrap:\s*wrap/);
    const actions = ruleBody(".md-editor-toolbar");
    expect(actions).toMatch(/flex-wrap:\s*wrap/);
  });
});

// #17: the help modal's key column wrapped mid-key ("⇧click a commit",
// "drag / ⇧click line numbers") at the old 380px/80px-column sizing.
describe("help modal sizing", () => {
  it("is wide enough for the longest key to sit on one line", () => {
    const help = ruleBody(".help");
    expect(help).toMatch(/width:\s*680px/);
  });

  it("sizes the key column to content and never wraps a key", () => {
    const help = ruleBody(".help");
    expect(help).toMatch(/grid-template-columns:\s*max-content/);
    const dt = ruleBody(".help dt");
    expect(dt).toMatch(/white-space:\s*nowrap/);
  });

  // NIT: each section's `<dl>` used to size its OWN `max-content` column
  // independently, so the description column's x-position jumped section to
  // section. `.help` now defines the two column tracks once; every section
  // and every `<dl>` opts into `subgrid` to share them instead.
  it("shares one key-column width across every section via subgrid", () => {
    const section = ruleBody(".help-section");
    expect(section).toMatch(/grid-template-columns:\s*subgrid/);
    const dl = ruleBody(".help dl");
    expect(dl).toMatch(/grid-template-columns:\s*subgrid/);
  });
});

describe("review-inbox queue scrolling", () => {
  const list = ruleBody(".inbox-list");

  it("lets the scrolling list shrink inside its flex parent", () => {
    expect(list).toMatch(/min-height:\s*0/);
    expect(list).toMatch(/overflow-y:\s*auto/);
  });

  it("keeps the scrollbar clear of the item borders", () => {
    expect(list).toMatch(/padding-right:\s*\d/);
    expect(list).toMatch(/scrollbar-gutter:\s*stable/);
  });

  it("stops the queue's children from shrinking", () => {
    expect(ruleBody(".inbox-item")).toMatch(/flex-shrink:\s*0/);
    expect(ruleBody(".inbox-file")).toMatch(/flex-shrink:\s*0/);
  });
});

// The side columns are fixed-width flex items either side of the dock, so the
// row they live in is the last line of defence against a page-level horizontal
// scrollbar (App.tsx's `columnBudget` is the first — it keeps the dock usable
// at every viewport that can hold both minimums).
describe("layout row clipping", () => {
  const layout = ruleBody(".layout");

  it("clips the layout row on the x axis", () => {
    expect(layout).toMatch(/overflow-x:\s*clip/);
  });

  it("uses `clip`, not `hidden` — `hidden` on one axis forces the other to auto", () => {
    expect(layout).not.toMatch(/overflow-x:\s*hidden/);
    expect(layout).not.toMatch(/overflow:\s*hidden/);
  });

  it("keeps the dock able to shrink below its content", () => {
    expect(ruleBody(".content")).toMatch(/min-width:\s*0/);
  });
});
