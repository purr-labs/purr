import { useMemo } from "react";
import {
  keepPreviousData,
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { PrRefPayload, SearchResponse } from "@purr/api-types";
import { prPath } from "../lib/prRef.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { searchDisabledKey, searchKey, type SearchParams } from "./keys.ts";
import { useRoutedPr, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

export const searchQuery = (
  ref: PrRefPayload,
  snapshotId: string,
  p: SearchParams,
): QueryDef<SearchResponse, DefaultError, ReturnType<typeof searchKey>> =>
  defineQuery({
    class: "on-demand",
    account: "local",
    route: "GET search",
    snapshotId,
    queryKey: searchKey(ref, snapshotId, p),
    staleTime: 0,
    // TanStack aborts a query nobody watches any more (the query changed);
    // the server then stops its whole-tree grep.
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ q: p.q, mode: p.mode });
      if (p.mode === "context") params.set("ctx", String(p.ctx));
      if (p.scope !== "head") params.set("scope", p.scope);
      if (p.path !== null) params.set("path", p.path);
      if (p.mode !== "repo" && p.hideWhitespace) params.set("ws", "hide");
      return snapshotApi<SearchResponse>(
        ref,
        `${prPath(ref)}/search?${params.toString()}`,
        snapshotId,
        { signal },
      );
    },
  });

const searchDisabledQueryOptions = () => ({
  queryKey: searchDisabledKey(),
  enabled: false,
  staleTime: 0,
  placeholderData: keepPreviousData,
  queryFn: (): Promise<SearchResponse> => Promise.reject(new Error("no search available")),
});

export const useSearch = (
  p: SearchParams,
  enabled: boolean,
  options?: { snapshotId?: string },
): UseQueryResult<SearchResponse> => {
  const pr = useRoutedPr();
  const snapshotIdFromHook = useSnapshotId(options?.snapshotId !== undefined ? null : pr, {
    enabled: false,
  });
  const snapshotId = options?.snapshotId ?? snapshotIdFromHook;
  const hasIdentity = pr !== null && snapshotId !== undefined;

  const queryOptions = useMemo(() => {
    if (!hasIdentity) return searchDisabledQueryOptions();
    const query = searchQuery(pr, snapshotId, p);
    return {
      ...query,
      enabled: enabled && hasIdentity && p.q.length > 0,
      placeholderData: keepPreviousData,
    };
  }, [hasIdentity, pr, snapshotId, p, enabled]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(queryOptions as UseQueryOptions<SearchResponse>);
};
