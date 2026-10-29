import type { DefaultError } from "@tanstack/react-query";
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
} from "./keys.ts";

export const fetchHighlight = (
  pr: PrRefPayload,
  rev: string,
  path: string,
  signal?: AbortSignal,
): Promise<HighlightPayload> =>
  api<HighlightPayload>(`${prPath(pr)}/highlight?${new URLSearchParams({ rev, path })}`, {
    signal,
  });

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
    queryFn: async ({ client, signal }) => {
      const key = highlightKey(pr, blob, rev, path);
      const target = `${rev}:${path}`;
      const bulk = client.getQueryCache().findAll({
        queryKey: highlightBulkPrefix(pr),
        fetchStatus: "fetching",
        predicate: (query) => highlightBulkKeySides(query.queryKey)?.includes(target) ?? false,
      })[0];
      const bulkSides = bulk ? highlightBulkKeySides(bulk.queryKey) : null;
      if (bulkSides) {
        try {
          await client.fetchQuery(
            highlightBulkQuery(
              pr,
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
            ),
          );
          const seeded = client.getQueryData<HighlightPayload>(key);
          if (seeded !== undefined && !client.getQueryState(key)?.isInvalidated) return seeded;
        } catch {
          if (signal.aborted) throw new Error("Aborted");
        }
      }
      return fetchHighlight(pr, rev, path, signal);
    },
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
    queryFn: async ({ client, signal }): Promise<readonly string[]> => {
      const epoch = getClientEpoch();
      const account = getAccountRevision();
      const batch = await api<HighlightBulkPayload>(`${prPath(pr)}/highlight/bulk`, {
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
        const key = highlightKey(pr, blob, side.rev, side.path);
        const state = client.getQueryState(key);
        if (state?.data !== undefined && !state.isInvalidated) continue;
        client.setQueryData(key, payload);
      }
      return sides.map((side) => `${side.rev}:${side.path}`);
    },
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

export const prefetchHighlights = async (
  pr: PrRefPayload,
  sides: readonly { blob: string; rev: string; path: string }[],
): Promise<void> => {
  const isMissing = (side: { blob: string; rev: string; path: string }): boolean => {
    const state = queryClient.getQueryState(highlightKey(pr, side.blob, side.rev, side.path));
    return (state?.data === undefined || state.isInvalidated) && state?.fetchStatus !== "fetching";
  };
  const missing = sides.filter(isMissing);
  for (let start = 0; start < missing.length; start += MAX_HIGHLIGHT_BULK_SIDES) {
    const chunk = missing.slice(start, start + MAX_HIGHLIGHT_BULK_SIDES).filter(isMissing);
    if (chunk.length === 0) continue;
    await queryClient.fetchQuery(highlightBulkQuery(pr, chunk)).catch(() => {});
  }
};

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
