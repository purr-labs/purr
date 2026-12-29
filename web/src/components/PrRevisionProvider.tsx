import { useMemo, type ReactNode } from "react";
import { scopeHostOf } from "../lib/accounts.ts";
import { GLOBAL_READ_SCOPE, prReadScope } from "../lib/prRef.ts";
import { ReadScopeProvider } from "../lib/readScope.tsx";
import {
  ActivePrActingContext,
  ActivePrRevisionContext,
  OpenTabRevisionsContext,
  useActivePrValues,
  useOpenTabRevisionsValue,
} from "../queries/acting.ts";
import { AccountsContext, useAccounts } from "../queries/hosts.ts";
import {
  MentionParticipantsContext,
  useMentionParticipantsValue,
} from "../queries/participants.ts";
import { PeopleRefusedContext, usePeopleRefusedLocator } from "../queries/session.ts";
import { useUi } from "../store.ts";

/**
 * Observes the active PR's acting answer and revision once and hands them to
 * every PR hook (`useActivePrRevision`) and tab identity surface below, with
 * every server's accounts (`AccountsContext`), the web origin of the PR's server
 * (`ReadScopeProvider`), the PR's confirmed mention participants (`MentionParticipantsContext`) and whether the routed
 * change has people (`PeopleRefusedContext`) that repeated rows read.
 * Mounted at the app's root; tests that install PR scoping and render PR hooks
 * without the app mount it too.
 */
export const PrRevisionProvider = ({ children }: { children: ReactNode }): ReactNode => {
  const pr = useUi((state) => state.pr);
  const { revision, acting } = useActivePrValues(pr);
  const accounts = useAccounts();
  const participants = useMentionParticipantsValue(pr, revision.revision);
  const scopeHost = scopeHostOf(accounts, pr?.host);
  const readScope = useMemo(
    () =>
      pr !== null
        ? prReadScope({
            locator: pr.locator,
            ...(scopeHost === undefined ? {} : { host: scopeHost }),
          })
        : GLOBAL_READ_SCOPE,
    [pr?.locator, scopeHost],
  );
  return (
    <AccountsContext.Provider value={accounts}>
      <ReadScopeProvider scope={readScope}>
        <ActivePrRevisionContext.Provider value={revision}>
          <ActivePrActingContext.Provider value={acting}>
            <MentionParticipantsContext.Provider value={participants}>
              <PeopleRefusedProvider>{children}</PeopleRefusedProvider>
            </MentionParticipantsContext.Provider>
          </ActivePrActingContext.Provider>
        </ActivePrRevisionContext.Provider>
      </ReadScopeProvider>
    </AccountsContext.Provider>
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
