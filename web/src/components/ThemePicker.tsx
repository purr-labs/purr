// Two swatch grids — one per mode — for picking the light and dark theme
// FAMILIES independently of each other and of the light/dark/system mode
// toggle (ThemeToggle, rendered directly above this in SettingsModal). See
// the design doc (§3.8) for the full rationale; the short version:
//
// Each swatch carries `data-theme="<mode>" data-theme-family="<id>"` itself,
// so the family's own CSS token block (styles.css) cascades INTO the
// button — its mini four-tone strip and its label are a live preview of
// that family's actual colors, not a duplicated color table in TypeScript.
// The pressed swatch (`.btn-toggle[aria-pressed="true"]`) is therefore
// outlined in the family's own accent. Every swatch also carries
// `data-color-vision`, matching the live pref: the colorblind CSS blocks
// are keyed on that attribute too, and without it here a swatch's own
// family block would re-declare `--green`/`--red` and preview the wrong
// pair while the rest of the page is already blue/orange.
//
// Both groups stay clickable regardless of which mode is currently
// effective: the pick for the OTHER mode is stored and simply waits for the
// next mode flip to show (`setLightFamily`/`setDarkFamily` in theme.ts never
// touch `data-theme-family` unless the group they're for is the one in
// effect) — the hint below the grids says so.
import type { ReactNode } from "react";

import type { ColorVisionPref } from "../lib/colorVision.ts";
import { DARK_FAMILIES, LIGHT_FAMILIES, type ThemeFamily } from "../lib/themeFamilies.ts";
import { useColorVision } from "../colorVision.ts";
import { setDarkFamily, setLightFamily, useTheme } from "../theme.ts";

interface SwatchGroupProps<T extends ThemeFamily> {
  label: string;
  families: readonly T[];
  currentId: T["id"];
  onPick: (id: T["id"]) => void;
  colorVision: ColorVisionPref;
}

const SwatchGroup = <T extends ThemeFamily>({
  label,
  families,
  currentId,
  onPick,
  colorVision,
}: SwatchGroupProps<T>): ReactNode => (
  <div className="theme-picker-group" role="group" aria-label={label}>
    <div className="theme-picker-label">{label}</div>
    <div className="theme-picker-grid">
      {families.map((family) => (
        <button
          key={family.id}
          type="button"
          className="theme-swatch btn-toggle"
          aria-pressed={family.id === currentId}
          data-theme={family.mode}
          data-theme-family={family.id}
          data-color-vision={colorVision}
          onClick={() => onPick(family.id)}
        >
          <span className="theme-swatch-strip" aria-hidden="true">
            <i></i>
            <i></i>
            <i></i>
            <i></i>
          </span>
          <span className="theme-swatch-name">{family.name}</span>
        </button>
      ))}
    </div>
  </div>
);

/** The light/dark family picker, rendered by SettingsModal directly below
 * ThemeToggle. */
export const ThemePicker = (): ReactNode => {
  const lightFamily = useTheme((state) => state.lightFamily);
  const darkFamily = useTheme((state) => state.darkFamily);
  const colorVision = useColorVision((state) => state.pref);

  return (
    <div className="theme-picker">
      <SwatchGroup
        label="Light theme"
        families={LIGHT_FAMILIES}
        currentId={lightFamily}
        onPick={setLightFamily}
        colorVision={colorVision}
      />
      <SwatchGroup
        label="Dark theme"
        families={DARK_FAMILIES}
        currentId={darkFamily}
        onPick={setDarkFamily}
        colorVision={colorVision}
      />
      <p className="settings-hint">
        Each mode keeps its own pick: the light one applies whenever the effective theme is light,
        the dark one whenever it is dark.
      </p>
    </div>
  );
};
