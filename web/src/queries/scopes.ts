// The finder's scopes as the server makes them (`POST /api/scopes/resolve`): what a remembered chip
// stands for now. The client never reads or builds one itself.

import { useMemo } from "react";
import { useQuery, type DefaultError, type QueryClient } from "@tanstack/react-query";
import type { ScopePayload, ScopeResolveResult } from "@purr/api-types";

import { ApiError, post } from "../api.ts";
import { loadRememberedScope, rememberScope, type FinderVariant } from "../lib/finderScope.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { savedScopeKey } from "./keys.ts";

/**
 * What the scope stored as `saved` stands for; null when it is none: the server can't read it, or
 * it no longer says which server it is on.
 */
const savedScopeQuery = (
  saved: string,
): QueryDef<ScopePayload | null, DefaultError, ReturnType<typeof savedScopeKey>> =>
  defineQuery({
    class: "resolution",
    account: "local",
    queryKey: savedScopeKey(saved),
    staleTime: Number.POSITIVE_INFINITY,
    // Read once a window, however long after that the finder is opened again.
    gcTime: Number.POSITIVE_INFINITY,
    networkMode: "always",
    queryFn: async () => {
      try {
        const answer = await post<ScopeResolveResult>("/api/scopes/resolve", { saved });
        return "dropped" in answer ? null : answer;
      } catch (error) {
        if (error instanceof ApiError && error.status === 400) return null;
        throw error;
      }
    },
  });

/** Asks for the remembered chips as the window loads, so that no view waits for its own. */
export const prefetchRememberedScopes = (client: QueryClient): void => {
  for (const variant of ["inline", "dialog"] as const) {
    const saved = loadRememberedScope(variant);
    if (saved !== null) void client.prefetchQuery(savedScopeQuery(saved));
  }
};

export interface RememberedScope {
  /** Undefined until the server has read it; null when there is none. */
  scope: ScopePayload | null | undefined;
  /** Why it couldn't be read: it is not known to be none, so nothing may stand in for it. */
  error: DefaultError | null;
  retry: () => void;
}

/** Reactive: the scope remembered for `variant`. */
export const useRememberedScope = (variant: FinderVariant): RememberedScope => {
  const saved = useMemo(() => loadRememberedScope(variant), [variant]);
  const read = useQuery({ ...savedScopeQuery(saved ?? ""), enabled: saved !== null });
  return {
    scope: saved === null ? null : read.data,
    error: read.error,
    retry: () => void read.refetch(),
  };
};

/** Remembers the reader's choice, which the finder has at once when it opens next. */
export const keepScope = (
  client: QueryClient,
  variant: FinderVariant,
  scope: ScopePayload,
): void => {
  rememberScope(variant, scope);
  if (scope.kind === "all") return;
  // Of the type of the query, which can answer null: with the scope's own, whether TypeScript takes
  // this hangs on the order in which it reads the files.
  const initialData = (): ScopePayload | null => scope;
  void client.prefetchQuery({ ...savedScopeQuery(scope.scope), initialData });
};
