import { prApiPath } from "@purr/api-types";
import { useContext, useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type NotifyOnChangeProps,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { FileSymbolsPayload, PrLocated, WhitespaceMode } from "@purr/api-types";
import { DiscardedResponseError, isOwnerChanged } from "../api.ts";
import { SupersededAnswer } from "../lib/adoption.ts";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { queryClient } from "../queryClient.ts";
import { useUi, type UiState } from "../store.ts";
import { defineQuery, isTerminalError, type QueryDef } from "./define.ts";
import { prKey, repoSymbolsKey, symbolsDisabledKey, symbolsKey } from "./keys.ts";
import { extractSessionContext, SessionContext, sessionQuery } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";
import { scopedRepoApi } from "./repoRead.ts";
import { repoReadPath, type ReadScope } from "../lib/prRef.ts";
import { commitTabScope } from "../lib/readScope.tsx";

const SYMBOLS_NOTIFY_PROPS: NotifyOnChangeProps = ["data"];
const NO_NOTIFY_PROPS: NotifyOnChangeProps = [];

const DISABLED_SYMBOLS_OPTIONS = {
  ...defineQuery<FileSymbolsPayload, ReturnType<typeof symbolsDisabledKey>>({
    class: "snapshot",
    account: "local",
    queryKey: symbolsDisabledKey(),
    queryFn: (): Promise<FileSymbolsPayload> => Promise.reject(new Error("no file open")),
  }),
  enabled: false,
  subscribed: false,
  notifyOnChangeProps: NO_NOTIFY_PROPS,
};

const symbolsRetry = (failures: number, error: unknown): boolean =>
  (isOwnerChanged(error) ||
    error instanceof SupersededAnswer ||
    error instanceof DiscardedResponseError) &&
  failures < 5;

export const symbolsUrl = (
  pr: PrLocated,
  scope: string,
  path: string,
  ws: WhitespaceMode = "shown",
): string => {
  const params = new URLSearchParams({ path });
  if (scope !== "head") params.set("commit", scope);
  if (ws === "hidden") params.set("ws", "hide");
  return `${prApiPath(pr)}/symbols?${params}`;
};

export const symbolsQuery = (
  pr: PrLocated,
  snapshotId: string,
  scope: string,
  path: string,
  ws: WhitespaceMode = "shown",
): QueryDef<FileSymbolsPayload, DefaultError, ReturnType<typeof symbolsKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET symbols",
    snapshotId,
    queryKey: symbolsKey(pr, snapshotId, scope, path, ws),
    retry: symbolsRetry,
    terminal: (error: unknown) => !isOwnerChanged(error) && isTerminalError(error),
    queryFn: ({ signal }): Promise<FileSymbolsPayload> =>
      snapshotApi<FileSymbolsPayload>(pr, symbolsUrl(pr, scope, path, ws), snapshotId, {
        signal,
      }),
  });

export const repoSymbolsUrl = (
  scope: ReadScope,
  repoPath: string,
  oid: string,
  path: string,
  ws: WhitespaceMode = "shown",
  parent: string = "first",
): string => {
  const params = new URLSearchParams({ path });
  if (ws === "hidden") params.set("ws", "hide");
  if (parent && parent !== "first") params.set("parent", parent);
  return `${repoReadPath(scope, repoPath)}/commits/${encodeURIComponent(oid)}/symbols?${params}`;
};

export const repoSymbolsQuery = (
  scope: ReadScope,
  repoPath: string,
  oid: string,
  path: string,
  ws: WhitespaceMode = "shown",
  parent: string = "first",
): QueryDef<FileSymbolsPayload, DefaultError, ReturnType<typeof repoSymbolsKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoSymbolsKey(scope, repoPath, oid, path, ws, parent),
    staleTime: 5 * 60_000,
    retry: symbolsRetry,
    terminal: (error: unknown) => !isOwnerChanged(error) && isTerminalError(error),
    queryFn: ({ signal }): Promise<FileSymbolsPayload> => {
      const params = new URLSearchParams({ path });
      if (ws === "hidden") params.set("ws", "hide");
      if (parent && parent !== "first") params.set("parent", parent);
      return scopedRepoApi<FileSymbolsPayload>(
        scope,
        repoPath,
        `/commits/${encodeURIComponent(oid)}/symbols?${params}`,
        { signal },
      );
    },
  });

export const cachedActiveFileSymbols = (
  state: Pick<UiState, "pr" | "scope" | "hideWhitespace" | "activeCommit">,
  path: string,
): FileSymbolsPayload | undefined => {
  const ws: WhitespaceMode = state.hideWhitespace ? "hidden" : "shown";
  if (state.activeCommit) {
    const c = state.activeCommit;
    return queryClient.getQueryData(
      repoSymbolsQuery(commitTabScope(c), c.repoPath, c.oid, path, ws, c.parent ?? "first")
        .queryKey,
    );
  }
  if (!state.pr) return undefined;
  const session = queryClient.getQueryData(sessionQuery(state.pr).queryKey);
  const snapshotId = session?.snapshotId ?? "unbound";
  return queryClient.getQueryData(
    symbolsQuery(state.pr, snapshotId, state.scope, path, ws).queryKey,
  );
};

export const useFileSymbols = (
  path: string | null,
  options?: { enabled?: boolean; snapshotId?: string },
): UseQueryResult<FileSymbolsPayload> => {
  const surface = useContext(DiffSurfaceContext);
  const activeCommit = useUi((state) => state.activeCommit);
  const commitTarget = surface.kind === "commit" ? surface : activeCommit;
  const pr = useUi((state) => state.pr);
  const stateKey = useUi((state) =>
    state.booted && !state.hideWhitespace
      ? state.scope
      : `${state.scope}\0${state.booted ? "1" : "0"}${state.hideWhitespace ? "1" : "0"}`,
  );
  const sep = stateKey.indexOf("\0");
  const scope = sep === -1 ? stateKey : stateKey.slice(0, sep);
  const booted = sep === -1 ? true : stateKey[sep + 1] === "1";
  const hideWhitespace = sep === -1 ? false : stateKey[sep + 2] === "1";
  const ws: WhitespaceMode = hideWhitespace ? "hidden" : "shown";

  const contextValue = useContext(SessionContext);
  const snapshotId = (() => {
    if (commitTarget !== null) return undefined;
    if (options?.snapshotId !== undefined) return options.snapshotId;
    if (pr === null) return undefined;
    const { prKey: ctxPrKey, session: ctxSession } = extractSessionContext(contextValue);
    if (ctxPrKey && ctxPrKey === prKey(pr) && ctxSession) {
      return ctxSession.snapshotId ?? "unbound";
    }
    const cachedSession = queryClient.getQueryData(sessionQuery(pr).queryKey);
    return cachedSession !== undefined ? (cachedSession.snapshotId ?? "unbound") : undefined;
  })();
  const enabledOpt = options?.enabled ?? true;

  const isCommitEnabled =
    enabledOpt &&
    commitTarget !== null &&
    commitTarget.repoPath !== "" &&
    commitTarget.oid !== "" &&
    path !== null &&
    path !== "";
  const isPrEnabled =
    enabledOpt &&
    commitTarget === null &&
    pr !== null &&
    booted &&
    path !== null &&
    path !== "" &&
    snapshotId !== undefined;

  const commitRepoPath = commitTarget?.repoPath ?? "";
  const commitOid = commitTarget?.oid ?? "";
  const commitParent = commitTarget?.parent ?? "first";
  const commitScope = commitTabScope(commitTarget);

  const queryOptions = useMemo(() => {
    if (isCommitEnabled && path !== null) {
      return {
        ...repoSymbolsQuery(commitScope, commitRepoPath, commitOid, path, ws, commitParent),
        enabled: true,
        notifyOnChangeProps: SYMBOLS_NOTIFY_PROPS,
      };
    }
    if (isPrEnabled && pr !== null && path !== null && snapshotId !== undefined) {
      return {
        ...symbolsQuery(pr, snapshotId, scope, path, ws),
        enabled: true,
        notifyOnChangeProps: SYMBOLS_NOTIFY_PROPS,
      };
    }
    return DISABLED_SYMBOLS_OPTIONS;
  }, [
    isCommitEnabled,
    commitScope,
    commitRepoPath,
    commitOid,
    commitParent,
    isPrEnabled,
    pr?.locator,
    snapshotId,
    scope,
    path,
    ws,
  ]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(queryOptions as UseQueryOptions<FileSymbolsPayload>);
};
