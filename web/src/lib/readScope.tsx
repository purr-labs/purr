import { createContext, useContext, useMemo, type ReactNode } from "react";
import { GLOBAL_READ_SCOPE, prReadScope, type ReadScope } from "./prRef.ts";
import { useUi } from "../store.ts";

/**
 * Explicit read scope for the current surface:
 * - PR tab root: `{ kind: "pr", pr }`
 * - Commit viewer: its tab's `scope` (origin PR or global)
 * - Global surfaces (browse, landing, account menu): `{ kind: "global" }`
 * - The review inbox reply & preview: `{ kind: "pr", pr: threadPr }`
 */
export const ReadScopeContext = createContext<ReadScope | null>(null);

export const ReadScopeProvider = ({
  scope,
  children,
}: {
  scope: ReadScope;
  children: ReactNode;
}): ReactNode => <ReadScopeContext.Provider value={scope}>{children}</ReadScopeContext.Provider>;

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
