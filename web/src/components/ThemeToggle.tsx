import type { ReactNode } from "react";

import type { ThemePref } from "../lib/theme.ts";
import { setThemePref, useTheme } from "../theme.ts";
import { Tooltip } from "./Tooltip.tsx";

const OPTIONS: Array<{ pref: ThemePref; label: string; title: string; ariaLabel: string }> = [
  { pref: "light", label: "☀", title: "Light theme", ariaLabel: "Light" },
  { pref: "dark", label: "☾", title: "Dark theme", ariaLabel: "Dark" },
  { pref: "system", label: "◐", title: "Match system theme", ariaLabel: "System" },
];

/** Compact 3-way light/dark/system control; persisted, applies app-wide. */
export const ThemeToggle = (): ReactNode => {
  const pref = useTheme((state) => state.pref);
  return (
    <div className="segmented-group" role="group" aria-label="Theme">
      {OPTIONS.map((option) => (
        <Tooltip key={option.pref} content={option.title}>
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
