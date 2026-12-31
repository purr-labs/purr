import { useEffect, useState } from "react";
import { matchQuery, useQueryClient, type DefaultError } from "@tanstack/react-query";
import type { BlocksPayload, PrLocated } from "@purr/api-types";
import { prApiPath } from "@purr/api-types";
import { api } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { blocksDisabledKey, blocksKey, blocksPrefix, prKey, repoBlocksKey } from "./keys.ts";
import { highlightQuery } from "./highlight.ts";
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

interface BlobSide {
  blob: string;
  rev: string;
  path: string;
}

/**
 * Whether `side`'s blocks are still to be asked for ahead of the pane: its highlighting is in, as
 * the pane waits for too, and the cache has no answer, no request and no failure. One that failed
 * is left to a pane that needs it, as asking can cost the server a worker each time.
 */
export const lacksBlocks = (pr: PrLocated, side: BlobSide): boolean => {
  const { blob, rev, path } = side;
  const highlighted = queryClient.getQueryData(highlightQuery(pr, blob, rev, path).queryKey);
  if (!highlighted?.lines) return false;
  const state = queryClient.getQueryState(blocksQuery(pr, blob, rev, path).queryKey);
  return (
    state?.data === undefined && state?.status !== "error" && state?.fetchStatus !== "fetching"
  );
};

/** The browser keeps few connections to one server: most are left for what the reader asks for. */
const PREFETCHES_AT_ONCE = 2;

/** Fetches the blocks the cache lacks, a few at a time, starting no more once `signal` aborts. */
export const prefetchBlocks = async (
  pr: PrLocated,
  sides: readonly BlobSide[],
  signal: AbortSignal,
): Promise<void> => {
  const left = sides.values();
  const fetchInTurn = async (): Promise<void> => {
    for (const side of left) {
      if (signal.aborted) return;
      if (!lacksBlocks(pr, side)) continue;
      // Never rejects: a side that fails leaves the others.
      await queryClient.prefetchQuery(blocksQuery(pr, side.blob, side.rev, side.path));
    }
  };
  await Promise.all(Array.from({ length: PREFETCHES_AT_ONCE }, fetchInTurn));
};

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
