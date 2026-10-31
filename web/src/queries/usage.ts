import { useQuery, type DefaultError, type UseQueryResult } from "@tanstack/react-query";
import type { UsagePayload } from "@purr/api-types";
import { api } from "../api.ts";
import { useAccountRevision } from "./account.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { usageKey } from "./keys.ts";

/** Settings → Privacy and the first-run notice: what purr would report, and whether it may. */
export const usageQuery = (): QueryDef<UsagePayload, DefaultError, ReturnType<typeof usageKey>> =>
  defineQuery({
    class: "live",
    account: "viewer",
    queryKey: usageKey(),
    queryFn: ({ signal }) => api<UsagePayload>("/api/usage", { signal }),
    retry: false,
  });

export const useUsage = (): UseQueryResult<UsagePayload> => {
  useAccountRevision();
  return useQuery(usageQuery());
};
