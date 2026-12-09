import { useMemo } from "react";
import { useQuery, type DefaultError, type UseQueryResult } from "@tanstack/react-query";
import {
  prApiPath,
  type OpCommentProjectionPayload,
  type PrRefPayload,
  type ScopeOpsListPayload,
  type Side,
  type WhitespaceMode,
} from "@purr/api-types";
import { DiscardedResponseError, isOwnerChanged } from "../api.ts";
import { SupersededAnswer } from "../lib/adoption.ts";
import { useUi } from "../store.ts";
import { defineQuery, isTerminalError, type QueryDef } from "./define.ts";
import {
  opCommentProjectionDisabledKey,
  opCommentProjectionKey,
  scopeOpsDisabledKey,
  scopeOpsKey,
} from "./keys.ts";
import { useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

const opsRetry = (failures: number, error: unknown): boolean =>
  (isOwnerChanged(error) ||
    error instanceof SupersededAnswer ||
    error instanceof DiscardedResponseError) &&
  failures < 5;

export const scopeOpsUrl = (pr: PrRefPayload, scope: string, ws: WhitespaceMode): string => {
  const params = new URLSearchParams({ scope });
  if (ws === "hidden") params.set("ws", "hide");
  return `${prApiPath(pr)}/ops?${params}`;
};

export const scopeOpsQuery = (
  pr: PrRefPayload,
  snapshotId: string,
  scope: string,
  ws: WhitespaceMode = "shown",
): QueryDef<ScopeOpsListPayload, DefaultError, ReturnType<typeof scopeOpsKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET ops",
    snapshotId,
    queryKey: scopeOpsKey(pr, snapshotId, scope, ws),
    staleTime: 30_000,
    retry: opsRetry,
    terminal: (error: unknown) => !isOwnerChanged(error) && isTerminalError(error),
    queryFn: ({ signal }): Promise<ScopeOpsListPayload> =>
      snapshotApi<ScopeOpsListPayload>(pr, scopeOpsUrl(pr, scope, ws), snapshotId, { signal }),
  });

export const useScopeOps = (
  scopeOverride?: string,
  options?: { enabled?: boolean },
): UseQueryResult<ScopeOpsListPayload> => {
  const pr = useUi((state) => state.pr);
  const uiScope = useUi((state) => state.scope);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const booted = useUi((state) => state.booted);
  const scope = scopeOverride ?? uiScope;
  const ws: WhitespaceMode = hideWhitespace ? "hidden" : "shown";
  const snapshotId = useSnapshotId(pr);
  const isEnabled =
    (options?.enabled ?? true) &&
    pr !== null &&
    booted &&
    snapshotId !== undefined &&
    scope.length > 0;

  const queryOptions = useMemo(
    () =>
      isEnabled
        ? {
            ...scopeOpsQuery(pr, snapshotId, scope, ws),
            enabled: true,
          }
        : {
            queryKey: scopeOpsDisabledKey(snapshotId, scope, ws),
            queryFn: (): Promise<ScopeOpsListPayload> =>
              Promise.reject(new Error("ops unavailable")),
            enabled: false,
          },
    [pr?.owner, pr?.repo, pr?.number, snapshotId, scope, ws, isEnabled],
  );

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(queryOptions as any);
};

export const opCommentProjectionUrl = (
  pr: PrRefPayload,
  scope: string,
  stepId: string,
  path: string,
  side: Side,
  line: number,
): string => {
  const params = new URLSearchParams({
    scope,
    step: stepId,
    path,
    side,
    line: String(line),
  });
  return `${prApiPath(pr)}/ops/comment-projection?${params}`;
};

export const opCommentProjectionQuery = (
  pr: PrRefPayload,
  snapshotId: string,
  scope: string,
  stepId: string,
  path: string,
  side: Side,
  line: number,
): QueryDef<OpCommentProjectionPayload, DefaultError, ReturnType<typeof opCommentProjectionKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET ops/comment-projection",
    snapshotId,
    queryKey: opCommentProjectionKey(pr, snapshotId, scope, stepId, path, side, line),
    staleTime: 60_000,
    retry: opsRetry,
    terminal: (error: unknown) => !isOwnerChanged(error) && isTerminalError(error),
    queryFn: ({ signal }): Promise<OpCommentProjectionPayload> =>
      snapshotApi<OpCommentProjectionPayload>(
        pr,
        opCommentProjectionUrl(pr, scope, stepId, path, side, line),
        snapshotId,
        { signal },
      ),
  });

export const useOpCommentProjection = (
  target: {
    stepId: string | null;
    path: string | null;
    side: Side;
    line: number;
  } | null,
  scopeOverride?: string,
): UseQueryResult<OpCommentProjectionPayload> => {
  const pr = useUi((state) => state.pr);
  const uiScope = useUi((state) => state.scope);
  const scope = scopeOverride ?? uiScope;
  const snapshotId = useSnapshotId(pr);
  const isEnabled =
    pr !== null &&
    snapshotId !== undefined &&
    target !== null &&
    target.stepId !== null &&
    target.stepId !== "residual" &&
    target.path !== null &&
    target.line > 0;

  const queryOptions = useMemo(
    () =>
      isEnabled
        ? {
            ...opCommentProjectionQuery(
              pr,
              snapshotId,
              scope,
              target.stepId!,
              target.path!,
              target.side,
              target.line,
            ),
            enabled: true,
          }
        : {
            queryKey: opCommentProjectionDisabledKey(),
            queryFn: (): Promise<OpCommentProjectionPayload> =>
              Promise.reject(new Error("op comment projection disabled")),
            enabled: false,
          },
    [
      pr?.owner,
      pr?.repo,
      pr?.number,
      snapshotId,
      scope,
      target?.stepId,
      target?.path,
      target?.side,
      target?.line,
      isEnabled,
    ],
  );

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(queryOptions as any);
};
