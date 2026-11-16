import type { ReactNode } from "react";
import { CircleHelp, Settings } from "lucide-react";
import { css } from "styled-system/css";

import { Tooltip } from "@/ui";
import { withShortcut } from "../lib/shortcuts.ts";
import { openExclusiveModal } from "../store.ts";

const slotClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  flex: "none",
  "&:not(:first-child)": {
    paddingInlineStart: "2",
  },
});

const toolbarBtnClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  height: "controlMd",
  minWidth: "[28px]",
  paddingBlock: "0",
  paddingInline: "3",
  borderRadius: "md",
  border: "none",
  background: "transparent",
  color: "text.quiet",
  cursor: "pointer",
  fontSize: "caption",
  userSelect: "none",
  position: "relative",
  gap: "3",
  "&:hover": {
    background: "control.hover",
    color: "text",
  },
});

/**
 * The header's top-right slot: Keyboard shortcuts (`?`) and Settings (`⌘,`).
 * Shared across Browse, CommitViewer, SignIn, and PR Review so both sheets are
 * discoverable on every surface without guessing the shortcut first.
 */
export const HeaderSettingsSlot = (): ReactNode => (
  <span className={slotClass} data-header-settings-slot="">
    <Tooltip content={withShortcut("Keyboard shortcuts", "global.help")}>
      <button
        type="button"
        className={toolbarBtnClass}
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
        className={toolbarBtnClass}
        aria-label="Settings"
        onClick={() => openExclusiveModal("settings")}
      >
        <Settings size={16} aria-hidden="true" />
      </button>
    </Tooltip>
  </span>
);
