import { queryClient } from "../queryClient.ts";
import { useMemo } from "react";
import {
  queryOptions,
  useQuery,
  type DefaultError,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { ClonePayload } from "@purr/api-types";
import { api, ApiError, post } from "../api.ts";
import { globalReadHost, hostReadScope, repoReadPath, type GlobalReadScope } from "../lib/prRef.ts";
import { defineQuery, isTerminalError, type QueryDef } from "./define.ts";
import { cloneDisabledKey, cloneKey } from "./keys.ts";

export const CLONE_POLL_INTERVAL_MS = 1000;

/** The key of a clone's history, or of the query that asks for none. */
type CloneQueryKey = ReturnType<typeof cloneKey> | ReturnType<typeof cloneDisabledKey>;

/** The clone of `repo`, a repository of the server `scope` reads. */
export const cloneQuery = (
  scope: GlobalReadScope,
  repo: string,
): QueryDef<ClonePayload, DefaultError, CloneQueryKey> =>
  defineQuery<ClonePayload, CloneQueryKey>({
    class: "live",
    account: "local",
    queryKey: cloneKey(scope, repo),
    queryFn: () => api<ClonePayload>(`${repoReadPath(scope, repo)}/clone`),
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

const cloneDisabledQueryOptions = queryOptions<
  ClonePayload,
  DefaultError,
  ClonePayload,
  CloneQueryKey
>({
  queryKey: cloneDisabledKey(),
  enabled: false,
  staleTime: 0,
  queryFn: (): Promise<ClonePayload> => Promise.reject(new Error("no clone repo")),
});

export const useClone = (
  host: string | undefined,
  repo: string | null,
  enabled: boolean = true,
  poll = true,
): UseQueryResult<ClonePayload> => {
  const hasIdentity = repo !== null && repo !== "";
  // What the key and the path name: the only server's name may be known later than the repo's.
  const server = globalReadHost(hostReadScope(host));
  const options = useMemo(() => {
    if (!hasIdentity) return cloneDisabledQueryOptions;
    const query = cloneQuery(hostReadScope(server), repo);
    return {
      ...query,
      enabled: enabled && hasIdentity,
      ...(poll ? {} : { refetchInterval: false as const }),
    };
  }, [hasIdentity, server, repo, enabled, poll]);

  return useQuery(options);
};

export const fetchCloneState = (scope: GlobalReadScope, repo: string): Promise<ClonePayload> =>
  queryClient.fetchQuery({ ...cloneQuery(scope, repo), staleTime: 0 });

export const startCloneDeepen = async (scope: GlobalReadScope, repo: string): Promise<void> => {
  await post<ClonePayload>(`${repoReadPath(scope, repo)}/clone/deepen`);
  await queryClient.invalidateQueries({ queryKey: cloneKey(scope, repo) });
};

export const cancelCloneDeepen = async (scope: GlobalReadScope, repo: string): Promise<void> => {
  await post<ClonePayload>(`${repoReadPath(scope, repo)}/clone/cancel`);
  await queryClient.invalidateQueries({ queryKey: cloneKey(scope, repo) });
};
