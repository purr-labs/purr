import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  DARK_FAMILIES,
  DEFAULT_DARK_FAMILY,
  DEFAULT_LIGHT_FAMILY,
  familyFor,
  isDarkFamilyId,
  isLightFamilyId,
  LIGHT_FAMILIES,
} from "./themeFamilies.ts";

// Same approach as styles.test.ts: read the raw stylesheet rather than
// import it (vitest doesn't process CSS).
const stylesCss = readFileSync(join(dirname(__filename), "..", "styles", "families.css"), "utf-8");

/** Counts a family's own token block: a rule whose WHOLE selector is
 * `[data-theme="<mode>"][data-theme-family="<id>"]` (anchored at line start
 * and at the opening brace, so a longer selector that merely CONTAINS the
 * pair — the per-family colorblind overrides — is not counted). */
const countFamilyBlocks = (mode: string, id: string): number => {
  const pattern = new RegExp(
    `^\\[data-theme="${mode}"\\]\\[data-theme-family="${id}"\\]\\s*\\{`,
    "gm",
  );
  return [...stylesCss.matchAll(pattern)].length;
};

describe("themeFamilies", () => {
  it("has no duplicate ids within a mode's array", () => {
    const lightIds = LIGHT_FAMILIES.map((family) => family.id);
    const darkIds = DARK_FAMILIES.map((family) => family.id);
    expect(new Set(lightIds).size).toBe(lightIds.length);
    expect(new Set(darkIds).size).toBe(darkIds.length);
  });

  it("has no id shared between the light and dark arrays", () => {
    const lightIds: readonly string[] = LIGHT_FAMILIES.map((family) => family.id);
    const darkIds: ReadonlySet<string> = new Set(DARK_FAMILIES.map((family) => family.id));
    for (const id of lightIds) expect(darkIds.has(id)).toBe(false);
  });

  it("every family in LIGHT_FAMILIES is mode light, every DARK_FAMILIES entry is mode dark", () => {
    expect(LIGHT_FAMILIES.every((family) => family.mode === "light")).toBe(true);
    expect(DARK_FAMILIES.every((family) => family.mode === "dark")).toBe(true);
  });

  it("isLightFamilyId/isDarkFamilyId accept only their own mode's ids", () => {
    for (const family of LIGHT_FAMILIES) {
      expect(isLightFamilyId(family.id)).toBe(true);
      expect(isDarkFamilyId(family.id)).toBe(false);
    }
    for (const family of DARK_FAMILIES) {
      expect(isDarkFamilyId(family.id)).toBe(true);
      expect(isLightFamilyId(family.id)).toBe(false);
    }
    expect(isLightFamilyId("nonsense")).toBe(false);
    expect(isDarkFamilyId("nonsense")).toBe(false);
  });

  it("defaults are the GitHub families, one per mode", () => {
    expect(DEFAULT_LIGHT_FAMILY).toBe("github-light");
    expect(DEFAULT_DARK_FAMILY).toBe("github-dark");
    expect(isLightFamilyId(DEFAULT_LIGHT_FAMILY)).toBe(true);
    expect(isDarkFamilyId(DEFAULT_DARK_FAMILY)).toBe(true);
  });

  it("familyFor picks the light id in light mode and the dark id in dark mode", () => {
    expect(familyFor("light", "paper", "nord")).toBe("paper");
    expect(familyFor("dark", "paper", "nord")).toBe("nord");
  });

  // The load-bearing CSS/TS consistency check (design doc §5): every family
  // id — defaults included — must appear exactly once in styles.css as its
  // own token block (§3.1: github-light/github-dark get a tint-only block
  // over the mode default's derivation, same as every other family).
  it("every family id, defaults included, has exactly one CSS block", () => {
    for (const family of LIGHT_FAMILIES) {
      expect(
        countFamilyBlocks("light", family.id),
        `${family.id} should have exactly one family block`,
      ).toBe(1);
    }
    for (const family of DARK_FAMILIES) {
      expect(
        countFamilyBlocks("dark", family.id),
        `${family.id} should have exactly one family block`,
      ).toBe(1);
    }
  });
});
