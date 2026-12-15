import semver from "semver";
import type {
  DependencyInsightPayload,
  DependencyScreen,
  DependencyScreenRequestItem,
  DependencySignal,
  Severity,
} from "@purr/api-types";
import { BadRequest } from "../../scope.ts";
import type { Fetched } from "../fetch.ts";
import { isExistingPackageName } from "./specs.ts";
import {
  depsDevPackageUrl,
  depsDevProjectUrl,
  depsDevVersionUrl,
  maxSatisfying,
  minSatisfying,
  npmDownloadsUrl,
} from "./registry.ts";
import { advisoriesFor, installScriptsFor, versionFactsFor, type AdvisoriesFact } from "./facts.ts";
import {
  computeFixedByChange,
  markIntroducedAdvisories,
  mergeAdvisories,
  upgradeFixingAll,
} from "../advisories.ts";
import type { EcosystemInsight, InsightDeps } from "../ecosystems.ts";
import type { InsightQuery } from "../insight.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const DAY = 24 * 60 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;

interface ReducedPackage {
  latest: string | null;
  latestPublishedAt: string | null;
  firstPublishedAt: string | null;
  versions: { v: string; publishedAt: string | null; deprecated: string | null }[];
}

interface ReducedVersion {
  publishedAt: string | null;
  isDeprecated: boolean;
  deprecatedReason: string;
  licenses: string[];
  relatedProjects: {
    projectKey?: { id?: string };
    relationProvenance?: string;
    relationType?: string;
  }[];
}

interface ReducedProject {
  starsCount: number | null;
  forksCount: number | null;
  openIssuesCount: number | null;
  scorecard: { score: number; maintained: number | null; date: string } | null;
}

/** One version's advisory scan; `fact` is missing when the scan never answered. */
interface AdvisoryScan {
  name: string;
  version: string;
  fact: AdvisoriesFact | undefined;
}

const mergedScan = (scan: AdvisoryScan | null): DependencyInsightPayload["advisories"] =>
  scan?.fact ? mergeAdvisories(scan.fact.records, scan.name, scan.version) : [];
const wholeScan = (scan: AdvisoryScan | null): boolean => !scan || scan.fact?.complete === true;

/**
 * A version's advisories and, against the previous version's, which are new
 * and which the change fixed. The one owner of the comparison rule: it needs
 * both scans whole, since a failed scan reads as "no advisories".
 */
const advisoryComparison = (
  current: AdvisoryScan | null,
  previous: AdvisoryScan | null,
): {
  advisories: DependencyInsightPayload["advisories"];
  fixedByChange: DependencyInsightPayload["fixedByChange"];
  complete: boolean;
} => {
  const advisories = mergedScan(current);
  const prevAdvisories = mergedScan(previous);
  const complete = wholeScan(current) && wholeScan(previous);
  const comparable = previous !== null && complete;
  markIntroducedAdvisories(advisories, prevAdvisories, comparable);
  const fixedByChange = computeFixedByChange(advisories, prevAdvisories, comparable);
  return { advisories, fixedByChange, complete };
};

export const validateNpmQuery = (query: InsightQuery): void => {
  if (!isExistingPackageName(query.name)) {
    throw new BadRequest("invalid package name");
  }
  if (query.version !== null && query.version !== "") {
    if (!semver.valid(query.version)) {
      throw new BadRequest("invalid version");
    }
  }
  if (typeof query.range !== "string" || query.range.length > 256) {
    throw new BadRequest("invalid range");
  }
  if (
    query.previousVersion !== undefined &&
    query.previousVersion !== null &&
    query.previousVersion !== ""
  ) {
    if (!semver.valid(query.previousVersion)) {
      throw new BadRequest("invalid previousVersion");
    }
  }
  if (
    query.previousRange !== undefined &&
    query.previousRange !== null &&
    query.previousRange !== ""
  ) {
    if (typeof query.previousRange !== "string" || query.previousRange.length > 256) {
      throw new BadRequest("invalid previousRange");
    }
  }
};

export interface NpmSignalFacts {
  name: string;
  version?: string | null;
  range?: string | null;
  advisories?: readonly {
    malicious?: boolean;
    severity?: Severity | null;
    introduced?: boolean;
  }[];
  fixedByChange?: readonly unknown[];
  versionNotFound?: boolean;
  noMatchingVersion?: boolean;
  deprecated?: string | null;
  installScripts?: boolean | readonly string[] | null;
}

export const npmSignals = (facts: NpmSignalFacts): DependencySignal[] => {
  const signals: DependencySignal[] = [];

  // a) malicious
  if (facts.advisories && facts.advisories.some((a) => a.malicious)) {
    signals.push({
      kind: "malicious",
      level: "alert",
      text: "Malicious",
      detail: null,
    });
  }

  // b) vulnerable
  const nonMalicious = (facts.advisories ?? []).filter((a) => !a.malicious);
  if (nonMalicious.length > 0) {
    const hasAlert = nonMalicious.some((a) => a.severity === "CRITICAL" || a.severity === "HIGH");
    const level: "alert" | "caution" = hasAlert ? "alert" : "caution";
    const n = nonMalicious.length;
    const c = nonMalicious.filter((a) => a.severity === "CRITICAL").length;
    const h = nonMalicious.filter((a) => a.severity === "HIGH").length;
    const countText = n === 1 ? "1 vulnerability" : `${n} vulnerabilities`;
    let text = countText;
    if (c > 0) {
      text = `${countText} · ${c} critical`;
    } else if (h > 0) {
      text = `${countText} · ${h} high`;
    }
    if (nonMalicious.some((a) => a.introduced)) {
      text = `${text} · new`;
    }
    signals.push({
      kind: "vulnerable",
      level,
      text,
      detail: null,
    });
  }

  // c) not-found
  if (facts.versionNotFound) {
    signals.push({
      kind: "not-found",
      level: "caution",
      text: "Version not on npm",
      detail: `${facts.name}@${facts.version ?? ""} is not on the npm registry (unpublished)`,
    });
  } else if (facts.noMatchingVersion) {
    signals.push({
      kind: "not-found",
      level: "caution",
      text: "No matching version",
      detail: `No published version matches ${facts.range ?? ""}`,
    });
  }

  // d) deprecated
  if (facts.deprecated !== null && facts.deprecated !== undefined) {
    signals.push({
      kind: "deprecated",
      level: "caution",
      text: "Deprecated",
      detail: facts.deprecated || null,
    });
  }

  // e) install-scripts
  if (facts.installScripts) {
    let detail: string | null = null;
    let hasScripts = false;
    if (Array.isArray(facts.installScripts)) {
      if (facts.installScripts.length > 0) {
        hasScripts = true;
        detail = facts.installScripts.join(", ");
      }
    } else if (facts.installScripts === true) {
      hasScripts = true;
      detail = null;
    }
    if (hasScripts) {
      signals.push({
        kind: "install-scripts",
        level: "caution",
        text: "Install script",
        detail,
      });
    }
  }

  // f) fixes-vulnerabilities
  if (facts.fixedByChange && facts.fixedByChange.length > 0) {
    const count = facts.fixedByChange.length;
    signals.push({
      kind: "fixes-vulnerabilities",
      level: "good",
      text: `Fixes ${count} ${count === 1 ? "vulnerability" : "vulnerabilities"}`,
      detail: null,
    });
  }

  return signals;
};

export const npmInsight = async (
  query: InsightQuery,
  deps: InsightDeps,
): Promise<DependencyInsightPayload> => {
  const { outbound, cache } = deps;
  const fresh = query.fresh;
  const unavailableSet = new Set<string>();

  // 1. Fetch package metadata
  const pkgKey = `pkg:npm:${query.name}`;
  const fetchPkg = cache.get<ReducedPackage>(pkgKey, DAY, async () => {
    const url = depsDevPackageUrl(query.name);
    const res = await outbound.json<unknown>(url, { fresh });
    if (res.kind === "not-found") return { kind: "not-found" };
    if (res.kind === "unavailable") return { kind: "unavailable" };

    if (!isRecord(res.value) || !Array.isArray(res.value.versions)) {
      return { kind: "unavailable" };
    }

    const rawVersions = res.value.versions;
    const sorted = rawVersions.toSorted((a, b) => {
      const atA = isRecord(a) && typeof a.publishedAt === "string" ? Date.parse(a.publishedAt) : 0;
      const atB = isRecord(b) && typeof b.publishedAt === "string" ? Date.parse(b.publishedAt) : 0;
      return (atA || 0) - (atB || 0);
    });

    const firstPublishedAt =
      sorted.length > 0 && isRecord(sorted[0]) && typeof sorted[0].publishedAt === "string"
        ? sorted[0].publishedAt
        : null;

    const def =
      rawVersions.find((v) => isRecord(v) && v.isDefault === true) ??
      rawVersions[rawVersions.length - 1];

    const latest =
      isRecord(def) && isRecord(def.versionKey) && typeof def.versionKey.version === "string"
        ? def.versionKey.version
        : null;

    const latestPublishedAt =
      isRecord(def) && typeof def.publishedAt === "string" ? def.publishedAt : null;

    const versions: ReducedPackage["versions"] = [];
    for (const v of rawVersions) {
      if (!isRecord(v) || !isRecord(v.versionKey) || typeof v.versionKey.version !== "string") {
        continue;
      }
      const verStr = v.versionKey.version;
      const pubAt = typeof v.publishedAt === "string" ? v.publishedAt : null;
      const isDep = v.isDeprecated === true;
      const depReason = typeof v.deprecatedReason === "string" ? v.deprecatedReason : "";
      versions.push({
        v: verStr,
        publishedAt: pubAt,
        deprecated: isDep ? depReason : null,
      });
    }

    return {
      kind: "ok",
      value: {
        latest,
        latestPublishedAt,
        firstPublishedAt,
        versions,
      },
    };
  });

  let assessedVersion: string | null = null;
  let versionSource: "given" | "range" = "range";
  let noMatchingVersion = false;

  let assessedPrevVersion: string | null = null;
  if (
    query.previousVersion !== undefined &&
    query.previousVersion !== null &&
    query.previousVersion !== ""
  ) {
    assessedPrevVersion = semver.valid(query.previousVersion);
  }

  const runVersionFetches = (targetVersion: string, prevVer: string | null) => {
    const verKey = `ver:npm:${query.name}@${targetVersion}`;
    const dlKey = `dl:npm:${query.name}`;

    const fetchVer = cache.get<ReducedVersion>(
      verKey,
      (res) => (res.kind === "not-found" ? ONE_HOUR : DAY),
      async () => {
        const url = depsDevVersionUrl(query.name, targetVersion);
        const res = await outbound.json<unknown>(url, { fresh });
        if (res.kind === "not-found") return { kind: "not-found" };
        if (res.kind !== "ok" || !isRecord(res.value)) return { kind: "unavailable" };

        const publishedAt =
          typeof res.value.publishedAt === "string" ? res.value.publishedAt : null;
        const isDeprecated = !!res.value.isDeprecated;
        const deprecatedReason =
          typeof res.value.deprecatedReason === "string" ? res.value.deprecatedReason : "";
        const licenses = Array.isArray(res.value.licenses)
          ? res.value.licenses.filter((l): l is string => typeof l === "string")
          : [];
        // oxlint-disable-next-line no-unsafe-type-assertion -- API structure
        const relatedProjects = Array.isArray(res.value.relatedProjects)
          ? // oxlint-disable-next-line no-unsafe-type-assertion -- API structure
            (res.value.relatedProjects as ReducedVersion["relatedProjects"])
          : [];

        return {
          kind: "ok",
          value: {
            publishedAt,
            isDeprecated,
            deprecatedReason,
            licenses,
            relatedProjects,
          },
        };
      },
    );

    const fetchDownloads = cache.get<number | null>(dlKey, DAY, async () => {
      const url = npmDownloadsUrl(query.name);
      const res = await outbound.json<unknown>(url, { fresh });
      if (res.kind !== "ok" || !isRecord(res.value)) return { kind: "unavailable" };
      if (res.value.error !== undefined) return { kind: "ok", value: null };
      if (typeof res.value.downloads === "number") {
        return { kind: "ok", value: res.value.downloads };
      }
      return { kind: "ok", value: null };
    });

    const advisoryLookups = [{ name: query.name, version: targetVersion }];
    if (prevVer) {
      advisoryLookups.push({ name: query.name, version: prevVer });
    }

    return Promise.all([
      advisoriesFor(advisoryLookups, deps, { fresh }),
      versionFactsFor([{ name: query.name, version: targetVersion }], deps, { fresh }),
      installScriptsFor(query.name, targetVersion, deps, { fresh }),
      fetchVer,
      fetchDownloads,
    ]);
  };

  let versionFetchesPromise: ReturnType<typeof runVersionFetches> | null = null;

  if (query.version !== null && query.version !== "") {
    assessedVersion = query.version;
    versionSource = "given";
    versionFetchesPromise = runVersionFetches(assessedVersion, assessedPrevVersion);
  }

  const pkgRes = await fetchPkg;

  if (pkgRes.kind === "not-found") {
    return {
      ecosystem: "npm",
      name: query.name,
      version: query.version,
      versionSource: query.version ? "given" : "range",
      publishedAt: null,
      latestVersion: null,
      latestPublishedAt: null,
      deprecated: null,
      license: null,
      repo: null,
      advisories: [],
      fixedByChange: [],
      endOfLife: [],
      links: [
        { label: "npm", url: `https://www.npmjs.com/package/${query.name}` },
        {
          label: "deps.dev",
          url: `https://deps.dev/npm/${encodeURIComponent(query.name)}${query.version ? `/${encodeURIComponent(query.version)}` : ""}`,
        },
      ],
      details: {
        kind: "npm",
        weeklyDownloads: null,
        firstPublishedAt: null,
        installScripts: null,
        rangeMinVersion: null,
        rangeMinPublishedAt: null,
      },
      signals: [{ kind: "not-found", level: "caution", text: "Not on npm", detail: null }],
      unavailable: [],
      notFound: true,
      versionNotFound: false,
      noMatchingVersion: false,
    };
  }

  if (pkgRes.kind === "unavailable") {
    unavailableSet.add("deps.dev");
  }

  // 2. Resolve version if not given
  if (!assessedVersion) {
    versionSource = "range";
    if (pkgRes.kind === "ok") {
      const candidateVersions = pkgRes.value.versions
        .filter((v) => semver.prerelease(v.v) === null)
        .map((v) => v.v);
      const matched = maxSatisfying(candidateVersions, query.range);
      if (matched !== null) {
        assessedVersion = matched;
      } else {
        const exact = semver.valid(query.range);
        if (exact !== null) {
          assessedVersion = exact;
          noMatchingVersion = false;
        } else {
          noMatchingVersion = true;
        }
      }
    }
  }

  if (
    !assessedPrevVersion &&
    query.previousRange !== undefined &&
    query.previousRange !== null &&
    query.previousRange !== ""
  ) {
    if (pkgRes.kind === "ok") {
      const candidateVersions = pkgRes.value.versions
        .filter((v) => semver.prerelease(v.v) === null)
        .map((v) => v.v);
      const matchedPrev = maxSatisfying(candidateVersions, query.previousRange);
      if (matchedPrev !== null) {
        assessedPrevVersion = matchedPrev;
      } else {
        assessedPrevVersion = semver.valid(query.previousRange);
      }
    }
  }

  if (!versionFetchesPromise && assessedVersion) {
    versionFetchesPromise = runVersionFetches(assessedVersion, assessedPrevVersion);
  }

  // 3. Parallel calls for assessed version
  let versionDoc: Fetched<ReducedVersion> = { kind: "unavailable" };
  let scriptsDoc: Fetched<string[]> = { kind: "unavailable" };
  let downloadsDoc: Fetched<number | null> = { kind: "unavailable" };
  let advisories: DependencyInsightPayload["advisories"] = [];
  let fixedByChange: DependencyInsightPayload["fixedByChange"] = [];
  let deprecated: string | null = null;
  let versionPublishedAt: string | null = null;
  let versionNotFound = false;

  if (versionFetchesPromise) {
    const [advisoriesMap, versionFactsMap, sDoc, vDoc, dDoc] = await versionFetchesPromise;

    versionDoc = vDoc;
    scriptsDoc = sDoc;
    downloadsDoc = dDoc;

    versionNotFound = scriptsDoc.kind === "not-found";

    if (
      versionDoc.kind === "unavailable" ||
      (versionDoc.kind === "not-found" && !versionNotFound)
    ) {
      unavailableSet.add("deps.dev");
    }
    if (scriptsDoc.kind === "unavailable") unavailableSet.add("npm registry");
    if (downloadsDoc.kind === "unavailable") unavailableSet.add("npm downloads");

    let prevScan: AdvisoryScan | null = null;
    if (assessedPrevVersion) {
      let prevFact = advisoriesMap.get(`${query.name}@${assessedPrevVersion}`);
      if (!prevFact) {
        const extraAdv = await advisoriesFor(
          [{ name: query.name, version: assessedPrevVersion }],
          deps,
          { fresh },
        );
        prevFact = extraAdv.get(`${query.name}@${assessedPrevVersion}`);
      }
      prevScan = { name: query.name, version: assessedPrevVersion, fact: prevFact };
    }
    const comparison = advisoryComparison(
      {
        name: query.name,
        version: assessedVersion ?? "",
        fact: advisoriesMap.get(`${query.name}@${assessedVersion}`),
      },
      prevScan,
    );
    if (!comparison.complete) unavailableSet.add("osv");
    advisories = comparison.advisories;
    fixedByChange = comparison.fixedByChange;

    const vf = versionFactsMap.get(`${query.name}@${assessedVersion}`);
    if (vf === "unavailable") {
      unavailableSet.add("deps.dev");
    } else if (vf && typeof vf === "object") {
      deprecated = vf.deprecated;
      versionPublishedAt = vf.publishedAt;
    }
    if (!versionPublishedAt && versionDoc.kind === "ok") {
      versionPublishedAt = versionDoc.value.publishedAt;
    }
  }

  // 4. Project lookup if repo is found
  let repo: DependencyInsightPayload["repo"] = null;
  if (versionDoc.kind === "ok" && versionDoc.value.relatedProjects.length > 0) {
    const related = versionDoc.value.relatedProjects;
    const slsa = related.find(
      (p) => p.relationType === "SOURCE_REPO" && p.relationProvenance === "SLSA_ATTESTATION",
    );
    const unverified = related.find(
      (p) => p.relationType === "SOURCE_REPO" && p.relationProvenance === "UNVERIFIED_METADATA",
    );

    let chosenProj: { id: string; trust: "verified" | "claimed" } | null = null;
    if (slsa && slsa.projectKey && typeof slsa.projectKey.id === "string") {
      chosenProj = { id: slsa.projectKey.id, trust: "verified" };
    } else if (
      unverified &&
      unverified.projectKey &&
      typeof unverified.projectKey.id === "string"
    ) {
      chosenProj = { id: unverified.projectKey.id, trust: "claimed" };
    }

    if (chosenProj) {
      const trust = chosenProj.trust;
      const projKey = `proj:${chosenProj.id}`;
      const projRes = await cache.get<ReducedProject>(projKey, DAY, async () => {
        const url = depsDevProjectUrl(chosenProj.id);
        const res = await outbound.json<unknown>(url, { fresh });
        if (res.kind === "not-found") return { kind: "not-found" };
        if (res.kind !== "ok" || !isRecord(res.value)) return { kind: "unavailable" };

        const starsCount = typeof res.value.starsCount === "number" ? res.value.starsCount : null;
        const forksCount = typeof res.value.forksCount === "number" ? res.value.forksCount : null;
        const openIssuesCount =
          typeof res.value.openIssuesCount === "number" ? res.value.openIssuesCount : null;

        let scorecard: ReducedProject["scorecard"] = null;
        if (isRecord(res.value.scorecard)) {
          const sc = res.value.scorecard;
          const overallScore = typeof sc.overallScore === "number" ? sc.overallScore : null;
          const date = typeof sc.date === "string" ? sc.date : "";
          let maintained: number | null = null;
          if (Array.isArray(sc.checks)) {
            const maintCheck = sc.checks.find(
              (c) => isRecord(c) && c.name === "Maintained" && typeof c.score === "number",
            );
            if (maintCheck && isRecord(maintCheck) && typeof maintCheck.score === "number") {
              maintained = maintCheck.score;
            }
          }
          if (overallScore !== null) {
            scorecard = { score: overallScore, maintained, date };
          }
        }

        return {
          kind: "ok",
          value: { starsCount, forksCount, openIssuesCount, scorecard },
        };
      });

      if (projRes.kind === "ok") {
        repo = {
          url: `https://${chosenProj.id}`,
          trust,
          stars: projRes.value.starsCount,
          forks: projRes.value.forksCount,
          openIssues: projRes.value.openIssuesCount,
          scorecard: projRes.value.scorecard,
        };
      }
    }
  }

  // 6. Facts
  const latestVersion = pkgRes.kind === "ok" ? pkgRes.value.latest : null;
  const latestPublishedAt = pkgRes.kind === "ok" ? pkgRes.value.latestPublishedAt : null;
  const firstPublishedAt = pkgRes.kind === "ok" ? pkgRes.value.firstPublishedAt : null;

  let rangeMinVersion: string | null = null;
  let rangeMinPublishedAt: string | null = null;
  if (versionSource === "range" && pkgRes.kind === "ok" && semver.validRange(query.range) !== "*") {
    const candidateVersions = pkgRes.value.versions.map((v) => v.v);
    const minVer = minSatisfying(candidateVersions, query.range);
    if (minVer !== null && minVer !== assessedVersion) {
      const foundMin = pkgRes.value.versions.find((v) => v.v === minVer);
      if (foundMin) {
        rangeMinVersion = foundMin.v;
        rangeMinPublishedAt = foundMin.publishedAt;
      }
    }
  }

  const license =
    versionDoc.kind === "ok" && versionDoc.value.licenses.length > 0
      ? versionDoc.value.licenses.join(" OR ")
      : null;
  const installScripts = scriptsDoc.kind === "ok" ? scriptsDoc.value : null;
  const weeklyDownloads = downloadsDoc.kind === "ok" ? downloadsDoc.value : null;

  // 7. Signals
  const signals = npmSignals({
    name: query.name,
    version: assessedVersion ?? query.version,
    range: query.range,
    advisories,
    fixedByChange,
    versionNotFound,
    noMatchingVersion,
    deprecated,
    installScripts,
  });

  const registryUrl = `https://www.npmjs.com/package/${query.name}`;
  const depsDevUrl = `https://deps.dev/npm/${encodeURIComponent(query.name)}${assessedVersion ? `/${encodeURIComponent(assessedVersion)}` : ""}`;

  const links: { label: string; url: string }[] = [
    { label: "npm", url: registryUrl },
    { label: "deps.dev", url: depsDevUrl },
  ];
  if (repo) {
    links.push({ label: "Repository", url: repo.url });
  }
  if (advisories.length > 0) {
    links.push({
      label: "OSV",
      url: `https://osv.dev/list?ecosystem=npm&q=${encodeURIComponent(query.name)}`,
    });
  }

  const unavailable = Array.from(unavailableSet);

  return {
    ecosystem: "npm",
    name: query.name,
    version: assessedVersion,
    versionSource,
    publishedAt: versionPublishedAt,
    latestVersion,
    latestPublishedAt,
    deprecated,
    license,
    repo,
    advisories,
    upgradeTo: upgradeFixingAll(advisories),
    fixedByChange,
    endOfLife: [],
    links,
    details: {
      kind: "npm",
      weeklyDownloads,
      firstPublishedAt,
      installScripts,
      rangeMinVersion,
      rangeMinPublishedAt,
    },
    signals,
    unavailable,
    notFound: false,
    versionNotFound,
    noMatchingVersion,
  };
};

export const npmScreen = async (
  items: readonly DependencyScreenRequestItem[],
  deps: InsightDeps,
): Promise<DependencyScreen[]> => {
  if (items.length === 0) return [];

  const advisoryLookups: { name: string; version: string }[] = [];
  const versionLookups: { name: string; version: string }[] = [];

  for (const item of items) {
    if (item.lookup.version) {
      advisoryLookups.push({ name: item.lookup.name, version: item.lookup.version });
      versionLookups.push({ name: item.lookup.name, version: item.lookup.version });
    }
    if (item.previousLookup?.version) {
      advisoryLookups.push({
        name: item.previousLookup.name,
        version: item.previousLookup.version,
      });
    }
  }

  const [advisoriesMap, versionFactsMap] = await Promise.all([
    advisoriesFor(advisoryLookups, deps),
    versionFactsFor(versionLookups, deps),
  ]);

  const scriptsDocPromises = new Map<string, Promise<Fetched<string[]>>>();
  for (const item of items) {
    const name = item.lookup.name;
    const version = item.lookup.version;
    if (!version) continue;
    const vf = versionFactsMap.get(`${name}@${version}`);
    const depsDevOmitted = vf === "missing";
    const needsRegistry = typeof item.lookup.installScripts !== "boolean" || depsDevOmitted;
    if (needsRegistry) {
      const key = `${name}@${version}`;
      if (!scriptsDocPromises.has(key)) {
        scriptsDocPromises.set(key, installScriptsFor(name, version, deps));
      }
    }
  }

  const scriptsDocs = new Map<string, Fetched<string[]>>();
  await Promise.all(
    Array.from(scriptsDocPromises.entries()).map(async ([key, p]) => {
      const doc = await p;
      scriptsDocs.set(key, doc);
    }),
  );

  return items.map((item) => {
    const name = item.lookup.name;
    const version = item.lookup.version;
    const itemUnavailable = new Set<string>();

    const previous = item.previousLookup?.version ? item.previousLookup : null;
    const { advisories, fixedByChange, complete } = advisoryComparison(
      version ? { name, version, fact: advisoriesMap.get(`${name}@${version}`) } : null,
      previous?.version
        ? {
            name: previous.name,
            version: previous.version,
            fact: advisoriesMap.get(`${previous.name}@${previous.version}`),
          }
        : null,
    );
    if (!complete) itemUnavailable.add("osv");

    let deprecated: string | null = null;
    if (version) {
      const vf = versionFactsMap.get(`${name}@${version}`);
      if (vf === "unavailable") {
        itemUnavailable.add("deps.dev");
      } else if (vf && typeof vf === "object") {
        deprecated = vf.deprecated;
      }
    }

    let versionNotFound = false;
    let installScripts: boolean | readonly string[] | null = null;

    if (version) {
      const scriptsDoc = scriptsDocs.get(`${name}@${version}`);
      if (scriptsDoc) {
        if (scriptsDoc.kind === "not-found") {
          versionNotFound = true;
        } else if (scriptsDoc.kind === "unavailable") {
          itemUnavailable.add("npm");
        }
        if (typeof item.lookup.installScripts === "boolean") {
          installScripts = item.lookup.installScripts;
        } else {
          installScripts = scriptsDoc.kind === "ok" ? scriptsDoc.value : null;
        }
      } else {
        installScripts = item.lookup.installScripts ?? null;
      }
    } else {
      installScripts = item.lookup.installScripts ?? null;
    }

    const signals = npmSignals({
      name,
      version,
      range: item.lookup.range,
      advisories,
      fixedByChange,
      versionNotFound,
      deprecated,
      installScripts,
    });

    return {
      signals,
      unavailable: Array.from(itemUnavailable),
    };
  });
};

export const npmEcosystemInsight: EcosystemInsight = {
  id: "npm",
  validateQuery: validateNpmQuery,
  insight: npmInsight,
  screen: npmScreen,
};
