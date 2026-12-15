// Two swatch grids — one per mode — for picking the light and dark theme
// FAMILIES independently of each other and of the light/dark/system mode
// toggle (ThemeToggle, rendered directly above this in SettingsModal). See
// the design doc (§3.8) for the full rationale; the short version:
//
// Each swatch carries `data-theme="<mode>" data-theme-family="<id>"` itself,
// so the family's own CSS token block (tokens.css / families.css) cascades INTO
// the button — its mini four-tone strip and its label are a live preview of
// that family's actual colors, not a duplicated color table in TypeScript.
// The pressed swatch (`[aria-pressed="true"]`) is therefore outlined in the
// family's own accent. Every swatch also carries `data-color-vision`, matching
// the live pref: the colorblind CSS blocks are keyed on that attribute too,
// and without it here a swatch's own family block would re-declare `--green`/
// `--red` and preview the wrong pair while the rest of the page is already
// blue/orange.
//
// Both groups stay clickable regardless of which mode is currently
// effective: the pick for the OTHER mode is stored and simply waits for the
// next mode flip to show (`setLightFamily`/`setDarkFamily` in theme.ts never
// touch `data-theme-family` unless the group they're for is the one in
// effect) — the hint below the grids says so.
import type { ReactNode } from "react";
import { css } from "styled-system/css";

import { Grid, Stack, Text } from "@/ui";
import type { ColorVisionPref } from "../lib/colorVision.ts";
import { DARK_FAMILIES, LIGHT_FAMILIES, type ThemeFamily } from "../lib/themeFamilies.ts";
import { useColorVision } from "../colorVision.ts";
import { setDarkFamily, setLightFamily, useTheme } from "../theme.ts";

const pickerClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "4.5",
});

const swatchClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  paddingBlock: "3",
  paddingInline: "4",
  borderRadius: "control",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border",
  background: "bg.raised",
  color: "text",
  cursor: "pointer",
  textAlign: "left",
  font: "[inherit]",
  "&:hover": {
    borderColor: "text.muted",
  },
  '&[aria-pressed="true"], &[aria-pressed="true"]:hover': {
    background: "bg.raised",
    color: "text",
    borderColor: "accent",
    boxShadow: "accentRing",
  },
});

const swatchStripClass = css({
  display: "grid",
  gridTemplateColumns: "[repeat(4, 1fr)]",
  width: "[40px]",
  height: "iconXs",
  borderRadius: "smAlt",
  overflow: "hidden",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  flex: "none",
});

const tileBaseClass = css({
  display: "block",
});

const tileBgClass = css({
  display: "block",
  background: "bg",
});

const tileSunkenClass = css({
  display: "block",
  background: "bg.sunken",
});

const tilePrimaryClass = css({
  display: "block",
  background: "primary",
});

const tileGreenClass = css({
  display: "block",
  background: "green",
});

const swatchNameClass = css({
  fontSize: "caption",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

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
  <Stack gap="3" role="group" aria-label={label}>
    <Text as="div" size="small" weight="medium" tone="muted">
      {label}
    </Text>
    <Grid columns={2} gap="3">
      {families.map((family) => (
        <button
          key={family.id}
          type="button"
          className={swatchClass}
          aria-pressed={family.id === currentId}
          data-theme={family.mode}
          data-theme-family={family.id}
          data-color-vision={colorVision}
          onClick={() => onPick(family.id)}
        >
          <span className={swatchStripClass} aria-hidden="true">
            <i className={tileBgClass}></i>
            <i className={tileSunkenClass}></i>
            <i className={tilePrimaryClass}></i>
            <i className={tileGreenClass}></i>
          </span>
          <span className={swatchNameClass}>{family.name}</span>
        </button>
      ))}
    </Grid>
  </Stack>
);

// Avoid unused warning if tileBaseClass isn't needed separately
void tileBaseClass;

/** The light/dark family picker, rendered by SettingsModal directly below
 * ThemeToggle. */
export const ThemePicker = (): ReactNode => {
  const lightFamily = useTheme((state) => state.lightFamily);
  const darkFamily = useTheme((state) => state.darkFamily);
  const colorVision = useColorVision((state) => state.pref);

  return (
    <div className={pickerClass} data-theme-picker="">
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
      <Text as="div" size="caption" tone="muted">
        Each mode keeps its own pick. Community themes are adapted for Purr, with contrast
        adjustments for code review and diff highlighting.
      </Text>
    </div>
  );
};
