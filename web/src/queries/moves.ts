import { prApiPath } from "@purr/api-types";
import { queryClient } from "../queryClient.ts";
import { useContext, useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type Query,
  type UseQueryResult,
} from "@tanstack/react-query";
import type {
  MoveComparisonResponse,
  MovedSinceReviewPayload,
  MovesResponse,
  PrLocated,
  WhitespaceMode,
} from "@purr/api-types";
import { DiscardedResponseError, isOwnerChanged } from "../api.ts";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { formatScope, parseScope } from "../lib/scope.ts";
import { modeOf } from "../lib/whitespaceMode.ts";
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
  movedSinceReviewPrefix,
  movesDisabledKey,
  movesKey,
  repoMoveComparisonKey,
  repoMovesKey,
} from "./keys.ts";
import { sessionQuery, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";
import { scopedRepoApi } from "./repoRead.ts";
import { readScopeKey, type PrTab, type ReadScope } from "../lib/prRef.ts";
import { commitTabScope } from "../lib/readScope.tsx";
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
  ref: PrLocated,
  snapshotId: string,
  scope: string,
  ws: WhitespaceMode = "shown",
): QueryDef<MovesResponse, DefaultError, ReturnType<typeof movesKey>> => {
  const scopeKey = canonicalScope(scope);
  const mode: WhitespaceMode = ws ?? "shown";
  return defineQuery({
    class: "resolution",
    account: "local",
    route: "GET moves",
    snapshotId,
    queryKey: movesKey(ref, snapshotId, scopeKey, mode),
    retry: movesRetry,
    terminal: (error: unknown) => !isOwnerChanged(error) && isTerminalError(error),
    queryFn: async (): Promise<MovesResponse> => {
      const params = new URLSearchParams();
      setCommitScope(params, scope);
      if (mode === "hidden") params.set("ws", "hide");
      const query = params.toString();
      const seq = nextMovesRequestSeq(`${scopeKey}\0${mode}`);
      const res = await snapshotApi<MovesResponse>(
        ref,
        `${prApiPath(ref)}/moves${query ? `?${query}` : ""}`,
        snapshotId,
      );
      return tagMovesResponse(res, seq);
    },
  });
};

export const moveComparisonQuery = (
  ref: PrLocated,
  snapshotId: string,
  id: string,
  scope: string,
  base: string,
  head: string,
  ws: WhitespaceMode = "shown",
): QueryDef<MoveComparisonResponse, DefaultError, ReturnType<typeof moveComparisonKey>> => {
  const mode: WhitespaceMode = ws ?? "shown";
  return defineQuery({
    class: "resolution",
    account: "local",
    route: "GET moves/compare",
    snapshotId,
    queryKey: moveComparisonKey(ref, snapshotId, id, scope, base, head, mode),
    retry: false,
    queryFn: (): Promise<MoveComparisonResponse> => {
      const params = new URLSearchParams({ id });
      if (base) params.set("base", base);
      if (head) params.set("head", head);
      setCommitScope(params, scope);
      if (mode === "hidden") params.set("ws", "hide");
      return snapshotApi<MoveComparisonResponse>(
        ref,
        `${prApiPath(ref)}/moves/compare?${params}`,
        snapshotId,
      );
    },
  });
};

export const movedSinceReviewQuery = (
  ref: PrLocated,
  snapshotId: string,
  ws: WhitespaceMode = "shown",
): QueryDef<MovedSinceReviewPayload, DefaultError, ReturnType<typeof movedSinceReviewKey>> =>
  defineQuery({
    class: "resolution",
    account: "local",
    route: "GET moves/since-review",
    snapshotId,
    queryKey: movedSinceReviewKey(ref, snapshotId, ws),
    retry: movesRetry,
    queryFn: (): Promise<MovedSinceReviewPayload> =>
      snapshotApi<MovedSinceReviewPayload>(
        ref,
        `${prApiPath(ref)}/moves/since-review${ws === "hidden" ? "?ws=hide" : ""}`,
        snapshotId,
      ),
  });

export const movedSinceReviewComparisonQuery = (
  ref: PrLocated,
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
        `${prApiPath(ref)}/moves/since-review/compare?${new URLSearchParams({ id })}`,
        snapshotId,
      ),
  });

export const invalidateMovedSinceReview = (ref: PrLocated, snapshotId?: string): void => {
  const session = queryClient.getQueryData(sessionQuery(ref).queryKey);
  const sid = snapshotId ?? session?.snapshotId ?? (session ? "unbound" : undefined);
  if (!sid) return;
  void queryClient.invalidateQueries({ queryKey: movedSinceReviewPrefix(ref, sid) });
};

/** Reads again, in either whitespace setting, what was read already. */
export const rereadMovedSinceReview = (ref: PrLocated, snapshotId: string): void => {
  const read = {
    queryKey: movedSinceReviewPrefix(ref, snapshotId),
    predicate: ({ state }: Query) => state.data !== undefined,
  };
  if (queryClient.getQueryCache().findAll(read).length > 0) {
    void queryClient.invalidateQueries(read);
  }
};

export const repoMovesQuery = (
  scope: ReadScope,
  repoPath: string,
  oid: string,
  parent = "first",
  ws: WhitespaceMode = "shown",
): QueryDef<MovesResponse, DefaultError, ReturnType<typeof repoMovesKey>> => {
  const mode: WhitespaceMode = ws ?? "shown";
  return defineQuery({
    class: "resolution",
    account: "local",
    queryKey: repoMovesKey(scope, repoPath, oid, parent, mode),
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
      if (mode === "hidden") params.set("ws", "hide");
      const qs = params.toString();
      const scopeKey = `commit:${readScopeKey(scope)}:${repoPath}@${oid}^${parent}\0${mode}`;
      const seq = nextMovesRequestSeq(scopeKey);
      const res = await scopedRepoApi<MovesResponse>(
        scope,
        repoPath,
        `/commits/${encodeURIComponent(oid)}/moves${qs ? `?${qs}` : ""}`,
      );
      return tagMovesResponse(res, seq);
    },
  });
};

export const repoMoveComparisonQuery = (
  scope: ReadScope,
  repoPath: string,
  oid: string,
  id: string,
  base: string,
  head: string,
  parent = "first",
  ws: WhitespaceMode = "shown",
): QueryDef<MoveComparisonResponse, DefaultError, ReturnType<typeof repoMoveComparisonKey>> => {
  const mode: WhitespaceMode = ws ?? "shown";
  return defineQuery({
    class: "resolution",
    account: "local",
    queryKey: repoMoveComparisonKey(scope, repoPath, oid, id, base, head, parent, mode),
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: (): Promise<MoveComparisonResponse> => {
      const params = new URLSearchParams({ id, base, head });
      if (parent && parent !== "first") params.set("parent", parent);
      if (mode === "hidden") params.set("ws", "hide");
      return scopedRepoApi<MoveComparisonResponse>(
        scope,
        repoPath,
        `/commits/${encodeURIComponent(oid)}/moves/compare?${params}`,
      );
    },
  });
};

export const useMoves = (options: { enabled?: boolean } = {}): UseQueryResult<MovesResponse> => {
  const surface = useContext(DiffSurfaceContext);
  const activeCommit = useUi((state) => state.activeCommit);
  const commitTarget = surface.kind === "commit" ? surface : activeCommit;
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const booted = useUi((state) => state.booted);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const ws: WhitespaceMode = hideWhitespace ? "hidden" : "shown";
  const isEnabled = options.enabled ?? true;
  const snapshotOptions = useMemo(
    () => ({ enabled: isEnabled && commitTarget === null }),
    [isEnabled, commitTarget],
  );
  const snapshotId = useSnapshotId(pr, snapshotOptions);

  const hasCommitIdentity =
    commitTarget !== null && commitTarget.repoPath !== "" && commitTarget.oid !== "";
  const hasPrIdentity = commitTarget === null && pr !== null && booted && snapshotId !== undefined;

  const commitRepoPath = commitTarget?.repoPath ?? "";
  const commitOid = commitTarget?.oid ?? "";
  const commitParent = commitTarget?.parent ?? "first";
  const commitScope = commitTabScope(commitTarget);

  const optionsResult = useMemo(() => {
    if (hasCommitIdentity) {
      return {
        ...repoMovesQuery(commitScope, commitRepoPath, commitOid, commitParent, ws),
        enabled: isEnabled,
      };
    }
    if (hasPrIdentity && pr !== null && snapshotId !== undefined) {
      return {
        ...movesQuery(pr, snapshotId, scope, ws),
        enabled: isEnabled,
      };
    }
    return {
      queryKey: movesDisabledKey(snapshotId, scope, ws),
      queryFn: (): Promise<MovesResponse> => Promise.reject(new Error("no moves query")),
      enabled: false,
    };
  }, [
    hasCommitIdentity,
    commitScope,
    commitRepoPath,
    commitOid,
    commitParent,
    hasPrIdentity,
    pr?.locator,
    snapshotId,
    scope,
    ws,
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
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const ws: WhitespaceMode = hideWhitespace ? "hidden" : "shown";
  const base = expectedBase && expectedBase.length > 0 ? expectedBase : undefined;
  const head = expectedHead && expectedHead.length > 0 ? expectedHead : undefined;
  const snapshotOptions = useMemo(() => ({ enabled: commitTarget === null }), [commitTarget]);
  const snapshotId = useSnapshotId(pr, snapshotOptions);

  const hasCommitInputs =
    commitTarget !== null &&
    commitTarget.repoPath !== "" &&
    commitTarget.oid !== "" &&
    Boolean(id && base && head);
  const isPrEnabled =
    commitTarget === null &&
    pr !== null &&
    booted &&
    Boolean(id && base && head) &&
    snapshotId !== undefined;

  const commitRepoPath = commitTarget?.repoPath ?? "";
  const commitOid = commitTarget?.oid ?? "";
  const commitParent = commitTarget?.parent ?? "first";
  const commitScope = commitTabScope(commitTarget);

  const optionsResult = useMemo(() => {
    if (hasCommitInputs && id && base && head) {
      return {
        ...repoMoveComparisonQuery(
          commitScope,
          commitRepoPath,
          commitOid,
          id,
          base,
          head,
          commitParent,
          ws,
        ),
        enabled: true,
      };
    }
    if (isPrEnabled && pr !== null && snapshotId !== undefined && id && base && head) {
      return {
        ...moveComparisonQuery(pr, snapshotId, id, scope, base, head, ws),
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
    commitScope,
    commitRepoPath,
    commitOid,
    commitParent,
    isPrEnabled,
    pr?.locator,
    snapshotId,
    id,
    scope,
    base,
    head,
    ws,
  ]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(optionsResult as any);
};

export const useMovedSinceReview = (
  ref?: PrTab | null,
  options: { enabled?: boolean } = {},
): UseQueryResult<MovedSinceReviewPayload> => {
  const currentPr = useUi((state) => state.pr);
  const pr = ref !== undefined ? ref : currentPr;
  const booted = useUi((state) => state.booted);
  const ws = useUi((state) => modeOf(state));
  const isEnabled = options.enabled ?? true;
  const snapshotOptions = useMemo(() => ({ enabled: isEnabled }), [isEnabled]);
  const snapshotId = useSnapshotId(pr, snapshotOptions);

  const hasIdentity = pr !== null && booted && snapshotId !== undefined;
  const optionsResult = useMemo(
    () =>
      hasIdentity
        ? {
            ...movedSinceReviewQuery(pr, snapshotId, ws),
            enabled: isEnabled,
          }
        : {
            queryKey: movedSinceReviewDisabledKey(),
            queryFn: (): Promise<MovedSinceReviewPayload> =>
              Promise.reject(new Error("no since-review query")),
            enabled: false,
          },
    [pr?.locator, snapshotId, ws, isEnabled, hasIdentity],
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
    [pr?.locator, snapshotId, id, isEnabled],
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(optionsResult as any);
};
