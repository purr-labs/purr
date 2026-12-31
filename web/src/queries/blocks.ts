import { useEffect, useState } from "react";
import { matchQuery, useQueryClient, type DefaultError } from "@tanstack/react-query";
import type { BlocksPayload, PrLocated } from "@purr/api-types";
import { prApiPath } from "@purr/api-types";
import { api } from "../api.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { blocksDisabledKey, blocksKey, blocksPrefix, prKey, repoBlocksKey } from "./keys.ts";
import { scopedRepoApi } from "./repoRead.ts";
import { isGestureActive, onGestureIdle } from "../lib/gesture.ts";
import { type ReadScope } from "../lib/prRef.ts";

/**
 * One quick retry for a passing failure, whatever the error, instead of the usual few. A file that
 * crashes the parser costs the server a worker, and it refuses one that keeps failing.
 */
const RETRY_ONCE = { retry: 1 } as const;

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
    ...RETRY_ONCE,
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
    ...RETRY_ONCE,
    queryFn: ({ signal }) =>
      scopedRepoApi<BlocksPayload>(scope, repoPath, `/blocks?${blocksParams(rev, path)}`, {
        signal,
      }),
  });

/** Arrivals this close together are one. */
const ARRIVALS_WAIT_MS = 100;

/**
 * Counts the PR's blocks landing in the cache, several at a time and never while the reader scrolls
 * or drags, so a folder can re-read its off-screen estimates.
 */
export const useBlocksArrivals = (pr: PrLocated | null): number => {
  const client = useQueryClient();
  const [arrivals, setArrivals] = useState(0);
  const key = pr ? prKey(pr) : null;
  useEffect(() => {
    if (key === null) return undefined;
    const filter = { queryKey: blocksPrefix(key) };
    let stopWaiting: (() => void) | null = null;
    const tell = (): void => {
      if (isGestureActive()) {
        stopWaiting = onGestureIdle(tell);
        return;
      }
      stopWaiting = null;
      setArrivals((count) => count + 1);
    };
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (
        stopWaiting !== null ||
        event.type !== "updated" ||
        event.action.type !== "success" ||
        !matchQuery(filter, event.query)
      )
        return;
      const timer = setTimeout(tell, ARRIVALS_WAIT_MS);
      stopWaiting = () => clearTimeout(timer);
    });
    return () => {
      unsubscribe();
      stopWaiting?.();
    };
  }, [client, key]);
  return arrivals;
};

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
