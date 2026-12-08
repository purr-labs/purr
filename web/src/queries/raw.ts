import { prApiPath } from "@purr/api-types";
import type { DefaultError } from "@tanstack/react-query";
import type { PrLocated } from "@purr/api-types";
import { incarnationOfPr } from "../api.ts";
import { repoReadPath, type ReadScope } from "../lib/prRef.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { prKey, rawKey } from "./keys.ts";
import { snapshotApiBytes } from "./snapshot.ts";

export const MAX_RAW_BYTES = 5 * 1024 * 1024;

/**
 * A raw read's query. `incarnation` is the binding the bytes are asked for under: the server
 * refuses them once that binding has ended, so an image URL built as one identity is never
 * served as another. Null names none: a change no account serves, or a global read.
 */
const rawQueryString = (path: string, rev: string, incarnation: string | null): string =>
  `path=${encodeURIComponent(path)}&rev=${encodeURIComponent(rev)}${
    incarnation === null ? "" : `&incarnation=${encodeURIComponent(incarnation)}`
  }`;

/** A file's bytes at `rev`, through the PR's own raw route. */
export const rawUrl = (
  pr: PrLocated,
  path: string,
  rev: string,
  incarnation: string | null,
): string => `${prApiPath(pr)}/raw?${rawQueryString(path, rev, incarnation)}`;

/** A file's bytes at `rev` in `repoPath`, read under `scope` (`repoReadPath`). */
export const repoRawUrl = (
  scope: ReadScope,
  repoPath: string,
  path: string,
  rev: string,
  incarnation: string | null,
): string =>
  `${repoReadPath(scope, repoPath)}/raw?${rawQueryString(path, rev, scope.kind === "pr" ? incarnation : null)}`;

export const rawQuery = (
  pr: PrLocated,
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
      snapshotApiBytes(
        pr,
        rawUrl(pr, path, rev, incarnationOfPr(prKey(pr))),
        snapshotId,
        undefined,
        MAX_RAW_BYTES,
      ),
  });
