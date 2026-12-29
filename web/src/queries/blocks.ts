import type { DefaultError, Query } from "@tanstack/react-query";
import type { BlocksPayload, PrLocated } from "@purr/api-types";
import { prApiPath } from "@purr/api-types";
import { api } from "../api.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { blocksDisabledKey, blocksKey, repoBlocksKey } from "./keys.ts";
import { scopedRepoApi } from "./repoRead.ts";
import { type ReadScope } from "../lib/prRef.ts";

/**
 * A file that crashes the parser costs the server a worker each time it is asked for, and the
 * server gives up on one after its second error. So a passing failure gets one retry, and a query
 * that still failed is disabled: nothing asks again while the failure is cached.
 */
const TWO_TRIES = {
  retry: 1,
  enabled: (query: Query<any, any, any, any>): boolean => query.state.status !== "error",
} as const;

const blocksParams = (rev: string, path: string): URLSearchParams =>
  new URLSearchParams({ rev, path });

export const blocksQuery = (
  pr: PrLocated,
  blob: string,
  rev: string,
  path: string,
): QueryDef<BlocksPayload, DefaultError, ReturnType<typeof blocksKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET blocks",
    queryKey: blocksKey(pr, blob, rev, path),
    ...TWO_TRIES,
    queryFn: ({ signal }) =>
      api<BlocksPayload>(`${prApiPath(pr)}/blocks?${blocksParams(rev, path)}`, { signal }),
  });

export const repoBlocksQuery = (
  scope: ReadScope,
  repoPath: string,
  blob: string,
  rev: string,
  path: string,
): QueryDef<BlocksPayload, DefaultError, ReturnType<typeof repoBlocksKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: repoBlocksKey(scope, repoPath, blob, rev, path),
    ...TWO_TRIES,
    queryFn: ({ signal }) =>
      scopedRepoApi<BlocksPayload>(scope, repoPath, `/blocks?${blocksParams(rev, path)}`, {
        signal,
      }),
  });

export const blocksDisabledQuery = (): QueryDef<
  BlocksPayload | null,
  DefaultError,
  ReturnType<typeof blocksDisabledKey>
> =>
  defineQuery<BlocksPayload | null, ReturnType<typeof blocksDisabledKey>>({
    class: "snapshot",
    account: "local",
    queryKey: blocksDisabledKey(),
    enabled: false,
    queryFn: () => null,
  });
