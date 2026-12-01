import { prApiPath } from "@purr/api-types";
import { useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { BlobPayload, PrRefPayload } from "@purr/api-types";
import { api } from "../api.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { blobDisabledKey, blobKey, repoBlobKey } from "./keys.ts";
import { useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

export const prBlobQuery = (
  pr: PrRefPayload,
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
  owner: string,
  repo: string,
  path: string,
  rev: string,
): QueryDef<BlobPayload, DefaultError, ReturnType<typeof repoBlobKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoBlobKey(owner, repo, path, rev),
    staleTime: 5 * 60_000,
    queryFn: () =>
      api<BlobPayload>(
        `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/blob?path=${encodeURIComponent(path)}&rev=${encodeURIComponent(rev)}`,
      ),
  });

export const blobQuery = (
  owner: string,
  repo: string,
  path: string,
  rev: string,
  pr?: PrRefPayload | null,
  snapshotId?: string,
) => {
  if (pr && pr.owner === owner && pr.repo === repo && snapshotId) {
    return prBlobQuery(pr, snapshotId, path, rev);
  }
  return repoBlobQuery(owner, repo, path, rev);
};

const blobDisabledQueryOptions = {
  queryKey: blobDisabledKey(),
  enabled: false,
  staleTime: 5 * 60_000,
  queryFn: (): Promise<BlobPayload> => Promise.reject(new Error("no blob")),
};

export const useBlob = (
  owner: string,
  repo: string,
  path: string | null,
  rev: string | null,
  enabled: boolean = true,
): UseQueryResult<BlobPayload> => {
  const pr = useUi((state) => state.pr);
  const isPrBound = Boolean(pr && pr.owner === owner && pr.repo === repo);
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const hasInputs = path !== null && rev !== null && owner !== "" && repo !== "";
  const hasIdentity = hasInputs && (!isPrBound || snapshotId !== undefined);

  const options = useMemo(() => {
    if (!hasIdentity) return blobDisabledQueryOptions;
    const query = isPrBound
      ? prBlobQuery(pr!, snapshotId!, path, rev)
      : repoBlobQuery(owner, repo, path, rev);
    return {
      ...query,
      enabled: enabled && hasIdentity,
    };
  }, [hasIdentity, isPrBound, pr, snapshotId, owner, repo, path, rev, enabled]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<BlobPayload>);
};
