import type { ReactNode } from "react";

import { useUi } from "../store.ts";
import { GearIcon } from "./icons.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The header's top-right slot (row 1, flush with the title). It holds the
 * settings cogwheel: theme and color-vision live in the Settings modal
 * (`SettingsModal.tsx`, ⌘,) rather than inline, because they are settings,
 * not PR actions, and the header's real estate is scarce. Whatever this slot
 * renders, `Header.tsx` keeps rendering `<HeaderSettingsSlot />` — swapping
 * its contents is a change to THIS file only.
 */
export const HeaderSettingsSlot = (): ReactNode => (
  <Tooltip content="Settings — theme, color vision (⌘,)">
    <button
      type="button"
      className="btn btn-icon-btn settings-gear-btn"
      aria-label="Settings"
      onClick={() => useUi.setState({ settingsOpen: true })}
    >
      <GearIcon />
    </button>
  </Tooltip>
);
