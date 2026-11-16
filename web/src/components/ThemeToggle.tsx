import type { ReactNode } from "react";
import { Moon, Sun, SunMoon } from "lucide-react";
import { css, sva } from "styled-system/css";

import { Tooltip } from "@/ui";
import type { ThemePref } from "../lib/theme.ts";
import { setThemePref, useTheme } from "../theme.ts";

const themeToggleRecipe = sva({
  slots: ["root", "item"],
  base: {
    root: {
      display: "inline-flex",
      alignItems: "center",
      height: "controlSm",
      background: "control.bg",
      border: "none",
      borderRadius: "md",
      paddingBlock: "px",
      paddingInline: "px",
      gap: "px",
      flex: "none",
      boxSizing: "border-box",
    },
    item: {
      font: "[inherit]",
      fontSize: "caption",
      height: "iconXs",
      paddingBlock: "0",
      // oxlint-disable-next-line @pandacss/prefer-token -- 9px horizontal padding matches legacy .segmented-btn
      paddingInline: "[9px]",
      border: "none",
      borderRadius: "control",
      background: "transparent",
      color: "text.quiet",
      cursor: "pointer",
      lineHeight: "[22px]",
      whiteSpace: "nowrap",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      "&:hover": {
        color: "text",
      },
      '&[aria-pressed="true"], &[aria-pressed="true"]:hover': {
        background: "control.raised",
        color: "text",
        borderColor: "transparent",
        boxShadow: "segActive",
        fontWeight: "medium",
      },
    },
  },
});

const inlineIconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
});

const ICON_PROPS = { size: 14, className: inlineIconClass, "aria-hidden": "true" } as const;

const OPTIONS: Array<{ pref: ThemePref; label: ReactNode; title: string; ariaLabel: string }> = [
  { pref: "light", label: <Sun {...ICON_PROPS} />, title: "Light theme", ariaLabel: "Light" },
  { pref: "dark", label: <Moon {...ICON_PROPS} />, title: "Dark theme", ariaLabel: "Dark" },
  {
    pref: "system",
    label: <SunMoon {...ICON_PROPS} />,
    title: "Match system theme",
    ariaLabel: "System",
  },
];

/** Compact 3-way light/dark/system control; persisted, applies app-wide. */
export const ThemeToggle = (): ReactNode => {
  const pref = useTheme((state) => state.pref);
  const classes = themeToggleRecipe();
  return (
    <div className={classes.root} role="group" aria-label="Theme">
      {OPTIONS.map((option) => (
        <Tooltip key={option.pref} content={option.title} layer="popover" hoverDelayMs={150}>
          <button
            type="button"
            className={classes.item}
            aria-label={option.ariaLabel}
            aria-pressed={pref === option.pref}
            onClick={() => setThemePref(option.pref)}
          >
            {option.label}
          </button>
        </Tooltip>
      ))}
    </div>
  );
};
