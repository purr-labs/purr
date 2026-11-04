import type { DefaultError, QueryClient, QueryKey } from "@tanstack/react-query";
import type { HighlightBulkPayload, HighlightPayload, PrRefPayload } from "@purr/api-types";
import { MAX_HIGHLIGHT_BULK_SIDES } from "@purr/api-types";
import { api, getAccountRevision } from "../api.ts";
import { prPath } from "../lib/prRef.ts";
import { queryClient } from "../queryClient.ts";
import { getClientEpoch } from "./clientEpoch.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import {
  highlightBulkKey,
  highlightBulkKeySides,
  highlightBulkPrefix,
  highlightDisabledKey,
  highlightKey,
  repoHighlightBulkKey,
  repoHighlightBulkPrefix,
  repoHighlightKey,
} from "./keys.ts";

const repoPath = (owner: string, repo: string): string =>
  `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

export const fetchHighlight = (
  pr: PrRefPayload,
  rev: string,
  path: string,
  signal?: AbortSignal,
): Promise<HighlightPayload> =>
  api<HighlightPayload>(`${prPath(pr)}/highlight?${new URLSearchParams({ rev, path })}`, {
    signal,
  });

export const fetchRepoHighlight = (
  owner: string,
  repo: string,
  rev: string,
  path: string,
  signal?: AbortSignal,
): Promise<HighlightPayload> =>
  api<HighlightPayload>(
    `${repoPath(owner, repo)}/highlight?${new URLSearchParams({ rev, path })}`,
    { signal },
  );

const runHighlightQuery = async ({
  client,
  signal,
  key,
  blob,
  rev,
  path,
  bulkPrefix,
  fetchBulk,
  fetchSingle,
}: {
  client: QueryClient;
  signal: AbortSignal;
  key: QueryKey;
  blob: string;
  rev: string;
  path: string;
  bulkPrefix: QueryKey;
  fetchBulk: (
    sides: readonly { blob: string; rev: string; path: string }[],
  ) => Promise<readonly string[]>;
  fetchSingle: () => Promise<HighlightPayload>;
}): Promise<HighlightPayload> => {
  const target = `${rev}:${path}`;
  const bulk = client.getQueryCache().findAll({
    queryKey: bulkPrefix,
    fetchStatus: "fetching",
    predicate: (query) => highlightBulkKeySides(query.queryKey)?.includes(target) ?? false,
  })[0];
  const bulkSides = bulk ? highlightBulkKeySides(bulk.queryKey) : null;
  if (bulkSides) {
    try {
      await fetchBulk(
        bulkSides.map((entry) => {
          const sep = entry.indexOf(":");
          const sideRev = entry.slice(0, sep);
          const sidePath = entry.slice(sep + 1);
          return {
            blob: sideRev === rev && sidePath === path ? blob : "",
            rev: sideRev,
            path: sidePath,
          };
        }),
      );
      const seeded = client.getQueryData<HighlightPayload>(key);
      if (seeded !== undefined && !client.getQueryState(key)?.isInvalidated) return seeded;
    } catch {
      if (signal.aborted) throw new Error("Aborted");
    }
  }
  return fetchSingle();
};

const runHighlightBulkQuery = async ({
  client,
  signal,
  url,
  sides,
  itemKey,
}: {
  client: QueryClient;
  signal: AbortSignal;
  url: string;
  sides: readonly { blob: string; rev: string; path: string }[];
  itemKey: (blob: string, rev: string, path: string) => QueryKey;
}): Promise<readonly string[]> => {
  const epoch = getClientEpoch();
  const account = getAccountRevision();
  const batch = await api<HighlightBulkPayload>(url, {
    method: "POST",
    body: JSON.stringify({
      sides: sides.map(({ rev, path }) => ({ rev, path })),
    }),
    signal,
  });
  if (epoch !== getClientEpoch() || account !== getAccountRevision()) return [];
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

export const highlightQuery = (
  pr: PrRefPayload,
  blob: string,
  rev: string,
  path: string,
): QueryDef<HighlightPayload, DefaultError, ReturnType<typeof highlightKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET highlight",
    queryKey: highlightKey(pr, blob, rev, path),
    queryFn: ({ client, signal }) =>
      runHighlightQuery({
        client,
        signal,
        key: highlightKey(pr, blob, rev, path),
        blob,
        rev,
        path,
        bulkPrefix: highlightBulkPrefix(pr),
        fetchBulk: (sides) => client.fetchQuery(highlightBulkQuery(pr, sides)),
        fetchSingle: () => fetchHighlight(pr, rev, path, signal),
      }),
  });

export const repoHighlightQuery = (
  owner: string,
  repo: string,
  blob: string,
  rev: string,
  path: string,
): QueryDef<HighlightPayload, DefaultError, ReturnType<typeof repoHighlightKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoHighlightKey(owner, repo, blob, rev, path),
    queryFn: ({ client, signal }) =>
      runHighlightQuery({
        client,
        signal,
        key: repoHighlightKey(owner, repo, blob, rev, path),
        blob,
        rev,
        path,
        bulkPrefix: repoHighlightBulkPrefix(owner, repo),
        fetchBulk: (sides) => client.fetchQuery(repoHighlightBulkQuery(owner, repo, sides)),
        fetchSingle: () => fetchRepoHighlight(owner, repo, rev, path, signal),
      }),
  });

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
        url: `${prPath(pr)}/highlight/bulk`,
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
