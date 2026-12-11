// Text naming a PR (a pasted link or `owner/repo#N`, a legacy location hash, a `#pr=` link) as
// the PR it names: the server reads it (`POST /api/prs/resolve`). The client never builds a PR
// from text itself; what it gets back carries the PR's locator.

import { useQuery, type DefaultError, type UseQueryResult } from "@tanstack/react-query";
import type { PrResolveResult } from "@purr/api-types";
import { DiscardedResponseError, post } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { resolvePrKey } from "./keys.ts";

export const resolvePrQuery = (
  text: string,
): QueryDef<PrResolveResult, DefaultError, ReturnType<typeof resolvePrKey>> =>
  defineQuery({
    class: "resolution",
    account: "local",
    queryKey: resolvePrKey(text),
    staleTime: Number.POSITIVE_INFINITY,
    // An answer discarded because the account settled while it was asked (a cold boot) is asked
    // again at once under the settled one: a few times at most, as the revision settles once.
    retry: (failures, error) => error instanceof DiscardedResponseError && failures < 2,
    retryDelay: 0,
    queryFn: () => post<PrResolveResult>("/api/prs/resolve", { text }),
  });

// oxlint-disable-next-line purr/query-definitions -- the observer of no text: never fetches
const NO_TEXT = {
  queryKey: resolvePrKey(""),
  enabled: false,
  queryFn: (): Promise<PrResolveResult> => Promise.reject(new Error("no text")),
};

/** The PR `text` names, once the server has read it; undefined for null text or while asked. */
export const useResolvedPr = (text: string | null): UseQueryResult<PrResolveResult> =>
  useQuery(text === null ? NO_TEXT : resolvePrQuery(text));

/** Asks the server which PR `text` names. */
export const resolvePr = (text: string): Promise<PrResolveResult> =>
  queryClient.fetchQuery(resolvePrQuery(text));

/** The text a location hash's `pr` value is resolved as: the hash itself, as it was pasted. */
export const hashPrText = (pr: string): string => `#${new URLSearchParams({ pr }).toString()}`;
