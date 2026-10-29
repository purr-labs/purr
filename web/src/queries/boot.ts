import { useAccountRevision } from "./account.ts";
import { useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { BootPayload } from "@purr/api-types";
import { api, DiscardedResponseError } from "../api.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { accountSegment, bootKey } from "./keys.ts";

export const BOOT_TIMEOUT_MS = 4000;

export const bootQuery = (): QueryDef<BootPayload, DefaultError, ReturnType<typeof bootKey>> =>
  defineQuery({
    class: "on-demand",
    account: "viewer",
    queryKey: bootKey(),
    staleTime: Number.POSITIVE_INFINITY,
    retry: (failures: number, error: unknown) =>
      error instanceof DiscardedResponseError && failures < 5,
    retryDelay: (failures: number) => 250 * 2 ** failures,
    queryFn: async () => {
      const signal = AbortSignal.timeout(BOOT_TIMEOUT_MS);
      try {
        return await api<BootPayload>("/api/boot", { signal });
      } catch (error) {
        // The time-box is a final answer for startup; the route opens restored tabs.
        if (signal.aborted) throw new Error("Boot timed out", { cause: error });
        throw error;
      }
    },
  });

export const useBoot = (enabled: boolean): UseQueryResult<BootPayload> => {
  const client = useQueryClient();
  const account = useAccountRevision();
  const options = useMemo(() => {
    const q = bootQuery();
    return {
      ...q,
      enabled,
      initialData: () => {
        const key = [...q.queryKey.slice(0, -1), accountSegment(null)];
        const data = client.getQueryData<BootPayload>(key);
        return data?.revision === account ? data : undefined;
      },
    };
  }, [enabled, client, account]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<BootPayload>);
};
