import type { ReactNode } from "react";
import { ActivePrRevisionContext, useActivePrRevisionValue } from "../queries/acting.ts";
import { useUi } from "../store.ts";

/**
 * Observes the active PR's revision once and hands it to every PR hook
 * below (`useActivePrRevision`). Mounted at the app's root; tests that
 * install PR scoping and render PR hooks without the app mount it too.
 */
export const PrRevisionProvider = ({ children }: { children: ReactNode }): ReactNode => {
  const pr = useUi((state) => state.pr);
  const value = useActivePrRevisionValue(pr);
  return (
    <ActivePrRevisionContext.Provider value={value}>{children}</ActivePrRevisionContext.Provider>
  );
};
