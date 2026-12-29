import { useQuery, type DefaultError, type UseQueryResult } from "@tanstack/react-query";
import type { ListHost, ListsRecentPayload, RecentPr } from "@purr/api-types";
import { api } from "../api.ts";
import { answeredRetryMs, hostsRetryMs } from "../lib/useBrowseRefresh.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import {
  readKeepingParts,
  useHostsFingerprint,
  usePreviousParts,
  type HeldPage,
  type StampedPage,
} from "./hosts.ts";
import { recentPrsKey } from "./keys.ts";

/** What was opened before on every server, as the client holds it. */
export interface RecentsList extends StampedPage<RecentPr> {
  readonly hosts: readonly ListHost[];
}

const askRecents = async (): Promise<RecentsList> => {
  const { prs, ...said } = await api<ListsRecentPayload>("/api/lists/recent");
  return { rows: prs, ...said };
};

export const recentPrsQuery = (): QueryDef<
  HeldPage<RecentsList>,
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
    refetchInterval: (query) => answeredRetryMs(query, ({ hosts }) => hostsRetryMs(hosts)) ?? false,
    queryFn: ({ queryKey }) => readKeepingParts(queryKey, askRecents, ({ hosts }) => hosts),
  });

export const useRecentPrs = (): UseQueryResult<RecentsList> => {
  useHostsFingerprint();
  const standIn = usePreviousParts();
  const def = recentPrsQuery();
  return useQuery({ ...def, placeholderData: () => standIn<RecentsList>(def.queryKey) });
};
