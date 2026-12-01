import { prApiPath } from "@purr/api-types";
import { useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type NotifyOnChangeProps,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { BlamePayload, PrRefPayload } from "@purr/api-types";
import { api } from "../api.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { fileBlameDisabledKey, fileBlameKey, repoFileBlameKey } from "./keys.ts";
import { useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

export const fileBlameQuery = (
  pr: PrRefPayload,
  snapshotId: string,
  path: string,
  rev: string,
  ignoreRevs = true,
): QueryDef<BlamePayload, DefaultError, ReturnType<typeof fileBlameKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    historyDependent: true,
    route: "GET blame",
    snapshotId,
    queryKey: fileBlameKey(pr, snapshotId, path, rev, ignoreRevs),
    staleTime: 60_000,
    queryFn: () => {
      const qs = `${prApiPath(pr)}/blame?path=${encodeURIComponent(path)}&rev=${encodeURIComponent(rev)}&all=true${ignoreRevs ? "&ignoreRevs=1" : ""}`;
      return snapshotApi<BlamePayload>(pr, qs, snapshotId);
    },
  });

export const repoFileBlameQuery = (
  owner: string,
  repo: string,
  path: string,
  rev: string,
  ignoreRevs = true,
): QueryDef<BlamePayload, DefaultError, ReturnType<typeof repoFileBlameKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    historyDependent: true,
    queryKey: repoFileBlameKey(owner, repo, path, rev, ignoreRevs),
    staleTime: 60_000,
    queryFn: () =>
      api<BlamePayload>(
        `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/blame?path=${encodeURIComponent(path)}&rev=${encodeURIComponent(rev)}&all=true${ignoreRevs ? "&ignoreRevs=1" : ""}`,
      ),
  });

const SNAPSHOT_DISABLED_OPTIONS = { enabled: false } as const;
const NO_NOTIFY_PROPS: NotifyOnChangeProps = [];

const blameDisabledQueryOptions = {
  queryKey: fileBlameDisabledKey(),
  enabled: false,
  subscribed: false,
  notifyOnChangeProps: NO_NOTIFY_PROPS,
  staleTime: 60_000,
  queryFn: (): Promise<BlamePayload> => Promise.reject(new Error("no blame")),
};

export const useFileBlame = (
  path: string | null,
  rev: string | null,
  enabled: boolean,
): UseQueryResult<BlamePayload> => {
  const pr = useUi((state) => state.pr);
  const snapshotId = useSnapshotId(pr, SNAPSHOT_DISABLED_OPTIONS);
  const hasInputs = pr !== null && path !== null && rev !== null;
  const hasIdentity = hasInputs && snapshotId !== undefined;
  const options = useMemo(() => {
    if (!hasIdentity || !enabled) {
      return blameDisabledQueryOptions;
    }
    const query = fileBlameQuery(pr, snapshotId, path, rev, true);
    return {
      ...query,
      enabled: true,
    };
  }, [hasIdentity, pr?.owner, pr?.repo, pr?.number, snapshotId, path, rev, enabled]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<BlamePayload>);
};

export const useRepoFileBlame = (
  owner: string,
  repo: string,
  path: string | null,
  rev: string | null,
  enabled: boolean,
  ignoreRevs: boolean = true,
): UseQueryResult<BlamePayload> => {
  const ready = path !== null && rev !== null && owner !== "" && repo !== "";
  const options = useMemo(() => {
    if (!ready) {
      return blameDisabledQueryOptions;
    }
    const query = repoFileBlameQuery(owner, repo, path, rev, ignoreRevs);
    return {
      ...query,
      enabled: enabled && ready,
    };
  }, [ready, owner, repo, path, rev, ignoreRevs, enabled]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<BlamePayload>);
};
