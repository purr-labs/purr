import { queryClient } from "../queryClient.ts";
import { useMemo } from "react";
import { useQuery, type DefaultError, type UseQueryResult } from "@tanstack/react-query";
import type { ClonePayload } from "@purr/api-types";
import { api, ApiError, post } from "../api.ts";
import { defineQuery, isTerminalError, type QueryDef } from "./define.ts";
import { cloneDisabledKey, cloneKey } from "./keys.ts";

export const CLONE_POLL_INTERVAL_MS = 1000;

export const cloneQuery = (
  repo: string,
): QueryDef<ClonePayload, DefaultError, ReturnType<typeof cloneKey>> =>
  defineQuery({
    class: "live",
    account: "local",
    queryKey: cloneKey(repo),
    queryFn: () => api<ClonePayload>(`/api/storage/clone/${repo}`),
    refetchInterval: (query) =>
      query.state.data?.state === "deepening" ? CLONE_POLL_INTERVAL_MS : false,
    retry: false,
    terminal: (error: unknown) => {
      if (error instanceof ApiError) {
        if (error.status === 404 || error.status === 503) return true;
        if (error.code === "clone_missing" || error.code === "deepen_disabled") return true;
      }
      return isTerminalError(error);
    },
  });

const cloneDisabledQueryOptions = {
  queryKey: cloneDisabledKey(),
  enabled: false,
  staleTime: 0,
  queryFn: (): Promise<ClonePayload> => Promise.reject(new Error("no clone repo")),
};

export const useClone = (
  repo: string | null,
  enabled: boolean = true,
  poll = true,
): UseQueryResult<ClonePayload> => {
  const hasIdentity = repo !== null && repo !== "";
  const options = useMemo(() => {
    if (!hasIdentity) return cloneDisabledQueryOptions;
    const query = cloneQuery(repo);
    return {
      ...query,
      enabled: enabled && hasIdentity,
      ...(poll ? {} : { refetchInterval: false as const }),
    };
  }, [hasIdentity, repo, enabled, poll]);

  return useQuery(options);
};

export const fetchCloneState = (repo: string): Promise<ClonePayload> =>
  queryClient.fetchQuery({ ...cloneQuery(repo), staleTime: 0 });

export const startCloneDeepen = async (repo: string): Promise<void> => {
  await post<ClonePayload>(`/api/storage/clone/${repo}/deepen`);
  await queryClient.invalidateQueries({ queryKey: cloneKey(repo) });
};

export const cancelCloneDeepen = async (repo: string): Promise<void> => {
  await post<ClonePayload>(`/api/storage/clone/${repo}/cancel`);
  await queryClient.invalidateQueries({ queryKey: cloneKey(repo) });
};
