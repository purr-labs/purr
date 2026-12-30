import { prApiPath } from "@purr/api-types";
import type { PrLocated, SameEditsPayload } from "@purr/api-types";
import type { DefaultError } from "@tanstack/react-query";
import type { MarkedEdit } from "../lib/sameEdits.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { sameEditsKey } from "./keys.ts";
import { snapshotApi } from "./snapshot.ts";

/**
 * Where else the change does what it does in the lines just marked. Only places not reviewed yet
 * are in the answer, so every review write invalidates it (`reviewWriteLanded`).
 */
export const sameEditsQuery = (
  pr: PrLocated,
  { snapshotId, scope, path, lines, mode }: MarkedEdit,
): QueryDef<SameEditsPayload, DefaultError, ReturnType<typeof sameEditsKey>> => {
  const ranges =
    lines?.map(({ side, start, end }) => `${side}:${String(start)}-${String(end)}`).join(",") ??
    null;
  return defineQuery({
    class: "resolution",
    account: "local",
    route: "GET same-edits",
    snapshotId,
    queryKey: sameEditsKey(pr, snapshotId, scope, path, ranges, mode),
    queryFn: ({ signal }): Promise<SameEditsPayload> => {
      const params = new URLSearchParams({ path });
      if (scope !== "head") params.set("scope", scope);
      if (ranges !== null) params.set("lines", ranges);
      if (mode === "hidden") params.set("ws", "hide");
      return snapshotApi<SameEditsPayload>(
        pr,
        `${prApiPath(pr)}/same-edits?${params}`,
        snapshotId,
        { signal },
      );
    },
  });
};
