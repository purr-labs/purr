import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROLE_CLASSES } from "@purr/highlight";

import { DARK_FAMILIES, LIGHT_FAMILIES, type ThemeMode } from "./lib/themeFamilies.ts";

// Reads the split stylesheets rather than importing them (vitest doesn't process
// CSS). tokens.css + families.css are read and concatenated for token and
// contrast pin parsing (spec §3.8); all style files are concatenated in exact
// import order to verify whole-app rules and selectors.
const tokensCss = readFileSync(join(dirname(__filename), "styles", "tokens.css"), "utf-8");
const familiesCss = readFileSync(join(dirname(__filename), "styles", "families.css"), "utf-8");
const baseCss = readFileSync(join(dirname(__filename), "styles", "base.css"), "utf-8");
const tokensAndFamilies = tokensCss + familiesCss;

/** Every `.hl-*` role class rule in base.css that sets `color:`, paired with its
 * declared CSS color expression (`var(--...)` or `color-mix(in srgb, ...)`). */
const roleColorRules: { role: string; colorExpr: string }[] = (() => {
  const rules: { role: string; colorExpr: string }[] = [];
  const re = /^\.(hl-[\w-]+)\s*\{([^}]*)\}/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(baseCss))) {
    const [, role, body] = m;
    if (!role || !body) continue;
    const colorMatch = /\bcolor:\s*([^;]+);/.exec(body);
    if (colorMatch?.[1]) {
      rules.push({ role, colorExpr: colorMatch[1].trim() });
    }
  }
  return rules;
})();

const STYLES_ORDER = [
  "tokens.css",
  "families.css",
  "base.css",
  "controls.css",
  "toolbar.css",
  "sidebar.css",
  "content.css",
  "dock.css",
  "diff.css",
  "inspector.css",
  "conversation.css",
  "inbox.css",
  "notes.css",
  "merge.css",
  "editor.css",
  "search.css",
  "shell.css",
] as const;

const MODULE_FILES = [
  "components/Toolbar.module.css",
  "components/Sidebar.module.css",
  "components/JumpBar.module.css",
  "components/Inspector.module.css",
  "components/PrDetailsPopover.module.css",
];

const css = [
  ...STYLES_ORDER.map((file) => readFileSync(join(dirname(__filename), "styles", file), "utf-8")),
  ...MODULE_FILES.map((file) => readFileSync(join(dirname(__filename), file), "utf-8")),
].join("\n");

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
const ruleBody = (selector: string, source: string = css): string => {
  const escaped = selector
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\s+/g, "\\s+");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(source);
  if (!match) throw new Error(`stylesheet has no rule for selector: ${selector}`);
  return match[1] ?? "";
};

/** Reads another source file (relative to this test file) as raw text — used
 * by the source-scan tests below, which pin that a glyph/text cue still
 * accompanies a --green/--red consumer (not this stylesheet's business, but
 * colocated with the color-vision CSS tests they complement). */
const read = (relPath: string): string => readFileSync(join(dirname(__filename), relPath), "utf-8");

/**
 * Every declared value of a custom property, in source order — for pinning a
 * token by its VALUE rather than by its name (`toContain("--loading-gap:")`
 * survives any mutation of the number the token exists to hold, which defeats
 * the point of pinning it). Not anchored on `:root`: the stylesheet has
 * several such blocks, one per concern, each colocated with the rules that
 * read it, so anchoring would silently pick whichever came first.
 */
const tokenValues = (name: string): string[] =>
  [...css.matchAll(new RegExp(`${name}:\\s*([^;]+);`, "g"))].map((match) =>
    (match[1] ?? "").trim(),
  );

const rootBlock = ruleBody(':root,\n[data-theme="light"]', tokensAndFamilies);
const darkBlock = ruleBody('[data-theme="dark"]', tokensAndFamilies);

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

  it("styles .intraline marks using the emphasis vars in background mode and an inset box-shadow outline under [data-intraline='outline']", () => {
    const baseMark = ruleBody("mark.intraline");
    expect(baseMark).toMatch(/border-radius:\s*2px/);
    expect(baseMark).toMatch(/color:\s*inherit/);
    expect(css).toContain("var(--add-emph)");
    expect(css).toContain("var(--del-emph)");
    const outlineAdd = ruleBody(
      '[data-intraline="outline"] tr.add mark.intraline,\n[data-intraline="outline"] td.code.add mark.intraline',
    );
    expect(outlineAdd).toMatch(/background:\s*none/);
    expect(outlineAdd).toMatch(
      /box-shadow:\s*inset 0 0 0 1px color-mix\(in srgb, var\(--green\) 70%, var\(--bg\)\)/,
    );
    const outlineDel = ruleBody(
      '[data-intraline="outline"] tr.del mark.intraline,\n[data-intraline="outline"] td.code.del mark.intraline',
    );
    expect(outlineDel).toMatch(/background:\s*none/);
    expect(outlineDel).toMatch(
      /box-shadow:\s*inset 0 0 0 1px color-mix\(in srgb, var\(--red\) 70%, var\(--bg\)\)/,
    );
  });
});

// The header redesign (feature: header-v2): title/path shrink with an
// ellipsis, the action-button groups never do, and the theme switcher moved
// into row 1's settings slot beside the title. These pin the CSS, not the
// component markup — `Header.test.tsx`/`ContentHead.test.tsx` cover behavior.
describe("scope context banner", () => {
  it("lays out whole-pixel lines, so a rewrap above the diff moves it by whole pixels", () => {
    for (const selector of [".scope-context-banner", ".scope-context-banner button"]) {
      expect(ruleBody(selector)).toMatch(/line-height:\s*\d+px;/);
    }
  });
});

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

/** Hex ("#rrggbb") -> [r, g, b] channel bytes (0-255) — the one place that
 * decodes a hex string; `hue` and `relativeLuminance` below both build on
 * it instead of each parsing `Number.parseInt`/bit-shifts themselves. */
const hexToRgb = (hex: string): [number, number, number] => {
  const n = Number.parseInt(hex.replace("#", ""), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
};

/** Hex -> hue in degrees (0-360), the only HSL component that matters here:
 * red and green sit close in LIGHTNESS in this palette (that's exactly why
 * deuteranopes/protanopes struggle with them), so lightness/saturation
 * can't tell "recolored" from "not" — hue is the thing that has to move. */
const hue = (hex: string): number => {
  const [rByte, gByte, bByte] = hexToRgb(hex);
  const r = rByte / 255;
  const g = gByte / 255;
  const b = bByte / 255;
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

type Rgb = [number, number, number];

const relativeLuminance = (color: string | Rgb): number => {
  const [rByte, gByte, bByte] = typeof color === "string" ? hexToRgb(color) : color;
  const r = linearChannel(rByte);
  const g = linearChannel(gByte);
  const b = linearChannel(bByte);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrastRatio = (colorA: string | Rgb, colorB: string | Rgb): number => {
  const a = relativeLuminance(colorA);
  const b = relativeLuminance(colorB);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
};

const WCAG_AA_TEXT = 4.5;
const WCAG_AA_LARGE = 3.0;

// ---------------------------------------------------------------------------
// Theme-family cascade resolution (design doc §3.6): a family's resolved
// value for a token is the LAST of [mode-default block, family block (if
// not the default family), colorblind-mode block (if colorblind), a
// per-family colorblind override block (if colorblind and one exists for
// this family)] that declares it — mirroring the actual CSS cascade rather
// than re-deriving colors by hand. `color-mix(in srgb, var(--x) P%, var(
// --y))` is evaluated by resolving --x/--y from the SAME already-merged
// property map (every family declares --green/--red/--bg etc. as plain
// hex, never itself as a mix, so one non-recursive pass is enough) and
// blending linearly per channel, per §3.6.
// ---------------------------------------------------------------------------

type PropMap = Record<string, string>;

/** Parses a flat rule body's `--token: value;` declarations into a map. */
const parseProps = (block: string): PropMap => {
  const props: PropMap = {};
  const re = /(--[\w-]+):\s*([^;]+);/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block))) {
    const [, name, value] = m;
    if (name && value) props[name] = value.trim();
  }
  return props;
};

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

const mixChannel = (a: number, b: number, pct: number): number =>
  (pct / 100) * a + (1 - pct / 100) * b;

const channelToHex = (v: number): string =>
  Math.round(Math.min(255, Math.max(0, v)))
    .toString(16)
    .padStart(2, "0");

const rgbToHex = (r: number, g: number, b: number): string =>
  `#${channelToHex(r)}${channelToHex(g)}${channelToHex(b)}`;

/** Evaluates a CSS color expression (`#rrggbb`, `var(--token)`, or
 * `color-mix(in srgb, var(--x) P%, var(--y))`) against a merged property map. */
const resolveCssColor = (props: PropMap, expr: string): Rgb => {
  if (HEX_RE.test(expr)) return hexToRgb(expr);
  const varMatch = /^var\((--[\w-]+)\)$/.exec(expr);
  if (varMatch?.[1]) return resolveRgb(props, varMatch[1]);
  const mixMatch =
    /^color-mix\(in srgb,\s*var\((--[\w-]+)\)\s*(\d+(?:\.\d+)?)%,\s*var\((--[\w-]+)\)\)$/.exec(
      expr,
    );
  if (mixMatch) {
    const [, xName, pctStr, yName] = mixMatch;
    if (!xName || !pctStr || !yName) throw new Error(`unparseable color-mix: ${expr}`);
    const [xr, xg, xb] = resolveRgb(props, xName);
    const [yr, yg, yb] = resolveRgb(props, yName);
    const pct = Number.parseFloat(pctStr);
    return [mixChannel(xr, yr, pct), mixChannel(xg, yg, pct), mixChannel(xb, yb, pct)];
  }
  throw new Error(`unresolvable color expression: ${expr}`);
};

/** Resolves a token's sRGB channels (0-255, unrounded for `color-mix(in srgb, …)`
 * just as CSS Color 4 evaluates it) from a merged property map. */
const resolveRgb = (props: PropMap, name: string): Rgb => {
  const raw = props[name];
  if (!raw) throw new Error(`no ${name} in resolved palette`);
  return resolveCssColor(props, raw);
};

/** Resolves a token's final hex color from a merged property map, evaluating
 * a single-level `color-mix(in srgb, var(--x) P%, var(--y))` if present. */
const resolveToken = (props: PropMap, name: string): string => {
  const [r, g, b] = resolveRgb(props, name);
  return rgbToHex(r, g, b);
};

// ---- scan the stylesheet for every family / colorblind block ----

interface FamilyBlock {
  mode: ThemeMode;
  id: string;
  props: PropMap;
}

const isMode = (value: string): value is ThemeMode => value === "light" || value === "dark";

/** Scans the whole stylesheet for every rule matching `pattern`, which must
 * capture exactly (mode, id, body) in that order — the shape both the
 * family-block pattern and the per-family colorblind-override pattern
 * share (the latter just has one more literal attribute before its `{`). */
const scanBlocks = (pattern: RegExp, source: string = tokensAndFamilies): FamilyBlock[] => {
  const blocks: FamilyBlock[] = [];
  let m: RegExpExecArray | null;
  const re = new RegExp(pattern, "g");
  while ((m = re.exec(source))) {
    const [, mode, id, body] = m;
    if (!mode || !id || body === undefined || !isMode(mode)) continue;
    blocks.push({ mode, id, props: parseProps(body) });
  }
  return blocks;
};

// Family blocks: exactly `[data-theme="X"][data-theme-family="Y"] { ... }` —
// deliberately anchored so it does NOT also match the per-family colorblind
// override blocks below (those have a third attribute before the `{`). Every
// family — github-light/github-dark included, post-restructure — has one.
const familyBlocks = scanBlocks(
  /\[data-theme="(light|dark)"\]\[data-theme-family="([a-z-]+)"\]\s*\{([^}]*)\}/,
);

// Per-family colorblind overrides: `[data-theme="X"][data-theme-family="Y"]
// [data-color-vision="colorblind"] { ... }` — the family pair plus a third
// attribute, which is exactly what keeps them out of `familyBlocks` above.
const familyCbOverrides = scanBlocks(
  /\[data-theme="(light|dark)"\]\[data-theme-family="([a-z-]+)"\]\[data-color-vision="colorblind"\]\s*\{([^}]*)\}/,
);

// The light colorblind block matches the pre-paint edge case where
// data-theme was never set (see its own comment in styles.css) — same
// (0,2,0) specificity as `[data-theme="light"][data-color-vision=
// "colorblind"]` would have had, via `:not([data-theme="dark"])` instead.
const lightColorblindBlock = parseProps(
  ruleBody('[data-color-vision="colorblind"]:not([data-theme="dark"])', tokensAndFamilies),
);
const darkColorblindBlock = parseProps(
  ruleBody('[data-theme="dark"][data-color-vision="colorblind"]', tokensAndFamilies),
);
const rootProps = parseProps(rootBlock);
const darkProps = parseProps(darkBlock);

// The 13 shipped families (design doc §3.2) — imported from the same pure
// registry theme.ts/ThemePicker.tsx consume, rather than a hand-maintained
// copy, so this file can't drift from what TypeScript actually ships.
const allFamilies: { mode: ThemeMode; id: string }[] = [...LIGHT_FAMILIES, ...DARK_FAMILIES];

/** Builds a family's resolved property map for a given color-vision setting,
 * mirroring the CSS cascade: mode default, then the family's OWN block
 * (every family has one now, github-light/github-dark included), then the
 * mode's colorblind block, then that family's colorblind override (both
 * only when `vision === "colorblind"`). */
const resolvePalette = (
  family: { mode: ThemeMode; id: string },
  vision: "default" | "colorblind",
): PropMap => {
  // Dark mode's default block does not re-declare every token (e.g.
  // --accent-fg): both `:root` and `[data-theme="dark"]` target <html>, so
  // an un-overridden token simply keeps :root's value. Model that fallback
  // explicitly rather than only reading `[data-theme="dark"]`'s own props.
  const modeDefault = family.mode === "light" ? rootProps : { ...rootProps, ...darkProps };
  const familyBlock = familyBlocks.find((b) => b.mode === family.mode && b.id === family.id)?.props;
  if (!familyBlock) {
    throw new Error(`no CSS block found for family ${family.id} (${family.mode})`);
  }
  const merged: PropMap = { ...modeDefault, ...familyBlock };
  if (vision === "colorblind") {
    const cbBlock = family.mode === "light" ? lightColorblindBlock : darkColorblindBlock;
    Object.assign(merged, cbBlock);
    const cbOverride = familyCbOverrides.find(
      (b) => b.mode === family.mode && b.id === family.id,
    )?.props;
    if (cbOverride) Object.assign(merged, cbOverride);
  }
  return merged;
};

interface Palette {
  name: string;
  id: string;
  mode: ThemeMode;
  vision: "default" | "colorblind";
  props: PropMap;
}

const palettes: Palette[] = allFamilies.flatMap((family) =>
  (["default", "colorblind"] as const).map((vision) => ({
    name: `${family.id} / ${vision}`,
    id: family.id,
    mode: family.mode,
    vision,
    props: resolvePalette(family, vision),
  })),
);

describe("theme families: registry shape", () => {
  it("declares all 15 known family ids, unique", () => {
    expect(allFamilies).toHaveLength(15);
    expect(new Set(allFamilies.map((f) => f.id)).size).toBe(15);
  });

  it("every family — defaults included — has exactly one CSS block, mode-consistent", () => {
    for (const family of allFamilies) {
      const matches = familyBlocks.filter((b) => b.id === family.id);
      expect(matches, `family ${family.id} should appear exactly once`).toHaveLength(1);
      expect(matches[0]?.mode, `family ${family.id} should be ${family.mode}`).toBe(family.mode);
    }
  });

  it("declares the two colorblind blocks after every family block, so they win cascade ties", () => {
    const lastFamilyEnd = Math.max(
      ...allFamilies.map((f) => css.indexOf(`data-theme-family="${f.id}"`)),
    );
    const lightCbIndex = css.indexOf('[data-color-vision="colorblind"]:not([data-theme="dark"])');
    const darkCbIndex = css.indexOf('[data-theme="dark"][data-color-vision="colorblind"]');
    expect(lightCbIndex).toBeGreaterThan(lastFamilyEnd);
    expect(darkCbIndex).toBeGreaterThan(lastFamilyEnd);
  });

  it("every non-GitHub family block sets the 13 chrome tokens, --green-fg, and the 8 syntax hues, with no color-mix diff-tint derivation of its own", () => {
    const required = [
      "--bg",
      "--bg-sunken",
      "--bg-raised",
      "--border",
      "--border-muted",
      "--text",
      "--text-muted",
      "--accent",
      "--accent-fg",
      "--green",
      "--red",
      "--yellow",
      "--purple",
      "--green-fg",
      "--hl-keyword",
      "--hl-fn",
      "--hl-type",
      "--hl-attr",
      "--hl-string",
      "--hl-builtin",
      "--hl-comment",
      "--hl-tag",
    ];
    const nonGithub = familyBlocks.filter((b) => !b.id.startsWith("github-"));
    expect(nonGithub.length).toBeGreaterThan(0);
    for (const block of nonGithub) {
      for (const token of required) {
        expect(block.props, `${block.id} is missing ${token}`).toHaveProperty(token);
      }
      const nonEmphMixKeys = Object.entries(block.props)
        .filter(([k, v]) => k !== "--add-emph" && k !== "--del-emph" && v.includes("color-mix"))
        .map(([k]) => k);
      expect(
        nonEmphMixKeys,
        `${block.id} should only override --add-emph/--del-emph with color-mix, never re-derive line/gutter tints`,
      ).toEqual([]);
    }
  });

  it("the two github-* family blocks declare only fixed hex diff tints", () => {
    const ghLightBlock = familyBlocks.find((b) => b.id === "github-light");
    expect(ghLightBlock).toBeTruthy();
    expect(Object.keys(ghLightBlock?.props ?? {}).toSorted()).toEqual([
      "--add-bg",
      "--add-emph",
      "--add-gutter",
      "--del-bg",
      "--del-emph",
      "--del-gutter",
    ]);
    const ghDarkBlock = familyBlocks.find((b) => b.id === "github-dark");
    expect(ghDarkBlock).toBeTruthy();
    expect(Object.keys(ghDarkBlock?.props ?? {}).toSorted()).toEqual([
      "--add-bg",
      "--add-gutter",
      "--del-bg",
      "--del-gutter",
    ]);
    for (const block of [ghLightBlock, ghDarkBlock]) {
      for (const [key, value] of Object.entries(block?.props ?? {})) {
        expect(value, `${block?.id} ${key} should be a fixed hex`).toMatch(/^#[0-9a-fA-F]{6}$/);
      }
    }
  });
});

describe("mode-default blocks stay complete (fallback for an unknown/missing family id)", () => {
  const chromeAndSyntax = [
    "--bg",
    "--bg-sunken",
    "--bg-raised",
    "--border",
    "--border-muted",
    "--text",
    "--text-muted",
    "--accent",
    "--accent-fg",
    "--green",
    "--red",
    "--yellow",
    "--purple",
    "--green-fg",
    "--hl-keyword",
    "--hl-fn",
    "--hl-type",
    "--hl-attr",
    "--hl-string",
    "--hl-builtin",
    "--hl-comment",
    "--hl-tag",
  ];
  const tintTokens = [
    "--add-bg",
    "--add-gutter",
    "--add-emph",
    "--del-bg",
    "--del-gutter",
    "--del-emph",
  ];

  it.each([["light", () => rootBlock] as const, ["dark", () => darkBlock] as const])(
    "%s mode block declares the 13 chrome tokens, --green-fg, the 8 --hl-*, and derives all six diff tints",
    (_mode, getBlock) => {
      const block = getBlock();
      for (const token of chromeAndSyntax) {
        expect(block, `missing ${token}`).toContain(`${token}:`);
      }
      for (const token of tintTokens) {
        expect(block, `${token} should be a color-mix derivation`).toMatch(
          new RegExp(`${token}:\\s*color-mix\\(`),
        );
      }
    },
  );
});

// The PR tab tooltip's at-a-glance card (tab-tooltip-card layer): the
// the card's own title-clamp/line-ellipsis rules.
describe("tab-tooltip-card layout", () => {
  it("clamps the title to two lines instead of wrapping the whole card", () => {
    const title = ruleBody(".pr-tab-card-title");
    expect(title).toMatch(/-webkit-line-clamp:\s*2/);
  });

  it("ellipsizes every other line instead of wrapping or scrolling", () => {
    const line = ruleBody(".pr-tab-card-line");
    expect(line).toMatch(/white-space:\s*nowrap/);
    expect(line).toMatch(/text-overflow:\s*ellipsis/);
  });

  // The stale-verdict span carries `.reviewer-pill-stale` for its dashed
  // border STYLE/COLOR (by design — that class never sets a width, since
  // the header's own pill gets its 1px from `.chip`), but this span has no
  // `.chip` — without an explicit width it rendered a browser-default
  // ("medium", ~3px) dashed box instead of the header's crisp 1px one.
  it("pins the stale-verdict span to a crisp 1px border, not the browser's unset-width default", () => {
    expect(ruleBody(".pr-tab-card-verdict")).toMatch(/border-width:\s*1px/);
  });
});

describe("session row and dropdown styles", () => {
  it("keeps the ref in the mono face, and never lets it shrink", () => {
    const refRule = ruleBody(".pr-tab-ref");
    expect(refRule).toMatch(/font-family:\s*var\(--mono\)/);
    expect(refRule).toMatch(/flex:\s*none/);
  });

  it("clips capsule content to the capsule pill", () => {
    expect(ruleBody(".tb-capsule")).toMatch(/overflow:\s*hidden/);
  });

  it("styles the sessions trigger unread pill badge", () => {
    const pill = ruleBody(".tb-sessions-trigger .pill");
    expect(pill).toMatch(/position:\s*absolute/);
  });
});

describe("WCAG AA/AA-large contrast — every family x color-vision pair", () => {
  // github-dark's --accent-fg/--green-fg are the two shipped-default pixels
  // this PR must NOT recolor (see the block comment in styles.css next to
  // [data-theme="dark"]'s --green-fg): white was already the hard-coded
  // `.btn-toggle`/`.btn-primary` text color before this feature existed, at
  // a MEASURED ~3.10:1 and ~2.54:1 respectively (white on #4493f8, white on
  // #3fb950) — floors just above those measurements, not round numbers
  // picked to make the exemption look tighter than it is. Every OTHER
  // family gets the full 4.5:1 pin. The exemption applies to both
  // color-vision variants explicitly (not just "default"): colorblind mode
  // only ever recolors --green/--red, never --accent-fg/--green-fg
  // themselves, so github-dark's colorblind palette inherits the exact same
  // two pixels and needs the exact same floor.
  const accentFgMin = (id: string) => (id === "github-dark" ? 3.0 : WCAG_AA_TEXT);
  const greenFgMin = (id: string) => (id === "github-dark" ? 2.5 : WCAG_AA_TEXT);

  it.each(palettes)("$name: --green/--red on --bg-sunken clears 4.5:1", ({ props }) => {
    const bgSunken = resolveToken(props, "--bg-sunken");
    expect(contrastRatio(resolveToken(props, "--green"), bgSunken)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT,
    );
    expect(contrastRatio(resolveToken(props, "--red"), bgSunken)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT,
    );
  });

  it.each(palettes)(
    "$name: --text on --add-bg/--del-bg/--add-emph/--del-emph/--bg/--bg-sunken/--bg-raised clears 4.5:1",
    ({ props }) => {
      const text = resolveToken(props, "--text");
      for (const token of [
        "--add-bg",
        "--del-bg",
        "--add-emph",
        "--del-emph",
        "--bg",
        "--bg-sunken",
        "--bg-raised",
      ]) {
        const ratio = contrastRatio(text, resolveToken(props, token));
        expect(ratio, `--text on ${token}`).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
      }
    },
  );

  it.each(palettes)("$name: --text-muted on --bg/--bg-sunken clears 4.5:1", ({ props }) => {
    const textMuted = resolveToken(props, "--text-muted");
    for (const token of ["--bg", "--bg-sunken"]) {
      const ratio = contrastRatio(textMuted, resolveToken(props, token));
      expect(ratio, `--text-muted on ${token}`).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
    }
  });

  // The PR tab tooltip's at-a-glance card (tab-tooltip-card layer) uses only
  // existing tokens (`--bg-raised`, `--text`, `--text-muted`, `--green`,
  // `--red`) — no new colors of its own — but it is the first consumer to
  // put `--text-muted`/`--green`/`--red` on `--bg-raised` specifically (the
  // shared `.tooltip` background every rich tooltip already uses); this
  // extends the contrast suite to that pairing rather than assuming it's
  // covered by the `--bg`/`--bg-sunken` checks above. (`--text` on
  // `--bg-raised` is already pinned by the `--text on …` case above; the
  // three below are the ones this card newly depends on, now across all 13
  // families × 2 color-vision settings rather than the original 4 palettes.)
  it.each(palettes)("$name: card text on --bg-raised clears 4.5:1", ({ props }) => {
    const bgRaised = resolveToken(props, "--bg-raised");
    for (const token of ["--text-muted", "--green", "--red"]) {
      const ratio = contrastRatio(resolveToken(props, token), bgRaised);
      expect(ratio, `${token} on --bg-raised`).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
    }
  });

  // A reviewed line's ✓ (`td.num[data-reviewed]::before`) is `--text` drawn
  // over the gutter's add/del tint. It is a symbol, not text, so its floor is
  // WCAG 1.4.11's 3:1 for graphical objects; `--text` is already each
  // palette's strongest ink, and the lowest measured pair (dawn/colorblind
  // --add-gutter) sits at ~4.18:1.
  it.each(palettes)(
    "$name: the reviewed ✓ (--text) on --add-gutter/--del-gutter clears 3:1",
    ({ props }) => {
      const text = resolveToken(props, "--text");
      for (const token of ["--add-gutter", "--del-gutter"]) {
        const ratio = contrastRatio(text, resolveToken(props, token));
        expect(ratio, `--text on ${token}`).toBeGreaterThanOrEqual(WCAG_AA_LARGE);
      }
    },
  );

  // The merge box's status strip colors its headline by tone
  // (`.merge-strip-success/-warning/-blocked/-neutral`) on top of the box's
  // `--bg-raised`. Resolution goes through the same cascade as every other
  // pin here, so `--green`/`--red` are already the color-vision-corrected
  // values for this palette and `--yellow`/`--text-muted` the family's own —
  // no hand-split of "theme" vs "vision" blocks needed any more.
  it.each(palettes)(
    "$name: every merge-strip tone's headline clears 4.5:1 on --bg-raised",
    ({ props }) => {
      const raised = resolveToken(props, "--bg-raised");
      for (const token of ["--green", "--red", "--yellow", "--text-muted"]) {
        expect(
          contrastRatio(resolveToken(props, token), raised),
          `${token} on --bg-raised`,
        ).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
      }
    },
  );

  it.each(palettes)("$name: --accent-fg on --accent clears its threshold", ({ id, props }) => {
    const ratio = contrastRatio(
      resolveToken(props, "--accent-fg"),
      resolveToken(props, "--accent"),
    );
    expect(ratio).toBeGreaterThanOrEqual(accentFgMin(id));
  });

  it.each(palettes)(
    "$name: focused selection secondary text (82% --accent-fg on --accent) clears 3:1 (large) threshold",
    ({ id, props }) => {
      const accent = resolveToken(props, "--accent");
      const accentFg = resolveToken(props, "--accent-fg");
      const [fgR, fgG, fgB] = hexToRgb(accentFg);
      const [bgR, bgG, bgB] = hexToRgb(accent);
      const mixed = rgbToHex(
        mixChannel(fgR, bgR, 82),
        mixChannel(fgG, bgG, 82),
        mixChannel(fgB, bgB, 82),
      );
      const ratio = contrastRatio(mixed, accent);
      expect(ratio).toBeGreaterThanOrEqual(id === "github-dark" ? 2.5 : WCAG_AA_LARGE);
    },
  );

  it.each(palettes)("$name: --green-fg on --green clears its threshold", ({ id, props }) => {
    const ratio = contrastRatio(resolveToken(props, "--green-fg"), resolveToken(props, "--green"));
    expect(ratio).toBeGreaterThanOrEqual(greenFgMin(id));
  });

  it.each(palettes)("$name: --primary-fg on --primary clears its threshold", ({ id, props }) => {
    const ratio = contrastRatio(
      resolveToken(props, "--primary-fg"),
      resolveToken(props, "--primary"),
    );
    expect(ratio).toBeGreaterThanOrEqual(id === "github-dark" ? 2.5 : WCAG_AA_TEXT);
  });

  it.each(palettes)("$name: separates --hl-fn and --hl-type into distinct hues", ({ props }) => {
    expect(resolveToken(props, "--hl-fn").toLowerCase()).not.toBe(
      resolveToken(props, "--hl-type").toLowerCase(),
    );
  });

  it("purr-light and purr-dark pin explicit diff washes and >= 55deg hue separation between --hl-fn, --hl-type, and --hl-attr", () => {
    for (const id of ["purr-light", "purr-dark"]) {
      const block = familyBlocks.find((b) => b.id === id);
      expect(block).toBeTruthy();
      for (const tint of [
        "--add-bg",
        "--add-gutter",
        "--add-emph",
        "--del-bg",
        "--del-gutter",
        "--del-emph",
      ]) {
        expect(block?.props[tint], `${id} ${tint}`).toMatch(/^#[0-9a-fA-F]{6}$/);
      }
      const pal = palettes.find((p) => p.id === id && p.vision === "default")!;
      const fnHex = resolveToken(pal.props, "--hl-fn");
      const typeHex = resolveToken(pal.props, "--hl-type");
      const builtinHex = resolveToken(pal.props, "--hl-builtin");
      const attrHex = resolveToken(pal.props, "--hl-attr");
      expect(
        hueDistance(hue(fnHex), hue(attrHex)),
        `${id} fn vs attr hue separation`,
      ).toBeGreaterThanOrEqual(55);
      expect(
        hueDistance(hue(fnHex), hue(typeHex)),
        `${id} fn vs type hue separation`,
      ).toBeGreaterThanOrEqual(55);
      expect(
        hueDistance(hue(typeHex), hue(attrHex)),
        `${id} type vs attr hue separation`,
      ).toBeGreaterThanOrEqual(55);
      expect(
        hueDistance(hue(typeHex), hue(builtinHex)),
        `${id} type vs builtin hue separation`,
      ).toBeGreaterThanOrEqual(24);
      expect(resolveToken(pal.props, "--comment-pin-bg")).toBe(
        resolveToken(pal.props, "--primary"),
      );
      // And fn, type, and attr all clear >= 4.5:1 even inside intraline --add-emph/--del-emph
      for (const emph of ["--add-emph", "--del-emph"]) {
        const emphHex = resolveToken(pal.props, emph);
        expect(contrastRatio(fnHex, emphHex), `${id} --hl-fn on ${emph}`).toBeGreaterThanOrEqual(
          4.5,
        );
        expect(
          contrastRatio(typeHex, emphHex),
          `${id} --hl-type on ${emph}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(attrHex, emphHex),
          `${id} --hl-attr on ${emph}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
    for (const ghId of ["github-light", "github-dark"]) {
      const ghPal = palettes.find((p) => p.id === ghId && p.vision === "default")!;
      expect(resolveToken(ghPal.props, "--comment-pin-bg")).toBe(
        resolveToken(ghPal.props, "--accent"),
      );
      expect(resolveToken(ghPal.props, "--primary")).toBe(resolveToken(ghPal.props, "--green"));
    }
  });

  it.each(palettes)(
    "$name: --primary-hover-bg and --verdict-hover-bg strictly increase contrast on hover",
    ({ props }) => {
      const primaryRest = contrastRatio(
        resolveToken(props, "--primary-fg"),
        resolveToken(props, "--primary"),
      );
      const primaryHover = contrastRatio(
        resolveToken(props, "--primary-fg"),
        resolveToken(props, "--primary-hover-bg"),
      );
      expect(primaryHover).toBeGreaterThan(primaryRest);

      const greenRest = contrastRatio(
        resolveToken(props, "--green-fg"),
        resolveToken(props, "--green"),
      );
      const greenHover = contrastRatio(
        resolveToken(props, "--green-fg"),
        resolveToken(props, "--verdict-hover-bg"),
      );
      expect(greenHover).toBeGreaterThan(greenRest);
    },
  );

  it.each(palettes)("$name: --red-fg on --red clears its threshold", ({ id, vision, props }) => {
    const min = id === "github-dark" && vision === "default" ? 3.3 : WCAG_AA_TEXT;
    const ratio = contrastRatio(resolveToken(props, "--red-fg"), resolveToken(props, "--red"));
    expect(ratio).toBeGreaterThanOrEqual(min);
  });

  it("derives syntax contrast coverage from every @purr/highlight ROLE_CLASSES rule in base.css", () => {
    expect(roleColorRules.map((r) => r.role).toSorted()).toEqual([...ROLE_CLASSES].toSorted());
  });

  it.each(palettes)(
    "$name: every .hl-* role in base.css clears 4.5:1 (AA text) against --bg, --add-bg, and --del-bg",
    ({ props }) => {
      for (const surface of ["--bg", "--add-bg", "--del-bg"] as const) {
        const bg = resolveRgb(props, surface);
        for (const { role, colorExpr } of roleColorRules) {
          const ratio = contrastRatio(resolveCssColor(props, colorExpr), bg);
          expect(ratio, `.${role} (${colorExpr}) on ${surface}`).toBeGreaterThanOrEqual(
            WCAG_AA_TEXT,
          );
        }
      }
    },
  );

  it.each(palettes)(
    "$name: every .hl-* role in base.css and --text clears 3:1 against --add-emph and --del-emph",
    ({ props }) => {
      const fgs = [{ role: "--text", colorExpr: "var(--text)" }, ...roleColorRules];
      for (const emph of ["--add-emph", "--del-emph"] as const) {
        const bg = resolveRgb(props, emph);
        for (const { role, colorExpr } of fgs) {
          const ratio = contrastRatio(resolveCssColor(props, colorExpr), bg);
          expect(ratio, `${role} (${colorExpr}) on ${emph}`).toBeGreaterThanOrEqual(WCAG_AA_LARGE);
        }
      }
    },
  );
});

describe("find and occurrence marks stay readable on every surface", () => {
  // The marks are opaque fills, so what sits beneath them (line tint,
  // changed-word fill) doesn't matter: only the fill against its text.
  it("keeps the mark fills opaque, so they never stack on the emphasis", () => {
    for (const token of ["--occurrence-bg", "--find-match-bg", "--find-current-bg"]) {
      expect(rootBlock, token).toMatch(
        new RegExp(`${token}:\\s*color-mix\\([^;]*var\\(--bg\\)\\)`),
      );
    }
    const diff = read("styles/diff.css");
    expect(ruleBody("mark.find-match", diff)).toMatch(/background:\s*var\(--find-match-bg\)/);
    expect(ruleBody("mark.find-current", diff)).toMatch(/background:\s*var\(--find-current-bg\)/);
    expect(ruleBody("mark.find-current,\nmark.find-current *", diff)).toMatch(
      /color:\s*var\(--text\)/,
    );
  });

  it.each(palettes)(
    "$name: every .hl-* role and --text clear 3:1 on the occurrence and find-match fills; --text on the current match",
    ({ props }) => {
      const fgs = [{ role: "--text", colorExpr: "var(--text)" }, ...roleColorRules];
      for (const fill of ["--occurrence-bg", "--find-match-bg"] as const) {
        const bg = resolveRgb(props, fill);
        for (const { role, colorExpr } of fgs) {
          const ratio = contrastRatio(resolveCssColor(props, colorExpr), bg);
          expect(ratio, `${role} (${colorExpr}) on ${fill}`).toBeGreaterThanOrEqual(WCAG_AA_LARGE);
        }
      }
      const current = contrastRatio(
        resolveRgb(props, "--text"),
        resolveRgb(props, "--find-current-bg"),
      );
      expect(current, "--text on --find-current-bg").toBeGreaterThanOrEqual(WCAG_AA_LARGE);
    },
  );
});

describe("color-vision (colorblind) recolors --green/--red the same way for every family", () => {
  it.each(allFamilies)(
    "$id ($mode): colorblind hue swap has real hue distance from that family's own default",
    (family) => {
      const defaultProps = resolvePalette(family, "default");
      const cbProps = resolvePalette(family, "colorblind");
      const defaultGreenHue = hue(resolveToken(defaultProps, "--green"));
      const defaultRedHue = hue(resolveToken(defaultProps, "--red"));
      const cbGreenHue = hue(resolveToken(cbProps, "--green"));
      const cbRedHue = hue(resolveToken(cbProps, "--red"));
      // Every family's own green sits somewhere in the green/olive/teal range
      // and every family's own red somewhere in the red/pink/orange range —
      // the colorblind pair (fixed blue/orange per mode) must land a real hue
      // distance away from THIS family's own hues, not just from github's.
      // Some families' own "green" already leans toward the fixed colorblind
      // blue (e.g. Rosé Pine's teal), so this is a smoke check that the hue
      // actually moves, not a fixed-degree redesign requirement — the
      // meaningful invariant (green vs. red staying far apart) is below.
      expect(hueDistance(cbGreenHue, defaultGreenHue)).toBeGreaterThan(15);
      expect(hueDistance(cbRedHue, defaultRedHue)).toBeGreaterThan(10);
      // What actually matters for deuteranopia/protanopia: the colorblind
      // green (blue) and red (orange) must land far apart from EACH OTHER.
      expect(hueDistance(cbGreenHue, cbRedHue)).toBeGreaterThan(90);
    },
  );

  it.each(allFamilies)(
    "$id ($mode): keeps the add/del diff backgrounds distinguishable by hue in colorblind mode",
    (family) => {
      const cbProps = resolvePalette(family, "colorblind");
      const addHue = hue(resolveToken(cbProps, "--add-bg"));
      const delHue = hue(resolveToken(cbProps, "--del-bg"));
      expect(hueDistance(addHue, delHue)).toBeGreaterThan(60);
    },
  );

  it.each(palettes)(
    "$name: diff emphasis (intraline) has a distinct color from the line background",
    ({ props }) => {
      const addBg = resolveToken(props, "--add-bg");
      const addEmph = resolveToken(props, "--add-emph");
      const delBg = resolveToken(props, "--del-bg");
      const delEmph = resolveToken(props, "--del-emph");
      const colorDist = (c1: string, c2: string): number => {
        const [r1, g1, b1] = hexToRgb(c1);
        const [r2, g2, b2] = hexToRgb(c2);
        return Math.hypot(r1 - r2, g1 - g2, b1 - b2);
      };
      expect(colorDist(addBg, addEmph)).toBeGreaterThan(20);
      expect(colorDist(delBg, delEmph)).toBeGreaterThan(20);
    },
  );

  it("the two mode-wide colorblind pairs themselves are a real hue swap (the historical pin, kept verbatim)", () => {
    const defaultGreenHue = hue(readVar(rootBlock, "--green"));
    const defaultRedHue = hue(readVar(rootBlock, "--red"));
    const cbGreenHue = hue(
      readVar(ruleBody('[data-color-vision="colorblind"]:not([data-theme="dark"])'), "--green"),
    );
    const cbRedHue = hue(
      readVar(ruleBody('[data-color-vision="colorblind"]:not([data-theme="dark"])'), "--red"),
    );
    expect(hueDistance(cbGreenHue, defaultGreenHue)).toBeGreaterThan(60);
    expect(hueDistance(cbRedHue, defaultRedHue)).toBeGreaterThan(20);
    expect(hueDistance(cbGreenHue, cbRedHue)).toBeGreaterThan(90);
  });

  // Same historical pin as above, for the DARK mode-wide pair — previously
  // only the light pair had this exact-degree check (every family got just
  // the smoke-check thresholds above); dark deserves the same real pin.
  it("the two DARK mode-wide colorblind pairs themselves are a real hue swap", () => {
    const defaultGreenHue = hue(readVar(darkBlock, "--green"));
    const defaultRedHue = hue(readVar(darkBlock, "--red"));
    const cbGreenHue = hue(
      readVar(ruleBody('[data-theme="dark"][data-color-vision="colorblind"]'), "--green"),
    );
    const cbRedHue = hue(
      readVar(ruleBody('[data-theme="dark"][data-color-vision="colorblind"]'), "--red"),
    );
    expect(hueDistance(cbGreenHue, defaultGreenHue)).toBeGreaterThan(60);
    expect(hueDistance(cbRedHue, defaultRedHue)).toBeGreaterThan(20);
    expect(hueDistance(cbGreenHue, cbRedHue)).toBeGreaterThan(90);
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

  it("the checks chip and reviewer marks use distinct icon shapes, not color alone", () => {
    // Pass/fail and approved/changes-requested each get their own Lucide
    // shape (statusIcons.tsx), and both consumers render through it.
    const icons = read("components/statusIcons.tsx");
    expect(icons).toMatch(/checks_success:\s*<CircleCheck\b/);
    expect(icons).toMatch(/checks_failure:\s*<CircleX\b/);
    expect(icons).toMatch(/approved:\s*<Check\b/);
    expect(icons).toMatch(/changes_requested:\s*<FileDiff\b/);
    expect(read("components/ChecksIndicator.tsx")).toContain("STATUS_MARK_ICON.checks_success");
    expect(read("components/ChecksIndicator.tsx")).toContain("STATUS_MARK_ICON.checks_failure");
    expect(read("components/ReviewStatusPill.tsx")).toContain("STATUS_MARK_ICON[");
    expect(read("components/ReviewStatusPill.tsx")).toContain("<ReviewPillPartsView");
  });

  it("the PR status chip and file-status dot carry a text label/letter, not color alone", () => {
    // `prStatusChip` moved to `lib/prState.ts` (tab-tooltip-card layer) so
    // both the header and the tab card share one mapping.
    const prState = read("lib/prState.ts");
    expect(prState).toMatch(/label:\s*"open"/);
    expect(prState).toMatch(/label:\s*"closed"/);
    const filePane = read("components/FilePane.tsx");
    expect(filePane).toMatch(/statusLetter/);
  });
});

// The two swappable highlight.js stylesheets go away (design doc §3.4):
// syntax colors are tokens now, ported onto seven semantic roles.
describe("syntax highlighting reads --hl-* tokens, not a swapped stylesheet", () => {
  it("maps every role class onto its --hl-* token", () => {
    expect(css).toContain("var(--hl-keyword)");
    expect(css).toContain("var(--hl-fn)");
    expect(css).toContain("var(--hl-type)");
    expect(css).toContain("var(--hl-attr)");
    expect(css).toContain("var(--hl-string)");
    expect(css).toContain("var(--hl-builtin)");
    expect(css).toContain("var(--hl-comment)");
    expect(css).toContain("var(--hl-tag)");
  });

  it("colors markdown/yaml list markers via .hl-bullet using the builtin palette role", () => {
    expect(ruleBody(".hl-bullet")).toMatch(/color:\s*var\(--hl-builtin\)/);
  });

  it("bolds .hl-section (reusing the attr role) and resets/styles emphasis/strong", () => {
    const section = ruleBody(".hl-section");
    expect(section).toContain("var(--hl-attr)");
    expect(section).toMatch(/font-weight:\s*700/);
    const emphasis = ruleBody(".hl-emphasis");
    expect(emphasis).toMatch(/font-style:\s*italic/);
    expect(emphasis).toMatch(/color:\s*var\(--text\)/);
    const strong = ruleBody(".hl-strong");
    expect(strong).toMatch(/font-weight:\s*700/);
    expect(strong).toMatch(/color:\s*var\(--text\)/);
  });

  it("keeps .hl-section, .hl-strong and .hl-emphasis colour-only inside .hl-fence, suggested changes and search results", () => {
    const fenceMetrics = ruleBody(
      ".hl-fence .hl-section,\n.hl-fence .hl-strong,\n.hl-fence .hl-emphasis,\n.suggestion-diff .hl-section,\n.suggestion-diff .hl-strong,\n.suggestion-diff .hl-emphasis",
    );
    expect(fenceMetrics).toMatch(/font-weight:\s*normal/);
    expect(fenceMetrics).toMatch(/font-style:\s*normal/);
    const searchMetrics = ruleBody(
      ".search-result-text .hl-section,\n.search-result-text .hl-strong,\n.search-result-text .hl-emphasis",
    );
    expect(searchMetrics).toMatch(/font-weight:\s*normal/);
    expect(searchMetrics).toMatch(/font-style:\s*normal/);
  });

  it("styles search result add/del rows and gutters with the diff tokens", () => {
    const searchModule = read("components/SearchPanel.module.css");
    expect(ruleBody(".search-result.add,\n.search-result-add", searchModule)).toMatch(
      /background:\s*var\(--add-bg\)/,
    );
    expect(ruleBody(".search-result.del,\n.search-result-del", searchModule)).toMatch(
      /background:\s*var\(--del-bg\)/,
    );
    expect(
      ruleBody(
        ".search-result.add .search-result-line,\n.search-result.add .search-result-sign,\n.search-result-add .search-result-line,\n.search-result-add .search-result-sign",
        searchModule,
      ),
    ).toMatch(/background:\s*var\(--add-gutter\)/);
    expect(
      ruleBody(
        ".search-result.del .search-result-line,\n.search-result.del .search-result-sign,\n.search-result-del .search-result-line,\n.search-result-del .search-result-sign",
        searchModule,
      ),
    ).toMatch(/background:\s*var\(--del-gutter\)/);
  });

  it("colors .hl-addition/.hl-deletion with the diff hue+background pair", () => {
    const addition = ruleBody(".hl-addition");
    expect(addition).toMatch(/color:.*var\(--green\)/);
    expect(addition).toMatch(/background:\s*var\(--add-bg\)/);
    const deletion = ruleBody(".hl-deletion");
    expect(deletion).toMatch(/color:.*var\(--red\)/);
    expect(deletion).toMatch(/background:\s*var\(--del-bg\)/);
  });

  it("lets mark.intraline inherit syntax colors (no forced --text rule)", () => {
    expect(css).not.toMatch(/mark\.intraline,\s*\n?mark\.intraline \*/);
    expect(ruleBody("mark.intraline")).toMatch(/color:\s*inherit;/);
  });

  it("no highlight.js stylesheet import remains in theme.ts or main.tsx", () => {
    expect(read("theme.ts")).not.toContain("highlight.js/styles");
    expect(read("main.tsx")).not.toContain("highlight.js/styles");
  });
});

describe("theme-family consumer fixes", () => {
  it(".btn-primary reads --primary / --primary-fg instead of hard-coded white", () => {
    const rule = ruleBody(".btn-primary");
    expect(rule).toContain("var(--primary)");
    expect(rule).toContain("var(--primary-fg)");
    expect(rule).not.toMatch(/color:\s*#fff/i);
  });

  it(".btn-verdict and .merge-box .btn-primary read --green / --green-fg instead of hard-coded white", () => {
    for (const selector of [".btn-verdict", ".merge-box .btn-primary"]) {
      const rule = ruleBody(selector);
      expect(rule).toContain("var(--green)");
      expect(rule).toContain("var(--green-fg)");
      expect(rule).not.toMatch(/color:\s*#fff/i);
    }
  });

  it(".comment-button reads --comment-pin-bg / --comment-pin-fg instead of a hard-coded white", () => {
    const rule = ruleBody(".comment-button");
    expect(rule).toContain("var(--comment-pin-bg)");
    expect(rule).toContain("var(--comment-pin-fg)");
    expect(rule).not.toMatch(/color:\s*#fff/i);
  });
});

describe("theme picker swatch CSS (design doc §3.8)", () => {
  it("lays the grid out as two columns with a 6px gap", () => {
    const grid = ruleBody(".theme-picker-grid");
    expect(grid).toMatch(/display:\s*grid/);
    expect(grid).toMatch(/gap:\s*6px/);
  });

  it("styles the swatch as a bordered, clickable row using its own (family) tokens", () => {
    const swatch = ruleBody(".theme-swatch");
    expect(swatch).toMatch(/display:\s*flex/);
    expect(swatch).toContain("var(--border)");
    expect(swatch).toContain("var(--bg-raised)");
    expect(swatch).toContain("var(--text)");
    expect(swatch).toMatch(/cursor:\s*pointer/);
  });

  it("rings (not fills) the pressed swatch, so its accent tile stays visible", () => {
    const pressed = ruleBody(
      '.theme-swatch[aria-pressed="true"],\n.theme-swatch[aria-pressed="true"]:hover',
    );
    expect(pressed).toContain("var(--bg-raised)");
    expect(pressed).toContain("var(--text)");
    expect(pressed).toMatch(/border-color:\s*var\(--accent\)/);
    expect(pressed).toMatch(/box-shadow:\s*0 0 0 1px var\(--accent\)/);
    // Not a fill: the generic `.btn-toggle[aria-pressed="true"]` background
    // (--control-bg) is declared in controls.css AFTER base.css, so a compound
    // (0,3,0) rule in base.css must outrank controls.css's (0,2,0) rule.
    expect(pressed).not.toMatch(/background:\s*var\(--accent\)/);
    const compoundPressed = ruleBody(
      '.theme-swatch.btn-toggle[aria-pressed="true"],\n.theme-swatch.btn-toggle[aria-pressed="true"]:hover',
    );
    expect(compoundPressed).toContain("var(--bg-raised)");
    expect(compoundPressed).toContain("var(--text)");
    expect(
      ruleBody(
        '.segmented-group .segmented-btn[aria-pressed="true"],\n.segmented-group .segmented-btn[aria-pressed="true"]:hover,\n.segmented-btn[aria-pressed="true"],\n.segmented-btn[aria-pressed="true"]:hover',
      ),
    ).toContain("var(--control-raised)");
  });

  it("strips the mini-preview across bg/bg-sunken/primary/green, in order", () => {
    const strip = ruleBody(".theme-swatch-strip");
    expect(strip).toMatch(/width:\s*40px/);
    expect(strip).toMatch(/height:\s*22px/);
    const nth1 = ruleBody(".theme-swatch-strip i:nth-child(1)");
    const nth2 = ruleBody(".theme-swatch-strip i:nth-child(2)");
    const nth3 = ruleBody(".theme-swatch-strip i:nth-child(3)");
    const nth4 = ruleBody(".theme-swatch-strip i:nth-child(4)");
    expect(nth1).toContain("var(--bg)");
    expect(nth2).toContain("var(--bg-sunken)");
    expect(nth3).toContain("var(--primary)");
    expect(nth4).toContain("var(--green)");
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
  it("lets .sheet own the surface while .help owns the key grid", () => {
    const help = ruleBody(".help");
    expect(help).not.toMatch(/position:\s*fixed/);
    expect(help).not.toMatch(/inset:\s*0/);
  });

  it("gives the help sheet its own grid, radii, cap and scroller", () => {
    const sheet = ruleBody(".sheet.help-sheet");
    expect(sheet).toMatch(/display:\s*grid/);
    expect(sheet).toMatch(/overflow-y:\s*auto/);
    expect(sheet).toMatch(/max-height:\s*min\(64vh,\s*560px\)/);
    expect(sheet).toMatch(/border-radius:\s*var\(--r-lg\)/);
  });

  it("overlays gutter line-actions without per-row sticky boxes", () => {
    const actions = ruleBody(".line-actions");
    expect(actions).toMatch(/display:\s*none/);
    // Geometry is unconditional (absolute overlay of the host gutter number
    // cell): no sticky, no negative margin, no transform, no float.
    expect(actions).toMatch(/position:\s*absolute/);
    expect(actions).toMatch(/left:\s*0/);
    expect(actions).toMatch(/width:\s*max-content/);
    expect(actions).toMatch(/height:\s*18px/);
    expect(actions).not.toMatch(/sticky/);
    expect(actions).not.toMatch(/transform/);
    expect(actions).not.toMatch(/float/);
    // Visibility only: row hover OR an open blame popover keeps the strip
    // mounted with identical geometry, so the anchor never moves
    // mid-interaction.
    expect(css).toMatch(
      /tr:hover \.line-actions,\s*\n\.line-actions\[data-blame-open\]\s*\{[^}]*display:\s*flex/,
    );
    // Host gutters expose the strip; frozen nowrap gutters keep sticky.
    expect(ruleBody("td.num[data-action-host]")).toMatch(/overflow:\s*visible/);
  });

  it("freezes nowrap gutter numbers so actions stay over the gutter", () => {
    expect(ruleBody('table.diff-table.nowrap:not(.split) td.num[data-side="LEFT"]')).toMatch(
      /position:\s*sticky/,
    );
    expect(ruleBody('table.diff-table.nowrap:not(.split) td.num[data-side="RIGHT"]')).toMatch(
      /left:\s*56px/,
    );
  });

  it("highlights range-selected gutter cells with the selection yellow across unified and split rows", () => {
    expect(
      ruleBody(
        ".diff-table td.num.range-selected,\ntr.add td.num.range-selected,\ntr.del td.num.range-selected,\ntr.range-selected td.num,\ntable.diff-table.nowrap:not(.split) td.num.range-selected",
      ),
    ).toMatch(/color-mix\(in srgb, var\(--line-selection\) 55%, var\(--bg\)\)/);
  });

  it("pads the blame popover content", () => {
    expect(ruleBody(".blame-panel")).toMatch(/padding:\s*12px 14px/);
  });

  it("styles the details progress bar in the popover module", () => {
    const bar = ruleBody(".pr-details-progress-bar");
    expect(bar).toMatch(/width:\s*120px/);
    expect(bar).toMatch(/background:\s*var\(--bg-sunken\)/);
  });

  it("keeps the gutter strip mounted while its blame popover is open", () => {
    expect(ruleBody(".line-actions[data-blame-open]")).toMatch(/display:\s*flex/);
  });

  it("spans the help header across both grid columns", () => {
    expect(ruleBody(".sheet.help-sheet .help-head")).toMatch(/grid-column:\s*1 \/ -1/);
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

// #4: the Settings modal's Theme/Color vision segmented groups stretched to
// the dialog's full width — `.settings-section` is a column flex container,
// so a direct child (the group) stretched under the default
// `align-items: stretch`, and the group's own border (around the stretched
// box) ran past the last button to the section's right edge. Wrapping each
// group in a `.settings-toggle-row` flex row absorbs that stretch instead.
describe("settings modal toggle groups don't stretch full width", () => {
  it("wraps each segmented group in a flex row that can absorb the column stretch", () => {
    expect(ruleBody(".settings-toggle-row")).toMatch(/display:\s*flex/);
  });

  it("still lets the section stretch its children by default (the row itself, not its content)", () => {
    const section = ruleBody(".settings-section");
    expect(section).toMatch(/display:\s*flex/);
    expect(section).toMatch(/flex-direction:\s*column/);
  });

  it("keeps the shared segmented-group class (.tree-toggle) content-width, not full-width, so it still renders right in FilePane.tsx and MarkdownEditor.tsx (row flex parents, unaffected by this fix)", () => {
    const treeToggle = ruleBody(".tree-toggle");
    expect(treeToggle).toMatch(/display:\s*flex/);
    expect(treeToggle).not.toMatch(/width:\s*100%/);
  });
});

// #5: "Hide reviewed" (`.toggle-hide`, a `.btn`) looked oversized next to
// its row neighbors in FilePane.tsx's file-filter-controls row — `.btn`
// only sets `font: inherit`, so without its own override it inherited the
// body's 13px while `.tree-toggle-btn` (Flat/Tree, Path/Diff size, right
// beside it there) is pinned to 12px.
//
// REGRESSION (caught in review): `.toggle-hide` is not unique to that one
// row — it's also a plain `<label>` wrapping a native "Reviewed" checkbox
// in ContentHead.tsx's content-actions bar and FolderDiff.tsx's per-file
// section head. A blanket `.toggle-hide { font-size: 12px }` fixed the
// FilePane row but shrank ContentHead's "Reviewed" label 1px BELOW its
// own siblings there (plain, unstyled `.btn`/`.btn-toggle`, 13px) — the
// mirror image of the original bug. The fix scopes the size to each row
// that actually needs a 12px override (FilePane, FolderDiff) and leaves
// ContentHead's usage unscoped so it inherits the same 13px as its own
// neighbors. These pins cover all three rows, not just the one that was
// originally reported.
describe("'reviewed' toggle font size matches EACH row's own neighbors, not one blanket size (#5)", () => {
  it("FilePane's file-filter-controls row: scopes .toggle-hide to 12px, matching .tree-toggle-btn", () => {
    const scoped = ruleBody(".file-filter-controls .toggle-hide");
    const treeToggleBtn = ruleBody(".tree-toggle-btn");
    const scopedSize = /font-size:\s*(\d+px)/.exec(scoped)?.[1];
    const treeToggleBtnSize = /font-size:\s*(\d+px)/.exec(treeToggleBtn)?.[1];
    expect(scopedSize).toBeTruthy();
    expect(scopedSize).toBe(treeToggleBtnSize);
  });

  it("FolderDiff's per-file section head: scopes .toggle-hide to 12px, matching .file-section-path", () => {
    const scoped = ruleBody(".file-section-head .toggle-hide");
    const path = ruleBody(".file-section-path");
    const scopedSize = /font-size:\s*(\d+px)/.exec(scoped)?.[1];
    const pathSize = /font-size:\s*(\d+px)/.exec(path)?.[1];
    expect(scopedSize).toBeTruthy();
    expect(scopedSize).toBe(pathSize);
  });

  it("ContentHead's content-actions row: no scoped override, so 'Reviewed' inherits the same 13px as its plain .btn siblings", () => {
    // The bare class carries only layout, never a size — each row that
    // needs one states it explicitly (above); a row that doesn't (this
    // one) must fall through to inheritance, not silently pick up either
    // OTHER row's number.
    const bare = ruleBody(".toggle-hide");
    expect(bare).not.toMatch(/font-size/);
    // Its content-actions siblings (History, Folder view, Split panel,
    // Add file comment, Context, Split view, Wrap, Whitespace) are all
    // plain `.btn`s with no font-size override either, so both sides
    // land on the same inherited (body, 13px) value.
    expect(ruleBody(".btn")).not.toMatch(/font-size/);
    // And nothing anywhere scopes .toggle-hide to .content-actions (or
    // any other ContentHead-specific selector) with its own size — that
    // would be exactly the regression this test exists to catch.
    expect(css).not.toMatch(/\.content-actions[^{]*\.toggle-hide\s*\{[^}]*font-size/);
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

// #11 ("closing the Conversation pane makes the UI shake"): the shake was a
// DOCUMENT scrollbar appearing and disappearing, each flip moving
// `documentElement.clientWidth` by ~15px, which App.tsx's `columnBudget`
// re-clamps the side columns from, which moved the layout back across the
// scrollbar's threshold. purr is a full-viewport app whose panes each own their
// scrolling, so the fix is that the document is never the scroller at all: no
// document scrollbar can exist, so it cannot flip, so the loop cannot start.
//
// (The rule this replaced — `scrollbar-gutter: stable` on `html` — was verified
// inert in a real classic-scrollbar Chrome: forcing document overflow dropped
// `clientWidth` by the full 15px whether the rule was present, `auto`, or on
// `body`. The property works on ordinary `overflow-y: auto` boxes, which is
// where the tests below require it instead.)
describe("the document is never the scroller (#11)", () => {
  const htmlBody = /html,\s*body\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  const root = ruleBody("#root");

  it("has an `html, body` rule at all (the anchor the rest of this suite reads)", () => {
    expect(htmlBody).not.toBe("");
  });

  it("clips the viewport instead of scrolling it", () => {
    expect(htmlBody).toMatch(/overflow:\s*(hidden|clip)/);
    // `overflow` on the ROOT element is what propagates to the viewport; the
    // height is what makes the app grid's `flex: 1; min-height: 0` chain
    // bounded rather than content-sized.
    expect(htmlBody).toMatch(/height:\s*100%/);
  });

  it("clips the React mount point too, so nothing escapes the app grid", () => {
    expect(root).toMatch(/overflow:\s*(hidden|clip)/);
    expect(root).toMatch(/min-height:\s*0/);
  });

  it("does not claim a `scrollbar-gutter` on the root, where it has no effect", () => {
    // Any `html { … }` block anywhere in the sheet, not just one adjacent to a
    // known anchor — a comment between rules must not make this pass vacuously.
    expect(css).not.toMatch(/\bhtml\s*\{[^}]*scrollbar-gutter/);
    expect(htmlBody).not.toMatch(/scrollbar-gutter/);
  });

  // Every region that could outgrow the viewport must therefore scroll itself.
  // `.landing` (the PR dashboard) and `.pr-loading` (which renders an
  // arbitrarily long session-build error) are the two that used to lean on the
  // document; the rest already had their own scrollers and must keep them.
  it("gives the landing/dashboard its own full-width scroll container", () => {
    const scroll = ruleBody(".landing-scroll");
    expect(scroll).toMatch(/overflow-y:\s*auto/);
    expect(scroll).toMatch(/flex:\s*1/);
    expect(scroll).toMatch(/min-height:\s*0/);
    // Rendered as the landing's outer element — a rule nothing uses would pass
    // every assertion above and still leave the dashboard clipped.
    expect(read("components/Landing.tsx")).toContain('className="landing-scroll"');
  });

  it("lets the session-loading/error view scroll itself, with its overflow reachable", () => {
    const loading = ruleBody(".pr-loading");
    expect(loading).toMatch(/overflow-y:\s*auto/);
    expect(loading).toMatch(/flex:\s*1/);
    // A column flex box with plain `justify-content: center` overflows BOTH
    // ways, putting the top of a long error message out of scroll reach.
    expect(loading).toMatch(/justify-content:\s*safe center/);
  });

  it("keeps every in-app scrolling region scrolling", () => {
    for (const selector of [
      ".commit-rail",
      ".file-list",
      ".conversation-pane",
      ".diff",
      ".inbox-list",
      ".search-results",
      ".help",
      ".notes-panel",
      ".blame-panel",
    ]) {
      expect(ruleBody(selector), selector).toMatch(/overflow(-y)?:\s*(auto|scroll)/);
    }
  });

  // Where `scrollbar-gutter: stable` actually does something: an ordinary
  // scroll box whose content height moves under the user, where the scrollbar
  // appearing re-wraps everything in the box by its own width.
  it("reserves the gutter on the inner scrollers whose content height moves", () => {
    for (const selector of [
      ".commit-rail",
      ".file-list",
      ".conversation-pane",
      ".landing-scroll",
      ".inbox-list",
      ".settings-dialog",
    ]) {
      expect(ruleBody(selector), selector).toMatch(/scrollbar-gutter:\s*stable/);
    }
  });

  it("splits the sidebar into two flex regions with a row-resize divider", () => {
    expect(ruleBody(".commit-rail")).toMatch(/flex:\s*0 1 var\(--sidebar-split, 40%\)/);
    expect(ruleBody(".file-list")).toMatch(/flex:\s*1 1 0/);
    expect(ruleBody(".sidebar-split-handle")).toMatch(/cursor:\s*row-resize/);
    expect(ruleBody(".sidebar-split-handle")).toMatch(/flex:\s*none/);
    expect(ruleBody(".sb-filetools,\n.filetools,\n.file-filter-controls")).toMatch(/flex:\s*none/);
  });

  it("adapts file directory prefix, diff churn widget, and status dot on focused sidebar selection", () => {
    expect(css).toMatch(
      /\.sidebar:focus-within[^{]*\.file-dir-prefix[^{]*\{[^}]*color:\s*color-mix\(in srgb,\s*var\(--accent-fg\)\s*82%,\s*transparent\)/,
    );
    expect(css).toMatch(
      /\.sidebar:focus-within[^{]*\.churn-widget[^{]*\{[^}]*color:\s*color-mix\(in srgb,\s*var\(--accent-fg\)\s*82%,\s*transparent\)/,
    );
    expect(css).toMatch(
      /\.sidebar:focus-within[^{]*\.status-dot[^{]*\{[^}]*color:\s*color-mix\(in srgb,\s*var\(--accent-fg\)\s*82%,\s*transparent\)/,
    );
  });

  // The corollary the Settings modal was missing: a fixed overlay's dialog can
  // no more rely on the document scrolling than anything else can, so a dialog
  // that grows with its content needs a height cap AND its own scroller.
  // Measured before this: at 900x380 `.settings-dialog` was 480px tall with its
  // rect running -50 to 430 (the overlay centers it, so it overflowed off BOTH
  // ends), and a wheel over it scrolled nothing — the last Storage rows were
  // unreachable with no way to get to them.
  it("caps the sheet height and lets each sheet's content scroll itself", () => {
    // The .sheet surface is viewport-capped; content columns scroll within it.
    expect(ruleBody(".sheet")).toMatch(
      /max-height:\s*calc\(100vh\s*-\s*var\(--toolbar-h\)\s*-\s*24px\)/,
    );
    for (const selector of [".settings-dialog", ".help", ".drawer"]) {
      const dialog = ruleBody(selector);
      expect(dialog, selector).toMatch(/overflow-y:\s*auto/);
      expect(dialog, selector).toMatch(/min-height:\s*0/);
    }
  });

  // The other two dialogs, for contrast: neither centers a growing form, and
  // this pins the reason each is already safe rather than leaving it to luck.
  it("keeps the finder's dialog top-anchored with the scrolling on its result list", () => {
    // Top-anchored (not centered), so its header and input are always on
    // screen however short the window is…
    expect(ruleBody(".pr-selector-overlay")).toMatch(/align-items:\s*flex-start/);
    // …and the one part that grows without bound is the result list, which
    // scrolls itself and is capped in viewport units.
    const list = ruleBody(".pr-selector-list");
    expect(list).toMatch(/max-height:\s*\d+vh/);
    expect(list).toMatch(/overflow:\s*auto/);
  });
});

// The dashboard table's column model and row chrome (browse-polish). These pin
// the CSS half of the fix; `PrBrowser.columns.test.tsx` pins the markup half
// (that the colgroup, the headers and the rows all come off one column list).
describe("browse table columns", () => {
  it("reserves a width per COLUMN, not one shared 'narrow' width", () => {
    // The overlap's root cause: `#` shared the glyph columns' 36px, whose
    // content box (36 − 2×8px padding = 20px) is narrower than "#12345" in
    // 13px mono — so a fixed-layout cell with `white-space: nowrap` and the
    // default `overflow: visible` simply drew across the Title column.
    const width = (selector: string): number => {
      const match = /width:\s*(\d+)px/.exec(ruleBody(selector));
      expect(match, selector).not.toBeNull();
      return Number(match![1]);
    };
    expect(width(".pr-browser-col-number")).toBeGreaterThan(width(".pr-browser-col-glyph"));
    // By VALUE, because the number that matters is a measurement: "#123456" is
    // 54.8px in the cell's resolved mono font, plus 8px of padding each side.
    // At 64px a six-digit PR number rendered "#1234…".
    expect(width(".pr-browser-col-number")).toBeGreaterThanOrEqual(71);
    expect(width(".pr-browser-col-repo")).toBeGreaterThan(width(".pr-browser-col-author"));
    // Every column class the model names has a width here — a `<col>` with no
    // width in a fixed layout silently steals the leftover space Title needs.
    for (const selector of [
      ".pr-browser-col-court",
      ".pr-browser-col-number",
      ".pr-browser-col-repo",
      ".pr-browser-col-author",
      ".pr-browser-col-glyph",
      ".pr-browser-col-comments",
      ".pr-browser-col-date",
      ".pr-browser-col-actions",
    ]) {
      expect(ruleBody(selector), selector).toMatch(/width:\s*\d+px/);
    }
    // The old shared class has no RULE any more, not merely no users (the
    // comment above its replacement still names it, deliberately).
    expect(css).not.toMatch(/^\.pr-browser-col-narrow\s*[,{]/m);
  });

  it("clips every cell instead of letting it paint over the next column", () => {
    const cells = ruleBody(".pr-browser-table th,\n.pr-browser-table td");
    expect(cells).toMatch(/overflow:\s*hidden/);
    expect(cells).toMatch(/text-overflow:\s*ellipsis/);
  });

  it("floors the table's width so a narrow viewport scrolls instead of squeezing Title", () => {
    const table = ruleBody(".pr-browser-table");
    expect(table).toMatch(/table-layout:\s*fixed/);
    // Pinned by VALUE: the floor is what stops the Title column being squeezed
    // below its own minimum content, and the label collapse chip is the part
    // of that content which must never be clipped (at 760px it lost 18% of it
    // at 640px viewport width, measured).
    expect(table).toMatch(/min-width:\s*848px/);
    // The floor is only reachable because the container scrolls.
    expect(ruleBody(".pr-browser-table-scroll")).toMatch(/overflow-x:\s*auto/);
  });

  it("hides no cell by media query — dropping a column is the component's job", () => {
    // A CSS-only `display: none` on a cell leaves its `<col>` in place, which
    // shifts every column after it. `lib/browseColumns.ts` + `useMediaQuery`
    // remove the `<col>`, the `<th>` and the `<td>`s together instead.
    expect(css).not.toContain(".pr-browser-th-author");
    expect(css).not.toContain(".pr-browser-th-created");
  });

  it("lays the title line out on an inner wrapper, so the cell stays a cell", () => {
    // `display: flex` on a `<td>` blockifies it out of the table's layout.
    expect(ruleBody(".pr-browser-title")).not.toMatch(/display:\s*flex/);
    const inner = ruleBody(".pr-browser-title-inner");
    expect(inner).toMatch(/display:\s*flex/);
    expect(inner).toMatch(/align-items:\s*center/);
    expect(inner).toMatch(/gap:\s*var\(--browse-chip-gap\)/);
    // The title shrinks but never GROWS — growing pushes the chips away from
    // the title they belong to, out to the next column's edge — and it shrinks
    // with far more weight than the label cluster, so it yields the whole
    // overflow down to its floor before a single chip is given up. That
    // ordering is what makes the per-row chip fit measurement stable; see
    // `useFittedChipCount`.
    const shrinkWeight = (selector: string): number => {
      // Anchored to the start of a line, so it reads the DECLARATION and not a
      // `flex: …` the rule's own comment happens to quote.
      const match = /^\s*flex:\s*(\d+)\s+(\d+)\s/m.exec(ruleBody(selector));
      expect(match, selector).not.toBeNull();
      expect(match![1], `${selector} must not grow`).toBe("0");
      return Number(match![2]);
    };
    // The title is the ONLY shrinkable item on the line — a weight of 1 against
    // the cluster's 0, which is a real ordering rather than the skewed
    // proportional split a bigger weight would give (that let the cluster take
    // its slice anyway and clip a chip's border).
    expect(shrinkWeight(".pr-browser-title-text")).toBe(1);
    expect(shrinkWeight(".pr-browser-labels")).toBe(0);
  });

  it("gives both label clusters ONE shape — the same CLASS, not a copy of it", () => {
    // The previous version of this pin asserted each cluster "used a gap" and
    // passed while the two declared different numbers (6px/2px against 4px/8px)
    // under a comment claiming they matched. The fix is not a second selector
    // to keep in step: a dashboard row's cluster CARRIES `.chip-cluster`, so
    // there is one rule and nothing to drift.
    expect(read("components/PrBrowser.tsx")).toContain(
      'className="chip-cluster pr-browser-labels"',
    );
    expect(read("components/DiffPane.tsx")).toContain('className="chip-cluster"');
    const cluster = ruleBody(".chip-cluster");
    expect(cluster).toMatch(/display:\s*inline-flex/);
    expect(cluster).toMatch(/align-items:\s*center/);
    expect(cluster).toMatch(/gap:\s*var\(--chip-cluster-gap\)/);
    expect(cluster).toMatch(/margin-left:\s*var\(--chip-cluster-offset\)/);
    expect(cluster).toMatch(/vertical-align:\s*middle/);
    // The one thing the row adds is the leading offset's arithmetic: a flex
    // item's `margin-left` ADDS to its container's gap, so the title line's
    // gap is cancelled out and both clusters end up exactly
    // `--chip-cluster-offset` from whatever precedes them.
    expect(ruleBody(".pr-browser-labels")).toMatch(
      /margin-left:\s*calc\(var\(--chip-cluster-offset\) - var\(--browse-chip-gap\)\)/,
    );
    // Pinned by VALUE, not just by name: a mutation of any of these three
    // numbers has to fail something, and they are what the equality is about.
    expect(tokenValues("--chip-cluster-gap")).toEqual(["4px"]);
    expect(tokenValues("--chip-cluster-offset")).toEqual(["8px"]);
    expect(tokenValues("--browse-chip-gap")).toEqual(["6px"]);
  });

  it("puts the collapse chip OUTSIDE the box that clips, so '+N' survives", () => {
    // F1. The `<td>` clips (that is what stops a column painting over the
    // next), so whatever sits at the END of the title line is what gets cut —
    // and that was the "+N" itself: 42% of it drawn at 1280px, none at 800px,
    // its tooltip unreachable. The chip cluster is the shrinking/clipping box
    // now, and the collapse chip is its sibling on the title line.
    const cluster = ruleBody(".pr-browser-labels");
    // `0 0 auto`: content-sized, and neither grows nor shrinks. No shrink,
    // because the per-row fit has already chosen a count that fits and a
    // shrinking cluster would clip a chip it promised to draw whole (39 clusters
    // clipped at 1280px with long titles while this was `0 1 auto` — the
    // title's shrink WEIGHT only skewed the split, it did not sequence it). No
    // grow, because a grown cluster pushes the collapse chip away from the
    // labels it counts.
    expect(cluster).toMatch(/flex:\s*0 0 auto/);
    expect(cluster).not.toMatch(/min-width/);
    expect(cluster).toMatch(/overflow:\s*hidden/);
    // The collapse chip is a CHILD OF THE TITLE LINE (`>`), never of the
    // cluster, and never shrinks.
    const more = ruleBody(".pr-browser-title-inner > .pr-browser-labels-more");
    expect(more).toMatch(/flex:\s*none/);
    expect(more).toMatch(/color:\s*var\(--text-muted\)/);
    // And it is offset by the same two tokens: a cluster GAP when it follows
    // real chips, a cluster OFFSET when it is the row's only label affordance.
    expect(more).toMatch(
      /margin-left:\s*calc\(var\(--chip-cluster-offset\) - var\(--browse-chip-gap\)\)/,
    );
    expect(ruleBody(".pr-browser-labels + .pr-browser-labels-more")).toMatch(
      /margin-left:\s*calc\(var\(--chip-cluster-gap\) - var\(--browse-chip-gap\)\)/,
    );
    // The markup has to match the selector: `>` means the chip cannot be
    // nested inside the cluster and still be styled.
    expect(read("components/PrBrowser.tsx")).toContain('className="chip pr-browser-labels-more"');
  });

  it("never shrinks a chip below its own text, and caps it in TEXT (F2)", () => {
    // `min-width: 3ch` was measured against the BORDER box, so a chip's 18px
    // of padding+border left ~2px for the text ("e.", "d."). Chips do not
    // shrink at all now — the cluster absorbs it.
    const chip = ruleBody(".pr-browser-labels .chip");
    expect(chip).toMatch(/flex:\s*none/);
    expect(chip).not.toMatch(/min-width/);
    // The SAME border-box arithmetic in the other direction: a bare `14ch` cap
    // spent 18px of itself on the chip's own chrome and rendered 11.3
    // characters. Pinned by value, so a mutation of either number fails here.
    expect(chip).toMatch(/max-width:\s*calc\(14ch \+ 18px\)/);
    expect(chip).toMatch(/text-overflow:\s*ellipsis/);
  });

  it("gives every row the same height whatever it carries", () => {
    // A `.chip` is ~1px taller than the 13px text line beside it, so a row
    // with a draft/label chip measured 33.5px against a plain row's 32.5px.
    // `height` on a table cell is a floor, which the clip rules above keep
    // any cell from reaching past.
    expect(ruleBody(".pr-browser")).toMatch(/--browse-row-height:\s*\d+px/);
    expect(ruleBody(".pr-browser-table td")).toMatch(/height:\s*var\(--browse-row-height\)/);
  });

  it("reveals BOTH key hints on keyboard focus, not just the focused one", () => {
    // F5: only `:hover`/`.active` lifted the pair out of their quiet state, so
    // tabbing to one hint showed a lone glyph with no sibling. `:focus-within`
    // on the ROW gives the keyboard the same group the mouse gets.
    const reveal =
      ".pr-browser-row:hover .pr-browser-row-actions button,\n.pr-browser-row:focus-within .pr-browser-row-actions button,\n.pr-browser-row.active .pr-browser-row-actions button";
    expect(ruleBody(reveal)).toMatch(/opacity:\s*1/);
  });

  it("keeps the actions cell a cell, right-aligned, and never resizes the row on hover", () => {
    const actions = ruleBody(".pr-browser-row-actions");
    expect(actions).not.toMatch(/display:\s*flex/);
    expect(actions).toMatch(/text-align:\s*right/);
    expect(ruleBody(".pr-browser-row-actions-inner")).toMatch(/display:\s*inline-flex/);
    // Every hover/focus rule for these buttons may change colour and opacity
    // and nothing else: padding, border-WIDTH or font-size would reflow the
    // row under the pointer.
    for (const selector of [
      ".pr-browser-row:hover .pr-browser-row-actions button,\n.pr-browser-row:focus-within .pr-browser-row-actions button,\n.pr-browser-row.active .pr-browser-row-actions button",
      ".pr-browser-row-actions button:hover,\n.pr-browser-row-actions button:focus-visible",
    ]) {
      const body = ruleBody(selector);
      expect(body, selector).not.toMatch(/padding|font-size|border-width|border:/);
    }
  });
});

// Loader spacing (browse-polish item 3): the three pieces of Spinner.tsx are
// spaced from shared tokens, and each surface declares its own content inset
// ONCE so every loader inside it inherits the alignment.
describe("loader spacing tokens", () => {
  it("defines the loader spacing tokens once each, by VALUE", () => {
    // By value, not just by name: `toContain("--loading-gap:")` survives any
    // mutation of the number it names, which is the only thing the token is
    // for. These four numbers ARE the spacing, and three of them are declared
    // exactly once (`--loading-inset` is a default plus a per-surface
    // override, pinned in its own test below).
    expect(tokenValues("--loading-gap")).toEqual(["8px"]);
    expect(tokenValues("--loading-gap-tight")).toEqual(["5px"]);
    expect(tokenValues("--skeleton-row-height")).toEqual(["32px"]);
    expect(tokenValues("--loading-inset")[0]).toBe("0px");
  });

  it("leaves no loader with its own literal spacing", () => {
    // F6: every remaining hard-coded gap between a spinner and its text.
    expect(ruleBody(".pr-loading")).toMatch(/gap:\s*var\(--loading-gap\)/);
    expect(ruleBody(".settings-storage-repo-state")).toMatch(/gap:\s*var\(--loading-gap-tight\)/);
  });

  it("start-aligns a loader that stands in for left-aligned content", () => {
    // F4: Settings → Storage had no modifier, so `.loading-line`'s
    // pane-centring put its spinner at x=593 while the section's own content
    // begins at 447. The start-aligned variant is shared, not a new class per
    // site.
    const inline = ruleBody(".loading-line-inline");
    expect(inline).toMatch(/justify-content:\s*flex-start/);
    expect(read("components/SettingsStorage.tsx")).toContain(
      'className="settings-hint loading-line-inline"',
    );
  });

  it("spaces a loading line's spinner from its text, and insets it like its container", () => {
    const line = ruleBody(".loading-line");
    expect(line).toMatch(/gap:\s*var\(--loading-gap\)/);
    expect(line).toMatch(/padding-inline:\s*var\(--loading-inset\)/);
  });

  it("spaces a button's spinner from its label with the tight token", () => {
    expect(ruleBody(".btn-progress-slot")).toMatch(/gap:\s*var\(--loading-gap-tight\)/);
  });

  it("uses one rule and one token for a bare inline spinner before its text", () => {
    // These were two separate rules with two different literals (4px and 5px)
    // for the same relationship.
    expect(ruleBody(".unplaced-threads-pending .spinner,\n.pr-title-text .spinner")).toMatch(
      /margin-right:\s*var\(--loading-gap-tight\)/,
    );
  });

  it("sizes and insets the skeleton rows like the rows they stand in for", () => {
    const skeleton = ruleBody(".skeleton-row");
    expect(skeleton).toMatch(/padding:\s*\d+px var\(--loading-inset\)/);
    expect(skeleton).toMatch(/min-height:\s*var\(--skeleton-row-height\)/);
  });

  it("has each surface declare its own content inset once, for every loader in it", () => {
    // The dashboard's table cells are inset 8px and the finder's result rows
    // 12px; a loader that stood in for either used to start at the container's
    // own edge instead.
    expect(ruleBody(".pr-browser")).toMatch(/--loading-inset:\s*8px/);
    expect(ruleBody(".pr-selector")).toMatch(/--loading-inset:\s*12px/);
    // F6: the inbox never set one, so its skeleton rows and "Loading review
    // data…" line fell back to the root's 0 and started 8px left of the cards
    // they stand in for (`.inbox-item-head` is padded 8px).
    expect(ruleBody(".inbox-panel")).toMatch(/--loading-inset:\s*8px/);
    expect(ruleBody(".inbox-item-head")).toMatch(/padding:\s*\d+px 8px/);
    // And counted ONCE: a container that both declares the inset and pads
    // itself by it puts its loaders 16px in. Only the loaders consume it, so
    // this box's own padding is vertical.
    expect(ruleBody(".inbox-list-loading")).toMatch(/padding-block:\s*\d+px/);
    expect(ruleBody(".inbox-list-loading")).not.toMatch(/padding:\s/);
    expect(ruleBody(".pr-browser-loading")).not.toMatch(/padding/);
    expect(ruleBody(".pr-browser-table td")).toMatch(/padding:\s*\d+px 8px/);
    expect(ruleBody(".pr-result")).toMatch(/padding:\s*\d+px 12px/);
    // The status lines themselves (loader or prose) share that inset.
    expect(ruleBody(".pr-browser-status")).toMatch(/padding-inline:\s*var\(--loading-inset\)/);
    expect(ruleBody(".pr-selector-status")).toMatch(/padding-inline:\s*var\(--loading-inset\)/);
  });

  it("styles the help modal's key column with accent color", () => {
    expect(ruleBody(".help dt")).toMatch(/color:\s*var\(--accent\)/);
  });
});

describe("Phase 7 — shell scoping and overlay scrollbars (spec §3.3, §3.5)", () => {
  const shellCss = readFileSync(join(dirname(__filename), "styles", "shell.css"), "utf-8");

  it("carries the Deferred: vibrancy comment pointing to spec §3.5", () => {
    expect(shellCss).toMatch(/Deferred: vibrancy/i);
    expect(shellCss).toMatch(/spec §3\.5/i);
  });

  it('scopes overlay scrollbars to html[data-shell="desktop"] only', () => {
    const sb = ruleBody('html[data-shell="desktop"] ::-webkit-scrollbar');
    expect(sb).toMatch(/width:\s*8px/);
    expect(sb).toMatch(/height:\s*8px/);

    const track = ruleBody('html[data-shell="desktop"] ::-webkit-scrollbar-track');
    expect(track).toMatch(/background:\s*transparent/);

    const thumb = ruleBody('html[data-shell="desktop"] ::-webkit-scrollbar-thumb');
    expect(thumb).toMatch(
      /background:\s*color-mix\(in srgb,\s*var\(--text\)\s*25%,\s*transparent\)/,
    );
    expect(thumb).toMatch(/border-radius:\s*4px/);
  });

  it('disables text selection on chrome under html[data-shell="desktop"]', () => {
    expect(css).toMatch(
      /html\[data-shell="desktop"\]\s+\.tb-toolbar[^{]*\{[^}]*user-select:\s*none/s,
    );
    expect(css).toMatch(/html\[data-shell="desktop"\]\s+\.sidebar[^{]*\{[^}]*user-select:\s*none/s);
  });

  it("ships zero --glass-* tokens and zero backdrop-filter declarations across all styles", () => {
    expect(css).not.toContain("--glass");
    expect(css).not.toContain("backdrop-filter");
  });

  it("gives macOS desktop a 52px unified toolbar with concentric corner padding, restores 16px in fullscreen, and dims when inactive", () => {
    expect(ruleBody(".tb-toolbar")).toMatch(
      /padding:\s*0\s+var\(--toolbar-pad-end,\s*var\(--space-5\)\)\s+0\s+var\(--toolbar-pad-start,\s*var\(--space-5\)\)/,
    );
    const macRule = ruleBody('html[data-shell="desktop"][data-platform="macos"]', shellCss);
    expect(macRule).toMatch(/--toolbar-h:\s*52px/);
    expect(macRule).toMatch(/--toolbar-pad-start:\s*88px/);
    expect(macRule).toMatch(/--toolbar-pad-end:\s*var\(--space-6\)/);
    expect(
      ruleBody('html[data-shell="desktop"][data-platform="macos"][data-fullscreen]', shellCss),
    ).toMatch(/--toolbar-pad-start:\s*var\(--space-6\)/);
    expect(
      ruleBody(
        'html[data-shell="desktop"][data-platform="macos"][data-window-inactive] .tb-toolbar > *',
        shellCss,
      ),
    ).toMatch(/opacity:\s*0\.72/);
  });
});

describe("Phase 7 — typography polish (spec §3.5)", () => {
  it("uses 13px --w-semibold for PR titles, eliminating 15px UI text", () => {
    const title = ruleBody(".pr-title");
    expect(title).toMatch(/font-size:\s*(13px|var\(--fs-body\))/);
    expect(title).toMatch(/font-weight:\s*var\(--w-semibold\)/);
  });

  it("uses 13px --w-semibold for dialog and sheet titles", () => {
    const settingsHead = ruleBody(".settings-dialog-header h2");
    expect(settingsHead).toMatch(/font-size:\s*13px/);
    expect(settingsHead).toMatch(/font-weight:\s*var\(--w-semibold\)/);

    const sheetHead = ruleBody(".sheet-head h2,\n.sheet-head h3");
    expect(sheetHead).toMatch(/font-size:\s*(13px|var\(--fs-body\))/);
    expect(sheetHead).toMatch(/font-weight:\s*var\(--w-semibold\)/);
  });

  it("keeps --w-semibold on markdown headings in conversation, now sized above body text", () => {
    // Superseded, deliberately. This test used to assert ONE shared rule sizing
    // h1/h2/h3 at 13px — identical to `.comment-body` itself, which is why a
    // heading was indistinguishable from body text. See
    // `docs/superpowers/specs/2026-09-22-github-flavored-markdown-rendering-design.md`
    // §3.4. The weight half of the original intent still holds and is kept here;
    // the size scale is asserted in `styles/commentBody.test.ts`.
    for (const level of [1, 2, 3]) {
      const heading = ruleBody(`.comment-body h${String(level)}`);
      expect(heading).toMatch(/font-weight:\s*var\(--w-semibold\)/);
      expect(heading).toMatch(/font-size:\s*[\d.]+em/);
      expect(heading).not.toMatch(/font-size:\s*13px/);
    }
  });

  it("keeps markdown body in conversation at 13px/1.5", () => {
    const convoCss = readFileSync(join(dirname(__filename), "styles", "conversation.css"), "utf-8");
    const bodyMatch = /(?:^|\n)\.comment-body\s*\{([^}]*)\}/.exec(convoCss)?.[1];
    expect(bodyMatch).toBeTruthy();
    expect(bodyMatch).toMatch(/font-size:\s*13px/);
    expect(bodyMatch).toMatch(/line-height:\s*1\.5/);
  });

  it("leaves no 15px font-size declarations anywhere in the stylesheet", () => {
    const noCommentsCss = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(noCommentsCss).not.toMatch(/font-size:\s*15px/);
  });

  describe("sticky hunk header styles", () => {
    it("sticks hunk-head rows (not cells) with opaque background and z-index", () => {
      // position:sticky must live on the ROW: sticky table cells do not stick
      // in Chromium, while sticky rows do.
      const head = ruleBody(".hunk-head");
      expect(head).toMatch(/position:\s*sticky/);
      expect(head).toMatch(/top:\s*0/);
      expect(head).toMatch(/z-index:\s*5/);
      expect(head).toMatch(/background:\s*var\(--bg-raised\)/);

      const td = ruleBody(".hunk-head td");
      expect(td).not.toMatch(/position:\s*sticky/);
      expect(td).toMatch(/background:\s*var\(--bg-raised\)/);

      const cells = ruleBody(".hunk-head td.num");
      expect(cells).toMatch(/background:\s*var\(--bg-raised\)/);

      const folderTd = ruleBody(".file-section .hunk-head td");
      expect(folderTd).toMatch(/top:\s*0/);

      // Folder view: locked 37px file head (--file-section-head-h) with hunks sticking below it.
      expect(css).toMatch(/--file-section-head-h:\s*37px/);
      expect(ruleBody(".file-section-head")).toMatch(/height:\s*var\(--file-section-head-h\)/);
      expect(ruleBody(".file-section tr.hunk-head")).toMatch(/top:\s*var\(--file-section-head-h\)/);
    });
  });

  describe("diff horizontal scrolling and nowrap container behavior", () => {
    it("keeps .diff-table-wrap a non-scroll container so CSS sticky keeps working", () => {
      const wrap = ruleBody(".diff-table-wrap");
      expect(wrap).not.toMatch(/overflow-x:\s*auto/);
      expect(wrap).not.toMatch(/overflow:\s*auto/);
      expect(wrap).toMatch(/position:\s*relative/);
    });

    it("scrolls both axes on .diff (one native bar per file, sticky context)", () => {
      expect(ruleBody(".diff")).toMatch(/overflow:\s*auto/);
    });

    it("sizes table.diff-table.nowrap to max-content with min-width 100%", () => {
      const nowrapTable = ruleBody("table.diff-table.nowrap");
      expect(nowrapTable).toMatch(/width:\s*max-content/);
      expect(nowrapTable).toMatch(/min-width:\s*100%/);
    });

    it("keeps nowrap lines from scrolling independently in .code-body", () => {
      const nowrapBody = ruleBody(".diff-table.nowrap td.code .code-body");
      expect(nowrapBody).toMatch(/white-space:\s*pre/);
      expect(nowrapBody).toMatch(/overflow-wrap:\s*normal/);
      expect(nowrapBody).not.toMatch(/overflow-x:\s*auto/);
    });

    it("constrains table.diff-table.split.nowrap to 100% width and prevents per-line code-body scrolling", () => {
      const splitNowrapTable = ruleBody("table.diff-table.split.nowrap");
      expect(splitNowrapTable).toMatch(/width:\s*100%/);
      expect(splitNowrapTable).toMatch(/min-width:\s*0/);

      const splitCode = ruleBody("table.diff-table.split.nowrap td.code");
      expect(splitCode).toMatch(/overflow:\s*hidden/);

      const leftBody = ruleBody("table.diff-table.split.nowrap td.code.left .code-body");
      expect(leftBody).toMatch(
        /transform:\s*translateX\(calc\(-1 \* var\(--split-scroll-left,\s*0px\)\)\)/,
      );

      const rightBody = ruleBody("table.diff-table.split.nowrap td.code.right .code-body");
      expect(rightBody).toMatch(
        /transform:\s*translateX\(calc\(-1 \* var\(--split-scroll-right,\s*0px\)\)\)/,
      );

      const scrollbars = ruleBody(".split-scrollbars");
      expect(scrollbars).toMatch(/position:\s*sticky/);
      expect(scrollbars).toMatch(/bottom:\s*0/);
    });

    it("CommitViewer reuses DiffPane's diff-table CSS (no separate .diffTable or .codeCell rules)", () => {
      const commitCss = read("components/CommitViewer.module.css");
      expect(commitCss).not.toMatch(/\.diffTable\b/);
      expect(commitCss).not.toMatch(/\.codeCell\b/);
    });

    it("keeps the hunk head's @@ text selectable, and only purr's note out of the copy", () => {
      const unselectable = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
        .filter((rule) => /user-select:\s*none/.test(rule[2] ?? ""))
        .flatMap((rule) => (rule[1] ?? "").split(",").map((sel) => sel.trim()))
        .filter((sel) => sel.includes("hunk-head"));
      expect(unselectable).toEqual([".hunk-head-note"]);
    });

    it("isolates split view column selection via data-selecting-side", () => {
      const leftSelectingRule = ruleBody(
        'table.diff-table.split[data-selecting-side="LEFT"] td.code.right,\ntable.diff-table.split[data-selecting-side="LEFT"] td.code[data-side="RIGHT"]',
      );
      expect(leftSelectingRule).toMatch(/user-select:\s*none/);

      const rightSelectingRule = ruleBody(
        'table.diff-table.split[data-selecting-side="RIGHT"] td.code.left,\ntable.diff-table.split[data-selecting-side="RIGHT"] td.code[data-side="LEFT"]',
      );
      expect(rightSelectingRule).toMatch(/user-select:\s*none/);
    });
  });

  describe("PR details chevron trigger alignment", () => {
    it("left-aligns .tb-details-btn at capsule start", () => {
      const btn = ruleBody(".tb-details-btn");
      expect(btn).not.toMatch(/margin-left:\s*auto/);
      expect(ruleBody(".tb-capsule-meta")).toMatch(/margin-left:\s*auto/);
      expect(() => ruleBody(".tb-details-btn::before")).toThrow();
    });

    it("styles .tb-progress-bar as a native progress bar inside the toolbar capsule", () => {
      const bar = ruleBody(".tb-progress-bar");
      expect(bar).toMatch(/width:\s*40px/);
      expect(bar).toMatch(/height:\s*5px/);
      expect(bar).toMatch(/border-radius:\s*999px/);

      const span = ruleBody(".tb-progress-bar span");
      expect(span).toMatch(/background:\s*var\(--green\)/);
    });
  });

  describe("capsule metadata chip colors", () => {
    it("does not force color: inherit on capsule metadata chips", () => {
      expect(ruleBody(".tb-capsule-meta .chip,\n.tb-capsule-meta .reviewer-pill")).not.toMatch(
        /color:\s*inherit/,
      );
    });

    it("pins status colors for checks, court, and offline chips", () => {
      expect(ruleBody(".checks-chip-failure")).toMatch(/color:\s*var\(--red\)/);
      expect(ruleBody(".checks-chip-running")).toMatch(/color:\s*var\(--yellow\)/);
      expect(ruleBody(".court-yours")).toMatch(/color:\s*var\(--accent\)/);
      expect(ruleBody(".offline-chip")).toMatch(/color:\s*var\(--yellow\)/);
    });
  });

  describe("churn breakdown tooltip colors", () => {
    it("keeps .churn .plus and .churn-widget .plus pinned to --green", () => {
      expect(ruleBody(".churn .plus")).toMatch(/color:\s*var\(--green\)/);
      expect(ruleBody(".churn-widget .plus")).toMatch(/color:\s*var\(--green\)/);
    });
  });

  describe("Task 4 — toolbar shrink contract and sessions slot", () => {
    it("styles .tb-sessions-slot as flex: none", () => {
      expect(ruleBody(".tb-sessions-slot")).toMatch(/flex:\s*none/);
    });

    it("defines container-type: inline-size on .tb-centre", () => {
      expect(ruleBody(".tb-centre")).toMatch(/container-type:\s*inline-size/);
    });

    it("stacks .tb-toolbar above sticky file banners so popovers paint over content", () => {
      expect(ruleBody(".tb-toolbar")).toMatch(/z-index:\s*(20|var\(--z-sticky\))/);
    });

    it("pins min-width: 96px and flex: 0 1 auto on .tb-capsule .pr-title so unused capsule space remains draggable", () => {
      const rule = ruleBody(".tb-capsule .pr-title");
      expect(rule).toMatch(/min-width:\s*96px/);
      expect(rule).toMatch(/flex:\s*0\s+1\s+auto/);
    });

    it("tightens capsule spacing below 760px so progress never spills", () => {
      expect(css).toMatch(/@container\s+tb-centre\s*\(\s*max-width:\s*760px\s*\)/);
      expect(css).toMatch(/\.tb-capsule \.tb-progress-bar\s*{\s*width:\s*40px/);
    });

    it("enforces ordered removal container queries with a > r > c", () => {
      const containerRegex =
        /@container\s+tb-centre\s*\(\s*max-width:\s*(\d+)px\s*\)\s*{\s*([^{]+?)\s*{\s*display:\s*none;?\s*}\s*}/g;
      const map: Record<string, number> = {};
      let match;
      while ((match = containerRegex.exec(css)) !== null) {
        const threshold = parseInt(match[1]!, 10);
        const selector = match[2]!.trim();
        map[selector] = threshold;
      }
      expect(map).toEqual({
        ".tb-author": expect.any(Number),
        ".tb-capsule .pr-repo-muted": expect.any(Number),
        ".tb-capsule-meta .court-chip": expect.any(Number),
      });
      const a = map[".tb-author"]!;
      const r = map[".tb-capsule .pr-repo-muted"]!;
      const c = map[".tb-capsule-meta .court-chip"]!;
      expect(a).toBeGreaterThan(r);
      expect(r).toBeGreaterThan(c);

      expect(css).not.toMatch(/@container[^{]*{[^}]*\.churn\s*{[^}]*display:\s*none/);
      expect(css).not.toMatch(/@container[^{]*{[^}]*\.checks-chip[^{]*{\s*display:\s*none/);
      expect(css).not.toMatch(/@container[^{]*{[^}]*\.tb-progress-group[^{]*{\s*display:\s*none/);
      expect(css).not.toMatch(/@container[^{]*{[^}]*\.tb-details-btn[^{]*{\s*display:\s*none/);
      expect(css).not.toMatch(/@container[^{]*{[^}]*\.pr-state-chip[^{]*{\s*display:\s*none/);
      expect(css).not.toMatch(/@container[^{]*{[^}]*\.offline-chip[^{]*{\s*display:\s*none/);
    });

    it("declares min-width: 960px on the shell root rule", () => {
      expect(ruleBody("#root")).toMatch(/min-width:\s*960px/);
    });
  });
});

describe("jump bar at narrow widths", () => {
  const jumpBarCss = read("components/JumpBar.module.css");

  it("is an inline-size container named jumpbar", () => {
    const bar = ruleBody(".jumpbar", jumpBarCss);
    expect(bar).toMatch(/container-type:\s*inline-size/);
    expect(bar).toMatch(/container-name:\s*jumpbar/);
  });

  it("clips the path at its own edge instead of painting it under the actions", () => {
    const path = ruleBody(".jumpbar .jb-path", jumpBarCss);
    expect(path).toMatch(/overflow-x:\s*clip/);
    // `hidden` would clip a focused segment's ring above and below.
    expect(path).not.toMatch(/overflow(-y)?:\s*hidden/);
    expect(path).toMatch(/padding:\s*0 4px/);
    expect(path).toMatch(/margin:\s*0 -4px/);
  });

  // Weights a million apart: flexbox shrinks by weight x size, and a smaller
  // ratio took a fraction of a pixel from the file name early (enough to
  // ellipsize it) while the others still had room to give.
  const weight = (selector: string): number =>
    Number(/flex(?:-shrink)?:\s*(?:\d+\s+)?(\d+)/.exec(ruleBody(selector, jumpBarCss))?.[1]);

  it("gives way the chips first, then the commit and folder crumbs, and the file name last", () => {
    const chip = weight(".jumpbar .jb-path .jb-chip");
    const crumb = weight(".jb-crumb");
    const file = weight(".jumpbar .jb-path .jb-file-btn");
    expect(file).toBe(1);
    expect(crumb / file).toBeGreaterThanOrEqual(1e6);
    expect(chip / crumb).toBeGreaterThanOrEqual(1e6);
  });

  it("shrinks a chip to nothing, and a crumb to its icon, never to a sliver of it", () => {
    const chip = ruleBody(".jumpbar .jb-path .jb-chip", jumpBarCss);
    expect(chip).toMatch(/min-width:\s*0/);
    // No box shrinks past its own padding: the chip's is its text's.
    expect(chip).toMatch(/padding:\s*0;/);
    expect(ruleBody(".jb-chip-text", jumpBarCss)).toMatch(/padding:\s*0 7px/);
    // The global chip is a flex box, whose text never ellipsizes.
    expect(chip).toMatch(/display:\s*inline-block/);
    expect(chip).toMatch(/text-overflow:\s*ellipsis/);
    const crumb = ruleBody(".jb-crumb", jumpBarCss);
    expect(crumb).toMatch(/min-width:\s*58px/);
    // A separator shrunk with its segment painted half a chevron.
    expect(ruleBody(".jb-crumb .jb-sepc", jumpBarCss)).toMatch(/flex:\s*none/);
    expect(ruleBody(".jumpbar .jb-path .jb-seg-label", jumpBarCss)).toMatch(
      /text-overflow:\s*ellipsis/,
    );
  });

  it("drops the crumbs whole below a 760px bar", () => {
    expect(jumpBarCss).toMatch(
      /@container\s+jumpbar\s*\(\s*max-width:\s*760px\s*\)\s*{\s*\.jb-crumb\s*{\s*display:\s*none;?\s*}\s*}/,
    );
  });

  it("moves the display toggles into the ⋯ menu below a 960px bar", () => {
    expect(ruleBody(".jb-more", jumpBarCss)).toMatch(/display:\s*none/);
    const narrow = /@container\s+jumpbar\s*\(\s*max-width:\s*960px\s*\)\s*{([\s\S]*?)\n}/.exec(
      jumpBarCss,
    )?.[1];
    expect(narrow).toMatch(/\.jb-secondary\s*{\s*display:\s*none;?\s*}/);
    expect(narrow).toMatch(/\.jb-more\s*{\s*display:\s*inline-flex;?\s*}/);
  });

  it("never shrinks the file path's copy button", () => {
    expect(ruleBody(".jb-copy", jumpBarCss)).toMatch(/flex:\s*none/);
  });

  it("drops the long half of the action labels below a 1200px bar", () => {
    expect(jumpBarCss).toMatch(
      /@container\s+jumpbar\s*\(\s*max-width:\s*1200px\s*\)\s*{\s*\.jb-long\s*{\s*display:\s*none;?\s*}\s*}/,
    );
  });
});

// A reviewed line (line-level marks) reads as "done" by two paint-only cues:
// its code cell drops the add/del tint and its gutter cell carries a ✓.
// Nothing about it may take room — marking a line must never reflow it — and
// it may not fade the line either.
describe("reviewed lines", () => {
  const reviewedRules = [
    ...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]*data-reviewed[^{}]*)\{([^}]*)\}/g),
  ];

  it("never fades a reviewed line, and never changes its box", () => {
    expect(reviewedRules.length).toBeGreaterThan(0);
    for (const [, selector, body] of reviewedRules) {
      expect(body, selector).not.toMatch(
        /opacity|padding|margin|width|height|font-size|line-height:/,
      );
    }
  });

  it("drops the add/del tint on a reviewed code cell, unified and split", () => {
    for (const selector of [
      'tr.add:where([data-reviewed="true"]) td.code',
      'tr.del:where([data-reviewed="true"]) td.code',
      'td.code.add:where([data-reviewed="true"])',
      'td.code.del:where([data-reviewed="true"])',
    ]) {
      expect(css, selector).toContain(selector);
    }
    expect(ruleBody('td.code.del:where([data-reviewed="true"])')).toMatch(/background:\s*none/);
  });

  it("orders the untint after the base tints but before selection and moved-code shading", () => {
    const untint = css.indexOf('td.code.del:where([data-reviewed="true"])');
    expect(untint).toBeGreaterThan(css.indexOf("td.code.del {"));
    expect(untint).toBeLessThan(css.indexOf("table.diff-table tr.range-selected td.code"));
    expect(untint).toBeLessThan(css.indexOf("td.code.moved-code-source-line"));
  });

  it("keeps the changed-word emphasis on a reviewed line", () => {
    for (const [, selector] of reviewedRules) expect(selector).not.toContain("intraline");
  });

  it("marks a reviewed gutter cell with an absolutely placed ✓ in --accent that names itself", () => {
    const check = ruleBody('td.num[data-reviewed="true"]::before');
    expect(check).toMatch(/content:\s*"✓"\s*\/\s*"Reviewed"/);
    expect(check).toMatch(/position:\s*absolute/);
    expect(check).toContain("var(--accent)");
  });

  it("moves the ✓ clear of a blame stripe in the same cell", () => {
    expect(ruleBody('td.num[data-reviewed="true"]:has(> .blame-gutter-stripe)::before')).toMatch(
      /left:\s*calc\(var\(--space-2\)/,
    );
  });

  it("draws the ✓ in the system text color under forced colors", () => {
    expect(css).toMatch(
      /@media \(forced-colors: active\)\s*{\s*td\.num\[data-reviewed="true"\]::before\s*{\s*color:\s*CanvasText;?\s*}\s*}/,
    );
  });
});

// A toast is how a failed action inside a sheet reports itself (the review
// drawer's "Submit failed: …"), so it must paint above the sheet AND its
// backdrop — under the backdrop it reads as nothing having happened. Both
// portal to <body>, so these layers compare directly (Toast.test.tsx pins
// the toast's placement; inside `#root`, no z-index would be enough).
const layer = (block: string, name: string): number =>
  Number(new RegExp(`${name}:\\s*(\\d+);`).exec(block)?.[1]);

describe("toast layering", () => {
  it.each([
    ["light", rootBlock],
    ["dark", darkBlock],
  ])("paints the toast above sheets and their backdrop (%s)", (_theme, block) => {
    const token = /z-index:\s*var\((--z-[a-z-]+)\)/.exec(ruleBody(".toast"))?.[1];
    expect(token).toBeTruthy();
    const toast = layer(block, token!);
    expect(toast).toBeGreaterThan(layer(block, "--z-backdrop"));
    expect(toast).toBeGreaterThan(layer(block, "--z-sheet"));
  });
});

// The hunk's "N left" slot (spec 2026-10-05 §2.8): a fixed box in every state,
// so marking a line never moves the header; kept in view in nowrap.
describe("hunk progress slot", () => {
  it("is a fixed border-box of a token width and fixed height, with tabular figures", () => {
    const slot = ruleBody(".hunk-progress");
    expect(slot).toMatch(/box-sizing:\s*border-box/);
    expect(slot).toMatch(/inline-size:\s*var\(--hunk-progress-width\)/);
    expect(slot).toMatch(/block-size:\s*\d+px/);
    expect(slot).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(slot).toMatch(/white-space:\s*nowrap/);
    expect(tokenValues("--hunk-progress-width").length).toBe(2);
  });

  it("hides when done without giving up its box", () => {
    expect(ruleBody(".hunk-progress.hidden-slot")).toMatch(/visibility:\s*hidden/);
  });

  it("stays in view while nowrap code scrolls sideways", () => {
    const lead = ruleBody("table.diff-table.nowrap:not(.split) .hunk-lead");
    expect(lead).toMatch(/position:\s*sticky/);
    expect(lead).toMatch(/left:\s*0/);
    expect(lead).toMatch(/background:/);
  });
});

describe("button styling and action row fixes", () => {
  it(".btn is an inline-flex container centering labels and icons", () => {
    const btn = ruleBody(".btn");
    expect(btn).toMatch(/display:\s*inline-flex/);
    expect(btn).toMatch(/align-items:\s*center/);
    expect(btn).toMatch(/justify-content:\s*center/);
    expect(btn).toMatch(/gap:\s*var\(--space-2\)/);
    expect(btn).toMatch(/white-space:\s*nowrap/);
  });

  it(".btn-sm provides compact 24px height and typography", () => {
    const btnSm = ruleBody(".btn-sm");
    expect(btnSm).toMatch(/height:\s*24px/);
    expect(btnSm).toMatch(/padding:\s*0 8px/);
    expect(btnSm).toMatch(/font-size:\s*(?:12px|var\(--fs-caption\))/);
  });

  it(".btn-row lays out action buttons right-aligned with standard gap", () => {
    const row = ruleBody(".btn-row");
    expect(row).toMatch(/display:\s*flex/);
    expect(row).toMatch(/align-items:\s*center/);
    expect(row).toMatch(/justify-content:\s*flex-end/);
    expect(row).toMatch(/gap:\s*var\(--space-4\)/);
    expect(row).toMatch(/flex-wrap:\s*wrap/);
  });

  it("comment header controls do not inherit margin-top: 6px", () => {
    const diff = read("styles/diff.css");
    const headerRow = ruleBody(".comment-card header .btn-row", diff);
    expect(headerRow).toMatch(/margin-top:\s*0/);
  });

  it("scope context banner pushes only the first button right", () => {
    const firstBtn = ruleBody(".scope-context-banner button:first-of-type");
    expect(firstBtn).toMatch(/margin-left:\s*auto/);
    const bareBtn = ruleBody(".scope-context-banner button");
    expect(bareBtn).not.toMatch(/margin-left/);
  });

  it("drawer actions does not apply margin-left: auto to all buttons", () => {
    const reviewBarCss = read("components/ReviewBar.module.css");
    const submitRow = ruleBody(".drawer-submit-row", reviewBarCss);
    expect(submitRow).toMatch(/justify-content:\s*flex-end/);
    expect(reviewBarCss).not.toMatch(/\.drawer-actions\s+button[^{]*\{[^}]*margin-left:\s*auto/);
  });

  it("submit review popper constrains long pending-comment file paths without horizontal scroll", () => {
    const reviewBarCss = read("components/ReviewBar.module.css");
    const sheetCss = read("ui/Sheet/Sheet.module.css");

    const sheetReview = ruleBody(".review", sheetCss);
    expect(sheetReview).toMatch(/overflow-y:\s*auto/);
    expect(sheetReview).toMatch(/overflow-x:\s*hidden/);

    const pendingList = ruleBody(".review-bar-pending", reviewBarCss);
    expect(pendingList).toMatch(/overflow-y:\s*auto/);
    expect(pendingList).toMatch(/overflow-x:\s*hidden/);
    expect(pendingList).not.toMatch(/\boverflow:\s*auto/);

    const head = ruleBody(".review-bar-pending-head", reviewBarCss);
    expect(head).toMatch(/min-width:\s*0/);

    const loc = ruleBody(".review-bar-pending-loc", reviewBarCss);
    expect(loc).toMatch(/min-width:\s*0/);
    expect(loc).toMatch(/overflow-wrap:\s*anywhere/);
  });

  it("inbox.css replaces invalid --space-xs token with --space-2", () => {
    const inbox = read("styles/inbox.css");
    expect(inbox).not.toContain("var(--space-xs)");
    expect(ruleBody(".inbox-detail .comment-card header", inbox)).toMatch(
      /gap:\s*var\(--space-2\)/,
    );
  });

  it("merge-start split button matches standard 28px button height", () => {
    const mergeStart = ruleBody(".merge-start");
    expect(mergeStart).toMatch(/height:\s*28px/);
    expect(mergeStart).toMatch(/font-size:\s*13px/);
  });

  it(".btn-ghost has --control-bg hover fill matching toggle ghost", () => {
    const ghostHover = ruleBody(".btn-ghost:hover");
    expect(ghostHover).toContain("var(--control-bg)");
  });

  it(".btn-labelled, .btn-progress-slot, and .tb-btn-return are centered", () => {
    expect(ruleBody(".btn-labelled")).toMatch(/justify-content:\s*center/);
    expect(ruleBody(".btn-progress-slot")).toMatch(/justify-content:\s*center/);
    expect(ruleBody(".tb-btn-return")).toMatch(/justify-content:\s*center/);
  });

  it(".btn-danger styles danger button with red border/text at rest and filled on hover", () => {
    const danger = ruleBody(".btn-danger");
    expect(danger).toContain("var(--red)");
    const dangerHover = ruleBody(".btn-danger:hover, .btn-danger:focus-visible");
    expect(dangerHover).toContain("var(--red)");
    expect(dangerHover).toContain("var(--red-fg)");
  });

  it(".btn-row-tight and .btn-row-start provide tight gap and left alignment", () => {
    expect(ruleBody(".btn-row-tight")).toMatch(/gap:\s*var\(--space-2\)/);
    expect(ruleBody(".btn-row-start")).toMatch(/justify-content:\s*flex-start/);
  });

  it(".btn[hidden] hides the button and .btn .spinner uses currentColor", () => {
    expect(ruleBody(".btn[hidden]")).toMatch(/display:\s*none/);
    expect(ruleBody(".btn .spinner")).toMatch(/color:\s*currentColor/);
  });

  describe("suggestion diff and inbox excerpt row tinting", () => {
    it("styles suggestion diff and inbox excerpt code cells with --add-bg and --del-bg", () => {
      const inbox = read("styles/inbox.css");
      const addCode = ruleBody(
        ".inbox-excerpt tr.excerpt-add .excerpt-code,\n.suggestion-diff tr.excerpt-add .excerpt-code",
        inbox,
      );
      expect(addCode).toMatch(/background:\s*var\(--add-bg\)/);

      const delCode = ruleBody(
        ".inbox-excerpt tr.excerpt-del .excerpt-code,\n.suggestion-diff tr.excerpt-del .excerpt-code",
        inbox,
      );
      expect(delCode).toMatch(/background:\s*var\(--del-bg\)/);
    });

    it("styles suggestion diff and inbox excerpt gutter cells with --add-gutter and --del-gutter", () => {
      const inbox = read("styles/inbox.css");
      const addGutter = ruleBody(
        ".inbox-excerpt tr.excerpt-add .excerpt-num,\n.inbox-excerpt tr.excerpt-add .excerpt-sign,\n.suggestion-diff tr.excerpt-add .excerpt-num,\n.suggestion-diff tr.excerpt-add .excerpt-sign",
        inbox,
      );
      expect(addGutter).toMatch(/background:\s*var\(--add-gutter\)/);

      const delGutter = ruleBody(
        ".inbox-excerpt tr.excerpt-del .excerpt-num,\n.inbox-excerpt tr.excerpt-del .excerpt-sign,\n.suggestion-diff tr.excerpt-del .excerpt-num,\n.suggestion-diff tr.excerpt-del .excerpt-sign",
        inbox,
      );
      expect(delGutter).toMatch(/background:\s*var\(--del-gutter\)/);
    });

    it("resets border on suggestion-diff and inbox-excerpt cells so comment-body table styles do not bleed through", () => {
      const inbox = read("styles/inbox.css");
      const cellRule = ruleBody(".inbox-excerpt td,\n.suggestion-diff td", inbox);
      expect(cellRule).toMatch(/border:\s*none/);
    });

    it("tints inbox-excerpt anchor cells with yellow mix across all columns", () => {
      const inbox = read("styles/inbox.css");
      const anchor = ruleBody(
        ".inbox-excerpt tr.excerpt-anchor .excerpt-num,\n.inbox-excerpt tr.excerpt-anchor .excerpt-sign,\n.inbox-excerpt tr.excerpt-anchor .excerpt-code",
        inbox,
      );
      expect(anchor).toMatch(
        /background:\s*color-mix\(in srgb, var\(--yellow\) 22%, transparent\)/,
      );
    });
  });

  describe("selection occurrence marks", () => {
    it("defines --occurrence-bg once for both modes and styles mark.occurrence without layout shift", () => {
      expect(rootBlock).toContain("--occurrence-bg:");
      const diff = read("styles/diff.css");
      const rule = ruleBody("mark.occurrence", diff);
      expect(rule).toMatch(/background:\s*var\(--occurrence-bg\)/);
      expect(rule).toMatch(/color:\s*inherit/);
      expect(rule).not.toMatch(/padding|border/);
      expect(diff).not.toContain("::highlight(purr-occurrence)");
    });
  });

  describe("inspector inbox comment header controls", () => {
    it("scopes inspector panel header button hiding to direct > header so comment-card header controls stay visible", () => {
      const inspector = read("styles/inspector.css");
      expect(inspector).not.toMatch(/\.insp\s+\.inbox-panel\s+header\s+button/);
      expect(inspector).not.toMatch(/\.insp\s+\.notes-panel\s+header\s+button/);
      expect(
        ruleBody(
          ".insp .inbox-panel > header button,\n.insp .notes-panel > header button",
          inspector,
        ),
      ).toMatch(/display:\s*none/);

      const inbox = read("styles/inbox.css");
      expect(inbox).not.toMatch(/^\.inbox-panel\s+header\s*\{/m);
      expect(ruleBody(".inbox-panel > header", inbox)).toMatch(/justify-content:\s*space-between/);
    });

    it("lifts comment-controls menu positioner to --z-popover-layer so menus open above Sheet and InboxPanel", () => {
      const controlsCss = read("components/CommentControls.module.css");
      expect(ruleBody(".menu-layer", controlsCss)).toMatch(/z-index:\s*var\(--z-popover-layer\)/);
    });
  });

  describe("markdown editor base textarea surface and PR description editor sizing", () => {
    it("gives every MarkdownEditor textarea and preview a full-width themed base surface at zero wrapper specificity", () => {
      const editor = read("styles/editor.css");
      const baseTextarea = ruleBody(":where(.md-editor-body) textarea", editor);
      expect(baseTextarea).toMatch(/width:\s*100%/);
      expect(baseTextarea).toMatch(/min-height:\s*68px/);
      expect(baseTextarea).toMatch(/font:\s*inherit/);
      expect(baseTextarea).toMatch(/border-radius:\s*var\(--r-control\)/);
      expect(baseTextarea).toMatch(/border:\s*1px solid var\(--border\)/);
      expect(baseTextarea).toMatch(/background:\s*var\(--bg\)/);
      expect(baseTextarea).toMatch(/color:\s*var\(--text\)/);
      expect(baseTextarea).toMatch(/padding:\s*var\(--space-3\) var\(--space-4\)/);
      expect(baseTextarea).toMatch(/resize:\s*vertical/);

      const preview = ruleBody(".md-editor-preview", editor);
      expect(preview).toMatch(/min-height:\s*68px/);
    });

    it("sizes the PR description editor and its preview full-width with a comfortable multi-line min-height", () => {
      const convo = read("styles/conversation.css");
      const textarea = ruleBody(".overview-description-editor textarea", convo);
      expect(textarea).toMatch(/width:\s*100%/);
      expect(textarea).toMatch(/min-height:\s*160px/);
      expect(textarea).toMatch(/font:\s*inherit/);
      expect(textarea).toMatch(/border-radius:\s*var\(--r-control\)/);
      expect(textarea).toMatch(/border:\s*1px solid var\(--border\)/);
      expect(textarea).toMatch(/background:\s*var\(--bg\)/);
      expect(textarea).toMatch(/color:\s*var\(--text\)/);
      expect(textarea).toMatch(/padding:\s*var\(--space-3\) var\(--space-4\)/);
      expect(textarea).toMatch(/resize:\s*vertical/);

      const preview = ruleBody(".overview-description-editor .md-editor-preview", convo);
      expect(preview).toMatch(/min-height:\s*160px/);
    });

    it("indents timeline review editors cleanly without double-indenting the preview box", () => {
      const convo = read("styles/conversation.css");
      const timelineEditor = ruleBody(
        ".timeline-event .md-editor,\n.timeline-event > .btn-row",
        convo,
      );
      expect(timelineEditor).toMatch(/margin:\s*var\(--space-3\) 0 0 20px/);
      expect(ruleBody(".timeline-event .md-editor-preview", convo)).toMatch(/margin:\s*0/);
    });
  });
});
