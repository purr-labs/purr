// The one-time import of the v1 ui-state file into v2.
//
// v1 keyed every PR by its legacy key (`owner/repo#n`) and every identity by its bare user
// id, neither of which names a host. v2 keys PRs by locator and identities by identity key,
// so each v1 key needs a host, and the host must come from evidence on disk: the host the
// importing process serves proves nothing about a tab opened by another instance. What has
// no evidence (or contradicting evidence) is left out of v2; v1 is never rewritten, so it
// stays there for a downgrade.
//
// `translateUiState` is pure over the parsed v1 state, an evidence reader and a clock;
// `fsImportEvidence` is the reader over the state directory. src/uiState.ts reads v1,
// publishes the result once and owns everything after.
//
// Every file and directory the import reads goes through one reader (`importInput`): a
// missing one is evidence of absence, and any other failure (EACCES, EIO, …) is no evidence at
// all, so it throws `ImportInputUnreadable` and the import is not published until it reads.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { isValidHost, normalizeHost } from "./account/hostProfile.ts";
import { stateDir } from "./hostStorage.ts";
import { accountSettingsPath, settingsFrom } from "./account/settings.ts";
import { isStateFileName, stateFile } from "./prFiles.ts";
import { identityKey } from "./providers/github/identityKeys.ts";
import { legacyKey, locator, refFromLegacyKey, stackKey } from "./providers/github/prKeys.ts";

/** The host whose state root is the state directory itself. */
const DEFAULT_HOST = "github.com";

/** One bucket of UI state: opaque JSON values keyed by the client's schema names. */
type Bucket = Record<string, unknown>;

/** The store's on-disk shape, v1 or v2: only the keys inside differ. */
export interface UiStateShape {
  version: number;
  global: Bucket;
  prs: Record<string, Bucket>;
  sessions: Record<string, Bucket>;
  touched: Record<string, number>;
  sessionTouched: Record<string, number>;
}

/** What the import may learn from disk to give a v1 key its host. */
export interface ImportEvidence {
  /** Normalized hosts other than github.com that hold state in this install. */
  otherHosts: () => readonly string[];
  /** Whether `host` holds a review state file for the PR. */
  hasStateFile: (host: string, slug: string, number: number) => boolean;
  /** The user ids `host`'s settings.json stores identities for. */
  storedUserIds: (host: string) => ReadonlySet<string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The draft key prefix whose suffix is a user id (one review body per identity). */
const REVIEW_BODY_DRAFT = "review-body|";

/** v1's collapsed stack key: `owner/repo/stack:N`. */
const LEGACY_STACK_KEY = /^([^/]+)\/([^/]+)\/stack:(\d+)$/;

interface Located {
  host: string;
  owner: string;
  repo: string;
  number: number;
  locator: string;
}

/**
 * The v2 state built from the (already adopted) v1 state. `now` stamps every PR bucket and
 * session v1 kept no clock for, so the first write after the import does not evict them as
 * the oldest.
 */
export const translateUiState = (
  v1: UiStateShape,
  evidence: ImportEvidence,
  now: number,
): UiStateShape => {
  const others = evidence.otherHosts();
  const hosts = [DEFAULT_HOST, ...others];
  const singleHost = others.length === 0;

  const located = new Map<string, Located | null>();
  /** The legacy key's PR with its host and locator, or null when it has no single host. */
  const locate = (key: string): Located | null => {
    const cached = located.get(key);
    if (cached !== undefined) return cached;
    const result = locateUncached(key);
    located.set(key, result);
    return result;
  };
  const locateUncached = (key: string): Located | null => {
    const ref = refFromLegacyKey(key);
    if (!ref) return null;
    const owner = ref.owner.toLowerCase();
    const repo = ref.repo.toLowerCase();
    const host = hostOf(owner, repo, ref.number);
    if (host === null) return null;
    const value = locator(host, { owner, repo, number: ref.number });
    return value === undefined ? null : { host, owner, repo, number: ref.number, locator: value };
  };
  const hostOf = (owner: string, repo: string, number: number): string | null => {
    if (singleHost) return DEFAULT_HOST;
    const holding = hosts.filter((host) => evidence.hasStateFile(host, `${owner}/${repo}`, number));
    return holding.length === 1 ? holding[0]! : null;
  };

  const userKey = (host: string, userId: unknown): string | undefined =>
    typeof userId === "string" ? identityKey(host, userId) : undefined;

  const prs: Record<string, Bucket> = {};
  const touched: Record<string, number> = {};
  for (const [key, bucket] of Object.entries(v1.prs)) {
    const pr = locate(key);
    if (!pr) continue;
    prs[pr.locator] = translatePrBucket(bucket, (userId) => userKey(pr.host, userId));
    touched[pr.locator] = v1.touched[key] ?? now;
  }

  const sessions: Record<string, Bucket> = {};
  const sessionTouched: Record<string, number> = {};
  for (const [instance, session] of Object.entries(v1.sessions)) {
    sessions[instance] = translateSession(session, {
      locate,
      userKey,
      singleHost,
    });
    sessionTouched[instance] = v1.sessionTouched[instance] ?? now;
  }

  return {
    version: 2,
    global: translateGlobal(v1.global, hosts, evidence),
    prs,
    sessions,
    touched,
    sessionTouched,
  };
};

/** `browseIdentities` as identity keys: each id on the one host whose settings store it. */
const translateGlobal = (
  global: Bucket,
  hosts: readonly string[],
  evidence: ImportEvidence,
): Bucket => {
  const { browseIdentities, ...rest } = global;
  if (!Array.isArray(browseIdentities)) return global;
  const keys: string[] = [];
  for (const userId of browseIdentities) {
    if (typeof userId !== "string") continue;
    const holding = hosts.filter((host) => evidence.storedUserIds(host).has(userId));
    if (holding.length !== 1) continue;
    const key = identityKey(holding[0]!, userId);
    if (key !== undefined && !keys.includes(key)) keys.push(key);
  }
  return { ...rest, browseIdentities: keys };
};

/** A per-PR bucket with its identity ids qualified by the PR's host. */
const translatePrBucket = (
  bucket: Bucket,
  userKey: (userId: unknown) => string | undefined,
): Bucket => {
  const out: Bucket = { ...bucket };
  /**
   * The draft key with a review body's user id qualified; undefined when it can't be. A body
   * saved with no identity (`review-body|`) names none, so it stays as it is.
   */
  const draftKey = (key: string): string | undefined => {
    if (!key.startsWith(REVIEW_BODY_DRAFT) || key === REVIEW_BODY_DRAFT) return key;
    const qualified = userKey(key.slice(REVIEW_BODY_DRAFT.length));
    return qualified === undefined ? undefined : `${REVIEW_BODY_DRAFT}${qualified}`;
  };
  if (isRecord(bucket.drafts)) {
    const drafts: Bucket = {};
    for (const [key, value] of Object.entries(bucket.drafts)) {
      const next = draftKey(key);
      if (next !== undefined) drafts[next] = value;
    }
    out.drafts = drafts;
  }
  if (isRecord(bucket.draftMeta)) {
    const meta: Bucket = {};
    for (const [key, value] of Object.entries(bucket.draftMeta)) {
      const next = draftKey(key);
      if (next === undefined) continue;
      if (isRecord(value) && "owner" in value && value.owner !== null) {
        const owner = userKey(value.owner);
        if (owner === undefined) continue;
        meta[next] = { ...value, owner };
      } else {
        meta[next] = value;
      }
    }
    out.draftMeta = meta;
  }
  return out;
};

interface SessionContext {
  locate: (key: string) => Located | null;
  userKey: (host: string, userId: unknown) => string | undefined;
  singleHost: boolean;
}

/** A legacy key map translated key by key, dropping what has no locator. */
const rekeyed = (
  value: unknown,
  locate: (key: string) => Located | null,
  translate: (entry: unknown, pr: Located) => unknown,
): Bucket | undefined => {
  if (!isRecord(value)) return undefined;
  const out: Bucket = {};
  for (const [key, entry] of Object.entries(value)) {
    const pr = locate(key);
    if (!pr) continue;
    const next = translate(entry, pr);
    if (next !== undefined) out[pr.locator] = next;
  }
  return out;
};

/** The legacy keys of a list, as locators, dropping what has none. */
const locatorsOf = (value: unknown, locate: (key: string) => Located | null): unknown => {
  if (!Array.isArray(value)) return value;
  const out: string[] = [];
  for (const key of value) {
    if (typeof key !== "string") continue;
    const pr = locate(key);
    if (pr) out.push(pr.locator);
  }
  return out;
};

/** A tab's identity snapshot with its stack named by stack key and layer locators. */
const translateSnapshot = (snapshot: unknown, pr: Located): unknown => {
  if (!isRecord(snapshot) || !isRecord(snapshot.stack)) return snapshot;
  const { stack, ...rest } = snapshot;
  const repo = { owner: pr.owner, repo: pr.repo };
  const key = typeof stack.number === "number" ? stackKey(pr.host, repo, stack.number) : undefined;
  if (key === undefined || !Array.isArray(stack.layers)) return rest;
  const layers: unknown[] = [];
  for (const layer of stack.layers) {
    const at =
      isRecord(layer) && typeof layer.number === "number"
        ? locator(pr.host, { ...repo, number: layer.number })
        : undefined;
    if (at === undefined) return rest;
    layers.push({ ...layer, locator: at });
  }
  return { ...rest, stack: { ...stack, key, layers } };
};

/** One instance's session bucket in v2 terms. */
const translateSession = (session: Bucket, context: SessionContext): Bucket => {
  const { locate, userKey, singleHost } = context;
  const out: Bucket = { ...session };

  // Group membership by the legacy keys the groups were written with, through the same
  // `locate` as the tabs: the client keeps a group key only when an open tab carries that
  // exact locator, so both must fold to one spelling whatever casing each was stored in.
  if (Array.isArray(session.tabGroups)) {
    out.tabGroups = session.tabGroups.map((group: unknown) => {
      if (!isRecord(group)) return group;
      const next: Bucket = { ...group };
      if ("keys" in group) next.keys = locatorsOf(group.keys, locate);
      if ("excluded" in group) next.excluded = locatorsOf(group.excluded, locate);
      return next;
    });
  }

  const attributed: Located[] = [];
  if (Array.isArray(session.tabs)) {
    const tabs: Bucket[] = [];
    for (const tab of session.tabs) {
      if (!isRecord(tab)) continue;
      const { owner, repo, number } = tab;
      if (typeof owner !== "string" || typeof repo !== "string" || typeof number !== "number") {
        continue;
      }
      const pr = locate(legacyKey({ owner, repo, number }));
      if (!pr) continue;
      attributed.push(pr);
      // The repo as the tab stored it: shown as is; the locator alone names the PR.
      tabs.push({
        locator: pr.locator,
        repoPath: `${owner}/${repo}`,
        repoName: repo,
        repoOwner: owner,
        number,
      });
    }
    out.tabs = tabs;
  }

  if (typeof session.activeTab === "string") {
    const active = locate(session.activeTab);
    out.activeTab =
      active && attributed.some((pr) => pr.locator === active.locator) ? active.locator : null;
  } else if ("activeTab" in session && session.activeTab !== null) {
    out.activeTab = null;
  }

  const acting = rekeyed(session.tabActing, locate, (userId, pr) => userKey(pr.host, userId));
  if (acting !== undefined) out.tabActing = acting;

  const identities = rekeyed(session.tabIdentities, locate, translateSnapshot);
  if (identities !== undefined) out.tabIdentities = identities;

  if (Array.isArray(session.collapsedStackKeys)) {
    const keys: string[] = [];
    for (const legacy of session.collapsedStackKeys) {
      if (typeof legacy !== "string") continue;
      const match = LEGACY_STACK_KEY.exec(legacy);
      if (!match) continue;
      const owner = match[1]!.toLowerCase();
      const repo = match[2]!.toLowerCase();
      let host: string | null = null;
      if (singleHost) {
        host = DEFAULT_HOST;
      } else {
        const tabHosts = new Set(
          attributed.filter((pr) => pr.owner === owner && pr.repo === repo).map((pr) => pr.host),
        );
        host = tabHosts.size === 1 ? [...tabHosts][0]! : null;
      }
      if (host === null) continue;
      const key = stackKey(host, { owner, repo }, Number(match[3]));
      if (key !== undefined && !keys.includes(key)) keys.push(key);
    }
    out.collapsedStackKeys = keys;
  }

  return out;
};

/** An input of the import that exists but did not read: the import waits until it does. */
export class ImportInputUnreadable extends Error {
  readonly path: string;

  constructor(path: string, cause: unknown) {
    super(`${path} did not read (${cause instanceof Error ? cause.message : String(cause)})`, {
      cause,
    });
    this.path = path;
  }
}

const isMissing = (error: unknown): boolean =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

/**
 * The one reader of the import's inputs. Each returns undefined for a path that is not there,
 * and throws `ImportInputUnreadable` for one that is there but does not read.
 */
export const importInput = {
  text: (path: string): string | undefined => {
    try {
      return readFileSync(path, "utf8");
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw new ImportInputUnreadable(path, error);
    }
  },
  names: (dir: string): string[] | undefined => {
    try {
      return readdirSync(dir);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw new ImportInputUnreadable(dir, error);
    }
  },
  exists: (path: string): boolean => {
    try {
      return statSync(path, { throwIfNoEntry: false }) !== undefined;
    } catch (error) {
      if (isMissing(error)) return false;
      throw new ImportInputUnreadable(path, error);
    }
  },
  /** Whether `path` is a directory, through any symlink, as the server's storage paths see it. */
  isDirectory: (path: string): boolean => {
    try {
      return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
    } catch (error) {
      if (isMissing(error)) return false;
      throw new ImportInputUnreadable(path, error);
    }
  },
};

/**
 * The identity ids `host`'s account settings store, decoded as the account reads them
 * (`settingsFrom`); empty when the file is missing. A file that reads but is not settings JSON
 * stores no identity the import can match; one that cannot be read now stops the import
 * (`ImportInputUnreadable`).
 */
const readUserIds = (host: string): Set<string> => {
  const text = importInput.text(accountSettingsPath(host));
  if (text === undefined) return new Set();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return new Set();
  }
  return new Set((settingsFrom(parsed).identities ?? []).map((identity) => identity.userId));
};

/** Whether `host`'s state root `dir` is another host's: its settings or a PR state file in it. */
const holdsHostState = (host: string, dir: string): boolean =>
  importInput.exists(accountSettingsPath(host)) ||
  (importInput.names(dir) ?? []).some(isStateFileName);

/**
 * The evidence on disk: another host is a subdirectory of the state directory (a symlink to one
 * counts, as the server's storage paths follow it) named as a normalized host that holds that
 * host's settings or PR state; github.com's root is the
 * state directory itself.
 */
export const fsImportEvidence = (): ImportEvidence => {
  let others: string[] | undefined;
  const userIds = new Map<string, Set<string>>();
  return {
    otherHosts: () => {
      if (others !== undefined) return others;
      const root = stateDir();
      const found: string[] = [];
      // No state directory: a fresh install, one host.
      for (const name of importInput.names(root) ?? []) {
        if (!isValidHost(name) || normalizeHost(name) !== name || name === DEFAULT_HOST) {
          continue;
        }
        const dir = join(root, name);
        if (importInput.isDirectory(dir) && holdsHostState(name, dir)) found.push(name);
      }
      others = found;
      return others;
    },
    hasStateFile: (host, slug, number) => importInput.exists(stateFile(host, slug, number)),
    storedUserIds: (host) => {
      let ids = userIds.get(host);
      if (ids === undefined) {
        ids = readUserIds(host);
        userIds.set(host, ids);
      }
      return ids;
    },
  };
};
