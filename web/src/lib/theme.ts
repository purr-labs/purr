// Theme preference resolution — pure logic, no DOM. `system` defers to the
// OS's prefers-color-scheme; `light`/`dark` pin the effective theme
// regardless of the OS setting. Kept separate from theme.ts (DOM/store
// wiring) so the resolution rules are trivially unit-testable.

export type ThemePref = "light" | "dark" | "system";
export type EffectiveTheme = "light" | "dark";

export const isThemePref = (value: string): value is ThemePref =>
  value === "light" || value === "dark" || value === "system";

export const resolveEffectiveTheme = (
  pref: ThemePref,
  systemPrefersDark: boolean,
): EffectiveTheme => (pref === "system" ? (systemPrefersDark ? "dark" : "light") : pref);
