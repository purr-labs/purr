import { prApiPath } from "@purr/api-types";
import { useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { BlobPayload, PrLocated } from "@purr/api-types";
import { api } from "../api.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { blobDisabledKey, blobKey, repoBlobKey } from "./keys.ts";
import { useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";
import { repoApiPath, isPrRepo } from "../lib/prRef.ts";

import type { PrTab } from "../lib/prRef.ts";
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
  repoPath: string,
  path: string,
  rev: string,
): QueryDef<BlobPayload, DefaultError, ReturnType<typeof repoBlobKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoBlobKey(repoPath, path, rev),
    staleTime: 5 * 60_000,
    queryFn: () =>
      api<BlobPayload>(
        `${repoApiPath(repoPath)}/blob?path=${encodeURIComponent(path)}&rev=${encodeURIComponent(rev)}`,
      ),
  });

export const blobQuery = (
  repoPath: string,
  path: string,
  rev: string,
  pr?: PrTab | null,
  snapshotId?: string,
) => {
  if (isPrRepo(pr, repoPath) && snapshotId) {
    return prBlobQuery(pr, snapshotId, path, rev);
  }
  return repoBlobQuery(repoPath, path, rev);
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
  const pr = useUi((state) => state.pr);
  const isPrBound = isPrRepo(pr, repoPath);
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const hasInputs = path !== null && rev !== null && repoPath !== "";
  const hasIdentity = hasInputs && (!isPrBound || snapshotId !== undefined);

  const options = useMemo(() => {
    if (!hasIdentity) return blobDisabledQueryOptions;
    const query = isPrBound
      ? prBlobQuery(pr, snapshotId!, path, rev)
      : repoBlobQuery(repoPath, path, rev);
    return {
      ...query,
      enabled: enabled && hasIdentity,
    };
  }, [hasIdentity, isPrBound, pr, snapshotId, repoPath, path, rev, enabled]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<BlobPayload>);
};
