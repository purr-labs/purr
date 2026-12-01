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
  PrRefPayload,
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

export const nextCommitQuery = (
  pr: PrRefPayload,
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
  owner: string,
  repo: string,
  oid: string,
): QueryDef<string | null, DefaultError, ReturnType<typeof repoNextCommitKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoNextCommitKey(owner, repo, oid),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async () => {
      const res = await api<NextCommitPayload>(
        `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(oid)}/next`,
      );
      return res.next;
    },
  });

export const fetchNextCommit = async (
  owner: string,
  repo: string,
  oid: string,
): Promise<string | null> => {
  const pr = useUi.getState().pr;
  if (pr && pr.owner === owner && pr.repo === repo) {
    const session = queryClient.getQueryData(sessionQuery(pr).queryKey);
    const snapshotId = session?.snapshotId ?? "unbound";
    return queryClient.fetchQuery({ ...nextCommitQuery(pr, snapshotId, oid), staleTime: 0 });
  }
  return queryClient.fetchQuery({ ...repoNextCommitQuery(owner, repo, oid), staleTime: 0 });
};

export const commitDetailQuery = (
  pr: PrRefPayload,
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
  owner: string,
  repo: string,
  oid: string,
  parent: string = "first",
): QueryDef<CommitDetailPayload, DefaultError, ReturnType<typeof repoCommitDetailKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoCommitDetailKey(owner, repo, oid, parent),
    staleTime: 5 * 60_000,
    queryFn: () => {
      const params = new URLSearchParams();
      if (parent && parent !== "first") params.set("parent", parent);
      const qs = params.toString() ? `?${params.toString()}` : "";
      return api<CommitDetailPayload>(
        `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(oid)}${qs}`,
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
  owner: string,
  repo: string,
  oid: string | null,
  enabled: boolean = true,
  parent: string = "first",
): UseQueryResult<CommitDetailPayload> => {
  const pr = useUi((state) => state.pr);
  const isPrBound = Boolean(pr && pr.owner === owner && pr.repo === repo);
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const hasInputs = oid !== null && owner !== "" && repo !== "";
  const hasIdentity = hasInputs && (!isPrBound || snapshotId !== undefined);

  const options = useMemo(() => {
    if (!hasIdentity) return commitDetailDisabledQueryOptions;
    const query = isPrBound
      ? commitDetailQuery(pr!, snapshotId!, oid, parent)
      : repoCommitDetailQuery(owner, repo, oid, parent);
    return {
      ...query,
      enabled: enabled && hasIdentity,
    };
  }, [hasIdentity, isPrBound, pr, snapshotId, owner, repo, oid, parent, enabled]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<CommitDetailPayload>);
};

export const commitDiffQuery = (
  pr: PrRefPayload,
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
  owner: string,
  repo: string,
  oid: string,
  path: string | undefined,
  hideWhitespace: boolean | undefined,
  parent: string = "first",
  context?: number,
): QueryDef<DiffResponse, DefaultError, ReturnType<typeof repoCommitDiffKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoCommitDiffKey(owner, repo, oid, path, hideWhitespace, parent, context),
    staleTime: 5 * 60_000,
    queryFn: () => {
      const params = new URLSearchParams();
      if (path) params.set("path", path);
      if (context !== undefined && context !== 3) params.set("context", String(context));
      if (hideWhitespace) params.set("ws", "hide");
      if (parent && parent !== "first") params.set("parent", parent);
      const qs = params.toString() ? `?${params.toString()}` : "";
      return api<DiffResponse>(
        `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(oid)}/diff${qs}`,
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
  owner: string,
  repo: string,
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
  const isPrBound = Boolean(pr && pr.owner === owner && pr.repo === repo);
  const enabled = options.enabled ?? true;
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const hasInputs = oid !== null && owner !== "" && repo !== "";
  const hasIdentity = hasInputs && (!isPrBound || snapshotId !== undefined);

  const queryOpts = useMemo(() => {
    if (!hasIdentity) return commitDiffDisabledQueryOptions;
    const query = isPrBound
      ? commitDiffQuery(
          pr!,
          snapshotId!,
          oid,
          options.path,
          options.ws,
          options.parent,
          options.context,
        )
      : repoCommitDiffQuery(
          owner,
          repo,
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
    owner,
    repo,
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
