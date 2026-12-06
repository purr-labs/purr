import * as jsonc from "jsonc-parser";
import semver from "semver";
import * as yaml from "yaml";
import type { DeclaredDependency, LockAnswer, LockEntry, LockfileReader } from "../types.ts";
import { isExistingPackageName } from "./specs.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const computeLineStarts = (text: string): number[] => {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
};

const offsetToLine = (starts: number[], offset: number): number => {
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if ((starts[mid] ?? 0) <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return high + 1;
};

const extractRegistryHost = (urlStr: string | null | undefined): string | null => {
  if (!urlStr || typeof urlStr !== "string") return null;
  const trimmed = urlStr.trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith(".") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("file:") ||
    trimmed.startsWith("git+") ||
    trimmed.startsWith("git:") ||
    trimmed.startsWith("ssh:")
  ) {
    return null;
  }
  try {
    const url =
      trimmed.startsWith("http://") || trimmed.startsWith("https://")
        ? new URL(trimmed)
        : new URL(`https://${trimmed}`);
    return url.hostname;
  } catch {
    return "unparseable";
  }
};

const splitPackageNameAndVersion = (raw: string): { name: string; rawVersion: string } => {
  if (raw.startsWith("@")) {
    const slashIdx = raw.indexOf("/");
    if (slashIdx !== -1) {
      const atIdx = raw.indexOf("@", slashIdx + 1);
      if (atIdx !== -1) {
        return { name: raw.slice(0, atIdx), rawVersion: raw.slice(atIdx + 1) };
      }
    }
    return { name: raw, rawVersion: "" };
  }
  const atIdx = raw.indexOf("@");
  if (atIdx !== -1) {
    return { name: raw.slice(0, atIdx), rawVersion: raw.slice(atIdx + 1) };
  }
  return { name: raw, rawVersion: "" };
};

/** A pnpm key or version without its peer suffix: `1.0.0(bar@1.0.0)` → `1.0.0`. */
const withoutPeers = (text: string): string => {
  const paren = text.indexOf("(");
  return paren === -1 ? text : text.slice(0, paren);
};

/**
 * A registry entry is an existing package's name at a semver version. Anything
 * else that reached "registry" is a location no rule above recognized
 * (`HTTPS://example.org/pkg@1.2.3`), never published to the change summary as
 * a package. The name check is the one the dependency lookup applies, so a
 * listed entry can always be opened.
 */
const isRegistryEntry = (name: string, version: string): boolean =>
  !!version && !!semver.valid(version) && isExistingPackageName(name);

/**
 * Whether a resolution points at a GitHub repository: a URL on github.com or
 * its tarball host codeload.github.com, or pnpm v6's host-first key
 * (`github.com/owner/repo/sha`, `@codeload.github.com/…`). Takes the resolution
 * alone, never the package name: npm names may hold dots, so in
 * `docs.github.com@1.2.3` only `1.2.3` is looked at, and it is a registry version.
 */
const isGitHubResolution = (resolution: string): boolean => {
  if (resolution.startsWith("github.com/") || resolution.startsWith("@codeload.github.com/")) {
    return true;
  }
  if (!URL.canParse(resolution)) return false;
  const host = new URL(resolution).hostname;
  return host === "github.com" || host === "codeload.github.com";
};

/** Strip a leading "/", peer suffixes "(…)…" and "_…", and an alias "name@" or "/name/" prefix. */
export const normalizeLockedVersion = (raw: string): string => {
  let v = withoutPeers(raw.startsWith("/") ? raw.slice(1) : raw);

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

const PNPM_DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

const sectionsWithDeclaredFirst = (
  declaredSection: string,
  sections: readonly string[],
): string[] =>
  sections.includes(declaredSection)
    ? [declaredSection, ...sections.filter((s) => s !== declaredSection)]
    : [...sections];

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
      for (const sec of sectionsWithDeclaredFirst(dep.section, DEP_SECTIONS)) {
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
  entries(text: string): LockEntry[] | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (!isRecord(parsed)) return null;
    if (parsed.lockfileVersion === 1 || !isRecord(parsed.packages)) {
      return null;
    }

    const tree = jsonc.parseTree(text);
    if (!tree || tree.type !== "object" || !tree.children) return null;

    const packagesProp = tree.children.find(
      (child) => child.type === "property" && child.children?.[0]?.value === "packages",
    );
    if (
      !packagesProp ||
      !packagesProp.children?.[1] ||
      packagesProp.children[1].type !== "object"
    ) {
      return null;
    }

    const starts = computeLineStarts(text);
    const entries: LockEntry[] = [];
    const packagesNode = packagesProp.children[1];
    if (!packagesNode.children) return [];

    for (const pkgProp of packagesNode.children) {
      if (pkgProp.type !== "property" || !pkgProp.children || pkgProp.children.length < 2) continue;
      const keyNode = pkgProp.children[0];
      const valNode = pkgProp.children[1];
      if (!keyNode || !valNode) continue;
      const key = String(keyNode.value);

      if (key === "" || (!key.startsWith("node_modules/") && !key.includes("/node_modules/"))) {
        continue;
      }

      const keyLine = offsetToLine(starts, keyNode.offset);

      let nameFromProp: string | undefined;
      let versionVal: string | undefined;
      let versionLine = keyLine;
      let resolvedVal: string | undefined;
      let hasInstallScript = false;
      let isLink = false;

      if (valNode.type === "object" && valNode.children) {
        for (const field of valNode.children) {
          if (field.type !== "property" || !field.children || field.children.length < 2) continue;
          const fieldKeyNode = field.children[0];
          const fieldValNode = field.children[1];
          if (!fieldKeyNode || !fieldValNode) continue;
          const fieldKey = fieldKeyNode.value;
          if (fieldKey === "name" && typeof fieldValNode.value === "string") {
            nameFromProp = fieldValNode.value;
          } else if (fieldKey === "version" && typeof fieldValNode.value === "string") {
            versionVal = fieldValNode.value;
            versionLine = offsetToLine(starts, fieldKeyNode.offset);
          } else if (fieldKey === "resolved" && typeof fieldValNode.value === "string") {
            resolvedVal = fieldValNode.value;
          } else if (fieldKey === "hasInstallScript" && fieldValNode.value === true) {
            hasInstallScript = true;
          } else if (fieldKey === "link" && fieldValNode.value === true) {
            isLink = true;
          }
        }
      }

      const nmIdx = key.lastIndexOf("node_modules/");
      const declaredName = key.slice(nmIdx + "node_modules/".length);
      const name = nameFromProp ?? declaredName;

      let source: LockEntry["source"];
      if (isLink) {
        source = "link";
      } else if (
        resolvedVal?.startsWith("git+") ||
        resolvedVal?.startsWith("git://") ||
        resolvedVal?.startsWith("git@") ||
        resolvedVal?.startsWith("ssh://")
      ) {
        source = "git";
      } else if (resolvedVal?.startsWith("file:")) {
        source = "file";
      } else {
        source = "registry";
      }

      entries.push({
        name,
        version: versionVal ? normalizeLockedVersion(versionVal) : "",
        line: keyLine,
        versionLine,
        source,
        registryHost: isLink ? null : extractRegistryHost(resolvedVal),
        installScripts: hasInstallScript,
      });
    }

    return entries;
  },
};

// --- PNPM ---

const PNPM_COLUMN0_RE =
  /^(lockfileVersion|importers|catalogs|specifiers|dependencies|devDependencies|optionalDependencies)\s*:/;

const slicePnpmLock = (text: string): string => {
  const lines = text.split("\n");
  const keep: string[] = [];
  let capturing = false;

  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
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
    if (text.trim() === "") return {};
    const sliced = slicePnpmLock(text);
    const doc = yaml.parseDocument(sliced, {
      schema: "failsafe",
      strict: false,
      uniqueKeys: false,
      stringKeys: true,
      logLevel: "silent",
    });
    if (!yaml.isMap(doc.contents)) {
      throw new Error("Invalid pnpm-lock.yaml");
    }
    const parsed: unknown = doc.toJS({ maxAliasCount: -1 });
    return isRecord(parsed) ? parsed : {};
  },
  resolve(lock: unknown, importer: string, dep: DeclaredDependency): LockAnswer {
    if (!isRecord(lock)) return { kind: "absent" };

    if (dep.section === "catalog" || dep.section.startsWith("catalogs.")) {
      if (!isRecord(lock.catalogs)) return { kind: "absent" };
      const catName = dep.section === "catalog" ? "default" : dep.section.slice("catalogs.".length);
      const catObj = lock.catalogs[catName];
      if (!isRecord(catObj)) return { kind: "stale" };
      const catEntry = catObj[dep.declaredAs];
      if (!isRecord(catEntry)) return { kind: "stale" };
      if (catEntry.specifier !== dep.spec) return { kind: "stale" };
      if (typeof catEntry.version !== "string" || !catEntry.version) return { kind: "stale" };
      if (catEntry.version.startsWith("link:")) return { kind: "workspace" };
      return { kind: "version", version: normalizeLockedVersion(catEntry.version) };
    }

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
    for (const sec of sectionsWithDeclaredFirst(dep.section, PNPM_DEP_SECTIONS)) {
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
  entries(text: string): LockEntry[] | null {
    const vMatch = text.match(/^lockfileVersion:\s*['"]?([0-9.]+)/m);
    if (!vMatch || !vMatch[1]) return null;
    const major = Number.parseFloat(vMatch[1]);
    if (Number.isNaN(major) || major < 6) {
      return null;
    }
    const isV6 = major >= 6 && major < 7;

    const lines = text.split("\n");
    const entries: LockEntry[] = [];
    let inPackages = false;

    let currentEntry: {
      name: string;
      version: string;
      line: number;
      requiresBuild: boolean;
      tarballUrl: string | null;
      source: LockEntry["source"];
    } | null = null;

    const flushCurrent = () => {
      if (!currentEntry) return;
      entries.push({
        name: currentEntry.name,
        version: currentEntry.version,
        line: currentEntry.line,
        versionLine: currentEntry.line,
        source: currentEntry.source,
        registryHost: extractRegistryHost(currentEntry.tarballUrl),
        installScripts: isV6 ? currentEntry.requiresBuild : null,
      });
      currentEntry = null;
    };

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      if (rawLine === undefined) continue;
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

      if (!inPackages) {
        if (/^['"]?packages['"]?:\s*$/.test(line)) {
          inPackages = true;
        }
        continue;
      }

      if (line.length > 0 && line[0] !== " " && line[0] !== "\t" && line[0] !== "#") {
        flushCurrent();
        break;
      }

      if (
        line.startsWith("  ") &&
        line[2] !== " " &&
        line[2] !== "\t" &&
        line.trimEnd().endsWith(":")
      ) {
        flushCurrent();

        let rawKey = line.slice(2).trimEnd();
        if (rawKey.endsWith(":")) {
          rawKey = rawKey.slice(0, -1).trim();
        }
        if (
          (rawKey.startsWith("'") && rawKey.endsWith("'")) ||
          (rawKey.startsWith('"') && rawKey.endsWith('"'))
        ) {
          rawKey = rawKey.slice(1, -1);
        }
        if (rawKey.startsWith("/")) {
          rawKey = rawKey.slice(1);
        }

        const { name, rawVersion } = splitPackageNameAndVersion(rawKey);
        const version = normalizeLockedVersion(rawVersion);

        // The source is read from this entry's own resolution: the part after its
        // name, or the whole key when there is none (pnpm v6 writes `file:`,
        // `link:`, URL and host-first git keys with no name in front). Never the
        // name (`docs.github.com` and `foo(bar)` are registry names) and never the
        // peer suffix, which names other packages: `foo@1.0.0(bar@file:…)` is
        // still foo from the registry. So the name comes off first, at its `@`
        // (which no name holds), and the suffix after. A misread registry entry
        // would drop out of the change summary, which lists registry entries only;
        // a misread location would be listed and looked up publicly. A key that
        // splits into a package name and a version is a named entry, even when
        // its scope reads like a host (`@codeload.github.com/widget@1.2.3`). Any
        // other key is a location, read whole: `file:../vendor@1.2.3` is a
        // directory, not 1.2.3 (`file:../vendor` is no package name).
        const named = rawVersion !== "" && isExistingPackageName(name);
        const keyIsLocation =
          !named &&
          (/^(?:file:|link:|https?:|git\+|git:\/\/)/i.test(rawKey) ||
            isGitHubResolution(withoutPeers(rawKey)));
        const ownVersion = keyIsLocation ? "" : withoutPeers(rawVersion);
        // Schemes are case-insensitive (`HTTPS://` is `https://`).
        const resolution = (ownVersion || withoutPeers(rawKey)).toLowerCase();

        // A valid semver is a registry version, however it reads: `1.2.3-git+build`.
        let source: LockEntry["source"] = "registry";
        if (semver.valid(ownVersion)) {
          source = "registry";
        } else if (resolution.startsWith("file:") || resolution.includes("tarball:")) {
          source = "file";
        } else if (resolution.startsWith("link:")) {
          source = "link";
        } else if (
          resolution.includes("git+") ||
          resolution.includes("git://") ||
          isGitHubResolution(resolution)
        ) {
          source = "git";
        } else if (resolution.startsWith("http://") || resolution.startsWith("https://")) {
          source = "url";
        }

        if (source === "registry" && !isRegistryEntry(name, version)) {
          source = "file";
        }

        currentEntry = {
          name,
          version,
          line: i + 1,
          requiresBuild: false,
          tarballUrl: null,
          source,
        };
        continue;
      }

      if (currentEntry) {
        const trimmed = line.trim();
        if (trimmed.startsWith("requiresBuild: true")) {
          currentEntry.requiresBuild = true;
        }
        const tbMatch = trimmed.match(/tarball:\s*['"]?([^\s'"{}]+)/);
        if (tbMatch && tbMatch[1]) {
          currentEntry.tarballUrl = tbMatch[1];
        }
      }
    }

    flushCurrent();
    return entries;
  },
};

// --- YARN ---

interface YarnEntry {
  header: string[];
  version: string | null;
}

export const berryPatchTarget = (spec: string): string | null => {
  const patchIdx = spec.indexOf("patch:");
  if (patchIdx === -1) return null;
  const afterPatch = spec.slice(patchIdx + "patch:".length);
  const hashIdx = afterPatch.indexOf("#");
  const rawTarget = hashIdx !== -1 ? afterPatch.slice(0, hashIdx) : afterPatch;
  try {
    return decodeURIComponent(rawTarget);
  } catch {
    return null;
  }
};

export const classifyBerrySpec = (spec: string): LockEntry["source"] => {
  const atIdx = spec.startsWith("@") ? spec.indexOf("@", spec.indexOf("/") + 1) : spec.indexOf("@");
  const specPart = atIdx !== -1 ? spec.slice(atIdx + 1) : spec;

  if (
    specPart.startsWith("workspace:") ||
    spec.includes("@workspace:") ||
    spec.startsWith("workspace:")
  ) {
    return "workspace";
  }
  if (specPart.startsWith("file:") || specPart.startsWith("portal:")) {
    return "file";
  }
  if (specPart.startsWith("link:")) {
    return "link";
  }
  if (
    specPart.startsWith("git+") ||
    specPart.startsWith("git://") ||
    specPart.startsWith("git@") ||
    specPart.startsWith("github:")
  ) {
    return "git";
  }
  if (specPart.startsWith("http://") || specPart.startsWith("https://")) {
    return "url";
  }
  if (specPart.startsWith("patch:")) {
    const target = berryPatchTarget(specPart);
    if (target) {
      return classifyBerrySpec(target);
    }
    return "file";
  }
  return "registry";
};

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
  entries(text: string): LockEntry[] | null {
    const isBerry = text.includes("__metadata:");
    const lines = text.split("\n");
    const entries: LockEntry[] = [];

    let currentDescriptors: string[] | null = null;
    let currentLine = 0;
    let currentVersion: string | null = null;
    let currentVersionLine: number | null = null;
    let currentResolution: string | null = null;
    let currentResolved: string | null = null;

    const flushCurrent = () => {
      if (!currentDescriptors || currentDescriptors.length === 0) return;

      let name: string | undefined;
      if (currentResolution) {
        if (currentResolution.includes("@patch:")) {
          name = splitPackageNameAndVersion(currentResolution).name;
        } else if (currentResolution.includes("@npm:")) {
          const atNpmIdx = currentResolution.indexOf("@npm:");
          name = currentResolution.slice(0, atNpmIdx);
        } else {
          name = splitPackageNameAndVersion(currentResolution).name;
        }
      }
      if (!name) {
        for (const desc of currentDescriptors) {
          const atNpmIdx = desc.indexOf("@npm:");
          if (atNpmIdx !== -1) {
            const target = desc.slice(atNpmIdx + "@npm:".length);
            name = splitPackageNameAndVersion(target).name;
            break;
          }
        }
      }
      if (!name) {
        name = splitPackageNameAndVersion(currentDescriptors[0] ?? "").name;
      }

      let source: LockEntry["source"] = "registry";
      for (const desc of currentDescriptors) {
        const classified = classifyBerrySpec(desc);
        if (classified !== "registry") {
          source = classified;
          break;
        }
      }
      if (source === "registry" && currentResolution) {
        const classified = classifyBerrySpec(currentResolution);
        if (classified !== "registry") {
          source = classified;
        }
      }
      if (source === "registry" && currentResolved) {
        if (
          currentResolved.startsWith("git+") ||
          currentResolved.startsWith("git://") ||
          currentResolved.startsWith("git@")
        ) {
          source = "git";
        } else if (currentResolved.startsWith("file:")) {
          source = "file";
        }
      }

      const version = currentVersion ? normalizeLockedVersion(currentVersion) : "";
      if (source === "registry" && (!version || !semver.valid(version))) {
        source = "file";
      }
      const versionLine = currentVersionLine ?? currentLine;
      const registryHost = isBerry ? null : extractRegistryHost(currentResolved);

      entries.push({
        name,
        version,
        line: currentLine,
        versionLine,
        source,
        registryHost,
        installScripts: null,
      });

      currentDescriptors = null;
      currentLine = 0;
      currentVersion = null;
      currentVersionLine = null;
      currentResolution = null;
      currentResolved = null;
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === undefined || line.startsWith("#") || line.trim().length === 0) continue;

      if (!line.startsWith(" ") && !line.startsWith("\t") && line.trimEnd().endsWith(":")) {
        flushCurrent();

        const rawHeader = line.trimEnd().slice(0, -1).trim();
        if (rawHeader === "__metadata") {
          continue;
        }

        currentDescriptors = rawHeader.split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, ""));
        currentLine = i + 1;
      } else if (currentDescriptors) {
        if (!currentVersion) {
          const m = line.match(/^\s+version:?\s*['"]?([^'"\s]+)['"]?/);
          if (m && m[1]) {
            currentVersion = m[1];
            currentVersionLine = i + 1;
          }
        }
        if (!currentResolution) {
          const m = line.match(/^\s+resolution:\s*['"]?([^'"\s]+)['"]?/);
          if (m && m[1]) {
            currentResolution = m[1];
          }
        }
        if (!currentResolved) {
          const m = line.match(/^\s+resolved:?\s*['"]?([^'"\s]+)['"]?/);
          if (m && m[1]) {
            currentResolved = m[1];
          }
        }
      }
    }

    flushCurrent();
    return entries;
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
    for (const sec of sectionsWithDeclaredFirst(dep.section, DEP_SECTIONS)) {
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
  entries(text: string): LockEntry[] | null {
    let parsed: unknown;
    try {
      const errors: jsonc.ParseError[] = [];
      parsed = jsonc.parse(text, errors, { allowTrailingComma: true });
      if (errors.length > 0 || !isRecord(parsed)) return null;
    } catch {
      return null;
    }

    const tree = jsonc.parseTree(text);
    if (!tree || tree.type !== "object" || !tree.children) return null;

    const packagesProp = tree.children.find(
      (child) => child.type === "property" && child.children?.[0]?.value === "packages",
    );
    if (
      !packagesProp ||
      !packagesProp.children?.[1] ||
      packagesProp.children[1].type !== "object"
    ) {
      return [];
    }

    const starts = computeLineStarts(text);
    const entries: LockEntry[] = [];
    const packagesNode = packagesProp.children[1];
    if (!packagesNode.children) return [];

    for (const pkgProp of packagesNode.children) {
      if (pkgProp.type !== "property" || !pkgProp.children || pkgProp.children.length < 2) continue;
      const keyNode = pkgProp.children[0];
      const valNode = pkgProp.children[1];
      if (!keyNode || !valNode) continue;
      if (valNode.type !== "array" || !valNode.children || valNode.children.length === 0) continue;

      const line = offsetToLine(starts, keyNode.offset);
      const firstElem =
        typeof valNode.children[0]?.value === "string" ? valNode.children[0].value : "";
      const secondElem =
        typeof valNode.children[1]?.value === "string" ? valNode.children[1].value : "";
      // Bun gives a registry package a string in slot two (its registry URL, ""
      // for the default); git, tarball and path entries have an object there.
      const registryShaped = valNode.children[1]?.type === "string";

      let source: LockEntry["source"] = "registry";
      const atIdx = firstElem.startsWith("@")
        ? firstElem.indexOf("@", firstElem.indexOf("/") + 1)
        : firstElem.indexOf("@");
      const target = atIdx !== -1 ? firstElem.slice(atIdx + 1) : firstElem;
      // Schemes are case-insensitive (`HTTPS://` is `https://`).
      const location = target.toLowerCase();

      if (firstElem.includes("@workspace:") || target.startsWith("workspace:")) {
        source = "workspace";
      } else if (registryShaped && semver.valid(target)) {
        // A registry version, however it reads: `1.2.3-beta.tgz` is no tarball.
        source = "registry";
      } else if (
        location.startsWith("file:") ||
        location.startsWith("portal:") ||
        location.startsWith(".") ||
        location.startsWith("/") ||
        location.endsWith(".tgz") ||
        location.endsWith(".tar.gz")
      ) {
        source = "file";
      } else if (location.startsWith("link:")) {
        source = "link";
      } else if (
        location.startsWith("git+") ||
        location.startsWith("git://") ||
        location.startsWith("github:") ||
        isGitHubResolution(location)
      ) {
        source = "git";
      } else if (location.startsWith("http://") || location.startsWith("https://")) {
        source = "url";
      } else if (!registryShaped) {
        // No registry slot: a local path or tarball, whatever its text looks like.
        source = "file";
      }

      let name: string;
      let version: string;
      if (source === "workspace") {
        name = firstElem.split("@workspace:")[0] ?? firstElem;
        version = "";
      } else {
        const extracted = splitPackageNameAndVersion(firstElem);
        name = extracted.name;
        version = normalizeLockedVersion(extracted.rawVersion);
      }

      if (source === "registry" && !isRegistryEntry(name, version)) {
        source = "file";
      }

      const registryHost = secondElem ? extractRegistryHost(secondElem) : null;

      entries.push({
        name,
        version,
        line,
        versionLine: line,
        source,
        registryHost,
        installScripts: null,
      });
    }

    return entries;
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
  entries(text: string): LockEntry[] | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (!isRecord(parsed)) return null;
    if (parsed.version === "3" || Number(parsed.version) < 4) {
      return null;
    }

    const tree = jsonc.parseTree(text);
    if (!tree || tree.type !== "object" || !tree.children) return null;

    const npmProp = tree.children.find(
      (child) => child.type === "property" && child.children?.[0]?.value === "npm",
    );
    if (!npmProp || !npmProp.children?.[1] || npmProp.children[1].type !== "object") {
      return [];
    }

    const starts = computeLineStarts(text);
    const entries: LockEntry[] = [];
    const npmNode = npmProp.children[1];
    if (!npmNode.children) return [];

    for (const prop of npmNode.children) {
      if (prop.type !== "property" || !prop.children || prop.children.length < 2) continue;
      const keyNode = prop.children[0];
      if (!keyNode) continue;
      const key = String(keyNode.value);
      const line = offsetToLine(starts, keyNode.offset);

      const { name, rawVersion } = splitPackageNameAndVersion(key);
      const version = normalizeLockedVersion(rawVersion);

      entries.push({
        name,
        version,
        line,
        versionLine: line,
        source: "registry",
        registryHost: null,
        installScripts: null,
      });
    }

    return entries;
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
