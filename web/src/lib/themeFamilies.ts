// Theme family catalog — pure data, no DOM. Mirrors lib/theme.ts's split
// (pure resolution here, DOM/store wiring in ../theme.ts): a "family" is a
// named palette, always either light or dark, and TypeScript knows nothing
// about it beyond its id, display name, and mode — every color value lives
// in styles.css as a `[data-theme="<mode>"][data-theme-family="<id>"]`
// block (see the design doc, §3.1/§3.2). The user picks ONE light family and
// ONE dark family, independent of each other and of the light/dark/system
// mode toggle (theme.ts): whichever mode is effective, that mode's pick
// applies.
//
// Ids are stable and kebab-case — they are also CSS attribute values and
// localStorage/ui-state payload values, so renaming one is a breaking
// change for anyone with a saved pick, not a refactor.

export type ThemeMode = "light" | "dark";

export interface ThemeFamily {
  id: string;
  name: string;
  mode: ThemeMode;
}

// Order matters: it is the render order of the picker's swatch grid (§3.8).
export const LIGHT_FAMILIES = [
  { id: "purr-light", name: "Purr Light", mode: "light" },
  { id: "purrcelain", name: "Purrcelain", mode: "light" },
  { id: "github-light", name: "GitHub Light", mode: "light" },
  { id: "paper", name: "Paper", mode: "light" },
  { id: "frost", name: "Frost", mode: "light" },
  { id: "dawn", name: "Dawn", mode: "light" },
  { id: "latte", name: "Latte", mode: "light" },
] as const satisfies readonly ThemeFamily[];

export const DARK_FAMILIES = [
  { id: "purr-dark", name: "Purr Dark", mode: "dark" },
  { id: "purrgatory", name: "Purrgatory", mode: "dark" },
  { id: "github-dark", name: "GitHub Dark", mode: "dark" },
  { id: "ink", name: "Ink", mode: "dark" },
  { id: "nord", name: "Nord", mode: "dark" },
  { id: "rose-pine", name: "Rosé Pine", mode: "dark" },
  { id: "mocha", name: "Mocha", mode: "dark" },
  { id: "tokyo-night", name: "Tokyo Night", mode: "dark" },
  { id: "gruvbox", name: "Gruvbox", mode: "dark" },
  { id: "one-dark", name: "One Dark", mode: "dark" },
] as const satisfies readonly ThemeFamily[];

export type LightFamilyId = (typeof LIGHT_FAMILIES)[number]["id"];
export type DarkFamilyId = (typeof DARK_FAMILIES)[number]["id"];

export const DEFAULT_LIGHT_FAMILY: LightFamilyId = "purr-light";
export const DEFAULT_DARK_FAMILY: DarkFamilyId = "purr-dark";

export const isLightFamilyId = (value: string): value is LightFamilyId =>
  LIGHT_FAMILIES.some((family) => family.id === value);

export const isDarkFamilyId = (value: string): value is DarkFamilyId =>
  DARK_FAMILIES.some((family) => family.id === value);

/** The family id in effect for `mode`, given the current light and dark
 * picks — the one thing `theme.ts`'s `applyDom` needs to know to write
 * `data-theme-family`. */
export const familyFor = (mode: ThemeMode, lightId: LightFamilyId, darkId: DarkFamilyId): string =>
  mode === "light" ? lightId : darkId;
