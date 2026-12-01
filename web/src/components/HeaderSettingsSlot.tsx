import type { ReactNode } from "react";
import { CircleHelp, Settings } from "lucide-react";
import { css, cva } from "styled-system/css";

import { Tooltip } from "@/ui";
import { hasUnseenReleases, shouldShowGuidePill } from "../lib/discovery.ts";
import { withShortcut } from "../lib/shortcuts.ts";
import { useAuth } from "../queries.ts";
import { openExclusiveModal, openHelpTab, useUi } from "../store.ts";

const slotClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  flex: "none",
  "&:not(:first-child)": {
    paddingInlineStart: "2",
  },
});

const toolbarBtnRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    height: "controlMd",
    borderRadius: "md",
    borderWidth: "0",
    borderStyle: "solid",
    borderColor: "transparent",
    cursor: "pointer",
    fontSize: "caption",
    userSelect: "none",
    position: "relative",
  },
  variants: {
    tone: {
      ghost: {
        minWidth: "[28px]",
        paddingBlock: "0",
        paddingInline: "3",
        background: "transparent",
        color: "text.quiet",
        gap: "3",
        "&:hover": {
          background: "control.hover",
          color: "text",
        },
      },
      guidePill: {
        paddingBlock: "0",
        paddingInline: "3.5",
        background: "[color-mix(in srgb, {colors.accent} 12%, transparent)]",
        color: "accent",
        fontWeight: "medium",
        gap: "2",
        "&:hover": {
          background: "[color-mix(in srgb, {colors.accent} 18%, transparent)]",
        },
      },
    },
  },
  defaultVariants: {
    tone: "ghost",
  },
});

const unseenDotClass = css({
  position: "absolute",
  top: "2.5",
  right: "2.5",
  width: "[6px]",
  height: "[6px]",
  borderRadius: "full",
  background: "accent",
  pointerEvents: "none",
});

/**
 * The header's top-right slot: Help / Guide (`?`) and Settings (`⌘,`).
 * Shared across Browse, CommitViewer, SignIn, and PR Review so both sheets are
 * discoverable on every surface without guessing the shortcut first.
 */
export const HeaderSettingsSlot = (): ReactNode => {
  const guideSeen = useUi((state) => state.guideSeen);
  const showDiscoveryHints = useUi((state) => state.showDiscoveryHints);
  const seenReleaseIds = useUi((state) => state.seenReleaseIds);
  const auth = useAuth().data;
  const signedOut = auth?.state === "signed-out";

  const showGuidePill = !signedOut && shouldShowGuidePill(guideSeen, showDiscoveryHints);
  const showUnseenDot = !signedOut && !showGuidePill && hasUnseenReleases(seenReleaseIds);

  const helpTooltip = showGuidePill
    ? withShortcut("Guide & keyboard shortcuts", "global.help")
    : showUnseenDot
      ? withShortcut("What's new & keyboard shortcuts", "global.help")
      : withShortcut("Keyboard shortcuts", "global.help");

  const handleHelpClick = (): void => {
    if (showGuidePill) {
      openHelpTab("guide");
    } else if (showUnseenDot) {
      openHelpTab("whats-new");
    } else {
      openExclusiveModal("help");
    }
  };

  return (
    <span className={slotClass} data-header-settings-slot="">
      <Tooltip content={helpTooltip}>
        <button
          type="button"
          className={toolbarBtnRecipe({ tone: showGuidePill ? "guidePill" : "ghost" })}
          aria-label="Keyboard shortcuts"
          data-guide-pill={showGuidePill ? "" : undefined}
          onClick={handleHelpClick}
        >
          <CircleHelp size={showGuidePill ? 15 : 16} aria-hidden="true" />
          {showGuidePill && <span>Guide</span>}
          {showUnseenDot && (
            <span className={unseenDotClass} data-whats-new-dot="" aria-hidden="true" />
          )}
        </button>
      </Tooltip>
      <Tooltip
        content={withShortcut(
          "Settings — GitHub identities, theme, color vision",
          "global.settings",
        )}
      >
        <button
          type="button"
          className={toolbarBtnRecipe({ tone: "ghost" })}
          aria-label="Settings"
          onClick={() => openExclusiveModal("settings")}
        >
          <Settings size={16} aria-hidden="true" />
        </button>
      </Tooltip>
    </span>
  );
};
