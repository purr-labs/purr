import { previousGithubData, useAccountRevision } from "./account.ts";
import { useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type DefaultError,
  type QueryClient,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { BrowsePayload } from "@purr/api-types";
import { api } from "../api.ts";
import { browseRefetchInterval, loadingRetryMs } from "../lib/useBrowseRefresh.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { defaultRefetchInterval } from "./defineTypes.ts";
import { browseKey, type BrowseParams } from "./keys.ts";

export const browseUrl = (params: BrowseParams, after?: string, background?: boolean): string => {
  const search = new URLSearchParams({
    scope: params.scope,
    filter: params.filter,
    state: params.state,
    sort: params.sort,
  });
  if (params.authors && params.authors.length > 0) {
    search.set("authors", params.authors.join(","));
  }
  if (params.identities && params.identities.length > 0) {
    search.set("identities", params.identities.join(","));
  }
  if (params.q !== undefined && params.q !== "") {
    search.set("q", params.q);
  }
  if (params.recentlyClosed) search.set("recentlyClosed", "1");
  if (params.unresolvedThreads) search.set("unresolved", "1");
  if (after !== undefined) search.set("after", after);
  if (background) search.set("background", "1");
  return `/api/prs/browse?${search.toString()}`;
};

export const browsePrsQuery = (
  params: BrowseParams,
  { deliberate = false }: { deliberate?: boolean } = {},
): QueryDef<BrowsePayload, DefaultError, ReturnType<typeof browseKey>> => {
  const isTextSearch = Boolean(params.q);
  // `deliberate` only marks the request; the answer lands in the same cache entry.
  // oxlint-disable-next-line @tanstack/query/exhaustive-deps
  return defineQuery({
    class: "on-demand",
    account: "github",
    ...(isTextSearch ? { refetchOnWindowFocus: false } : { recoverOnReconnect: true }),
    queryKey: browseKey(params),
    staleTime: 60_000,
    // A text search asks again while its own answer still has a source loading (a late identity
    // answers into its cache, and nothing else would ask the search again); it stops by itself
    // once none is. TanStack's function form reads the query's own latest answer.
    ...(isTextSearch
      ? {
          refetchInterval: (query) =>
            loadingRetryMs(query.state.data?.sources) ?? defaultRefetchInterval(query),
        }
      : {}),
    // A refetch of an answer already held (the poll, focus, reconnect) is automatic work the
    // server may hold back to keep headroom; a first load and a deliberate refresh are not.
    queryFn: ({ signal, client, queryKey }) => {
      const background = !deliberate && (client.getQueryState(queryKey)?.dataUpdatedAt ?? 0) > 0;
      return api<BrowsePayload>(browseUrl(params, undefined, background), { signal });
    },
  });
};

/** The Refresh button: a deliberate read of the same cache entry the poll keeps fresh. */
export const refreshBrowsePrs = (
  client: QueryClient,
  params: BrowseParams,
): Promise<BrowsePayload> =>
  client.fetchQuery({ ...browsePrsQuery(params, { deliberate: true }), staleTime: 0 });

/**
 * The list's first page. `poll` is the "someone is looking" gate (`useVisibleAndFocused`); while
 * it holds, the interval is read from the query's own latest answer (TanStack's function form,
 * re-evaluated as each answer lands), so a source that stops loading or a budget that runs low
 * sets the next poll at once rather than one render later.
 */
export const useBrowsePrs = (
  params: BrowseParams,
  poll: boolean,
  { passive = false }: { passive?: boolean } = {},
): UseQueryResult<BrowsePayload> => {
  const client = useQueryClient();
  const account = useAccountRevision();
  const queryDef = useMemo(() => browsePrsQuery(params), [params, account]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery({
    ...queryDef,
    refetchInterval: poll
      ? (query: { state: { data?: BrowsePayload } }) => {
          const data = query.state.data;
          return browseRefetchInterval(
            true,
            data?.remote.status,
            data?.remote.remaining,
            data?.sources,
          );
        }
      : false,
    ...(passive
      ? { enabled: false }
      : {
          placeholderData: (previous) =>
            previous ?? previousGithubData<BrowsePayload>(client, queryDef.queryKey),
        }),
  } as UseQueryOptions<BrowsePayload>);
};

export const useBrowsePrsSearch = (
  params: BrowseParams,
  q: string,
  enabled: boolean,
): UseQueryResult<BrowsePayload> => {
  const account = useAccountRevision();
  const searchParams = useMemo(() => ({ ...params, q }), [params, q]);
  const queryDef = useMemo(() => browsePrsQuery(searchParams), [searchParams, account]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery({
    ...queryDef,
    enabled,
  } as UseQueryOptions<BrowsePayload>);
};
