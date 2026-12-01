import { prApiPath } from "@purr/api-types";
import type { DefaultError } from "@tanstack/react-query";
import type { PrRefPayload } from "@purr/api-types";
import { defineQuery, type QueryDef } from "./define.ts";
import { rawKey } from "./keys.ts";
import { snapshotApiBytes } from "./snapshot.ts";

export const MAX_RAW_BYTES = 5 * 1024 * 1024;

export const rawUrl = (pr: PrRefPayload, path: string, rev: string): string =>
  `${prApiPath(pr)}/raw?path=${encodeURIComponent(path)}&rev=${encodeURIComponent(rev)}`;

export const rawQuery = (
  pr: PrRefPayload,
  snapshotId: string,
  path: string,
  rev: string,
): QueryDef<Uint8Array, DefaultError, ReturnType<typeof rawKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET raw",
    snapshotId,
    queryKey: rawKey(pr, snapshotId, path, rev),
    staleTime: 0,
    gcTime: 0,
    queryFn: () =>
      snapshotApiBytes(pr, rawUrl(pr, path, rev), snapshotId, undefined, MAX_RAW_BYTES),
  });
