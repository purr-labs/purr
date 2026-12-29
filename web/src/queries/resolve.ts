// Text naming a PR (a pasted link or `owner/repo#N`, a legacy location hash, a `#pr=` link) as
// the PR it names: the server reads it (`POST /api/prs/resolve`). The client never builds a PR
// from text itself; what it gets back carries the PR's locator.

import { useQuery, type DefaultError, type UseQueryResult } from "@tanstack/react-query";
import type { PrResolveResult, TypedUnder } from "@purr/api-types";
import { DiscardedResponseError, post } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { resolvePrKey, type Resolution } from "./keys.ts";

/**
 * The PR `text` names, resolved `as` (`Resolution`): a `"locator"` (a tab's locator, or a location hash) purr's own server
 * reads without the network, so the browser's internet status never pauses the ask
 * (`networkMode: "always"`) and a change is described, and its own network policy learned, while
 * the browser is offline; `"pasted"` text may name a branch the server looks up on GitHub, so it
 * waits for the browser under TanStack's default (`"online"`). Each is its own key, so every
 * caller of one shares one definition. `under` is the finder's chip the text depends on, if it does.
 */
export const resolvePrQuery = (
  as: Resolution,
  text: string,
  under: TypedUnder = {},
): QueryDef<PrResolveResult, DefaultError, ReturnType<typeof resolvePrKey>> =>
  defineQuery({
    class: "resolution",
    account: "local",
    queryKey: resolvePrKey(as, text, under),
    staleTime: Number.POSITIVE_INFINITY,
    networkMode: as === "locator" ? "always" : "online",
    // An answer discarded because the account settled while it was asked (a cold boot) is asked
    // again at once under the settled one: a few times at most, as the revision settles once.
    retry: (failures, error) => error instanceof DiscardedResponseError && failures < 2,
    retryDelay: 0,
    queryFn: () => post<PrResolveResult>("/api/prs/resolve", { text, ...under }),
  });

/**
 * The PR `text` names, once the server has read it; undefined while asked, and for null text,
 * which asks nothing.
 */
export const useResolvedPr = (
  as: Resolution,
  text: string | null,
  under?: TypedUnder,
): UseQueryResult<PrResolveResult> =>
  useQuery({ ...resolvePrQuery(as, text ?? "", under), enabled: text !== null });

/** Asks the server which PR `text`, a locator or a location hash, names (`"locator"`). */
export const resolvePr = (text: string): Promise<PrResolveResult> =>
  queryClient.fetchQuery(resolvePrQuery("locator", text));

/** The text a location hash's `pr` value is resolved as: the hash itself, as it was pasted. */
export const hashPrText = (pr: string): string => `#${new URLSearchParams({ pr }).toString()}`;
