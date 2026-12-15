import semver from "semver";
import type { AdvisorySummary, DependencyInsightPayload } from "@purr/api-types";
import { cvss3BaseScore, severityFromScore } from "./cvss.ts";

export interface OsvSeverity {
  type: string;
  score: string;
}

export interface OsvRecord {
  id: string;
  aliases?: string[];
  summary?: string;
  severity?: OsvSeverity[];
  database_specific?: { severity?: string; cwe_ids?: string[] };
  affected?: {
    package?: { name?: string; ecosystem?: string };
    severity?: OsvSeverity[] | OsvSeverity;
    ranges?: { type: string; events: Record<string, string>[] }[];
  }[];
}

export const SEVERITY_RANK: Record<string, number> = {
  CRITICAL: 4,
  HIGH: 3,
  MODERATE: 2,
  LOW: 1,
};

const getSeverityEntries = (severity: OsvSeverity[] | OsvSeverity | undefined): OsvSeverity[] => {
  if (!severity) return [];
  if (Array.isArray(severity)) return severity;
  return [severity];
};

export const extractVector = (r: OsvRecord): string | null => {
  const topList = getSeverityEntries(r.severity);
  if (topList.length > 0) {
    const v3 = topList.find((s) => s.type === "CVSS_V3");
    if (v3 && typeof v3.score === "string") return v3.score;
    const first = topList[0];
    if (first && typeof first.score === "string") return first.score;
  }
  if (r.affected && Array.isArray(r.affected)) {
    for (const aff of r.affected) {
      const affList = getSeverityEntries(aff.severity);
      const v3 = affList.find((s) => s.type === "CVSS_V3");
      if (v3 && typeof v3.score === "string") return v3.score;
    }
    for (const aff of r.affected) {
      const affList = getSeverityEntries(aff.severity);
      const first = affList[0];
      if (first && typeof first.score === "string") return first.score;
    }
  }
  return null;
};

export const isMaliciousRecord = (r: OsvRecord): boolean => {
  if (r.id.startsWith("MAL-")) return true;
  if (r.database_specific?.cwe_ids?.includes("CWE-506")) return true;
  if (r.summary && /malware|malicious/i.test(r.summary)) return true;
  return false;
};

export const advisoryMatches = (
  a: { id: string; aliases: string[] },
  b: { id: string; aliases: string[] },
): boolean => {
  if (a.id === b.id) return true;
  if (a.aliases.includes(b.id) || b.aliases.includes(a.id)) return true;
  return a.aliases.some((alias) => b.aliases.includes(alias));
};

export const sortAdvisorySummaries = (a: AdvisorySummary, b: AdvisorySummary): number => {
  const rankA = a.severity ? (SEVERITY_RANK[a.severity] ?? 0) : 0;
  const rankB = b.severity ? (SEVERITY_RANK[b.severity] ?? 0) : 0;
  if (rankA !== rankB) return rankB - rankA;
  const scoreA = a.cvssScore ?? 0;
  const scoreB = b.cvssScore ?? 0;
  if (scoreA !== scoreB) return scoreB - scoreA;
  return a.id.localeCompare(b.id);
};

export const markIntroducedAdvisories = (
  currentAdvisories: DependencyInsightPayload["advisories"],
  prevAdvisories: DependencyInsightPayload["advisories"],
  hasPrevVersion: boolean,
): void => {
  if (hasPrevVersion) {
    for (const curr of currentAdvisories) {
      const affectsPrev = prevAdvisories.some((prev) => advisoryMatches(curr, prev));
      curr.introduced = !affectsPrev;
    }
  } else {
    for (const curr of currentAdvisories) {
      curr.introduced = false;
    }
  }
};

/** The version that fixes all of `advisories`: the highest of their fixes, when each has a valid one. */
export const upgradeFixingAll = (
  advisories: DependencyInsightPayload["advisories"],
): string | null => {
  if (advisories.length === 0) return null;
  const fixes: string[] = [];
  for (const advisory of advisories) {
    if (advisory.fixedIn === null || semver.valid(advisory.fixedIn) === null) return null;
    fixes.push(advisory.fixedIn);
  }
  return fixes.toSorted(semver.rcompare)[0] ?? null;
};

export const computeFixedByChange = (
  currentAdvisories: DependencyInsightPayload["advisories"],
  prevAdvisories: DependencyInsightPayload["advisories"],
  hasPrevVersion: boolean,
): AdvisorySummary[] => {
  if (!hasPrevVersion) return [];
  const fixedByChange: AdvisorySummary[] = [];
  for (const prev of prevAdvisories) {
    const affectsCurrent = currentAdvisories.some((curr) => advisoryMatches(prev, curr));
    if (!affectsCurrent) {
      fixedByChange.push({
        id: prev.id,
        aliases: prev.aliases,
        severity: prev.severity,
        cvssScore: prev.cvssScore,
        summary: prev.summary,
        url: prev.url,
      });
    }
  }
  fixedByChange.sort(sortAdvisorySummaries);
  return fixedByChange;
};

/**
 * Merges raw OSV vulnerability records for a package into connected components by id/alias,
 * computing maximum CVSS score, severity rank, and fixedIn versions (spec §3.8).
 */
export const mergeAdvisories = (
  records: OsvRecord[],
  name: string,
  version: string,
): DependencyInsightPayload["advisories"] => {
  if (records.length === 0) return [];

  const n = records.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    let root = i;
    while (root !== parent[root]) root = parent[root]!;
    let curr = i;
    while (curr !== root) {
      const next = parent[curr]!;
      parent[curr] = root;
      curr = next;
    }
    return root;
  };
  const union = (i: number, j: number): void => {
    const rootI = find(i);
    const rootJ = find(j);
    if (rootI !== rootJ) parent[rootI] = rootJ;
  };

  const idToRecords = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const r = records[i]!;
    const allIds = [r.id, ...(r.aliases ?? [])];
    for (const id of allIds) {
      const list = idToRecords.get(id);
      if (list) list.push(i);
      else idToRecords.set(id, [i]);
    }
  }

  for (const list of idToRecords.values()) {
    if (list.length > 1) {
      const first = list[0]!;
      for (let k = 1; k < list.length; k++) {
        union(first, list[k]!);
      }
    }
  }

  const groups = new Map<number, OsvRecord[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const list = groups.get(root);
    if (list) list.push(records[i]!);
    else groups.set(root, [records[i]!]);
  }

  const advisories: DependencyInsightPayload["advisories"] = [];

  for (const group of groups.values()) {
    const malicious = group.some(isMaliciousRecord);

    const ghsaRecord = group.find((r) => r.id.startsWith("GHSA-"));
    const id = ghsaRecord ? ghsaRecord.id : group[0]!.id;

    const chosenRecord = group.find((r) => r.id === id) ?? group[0]!;
    const summary = chosenRecord.summary ?? group.find((r) => r.summary)?.summary ?? "";

    const cveSet = new Set<string>();
    for (const r of group) {
      if (r.id.startsWith("CVE-")) cveSet.add(r.id);
      for (const a of r.aliases ?? []) {
        if (a.startsWith("CVE-")) cveSet.add(a);
      }
    }
    const aliases = Array.from(cveSet).toSorted();

    let maxScore: number | null = null;
    let maxRank = 0;
    let severityStr: "CRITICAL" | "HIGH" | "MODERATE" | "LOW" | null = null;
    for (const r of group) {
      const vector = extractVector(r);
      const score = vector !== null ? cvss3BaseScore(vector) : null;
      if (score !== null && (maxScore === null || score > maxScore)) {
        maxScore = score;
      }

      const s = r.database_specific?.severity?.toUpperCase();
      const rSev: "CRITICAL" | "HIGH" | "MODERATE" | "LOW" | null =
        s && SEVERITY_RANK[s] !== undefined
          ? // oxlint-disable-next-line no-unsafe-type-assertion -- validated by SEVERITY_RANK check
            (s as "CRITICAL" | "HIGH" | "MODERATE" | "LOW")
          : severityFromScore(score);

      if (rSev && SEVERITY_RANK[rSev] !== undefined && SEVERITY_RANK[rSev] > maxRank) {
        maxRank = SEVERITY_RANK[rSev];
        severityStr = rSev;
      }
    }

    const fixes: string[] = [];
    for (const r of group) {
      for (const aff of r.affected ?? []) {
        if (aff.package?.name && aff.package.name !== name) continue;
        for (const range of aff.ranges ?? []) {
          let currentIntro: string | null = null;
          for (const ev of range.events ?? []) {
            if (typeof ev.introduced === "string") {
              currentIntro = ev.introduced;
            }
            if (typeof ev.fixed === "string") {
              if (currentIntro !== null) {
                const introValid = currentIntro === "0" || semver.valid(currentIntro) !== null;
                const fixedValid = semver.valid(ev.fixed) !== null;
                const vValid = semver.valid(version) !== null;
                if (introValid && fixedValid && vValid) {
                  const afterIntro = currentIntro === "0" || semver.gte(version, currentIntro);
                  const beforeFixed = semver.lt(version, ev.fixed);
                  if (afterIntro && beforeFixed) {
                    fixes.push(ev.fixed);
                  }
                }
              }
              currentIntro = null;
            }
          }
        }
      }
    }

    const validFixes = fixes.filter((f) => semver.valid(f) !== null);
    const sortedFixes = validFixes.toSorted(semver.compare);
    const fixedIn = sortedFixes[0] ?? null;

    advisories.push({
      id,
      aliases,
      summary,
      severity: severityStr,
      cvssScore: maxScore,
      fixedIn,
      url: `https://osv.dev/vulnerability/${id}`,
      malicious,
      introduced: false,
    });
  }

  return advisories;
};
