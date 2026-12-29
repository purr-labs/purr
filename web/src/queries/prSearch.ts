import { useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { ListsSearchBody, ListsSearchPayload, SearchResultPr } from "@purr/api-types";
import { api } from "../api.ts";
import { answeredRetryMs, soonest } from "../lib/useBrowseRefresh.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import {
  readKeepingParts,
  useHostsFingerprint,
  usePreviousParts,
  type HeldPage,
  type StampedPage,
} from "./hosts.ts";
import { prSearchKey } from "./keys.ts";

/** What the servers found, as the client holds it. */
export interface SearchList extends StampedPage<SearchResultPr> {
  readonly remotes: ListsSearchPayload["remotes"];
}

const askSearch = async (body: ListsSearchBody, signal: AbortSignal): Promise<SearchList> => {
  const { prs, ...said } = await api<ListsSearchPayload>("/api/lists/search", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
  return { rows: prs, ...said };
};

export const prSearchQuery = (
  scope: string,
  query: string,
): QueryDef<HeldPage<SearchList>, DefaultError, ReturnType<typeof prSearchKey>> =>
  defineQuery({
    class: "on-demand",
    account: "github",
    recoverOnReconnect: true,
    queryKey: prSearchKey(scope, query),
    staleTime: 60_000,
    refetchInterval: (search) =>
      answeredRetryMs(search, ({ remotes }) =>
        soonest(remotes.map(({ remote }) => remote.retryAfterMs)),
      ) ?? false,
    queryFn: ({ queryKey, signal }) =>
      readKeepingParts(
        queryKey,
        () => askSearch({ q: query, scope }, signal),
        ({ remotes }) => remotes,
      ),
  });

/**
 * `passive` subscribes without ever fetching: the observer only reads what
 * another observer of the same key loaded. The finder uses it to learn
 * whether a scope is complete from its blank-query answer without that
 * observer refetching on its own (focus, reconnect, account switch) next to
 * the typed query's request, where a 403 on one could not gate the other.
 */
export const usePrSearch = (
  query: string,
  scope: string,
  { passive = false }: { passive?: boolean } = {},
): UseQueryResult<SearchList> => {
  const fingerprint = useHostsFingerprint();
  const standIn = usePreviousParts();
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- the key reads the fingerprint itself
  const queryDef = useMemo(() => prSearchQuery(scope, query), [scope, query, fingerprint]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery({
    ...queryDef,
    ...(passive ? { enabled: false } : {}),
    // The same search as the accounts were before, or else, while typing, the last words' matches.
    placeholderData: (shown) =>
      standIn<SearchList>(queryDef.queryKey) ??
      (query === "" || shown === undefined ? undefined : standIn(queryDef.queryKey, shown)),
  } as UseQueryOptions<SearchList>);
};
