import { prApiPath } from "@purr/api-types";
import type { DefaultError } from "@tanstack/react-query";
import type { PatchPayload, PrRefPayload } from "@purr/api-types";
import { defineQuery, type QueryDef } from "./define.ts";
import { patchKey } from "./keys.ts";
import { snapshotApi } from "./snapshot.ts";

export const patchUrl = (pr: PrRefPayload, scope: string, path: string): string => {
  const params = new URLSearchParams({ path });
  if (scope !== "head") params.set("commit", scope);
  return `${prApiPath(pr)}/patch?${params}`;
};

export const patchQuery = (
  pr: PrRefPayload,
  snapshotId: string,
  scope: string,
  path: string,
): QueryDef<PatchPayload, DefaultError, ReturnType<typeof patchKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET patch",
    snapshotId,
    queryKey: patchKey(pr, snapshotId, scope, path),
    staleTime: 0,
    gcTime: 0,
    queryFn: () => snapshotApi<PatchPayload>(pr, patchUrl(pr, scope, path), snapshotId),
  });
