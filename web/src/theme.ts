// Applies the effective theme to the document and the hljs stylesheet, and
// keeps it in sync with the OS when the pref is "system". The initial
// `data-theme` is also set synchronously by an inline snippet in
// index.html — before any module (this one included) even loads — so
// there is no flash on first paint; `initTheme` re-derives the same value
// (a no-op in the common case) and wires up live updates + the hljs link
// swap, which the inline snippet can't do.
//
// The pref is persisted in the durable ui-state store like every other one
// (see lib/uiState.ts), and is the ONE thing also mirrored to localStorage:
// the inline snippet runs before any fetch could resolve, so it needs a
// synchronous local copy. The server value is the truth — `initTheme`
// re-mirrors it, which is what repairs the mirror after a relaunch on a new
// port (where localStorage is empty) or a change made in another browser.

import hljsDarkUrl from "highlight.js/styles/github-dark.min.css?url";
import hljsLightUrl from "highlight.js/styles/github.min.css?url";
import { create } from "zustand";

import {
  isThemePref,
  resolveEffectiveTheme,
  type EffectiveTheme,
  type ThemePref,
} from "./lib/theme.ts";
import { persistGlobal, readGlobal } from "./lib/uiState.ts";

export const THEME_STORAGE_KEY = "purr.theme";

const prefersDarkQuery = (): MediaQueryList | null =>
  typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;

const systemPrefersDark = (): boolean => prefersDarkQuery()?.matches ?? false;

/** The mirror, for the pre-paint snippet only — never the source of truth. */
const mirrorPref = (pref: ThemePref): void => {
  try {
    if (localStorage.getItem(THEME_STORAGE_KEY) === pref) return;
    localStorage.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    // A blocked/full localStorage costs a first-paint flash, nothing else.
  }
};

/**
 * The persisted pref: the ui-state store first, then the localStorage mirror
 * (which is all a first boot on a brand new port has until the mirror is
 * rewritten), then "system".
 */
const readStoredPref = (): ThemePref => {
  const stored = readGlobal().theme;
  if (stored) return stored;
  const mirrored =
    typeof localStorage !== "undefined" ? localStorage.getItem(THEME_STORAGE_KEY) : null;
  return mirrored && isThemePref(mirrored) ? mirrored : "system";
};

interface ThemeState {
  pref: ThemePref;
  effective: EffectiveTheme;
}

// Static defaults only — reading storage/matchMedia happens in `initTheme`,
// not at module load, so importing this module has no side effects (and
// tests can stub matchMedia before calling initTheme).
export const useTheme = create<ThemeState>(() => ({ pref: "system", effective: "light" }));

let hljsLightLink: HTMLLinkElement | null = null;
let hljsDarkLink: HTMLLinkElement | null = null;

/**
 * Whether `link` (injected for `theme`) should currently be disabled, per
 * the live effective theme — the single source of truth both the initial
 * inject and every later resync read from, so they can never disagree.
 */
const wantsDisabled = (theme: EffectiveTheme): boolean => useTheme.getState().effective !== theme;

/**
 * Sets `link.disabled` to match the live effective theme. Exists as its own
 * step (not just `link.disabled = ...` inline) because it is called from
 * TWO places that must stay in sync — see `injectHljsLink`'s doc for why a
 * single assignment at inject time isn't enough.
 */
const syncHljsLink = (link: HTMLLinkElement, theme: EffectiveTheme): void => {
  link.disabled = wantsDisabled(theme);
};

const applyDom = (effective: EffectiveTheme): void => {
  document.documentElement.dataset.theme = effective;
  if (hljsLightLink) syncHljsLink(hljsLightLink, "light");
  if (hljsDarkLink) syncHljsLink(hljsDarkLink, "dark");
};

/**
 * Injects one of the two swappable hljs stylesheets, already set to its
 * eventual disabled state.
 *
 * `.disabled` is set BEFORE the link is appended, and re-applied again on
 * `load` — both matter. Setting it only after append (the previous shape of
 * this code) raced the browser's own construction of the link's
 * `CSSStyleSheet`: on a fresh load, the dark link's IDL `.disabled` read
 * back `true` while its `CSSStyleSheet.disabled` stayed `false`, so the
 * dark hljs colors rendered even in light theme (confirmed live — a
 * `.hljs-name` in a bright green meant for the dark theme, over the light
 * theme's background). Setting the attribute before the link is even
 * connected avoids the race for the common case; re-syncing on `load`
 * covers it unconditionally regardless of the exact browser-internal
 * ordering, and also catches a theme flip that lands while the sheet is
 * still loading.
 */
const injectHljsLink = (href: string, theme: EffectiveTheme): HTMLLinkElement => {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  link.disabled = wantsDisabled(theme);
  link.addEventListener("load", () => syncHljsLink(link, theme));
  document.head.append(link);
  return link;
};

/**
 * Injects the hljs stylesheets, applies the stored/system theme, and starts
 * listening for OS theme changes while the pref is "system". Call once,
 * before the app renders.
 */
export const initTheme = (): void => {
  const pref = readStoredPref();
  const effective = resolveEffectiveTheme(pref, systemPrefersDark());
  useTheme.setState({ pref, effective });
  // Re-mirror unconditionally: on a relaunch the server has the pref and
  // localStorage (a fresh origin) does not, so this is the write that makes the
  // NEXT load paint the right theme before first paint.
  mirrorPref(pref);

  // `useTheme`'s state above is already set to `effective` by the time
  // these read it (via `wantsDisabled`), so the initial disabled state is
  // correct even though `applyDom` hasn't run yet.
  hljsLightLink = injectHljsLink(hljsLightUrl, "light");
  hljsDarkLink = injectHljsLink(hljsDarkUrl, "dark");
  applyDom(effective);

  prefersDarkQuery()?.addEventListener("change", (event) => {
    if (useTheme.getState().pref !== "system") return;
    const nextEffective = resolveEffectiveTheme("system", event.matches);
    useTheme.setState({ effective: nextEffective });
    applyDom(nextEffective);
  });
};

export const setThemePref = (pref: ThemePref): void => {
  persistGlobal({ theme: pref });
  mirrorPref(pref);
  const effective = resolveEffectiveTheme(pref, systemPrefersDark());
  useTheme.setState({ pref, effective });
  applyDom(effective);
};
