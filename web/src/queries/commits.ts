import { prApiPath } from "@purr/api-types";
import { useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type {
  CommitDetailPayload,
  DiffResponse,
  NextCommitPayload,
  PrLocated,
} from "@purr/api-types";
import { api } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import {
  commitDetailDisabledKey,
  commitDetailKey,
  commitDiffDisabledKey,
  commitDiffKey,
  nextCommitKey,
  repoCommitDetailKey,
  repoCommitDiffKey,
  repoNextCommitKey,
} from "./keys.ts";
import { sessionQuery, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";
import { repoApiPath, isPrRepo } from "../lib/prRef.ts";

export const nextCommitQuery = (
  pr: PrLocated,
  snapshotId: string,
  oid: string,
): QueryDef<string | null, DefaultError, ReturnType<typeof nextCommitKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET commit/next",
    snapshotId,
    queryKey: nextCommitKey(pr, snapshotId, oid),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async () => {
      const res = await snapshotApi<NextCommitPayload>(
        pr,
        `${prApiPath(pr)}/commit/next?oid=${encodeURIComponent(oid)}`,
        snapshotId,
      );
      return res.next;
    },
  });

export const repoNextCommitQuery = (
  repoPath: string,
  oid: string,
): QueryDef<string | null, DefaultError, ReturnType<typeof repoNextCommitKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoNextCommitKey(repoPath, oid),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async () => {
      const res = await api<NextCommitPayload>(
        `${repoApiPath(repoPath)}/commits/${encodeURIComponent(oid)}/next`,
      );
      return res.next;
    },
  });

export const fetchNextCommit = async (repoPath: string, oid: string): Promise<string | null> => {
  const pr = useUi.getState().pr;
  if (isPrRepo(pr, repoPath)) {
    const session = queryClient.getQueryData(sessionQuery(pr).queryKey);
    const snapshotId = session?.snapshotId ?? "unbound";
    return queryClient.fetchQuery({ ...nextCommitQuery(pr, snapshotId, oid), staleTime: 0 });
  }
  return queryClient.fetchQuery({ ...repoNextCommitQuery(repoPath, oid), staleTime: 0 });
};

export const commitDetailQuery = (
  pr: PrLocated,
  snapshotId: string,
  oid: string,
  parent: string = "first",
): QueryDef<CommitDetailPayload, DefaultError, ReturnType<typeof commitDetailKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET commit",
    snapshotId,
    queryKey: commitDetailKey(pr, snapshotId, oid, parent),
    staleTime: 5 * 60_000,
    queryFn: () => {
      const params = new URLSearchParams({ oid });
      if (parent && parent !== "first") params.set("parent", parent);
      return snapshotApi<CommitDetailPayload>(pr, `${prApiPath(pr)}/commit?${params}`, snapshotId);
    },
  });

export const repoCommitDetailQuery = (
  repoPath: string,
  oid: string,
  parent: string = "first",
): QueryDef<CommitDetailPayload, DefaultError, ReturnType<typeof repoCommitDetailKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoCommitDetailKey(repoPath, oid, parent),
    staleTime: 5 * 60_000,
    queryFn: () => {
      const params = new URLSearchParams();
      if (parent && parent !== "first") params.set("parent", parent);
      const qs = params.toString() ? `?${params.toString()}` : "";
      return api<CommitDetailPayload>(
        `${repoApiPath(repoPath)}/commits/${encodeURIComponent(oid)}${qs}`,
      );
    },
  });

const commitDetailDisabledQueryOptions = {
  queryKey: commitDetailDisabledKey(),
  enabled: false,
  staleTime: 5 * 60_000,
  queryFn: (): Promise<CommitDetailPayload> => Promise.reject(new Error("no commit detail")),
};

export const useCommitDetail = (
  repoPath: string,
  oid: string | null,
  enabled: boolean = true,
  parent: string = "first",
): UseQueryResult<CommitDetailPayload> => {
  const pr = useUi((state) => state.pr);
  const isPrBound = isPrRepo(pr, repoPath);
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const hasInputs = oid !== null && repoPath !== "";
  const hasIdentity = hasInputs && (!isPrBound || snapshotId !== undefined);

  const options = useMemo(() => {
    if (!hasIdentity) return commitDetailDisabledQueryOptions;
    const query = isPrBound
      ? commitDetailQuery(pr, snapshotId!, oid, parent)
      : repoCommitDetailQuery(repoPath, oid, parent);
    return {
      ...query,
      enabled: enabled && hasIdentity,
    };
  }, [hasIdentity, isPrBound, pr, snapshotId, repoPath, oid, parent, enabled]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<CommitDetailPayload>);
};

export const commitDiffQuery = (
  pr: PrLocated,
  snapshotId: string,
  oid: string,
  path: string | undefined,
  hideWhitespace: boolean | undefined,
  parent: string = "first",
  context?: number,
): QueryDef<DiffResponse, DefaultError, ReturnType<typeof commitDiffKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET commit/diff",
    snapshotId,
    queryKey: commitDiffKey(pr, snapshotId, oid, path, hideWhitespace, parent, context),
    staleTime: 5 * 60_000,
    queryFn: () => {
      const params = new URLSearchParams({ oid });
      if (path) params.set("path", path);
      if (context !== undefined && context !== 3) params.set("context", String(context));
      if (hideWhitespace) params.set("ws", "hide");
      if (parent && parent !== "first") params.set("parent", parent);
      return snapshotApi<DiffResponse>(pr, `${prApiPath(pr)}/commit/diff?${params}`, snapshotId);
    },
  });

export const repoCommitDiffQuery = (
  repoPath: string,
  oid: string,
  path: string | undefined,
  hideWhitespace: boolean | undefined,
  parent: string = "first",
  context?: number,
): QueryDef<DiffResponse, DefaultError, ReturnType<typeof repoCommitDiffKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoCommitDiffKey(repoPath, oid, path, hideWhitespace, parent, context),
    staleTime: 5 * 60_000,
    queryFn: () => {
      const params = new URLSearchParams();
      if (path) params.set("path", path);
      if (context !== undefined && context !== 3) params.set("context", String(context));
      if (hideWhitespace) params.set("ws", "hide");
      if (parent && parent !== "first") params.set("parent", parent);
      const qs = params.toString() ? `?${params.toString()}` : "";
      return api<DiffResponse>(
        `${repoApiPath(repoPath)}/commits/${encodeURIComponent(oid)}/diff${qs}`,
      );
    },
  });

const commitDiffDisabledQueryOptions = {
  queryKey: commitDiffDisabledKey(),
  enabled: false,
  staleTime: 5 * 60_000,
  queryFn: (): Promise<DiffResponse> => Promise.reject(new Error("no commit diff")),
};

export const useCommitDiff = (
  repoPath: string,
  oid: string | null,
  options: {
    path?: string;
    context?: number;
    ws?: boolean;
    enabled?: boolean;
    parent?: string;
  } = {},
): UseQueryResult<DiffResponse> => {
  const pr = useUi((state) => state.pr);
  const isPrBound = isPrRepo(pr, repoPath);
  const enabled = options.enabled ?? true;
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const hasInputs = oid !== null && repoPath !== "";
  const hasIdentity = hasInputs && (!isPrBound || snapshotId !== undefined);

  const queryOpts = useMemo(() => {
    if (!hasIdentity) return commitDiffDisabledQueryOptions;
    const query = isPrBound
      ? commitDiffQuery(
          pr,
          snapshotId!,
          oid,
          options.path,
          options.ws,
          options.parent,
          options.context,
        )
      : repoCommitDiffQuery(
          repoPath,
          oid,
          options.path,
          options.ws,
          options.parent,
          options.context,
        );
    return {
      ...query,
      enabled: enabled && hasIdentity,
    };
  }, [
    hasIdentity,
    isPrBound,
    pr,
    snapshotId,
    repoPath,
    oid,
    options.path,
    options.context,
    options.ws,
    options.parent,
    enabled,
  ]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(queryOpts as UseQueryOptions<DiffResponse>);
};
