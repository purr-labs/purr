import { queryClient } from "../queryClient.ts";
import { useContext, useMemo } from "react";
import { useQuery, type DefaultError, type UseQueryResult } from "@tanstack/react-query";
import type {
  MoveComparisonResponse,
  MovedSinceReviewPayload,
  MovesResponse,
  PrRefPayload,
} from "@purr/api-types";
import { api, DiscardedResponseError, isOwnerChanged } from "../api.ts";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { prPath } from "../lib/prRef.ts";
import { formatScope, parseScope } from "../lib/scope.ts";
import { nextMovesRequestSeq, tagMovesResponse } from "../lib/moveContext.ts";
import { SupersededAnswer } from "../lib/adoption.ts";
import { useUi } from "../store.ts";
import { defineQuery, isTerminalError, type QueryDef } from "./define.ts";
import {
  canonicalScope,
  moveComparisonDisabledKey,
  moveComparisonKey,
  movedSinceReviewComparisonDisabledKey,
  movedSinceReviewComparisonKey,
  movedSinceReviewDisabledKey,
  movedSinceReviewKey,
  movesDisabledKey,
  movesKey,
  repoMoveComparisonKey,
  repoMovesKey,
} from "./keys.ts";
import { sessionQuery, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

const movesRetry = (failures: number, error: unknown): boolean =>
  (isOwnerChanged(error) ||
    error instanceof SupersededAnswer ||
    error instanceof DiscardedResponseError) &&
  failures < 5;

/** The moves routes read their scope from `commit`, as the server's ROUTE_SCOPES lists. */
const setCommitScope = (params: URLSearchParams, scope: string): void => {
  const parsed = parseScope(scope);
  if (parsed && parsed.kind !== "head") {
    params.set("commit", formatScope(parsed));
  } else if (scope && scope !== "head") {
    params.set("commit", scope);
  }
};

/* oxlint-disable @tanstack/query/exhaustive-deps -- movesKey canonicalizes scope */
export const movesQuery = (
  ref: PrRefPayload,
  snapshotId: string,
  scope: string,
): QueryDef<MovesResponse, DefaultError, ReturnType<typeof movesKey>> => {
  const scopeKey = canonicalScope(scope);
  return defineQuery({
    class: "resolution",
    account: "local",
    route: "GET moves",
    snapshotId,
    queryKey: movesKey(ref, snapshotId, scopeKey),
    retry: movesRetry,
    terminal: (error: unknown) => !isOwnerChanged(error) && isTerminalError(error),
    queryFn: async (): Promise<MovesResponse> => {
      const params = new URLSearchParams();
      setCommitScope(params, scope);
      const query = params.toString();
      const seq = nextMovesRequestSeq(scopeKey);
      const res = await snapshotApi<MovesResponse>(
        ref,
        `${prPath(ref)}/moves${query ? `?${query}` : ""}`,
        snapshotId,
      );
      return tagMovesResponse(res, seq);
    },
  });
};

export const moveComparisonQuery = (
  ref: PrRefPayload,
  snapshotId: string,
  id: string,
  scope: string,
  base: string,
  head: string,
): QueryDef<MoveComparisonResponse, DefaultError, ReturnType<typeof moveComparisonKey>> =>
  defineQuery({
    class: "resolution",
    account: "local",
    route: "GET moves/compare",
    snapshotId,
    queryKey: moveComparisonKey(ref, snapshotId, id, scope, base, head),
    retry: false,
    queryFn: (): Promise<MoveComparisonResponse> => {
      const params = new URLSearchParams({ id });
      if (base) params.set("base", base);
      if (head) params.set("head", head);
      setCommitScope(params, scope);
      return snapshotApi<MoveComparisonResponse>(
        ref,
        `${prPath(ref)}/moves/compare?${params}`,
        snapshotId,
      );
    },
  });

export const movedSinceReviewQuery = (
  ref: PrRefPayload,
  snapshotId: string,
): QueryDef<MovedSinceReviewPayload, DefaultError, ReturnType<typeof movedSinceReviewKey>> =>
  defineQuery({
    class: "resolution",
    account: "local",
    route: "GET moves/since-review",
    snapshotId,
    queryKey: movedSinceReviewKey(ref, snapshotId),
    retry: movesRetry,
    queryFn: (): Promise<MovedSinceReviewPayload> =>
      snapshotApi<MovedSinceReviewPayload>(ref, `${prPath(ref)}/moves/since-review`, snapshotId),
  });

export const movedSinceReviewComparisonQuery = (
  ref: PrRefPayload,
  snapshotId: string,
  id: string,
): QueryDef<
  MoveComparisonResponse,
  DefaultError,
  ReturnType<typeof movedSinceReviewComparisonKey>
> =>
  defineQuery({
    class: "on-demand",
    account: "local",
    route: "GET moves/since-review/compare",
    snapshotId,
    queryKey: movedSinceReviewComparisonKey(ref, snapshotId, id),
    staleTime: Infinity,
    retry: false,
    queryFn: (): Promise<MoveComparisonResponse> =>
      snapshotApi<MoveComparisonResponse>(
        ref,
        `${prPath(ref)}/moves/since-review/compare?${new URLSearchParams({ id })}`,
        snapshotId,
      ),
  });

export const invalidateMovedSinceReview = (ref: PrRefPayload, snapshotId?: string): void => {
  const session = queryClient.getQueryData(sessionQuery(ref).queryKey);
  const sid = snapshotId ?? session?.snapshotId ?? (session ? "unbound" : undefined);
  if (!sid) return;
  void queryClient.invalidateQueries({
    queryKey: movedSinceReviewQuery(ref, sid).queryKey,
    exact: true,
  });
};

export const repoMovesQuery = (
  owner: string,
  repo: string,
  oid: string,
  parent = "first",
): QueryDef<MovesResponse, DefaultError, ReturnType<typeof repoMovesKey>> =>
  defineQuery({
    class: "resolution",
    account: "local",
    queryKey: repoMovesKey(owner, repo, oid, parent),
    staleTime: 5 * 60_000,
    // Phase A returns `complete: false` while Phase B finishes in the background worker;
    // SSE `move-index-updated` pushes completion immediately, and this short interval
    // guarantees convergence even if SSE is reconnecting or absent.
    refetchInterval: (query) => (query.state.data?.complete === false ? 500 : false),
    retry: movesRetry,
    terminal: (error: unknown) => !isOwnerChanged(error) && isTerminalError(error),
    queryFn: async (): Promise<MovesResponse> => {
      const params = new URLSearchParams();
      if (parent && parent !== "first") params.set("parent", parent);
      const qs = params.toString();
      const scopeKey = `commit:${owner}/${repo}@${oid}^${parent}`;
      const seq = nextMovesRequestSeq(scopeKey);
      const res = await api<MovesResponse>(
        `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(oid)}/moves${qs ? `?${qs}` : ""}`,
      );
      return tagMovesResponse(res, seq);
    },
  });

export const repoMoveComparisonQuery = (
  owner: string,
  repo: string,
  oid: string,
  id: string,
  base: string,
  head: string,
  parent = "first",
): QueryDef<MoveComparisonResponse, DefaultError, ReturnType<typeof repoMoveComparisonKey>> =>
  defineQuery({
    class: "resolution",
    account: "local",
    queryKey: repoMoveComparisonKey(owner, repo, oid, id, base, head, parent),
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: (): Promise<MoveComparisonResponse> => {
      const params = new URLSearchParams({ id, base, head });
      if (parent && parent !== "first") params.set("parent", parent);
      return api<MoveComparisonResponse>(
        `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(oid)}/moves/compare?${params}`,
      );
    },
  });

export const useMoves = (options: { enabled?: boolean } = {}): UseQueryResult<MovesResponse> => {
  const surface = useContext(DiffSurfaceContext);
  const activeCommit = useUi((state) => state.activeCommit);
  const commitTarget = surface.kind === "commit" ? surface : activeCommit;
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const booted = useUi((state) => state.booted);
  const isEnabled = options.enabled ?? true;
  const snapshotOptions = useMemo(
    () => ({ enabled: isEnabled && commitTarget === null }),
    [isEnabled, commitTarget],
  );
  const snapshotId = useSnapshotId(pr, snapshotOptions);

  const hasCommitIdentity =
    commitTarget !== null &&
    commitTarget.owner !== "" &&
    commitTarget.repo !== "" &&
    commitTarget.oid !== "";
  const hasPrIdentity = commitTarget === null && pr !== null && booted && snapshotId !== undefined;

  const commitOwner = commitTarget?.owner ?? "";
  const commitRepo = commitTarget?.repo ?? "";
  const commitOid = commitTarget?.oid ?? "";
  const commitParent = commitTarget?.parent ?? "first";

  const optionsResult = useMemo(() => {
    if (hasCommitIdentity) {
      return {
        ...repoMovesQuery(commitOwner, commitRepo, commitOid, commitParent),
        enabled: isEnabled,
      };
    }
    if (hasPrIdentity && pr !== null && snapshotId !== undefined) {
      return {
        ...movesQuery(pr, snapshotId, scope),
        enabled: isEnabled,
      };
    }
    return {
      queryKey: movesDisabledKey(snapshotId, scope),
      queryFn: (): Promise<MovesResponse> => Promise.reject(new Error("no moves query")),
      enabled: false,
    };
  }, [
    hasCommitIdentity,
    commitOwner,
    commitRepo,
    commitOid,
    commitParent,
    hasPrIdentity,
    pr?.owner,
    pr?.repo,
    pr?.number,
    snapshotId,
    scope,
    isEnabled,
  ]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(optionsResult as any);
};

export const useMoveComparison = (
  id: string | null,
  expectedBase?: string,
  expectedHead?: string,
): UseQueryResult<MoveComparisonResponse> => {
  const surface = useContext(DiffSurfaceContext);
  const activeCommit = useUi((state) => state.activeCommit);
  const commitTarget = surface.kind === "commit" ? surface : activeCommit;
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const booted = useUi((state) => state.booted);
  const base = expectedBase && expectedBase.length > 0 ? expectedBase : undefined;
  const head = expectedHead && expectedHead.length > 0 ? expectedHead : undefined;
  const snapshotOptions = useMemo(() => ({ enabled: commitTarget === null }), [commitTarget]);
  const snapshotId = useSnapshotId(pr, snapshotOptions);

  const hasCommitInputs =
    commitTarget !== null &&
    commitTarget.owner !== "" &&
    commitTarget.repo !== "" &&
    commitTarget.oid !== "" &&
    Boolean(id && base && head);
  const isPrEnabled =
    commitTarget === null &&
    pr !== null &&
    booted &&
    Boolean(id && base && head) &&
    snapshotId !== undefined;

  const commitOwner = commitTarget?.owner ?? "";
  const commitRepo = commitTarget?.repo ?? "";
  const commitOid = commitTarget?.oid ?? "";
  const commitParent = commitTarget?.parent ?? "first";

  const optionsResult = useMemo(() => {
    if (hasCommitInputs && id && base && head) {
      return {
        ...repoMoveComparisonQuery(
          commitOwner,
          commitRepo,
          commitOid,
          id,
          base,
          head,
          commitParent,
        ),
        enabled: true,
      };
    }
    if (isPrEnabled && pr !== null && snapshotId !== undefined && id && base && head) {
      return {
        ...moveComparisonQuery(pr, snapshotId, id, scope, base, head),
        enabled: true,
      };
    }
    return {
      queryKey: moveComparisonDisabledKey(),
      queryFn: (): Promise<MoveComparisonResponse> => Promise.reject(new Error("no comparison")),
      enabled: false,
    };
  }, [
    hasCommitInputs,
    commitOwner,
    commitRepo,
    commitOid,
    commitParent,
    isPrEnabled,
    pr?.owner,
    pr?.repo,
    pr?.number,
    snapshotId,
    id,
    scope,
    base,
    head,
  ]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(optionsResult as any);
};

export const useMovedSinceReview = (
  ref?: PrRefPayload | null,
  options: { enabled?: boolean } = {},
): UseQueryResult<MovedSinceReviewPayload> => {
  const currentPr = useUi((state) => state.pr);
  const pr = ref !== undefined ? ref : currentPr;
  const booted = useUi((state) => state.booted);
  const isEnabled = options.enabled ?? true;
  const snapshotOptions = useMemo(() => ({ enabled: isEnabled }), [isEnabled]);
  const snapshotId = useSnapshotId(pr, snapshotOptions);

  const hasIdentity = pr !== null && booted && snapshotId !== undefined;
  const optionsResult = useMemo(
    () =>
      hasIdentity
        ? {
            ...movedSinceReviewQuery(pr, snapshotId),
            enabled: isEnabled,
          }
        : {
            queryKey: movedSinceReviewDisabledKey(),
            queryFn: (): Promise<MovedSinceReviewPayload> =>
              Promise.reject(new Error("no since-review query")),
            enabled: false,
          },
    [pr?.owner, pr?.repo, pr?.number, snapshotId, isEnabled, hasIdentity],
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(optionsResult as any);
};

export const useMovedSinceReviewComparison = (
  id: string | null,
): UseQueryResult<MoveComparisonResponse> => {
  const pr = useUi((state) => state.pr);
  const booted = useUi((state) => state.booted);
  const snapshotId = useSnapshotId(pr);

  const isEnabled = pr !== null && booted && Boolean(id) && snapshotId !== undefined;
  const optionsResult = useMemo(
    () =>
      isEnabled
        ? {
            ...movedSinceReviewComparisonQuery(pr, snapshotId, id!),
            enabled: true,
          }
        : {
            queryKey: movedSinceReviewComparisonDisabledKey(),
            queryFn: (): Promise<MoveComparisonResponse> =>
              Promise.reject(new Error("no comparison")),
            enabled: false,
          },
    [pr?.owner, pr?.repo, pr?.number, snapshotId, id, isEnabled],
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(optionsResult as any);
};
