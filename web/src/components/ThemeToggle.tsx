import type { ReactNode } from "react";
import { Moon, Sun, SunMoon } from "lucide-react";

import type { ThemePref } from "../lib/theme.ts";
import { setThemePref, useTheme } from "../theme.ts";
import { Tooltip } from "./Tooltip.tsx";

const ICON_PROPS = { size: 14, className: "inline-icon", "aria-hidden": "true" } as const;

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
  return (
    <div className="segmented-group" role="group" aria-label="Theme">
      {OPTIONS.map((option) => (
        <Tooltip key={option.pref} content={option.title} layer="popover" hoverDelayMs={150}>
          <button
            type="button"
            className="segmented-btn btn-toggle"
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
