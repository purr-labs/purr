import { prApiPath } from "@purr/api-types";
import type { DefaultError } from "@tanstack/react-query";
import type { PrLocated } from "@purr/api-types";
import { incarnationOfPr } from "../api.ts";
import { prReadScope, repoReadPath, type PrTab, type ReadScope } from "../lib/prRef.ts";
import { needsAccountOfRef } from "./acting.ts";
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

/**
 * An image's bytes in `pr`'s file at `rev`. A change no account serves (`noAccount`, a local
 * change) has no PR raw route: its files are read through its own repository's read, with no
 * incarnation. Null while that repository is not known.
 */
export const changeRawUrl = (
  pr: PrTab,
  noAccount: boolean,
  path: string,
  rev: string,
  incarnation: string | null,
): string | null => {
  if (!noAccount) return rawUrl(pr, path, rev, incarnation);
  return pr.repoPath === undefined
    ? null
    : repoRawUrl(prReadScope(pr), pr.repoPath, path, rev, null);
};

/** A file's bytes at `rev` in the change's own snapshot, by the route that serves the change. */
export const rawQuery = (
  pr: PrTab,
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
    queryFn: () => {
      const url = changeRawUrl(
        pr,
        needsAccountOfRef(pr) === false,
        path,
        rev,
        incarnationOfPr(prKey(pr)),
      );
      if (url === null) throw new Error("the change's repository is not known yet");
      return snapshotApiBytes(pr, url, snapshotId, undefined, MAX_RAW_BYTES);
    },
  });
