import semver from "semver";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const depsDevPackageUrl = (name: string): string =>
  `https://api.deps.dev/v3/systems/npm/packages/${encodeURIComponent(name)}`;

export const depsDevVersionUrl = (name: string, version: string): string =>
  `https://api.deps.dev/v3/systems/npm/packages/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`;

export const depsDevVersionBatchUrl = (): string => "https://api.deps.dev/v3alpha/versionbatch";

export const depsDevProjectUrl = (projectId: string): string =>
  `https://api.deps.dev/v3/projects/${encodeURIComponent(projectId)}`;

export const npmRegistryVersionUrl = (name: string, version: string): string =>
  `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;

export const npmDownloadsUrl = (name: string): string =>
  `https://api.npmjs.org/downloads/point/last-week/${name}`;

export const osvQueryUrl = (): string => "https://api.osv.dev/v1/query";

export const osvQueryBatchUrl = (): string => "https://api.osv.dev/v1/querybatch";

export const osvVulnUrl = (id: string): string =>
  `https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`;

/** Highest non-prerelease version satisfying `range`, or null. */
export const maxSatisfying = (versions: readonly string[], range: string): string | null => {
  const nonPrerelease = versions.filter((v) => semver.prerelease(v) === null);
  return semver.maxSatisfying(nonPrerelease, range);
};

/** Lowest non-prerelease version satisfying `range`, or null. */
export const minSatisfying = (versions: readonly string[], range: string): string | null => {
  const nonPrerelease = versions.filter((v) => semver.prerelease(v) === null);
  return semver.minSatisfying(nonPrerelease, range);
};

export const parseInstallScripts = (doc: unknown): string[] => {
  if (!isRecord(doc)) return [];
  const scripts: string[] = [];
  if (isRecord(doc.scripts)) {
    if (typeof doc.scripts.preinstall === "string") scripts.push("preinstall");
    if (typeof doc.scripts.install === "string") scripts.push("install");
    if (typeof doc.scripts.postinstall === "string") scripts.push("postinstall");
  }
  if (doc.gypfile === true) {
    scripts.push("gyp");
  }
  return scripts;
};
