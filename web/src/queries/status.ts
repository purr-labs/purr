import { prApiPath } from "@purr/api-types";
import { previousGithubData } from "./account.ts";
import { useActivePrRevision } from "./acting.ts";
import { useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { PrLocated, PrStatusPayload } from "@purr/api-types";
import { api, ApiError } from "../api.ts";
import { defineQuery, isTerminalError, type QueryDef } from "./define.ts";
import { statusDisabledKey, statusKey } from "./keys.ts";
import { useRoutedPr, useStatusPolled } from "./session.ts";

export const STATUS_POLL_INTERVAL_MS = 30_000;

export const statusQuery = (
  ref: PrLocated,
): QueryDef<PrStatusPayload, DefaultError, ReturnType<typeof statusKey>> =>
  defineQuery({
    class: "live",
    account: "github",
    recoverOnReconnect: true,
    queryKey: statusKey(ref),
    refetchInterval: STATUS_POLL_INTERVAL_MS,
    staleTime: 0,
    refetchOnWindowFocus: true,
    terminal: (error: unknown) => {
      if (error instanceof ApiError && error.status === 404) {
        return false;
      }
      return isTerminalError(error);
    },
    queryFn: () => api<PrStatusPayload>(`${prApiPath(ref)}/status`),
  });

export const statusDisabledQueryOptions = {
  queryKey: statusDisabledKey(),
  enabled: false,
  staleTime: 0,
  queryFn: (): Promise<PrStatusPayload> => Promise.reject(new Error("no PR open")),
};

export const useStatus = (): UseQueryResult<PrStatusPayload> => {
  const pr = useRoutedPr();
  const client = useQueryClient();
  const account = useActivePrRevision(pr);
  // A change the server does not poll has no status to ask for.
  const polled = useStatusPolled();
  const options = useMemo(() => {
    if (!pr || !polled) return statusDisabledQueryOptions;
    const query = statusQuery(pr);
    return {
      ...query,
      placeholderData: () => previousGithubData<PrStatusPayload>(client, query.queryKey),
      enabled: account !== undefined,
    };
  }, [pr, polled, client, account]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<PrStatusPayload>);
};
