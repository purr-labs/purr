import { previousGithubData, useAccountRevision } from "./account.ts";
import {
  useQueryClient,
  useQuery,
  type DefaultError,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { RecentPrsPayload } from "@purr/api-types";
import { api } from "../api.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { recentPrsKey } from "./keys.ts";

export const recentPrsQuery = (): QueryDef<
  RecentPrsPayload,
  DefaultError,
  ReturnType<typeof recentPrsKey>
> =>
  defineQuery({
    class: "on-demand",
    account: "github",
    recoverOnReconnect: true,
    queryKey: recentPrsKey(),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: () => api<RecentPrsPayload>("/api/prs/recent"),
  });

export const useRecentPrs = (): UseQueryResult<RecentPrsPayload> => {
  const client = useQueryClient();
  useAccountRevision();
  const def = recentPrsQuery();
  return useQuery({
    ...def,
    placeholderData: () => previousGithubData<RecentPrsPayload>(client, def.queryKey),
  });
};
