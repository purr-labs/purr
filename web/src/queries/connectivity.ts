import { useQuery, type DefaultError, type UseQueryResult } from "@tanstack/react-query";
import type { ConnectivityPayload } from "@purr/api-types";
import { api } from "../api.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { connectivityKey } from "./keys.ts";

export const CONNECTIVITY_POLL_INTERVAL_MS = 10_000;

export const connectivityQuery = (): QueryDef<
  ConnectivityPayload,
  DefaultError,
  typeof connectivityKey
> =>
  defineQuery({
    class: "live",
    account: "local",
    queryKey: connectivityKey,
    refetchInterval: CONNECTIVITY_POLL_INTERVAL_MS,
    queryFn: () => api<ConnectivityPayload>("/api/connectivity"),
  });

export const useConnectivity = (): UseQueryResult<ConnectivityPayload> =>
  useQuery(connectivityQuery());
