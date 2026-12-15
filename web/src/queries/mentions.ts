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
import type { MentionablePayload, PrLocated } from "@purr/api-types";
import { api } from "../api.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { mentionableDisabledKey, mentionableKey } from "./keys.ts";
import { useCapabilityRefused, useRoutedPr } from "./session.ts";

export const mentionableQuery = (
  ref: PrLocated,
  query: string,
  revision?: string | null,
): QueryDef<MentionablePayload, DefaultError, ReturnType<typeof mentionableKey>> =>
  defineQuery({
    class: "on-demand",
    account: "github",
    queryKey: mentionableKey(ref, query, revision),
    staleTime: 5 * 60_000,
    queryFn: () => {
      const params = query ? `?q=${encodeURIComponent(query)}` : "";
      return api<MentionablePayload>(`${prApiPath(ref)}/mentionable${params}`);
    },
  });

const mentionableDisabledQueryOptions = (query?: string) => ({
  queryKey: mentionableDisabledKey(query),
  enabled: false,
  staleTime: 5 * 60_000,
  queryFn: (): Promise<MentionablePayload> => Promise.reject(new Error("no mentionables")),
});

export const useMentionable = (
  query: string,
  enabled: boolean,
): UseQueryResult<MentionablePayload> => {
  const pr = useRoutedPr();
  const client = useQueryClient();
  const account = useActivePrRevision(pr);
  // Not asked where the provider is known to have no people to mention.
  const peopleRefused = useCapabilityRefused("people");
  const options = useMemo(() => {
    if (!pr) return mentionableDisabledQueryOptions(query);
    const q = mentionableQuery(pr, query, account);
    return {
      ...q,
      placeholderData: () => previousGithubData<MentionablePayload>(client, q.queryKey),
      enabled: enabled && account !== undefined && !peopleRefused,
    };
  }, [enabled, pr, query, client, account, peopleRefused]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<MentionablePayload>);
};
