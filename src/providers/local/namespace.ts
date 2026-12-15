// Where a local provider's changes keep their files: one namespace beside GitHub's storage,
// never inside it. State lives under `<stateDir>/@providers`, caches and repositories under
// `<cacheDir>/@providers`, so GitHub's cache scanner (which starts at `<cacheDir>/repos`) and
// every per-host root never see them, and no GitHub host name (which always holds a dot or is
// a bare name without `@`) can collide with them.
//
// A change's caches and repository are keyed by the state directory that owns it
// (`localStateKey`): its numbers are that state directory's own, so two purrs sharing a cache
// directory with their own state never read, write or remove each other's.
//
// Paths answered here are canonical: the roots are resolved through `realpath`, and everything
// below them is built from validated plain names. The git launcher classifies a directory as
// local by comparing canonical paths against these roots, so a symlink alias into a namespace
// is local once its owner canonicalizes it, and `@providers-backup` is not inside `@providers`.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { canonicalPath } from "../../canonicalPath.ts";

import { cacheDir, stateDir, type StorageKind } from "../../hostStorage.ts";
import { isLocalChangeName, isLocalChangeNumber, isLocalProviderName } from "../localLocator.ts";

/** The namespace directory's name, under the state and cache roots. */
export const PROVIDERS_DIR = "@providers";

/**
 * `kind`'s namespace root as configured, before canonicalization: joined as a string, so a
 * `..` in the configured directory is resolved the way the OS resolves it, never lexically.
 */
const configuredRoot = (kind: StorageKind): string =>
  `${kind === "state" ? stateDir() : cacheDir()}${sep}${PROVIDERS_DIR}`;

/**
 * Each configured root's canonical form, by configured path (a relative one with the working
 * directory it starts at): computed once, so classifying a
 * git launch does no filesystem lookup. `ensureLocalProvidersRoot` refreshes an entry when it
 * creates the root. A root another process creates later canonicalizes to the same path, as
 * no ancestor of a configured state or cache directory changes under a running purr.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- index: each configured namespace root's realpath, so the git launcher classifies without a filesystem lookup
const canonicalRoots = new Map<string, string>();

/** The memo's key for a configured root: a relative one with the working directory it starts at. */
const rootKey = (configured: string): string =>
  isAbsolute(configured) ? configured : `${process.cwd()}\0${configured}`;

const canonicalRoot = (kind: StorageKind): string => {
  const configured = configuredRoot(kind);
  const key = rootKey(configured);
  let canonical = canonicalRoots.get(key);
  if (canonical === undefined) {
    canonical = canonicalPath(configured);
    canonicalRoots.set(key, canonical);
  }
  return canonical;
};

/** The canonical namespace root for `kind`: `<stateDir>/@providers` or `<cacheDir>/@providers`. */
export const localProvidersRoot = (kind: StorageKind): string => canonicalRoot(kind);

/** Creates `kind`'s namespace root when missing and answers its canonical path. */
export const ensureLocalProvidersRoot = (kind: StorageKind): string => {
  const configured = configuredRoot(kind);
  mkdirSync(configured, { recursive: true });
  const canonical = canonicalPath(configured);
  canonicalRoots.set(rootKey(configured), canonical);
  return canonical;
};

/** Throws unless `provider` and `name` are a local provider's path-safe names, as locators spell them. */
const validateNames = (provider: string, name: string): void => {
  if (!isLocalProviderName(provider)) {
    throw new Error(`invalid local provider name: ${JSON.stringify(provider)}`);
  }
  if (!isLocalChangeName(name)) {
    throw new Error(`invalid local change name: ${JSON.stringify(name)}`);
  }
};

/** Throws unless `provider`, `name` and `number` are a local change's path-safe address. */
const validateAddress = (provider: string, name: string, number: number): void => {
  validateNames(provider, name);
  if (!isLocalChangeNumber(number)) {
    throw new Error(`invalid local change number: ${String(number)}`);
  }
};

/**
 * The directory under the cache root's namespace that this state directory's changes keep their
 * caches and repositories in: a digest of its canonical namespace root, a fixed-length hex name
 * (providers sit one level below it).
 */
const localStateKey = (): string =>
  createHash("sha256").update(canonicalRoot("state")).digest("hex").slice(0, 16);

/** This state directory's changes' root under a cache root's namespace root (`providersRoot`). */
const ownedCachesRoot = (providersRoot: string): string => join(providersRoot, localStateKey());

/**
 * Everything change `number` of `provider`'s `name` keeps under the cache root, canonical: its
 * caches and its repository (`localChangeDir`'s cache and repos), and nothing else.
 */
export const localChangeCachesDir = (provider: string, name: string, number: number): string => {
  validateAddress(provider, name, number);
  return join(ownedCachesRoot(canonicalRoot("cache")), provider, name, String(number));
};

/**
 * Change `number` of `provider`'s `name`: its directory of `kind`, canonical.
 * - state: `<stateDir>/@providers/<provider>/<name>/<number>`
 * - cache: `<cacheDir>/@providers/<localStateKey>/<provider>/<name>/<number>/cache`
 * - repos: `<cacheDir>/@providers/<localStateKey>/<provider>/<name>/<number>/repos`
 * Throws on a provider, name or number outside their grammars (`github` is reserved).
 */
export const localChangeDir = (
  kind: StorageKind,
  provider: string,
  name: string,
  number: number,
): string => {
  validateAddress(provider, name, number);
  return kind === "state"
    ? join(localNameDir(provider, name), String(number))
    : join(localChangeCachesDir(provider, name, number), kind);
};

/**
 * The cache directory (`localChangeDir("cache", …)`) of every change this state directory owns
 * under cache root `cacheRoot`, read with `list` (a directory's subdirectories, none when it
 * cannot be read): another state directory's, sharing the cache root, are never among them.
 */
export const ownedChangeCacheDirs = (
  cacheRoot: string,
  list: (dir: string) => readonly string[],
): string[] =>
  list(canonicalPath(ownedCachesRoot(join(cacheRoot, PROVIDERS_DIR))))
    .flatMap(list)
    .flatMap(list)
    .map((change) => join(change, "cache"));

/** `localChangeDir`, created when missing (its root canonicalized first). */
export const ensureLocalChangeDir = (
  kind: StorageKind,
  provider: string,
  name: string,
  number: number,
): string => {
  validateAddress(provider, name, number);
  ensureLocalProvidersRoot(kind);
  const dir = localChangeDir(kind, provider, name, number);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** Change `number`'s own files in its state directory, beside its provider's state. */
export interface LocalChangeFiles {
  /** The change's state directory (`localChangeDir("state", …)`). */
  readonly dir: string;
  /** purr's review state for the change. */
  readonly state: string;
  /** The ownership lock (`prLock.ts`). */
  readonly lock: string;
  /** Who owns the change now (`prOwners.ts`). */
  readonly owner: string;
  /** The provider's durable state (`local/state.ts`). */
  readonly provider: string;
}

/** A change's files in state directory `dir`, wherever that directory sits. */
export const localChangeFilesIn = (dir: string): LocalChangeFiles => ({
  dir,
  state: join(dir, "review.json"),
  lock: join(dir, "lock"),
  owner: join(dir, "owner.json"),
  provider: join(dir, "provider.json"),
});

/** Change `number` of `provider`'s `name`: its files, in its state directory. */
export const localChangeFiles = (
  provider: string,
  name: string,
  number: number,
): LocalChangeFiles => localChangeFilesIn(localChangeDir("state", provider, name, number));

/**
 * Where `provider`'s changes of `name` keep their state, canonical: each change's numbered
 * directory, the origin they share (`localOriginDir`), and changes being published.
 */
export const localNameDir = (provider: string, name: string): string => {
  validateNames(provider, name);
  return join(canonicalRoot("state"), provider, name);
};

/**
 * The numbers of `provider`'s changes of `name` that have a state directory, ascending: each one
 * opened or stored, whether or not its provider stored state there.
 */
export const localChangeDirNumbers = (provider: string, name: string): number[] => {
  const dir = localNameDir(provider, name);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => /^[1-9]\d*$/.test(entry))
    .map(Number)
    .filter((number) => isLocalChangeNumber(number))
    .toSorted((a, b) => a - b);
};

/**
 * The numbers of `provider`'s changes of `name` that have stored state, ascending: each one
 * whose own directory holds the provider's state file. None stored: none.
 */
export const localChangeNumbers = (provider: string, name: string): number[] =>
  localChangeDirNumbers(provider, name).filter((number) =>
    existsSync(localChangeFiles(provider, name, number).provider),
  );

/**
 * `provider`'s source repository for `name`, the one repository its changes of that name
 * fetch from: `<stateDir>/@providers/<provider>/<name>/origin`, canonical. Never a change's
 * own directory, whose last component is its number.
 */
export const localOriginDir = (provider: string, name: string): string =>
  join(localNameDir(provider, name), "origin");

/**
 * Where change `number` keeps its refs in the origin its provider's name shares:
 * `refs/purr/changes/<number>/`. A change's provider state moves no ref outside it.
 */
export const localChangeRefPrefix = (number: number): string => {
  if (!isLocalChangeNumber(number)) {
    throw new Error(`invalid local change number: ${String(number)}`);
  }
  return `refs/purr/changes/${String(number)}/`;
};

/**
 * Throws unless the namespace `path` leads where it says: a link planted on the way would take
 * whatever uses it (git, a cache read or write) somewhere else.
 */
export const requireCanonical = (path: string): void => {
  if (canonicalPath(path) !== path) {
    throw new Error(`${path} does not lead where expected — refusing to use it`);
  }
};

/** Whether `path` is `root` or lies below it, compared at a path-component boundary. */
const within = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};

/**
 * Whether the canonical `path` lies inside a local provider namespace (state or cache). A
 * string comparison against the canonical roots: the caller canonicalizes `path` where it
 * selected the directory, never here.
 */
export const isInsideLocalNamespace = (path: string): boolean =>
  within(canonicalRoot("state"), path) || within(canonicalRoot("cache"), path);
