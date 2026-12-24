import { basename, dirname } from "node:path";
import type { DependencyChangeItem, DependencySignal } from "@purr/api-types";
import { blobContent, blobContentWithin, blobsAt, gitArgv, gitText, inDir } from "../../git.ts";
import { ABSENT_BLOB } from "../../state.ts";
import { createCache, type Cache, type DisposerScope } from "../../cache.ts";
import type { DeclaredDependency, LockEntry } from "../types.ts";
import {
  isPublicName,
  PUBLIC_REGISTRY_HOSTS,
  REGISTRY_CONFIG_NAMES,
  registryPolicy,
  type RegistryPolicy,
} from "../registryConfig.ts";
import type {
  Ecosystem,
  ManifestContext,
  ManifestScope,
  PreviousSide,
  Resolution,
} from "../ecosystems.ts";
import { NPM_MANIFEST_READERS, readPnpmCatalogs, readPnpmWorkspaceGlobs } from "./manifests.ts";
import {
  bunLockReader,
  denoLockReader,
  lockReaderFor,
  NPM_LOCKFILE_NAMES,
  npmLockReader,
  pnpmLockReader,
  yarnLockReader,
} from "./lockfiles.ts";
import { npmInsight, npmScreen, validateNpmQuery } from "./insight.ts";

export interface NpmManifestScope extends ManifestScope {
  workspaceNames: Set<string>;
  ownScopes: Set<string>;
  policy: RegistryPolicy;
  parsedLock: unknown;
  lockfilePath: string | null;
  lockfileTooLarge: boolean;
  importer: string;
  pnpmCatalogs: Map<string, Map<string, string>> | null;
}

const isNpmManifestScope = (scope: ManifestScope): scope is NpmManifestScope =>
  "workspaceNames" in scope;

interface NpmCaches {
  lockfileCache: Cache<string, unknown>;
  configCache: Cache<string, string>;
  workspaceNamesCache: Cache<string, { workspaceNames: Set<string>; ownScopes: Set<string> }>;
}

// oxlint-disable-next-line purr/no-adhoc-state -- index: npm caches by scope
const npmCachesByScope = new WeakMap<DisposerScope, NpmCaches>();

const npmCachesOf = (scope: DisposerScope): NpmCaches => {
  let caches = npmCachesByScope.get(scope);
  if (!caches) {
    caches = {
      lockfileCache: createCache<string, unknown>(
        {
          name: "npm-lockfile",
          invalidation: {
            on: "never",
            why: "git objects by oid are immutable",
          },
          okTtlMs: Infinity,
          failureTtlMs: 0,
          maxEntries: 64,
        },
        { scope },
        (k) => k,
      ),
      configCache: createCache<string, string>(
        {
          name: "npm-config",
          invalidation: {
            on: "never",
            why: "git objects by oid are immutable",
          },
          okTtlMs: Infinity,
          failureTtlMs: 0,
          maxEntries: 64,
        },
        { scope },
        (k) => k,
      ),
      workspaceNamesCache: createCache<
        string,
        { workspaceNames: Set<string>; ownScopes: Set<string> }
      >(
        {
          name: "npm-workspace-names",
          invalidation: {
            on: "never",
            why: "git objects by oid are immutable",
          },
          okTtlMs: Infinity,
          failureTtlMs: 0,
          maxEntries: 64,
        },
        { scope },
        (k) => k,
      ),
    };
    npmCachesByScope.set(scope, caches);
  }
  return caches;
};

const getBlobSize = async (oid: string, dir: string): Promise<number> => {
  const out = await gitText(inDir(dir, ["cat-file", "-s", oid]));
  return parseInt(out.trim(), 10) || 0;
};

/**
 * A config blob's text, or null past `maxBytes` (never read whole, never cached). Keyed by the
 * cap it was read under, so a warm cache answers a smaller cap as a cold one does.
 */
const getBlobContentCached = async (
  oid: string,
  dir: string,
  caches: NpmCaches | null,
  maxBytes: number,
): Promise<string | null> => {
  const cacheKey = `${oid}:${maxBytes}`;
  const cached = caches?.configCache.peek(cacheKey)?.value;
  if (cached !== undefined) return cached;
  const content = await blobContentWithin(oid, maxBytes, dir);
  if (content !== null) caches?.configCache.put(cacheKey, { kind: "ok", value: content });
  return content;
};

const getAncestorDirs = (dir: string): string[] => {
  const dirs: string[] = [];
  let cur = dir === "." ? "" : dir;
  while (cur !== "") {
    dirs.push(cur);
    const lastSlash = cur.lastIndexOf("/");
    cur = lastSlash === -1 ? "" : cur.slice(0, lastSlash);
  }
  dirs.push("");
  return dirs;
};

const globToRegex = (glob: string): RegExp => {
  const withBraces = glob.replace(/\{([^{}]+)\}/g, (_m, choices: string) => {
    return `__CHOICE__${choices.split(",").join("__OR__")}__END__`;
  });
  const escaped = withBraces
    .replace(/[.+^$()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]+")
    .replace(/__DOUBLE_STAR__/g, ".*")
    .replace(/__CHOICE__/g, "(?:")
    .replace(/__OR__/g, "|")
    .replace(/__END__/g, ")");
  return new RegExp(`^${escaped}$`);
};

const collectWorkspaceInfo = async (
  rev: string,
  dir: string,
  caps: ManifestContext["caps"],
  wsRoot: string,
  caches: NpmCaches | null,
): Promise<{ workspaceNames: Set<string>; ownScopes: Set<string> }> => {
  let treeOid = rev;
  try {
    const out = await gitText(inDir(dir, ["rev-parse", `${rev}^{tree}`]));
    treeOid = out.trim() || rev;
  } catch {
    // fallback
  }

  // The caps decide which manifests are read, so an answer holds only for the ones it was read under.
  const cacheKey = `${treeOid}:${wsRoot}:${caps.manifestBytes}:${caps.scanFiles}`;
  const cached = caches?.workspaceNamesCache.peek(cacheKey)?.value;
  if (cached) return cached;

  const workspaceNames = new Set<string>();
  const ownScopes = new Set<string>();

  const prefix = wsRoot ? `${wsRoot}/` : "";
  const rootManifestCandidates = [
    `${prefix}pnpm-workspace.yaml`,
    `${prefix}package.json`,
    `${prefix}deno.json`,
  ];
  const rootBlobs = await blobsAt(rev, rootManifestCandidates, dir);

  let memberGlobs: string[] = [];
  let rootName: string | null = null;
  let hasWorkspaceConfig = false;

  const pnpmWsOid = rootBlobs[`${prefix}pnpm-workspace.yaml`];
  if (pnpmWsOid && pnpmWsOid !== ABSENT_BLOB) {
    try {
      const text = await blobContentWithin(pnpmWsOid, caps.manifestBytes, dir);
      if (text !== null) {
        const globs = readPnpmWorkspaceGlobs(text);
        memberGlobs = memberGlobs.concat(globs);
        hasWorkspaceConfig = true;
      }
    } catch {
      // unparseable
    }
  }

  const pkgJsonOid = rootBlobs[`${prefix}package.json`];
  if (pkgJsonOid && pkgJsonOid !== ABSENT_BLOB) {
    try {
      const text = await blobContentWithin(pkgJsonOid, caps.manifestBytes, dir);
      if (text !== null) {
        const reader = NPM_MANIFEST_READERS.find((r) => r.matches("package.json"));
        if (reader) {
          const info = reader.workspaceInfo(text, "package.json");
          if (info.name) rootName = info.name;
          if (info.memberGlobs.length > 0) {
            memberGlobs = memberGlobs.concat(info.memberGlobs);
            hasWorkspaceConfig = true;
          }
        }
      }
    } catch {
      // unparseable
    }
  }

  const denoJsonOid = rootBlobs[`${prefix}deno.json`];
  if (denoJsonOid && denoJsonOid !== ABSENT_BLOB) {
    try {
      const text = await blobContentWithin(denoJsonOid, caps.manifestBytes, dir);
      if (text !== null) {
        const reader = NPM_MANIFEST_READERS.find((r) => r.matches("deno.json"));
        if (reader) {
          const info = reader.workspaceInfo(text, "deno.json");
          if (info.name && !rootName) rootName = info.name;
          if (info.memberGlobs.length > 0) {
            memberGlobs = memberGlobs.concat(info.memberGlobs);
            hasWorkspaceConfig = true;
          }
        }
      }
    } catch {
      // unparseable
    }
  }

  if (rootName) workspaceNames.add(rootName);

  if (hasWorkspaceConfig && memberGlobs.length > 0) {
    const positiveGlobs: RegExp[] = [];
    const negativeGlobs: RegExp[] = [];
    for (const g of memberGlobs) {
      if (g.startsWith("!")) {
        negativeGlobs.push(globToRegex(g.slice(1)));
      } else {
        positiveGlobs.push(globToRegex(g));
      }
    }
    const lsOut = await gitText(inDir(dir, ["ls-tree", "-r", "--name-only", rev]));
    const allPaths = lsOut.split("\n").filter(Boolean);

    const memberManifestPaths: string[] = [];
    for (const p of allPaths) {
      if (p.includes("/node_modules/") || p.startsWith("node_modules/")) continue;
      if (wsRoot && !p.startsWith(`${wsRoot}/`)) continue;
      const base = basename(p);
      if (base !== "package.json" && base !== "deno.json" && base !== "deno.jsonc") continue;
      const relPath = wsRoot ? p.slice(wsRoot.length + 1) : p;
      const parentDir = dirname(relPath);
      if (parentDir === "." || parentDir === "") continue;
      if (
        positiveGlobs.some((re) => re.test(parentDir)) &&
        !negativeGlobs.some((re) => re.test(parentDir))
      ) {
        memberManifestPaths.push(p);
      }
    }

    if (memberManifestPaths.length > 0) {
      const blobs = await blobsAt(rev, memberManifestPaths, dir);
      for (const p of memberManifestPaths) {
        const oid = blobs[p];
        if (!oid || oid === ABSENT_BLOB) continue;
        try {
          const text = await blobContentWithin(oid, caps.manifestBytes, dir);
          if (text === null) continue;
          const reader = NPM_MANIFEST_READERS.find((r) => r.matches(p));
          if (reader) {
            const info = reader.workspaceInfo(text, p);
            if (info.name) workspaceNames.add(info.name);
          }
        } catch {
          // ignore unparseable member manifest
        }
      }
    }
  } else if (!hasWorkspaceConfig) {
    const lsOut = await gitText(inDir(dir, ["ls-tree", "-r", "--name-only", rev]));
    const allPaths = lsOut.split("\n").filter(Boolean);
    const candidatePaths: string[] = [];
    for (const p of allPaths) {
      if (p.includes("/node_modules/") || p.startsWith("node_modules/")) continue;
      if (basename(p) === "package.json") {
        candidatePaths.push(p);
        if (candidatePaths.length >= caps.scanFiles) break;
      }
    }
    if (candidatePaths.length > 0) {
      const blobs = await blobsAt(rev, candidatePaths, dir);
      for (const p of candidatePaths) {
        const oid = blobs[p];
        if (!oid || oid === ABSENT_BLOB) continue;
        try {
          const text = await blobContentWithin(oid, caps.manifestBytes, dir);
          if (text === null) continue;
          const reader = NPM_MANIFEST_READERS.find((r) => r.matches(p));
          if (reader) {
            const info = reader.workspaceInfo(text, p);
            if (info.name) workspaceNames.add(info.name);
          }
        } catch {
          // ignore
        }
      }
    }
  }

  for (const name of workspaceNames) {
    if (name.startsWith("@")) {
      const slash = name.indexOf("/");
      if (slash !== -1) {
        ownScopes.add(name.slice(0, slash));
      }
    }
  }

  const result = { workspaceNames, ownScopes };
  caches?.workspaceNamesCache.put(cacheKey, { kind: "ok", value: result });
  return result;
};

interface FoundFileInfo {
  oid: string;
  type: string;
}

const findFilesUp = async (
  rev: string,
  manifestPath: string,
  dir: string,
): Promise<{
  foundFiles: Map<string, FoundFileInfo>;
  dirs: string[];
}> => {
  const manifestDir = dirname(manifestPath);
  const dirs = getAncestorDirs(manifestDir);

  const isDeno = manifestPath.endsWith("deno.json") || manifestPath.endsWith("deno.jsonc");
  const candidateLockNames = isDeno ? ["deno.lock"] : NPM_LOCKFILE_NAMES;

  const candidatePaths: string[] = [];
  for (const d of dirs) {
    for (const name of candidateLockNames) {
      candidatePaths.push(d ? `${d}/${name}` : name);
    }
    for (const name of REGISTRY_CONFIG_NAMES) {
      candidatePaths.push(d ? `${d}/${name}` : name);
    }
  }

  const treeOut = await gitText(
    inDir(
      dir,
      gitArgv({
        options: ["ls-tree", "--full-tree", "-z"],
        revs: [rev],
        paths: candidatePaths,
      }),
    ),
  );

  const foundFiles = new Map<string, FoundFileInfo>();
  for (const entry of treeOut.split("\0")) {
    if (!entry) continue;
    const tabIdx = entry.indexOf("\t");
    if (tabIdx === -1) continue;
    const path = entry.slice(tabIdx + 1);
    const meta = entry.slice(0, tabIdx).split(" ");
    if (meta.length !== 3) continue;
    const [mode, type, oid] = meta;
    if (mode !== "120000" && type && oid) {
      foundFiles.set(path, { oid, type });
    }
  }

  return { foundFiles, dirs };
};

export const prepareNpmManifest = async (ctx: ManifestContext): Promise<ManifestScope> => {
  const caches = ctx.ownerScope ? npmCachesOf(ctx.ownerScope) : null;
  const { foundFiles, dirs } = await findFilesUp(ctx.rev, ctx.path, ctx.dir);

  const isDeno = ctx.path.endsWith("deno.json") || ctx.path.endsWith("deno.jsonc");
  const candidateLockNames = isDeno ? ["deno.lock"] : NPM_LOCKFILE_NAMES;

  let wsRoot = "";
  let lockfilePath: string | null = null;
  let lockfileOid: string | null = null;

  for (const d of dirs) {
    for (const name of candidateLockNames) {
      const p = d ? `${d}/${name}` : name;
      const info = foundFiles.get(p);
      if (info && info.type === "blob") {
        wsRoot = d;
        lockfilePath = p;
        lockfileOid = info.oid;
        break;
      }
    }
    if (lockfilePath) break;
  }

  const manifestDir = dirname(ctx.path);
  let importer = ".";
  if (manifestDir !== wsRoot) {
    importer = wsRoot ? manifestDir.slice(wsRoot.length + 1) : manifestDir;
  }

  const notes: { path: string | null; message: string }[] = [];

  let workspaceNames = new Set<string>();
  let ownScopes = new Set<string>();
  let policy: RegistryPolicy = { allPrivate: false, privateScopes: new Set() };

  if (ctx.side === "right") {
    const wsInfo = await collectWorkspaceInfo(ctx.rev, ctx.dir, ctx.caps, wsRoot, caches);
    workspaceNames = wsInfo.workspaceNames;
    ownScopes = wsInfo.ownScopes;

    const configFiles: { name: string; text: string | null }[] = [];
    for (const d of dirs) {
      for (const name of REGISTRY_CONFIG_NAMES) {
        const p = d ? `${d}/${name}` : name;
        const info = foundFiles.get(p);
        if (info && info.type === "blob") {
          const text = await getBlobContentCached(
            info.oid,
            ctx.dir,
            caches,
            ctx.caps.manifestBytes,
          );
          configFiles.push({ name: p, text });
        }
      }
    }

    policy = registryPolicy(configFiles);
    if (policy.allPrivate) {
      notes.push({
        path: null,
        message:
          "Package insights are off for this repository: it installs from a private registry",
      });
    }
  }

  let parsedLock: unknown = null;
  let lockfileTooLarge = false;
  if (lockfilePath && lockfileOid) {
    const size = await getBlobSize(lockfileOid, ctx.dir);
    if (size > ctx.caps.lockfileBytes) {
      lockfileTooLarge = true;
      if (ctx.side === "right") {
        notes.push({
          path: lockfilePath,
          message: `${lockfilePath} is too large (> ${ctx.caps.lockfileBytes} bytes)`,
        });
      }
    } else {
      const lockReader = lockReaderFor(basename(lockfilePath));
      if (lockReader) {
        const cached = caches?.lockfileCache.peek(lockfileOid)?.value;
        if (cached !== undefined) {
          parsedLock = cached;
        } else {
          const text = await blobContent(lockfileOid, ctx.dir);
          try {
            parsedLock = lockReader.parse(text);
            caches?.lockfileCache.put(lockfileOid, { kind: "ok", value: parsedLock });
          } catch {
            if (ctx.side === "right") {
              notes.push({
                path: lockfilePath,
                message: `${lockfilePath} could not be parsed`,
              });
            }
          }
        }
      }
    }
  }

  let pnpmCatalogs: Map<string, Map<string, string>> | null = null;
  const pnpmWsPath = wsRoot ? `${wsRoot}/pnpm-workspace.yaml` : "pnpm-workspace.yaml";
  const pnpmWsInfo = foundFiles.get(pnpmWsPath);
  if (pnpmWsInfo && pnpmWsInfo.type === "blob") {
    try {
      const text = await getBlobContentCached(
        pnpmWsInfo.oid,
        ctx.dir,
        caches,
        ctx.caps.manifestBytes,
      );
      if (text !== null) pnpmCatalogs = readPnpmCatalogs(text);
    } catch {
      // ignore
    }
  }

  const scope: NpmManifestScope = {
    notes,
    workspaceNames,
    ownScopes,
    policy,
    parsedLock,
    lockfilePath,
    lockfileTooLarge,
    importer,
    pnpmCatalogs,
  };
  return scope;
};

export const resolveNpmDependency = (
  rawScope: ManifestScope,
  dep: DeclaredDependency,
  previous: PreviousSide | null,
): Resolution | null => {
  if (!isNpmManifestScope(rawScope)) return null;
  const scope = rawScope;
  let currentDep = dep;

  // Sibling check
  if (
    scope.workspaceNames.has(currentDep.name) ||
    scope.workspaceNames.has(currentDep.declaredAs)
  ) {
    currentDep = { ...currentDep, source: "workspace" };
  }

  // Drop local code
  if (
    currentDep.source === "workspace" ||
    currentDep.source === "file" ||
    currentDep.source === "link"
  ) {
    return null;
  }

  // Catalog resolution
  let resolvedRange = currentDep.range;
  if (currentDep.source === "catalog") {
    const catName = currentDep.spec.startsWith("catalog:")
      ? currentDep.spec.slice("catalog:".length) || "default"
      : "default";
    const catRange = scope.pnpmCatalogs?.get(catName)?.get(currentDep.declaredAs) ?? null;
    if (catRange) {
      resolvedRange = catRange;
      currentDep = { ...currentDep, range: catRange, source: "registry" };
    } else {
      currentDep = { ...currentDep, source: "other" };
    }
  }

  // Privacy check for registry items
  if (currentDep.source === "registry") {
    if (!isPublicName(scope.policy, scope.ownScopes, currentDep.name)) {
      return null;
    }
  }

  // Lockfile resolution
  let version: string | null = null;
  let versionSource: "lockfile" | "range" | null = null;
  let lockfile: string | null = null;
  const signals: DependencySignal[] = [];

  if (currentDep.source === "registry") {
    if (scope.parsedLock && scope.lockfilePath && !scope.lockfileTooLarge) {
      const lockReader = lockReaderFor(basename(scope.lockfilePath));
      const answer = lockReader
        ? lockReader.resolve(scope.parsedLock, scope.importer, currentDep)
        : { kind: "absent" as const };

      if (answer.kind === "workspace") {
        return null;
      }
      if (answer.kind === "version") {
        version = answer.version;
        versionSource = "lockfile";
        lockfile = scope.lockfilePath;
      } else if (answer.kind === "stale") {
        version = null;
        versionSource = "range";
        lockfile = null;
        signals.push({
          kind: "lockfile-stale",
          level: "caution",
          text: "Lockfile not updated",
          detail: `${scope.lockfilePath} was not updated for this change`,
        });
      } else {
        version = null;
        versionSource = "range";
        lockfile = null;
      }
    } else {
      version = null;
      versionSource = "range";
      lockfile = null;
    }
  } else {
    version = null;
    versionSource = null;
    lockfile = null;
    let text = "Unrecognised spec";
    if (currentDep.source === "git") text = "From git";
    else if (currentDep.source === "url") text = "From URL";
    signals.push({
      kind: "non-registry",
      level: "caution",
      text,
      detail: currentDep.spec,
    });
  }

  // Resolve previousVersion and previousLookup if changed
  let previousVersion: string | null = null;
  let previousLookup: DependencyChangeItem["previousLookup"] = null;

  if (previous) {
    const prevDep = previous.dep;
    const prevScope = isNpmManifestScope(previous.scope) ? previous.scope : null;

    if (prevScope && currentDep.source === "registry") {
      if (prevScope.parsedLock && prevScope.lockfilePath) {
        const leftReader = lockReaderFor(basename(prevScope.lockfilePath));
        if (leftReader) {
          const leftAns = leftReader.resolve(prevScope.parsedLock, prevScope.importer, prevDep);
          if (leftAns.kind === "version") {
            previousVersion = leftAns.version;
          }
        }
      }
    }

    let prevResolvedRange = prevDep.range;
    let prevSource = prevDep.source;
    if (prevSource === "catalog") {
      const catName = prevDep.spec.startsWith("catalog:")
        ? prevDep.spec.slice("catalog:".length) || "default"
        : "default";
      const catRange =
        (prevScope?.pnpmCatalogs ?? scope.pnpmCatalogs)?.get(catName)?.get(prevDep.declaredAs) ??
        null;
      if (catRange) {
        prevResolvedRange = catRange;
        prevSource = "registry";
      } else {
        prevSource = "other";
      }
    }

    if (prevSource === "registry") {
      previousLookup = {
        ecosystem: "npm",
        name: prevDep.name,
        version: previousVersion,
        range: prevResolvedRange ?? prevDep.spec,
      };
    }
  }

  let lookup: DependencyChangeItem["lookup"] = null;
  if (currentDep.source === "registry") {
    lookup = {
      ecosystem: "npm",
      name: currentDep.name,
      version,
      range: resolvedRange ?? currentDep.spec,
    };
  }

  return {
    displayName: currentDep.declaredAs,
    lookup,
    previousLookup,
    version,
    previousVersion,
    versionSource,
    lockfile,
    signals,
  };
};

export const NPM_LOCKFILE_READERS = [
  pnpmLockReader,
  bunLockReader,
  yarnLockReader,
  npmLockReader,
  denoLockReader,
] as const;

export const resolveNpmLockEntry = (
  rawScope: ManifestScope,
  entry: LockEntry,
  previous: LockEntry | null,
): Resolution | null => {
  if (!isNpmManifestScope(rawScope)) return null;
  const scope = rawScope;

  if (entry.source !== "registry") {
    return null;
  }

  // Privacy per spec §6.1:
  // registryHost when present must be public, else the manifest-side policy for the lockfile's directory, plus own scopes
  if (entry.registryHost !== null) {
    if (!PUBLIC_REGISTRY_HOSTS.has(entry.registryHost.toLowerCase())) {
      return null;
    }
    if (entry.name.startsWith("@")) {
      const slash = entry.name.indexOf("/");
      const scopeName = slash !== -1 ? entry.name.slice(0, slash) : entry.name;
      if (scope.ownScopes.has(scopeName)) {
        return null;
      }
    }
  } else {
    if (!isPublicName(scope.policy, scope.ownScopes, entry.name)) {
      return null;
    }
  }

  let previousLookup: DependencyChangeItem["previousLookup"] = null;
  if (previous) {
    previousLookup = {
      ecosystem: "npm",
      name: previous.name,
      version: previous.version,
      range: previous.version,
      installScripts: previous.installScripts,
    };
  }

  const lookup: DependencyChangeItem["lookup"] = {
    ecosystem: "npm",
    name: entry.name,
    version: entry.version,
    range: entry.version,
    installScripts: entry.installScripts,
  };

  return {
    displayName: entry.name,
    lookup,
    previousLookup,
    version: entry.version,
    previousVersion: previous ? previous.version : null,
    versionSource: "lockfile",
    lockfile: null,
    signals: [],
  };
};

export const npmEcosystem: Ecosystem = {
  id: "npm",
  manifestReaders: NPM_MANIFEST_READERS,
  lockfileReaders: NPM_LOCKFILE_READERS,
  prepare: prepareNpmManifest,
  resolve: resolveNpmDependency,
  resolveLockEntry: resolveNpmLockEntry,
  validateQuery: validateNpmQuery,
  insight: npmInsight,
  screen: npmScreen,
};
