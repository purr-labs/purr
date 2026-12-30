import { prApiPath } from "@purr/api-types";
import type { SameEditsPayload } from "@purr/api-types";
import type { DefaultError } from "@tanstack/react-query";
import type { MarkedEdit } from "../lib/sameEdits.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { sameEditsKey } from "./keys.ts";
import { snapshotApi } from "./snapshot.ts";

/**
 * Where else the change does what it does in the lines just marked, as of `revision` of the
 * review: only places not reviewed yet are in the answer. It is never read again, as what is
 * offered must not change under the reader's hand; the next revision is another query.
 */
export const sameEditsQuery = (
  { prKey: locator, snapshotId, resolution, scope, path, lines, mode }: MarkedEdit,
  revision: number,
): QueryDef<SameEditsPayload, DefaultError, ReturnType<typeof sameEditsKey>> => {
  const pr = { locator };
  const ranges =
    lines?.map(({ side, start, end }) => `${side}:${String(start)}-${String(end)}`).join(",") ??
    null;
  return defineQuery({
    class: "resolution",
    account: "local",
    route: "GET same-edits",
    snapshotId,
    queryKey: sameEditsKey(pr, snapshotId, scope, path, ranges, mode, resolution, revision),
    staleTime: "static",
    gcTime: 0,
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
