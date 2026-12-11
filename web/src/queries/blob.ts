import { prApiPath } from "@purr/api-types";
import { useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { BlobPayload, PrLocated } from "@purr/api-types";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { blobDisabledKey, blobKey, repoBlobKey } from "./keys.ts";
import { scopedRepoApi } from "./repoRead.ts";
import { useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";
import { isPrRepo, type PrTab, type ReadScope } from "../lib/prRef.ts";
import { useReadScope } from "../lib/readScope.tsx";
export const prBlobQuery = (
  pr: PrLocated,
  snapshotId: string,
  path: string,
  rev: string,
): QueryDef<BlobPayload, DefaultError, ReturnType<typeof blobKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET blob",
    snapshotId,
    queryKey: blobKey(pr, snapshotId, path, rev),
    staleTime: 5 * 60_000,
    queryFn: () =>
      snapshotApi<BlobPayload>(
        pr,
        `${prApiPath(pr)}/blob?path=${encodeURIComponent(path)}&rev=${encodeURIComponent(rev)}`,
        snapshotId,
      ),
  });

export const repoBlobQuery = (
  scope: ReadScope,
  repoPath: string,
  path: string,
  rev: string,
): QueryDef<BlobPayload, DefaultError, ReturnType<typeof repoBlobKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoBlobKey(scope, repoPath, path, rev),
    staleTime: 5 * 60_000,
    queryFn: () =>
      scopedRepoApi<BlobPayload>(
        scope,
        repoPath,
        `/blob?path=${encodeURIComponent(path)}&rev=${encodeURIComponent(rev)}`,
      ),
  });

export const blobQuery = (
  scope: ReadScope,
  repoPath: string,
  path: string,
  rev: string,
  pr?: PrTab | null,
  snapshotId?: string,
) => {
  if (isPrRepo(pr, repoPath) && snapshotId) {
    return prBlobQuery(pr, snapshotId, path, rev);
  }
  return repoBlobQuery(scope, repoPath, path, rev);
};

const blobDisabledQueryOptions = {
  queryKey: blobDisabledKey(),
  enabled: false,
  staleTime: 5 * 60_000,
  queryFn: (): Promise<BlobPayload> => Promise.reject(new Error("no blob")),
};

export const useBlob = (
  repoPath: string,
  path: string | null,
  rev: string | null,
  enabled: boolean = true,
): UseQueryResult<BlobPayload> => {
  const scope = useReadScope();
  const pr = useUi((state) => state.pr);
  const activeCommit = useUi((state) => state.activeCommit);
  const isPrBound = activeCommit === null && isPrRepo(pr, repoPath);
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const hasInputs = path !== null && rev !== null && repoPath !== "";
  const hasIdentity = hasInputs && (!isPrBound || snapshotId !== undefined);

  const options = useMemo(() => {
    if (!hasIdentity) return blobDisabledQueryOptions;
    const query = isPrBound
      ? prBlobQuery(pr, snapshotId!, path, rev)
      : repoBlobQuery(scope, repoPath, path, rev);
    return {
      ...query,
      enabled: enabled && hasIdentity,
    };
  }, [hasIdentity, isPrBound, pr, snapshotId, scope, repoPath, path, rev, enabled]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<BlobPayload>);
};
