import { useMemo, type ReactNode } from "react";
import { GLOBAL_READ_SCOPE, prReadScope } from "../lib/prRef.ts";
import { ReadScopeProvider } from "../lib/readScope.tsx";
import {
  ActivePrActingContext,
  ActivePrRevisionContext,
  OpenTabRevisionsContext,
  useActivePrValues,
  useOpenTabRevisionsValue,
} from "../queries/acting.ts";
import { CachedAuthContext, useCachedAuth, WebOriginContext } from "../queries/auth.ts";
import {
  MentionParticipantsContext,
  useMentionParticipantsValue,
} from "../queries/participants.ts";
import { PeopleRefusedContext, usePeopleRefusedLocator } from "../queries/session.ts";
import { useUi } from "../store.ts";

/**
 * Observes the active PR's acting answer and revision once and hands them to
 * every PR hook (`useActivePrRevision`) and tab identity surface below, with
 * the cached auth answer (`CachedAuthContext`), its web origin (`WebOriginContext`), the
 * PR's confirmed mention participants (`MentionParticipantsContext`) and whether the routed
 * change has people (`PeopleRefusedContext`) that repeated rows read.
 * Mounted at the app's root; tests that install PR scoping and render PR hooks
 * without the app mount it too.
 */
export const PrRevisionProvider = ({ children }: { children: ReactNode }): ReactNode => {
  const pr = useUi((state) => state.pr);
  const { revision, acting } = useActivePrValues(pr);
  const auth = useCachedAuth();
  const participants = useMentionParticipantsValue(pr, revision.revision);
  const readScope = useMemo(
    () => (pr !== null ? prReadScope({ locator: pr.locator }) : GLOBAL_READ_SCOPE),
    [pr?.locator],
  );
  return (
    <ReadScopeProvider scope={readScope}>
      <ActivePrRevisionContext.Provider value={revision}>
        <ActivePrActingContext.Provider value={acting}>
          <CachedAuthContext.Provider value={auth}>
            <WebOriginContext.Provider value={auth?.webOrigin ?? undefined}>
              <MentionParticipantsContext.Provider value={participants}>
                <PeopleRefusedProvider>{children}</PeopleRefusedProvider>
              </MentionParticipantsContext.Provider>
            </WebOriginContext.Provider>
          </CachedAuthContext.Provider>
        </ActivePrActingContext.Provider>
      </ActivePrRevisionContext.Provider>
    </ReadScopeProvider>
  );
};

/**
 * Observes once whether the routed change has people (`usePeopleRefusedLocator`), for the
 * avatars below: inside the active PR's revision, which that read is keyed by.
 */
const PeopleRefusedProvider = ({ children }: { children: ReactNode }): ReactNode => (
  <PeopleRefusedContext.Provider value={usePeopleRefusedLocator()}>
    {children}
  </PeopleRefusedContext.Provider>
);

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
