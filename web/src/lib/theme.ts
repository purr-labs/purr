// Theme preference resolution — pure logic, no DOM. `system` defers to the
// OS's prefers-color-scheme; `light`/`dark` pin the effective theme
// regardless of the OS setting. Kept separate from theme.ts (DOM/store
// wiring) so the resolution rules are trivially unit-testable.

import { isThemePref, type ThemePref } from "@purr/api-types";

export { isThemePref, type ThemePref };
export type EffectiveTheme = "light" | "dark";

export const resolveEffectiveTheme = (
  pref: ThemePref,
  systemPrefersDark: boolean,
): EffectiveTheme => (pref === "system" ? (systemPrefersDark ? "dark" : "light") : pref);
