import { prApiPath } from "@purr/api-types";
import { useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type NotifyOnChangeProps,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { BlamePayload, PrLocated } from "@purr/api-types";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { fileBlameDisabledKey, fileBlameKey, repoFileBlameKey } from "./keys.ts";
import { scopedRepoApi } from "./repoRead.ts";
import { useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";
import { type ReadScope } from "../lib/prRef.ts";
import { useReadScope } from "../lib/readScope.tsx";

export const fileBlameQuery = (
  pr: PrLocated,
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
  scope: ReadScope,
  repoPath: string,
  path: string,
  rev: string,
  ignoreRevs = true,
): QueryDef<BlamePayload, DefaultError, ReturnType<typeof repoFileBlameKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    historyDependent: true,
    queryKey: repoFileBlameKey(scope, repoPath, path, rev, ignoreRevs),
    staleTime: 60_000,
    queryFn: () =>
      scopedRepoApi<BlamePayload>(
        scope,
        repoPath,
        `/blame?path=${encodeURIComponent(path)}&rev=${encodeURIComponent(rev)}&all=true${ignoreRevs ? "&ignoreRevs=1" : ""}`,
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
  }, [hasIdentity, pr?.locator, snapshotId, path, rev, enabled]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<BlamePayload>);
};

export const useRepoFileBlame = (
  repoPath: string,
  path: string | null,
  rev: string | null,
  enabled: boolean,
  ignoreRevs: boolean = true,
): UseQueryResult<BlamePayload> => {
  const scope = useReadScope();
  const ready = path !== null && rev !== null && repoPath !== "";
  const options = useMemo(() => {
    // Disabled reads no cache either (as `useFileBlame`): a closed gutter
    // must not map a payload left over from when it was open.
    if (!ready || !enabled) {
      return blameDisabledQueryOptions;
    }
    const query = repoFileBlameQuery(scope, repoPath, path, rev, ignoreRevs);
    return {
      ...query,
      enabled: true,
    };
  }, [ready, scope, repoPath, path, rev, ignoreRevs, enabled]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<BlamePayload>);
};
