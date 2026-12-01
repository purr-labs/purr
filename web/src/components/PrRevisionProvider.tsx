import type { ReactNode } from "react";
import {
  ActivePrActingContext,
  ActivePrRevisionContext,
  OpenTabRevisionsContext,
  useActivePrValues,
  useOpenTabRevisionsValue,
} from "../queries/acting.ts";
import { CachedAuthContext, useCachedAuth } from "../queries/auth.ts";
import { useUi } from "../store.ts";

/**
 * Observes the active PR's acting answer and revision once and hands them to
 * every PR hook (`useActivePrRevision`) and tab identity surface below, with
 * the cached auth answer (`CachedAuthContext`) that repeated rows read.
 * Mounted at the app's root; tests that install PR scoping and render PR hooks
 * without the app mount it too.
 */
export const PrRevisionProvider = ({ children }: { children: ReactNode }): ReactNode => {
  const pr = useUi((state) => state.pr);
  const { revision, acting } = useActivePrValues(pr);
  const auth = useCachedAuth();
  return (
    <ActivePrRevisionContext.Provider value={revision}>
      <ActivePrActingContext.Provider value={acting}>
        <CachedAuthContext.Provider value={auth}>{children}</CachedAuthContext.Provider>
      </ActivePrActingContext.Provider>
    </ActivePrRevisionContext.Provider>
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
