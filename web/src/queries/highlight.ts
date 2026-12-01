import type { DefaultError, QueryClient, QueryKey } from "@tanstack/react-query";
import type { HighlightBulkPayload, HighlightPayload, PrRefPayload } from "@purr/api-types";
import { MAX_HIGHLIGHT_BULK_SIDES, prApiPath } from "@purr/api-types";
import { api } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { captureAccountFence } from "./clientEpoch.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import {
  highlightBulkKey,
  highlightDisabledKey,
  highlightKey,
  prKey,
  repoHighlightBulkKey,
  repoHighlightKey,
} from "./keys.ts";

export type HighlightRequestPriority = "foreground" | "background";

const repoPath = (owner: string, repo: string): string =>
  `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

const highlightParams = (
  rev: string,
  path: string,
  priority?: HighlightRequestPriority,
): URLSearchParams =>
  priority === "background"
    ? new URLSearchParams({ rev, path, priority })
    : new URLSearchParams({ rev, path });

export const fetchHighlight = (
  pr: PrRefPayload,
  rev: string,
  path: string,
  signal?: AbortSignal,
  priority?: HighlightRequestPriority,
): Promise<HighlightPayload> =>
  api<HighlightPayload>(`${prApiPath(pr)}/highlight?${highlightParams(rev, path, priority)}`, {
    signal,
  });

export const fetchRepoHighlight = (
  owner: string,
  repo: string,
  rev: string,
  path: string,
  signal?: AbortSignal,
  priority?: HighlightRequestPriority,
): Promise<HighlightPayload> =>
  api<HighlightPayload>(
    `${repoPath(owner, repo)}/highlight?${highlightParams(rev, path, priority)}`,
    { signal },
  );

const runHighlightBulkQuery = async ({
  client,
  signal,
  url,
  sides,
  itemKey,
  pr,
}: {
  client: QueryClient;
  signal: AbortSignal;
  url: string;
  sides: readonly { blob: string; rev: string; path: string }[];
  itemKey: (blob: string, rev: string, path: string) => QueryKey;
  /** The PR the batch is read for, whose reset fences it; undefined for a repo batch. */
  pr: PrRefPayload | undefined;
}): Promise<readonly string[]> => {
  const current = captureAccountFence(pr === undefined ? undefined : prKey(pr));
  const batch = await api<HighlightBulkPayload>(url, {
    method: "POST",
    body: JSON.stringify({
      sides: sides.map(({ rev, path }) => ({ rev, path })),
    }),
    signal,
  });
  if (!current()) return [];
  for (const [index, side] of sides.entries()) {
    const payload = batch.sides[index] ?? {
      blob: side.blob,
      language: null,
      lines: null,
    };
    const blob = payload.blob || side.blob;
    if (!blob) continue;
    const key = itemKey(blob, side.rev, side.path);
    const state = client.getQueryState(key);
    if (state?.data !== undefined && !state.isInvalidated) continue;
    client.setQueryData(key, payload);
  }
  return sides.map((side) => `${side.rev}:${side.path}`);
};

/* oxlint-disable @tanstack/query/exhaustive-deps -- priority is a queue hint; foreground and background share one cache entry */
export const highlightQuery = (
  pr: PrRefPayload,
  blob: string,
  rev: string,
  path: string,
  priority?: HighlightRequestPriority,
): QueryDef<HighlightPayload, DefaultError, ReturnType<typeof highlightKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET highlight",
    queryKey: highlightKey(pr, blob, rev, path),
    queryFn: ({ signal }) => fetchHighlight(pr, rev, path, signal, priority),
  });

export const repoHighlightQuery = (
  owner: string,
  repo: string,
  blob: string,
  rev: string,
  path: string,
  priority?: HighlightRequestPriority,
): QueryDef<HighlightPayload, DefaultError, ReturnType<typeof repoHighlightKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoHighlightKey(owner, repo, blob, rev, path),
    queryFn: ({ signal }) => fetchRepoHighlight(owner, repo, rev, path, signal, priority),
  });
/* oxlint-enable @tanstack/query/exhaustive-deps */

export const highlightBulkQuery = (
  pr: PrRefPayload,
  sides: readonly { blob: string; rev: string; path: string }[],
): QueryDef<readonly string[], DefaultError, ReturnType<typeof highlightBulkKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "POST highlight/bulk",
    queryKey: highlightBulkKey(pr, sides),
    staleTime: 0,
    retry: false,
    queryFn: ({ client, signal }) =>
      runHighlightBulkQuery({
        client,
        signal,
        url: `${prApiPath(pr)}/highlight/bulk`,
        pr,
        sides,
        itemKey: (blob, rev, path) => highlightKey(pr, blob, rev, path),
      }),
  });

export const repoHighlightBulkQuery = (
  owner: string,
  repo: string,
  sides: readonly { blob: string; rev: string; path: string }[],
): QueryDef<readonly string[], DefaultError, ReturnType<typeof repoHighlightBulkKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoHighlightBulkKey(owner, repo, sides),
    staleTime: 0,
    retry: false,
    queryFn: ({ client, signal }) =>
      runHighlightBulkQuery({
        client,
        signal,
        url: `${repoPath(owner, repo)}/highlight/bulk`,
        pr: undefined,
        sides,
        itemKey: (blob, rev, path) => repoHighlightKey(owner, repo, blob, rev, path),
      }),
  });

export const highlightDisabledQuery = (): QueryDef<
  HighlightPayload | null,
  DefaultError,
  ReturnType<typeof highlightDisabledKey>
> =>
  defineQuery<HighlightPayload | null, ReturnType<typeof highlightDisabledKey>>({
    class: "snapshot",
    account: "local",
    queryKey: highlightDisabledKey(),
    enabled: false,
    queryFn: () => null,
  });

const runPrefetchHighlights = async (
  sides: readonly { blob: string; rev: string; path: string }[],
  itemKey: (side: { blob: string; rev: string; path: string }) => QueryKey,
  fetchBulk: (chunk: readonly { blob: string; rev: string; path: string }[]) => Promise<unknown>,
): Promise<void> => {
  const isMissing = (side: { blob: string; rev: string; path: string }): boolean => {
    const state = queryClient.getQueryState(itemKey(side));
    return (state?.data === undefined || state.isInvalidated) && state?.fetchStatus !== "fetching";
  };
  const missing = sides.filter(isMissing);
  for (let start = 0; start < missing.length; start += MAX_HIGHLIGHT_BULK_SIDES) {
    const chunk = missing.slice(start, start + MAX_HIGHLIGHT_BULK_SIDES).filter(isMissing);
    if (chunk.length === 0) continue;
    await fetchBulk(chunk).catch(() => {});
  }
};

export const prefetchHighlights = async (
  pr: PrRefPayload,
  sides: readonly { blob: string; rev: string; path: string }[],
): Promise<void> =>
  runPrefetchHighlights(
    sides,
    (side) => highlightKey(pr, side.blob, side.rev, side.path),
    (chunk) => queryClient.fetchQuery(highlightBulkQuery(pr, chunk)),
  );

export const prefetchRepoHighlights = async (
  owner: string,
  repo: string,
  sides: readonly { blob: string; rev: string; path: string }[],
): Promise<void> =>
  runPrefetchHighlights(
    sides,
    (side) => repoHighlightKey(owner, repo, side.blob, side.rev, side.path),
    (chunk) => queryClient.fetchQuery(repoHighlightBulkQuery(owner, repo, chunk)),
  );

/** Whether `side`'s highlighting is neither cached nor already being fetched. */
export const lacksHighlight = (
  pr: PrRefPayload,
  side: { blob: string; rev: string; path: string },
): boolean => {
  const def = highlightQuery(pr, side.blob, side.rev, side.path);
  const data = queryClient.getQueryData(def.queryKey);
  const state = queryClient.getQueryState(def.queryKey);
  return data === undefined && state?.fetchStatus !== "fetching";
};

export const lacksRepoHighlight = (
  owner: string,
  repo: string,
  side: { blob: string; rev: string; path: string },
): boolean => {
  const def = repoHighlightQuery(owner, repo, side.blob, side.rev, side.path);
  const data = queryClient.getQueryData(def.queryKey);
  const state = queryClient.getQueryState(def.queryKey);
  return data === undefined && state?.fetchStatus !== "fetching";
};
