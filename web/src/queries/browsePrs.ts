import { useMemo } from "react";
import {
  hashKey,
  useQuery,
  type DefaultError,
  type QueryClient,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import {
  DEGRADED_REMOTE_STATUSES,
  type BrowseSource,
  type ListHost,
  type ListsBrowseBody,
  type ListsBrowsePayload,
  type RemoteSearchState,
} from "@purr/api-types";
import { api } from "../api.ts";
import { browseRefetchInterval, hostsRetryMs, loadingRetryMs } from "../lib/useBrowseRefresh.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { defaultRefetchInterval } from "./defineTypes.ts";
import { previousParts, readParts, useAccountsFingerprint, type HeldPage } from "./hosts.ts";
import { browseKey, browsePrefix, type BrowseParams } from "./keys.ts";

/** A page of the pull requests of every server, as the client holds it. */
export interface BrowseList extends Omit<ListsBrowsePayload, "sources"> {
  /** Undefined when the rows name no account: purr has one. */
  sources?: BrowseSource[];
  /** What became of the read as a whole: ok once a server answered well (`remoteOf`). */
  remote: RemoteSearchState;
  /** Which list it is a page of (`isPageOf`). */
  list: string;
}

/** What a list is asked with: its key, but not whose accounts it is read as. */
const listOf = (params: BrowseParams): string => {
  const [, , ...area] = browseKey(params);
  return hashKey(area);
};

/**
 * Whether `page` is one of the list `params` ask for. While an answer is on its way the page shown
 * may be another list's, or this one's as the accounts were before.
 */
export const isPageOf = (page: BrowseList, params: BrowseParams): boolean =>
  page.list === listOf(params);

/**
 * One server's own state. Of several: a good one, the one with the fewest requests left; while
 * none is, one that failed before one that nobody is signed in to, which is no failure.
 */
const remoteOf = (hosts: readonly ListHost[]): RemoteSearchState => {
  const said = hosts.flatMap(({ status, remote }) => (status === "ok" && remote ? [remote] : []));
  const [scarcest] = said
    .filter(({ status }) => status === "ok")
    .toSorted((a, b) => (a.remaining ?? Infinity) - (b.remaining ?? Infinity));
  return (
    scarcest ??
    said.find(
      ({ status, code }) => DEGRADED_REMOTE_STATUSES.has(status) && code !== "signed-out",
    ) ??
    said[0] ?? { status: "skipped" }
  );
};

/** Asks for one page: the first, or the one `next` names. */
const askForPage = async (
  params: BrowseParams,
  more: Pick<ListsBrowseBody, "background" | "next">,
  signal?: AbortSignal,
): Promise<BrowseList> => {
  const body: ListsBrowseBody = { ...params, ...more };
  const { sources, ...page } = await api<ListsBrowsePayload>("/api/lists/browse", {
    method: "POST",
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  });
  return {
    ...page,
    ...(sources.length === 0 ? {} : { sources }),
    remote: remoteOf(page.hosts),
    list: listOf(params),
  };
};

export const browsePrsQuery = (
  params: BrowseParams,
  { deliberate = false }: { deliberate?: boolean } = {},
): QueryDef<HeldPage<BrowseList>, DefaultError, ReturnType<typeof browseKey>> => {
  const isTextSearch = Boolean(params.q);
  // `deliberate` only marks the request; the answer lands in the same cache entry.
  // oxlint-disable-next-line @tanstack/query/exhaustive-deps
  return defineQuery({
    class: "on-demand",
    account: "github",
    ...(isTextSearch ? { refetchOnWindowFocus: false } : { recoverOnReconnect: true }),
    queryKey: browseKey(params),
    staleTime: 60_000,
    // A text search asks again while its own answer still has a source loading (a late identity
    // answers into its cache, and nothing else would ask the search again); it stops by itself
    // once none is. TanStack's function form reads the query's own latest answer.
    ...(isTextSearch
      ? {
          refetchInterval: (query) =>
            loadingRetryMs(query.state.data?.sources) ??
            hostsRetryMs(query.state.data?.hosts) ??
            defaultRefetchInterval(query),
        }
      : {}),
    // A refetch of an answer already held (the poll, focus, reconnect) is automatic work the
    // server may hold back to keep headroom, and so is reading the list again because an account
    // moved, while the others' rows stay; a first load and a deliberate refresh are not.
    queryFn: ({ signal, client, queryKey }) => {
      const held = (client.getQueryState(queryKey)?.dataUpdatedAt ?? 0) > 0;
      const background = !deliberate && (held || previousParts(queryKey) !== undefined);
      return readParts(queryKey, () => askForPage(params, { background }, signal));
    },
  });
};

/** The Refresh button: a deliberate read of the same cache entry the poll keeps fresh. */
export const refreshBrowsePrs = (client: QueryClient, params: BrowseParams): Promise<BrowseList> =>
  client.fetchQuery({ ...browsePrsQuery(params, { deliberate: true }), staleTime: 0 });

/**
 * Reads the lists again after something changed the accounts, `before` being `browsePrefix()` from
 * before it. When an account moved the lists have other keys, under which they are being read
 * already; a second read would only ask GitHub for the same again.
 */
export const rereadLists = async (
  client: QueryClient,
  before: ReturnType<typeof browsePrefix>,
): Promise<void> => {
  if (hashKey(browsePrefix()) === hashKey(before)) {
    await client.invalidateQueries({ queryKey: before });
  }
};

/** "Load more": the page `next` names (`BrowseList.next`), which no query holds. */
export const moreBrowsePrs = (
  params: BrowseParams,
  next: Readonly<Record<string, string>>,
): Promise<BrowseList> => readParts(browseKey(params), () => askForPage(params, { next }));

/**
 * The list's first page. `poll` is the "someone is looking" gate (`useVisibleAndFocused`); while
 * it holds, the interval is read from the query's own latest answer (TanStack's function form,
 * re-evaluated as each answer lands), so a source that stops loading or a budget that runs low
 * sets the next poll at once rather than one render later. `passive` asks for nothing and shows
 * what is held.
 */
export const useBrowsePrs = (
  params: BrowseParams,
  poll: boolean,
  { passive = false }: { passive?: boolean } = {},
): UseQueryResult<BrowseList> => {
  const fingerprint = useAccountsFingerprint();
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- the key reads the fingerprint itself
  const queryDef = useMemo(() => browsePrsQuery(params), [params, fingerprint]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery({
    ...queryDef,
    refetchInterval: poll
      ? (query: { state: { data?: BrowseList } }) => {
          const data = query.state.data;
          return browseRefetchInterval(
            true,
            data?.remote.status,
            data?.remote.remaining,
            data?.sources,
            data?.hosts,
          );
        }
      : false,
    enabled: !passive,
    // The same list as the accounts were before, or else, until it answers, the one shown so far.
    placeholderData: (shown) =>
      previousParts<BrowseList>(queryDef.queryKey) ??
      (passive || shown === undefined ? undefined : previousParts(queryDef.queryKey, shown)),
  } as UseQueryOptions<BrowseList>);
};

export const useBrowsePrsSearch = (
  params: BrowseParams,
  q: string,
  enabled: boolean,
): UseQueryResult<BrowseList> => {
  const fingerprint = useAccountsFingerprint();
  const searchParams = useMemo(() => ({ ...params, q }), [params, q]);
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- the key reads the fingerprint itself
  const queryDef = useMemo(() => browsePrsQuery(searchParams), [searchParams, fingerprint]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery({
    ...queryDef,
    enabled,
    // What the same words found stays while an account loads; other words' matches never show.
    placeholderData: () => previousParts<BrowseList>(queryDef.queryKey),
  } as UseQueryOptions<BrowseList>);
};
