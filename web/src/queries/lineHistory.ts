import { prApiPath } from "@purr/api-types";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_streamedQuery,
  useQueries,
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type {
  CommitRefPayload,
  LineHistoryRecord,
  LineHistoryStart,
  PrLocated,
} from "@purr/api-types";
import { apiNdjson, SnapshotChangedError } from "../api.ts";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { emptyPage, reducePage, type PageState } from "../lib/lineHistory.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef, type StreamDef } from "./define.ts";
import {
  cloneKey,
  lineHistoryBase,
  lineHistoryDisabledKey,
  lineHistoryPageKey,
  lineHistoryStepKey,
  prKey,
  repoLineHistoryBase,
  repoLineHistoryPageKey,
  repoLineHistoryStepKey,
  type LineHistoryKeyOptions,
} from "./keys.ts";
import { useSnapshotId } from "./session.ts";
import { buildSnapshotUrl, onSnapshotConflict } from "./snapshot.ts";
import { scopedRepoApiNdjson } from "./repoRead.ts";
import { hostReadScope, isPrRepo, readScopeKey, type ReadScope } from "../lib/prRef.ts";
import { commitTabScope, useReadScope } from "../lib/readScope.tsx";

async function* snapshotApiNdjson<T extends { kind: string }>(
  ref: PrLocated,
  url: string,
  signal: AbortSignal,
): AsyncGenerator<T> {
  try {
    for await (const record of apiNdjson<T>(url, signal)) {
      yield record;
    }
  } catch (error) {
    if (error instanceof SnapshotChangedError) {
      onSnapshotConflict(error, ref);
    }
    throw error;
  }
}

export type { LineHistoryKeyOptions };

export interface LineHistoryOptions {
  deep: boolean;
  ws: "hide" | "show";
  ignored: "collapse" | "show";
}

interface PageParams {
  from: number;
  walk: string | null;
}

export interface LineHistoryResult {
  pages: PageState[];
  /** The last page is loading. */
  loading: boolean;
  /** The last page failed before its stream finished (its records, if any, are kept). */
  error: Error | null;
  canShowOlder: boolean;
  showOlder: () => void;
  /** Asks for the last page again: after a pause, an error, or missing objects. */
  retry: () => void;
}

export interface LineHistoryStep {
  page: PageState;
  /** The walk the page is from: the view's own, or the one that replaced it. */
  walk: {
    id: string;
    deep: boolean;
    scope: string;
    start: LineHistoryStart;
    history?: "shallow" | "full";
  };
}

export const useArmClonePoll = (shallow: boolean, updatedAt: number): void => {
  const client = useQueryClient();
  const pr = useUi((state) => state.pr);
  const repo = pr?.repoPath ?? null;
  const host = pr?.host;
  const armed = useRef(0);
  useEffect(() => {
    if (!shallow || repo === null || updatedAt === 0 || armed.current === updatedAt) return;
    armed.current = updatedAt;
    void client.invalidateQueries({ queryKey: cloneKey(hostReadScope(host), repo) });
  }, [shallow, host, repo, updatedAt, client]);
};

const runLineHistoryStep = async ({
  readUrl,
  walkId,
  deep,
  index,
  oid,
  walkStart,
  walkScope,
}: {
  readUrl: (params: URLSearchParams) => AsyncIterable<LineHistoryRecord>;
  walkId: string;
  deep: boolean;
  index: number;
  oid: string;
  walkStart?: LineHistoryStart;
  walkScope?: string;
}): Promise<LineHistoryStep> => {
  const read = async (walk: string | null, from: number, visible: 1 | 3): Promise<PageState> => {
    const params = new URLSearchParams({
      rev: walkStart?.rev ?? "",
      path: walkStart?.path ?? "",
      line: String(walkStart?.line ?? 1),
      side: walkStart?.side ?? "RIGHT",
      deep: deep ? "1" : "0",
      ws: "show",
      ignored: "show",
      from: String(from),
      visible: String(visible),
      scope: walkScope ?? "head",
      ...(walk === null ? {} : { walk }),
    });
    let state = emptyPage();
    for await (const record of readUrl(params)) {
      state = reducePage(state, record);
    }
    return state;
  };
  const first = await read(walkId, index + 1, 1);
  const walkObj = {
    id: walkId,
    deep,
    scope: walkScope ?? "head",
    start: walkStart ?? { rev: "", path: "", line: 1, side: "RIGHT" as const },
  };
  if (first.end?.reason !== "stale") return { page: first, walk: walkObj };
  const again = await read(null, index, 3);
  const here = again.entries.find(
    (entry: { index: number; commit: { oid: string } }) => entry.index === index,
  );
  if (here?.commit.oid !== oid) {
    return {
      page: {
        ...emptyPage(),
        end: {
          reason: "stale",
          nextIndex: index,
          message: "this line's history changed — open it again from its blame",
        },
      },
      walk: walkObj,
    };
  }
  return {
    page: {
      ...again,
      entries: again.entries.filter((entry: { index: number }) => entry.index > index),
    },
    walk: { ...walkObj, id: again.walk?.id ?? walkId },
  };
};

export const lineHistoryStepQuery = (
  pr: PrLocated,
  snapshotId: string,
  walkId: string,
  deep: boolean,
  index: number,
  oid: string,
  walkStart?: LineHistoryStart,
  walkScope?: string,
): QueryDef<LineHistoryStep, DefaultError, ReturnType<typeof lineHistoryStepKey>> =>
  // oxlint-disable-next-line @tanstack/query/exhaustive-deps
  defineQuery({
    class: "snapshot",
    account: "local",
    historyDependent: true,
    route: "GET line-history",
    snapshotId,
    queryKey: lineHistoryStepKey(pr, snapshotId, walkId, deep, index, oid),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: ({ signal }) =>
      runLineHistoryStep({
        readUrl: (params) =>
          snapshotApiNdjson<LineHistoryRecord>(
            pr,
            buildSnapshotUrl(`${prApiPath(pr)}/line-history?${params}`, snapshotId),
            signal,
          ),
        walkId,
        deep,
        index,
        oid,
        walkStart,
        walkScope,
      }),
  });

export const repoLineHistoryStepQuery = (
  scope: ReadScope,
  repoPath: string,
  walkId: string,
  deep: boolean,
  index: number,
  oid: string,
  walkStart?: LineHistoryStart,
  walkScope?: string,
): QueryDef<LineHistoryStep, DefaultError, ReturnType<typeof repoLineHistoryStepKey>> =>
  // oxlint-disable-next-line @tanstack/query/exhaustive-deps
  defineQuery({
    class: "snapshot",
    account: "local",
    historyDependent: true,
    queryKey: repoLineHistoryStepKey(scope, repoPath, walkId, deep, index, oid),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: ({ signal }) =>
      runLineHistoryStep({
        readUrl: (params) =>
          scopedRepoApiNdjson<LineHistoryRecord>(
            scope,
            repoPath,
            `/line-history?${params}`,
            signal,
          ),
        walkId,
        deep,
        index,
        oid,
        walkStart,
        walkScope,
      }),
  });

const lineHistoryDisabledQueryOptions = {
  queryKey: lineHistoryDisabledKey(),
  enabled: false,
  staleTime: Number.POSITIVE_INFINITY,
  queryFn: (): Promise<any> => Promise.reject(new Error("no lineHistory")),
};

export const useLineHistoryStep = (
  commit: CommitRefPayload & { scope?: ReadScope },
): UseQueryResult<LineHistoryStep> => {
  const ctxScope = useReadScope();
  const pr = useUi((state) => state.pr);
  const activeCommit = useUi((state) => state.activeCommit);
  const scope = commit.scope ?? (activeCommit !== null ? commitTabScope(activeCommit) : ctxScope);
  const nav = commit.nav;
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const isPrBound =
    activeCommit === null &&
    commit.scope === undefined &&
    isPrRepo(pr, commit.repoPath) &&
    snapshotId !== undefined;
  const hasRepo = commit.repoPath !== "";
  const options = useMemo(() => {
    if (!nav) return lineHistoryDisabledQueryOptions;
    if (isPrBound && pr && snapshotId !== undefined) {
      return lineHistoryStepQuery(
        pr,
        snapshotId,
        nav.walk.id,
        nav.walk.deep,
        nav.index,
        commit.oid,
        nav.walk.start,
        nav.walk.scope,
      );
    }
    if (hasRepo) {
      return repoLineHistoryStepQuery(
        scope,
        commit.repoPath,
        nav.walk.id,
        nav.walk.deep,
        nav.index,
        commit.oid,
        nav.walk.start,
        nav.walk.scope,
      );
    }
    return lineHistoryDisabledQueryOptions;
  }, [isPrBound, hasRepo, pr, snapshotId, scope, nav, commit.repoPath, commit.oid]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<LineHistoryStep>);
};

const lineHistoryParams = (
  start: LineHistoryStart,
  options: LineHistoryKeyOptions,
  from: number,
  walk: string | null | undefined,
): URLSearchParams => {
  const wsParam = options.ws === true ? "hide" : options.ws === false ? "show" : options.ws;
  const ignoredParam =
    options.ignored === true ? "collapse" : options.ignored === false ? "show" : options.ignored;
  return new URLSearchParams({
    rev: start.rev,
    path: start.path,
    line: String(start.line),
    side: start.side,
    deep: options.deep ? "1" : "0",
    ws: wsParam,
    ignored: ignoredParam,
    from: String(from),
    visible: from === 0 ? "3" : "10",
    ...(walk === null || walk === undefined ? {} : { walk }),
  });
};

export const lineHistoryQuery = (
  pr: PrLocated,
  snapshotId: string,
  start: LineHistoryStart,
  options: LineHistoryKeyOptions,
  from: number,
  walk: string | null | undefined,
): StreamDef<PageState> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    stream: true,
    historyDependent: true,
    route: "GET line-history",
    snapshotId,
    queryKey: lineHistoryPageKey(pr, snapshotId, start, options, from, walk),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: experimental_streamedQuery<LineHistoryRecord, PageState>({
      streamFn: ({ signal }) => {
        const params = lineHistoryParams(start, options, from, walk);
        const url = buildSnapshotUrl(`${prApiPath(pr)}/line-history?${params}`, snapshotId);
        return snapshotApiNdjson<LineHistoryRecord>(pr, url, signal);
      },
      reducer: reducePage,
      initialValue: emptyPage(),
      refetchMode: "replace",
    }),
  });

export const repoLineHistoryQuery = (
  scope: ReadScope,
  repoPath: string,
  start: LineHistoryStart,
  options: LineHistoryKeyOptions,
  from: number,
  walk: string | null | undefined,
): StreamDef<PageState> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    stream: true,
    historyDependent: true,
    queryKey: repoLineHistoryPageKey(scope, repoPath, start, options, from, walk),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: experimental_streamedQuery<LineHistoryRecord, PageState>({
      streamFn: ({ signal }) => {
        const params = lineHistoryParams(start, options, from, walk);
        return scopedRepoApiNdjson<LineHistoryRecord>(
          scope,
          repoPath,
          `/line-history?${params}`,
          signal,
        );
      },
      reducer: reducePage,
      initialValue: emptyPage(),
      refetchMode: "replace",
    }),
  });

export const useLineHistory = (
  start: LineHistoryStart | null,
  options: LineHistoryOptions,
): LineHistoryResult => {
  const surface = useContext(DiffSurfaceContext);
  const activeCommit = useUi((state) => state.activeCommit);
  const commitTarget = surface.kind === "commit" ? surface : activeCommit;
  const commitScope = commitTabScope(commitTarget);
  const pr = useUi((state) => state.pr);
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const effectiveSnapshotId = snapshotId ?? "unbound";
  const hasCommitIdentity = commitTarget !== null && commitTarget.repoPath !== "" && start !== null;
  const hasPrIdentity =
    commitTarget === null && pr !== null && start !== null && snapshotId !== undefined;
  const identity = hasCommitIdentity
    ? JSON.stringify(["repo", readScopeKey(commitScope), commitTarget.repoPath, start, options])
    : hasPrIdentity && pr
      ? JSON.stringify([prKey(pr), effectiveSnapshotId, start, options])
      : null;
  const [chain, setChain] = useState<{ identity: string | null; pages: PageParams[] }>({
    identity,
    pages: [{ from: 0, walk: null }],
  });
  const pages = chain.identity === identity ? chain.pages : [{ from: 0, walk: null }];
  if (chain.identity !== identity) setChain({ identity, pages });

  const results = useQueries({
    queries: pages.map((page) => {
      if (hasCommitIdentity && start) {
        return repoLineHistoryQuery(
          commitScope,
          commitTarget.repoPath,
          start,
          options,
          page.from,
          page.walk,
        );
      }
      if (hasPrIdentity && pr && snapshotId !== undefined && start) {
        return lineHistoryQuery(pr, snapshotId, start, options, page.from, page.walk);
      }
      return lineHistoryDisabledQueryOptions;
    }),
  });

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const data = results.map((result) => (result.data as PageState | undefined) ?? emptyPage());
  const client = useQueryClient();
  const last = results.at(-1);
  const lastPage = data.at(-1);
  const walkId = data[0]?.walk?.id ?? null;
  const stale = data.some((page: PageState) => page.end?.reason === "stale");

  useEffect(() => {
    if (!stale || !start) return;
    if (hasCommitIdentity) {
      client.removeQueries({
        queryKey: repoLineHistoryBase(commitScope, commitTarget.repoPath, start, options),
      });
    } else if (pr) {
      client.removeQueries({ queryKey: lineHistoryBase(pr, effectiveSnapshotId, start, options) });
    } else {
      return;
    }
    setChain({ identity, pages: [{ from: 0, walk: null }] });
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [
    stale,
    identity,
    hasCommitIdentity,
    commitTarget?.repoPath,
    pr,
    effectiveSnapshotId,
    start,
    client,
  ]);

  useArmClonePoll(data[0]?.walk?.history === "shallow", results[0]?.dataUpdatedAt ?? 0);

  const end = lastPage?.end ?? null;
  const canShowOlder = end?.reason === "more" && walkId !== null;
  return {
    pages: data,
    loading: last?.fetchStatus === "fetching" && end === null,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    error: (last?.error as Error | null) ?? null,
    canShowOlder,
    showOlder: () => {
      if (!canShowOlder || !end) return;
      setChain({ identity, pages: [...pages, { from: end.nextIndex, walk: walkId }] });
    },
    retry: () => {
      void last?.refetch();
    },
  };
};
