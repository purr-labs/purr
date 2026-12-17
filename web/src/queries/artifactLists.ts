import type { PrLocated } from "@purr/api-types";
import type { Query } from "@tanstack/react-query";
import { queryClient } from "../queryClient.ts";
import { artifactsPrefix, keyArea } from "./keys.ts";

/**
 * Marks the PR's two artifact lists stale (the newest list and every scope's), and only them: a
 * version's content never changes under its fingerprint, and a re-read of it here would loop
 * (version gone, lists stale, content read again, version gone). Content is re-read only when
 * the PR's binding moves (`adoptActing` marks every GitHub answer of the PR stale). Its own
 * module, so the session read can call it without importing the artifact queries, which read
 * the session.
 *
 * A read already running is cancelled first (TanStack's `cancelQueries` then
 * `invalidateQueries`): invalidation's own `cancelRefetch` cancels it only when the list has data,
 * and otherwise reuses it, so a first read started before the change would answer for the old
 * state and clear the invalidation. Cancelling reverts the list to its last answer, if any. The
 * cancel takes effect within the call (its promise only reports the old read settling), so it is
 * not awaited: callers still see the lists marked stale at once.
 */
export const invalidateArtifactLists = (ref: PrLocated): Promise<void> => {
  const filters = {
    queryKey: artifactsPrefix(ref),
    predicate: (query: Query) => keyArea(query.queryKey) === "artifacts",
  };
  void queryClient.cancelQueries(filters);
  return queryClient.invalidateQueries(filters);
};
