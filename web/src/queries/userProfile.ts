import { previousGithubData, useAccountRevision } from "./account.ts";
import { useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { UserProfilePayload } from "@purr/api-types";
import { api } from "../api.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { userProfileKey } from "./keys.ts";

export const userProfileQuery = (
  login: string,
): QueryDef<UserProfilePayload, DefaultError, ReturnType<typeof userProfileKey>> =>
  defineQuery({
    class: "on-demand",
    account: "github",
    queryKey: userProfileKey(login),
    staleTime: 10 * 60_000,
    queryFn: () => api<UserProfilePayload>(`/api/user/${encodeURIComponent(login)}`),
  });

const userProfileDisabledQueryOptions = (login: string) => ({
  queryKey: userProfileKey(login),
  enabled: false,
  staleTime: 10 * 60_000,
  queryFn: (): Promise<UserProfilePayload> => Promise.reject(new Error("no user login")),
});

export const useUserProfile = (login: string | null): UseQueryResult<UserProfilePayload> => {
  const cleanLogin = login ?? "";
  const isEnabled = login !== null && login.length > 0;

  const client = useQueryClient();
  const account = useAccountRevision();
  const options = useMemo(() => {
    if (!isEnabled) return userProfileDisabledQueryOptions(cleanLogin);
    const q = userProfileQuery(cleanLogin);
    return {
      ...q,
      placeholderData: () => previousGithubData<UserProfilePayload>(client, q.queryKey),
      enabled: isEnabled,
    };
  }, [cleanLogin, isEnabled, client, account]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<UserProfilePayload>);
};
