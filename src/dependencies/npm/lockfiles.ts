import * as jsonc from "jsonc-parser";
import semver from "semver";
import * as yaml from "yaml";
import type { DeclaredDependency, LockAnswer, LockfileReader } from "../types.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Strip a leading "/", peer suffixes "(…)…" and "_…", and an alias "name@" or "/name/" prefix. */
export const normalizeLockedVersion = (raw: string): string => {
  let v = raw.startsWith("/") ? raw.slice(1) : raw;
  const paren = v.indexOf("(");
  if (paren !== -1) v = v.slice(0, paren);

  if (v.startsWith("npm:")) {
    const at = v.lastIndexOf("@");
    if (at !== -1) v = v.slice(at + 1);
  }

  if (v.startsWith("@")) {
    const slash1 = v.indexOf("/");
    if (slash1 !== -1) {
      const slash2 = v.indexOf("/", slash1 + 1);
      const at2 = v.indexOf("@", slash1 + 1);
      if (slash2 !== -1) {
        v = v.slice(slash2 + 1);
      } else if (at2 !== -1) {
        v = v.slice(at2 + 1);
      }
    }
  } else {
    const slash = v.indexOf("/");
    const at = v.indexOf("@");
    const under = v.indexOf("_");
    if (slash !== -1) {
      v = v.slice(slash + 1);
    } else if (at !== -1 && (under === -1 || at < under)) {
      v = v.slice(at + 1);
    }
  }

  const under = v.indexOf("_");
  if (under !== -1) v = v.slice(0, under);

  return v;
};

const DEP_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

// --- NPM ---

export const npmLockReader: LockfileReader = {
  names: ["package-lock.json", "npm-shrinkwrap.json"],
  parse(text: string): unknown {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  },
  resolve(lock: unknown, importer: string, dep: DeclaredDependency): LockAnswer {
    if (!isRecord(lock)) return { kind: "absent" };

    if (isRecord(lock.packages)) {
      const packages = lock.packages;
      const impKey = importer === "." ? "" : importer;
      const impRecord = packages[impKey];
      if (!isRecord(impRecord)) return { kind: "absent" };

      let lockedSpec: string | undefined;
      for (const sec of DEP_SECTIONS) {
        const secObj = impRecord[sec];
        if (isRecord(secObj)) {
          const val = secObj[dep.declaredAs];
          if (typeof val === "string") {
            lockedSpec = val;
            break;
          }
        }
      }
      if (lockedSpec === undefined || lockedSpec !== dep.spec) {
        return { kind: "stale" };
      }

      let pkgEntry: unknown;
      if (importer !== ".") {
        pkgEntry = packages[`${importer}/node_modules/${dep.declaredAs}`];
      }
      if (!isRecord(pkgEntry)) {
        pkgEntry = packages[`node_modules/${dep.declaredAs}`];
      }
      if (!isRecord(pkgEntry)) return { kind: "stale" };

      if (pkgEntry.link === true) return { kind: "workspace" };

      if (typeof pkgEntry.version === "string") {
        return { kind: "version", version: normalizeLockedVersion(pkgEntry.version) };
      }
      return { kind: "stale" };
    }

    // v1
    if (isRecord(lock.dependencies)) {
      const depEntry = lock.dependencies[dep.declaredAs];
      if (isRecord(depEntry) && typeof depEntry.version === "string") {
        return { kind: "version", version: normalizeLockedVersion(depEntry.version) };
      }
    }
    return { kind: "absent" };
  },
};

// --- PNPM ---

const PNPM_COLUMN0_RE =
  /^(lockfileVersion|importers|catalogs|specifiers|dependencies|devDependencies|optionalDependencies)\s*:/;

const slicePnpmLock = (text: string): string => {
  const lines = text.split("\n");
  const keep: string[] = [];
  let capturing = false;

  for (const line of lines) {
    if (line.length === 0) {
      if (capturing) keep.push(line);
      continue;
    }
    const firstChar = line[0];
    if (firstChar !== " " && firstChar !== "\t" && firstChar !== "#") {
      const unquoted = line.replace(/^['"]([^'"]+)['"]/, "$1");
      capturing = PNPM_COLUMN0_RE.test(unquoted);
    }
    if (capturing) {
      keep.push(line);
    }
  }
  return keep.join("\n");
};

export const pnpmLockReader: LockfileReader = {
  names: ["pnpm-lock.yaml"],
  parse(text: string): unknown {
    const sliced = slicePnpmLock(text);
    const parsed: unknown = yaml.parse(sliced);
    return isRecord(parsed) ? parsed : {};
  },
  resolve(lock: unknown, importer: string, dep: DeclaredDependency): LockAnswer {
    if (!isRecord(lock)) return { kind: "absent" };

    let imp: Record<string, unknown>;
    if (isRecord(lock.importers)) {
      const candidate = lock.importers[importer];
      if (!isRecord(candidate)) return { kind: "absent" };
      imp = candidate;
    } else {
      if (importer !== ".") return { kind: "absent" };
      imp = lock;
    }

    let entry: unknown;
    for (const sec of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const secMap = imp[sec];
      if (isRecord(secMap) && secMap[dep.declaredAs] !== undefined) {
        entry = secMap[dep.declaredAs];
        break;
      }
    }
    if (entry === undefined) return { kind: "stale" };

    let lockedSpecifier: string | undefined;
    let lockedVersion: string | undefined;

    if (typeof entry === "string") {
      lockedVersion = entry;
      const specMap = isRecord(imp.specifiers)
        ? imp.specifiers
        : isRecord(lock.specifiers)
          ? lock.specifiers
          : undefined;
      if (specMap) {
        const val = specMap[dep.declaredAs];
        if (typeof val === "string") {
          lockedSpecifier = val;
        }
      }
    } else if (isRecord(entry)) {
      if (typeof entry.specifier === "string") lockedSpecifier = entry.specifier;
      if (typeof entry.version === "string") lockedVersion = entry.version;
    } else {
      return { kind: "stale" };
    }

    if (lockedSpecifier !== dep.spec) {
      return { kind: "stale" };
    }

    if (typeof lockedVersion === "string" && lockedVersion.startsWith("link:")) {
      return { kind: "workspace" };
    }

    if (dep.spec.startsWith("catalog:") && !lockedVersion && isRecord(lock.catalogs)) {
      const catName = dep.spec.slice("catalog:".length) || "default";
      const catObj = lock.catalogs[catName];
      if (isRecord(catObj)) {
        const catEntry = catObj[dep.declaredAs];
        if (isRecord(catEntry) && typeof catEntry.version === "string") {
          lockedVersion = catEntry.version;
        }
      }
    }

    if (!lockedVersion) return { kind: "stale" };
    return { kind: "version", version: normalizeLockedVersion(lockedVersion) };
  },
};

// --- YARN ---

interface YarnEntry {
  header: string[];
  version: string | null;
}

export const yarnLockReader: LockfileReader = {
  names: ["yarn.lock"],
  parse(text: string): unknown {
    const entries: YarnEntry[] = [];
    const lines = text.split("\n");
    let currentHeader: string[] | null = null;
    let currentVersion: string | null = null;

    for (const line of lines) {
      if (line.startsWith("#") || line.trim().length === 0) continue;
      if (!line.startsWith(" ") && !line.startsWith("\t") && line.trimEnd().endsWith(":")) {
        if (currentHeader) {
          entries.push({ header: currentHeader, version: currentVersion });
        }
        currentHeader = line
          .trimEnd()
          .slice(0, -1)
          .split(",")
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ""));
        currentVersion = null;
      } else if (currentHeader && !currentVersion) {
        const m = line.match(/^\s+version:?\s*['"]?([^'"\s]+)['"]?/);
        if (m && m[1]) currentVersion = m[1];
      }
    }
    if (currentHeader) {
      entries.push({ header: currentHeader, version: currentVersion });
    }
    return entries;
  },
  resolve(lock: unknown, _importer: string, dep: DeclaredDependency): LockAnswer {
    if (!Array.isArray(lock)) return { kind: "stale" };

    for (const entry of lock) {
      if (!isRecord(entry) || !Array.isArray(entry.header)) continue;
      for (const desc of entry.header) {
        if (typeof desc === "string" && desc.startsWith(`${dep.declaredAs}@workspace:`)) {
          return { kind: "workspace" };
        }
      }
    }

    const target1 = `${dep.declaredAs}@${dep.spec}`;
    const target2 = `${dep.declaredAs}@npm:${dep.spec}`;

    for (const entry of lock) {
      if (!isRecord(entry) || !Array.isArray(entry.header)) continue;
      for (const desc of entry.header) {
        if (desc === target1 || desc === target2) {
          if (typeof entry.version === "string") {
            return { kind: "version", version: normalizeLockedVersion(entry.version) };
          }
        }
      }
    }

    return { kind: "stale" };
  },
};

// --- BUN ---

export const bunLockReader: LockfileReader = {
  names: ["bun.lock"],
  parse(text: string): unknown {
    const errors: jsonc.ParseError[] = [];
    const parsed: unknown = jsonc.parse(text, errors, { allowTrailingComma: true });
    if (errors.length > 0 || !isRecord(parsed)) return {};
    return parsed;
  },
  resolve(lock: unknown, importer: string, dep: DeclaredDependency): LockAnswer {
    if (!isRecord(lock)) return { kind: "absent" };
    const workspaces = isRecord(lock.workspaces) ? lock.workspaces : undefined;
    if (!workspaces) return { kind: "absent" };
    const impKey = importer === "." ? "" : importer;
    const imp = workspaces[impKey];
    if (!isRecord(imp)) return { kind: "absent" };

    let lockedSpec: string | undefined;
    for (const sec of DEP_SECTIONS) {
      const secMap = imp[sec];
      if (isRecord(secMap)) {
        const val = secMap[dep.declaredAs];
        if (typeof val === "string") {
          lockedSpec = val;
          break;
        }
      }
    }
    if (lockedSpec === undefined || lockedSpec !== dep.spec) {
      return { kind: "stale" };
    }

    const packages = isRecord(lock.packages) ? lock.packages : undefined;
    if (!packages) return { kind: "stale" };

    const wsName = typeof imp.name === "string" ? imp.name : undefined;
    const pkgArr =
      (wsName && Array.isArray(packages[`${wsName}/${dep.declaredAs}`])
        ? packages[`${wsName}/${dep.declaredAs}`]
        : undefined) ??
      (Array.isArray(packages[dep.declaredAs]) ? packages[dep.declaredAs] : undefined);
    if (!Array.isArray(pkgArr) || pkgArr.length === 0) {
      return { kind: "stale" };
    }

    const raw = pkgArr[0];
    if (typeof raw === "string") {
      if (raw.includes("@workspace:")) return { kind: "workspace" };
      const at = raw.lastIndexOf("@");
      const v = at !== -1 ? raw.slice(at + 1) : raw;
      return { kind: "version", version: normalizeLockedVersion(v) };
    }
    return { kind: "stale" };
  },
};

// --- DENO ---

export const denoLockReader: LockfileReader = {
  names: ["deno.lock"],
  parse(text: string): unknown {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  },
  resolve(lock: unknown, _importer: string, dep: DeclaredDependency): LockAnswer {
    if (!isRecord(lock)) return { kind: "absent" };
    const specifiers = isRecord(lock.specifiers)
      ? lock.specifiers
      : isRecord(lock.packages) && isRecord(lock.packages.specifiers)
        ? lock.packages.specifiers
        : undefined;
    if (!specifiers) {
      return { kind: "absent" };
    }

    const prefix = `npm:${dep.name}@`;
    const matchingVersions: string[] = [];

    for (const [key, rawVal] of Object.entries(specifiers)) {
      if (key.startsWith(prefix) && typeof rawVal === "string") {
        let v = rawVal;
        if (v.startsWith(`npm:${dep.name}@`)) {
          v = v.slice(`npm:${dep.name}@`.length);
        }
        const norm = normalizeLockedVersion(v);
        const targetRange = dep.range ?? "*";
        if (semver.valid(norm) && semver.satisfies(norm, targetRange)) {
          matchingVersions.push(norm);
        } else if (norm === targetRange || targetRange === "*") {
          matchingVersions.push(norm);
        }
      }
    }

    if (matchingVersions.length === 0) {
      return { kind: "stale" };
    }

    matchingVersions.sort(semver.rcompare);
    const highest = matchingVersions[0];
    return highest ? { kind: "version", version: highest } : { kind: "stale" };
  },
};

/** In-directory precedence (§3.6): pnpm, bun, yarn, npm (lock, shrinkwrap), deno. */
export const NPM_LOCKFILE_NAMES: readonly string[] = [
  "pnpm-lock.yaml",
  "bun.lock",
  "yarn.lock",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "deno.lock",
];

/** Which reader owns a lockfile basename. */
export const lockReaderFor = (basename: string): LockfileReader | null => {
  switch (basename) {
    case "pnpm-lock.yaml":
      return pnpmLockReader;
    case "bun.lock":
      return bunLockReader;
    case "yarn.lock":
      return yarnLockReader;
    case "package-lock.json":
    case "npm-shrinkwrap.json":
      return npmLockReader;
    case "deno.lock":
      return denoLockReader;
    default:
      return null;
  }
};
