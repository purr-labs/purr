import type { ReactNode } from "react";
import { CircleHelp } from "lucide-react";

import { withShortcut } from "../lib/shortcuts.ts";
import { openExclusiveModal } from "../store.ts";
import { GearIcon } from "./icons.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The header's top-right slot: Keyboard shortcuts (`?`) and Settings (`⌘,`).
 * Shared across Browse, CommitViewer, SignIn, and PR Review so both sheets are
 * discoverable on every surface without guessing the shortcut first.
 */
export const HeaderSettingsSlot = (): ReactNode => (
  <span className="header-settings-slot">
    <Tooltip content={withShortcut("Keyboard shortcuts", "global.help")}>
      <button
        type="button"
        className="btn btn-icon-btn"
        aria-label="Keyboard shortcuts"
        onClick={() => openExclusiveModal("help")}
      >
        <CircleHelp size={16} aria-hidden="true" />
      </button>
    </Tooltip>
    <Tooltip
      content={withShortcut("Settings — GitHub account, theme, color vision", "global.settings")}
    >
      <button
        type="button"
        className="btn btn-icon-btn"
        aria-label="Settings"
        onClick={() => openExclusiveModal("settings")}
      >
        <GearIcon />
      </button>
    </Tooltip>
  </span>
);
