import { prApiPath } from "@purr/api-types";
import type { DefaultError } from "@tanstack/react-query";
import type { PrLocated, RemovalItem, RemovedTextPayload } from "@purr/api-types";
import { defineQuery, type QueryDef } from "./define.ts";
import { removedTextKey } from "./keys.ts";
import { snapshotApi } from "./snapshot.ts";

/** What a removed item said. An item keeps its id when lines join it, so its version is named too. */
export const removedTextQuery = (
  pr: PrLocated,
  snapshotId: string,
  { id, version }: Pick<RemovalItem, "id" | "version">,
): QueryDef<RemovedTextPayload, DefaultError, ReturnType<typeof removedTextKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET removed-text",
    snapshotId,
    queryKey: removedTextKey(pr, snapshotId, id, version),
    staleTime: 5 * 60_000,
    queryFn: () =>
      snapshotApi<RemovedTextPayload>(
        pr,
        `${prApiPath(pr)}/removed-text?${new URLSearchParams({ item: id, version })}`,
        snapshotId,
      ),
  });
