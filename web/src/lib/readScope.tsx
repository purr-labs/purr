import { createContext, useContext, useMemo, type ReactNode } from "react";
import {
  GLOBAL_READ_SCOPE,
  globalReadHost,
  hostReadScope,
  namedHostOf,
  prReadScope,
  type ReadScope,
} from "./prRef.ts";
import { useOriginOn, WebOriginContext } from "../queries/auth.ts";
import { useUi } from "../store.ts";

/**
 * Explicit read scope for the current surface:
 * - PR tab root: `{ kind: "pr", pr }`
 * - Commit viewer: its tab's `scope` (origin PR or global)
 * - Global surfaces (browse, landing, account menu): `{ kind: "global" }`, with the `host` a row
 *   of theirs is on
 * - The review inbox reply & preview: `{ kind: "pr", pr: threadPr }`
 */
export const ReadScopeContext = createContext<ReadScope | null>(null);

/** Provides a surface's read scope, and with it the origin its links are built on. */
export const ReadScopeProvider = ({
  scope,
  children,
}: {
  scope: ReadScope;
  children: ReactNode;
}): ReactNode => (
  <ReadScopeContext.Provider value={scope}>
    <WebOriginContext.Provider value={useOriginOn(namedHostOf(scope))}>
      {children}
    </WebOriginContext.Provider>
  </ReadScopeContext.Provider>
);

/** The global scope of what a list shows of one server (a row): its links and reads are there. */
export const HostReadScope = ({
  host,
  children,
}: {
  host: string | undefined;
  children: ReactNode;
}): ReactNode => {
  const scope = useMemo(() => hostReadScope(host), [host]);
  return <ReadScopeProvider scope={scope}>{children}</ReadScopeProvider>;
};

/**
 * The active surface's `ReadScope`. Inside any `ReadScopeProvider` (including global surfaces),
 * reads that explicit scope directly without consulting the routed PR. Outside a provider (isolated
 * unit tests), falls back to the routed PR when set, else global.
 */
export const useReadScope = (): ReadScope => {
  const ctx = useContext(ReadScopeContext);
  const pr = useUi((state) => (ctx === null && state.routeSettled ? state.pr : null));
  const locator = pr?.locator ?? null;
  return useMemo(() => {
    if (ctx !== null) return ctx;
    return locator !== null ? prReadScope({ locator }) : GLOBAL_READ_SCOPE;
  }, [ctx, locator]);
};

/**
 * The scope a commit tab reads under: its recorded origin PR scope, or explicit global for tabs
 * restored from before commit tabs carried a scope.
 */
export const commitTabScope = (tab: { scope?: ReadScope } | null | undefined): ReadScope =>
  tab?.scope ?? GLOBAL_READ_SCOPE;

/**
 * The scope the code on screen reads its repository under: the open commit tab's, else the
 * surface's. A global one has its server named now: a request that waits (offline) would otherwise
 * ask whichever is the only one by then, and keep its answer under this one's key.
 */
export const useCodeReadScope = (): ReadScope => {
  const surface = useReadScope();
  const activeCommit = useUi((state) => state.activeCommit);
  const scope = activeCommit !== null ? commitTabScope(activeCommit) : surface;
  const server = scope.kind === "global" ? globalReadHost(scope) : undefined;
  return useMemo(() => (server === undefined ? scope : hostReadScope(server)), [server, scope]);
};
