import { useContext, useEffect, useMemo, useState } from "react";
import {
  keepPreviousData,
  matchQuery,
  useQueries,
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryResult,
} from "@tanstack/react-query";
import type {
  DiffBulkPayload,
  DiffFile,
  DiffResponse,
  DiffShapeFile,
  DiffShapePayload,
  PrLocated,
  RangeViewPayload,
  SessionPayload,
} from "@purr/api-types";
import { MAX_DIFF_BULK_PATHS, prApiPath } from "@purr/api-types";
import { DiscardedResponseError, isOwnerChanged } from "../api.ts";
import { SupersededAnswer } from "../lib/adoption.ts";
import { queryClient } from "../queryClient.ts";
import { captureAccountFence } from "./clientEpoch.ts";
import { effectiveContext, useUi } from "../store.ts";
import { filesInScope } from "../lib/files.ts";
import type { PanelKind } from "../lib/panels.ts";
import { FULL_CONTEXT } from "../lib/diff.ts";
import { defineQuery, isTerminalError, type BaseQueryDef, type QueryDef } from "./define.ts";
import {
  bulkDiffKey,
  diffBulkKey,
  diffBulkKeyPaths,
  diffBulkPrefix,
  diffDisabledKey,
  diffKey,
  diffKeyPath,
  diffSettingsOf,
  type DiffSettings,
  diffPrefix,
  excerptDisabledKey,
  excerptKey,
  prKey,
  shapeDisabledKey,
  shapeKey,
} from "./keys.ts";
import { rangeViewQuery } from "./range.ts";
import {
  composeSession,
  extractSessionContext,
  SessionContext,
  sessionQuery,
  useSnapshotId,
} from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

export const SNIPPET_CONTEXT = 3;
export const DIFF_PREFETCH_STALE_MS = 5 * 60_000;

const diffRetry = (failures: number, error: unknown): boolean =>
  (isOwnerChanged(error) ||
    error instanceof SupersededAnswer ||
    error instanceof DiscardedResponseError) &&
  failures < 5;

export const diffUrl = (
  pr: PrLocated,
  scope: string,
  path: string | null,
  context: number,
  hideWhitespace: boolean,
): string => {
  const params = new URLSearchParams({ context: String(context) });
  if (path !== null) params.set("path", path);
  if (scope !== "head") params.set("commit", scope);
  if (hideWhitespace) params.set("ws", "hide");
  return `${prApiPath(pr)}/diff?${params}`;
};

export const diffQuery = (
  pr: PrLocated,
  snapshotId: string,
  scope: string,
  path: string,
  context: number,
  hideWhitespace: boolean,
): QueryDef<DiffResponse, DefaultError, ReturnType<typeof diffKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET diff",
    snapshotId,
    queryKey: diffKey(pr, snapshotId, scope, path, context, hideWhitespace),
    retry: diffRetry,
    terminal: (error: unknown) => !isOwnerChanged(error) && isTerminalError(error),
    queryFn: async ({ client, signal }): Promise<DiffResponse> => {
      const key = diffKey(pr, snapshotId, scope, path, context, hideWhitespace);
      const bulk = client.getQueryCache().findAll({
        queryKey: diffBulkPrefix(pr, snapshotId),
        fetchStatus: "fetching",
        predicate: (query) =>
          diffBulkKeyPaths(query.queryKey, scope, context, hideWhitespace)?.includes(path) ?? false,
      })[0];
      const bulkPaths = bulk
        ? diffBulkKeyPaths(bulk.queryKey, scope, context, hideWhitespace)
        : null;
      if (bulkPaths) {
        try {
          await client.fetchQuery(
            diffBulkQuery(pr, snapshotId, scope, bulkPaths, context, hideWhitespace),
          );
          const seeded = client.getQueryData<DiffResponse>(key);
          if (seeded !== undefined && !client.getQueryState(key)?.isInvalidated) return seeded;
        } catch {
          if (signal.aborted) throw new Error("Aborted");
        }
      }
      return snapshotApi<DiffResponse>(
        pr,
        diffUrl(pr, scope, path, context, hideWhitespace),
        snapshotId,
        { signal },
      );
    },
  });

export const diffQueryOptions = diffQuery;

/**
 * The file whose diff a diff pane reads for its view: its own file, or null for a blob panel, a
 * folder (its sections read their own), an empty view or a file behind the "Load diff" gate.
 * The one rule for `DiffPane` and the artifacts gate (`useShownDiffsSettled`), so the gate waits
 * on exactly the diffs the panes read.
 */
export const paneDiffPath = (
  pane: { readonly kind?: PanelKind; readonly path: string | null; readonly dir: string | null },
  gated: (path: string) => boolean,
): string | null =>
  pane.kind === "blob" || pane.dir !== null || pane.path === null || gated(pane.path)
    ? null
    : pane.path;

export const diffSnippetQuery = (
  pr: PrLocated,
  snapshotId: string,
  scope: string,
  path: string,
): QueryDef<DiffResponse, DefaultError, ReturnType<typeof diffKey>> =>
  diffQuery(pr, snapshotId, scope, path, SNIPPET_CONTEXT, false);

const shapesCache = new WeakMap<DiffShapePayload, ReadonlyMap<string, DiffShapeFile>>();

export const shapesByPath = (data: DiffShapePayload): ReadonlyMap<string, DiffShapeFile> => {
  let map = shapesCache.get(data);
  if (!map) {
    map = new Map(data.files.map((file) => [file.path, file]));
    shapesCache.set(data, map);
  }
  return map;
};

export const diffShapeQuery = (
  pr: PrLocated,
  snapshotId: string,
  scope: string,
  head: string,
  hideWhitespace: boolean,
): QueryDef<DiffShapePayload, DefaultError, ReturnType<typeof shapeKey>> =>
  defineQuery({
    class: "resolution",
    account: "local",
    route: "GET shape",
    snapshotId,
    queryKey: shapeKey(pr, snapshotId, scope, head, hideWhitespace),
    retry: diffRetry,
    queryFn: (): Promise<DiffShapePayload> => {
      const params = new URLSearchParams();
      if (scope !== "head") params.set("commit", scope);
      if (hideWhitespace) params.set("ws", "hide");
      return snapshotApi<DiffShapePayload>(pr, `${prApiPath(pr)}/shape?${params}`, snapshotId);
    },
  });

export const bulkDiffQuery = (
  pr: PrLocated,
  snapshotId: string,
  scope: string,
  context: number,
  hideWhitespace: boolean,
): QueryDef<DiffBulkPayload, DefaultError, ReturnType<typeof bulkDiffKey>> =>
  defineQuery({
    class: "resolution",
    account: "local",
    route: "POST diff/bulk",
    snapshotId,
    queryKey: bulkDiffKey(pr, snapshotId, scope, context, hideWhitespace),
    retry: diffRetry,
    queryFn: (): Promise<DiffBulkPayload> =>
      snapshotApi<DiffBulkPayload>(pr, `${prApiPath(pr)}/diff/bulk`, snapshotId, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          paths: [],
          context,
          ...(hideWhitespace ? { ws: "hide" } : {}),
          ...(scope === "head" ? {} : { commit: scope }),
        }),
      }),
  });

export const extractFileDiff = (
  batch: unknown,
  path: string,
  index: number,
  hideWhitespace: boolean,
): DiffResponse => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const b = batch as any;
  if (Array.isArray(b?.diffs) && b.diffs[index] !== undefined) {
    return b.diffs[index];
  }
  if (Array.isArray(b?.files)) {
    const file = b.files.find((f: DiffFile) => (f.displayPath ?? f.path) === path);
    if (file) {
      return {
        files: [file],
        revs: b.revs ?? { left: "", right: "" },
        whitespaceOnly: hideWhitespace && file.hunks?.length === 0,
      };
    }
  }
  return {
    files: [],
    revs: b?.revs ?? { left: "", right: "" },
    whitespaceOnly: false,
  };
};

export const diffBulkQuery = (
  pr: PrLocated,
  snapshotId: string,
  scope: string,
  paths: readonly string[],
  context: number,
  hideWhitespace: boolean,
): QueryDef<readonly string[], DefaultError, ReturnType<typeof diffBulkKey>> =>
  defineQuery({
    class: "resolution",
    account: "local",
    route: "POST diff/bulk",
    snapshotId,
    queryKey: diffBulkKey(pr, snapshotId, scope, paths, context, hideWhitespace),
    staleTime: 0,
    retry: false,
    queryFn: async ({ client, signal }): Promise<readonly string[]> => {
      const current = captureAccountFence(prKey(pr));
      const answer = await snapshotApi<DiffBulkPayload>(
        pr,
        `${prApiPath(pr)}/diff/bulk`,
        snapshotId,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            paths,
            context,
            ...(hideWhitespace ? { ws: "hide" } : {}),
            ...(scope === "head" ? {} : { commit: scope }),
          }),
          signal,
        },
      );
      if (!current()) return [];
      for (const [index, path] of paths.entries()) {
        const key = diffKey(pr, snapshotId, scope, path, context, hideWhitespace);
        const state = client.getQueryState(key);
        if (state?.data !== undefined && !state.isInvalidated) continue;
        client.setQueryData(key, extractFileDiff(answer, path, index, hideWhitespace));
      }
      return paths;
    },
  });

export const prefetchDiffs = async (
  pr: PrLocated,
  snapshotId: string,
  scope: string,
  paths: readonly string[],
  context: number,
  hideWhitespace: boolean,
): Promise<void> => {
  const isMissing = (path: string): boolean => {
    const state = queryClient.getQueryState(
      diffKey(pr, snapshotId, scope, path, context, hideWhitespace),
    );
    return (state?.data === undefined || state.isInvalidated) && state?.fetchStatus !== "fetching";
  };
  const missing = paths.filter(isMissing);
  for (let start = 0; start < missing.length; start += MAX_DIFF_BULK_PATHS) {
    const chunk = missing.slice(start, start + MAX_DIFF_BULK_PATHS).filter(isMissing);
    if (chunk.length === 0) continue;
    await queryClient
      .fetchQuery(diffBulkQuery(pr, snapshotId, scope, chunk, context, hideWhitespace))
      .catch(() => {});
  }
};

export const fetchBulkDiff = async (
  pr: PrLocated,
  snapshotId: string,
  scope: string,
  context: number,
  hideWhitespace: boolean,
): Promise<DiffResponse | null> => {
  const sessionPayload = queryClient.getQueryData(sessionQuery(pr).queryKey);
  const range =
    scope === "head"
      ? undefined
      : (queryClient.getQueryData(
          rangeViewQuery(pr, snapshotId, scope, hideWhitespace ? "hidden" : "shown").queryKey,
        ) ?? queryClient.getQueryData(rangeViewQuery(pr, snapshotId, scope, "shown").queryKey));
  const views: Record<string, RangeViewPayload> = {};
  if (range && scope !== "head") {
    views[scope] = range;
  }
  const session = composeSession(sessionPayload, views);
  const files = session ? filesInScope(session, scope) : [];
  const paths = files.map((f) => f.path);

  try {
    await prefetchDiffs(pr, snapshotId, scope, paths, context, hideWhitespace);
  } catch {
    return null;
  }

  if (paths.length > 0) {
    const firstDef = diffQuery(pr, snapshotId, scope, paths[0]!, context, hideWhitespace);
    return queryClient.getQueryData(firstDef.queryKey) ?? null;
  }
  return null;
};

/** The diff from before, and what it was asked with. */
interface DiffBefore extends DiffResponse {
  readonly askedWith: DiffSettings;
}

const isBefore = (data: DiffResponse): data is DiffBefore => "askedWith" in data;

/**
 * `keepPreviousData`, that says what the diff was asked with. The settings since then say nothing
 * of it: reads come and fail between renders, and its rows can be drawn anew meanwhile.
 */
const previousWithSettings = (
  previous: DiffResponse | undefined,
  // Only a diff has data here: `diffDisabledKey` is never read.
  query: { queryKey: ReturnType<typeof diffKey> } | undefined,
): DiffBefore | undefined =>
  previous && query && { ...previous, askedWith: diffSettingsOf(query.queryKey) };

/** What `data` was asked with, where that is not what is set now (`useDiff`, `saysSettings`). */
export const settingsBefore = (data: DiffResponse | undefined): DiffSettings | null =>
  data !== undefined && isBefore(data) ? data.askedWith : null;

/** With `saysSettings`, `settingsBefore` tells what the diff from before was asked with. */
export const useDiff = (
  path: string | null,
  snapshotIdProp?: string,
  overrides?: { scope?: string; context?: number; saysSettings?: boolean },
): UseQueryResult<DiffResponse> => {
  const pr = useUi((state) => state.pr);
  const uiScope = useUi((state) => state.scope);
  const uiContext = useUi(effectiveContext);
  const scope = overrides?.scope ?? uiScope;
  const context = overrides?.context ?? uiContext;
  const placeholderData = overrides?.saysSettings ? previousWithSettings : keepPreviousData;
  const booted = useUi((state) => state.booted);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const snapshotIdFromHook = useSnapshotId(snapshotIdProp !== undefined ? null : pr);
  const snapshotId = snapshotIdProp ?? snapshotIdFromHook;

  const isEnabled = pr !== null && booted && path !== null && snapshotId !== undefined;

  const options = useMemo(
    () =>
      isEnabled
        ? {
            ...diffQuery(pr, snapshotId, scope, path, context, hideWhitespace),
            enabled: true,
            placeholderData,
          }
        : {
            queryKey: diffDisabledKey(snapshotId, scope, path, context, hideWhitespace),
            queryFn: (): Promise<DiffResponse> => Promise.reject(new Error("no file open")),
            enabled: false,
            placeholderData,
          },
    [pr?.locator, snapshotId, scope, path, context, hideWhitespace, isEnabled, placeholderData],
  );

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as any);
};

/**
 * Counts diffs landing in the cache for this snapshot, by any route (bulk
 * seed or single GET), so a folder can re-read its off-screen estimates.
 */
export const useDiffArrivals = (pr: PrLocated | null, snapshotId: string): number => {
  const client = useQueryClient();
  const [arrivals, setArrivals] = useState(0);
  const prefix = pr ? prKey(pr) : null;
  useEffect(() => {
    if (prefix === null) return undefined;
    const filter = { queryKey: diffPrefix(prefix, snapshotId) };
    return client.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.action.type === "success" &&
        matchQuery(filter, event.query)
      )
        setArrivals((count) => count + 1);
    });
  }, [client, prefix, snapshotId]);
  return arrivals;
};

export const useScopeDiff = (scope: string, path: string): UseQueryResult<DiffResponse> => {
  const pr = useUi((state) => state.pr);
  const snapshotId = useSnapshotId(pr);

  const isEnabled = pr !== null && snapshotId !== undefined;

  const options = useMemo(
    () =>
      isEnabled
        ? {
            ...diffSnippetQuery(pr, snapshotId, scope, path),
            enabled: true,
          }
        : {
            queryKey: diffDisabledKey(snapshotId, scope, path, SNIPPET_CONTEXT, false),
            queryFn: (): Promise<DiffResponse> => Promise.reject(new Error("no PR open")),
            enabled: false,
          },
    [pr?.locator, snapshotId, scope, path, isEnabled],
  );

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as any);
};

/**
 * The snippets of `groups` as they are read, for what can be done only once their page has all of
 * them. It reads nothing by itself that the page does not.
 */
export const useSnippetsRead = (
  groups: readonly { since: string; viewPath: string | null }[],
): (DiffResponse | undefined)[] => {
  const pr = useUi((state) => state.pr);
  const snapshotId = useSnapshotId(pr);
  return useQueries({
    queries: groups.flatMap(({ since, viewPath }) =>
      pr === null || snapshotId === undefined || viewPath === null
        ? []
        : [{ ...diffSnippetQuery(pr, snapshotId, since, viewPath), enabled: false }],
    ),
    combine: (results) => results.map(({ data }) => data),
  });
};

export const useDiffShapes = (
  enabled: boolean,
  options?: { session?: SessionPayload },
): ReadonlyMap<string, DiffShapeFile> | undefined => {
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const contextValue = useContext(SessionContext);
  const { prKey: ctxPrKey, session: ctxSession } = extractSessionContext(contextValue);
  const targetPrKey = pr ? prKey(pr) : null;
  const isMatch = Boolean(pr && ctxPrKey && ctxPrKey === targetPrKey && ctxSession);
  const session = options?.session ?? (isMatch ? ctxSession : undefined);
  const isSnapshotEnabled = !session && enabled;
  const snapshotOptions = useMemo(() => ({ enabled: isSnapshotEnabled }), [isSnapshotEnabled]);
  const snapshotIdFromHook = useSnapshotId(pr, snapshotOptions);
  const snapshotId = session ? (session.snapshotId ?? "unbound") : snapshotIdFromHook;
  const head = session?.head ?? null;

  const hasIdentity = pr !== null && head !== null && snapshotId !== undefined;

  const queryOptions = useMemo(
    () =>
      hasIdentity
        ? {
            ...diffShapeQuery(pr, snapshotId, scope, head, hideWhitespace),
            enabled,
            select: shapesByPath,
          }
        : {
            queryKey: shapeDisabledKey(),
            queryFn: (): Promise<DiffShapePayload> => Promise.reject(new Error("no PR open")),
            enabled: false,
            select: shapesByPath,
          },
    [pr?.locator, snapshotId, scope, head, hideWhitespace, enabled, hasIdentity],
  );

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const queryResult = useQuery(queryOptions as any);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return queryResult.data as ReadonlyMap<string, DiffShapeFile> | undefined;
};

export const cachedDiff = (
  def: QueryDef<DiffResponse, DefaultError, ReturnType<typeof diffKey>>,
): { file: DiffFile; revs: DiffResponse["revs"]; response: DiffResponse } | undefined => {
  if (!def || !("queryKey" in def)) return undefined;
  const diff = queryClient.getQueryData(def.queryKey);
  const targetPath = diffKeyPath(def.queryKey);
  const file = diff?.files.find((entry) => (entry.displayPath ?? entry.path) === targetPath);
  return diff && file ? { file, revs: diff.revs, response: diff } : undefined;
};

export const cachedDiffFile = (
  def: QueryDef<DiffResponse, DefaultError, ReturnType<typeof diffKey>>,
): DiffFile | undefined => cachedDiff(def)?.file;

export const cachedDiffRowCount = (
  def: QueryDef<DiffResponse, DefaultError, ReturnType<typeof diffKey>>,
): number | undefined => {
  const file = cachedDiffFile(def);
  return file ? file.hunks.reduce((total, hunk) => total + hunk.lines.length, 0) : undefined;
};

export const prefetchDiff = (
  pr: PrLocated,
  snapshotId: string,
  scope: string,
  path: string,
  context: number,
  hideWhitespace: boolean,
): Promise<void> =>
  queryClient.prefetchQuery({
    ...diffQuery(pr, snapshotId, scope, path, context, hideWhitespace),
    staleTime: DIFF_PREFETCH_STALE_MS,
  });

export const prefetchFullDiff = (
  pr: PrLocated | null,
  snapshotId: string,
  scope: string,
  path: string | null,
  hideWhitespace: boolean,
): void => {
  if (!pr || !path) return;
  void prefetchDiff(pr, snapshotId, scope, path, FULL_CONTEXT, hideWhitespace);
};

/** Whether the cache holds `target`'s data, not invalidated and younger than `staleMs`. */
export const cachedFresh = (target: BaseQueryDef<any, any, any, any>, staleMs: number): boolean => {
  const data = queryClient.getQueryData(target.queryKey);
  const state = queryClient.getQueryState(target.queryKey);
  return (
    data !== undefined &&
    state !== undefined &&
    !state.isInvalidated &&
    Date.now() - state.dataUpdatedAt < staleMs
  );
};

export const excerptQuery = (
  pr: PrLocated,
  snapshotId: string,
  path: string,
): QueryDef<DiffResponse, DefaultError, ReturnType<typeof excerptKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET diff",
    snapshotId,
    queryKey: excerptKey(pr, snapshotId, path),
    retry: diffRetry,
    queryFn: (): Promise<DiffResponse> =>
      snapshotApi<DiffResponse>(pr, diffUrl(pr, "head", path, FULL_CONTEXT, false), snapshotId),
  });

export const useExcerptDiff = (
  path: string | null,
  enabled: boolean,
): UseQueryResult<DiffResponse> => {
  const pr = useUi((state) => state.pr);
  const snapshotOptions = useMemo(() => ({ enabled }), [enabled]);
  const snapshotId = useSnapshotId(pr, snapshotOptions);

  const hasIdentity = pr !== null && path !== null && snapshotId !== undefined;
  const options = useMemo(
    () =>
      hasIdentity
        ? {
            ...excerptQuery(pr, snapshotId, path),
            enabled,
          }
        : {
            queryKey: excerptDisabledKey(snapshotId, path ?? undefined),
            queryFn: (): Promise<DiffResponse> => Promise.reject(new Error("no excerpt")),
            enabled: false,
          },
    [pr?.locator, snapshotId, path, enabled, hasIdentity],
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as any);
};
