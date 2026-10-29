import { useQuery, type DefaultError, type UseQueryResult } from "@tanstack/react-query";
import type { StoragePayload } from "@purr/api-types";
import { api } from "../api.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { storageKey } from "./keys.ts";

export const storageQuery = (): QueryDef<StoragePayload, DefaultError, typeof storageKey> =>
  defineQuery({
    class: "live",
    account: "local",
    queryKey: storageKey,
    queryFn: () => api<StoragePayload>("/api/storage"),
    refetchInterval: (query) => {
      const deepening = (query.state.data?.repos ?? []).some((r) => r.history === "deepening");
      return deepening ? 2_000 : false;
    },
    retry: false,
  });

export const useStorage = (): UseQueryResult<StoragePayload> => useQuery(storageQuery());
