// Applies the effective theme AND the effective theme family to the
// document, and keeps both in sync with the OS when the pref is "system".
// The initial `data-theme`/`data-theme-family` are also set synchronously by
// an inline snippet in index.html — before any module (this one included)
// even loads — so there is no flash on first paint; `initTheme` re-derives
// the same values (a no-op in the common case) and wires up live updates,
// which the inline snippet can't do.
//
// A "family" (lib/themeFamilies.ts) is a named palette, always either light
// or dark; the user picks ONE light family and ONE dark family, independent
// of each other and of `pref` (light/dark/system). `data-theme-family` is
// always the pick for the CURRENT effective mode — on a mode flip it is
// rewritten to the other pick; styles.css never has to know about "the
// other" one. Syntax highlighting used to be two swappable highlight.js
// `<link>`s injected here (`injectHljsLink`/`syncHljsLink`); it is now plain
// CSS custom properties (`--hl-*`) set by the same family blocks, so this
// module has nothing to do with it any more.
//
// Every pref here is persisted in the durable ui-state store like every
// other one (see lib/uiState.ts), and is ALSO mirrored to localStorage: the
// inline snippet runs before any fetch could resolve, so it needs a
// synchronous local copy. The server value is the truth — `initTheme`
// re-mirrors it, which is what repairs the mirror after a relaunch on a new
// port (where localStorage is empty) or a change made in another browser.

import { create } from "zustand";

import {
  isThemePref,
  resolveEffectiveTheme,
  type EffectiveTheme,
  type ThemePref,
} from "./lib/theme.ts";
import {
  DEFAULT_DARK_FAMILY,
  DEFAULT_LIGHT_FAMILY,
  familyFor,
  isDarkFamilyId,
  isLightFamilyId,
  type DarkFamilyId,
  type LightFamilyId,
} from "./lib/themeFamilies.ts";
import { mirror, readStored } from "./lib/prepaintMirror.ts";
import { persistGlobal, readGlobal } from "./lib/uiState.ts";

export const THEME_STORAGE_KEY = "purr.theme";
export const LIGHT_THEME_STORAGE_KEY = "purr.lightTheme";
export const DARK_THEME_STORAGE_KEY = "purr.darkTheme";

const prefersDarkQuery = (): MediaQueryList | null =>
  typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;

const systemPrefersDark = (): boolean => prefersDarkQuery()?.matches ?? false;

interface ThemeState {
  pref: ThemePref;
  effective: EffectiveTheme;
  lightFamily: LightFamilyId;
  darkFamily: DarkFamilyId;
}

// Static defaults only — reading storage/matchMedia happens in `initTheme`,
// not at module load, so importing this module has no side effects (and
// tests can stub matchMedia before calling initTheme).
export const useTheme = create<ThemeState>(() => ({
  pref: "system",
  effective: "light",
  lightFamily: DEFAULT_LIGHT_FAMILY,
  darkFamily: DEFAULT_DARK_FAMILY,
}));

const applyDom = (): void => {
  const { effective, lightFamily, darkFamily } = useTheme.getState();
  document.documentElement.dataset.theme = effective;
  document.documentElement.dataset.themeFamily = familyFor(effective, lightFamily, darkFamily);
};

/**
 * Applies the stored/system theme and family picks, and starts listening
 * for OS theme changes while the pref is "system". Call once, before the
 * app renders.
 */
export const initTheme = (): void => {
  const stored = readGlobal();
  const pref = readStored(stored.theme, THEME_STORAGE_KEY, isThemePref, "system");
  const lightFamily = readStored(
    stored.lightTheme,
    LIGHT_THEME_STORAGE_KEY,
    isLightFamilyId,
    DEFAULT_LIGHT_FAMILY,
  );
  const darkFamily = readStored(
    stored.darkTheme,
    DARK_THEME_STORAGE_KEY,
    isDarkFamilyId,
    DEFAULT_DARK_FAMILY,
  );
  const effective = resolveEffectiveTheme(pref, systemPrefersDark());
  useTheme.setState({ pref, effective, lightFamily, darkFamily });
  // Re-mirror unconditionally: on a relaunch the server has the pref and
  // localStorage (a fresh origin) does not, so this is the write that makes the
  // NEXT load paint the right theme before first paint.
  mirror(THEME_STORAGE_KEY, pref);
  mirror(LIGHT_THEME_STORAGE_KEY, lightFamily);
  mirror(DARK_THEME_STORAGE_KEY, darkFamily);

  applyDom();

  prefersDarkQuery()?.addEventListener("change", (event) => {
    if (useTheme.getState().pref !== "system") return;
    useTheme.setState({ effective: resolveEffectiveTheme("system", event.matches) });
    applyDom();
  });
};

export const setThemePref = (pref: ThemePref): void => {
  persistGlobal({ theme: pref });
  mirror(THEME_STORAGE_KEY, pref);
  const effective = resolveEffectiveTheme(pref, systemPrefersDark());
  useTheme.setState({ pref, effective });
  applyDom();
};

export const setLightFamily = (id: LightFamilyId): void => {
  persistGlobal({ lightTheme: id });
  mirror(LIGHT_THEME_STORAGE_KEY, id);
  useTheme.setState({ lightFamily: id });
  applyDom();
};

export const setDarkFamily = (id: DarkFamilyId): void => {
  persistGlobal({ darkTheme: id });
  mirror(DARK_THEME_STORAGE_KEY, id);
  useTheme.setState({ darkFamily: id });
  applyDom();
};
