import { prApiPath } from "@purr/api-types";
import { useMemo } from "react";
import {
  keepPreviousData,
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { PrRefPayload, SearchResponse } from "@purr/api-types";
import { api } from "../api.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import {
  repoParentParam,
  repoSearchKey,
  searchDisabledKey,
  searchKey,
  type SearchParams,
} from "./keys.ts";
import { useRoutedPr, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

/** The query, mode, context, path and whitespace parameters both routes share. */
const searchParamsOf = (p: SearchParams, head: Record<string, string> = {}): URLSearchParams => {
  const params = new URLSearchParams({ ...head, q: p.q, mode: p.mode });
  if (p.mode === "context") params.set("ctx", String(p.ctx));
  if (p.path !== null) params.set("path", p.path);
  if (p.mode !== "repo" && p.hideWhitespace) params.set("ws", "hide");
  return params;
};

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
      const params = searchParamsOf(p);
      if (p.scope !== "head") params.set("scope", p.scope);
      return snapshotApi<SearchResponse>(
        ref,
        `${prApiPath(ref)}/search?${params.toString()}`,
        snapshotId,
        { signal },
      );
    },
  });

/**
 * Search in a commit tab: the commit `rev` against `parent` (the first parent
 * when "first" or ""), through the repository route. `p.scope` is not sent:
 * the commit is the scope.
 */
export const repoSearchQuery = (
  owner: string,
  repo: string,
  rev: string,
  parent: string,
  p: SearchParams,
): QueryDef<SearchResponse, DefaultError, ReturnType<typeof repoSearchKey>> =>
  defineQuery({
    class: "on-demand",
    account: "local",
    queryKey: repoSearchKey(owner, repo, rev, parent, p),
    staleTime: 0,
    queryFn: ({ signal }) => {
      const parentParam = repoParentParam(parent);
      const params = searchParamsOf(p, parentParam ? { rev, parent: parentParam } : { rev });
      return api<SearchResponse>(
        `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/search?${params.toString()}`,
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
  const activeCommit = useUi((state) => state.activeCommit);
  const snapshotIdFromHook = useSnapshotId(options?.snapshotId !== undefined ? null : pr, {
    enabled: false,
  });
  const snapshotId = options?.snapshotId ?? snapshotIdFromHook;
  const commitOwner = activeCommit?.owner ?? null;
  const commitRepo = activeCommit?.repo ?? null;
  const commitOid = activeCommit?.oid ?? null;
  const commitParent = activeCommit?.parent ?? "first";

  const queryOptions = useMemo(() => {
    // A commit tab searches its commit; otherwise the PR's pinned snapshot.
    const query =
      commitOwner !== null && commitRepo !== null && commitOid !== null
        ? repoSearchQuery(commitOwner, commitRepo, commitOid, commitParent, p)
        : pr !== null && snapshotId !== undefined
          ? searchQuery(pr, snapshotId, p)
          : null;
    if (query === null) return searchDisabledQueryOptions();
    return {
      ...query,
      enabled: enabled && p.q.length > 0,
      placeholderData: keepPreviousData,
    };
  }, [commitOwner, commitRepo, commitOid, commitParent, pr, snapshotId, p, enabled]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(queryOptions as UseQueryOptions<SearchResponse>);
};
