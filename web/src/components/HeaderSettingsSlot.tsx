import type { ReactNode } from "react";

import { openExclusiveModal } from "../store.ts";
import { GearIcon } from "./icons.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The header's top-right slot (row 1, flush with the title). It holds the
 * settings cogwheel: GitHub account, theme, and color-vision live in the Settings modal
 * (`SettingsModal.tsx`, ⌘,) rather than inline, because they are settings,
 * not PR actions, and the header's real estate is scarce. Whatever this slot
 * renders, `Header.tsx` keeps rendering `<HeaderSettingsSlot />` — swapping
 * its contents is a change to THIS file only.
 */
export const HeaderSettingsSlot = (): ReactNode => (
  // The wrapper (not just whatever's inside it) carries the no-shrink
  // guarantee — see `.header-settings-slot` in styles.css — so a future
  // swap of this slot's contents can't silently regress it by reaching for
  // a child class that happens not to be `flex: none`.
  <span className="header-settings-slot">
    <Tooltip content="Settings — GitHub account, theme, color vision (⌘,)">
      <button
        type="button"
        className="btn btn-icon-btn"
        aria-label="Settings"
        // `openExclusiveModal`, not a bare `settingsOpen: true`: closes the
        // finder dialog or Help first if either was open, so clicking the
        // cogwheel can never stack Settings on top of one of them.
        onClick={() => openExclusiveModal("settings")}
      >
        <GearIcon />
      </button>
    </Tooltip>
  </span>
);
