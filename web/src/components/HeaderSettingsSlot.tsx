import type { ReactNode } from "react";

import { ThemeToggle } from "./ThemeToggle.tsx";

/**
 * The header's top-right slot (row 1, flush with the title): today it's
 * just the theme switcher. A settings cogwheel is landing in a sibling
 * change that will REPLACE this slot's contents wholesale — swapping it is
 * meant to be a one-line edit inside THIS file (what `Header.tsx` renders
 * stays `<HeaderSettingsSlot />` either way), not a `Header.tsx` change.
 */
export const HeaderSettingsSlot = (): ReactNode => <ThemeToggle />;
