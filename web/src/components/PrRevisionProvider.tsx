import type { ReactNode } from "react";
import {
  ActivePrRevisionContext,
  OpenTabRevisionsContext,
  useActivePrRevisionValue,
  useOpenTabRevisionsValue,
} from "../queries/acting.ts";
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

/**
 * Observes every open tab's revision once, fetching nothing, and hands them
 * to the hooks below that read several tabs' cached queries
 * (`usePrRevisions`); its observers also keep each open tab's acting answer
 * from being collected. Mounted at the app's root; tests that install PR
 * scoping and render such hooks without the app mount it too.
 */
export const OpenTabRevisionsProvider = ({ children }: { children: ReactNode }): ReactNode => {
  const tabs = useUi((state) => state.tabs);
  const value = useOpenTabRevisionsValue(tabs);
  return (
    <OpenTabRevisionsContext.Provider value={value}>{children}</OpenTabRevisionsContext.Provider>
  );
};
