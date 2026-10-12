import semver from "semver";
import type { DependencyInsightPayload, DependencySignal } from "@purr/api-types";
import { BadRequest } from "../../scope.ts";
import type { Fetched } from "../fetch.ts";
import { isValidPackageName } from "./specs.ts";
import {
  depsDevPackageUrl,
  depsDevProjectUrl,
  depsDevVersionUrl,
  maxSatisfying,
  npmDownloadsUrl,
  npmRegistryVersionUrl,
  osvQueryUrl,
  parseInstallScripts,
} from "./registry.ts";
import {
  computeFixedByChange,
  markIntroducedAdvisories,
  mergeAdvisories,
  type OsvRecord,
} from "../advisories.ts";
import type { EcosystemInsight, InsightDeps } from "../ecosystems.ts";
import type { InsightQuery } from "../insight.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const DAY = 24 * 60 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;
const SIX_HOURS = 6 * 60 * 60 * 1000;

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

export const validateNpmQuery = (query: InsightQuery): void => {
  if (!isValidPackageName(query.name)) {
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
  let versionFetchesPromise: Promise<
    [Fetched<ReducedVersion>, Fetched<string[]>, Fetched<number | null>, Fetched<OsvRecord[]>]
  > | null = null;

  let assessedPrevVersion: string | null = null;
  if (
    query.previousVersion !== undefined &&
    query.previousVersion !== null &&
    query.previousVersion !== ""
  ) {
    assessedPrevVersion = semver.valid(query.previousVersion);
  }

  const fetchOsvFor = (targetVersion: string) => {
    const osvKey = `osv:${query.ecosystem}:${query.name}@${targetVersion}`;
    return cache.get<OsvRecord[]>(osvKey, SIX_HOURS, async () => {
      const allVulns: OsvRecord[] = [];
      let pageToken: string | undefined;
      let pages = 0;

      while (pages < 5) {
        const body: Record<string, unknown> = {
          package: { name: query.name, ecosystem: "npm" },
          version: targetVersion,
        };
        if (pageToken) body.page_token = pageToken;

        const res = await outbound.json<unknown>(osvQueryUrl(), { body, fresh });
        if (res.kind !== "ok" || !isRecord(res.value)) {
          return { kind: "unavailable" };
        }
        pages++;
        if (Array.isArray(res.value.vulns)) {
          for (const v of res.value.vulns) {
            if (isRecord(v) && typeof v.id === "string") {
              // oxlint-disable-next-line no-unsafe-type-assertion -- OSV payload
              allVulns.push(v as unknown as OsvRecord);
            }
          }
        }
        if (typeof res.value.next_page_token === "string" && res.value.next_page_token) {
          pageToken = res.value.next_page_token;
        } else {
          break;
        }
      }

      return { kind: "ok", value: allVulns };
    });
  };

  let prevOsvPromise: Promise<Fetched<OsvRecord[]>> | null = null;
  if (assessedPrevVersion) {
    prevOsvPromise = fetchOsvFor(assessedPrevVersion);
  }

  const startVersionFetches = (targetVersion: string) => {
    const verKey = `ver:npm:${query.name}@${targetVersion}`;
    const scriptsKey = `scripts:npm:${query.name}@${targetVersion}`;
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

    const fetchScripts = cache.get<string[]>(scriptsKey, DAY, async () => {
      const url = npmRegistryVersionUrl(query.name, targetVersion);
      const res = await outbound.json<unknown>(url, { fresh });
      if (res.kind === "not-found") return { kind: "not-found" };
      if (res.kind !== "ok") return { kind: "unavailable" };
      return { kind: "ok", value: parseInstallScripts(res.value) };
    });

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

    const fetchOsv = fetchOsvFor(targetVersion);

    return Promise.all([fetchVer, fetchScripts, fetchDownloads, fetchOsv]);
  };

  if (query.version !== null && query.version !== "") {
    assessedVersion = query.version;
    versionSource = "given";
    versionFetchesPromise = startVersionFetches(assessedVersion);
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
        versionFetchesPromise = startVersionFetches(assessedVersion);
      } else {
        const exact = semver.valid(query.range);
        if (exact !== null) {
          assessedVersion = exact;
          noMatchingVersion = false;
          versionFetchesPromise = startVersionFetches(exact);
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
    if (assessedPrevVersion) {
      prevOsvPromise = fetchOsvFor(assessedPrevVersion);
    }
  }

  // 3. Parallel calls for assessed version
  let versionDoc: Fetched<ReducedVersion> = { kind: "unavailable" };
  let scriptsDoc: Fetched<string[]> = { kind: "unavailable" };
  let downloadsDoc: Fetched<number | null> = { kind: "unavailable" };
  let osvDoc: Fetched<OsvRecord[]> = { kind: "unavailable" };
  let versionNotFound = false;

  if (versionFetchesPromise) {
    const [vDoc, sDoc, dDoc, oDoc] = await versionFetchesPromise;
    versionDoc = vDoc;
    scriptsDoc = sDoc;
    downloadsDoc = dDoc;
    osvDoc = oDoc;

    versionNotFound = scriptsDoc.kind === "not-found";

    if (
      versionDoc.kind === "unavailable" ||
      (versionDoc.kind === "not-found" && !versionNotFound)
    ) {
      unavailableSet.add("deps.dev");
    }
    if (scriptsDoc.kind === "unavailable") unavailableSet.add("npm registry");
    if (downloadsDoc.kind === "unavailable") unavailableSet.add("npm downloads");
    if (osvDoc.kind === "unavailable") unavailableSet.add("osv");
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

  // 5. Advisories
  const advisories =
    osvDoc.kind === "ok" && assessedVersion
      ? mergeAdvisories(osvDoc.value, query.name, assessedVersion)
      : [];

  let prevAdvisories: DependencyInsightPayload["advisories"] = [];
  if (prevOsvPromise && assessedPrevVersion) {
    const prevOsvDoc = await prevOsvPromise;
    if (prevOsvDoc.kind === "ok") {
      prevAdvisories = mergeAdvisories(prevOsvDoc.value, query.name, assessedPrevVersion);
    }
  }

  markIntroducedAdvisories(advisories, prevAdvisories, assessedPrevVersion !== null);
  const fixedByChange = computeFixedByChange(
    advisories,
    prevAdvisories,
    assessedPrevVersion !== null,
  );

  // 6. Facts
  const latestVersion = pkgRes.kind === "ok" ? pkgRes.value.latest : null;
  const latestPublishedAt = pkgRes.kind === "ok" ? pkgRes.value.latestPublishedAt : null;
  const firstPublishedAt = pkgRes.kind === "ok" ? pkgRes.value.firstPublishedAt : null;

  const versionPublishedAt = versionDoc.kind === "ok" ? versionDoc.value.publishedAt : null;
  const deprecated =
    versionDoc.kind === "ok" && versionDoc.value.isDeprecated
      ? versionDoc.value.deprecatedReason || ""
      : null;
  const license =
    versionDoc.kind === "ok" && versionDoc.value.licenses.length > 0
      ? versionDoc.value.licenses.join(" OR ")
      : null;
  const installScripts = scriptsDoc.kind === "ok" ? scriptsDoc.value : null;
  const weeklyDownloads = downloadsDoc.kind === "ok" ? downloadsDoc.value : null;

  // 7. Signals
  const signals: DependencySignal[] = [];

  // a) malicious
  if (advisories.some((a) => a.malicious)) {
    signals.push({
      kind: "malicious",
      level: "alert",
      text: "Malicious",
      detail: null,
    });
  }

  // b) vulnerable
  const nonMalicious = advisories.filter((a) => !a.malicious);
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
  if (versionNotFound) {
    signals.push({
      kind: "not-found",
      level: "caution",
      text: "Version not on npm",
      detail: `${query.name}@${assessedVersion ?? query.version} is not on the npm registry (unpublished)`,
    });
  } else if (noMatchingVersion) {
    signals.push({
      kind: "not-found",
      level: "caution",
      text: "No matching version",
      detail: `No published version matches ${query.range}`,
    });
  }

  // d) deprecated
  if (deprecated !== null) {
    signals.push({
      kind: "deprecated",
      level: "caution",
      text: "Deprecated",
      detail: deprecated || null,
    });
  }

  // e) install-scripts
  if (installScripts && installScripts.length > 0) {
    signals.push({
      kind: "install-scripts",
      level: "caution",
      text: "Install script",
      detail: installScripts.join(", "),
    });
  }

  // f) fixes-vulnerabilities
  if (fixedByChange.length > 0) {
    const count = fixedByChange.length;
    signals.push({
      kind: "fixes-vulnerabilities",
      level: "good",
      text: `Fixes ${count} ${count === 1 ? "vulnerability" : "vulnerabilities"}`,
      detail: null,
    });
  }

  const registryUrl = `https://www.npmjs.com/package/${query.name}`;
  const depsDevUrl = `https://deps.dev/npm/${encodeURIComponent(query.name)}${assessedVersion ? `/${encodeURIComponent(assessedVersion)}` : ""}`;

  const links: { label: string; url: string }[] = [
    { label: "npm", url: registryUrl },
    { label: "deps.dev", url: depsDevUrl },
  ];
  if (repo) {
    links.push({ label: "Repository", url: repo.url });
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
    fixedByChange,
    endOfLife: [],
    links,
    details: {
      kind: "npm",
      weeklyDownloads,
      firstPublishedAt,
      installScripts,
    },
    signals,
    unavailable,
    notFound: false,
    versionNotFound,
    noMatchingVersion,
  };
};

export const npmEcosystemInsight: EcosystemInsight = {
  id: "npm",
  validateQuery: validateNpmQuery,
  insight: npmInsight,
};
