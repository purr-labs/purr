import { previousGithubData, useAccountRevision } from "./account.ts";
import { useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { SearchPrsPayload } from "@purr/api-types";
import { api } from "../api.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { prSearchKey } from "./keys.ts";

export const prSearchQuery = (
  scope: string,
  query: string,
): QueryDef<SearchPrsPayload, DefaultError, ReturnType<typeof prSearchKey>> =>
  defineQuery({
    class: "on-demand",
    account: "github",
    recoverOnReconnect: true,
    queryKey: prSearchKey(scope, query),
    staleTime: 60_000,
    queryFn: ({ signal }) =>
      api<SearchPrsPayload>(
        `/api/prs/search?q=${encodeURIComponent(query)}&scope=${encodeURIComponent(scope)}`,
        { signal },
      ),
  });

export const usePrSearch = (query: string, scope: string): UseQueryResult<SearchPrsPayload> => {
  const client = useQueryClient();
  const account = useAccountRevision();
  const queryDef = useMemo(() => prSearchQuery(scope, query), [scope, query, account]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery({
    ...queryDef,
    placeholderData: (previous) =>
      (query.length > 0 ? previous : undefined) ??
      previousGithubData<SearchPrsPayload>(client, queryDef.queryKey),
  } as UseQueryOptions<SearchPrsPayload>);
};
