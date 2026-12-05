// Every per-PR file and directory the server keeps, built from the PR's ref. The names come
// from the storage stem (`src/providers/github/prKeys.ts`); the state directory's files are
// placed by host, and the files whose directory a caller injects (the outbox store, the
// session cache, the merge-op root) are placed in the directory given.

import { join } from "node:path";

import { storageRoot } from "./hostStorage.ts";
import {
  STORAGE_STEM_SOURCE,
  storageStem,
  storageStemAsGiven,
  storageStemOfKey,
  storageStemOfSlug,
  type PrKeyRef,
} from "./providers/github/prKeys.ts";

/** A PR's review state, the file `listSessions` scans for. */
export const STATE_SUFFIX = ".json";
/** A PR's ownership lock (`prLock.ts`), next to its state file. */
export const LOCK_SUFFIX = ".lock";
/** Who owns the PR now (`prOwners.ts`): read by a process the lock refused. */
export const OWNER_SUFFIX = ".owner.json";
/** A PR's owed Viewed sync (`viewedSync.ts`). */
export const VIEWED_SUFFIX = ".viewed.json";
/** A PR's queued comments (`outbox.ts`). */
export const OUTBOX_SUFFIX = ".outbox.json";

const inState = (host: string, stem: string, suffix: string): string =>
  join(storageRoot("state", host), `${stem}${suffix}`);

/** `<state>/<host>/owner__repo__N.json`, from the PR's `owner/repo` slug. */
export const stateFile = (host: string, slug: string, number: number): string =>
  inState(host, storageStemOfSlug(slug, number), STATE_SUFFIX);

/** `<state>/<host>/owner__repo__N.lock`. */
export const lockFile = (host: string, slug: string, number: number): string =>
  inState(host, storageStemOfSlug(slug, number), LOCK_SUFFIX);

/** `<state>/<host>/owner__repo__N.owner.json`. */
export const ownerFile = (host: string, slug: string, number: number): string =>
  inState(host, storageStemOfSlug(slug, number), OWNER_SUFFIX);

/**
 * `<state>/<host>/owner__repo__N.viewed.json`, named from the PR's legacy key as the key is
 * spelled (`storageStemOfKey`).
 */
export const viewedFile = (host: string, key: string): string =>
  inState(host, storageStemOfKey(key), VIEWED_SUFFIX);

/** `<dir>/owner__repo__N.outbox.json`, from the PR's `owner/repo` slug. */
export const outboxFile = (dir: string, slug: string, number: number): string =>
  join(dir, `${storageStemOfSlug(slug, number)}${OUTBOX_SUFFIX}`);

/** `<root>/Owner__Repo__N`: the merge-op directory keeps the ref's spelling. */
export const mergeOpDir = (root: string, ref: PrKeyRef): string =>
  join(root, storageStemAsGiven(ref));

/** `<sessions>/owner__repo__N.json`: the PR's shared session cache file. */
export const sharedSessionFile = (sessionsDir: string, ref: PrKeyRef): string =>
  join(sessionsDir, `${storageStem(ref)}.json`);

/** `owner__repo__N.viewer.`: the prefix every viewer session cache file of the PR shares. */
const viewerSessionPrefix = (ref: PrKeyRef): string => `${storageStem(ref)}.viewer.`;

/** A viewer file name's part after its prefix: a base64url id and `.json`. */
const VIEWER_FILE_ID = /^[A-Za-z0-9_-]+\.json$/;

/**
 * Whether `name` is one of the PR's viewer session cache files, whoever it belongs to. The id
 * must be base64url, so the files of a repo whose name continues the prefix
 * (`<repo>__<n>.viewer.x__2.viewer.<id>.json`) are not this PR's.
 */
export const isViewerSessionFileOf = (ref: PrKeyRef, name: string): boolean => {
  const prefix = viewerSessionPrefix(ref);
  return name.startsWith(prefix) && VIEWER_FILE_ID.test(name.slice(prefix.length));
};

/**
 * `<sessions>/owner__repo__N.viewer.<id>.json`, where `<id>` is the userId as base64url
 * without padding (node ids contain `=`; the encoding keeps distinct ids distinct and the
 * name one path segment).
 */
export const viewerSessionFile = (sessionsDir: string, ref: PrKeyRef, userId: string): string =>
  join(
    sessionsDir,
    `${viewerSessionPrefix(ref)}${Buffer.from(userId, "utf8").toString("base64url")}.json`,
  );

const STATE_FILE = new RegExp(`^${STORAGE_STEM_SOURCE}\\.json$`);

/**
 * Whether `name` is a state file's name. The state directory is shared (outboxes, owed
 * records, locks and settings live there too), so scans filter positively on this.
 */
export const isStateFileName = (name: string): boolean => STATE_FILE.test(name);

/** The state and lock files of the PR whose owed-Viewed record is `dir/name`; null otherwise. */
export const siblingsOfViewedFile = (
  dir: string,
  name: string,
): { state: string; lock: string } | null => {
  if (!name.endsWith(VIEWED_SUFFIX)) return null;
  const base = join(dir, name.slice(0, -VIEWED_SUFFIX.length));
  return { state: `${base}${STATE_SUFFIX}`, lock: `${base}${LOCK_SUFFIX}` };
};
