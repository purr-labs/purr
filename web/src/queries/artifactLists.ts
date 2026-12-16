import type { PrLocated } from "@purr/api-types";
import { queryClient } from "../queryClient.ts";
import { artifactsPrefix, keyArea } from "./keys.ts";

/**
 * Marks the PR's two artifact lists stale (the newest list and every scope's), and only them: a
 * version's content never changes under its fingerprint, and a re-read of it here would loop
 * (version gone, lists stale, content read again, version gone). Content is re-read only when
 * the PR's binding moves (`adoptActing` marks every GitHub answer of the PR stale). Its own
 * module, so the session read can call it without importing the artifact queries, which read
 * the session.
 */
export const invalidateArtifactLists = (ref: PrLocated): Promise<void> =>
  queryClient.invalidateQueries({
    queryKey: artifactsPrefix(ref),
    predicate: (query) => keyArea(query.queryKey) === "artifacts",
  });
