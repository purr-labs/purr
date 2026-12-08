// Where a local provider's changes keep their files: one namespace beside GitHub's storage,
// never inside it. State lives under `<stateDir>/@providers`, caches and repositories under
// `<cacheDir>/@providers`, so GitHub's cache scanner (which starts at `<cacheDir>/repos`) and
// every per-host root never see them, and no GitHub host name (which always holds a dot or is
// a bare name without `@`) can collide with them.
//
// Paths answered here are canonical: the roots are resolved through `realpath`, and everything
// below them is built from validated plain names. The git launcher classifies a directory as
// local by comparing canonical paths against these roots, so a symlink alias into a namespace
// is local once its owner canonicalizes it, and `@providers-backup` is not inside `@providers`.

import { mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, sep } from "node:path";

import { cacheDir, stateDir, type StorageKind } from "../../hostStorage.ts";

/** The namespace directory's name, under the state and cache roots. */
export const PROVIDERS_DIR = "@providers";

const PROVIDER_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const CHANGE_NAME = /^[a-z0-9-]{1,64}$/;
const MAX_CHANGE_NUMBER = 999_999_999;

/**
 * `kind`'s namespace root as configured, before canonicalization: joined as a string, so a
 * `..` in the configured directory is resolved the way the OS resolves it, never lexically.
 */
const configuredRoot = (kind: StorageKind): string =>
  `${kind === "state" ? stateDir() : cacheDir()}${sep}${PROVIDERS_DIR}`;

/** A path's components, split on every separator the platform accepts. */
const componentsOf = (path: string): string[] => path.split(sep === "\\" ? /[\\/]/ : "/");

/**
 * `path` resolved the way the OS resolves it, every symlink followed: each component is taken
 * in turn from a canonical directory, so `link/..` is the parent of `link`'s target, not the
 * directory holding `link`. A relative `path` starts at `base` (the process's working
 * directory by default). Past the first component that does not exist, the rest is kept as
 * written: the canonical path it will have once created (the namespace creates its
 * directories from plain names, never symlinks).
 */
export const canonicalPath = (path: string, base?: string): string => {
  const root = isAbsolute(path) ? parse(path).root : "";
  let current = root === "" ? canonicalPath(base ?? process.cwd()) : root;
  let exists = true;
  for (const part of componentsOf(path.slice(root.length))) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      exists = true;
      continue;
    }
    const next = join(current, part);
    if (exists) {
      try {
        current = realpathSync(next);
        continue;
      } catch {
        exists = false;
      }
    }
    current = next;
  }
  return current;
};

/**
 * Each configured root's canonical form, by configured path (a relative one with the working
 * directory it starts at): computed once, so classifying a
 * git launch does no filesystem lookup. `ensureLocalProvidersRoot` refreshes an entry when it
 * creates the root. A root another process creates later canonicalizes to the same path, as
 * no ancestor of a configured state or cache directory changes under a running purr.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- memo: each configured namespace root's realpath, so the git launcher classifies without a filesystem lookup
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

/** Throws unless `provider` and `name` are a local provider's path-safe names. */
const validateNames = (provider: string, name: string): void => {
  if (!PROVIDER_NAME.test(provider) || provider === "github") {
    throw new Error(`invalid local provider name: ${JSON.stringify(provider)}`);
  }
  if (!CHANGE_NAME.test(name)) {
    throw new Error(`invalid local change name: ${JSON.stringify(name)}`);
  }
};

/** Throws unless `provider`, `name` and `number` are a local change's path-safe address. */
const validateAddress = (provider: string, name: string, number: number): void => {
  validateNames(provider, name);
  if (!Number.isSafeInteger(number) || number < 1 || number > MAX_CHANGE_NUMBER) {
    throw new Error(`invalid local change number: ${String(number)}`);
  }
};

/**
 * Change `number` of `provider`'s `name`: its directory of `kind`, canonical.
 * - state: `<stateDir>/@providers/<provider>/<name>/<number>`
 * - cache: `<cacheDir>/@providers/<provider>/<name>/<number>/cache`
 * - repos: `<cacheDir>/@providers/<provider>/<name>/<number>/repos`
 * Throws on a provider, name or number outside their grammars (`github` is reserved).
 */
export const localChangeDir = (
  kind: StorageKind,
  provider: string,
  name: string,
  number: number,
): string => {
  validateAddress(provider, name, number);
  const change = join(canonicalRoot(kind), provider, name, String(number));
  return kind === "state" ? change : join(change, kind);
};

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

/**
 * `provider`'s source repository for `name`, the one repository its changes of that name
 * fetch from: `<stateDir>/@providers/<provider>/<name>/origin`, canonical. Never a change's
 * own directory, whose last component is its number.
 */
export const localOriginDir = (provider: string, name: string): string => {
  validateNames(provider, name);
  return join(canonicalRoot("state"), provider, name, "origin");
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
