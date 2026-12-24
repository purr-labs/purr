import { createContext, useContext } from "react";

/**
 * True inside a bottom dock occupant that another one covers. It stays mounted, but takes no
 * Escape, writes no scroll and shows none of its floating surfaces, which portal out of the
 * subtree the dock hides.
 */
export const DockCoveredContext = createContext(false);

export const useDockCovered = (): boolean => useContext(DockCoveredContext);
