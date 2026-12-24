import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROLE_CLASSES } from "@purr/highlight";

import { TAB_GROUP_COLOR_CONFIG } from "./lib/tabGroupColors.ts";
import { DARK_FAMILIES, LIGHT_FAMILIES, type ThemeMode } from "./lib/themeFamilies.ts";

// Reads the split stylesheets rather than importing them (vitest doesn't process
// CSS). tokens.css + families.css are read and concatenated for token and
// contrast pin parsing (spec §3.8); all style files are concatenated in exact
// import order to verify whole-app rules and selectors.
const tokensCss = readFileSync(join(dirname(__filename), "styles", "tokens.css"), "utf-8");
const familiesCss = readFileSync(join(dirname(__filename), "styles", "families.css"), "utf-8");
const syntaxCss = readFileSync(join(dirname(__filename), "styles", "syntax.css"), "utf-8");
const tokensAndFamilies = tokensCss + familiesCss;

/** Every `.hl-*` role class rule in syntax.css that sets `color:`, paired with its
 * declared CSS color expression (`var(--...)` or `color-mix(in srgb, ...)`). */
const roleColorRules: { role: string; colorExpr: string }[] = (() => {
  const rules: { role: string; colorExpr: string }[] = [];
  const re = /^\.(hl-[\w-]+)\s*\{([^}]*)\}/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(syntaxCss))) {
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
  "reset.css",
  "tokens.css",
  "families.css",
  "syntax.css",
  "prose.css",
  "dockview-theme.css",
  "diff-canvas.css",
] as const;

const css = STYLES_ORDER.map((file) =>
  readFileSync(join(dirname(__filename), "styles", file), "utf-8"),
).join("\n");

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

/** Hex ("#rrggbb") -> [r, g, b] channel bytes (0-255) — the one place that
 * decodes a hex string; `hue` and `relativeLuminance` below both build on
 * it instead of each parsing `Number.parseInt`/bit-shifts themselves. */
const hexToRgb = (hex: string): [number, number, number] => {
  const n = Number.parseInt(hex.replace("#", ""), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
};

const colorDist = (c1: string, c2: string): number => {
  const [r1, g1, b1] = hexToRgb(c1);
  const [r2, g2, b2] = hexToRgb(c2);
  return Math.hypot(r1 - r2, g1 - g2, b1 - b2);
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

// The shipped families (design doc §3.2) — imported from the same pure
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
  it("declares all 17 known family ids, unique", () => {
    expect(allFamilies).toHaveLength(17);
    expect(new Set(allFamilies.map((f) => f.id)).size).toBe(17);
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
    expect(Object.keys(ghDarkBlock?.props ?? {}).toSorted()).toEqual(
      Object.keys(ghLightBlock?.props ?? {}).toSorted(),
    );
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

// Retired legacy .pr-tab-card / .tb-sessions-* CSS tests removed: TabCard.tsx and SessionsMenu.tsx moved to Panda CSS.

describe("WCAG AA/AA-large contrast — every family x color-vision pair", () => {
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

  // PR tooltips and merge status strips put colored text on raised surfaces.
  it.each(palettes)("$name: card text on --bg-raised clears 4.5:1", ({ props }) => {
    const bgRaised = resolveToken(props, "--bg-raised");
    for (const token of ["--text-muted", "--green", "--red", "--yellow", "--accent", "--purple"]) {
      const ratio = contrastRatio(resolveToken(props, token), bgRaised);
      expect(ratio, `${token} on --bg-raised`).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
    }
  });

  // A reviewed line's ✓ (`td.num[data-reviewed]::before`) is `--text` drawn
  // over the gutter's add/del tint. It is a symbol, not text, so its floor is
  // WCAG 1.4.11's 3:1 for graphical objects; `--text` is already each
  // palette's strongest ink.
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

  it.each(palettes)("$name: --accent-fg on --accent clears its threshold", ({ props }) => {
    const ratio = contrastRatio(
      resolveToken(props, "--accent-fg"),
      resolveToken(props, "--accent"),
    );
    expect(ratio).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
  });

  it.each(palettes)(
    "$name: focused selection secondary text (82% --accent-fg on --accent) clears 4.5:1",
    ({ props }) => {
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
      expect(ratio).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
    },
  );

  it.each(palettes)("$name: --green-fg on --green clears its threshold", ({ props }) => {
    const ratio = contrastRatio(resolveToken(props, "--green-fg"), resolveToken(props, "--green"));
    expect(ratio).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
  });

  it.each(palettes)("$name: --primary-fg on --primary clears its threshold", ({ props }) => {
    const ratio = contrastRatio(
      resolveToken(props, "--primary-fg"),
      resolveToken(props, "--primary"),
    );
    expect(ratio).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
  });

  it.each(palettes)("$name: separates --hl-fn and --hl-type into distinct hues", ({ props }) => {
    expect(resolveToken(props, "--hl-fn").toLowerCase()).not.toBe(
      resolveToken(props, "--hl-type").toLowerCase(),
    );
  });

  // Keep recognizable upstream colors where they meet the same contrast
  // floor as every other family. Some palettes reuse a hue for several roles.
  const sourceColors: Record<string, PropMap> = {
    "github-light": { "--hl-string": "#0a3069", "--hl-type": "#953800" },
    "github-dark": { "--hl-string": "#a5d6ff", "--hl-keyword": "#ff7b72" },
    latte: { "--text": "#4c4f69" },
    mocha: { "--text": "#cdd6f4", "--hl-string": "#a6e3a1", "--hl-type": "#f9e2af" },
    "rose-pine": { "--text": "#e0def4", "--hl-type": "#9ccfd8" },
    "tokyo-night": { "--text": "#c0caf5", "--hl-string": "#9ece6a" },
    gruvbox: { "--text": "#ebdbb2", "--hl-fn": "#fabd2f" },
    "one-dark": { "--hl-type": "#e5c07b" },
  };

  describe.each(palettes)("$name", ({ props, id, vision }) => {
    const source = sourceColors[id];
    if (source && vision === "default") {
      it("keeps the source palette's signature colors", () => {
        for (const [token, expected] of Object.entries(source)) {
          expect(resolveToken(props, token), token).toBe(expected);
        }
      });
    }

    it.each(["add", "del"])("separates %s lines from the canvas and changed words", (kind) => {
      const line = resolveToken(props, `--${kind}-bg`);
      expect(contrastRatio(line, resolveToken(props, "--bg"))).toBeGreaterThanOrEqual(1.13);
      expect(contrastRatio(line, resolveToken(props, `--${kind}-emph`))).toBeGreaterThanOrEqual(
        1.12,
      );
    });

    if (id === "purrsian") {
      it("keeps function calls visibly blue and lighter than adjacent identifiers", () => {
        const fn = resolveToken(props, "--hl-fn");
        const [red, green, blue] = hexToRgb(fn);
        expect(blue - Math.max(red, green)).toBeGreaterThanOrEqual(120);
        expect(contrastRatio(fn, resolveToken(props, "--text"))).toBeGreaterThanOrEqual(1.9);
      });

      it("uses violet for imported types", () => {
        const type = hue(resolveToken(props, "--hl-type"));
        expect(type).toBeGreaterThanOrEqual(270);
        expect(type).toBeLessThanOrEqual(295);
      });
    }
    // Community defaults can reuse hues. Guard common adjacent pairs
    // against collisions without imposing the house hue wheel on them.
    if (source && vision === "default") {
      it("distinguishes imported types from keywords and calls from identifiers", () => {
        for (const [a, b] of [
          ["--hl-keyword", "--hl-type"],
          ["--hl-fn", "--text"],
        ] as const) {
          expect(
            colorDist(resolveToken(props, a), resolveToken(props, b)),
            `${a} vs ${b}`,
          ).toBeGreaterThan(40);
        }
      });
    } else {
      it("separates types from keywords in imports and declarations", () => {
        const type = hue(resolveToken(props, "--hl-type"));
        const keyword = hue(resolveToken(props, "--hl-keyword"));
        expect(hueDistance(type, keyword)).toBeGreaterThanOrEqual(55);
      });

      it("separates chromatic syntax roles from plain text and each other", () => {
        // Comments intentionally use neutral ink. Markdown reuses these roles.
        const text = resolveToken(props, "--text");
        const roles = ["keyword", "fn", "type", "attr", "string", "builtin", "tag"];
        for (const [i, role] of roles.entries()) {
          const color = resolveToken(props, `--hl-${role}`);
          expect(contrastRatio(color, text), `${role} vs text`).toBeGreaterThanOrEqual(1.6);
          for (const other of roles.slice(i + 1)) {
            const otherColor = resolveToken(props, `--hl-${other}`);
            expect(
              hueDistance(hue(color), hue(otherColor)),
              `${role} vs ${other}`,
            ).toBeGreaterThanOrEqual(30);
          }
        }
      });
    }

    const layers = {
      ...props,
      "--hover": "color-mix(in srgb, var(--text) 10%, var(--bg))",
      "--browse": "color-mix(in srgb, var(--accent) 12%, var(--hover))",
      "--session": "color-mix(in srgb, var(--accent) 16%, var(--bg-raised))",
    };

    // Status text appears directly on selected rows and on opaque badges.
    // Exercise both selected-row recipes and the strongest badge fill.
    it.each(["--accent", "--green", "--red", "--yellow", "--purple", "--text-muted"])(
      "keeps %s readable in Browse and the session switcher",
      (tone) => {
        const ink = resolveRgb(props, tone);
        const badge = resolveCssColor(props, `color-mix(in srgb, var(${tone}) 15%, var(--bg))`);
        expect(contrastRatio(ink, badge), "badge").toBeGreaterThanOrEqual(WCAG_AA_TEXT);
        for (const row of ["--browse", "--session"]) {
          expect(contrastRatio(ink, resolveRgb(layers, row)), row).toBeGreaterThanOrEqual(
            WCAG_AA_TEXT,
          );
        }
      },
    );

    it("keeps neutral labels readable over selected rows", () => {
      for (const row of ["--browse", "--session"]) {
        const fill = resolveCssColor(layers, `color-mix(in srgb, var(--text) 6%, var(${row}))`);
        expect(contrastRatio(resolveRgb(props, "--text-muted"), fill), row).toBeGreaterThanOrEqual(
          WCAG_AA_TEXT,
        );
      }
    });

    it("keeps quiet text readable on the active session", () => {
      const quiet = props["--text-quiet"]!;
      const ink = resolveCssColor(layers, quiet.replace("transparent", "var(--session)"));
      expect(contrastRatio(ink, resolveRgb(layers, "--session"))).toBeGreaterThanOrEqual(
        WCAG_AA_TEXT,
      );
    });

    it("keeps active segmented controls readable on raised sheets", () => {
      const surface = resolveCssColor(
        props,
        "color-mix(in srgb, var(--text) 6%, var(--bg-raised))",
      );
      const fill = props["--control-raised"]!.replace("#ffffff", "var(--white)").replace(
        "transparent",
        "var(--track)",
      );
      const control = resolveCssColor(
        { ...props, "--white": "#ffffff", "--track": rgbToHex(...surface) },
        fill,
      );
      expect(contrastRatio(resolveRgb(props, "--text"), control)).toBeGreaterThanOrEqual(
        WCAG_AA_TEXT,
      );
    });

    it("keeps filter hints readable on inset fields", () => {
      const field = resolveCssColor(props, "color-mix(in srgb, var(--text) 6%, var(--bg-sunken))");
      expect(contrastRatio(resolveRgb(props, "--placeholder-color"), field)).toBeGreaterThanOrEqual(
        WCAG_AA_TEXT,
      );
    });

    it("keeps line numbers readable on both gutters", () => {
      expect(ruleBody(".diff-table td.num")).toContain("var(--line-number-color)");
      const ink = resolveToken(props, "--line-number-color");
      for (const gutter of ["--add-gutter", "--del-gutter"]) {
        expect(contrastRatio(ink, resolveToken(props, gutter))).toBeGreaterThanOrEqual(
          WCAG_AA_TEXT,
        );
      }
    });
  });

  it.each(allFamilies)(
    "$id keeps group colors readable and independent of the color-vision setting",
    (family) => {
      const normal = resolvePalette(family, "default");
      const accessible = resolvePalette(family, "colorblind");
      const blue = hue(resolveToken(normal, "--tab-group-blue"));
      expect(hueDistance(blue, 220)).toBeLessThan(25);
      for (const { label, dot, bg, text } of Object.values(TAB_GROUP_COLOR_CONFIG)) {
        expect(resolveCssColor(normal, dot), label).toEqual(resolveCssColor(accessible, dot));
        const fill = resolveCssColor(normal, bg.replace("transparent", "var(--bg-sunken)"));
        expect(contrastRatio(resolveCssColor(normal, text), fill), label).toBeGreaterThanOrEqual(
          WCAG_AA_TEXT,
        );
      }
    },
  );

  it("purr house families pin explicit diff washes and >= 55deg hue separation between --hl-fn, --hl-type, and --hl-attr", () => {
    for (const id of ["purr-light", "purrsian", "purr-dark", "purrgatory"]) {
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

  it.each(palettes)("$name: --red-fg on --red clears its threshold", ({ props }) => {
    const ratio = contrastRatio(resolveToken(props, "--red-fg"), resolveToken(props, "--red"));
    expect(ratio).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
  });

  it("derives syntax contrast coverage from every @purr/highlight ROLE_CLASSES rule in syntax.css", () => {
    expect(roleColorRules.map((r) => r.role).toSorted()).toEqual([...ROLE_CLASSES].toSorted());
  });

  it.each(palettes)(
    "$name: every .hl-* role in syntax.css clears 4.5:1 (AA text) against --bg, --add-bg, and --del-bg",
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
    "$name: every .hl-* role in syntax.css and --text meet the contrast target on --add-emph and --del-emph",
    ({ props }) => {
      const fgs = [{ role: "--text", colorExpr: "var(--text)" }, ...roleColorRules];
      for (const emph of ["--add-emph", "--del-emph"] as const) {
        const bg = resolveRgb(props, emph);
        for (const { role, colorExpr } of fgs) {
          const ratio = contrastRatio(resolveCssColor(props, colorExpr), bg);
          expect(ratio, `${role} (${colorExpr}) on ${emph}`).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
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
    const diff = read("styles/diff-canvas.css");
    expect(ruleBody("mark.find-match", diff)).toMatch(/background:\s*var\(--find-match-bg\)/);
    expect(ruleBody("mark.find-current", diff)).toMatch(/background:\s*var\(--find-current-bg\)/);
    expect(ruleBody("mark.find-current,\nmark.find-current *", diff)).toMatch(
      /color:\s*var\(--text\)/,
    );
  });

  it("distinguishes search and occurrence marks even when their fills resemble a diff tint", () => {
    const diff = read("styles/diff-canvas.css");
    expect(ruleBody("mark.find-match", diff)).toContain(
      "text-decoration: underline solid var(--accent)",
    );
    expect(ruleBody("mark.occurrence", diff)).toContain(
      "text-decoration: underline dotted var(--yellow)",
    );
  });

  it.each(palettes)(
    "$name: every .hl-* role and --text meet the contrast target on occurrence and find-match fills; --text on the current match",
    ({ props }) => {
      const fgs = [{ role: "--text", colorExpr: "var(--text)" }, ...roleColorRules];
      for (const fill of ["--occurrence-bg", "--find-match-bg"] as const) {
        const bg = resolveRgb(props, fill);
        for (const { role, colorExpr } of fgs) {
          const ratio = contrastRatio(resolveCssColor(props, colorExpr), bg);
          expect(ratio, `${role} (${colorExpr}) on ${fill}`).toBeGreaterThanOrEqual(WCAG_AA_TEXT);
        }
      }
      for (const [ink, fill] of [
        ["--accent", "--find-match-bg"],
        ["--yellow", "--occurrence-bg"],
      ] as const) {
        expect(
          contrastRatio(resolveRgb(props, ink), resolveRgb(props, fill)),
          ink,
        ).toBeGreaterThanOrEqual(WCAG_AA_LARGE);
      }
      const current = contrastRatio(
        resolveRgb(props, "--text"),
        resolveRgb(props, "--find-current-bg"),
      );
      expect(current, "--text on --find-current-bg").toBeGreaterThanOrEqual(WCAG_AA_TEXT);
    },
  );
});

describe("find marks drawn over the conversation's text (MatchOverlay)", () => {
  it.each(palettes)("$name: text of every colour keeps 4.5:1 under a mark", ({ props }) => {
    expect(read("components/MatchOverlay.tsx")).toContain('background: "find.matchTint"');
    expect(props["--find-match-tint"]).toBe(
      "color-mix(in srgb, var(--accent) var(--find-match-tint-strength), transparent)",
    );
    const strength = Number.parseFloat(props["--find-match-tint-strength"] ?? "");
    expect(strength).toBeGreaterThan(0);
    const accent = resolveRgb(props, "--accent");
    // The tint lies over the text as well as its background.
    const marked = ([r, g, b]: Rgb): Rgb => [
      mixChannel(accent[0], r, strength),
      mixChannel(accent[1], g, strength),
      mixChannel(accent[2], b, strength),
    ];
    // Inline code's own fill (prose.css): 28% of --border over the surface.
    const border = resolveRgb(props, "--border");
    const codeOn = ([r, g, b]: Rgb): Rgb => [
      mixChannel(border[0], r, 28),
      mixChannel(border[1], g, 28),
      mixChannel(border[2], b, 28),
    ];
    const raised = resolveRgb(props, "--bg-raised");
    const sunken = resolveRgb(props, "--bg-sunken");
    const inks = [
      ...["--text", "--text-muted", "--accent", "--green", "--red"].map((name) => ({
        role: name,
        colorExpr: `var(${name})`,
      })),
      ...roleColorRules,
    ];
    for (const [surface, under] of Object.entries({
      raised,
      sunken,
      "code on raised": codeOn(raised),
      "code on sunken": codeOn(sunken),
    })) {
      // The underline and the outline, which carry the mark where the tint is faint.
      expect(contrastRatio(accent, under), surface).toBeGreaterThanOrEqual(WCAG_AA_LARGE);
      for (const { role, colorExpr } of inks) {
        const ink = marked(resolveCssColor(props, colorExpr));
        expect(contrastRatio(ink, marked(under)), `${role}, ${surface}`).toBeGreaterThanOrEqual(
          WCAG_AA_TEXT,
        );
      }
    }
  });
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

  it("keeps .hl-section, .hl-strong and .hl-emphasis colour-only inside .hl-fence", () => {
    const fenceMetrics = ruleBody(
      ".hl-fence .hl-section,\n.hl-fence .hl-strong,\n.hl-fence .hl-emphasis",
    );
    expect(fenceMetrics).toMatch(/font-weight:\s*normal/);
    expect(fenceMetrics).toMatch(/font-style:\s*normal/);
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
  it(".comment-button reads --comment-pin-bg / --comment-pin-fg instead of a hard-coded white", () => {
    const rule = ruleBody(".comment-button");
    expect(rule).toContain("var(--comment-pin-bg)");
    expect(rule).toContain("var(--comment-pin-fg)");
    expect(rule).not.toMatch(/color:\s*#fff/i);
  });
});

describe("diff canvas gutter line-actions and range selection", () => {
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
    expect(css).toMatch(
      /tr:hover \.line-actions,\s*\n\.line-actions\[data-blame-open\]\s*\{[^}]*display:\s*flex/,
    );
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

  it("keeps the gutter strip mounted while its blame popover is open", () => {
    expect(ruleBody(".line-actions[data-blame-open]")).toMatch(/display:\s*flex/);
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

  it("keeps the diff canvas scrolling", () => {
    expect(ruleBody(".diff")).toMatch(/overflow:\s*auto/);
  });
});

// Loader and chip-cluster spacing tokens: shared across Panda components and the diff canvas.
describe("loader and chip-cluster spacing tokens", () => {
  it("defines the loader and chip-cluster spacing tokens once each, by VALUE", () => {
    expect(tokenValues("--loading-gap")).toEqual(["8px"]);
    expect(tokenValues("--loading-gap-tight")).toEqual(["5px"]);
    expect(tokenValues("--skeleton-row-height")).toEqual(["32px"]);
    expect(tokenValues("--loading-inset")[0]).toBe("0px");
    expect(tokenValues("--chip-cluster-gap")).toEqual(["4px"]);
    expect(tokenValues("--chip-cluster-offset")).toEqual(["8px"]);
  });

  it("styles [data-chip-cluster] from its spacing tokens", () => {
    const diffPane = read("components/DiffPane.tsx");
    expect(diffPane).toContain('data-chip-cluster=""');
    expect(diffPane).toContain('"chipClusterGap"');
    expect(diffPane).toContain('"chipClusterOffset"');
  });
});

describe("Phase 7 — shell scoping and overlay scrollbars (spec §3.3, §3.5)", () => {
  const resetCss = readFileSync(join(dirname(__filename), "styles", "reset.css"), "utf-8");

  it("carries the Deferred: vibrancy comment pointing to spec §3.5", () => {
    expect(resetCss).toMatch(/Deferred: vibrancy/i);
    expect(resetCss).toMatch(/spec §3\.5/i);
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

  it('disables text selection on toolbar and sidebar chrome under html[data-shell="desktop"]', () => {
    expect(read("components/Toolbar.tsx")).toMatch(
      /"html\[data-shell='desktop'\] &":\s*\{[^}]*userSelect:\s*"none"/s,
    );
    expect(read("components/Sidebar.tsx")).toMatch(
      /"html\[data-shell='desktop'\] &":\s*\{[^}]*userSelect:\s*"none"/s,
    );
  });

  it("ships zero --glass-* tokens and zero backdrop-filter declarations across all styles", () => {
    expect(css).not.toContain("--glass");
    expect(css).not.toContain("backdrop-filter");
  });

  it("gives macOS desktop a 40px toolbar matching the compact title-bar band, clears the traffic lights, restores 16px in fullscreen, and dims when inactive", () => {
    const macRule = ruleBody('html[data-shell="desktop"][data-platform="macos"]', tokensCss);
    expect(macRule).toMatch(/--toolbar-h:\s*40px/);
    expect(macRule).toMatch(/--toolbar-pad-start:\s*84px/);
    expect(macRule).toMatch(/--toolbar-pad-end:\s*var\(--space-6\)/);
    expect(
      ruleBody('html[data-shell="desktop"][data-platform="macos"][data-fullscreen]', tokensCss),
    ).toMatch(/--toolbar-pad-start:\s*var\(--space-6\)/);
    expect(read("components/Toolbar.tsx")).toMatch(
      /"html\[data-shell='desktop'\]\[data-platform='macos'\]\[data-window-inactive\] &":\s*\{[^}]*opacity:\s*"\[0\.72\]"/s,
    );
  });
});

describe("Phase 7 — typography polish (spec §3.5)", () => {
  it("keeps --w-semibold on markdown headings in prose, sized above body text", () => {
    for (const level of [1, 2, 3]) {
      const heading = ruleBody(`.comment-body h${String(level)}`);
      expect(heading).toMatch(/font-weight:\s*var\(--w-semibold\)/);
      expect(heading).toMatch(/font-size:\s*[\d.]+em/);
      expect(heading).not.toMatch(/font-size:\s*13px/);
    }
  });

  it("keeps markdown body in prose.css at --fs-body (13px)/1.5", () => {
    const proseCss = readFileSync(join(dirname(__filename), "styles", "prose.css"), "utf-8");
    const bodyMatch = /(?:^|\n)\.comment-body\s*\{([^}]*)\}/.exec(proseCss)?.[1];
    expect(bodyMatch).toBeTruthy();
    expect(bodyMatch).toMatch(/font-size:\s*var\(--fs-body\)/);
    expect(readVar(rootBlock, "--fs-body")).toBe("13px");
    expect(bodyMatch).toMatch(/line-height:\s*1\.5/);
  });

  it("leaves no 15px font-size declarations anywhere in the stylesheet", () => {
    const noCommentsCss = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(noCommentsCss).not.toMatch(/font-size:\s*15px/);
  });

  describe("sticky hunk header styles", () => {
    it("sticks hunk-head rows (not cells) with opaque background and z-index", () => {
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

  describe("shell root width floor", () => {
    it("declares min-width: 960px on the shell root rule", () => {
      expect(ruleBody("#root")).toMatch(/min-width:\s*960px/);
    });

    it("lifts the floor for the sign-in screen, a lone card a narrow window must not clip", () => {
      expect(ruleBody("#root:has(> [data-signin])")).toMatch(/min-width:\s*0;/);
    });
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
    expect(read("components/Toast.tsx")).toContain('zIndex: "toast"');
    const toast = layer(block, "--z-toast");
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

describe("selection occurrence marks", () => {
  it("defines --occurrence-bg for both modes and styles mark.occurrence without layout shift", () => {
    expect(rootBlock).toContain("--occurrence-bg:");
    const diff = read("styles/diff-canvas.css");
    const rule = ruleBody("mark.occurrence", diff);
    expect(rule).toMatch(/background:\s*var\(--occurrence-bg\)/);
    expect(rule).toMatch(/color:\s*inherit/);
    expect(rule).not.toMatch(/padding|border/);
    expect(diff).not.toContain("::highlight(purr-occurrence)");
  });
});
