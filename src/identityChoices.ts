// Remembered identity choices (spec §7): which identity acts for a repo, or for every repo
// under an owner, as the user answered. One file per host in the state directory:
//
//   { "version": 1, "repos": { "owner/repo": "<userId>" }, "owners": { "owner": "<userId>" } }
//
// Keys are lowercase (GitHub names are case-insensitive). Only explicit answers write it.
// Entries for identities no longer stored are kept; the caller ignores them.

import type { RememberScope } from "@purr/api-types";
import { createJsonFileStore, type JsonFileRead, type JsonFileSystem } from "./jsonFileStore.ts";

export const IDENTITY_CHOICES_FILE = "identity-choices.json";

/** The file version this purr reads and writes. */
const VERSION = 1;

export interface RememberedChoice {
  scope: RememberScope;
  userId: string;
}

export interface IdentityChoices {
  /** The choice for owner/repo: the repo's entry, else the owner's; null when none. Case-insensitive. */
  lookup(owner: string, repo: string): RememberedChoice | null;
  /**
   * Writes one entry; only explicit answers call this. Refused (returns false) for a newer
   * file version, or a file that could not be read, so neither is ever overwritten.
   */
  remember(owner: string, repo: string, scope: RememberScope, userId: string): boolean;
  /** Removes the entry lookup would answer; returns it, or null (also when refused as above). */
  forget(owner: string, repo: string): RememberedChoice | null;
}

/** The decoded file. `version` above `VERSION`: a newer purr's file, read as no entries. */
interface Choices {
  version: number;
  repos: Record<string, string>;
  owners: Record<string, string>;
}

const emptyChoices = (): Choices => ({ version: VERSION, repos: {}, owners: {} });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** String entries only, keys lowercased. */
const entriesOf = (value: unknown): Record<string, string> =>
  isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).flatMap(([key, userId]) =>
          typeof userId === "string" ? [[key.toLowerCase(), userId]] : [],
        ),
      )
    : {};

/** Any shape decodes: a wrong one to no entries, a newer version to no entries that keep it. */
const decodeChoices = (raw: unknown): Choices => {
  if (!isRecord(raw)) return emptyChoices();
  if (typeof raw.version === "number" && raw.version > VERSION) {
    return { version: raw.version, repos: {}, owners: {} };
  }
  if (raw.version !== VERSION) return emptyChoices();
  return { version: VERSION, repos: entriesOf(raw.repos), owners: entriesOf(raw.owners) };
};

const repoKey = (owner: string, repo: string): string => `${owner}/${repo}`.toLowerCase();
const ownerKey = (owner: string): string => owner.toLowerCase();

/** An own entry only: an owner named `constructor` must not find Object's. */
const entry = (entries: Record<string, string>, key: string): string | null =>
  Object.hasOwn(entries, key) ? (entries[key] ?? null) : null;

const without = (entries: Record<string, string>, key: string): Record<string, string> =>
  Object.fromEntries(Object.entries(entries).filter(([k]) => k !== key));

/** The choices over a store of the decoded file: one rule for the file and memory alike. */
const choicesOver = (store: {
  read(): JsonFileRead<Choices>;
  set(data: Choices): void;
}): IdentityChoices => {
  /** The current entries when a write may replace the file; null when it must not. */
  const writable = (): Choices | null => {
    const current = store.read();
    if (current.kind === "unreadable" || current.data.version > VERSION) return null;
    return current.data;
  };

  const lookupIn = (data: Choices, owner: string, repo: string): RememberedChoice | null => {
    const byRepo = entry(data.repos, repoKey(owner, repo));
    if (byRepo !== null) return { scope: "repo", userId: byRepo };
    const byOwner = entry(data.owners, ownerKey(owner));
    return byOwner === null ? null : { scope: "owner", userId: byOwner };
  };

  return {
    lookup: (owner, repo) => lookupIn(store.read().data, owner, repo),
    remember(owner, repo, scope, userId) {
      // Read and write in one synchronous turn; across processes the last writer wins.
      const data = writable();
      if (data === null) return false;
      store.set(
        scope === "repo"
          ? { ...data, repos: { ...data.repos, [repoKey(owner, repo)]: userId } }
          : { ...data, owners: { ...data.owners, [ownerKey(owner)]: userId } },
      );
      return true;
    },
    forget(owner, repo) {
      const data = writable();
      if (data === null) return null;
      const found = lookupIn(data, owner, repo);
      if (found === null) return null;
      store.set(
        found.scope === "repo"
          ? { ...data, repos: without(data.repos, repoKey(owner, repo)) }
          : { ...data, owners: without(data.owners, ownerKey(owner)) },
      );
      return found;
    },
  };
};

/**
 * The choices in the file at `path` (`IDENTITY_CHOICES_FILE` in the host's state directory).
 * `lookup` costs one stat while the file is unchanged. `parse` reads the file's text
 * (default `JSON.parse`); `fs` defaults to node's.
 */
export const fileIdentityChoices = (
  path: string,
  options?: { parse?: (text: string) => unknown; fs?: JsonFileSystem },
): IdentityChoices =>
  choicesOver(
    createJsonFileStore(path, {
      decode: decodeChoices,
      empty: emptyChoices,
      parse: options?.parse,
      fs: options?.fs,
    }),
  );

export const createInMemoryIdentityChoices = (): IdentityChoices => {
  let data = emptyChoices();
  return choicesOver({
    read: () => ({ kind: "ok", data: structuredClone(data) }),
    set: (next) => {
      data = structuredClone(next);
    },
  });
};
