import { previousGithubData, useAccountRevision } from "./account.ts";
import { useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { MentionablePayload, PrRefPayload } from "@purr/api-types";
import { api } from "../api.ts";
import { prPath } from "../lib/prRef.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { mentionableDisabledKey, mentionableKey } from "./keys.ts";
import { useRoutedPr } from "./session.ts";

export const mentionableQuery = (
  ref: PrRefPayload,
  query: string,
): QueryDef<MentionablePayload, DefaultError, ReturnType<typeof mentionableKey>> =>
  defineQuery({
    class: "on-demand",
    account: "github",
    queryKey: mentionableKey(ref, query),
    staleTime: 5 * 60_000,
    queryFn: () => {
      const params = query ? `?q=${encodeURIComponent(query)}` : "";
      return api<MentionablePayload>(`${prPath(ref)}/mentionable${params}`);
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
  const account = useAccountRevision();
  const options = useMemo(() => {
    if (!pr) return mentionableDisabledQueryOptions(query);
    const q = mentionableQuery(pr, query);
    return {
      ...q,
      placeholderData: () => previousGithubData<MentionablePayload>(client, q.queryKey),
      enabled: enabled && pr !== null,
    };
  }, [enabled, pr, query, client, account]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<MentionablePayload>);
};
