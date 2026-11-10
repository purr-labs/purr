import { previousGithubData, useAccountRevision } from "./account.ts";
import { useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { BrowsePayload } from "@purr/api-types";
import { api } from "../api.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { browseKey, type BrowseParams } from "./keys.ts";

export const browseUrl = (params: BrowseParams, after?: string): string => {
  const search = new URLSearchParams({
    scope: params.scope,
    filter: params.filter,
    state: params.state,
    sort: params.sort,
  });
  if (params.authors && params.authors.length > 0) {
    search.set("authors", params.authors.join(","));
  }
  if (params.q !== undefined && params.q !== "") {
    search.set("q", params.q);
  }
  if (params.recentlyClosed) search.set("recentlyClosed", "1");
  if (params.unresolvedThreads) search.set("unresolved", "1");
  if (after !== undefined) search.set("after", after);
  return `/api/prs/browse?${search.toString()}`;
};

export const browsePrsQuery = (
  params: BrowseParams,
  refetchInterval?: number | false,
): QueryDef<BrowsePayload, DefaultError, ReturnType<typeof browseKey>> => {
  const isTextSearch = Boolean(params.q);
  return defineQuery({
    class: "on-demand",
    account: "github",
    ...(isTextSearch ? { refetchOnWindowFocus: false } : { recoverOnReconnect: true }),
    queryKey: browseKey(params),
    staleTime: 60_000,
    ...(refetchInterval !== undefined ? { refetchInterval } : {}),
    queryFn: ({ signal }) => api<BrowsePayload>(browseUrl(params), { signal }),
  });
};

export const useBrowsePrs = (
  params: BrowseParams,
  refetchInterval: number | false,
  { passive = false }: { passive?: boolean } = {},
): UseQueryResult<BrowsePayload> => {
  const client = useQueryClient();
  const account = useAccountRevision();
  const queryDef = useMemo(
    () => browsePrsQuery(params, refetchInterval),
    [params, refetchInterval, account],
  );

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery({
    ...queryDef,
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
