// The demo's package facts: answers recorded for its one fictional package, `purr-demo-cache`,
// read by the same insight analysis every change uses. Nothing here is fetched: the outbound
// answers from the recording and refuses every other request as unavailable, and the cache is the
// demo's own, in memory, so a sample answer never reaches the shared cache on disk and a live
// answer never reaches the demo.

import type { DependencyInsightPayload } from "@purr/api-types";
import type { DisposerScope } from "../../cache.ts";
import type { OsvRecord } from "../../dependencies/advisories.ts";
import { createTtlCache } from "../../dependencies/cache.ts";
import type { InsightDeps } from "../../dependencies/ecosystems.ts";
import type { Fetched, Outbound } from "../../dependencies/fetch.ts";
import { createInsightService, type InsightService } from "../../dependencies/insight.ts";
import {
  depsDevPackageUrl,
  depsDevVersionBatchUrl,
  depsDevVersionUrl,
  npmDownloadsUrl,
  npmRegistryVersionUrl,
  osvQueryBatchUrl,
  osvVulnUrl,
} from "../../dependencies/npm/registry.ts";

/** The demo's fictional npm package, docs tooling that previews examples: no registry has it. */
export const SAMPLE_PACKAGE = "purr-demo-cache";
/** The version the change adds, which the sample advisory affects. */
export const SAMPLE_AFFECTED_VERSION = "1.0.0";
/** The version the author's push moves to, which fixes it. */
export const SAMPLE_FIXED_VERSION = "1.0.1";
/** The sample advisory's id: no advisory database has it. */
export const SAMPLE_ADVISORY_ID = "PURR-DEMO-2026-0001";

/** When each recorded version was published, oldest first. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: the recording's versions
const PUBLISHED: ReadonlyMap<string, string> = new Map([
  [SAMPLE_AFFECTED_VERSION, "2026-11-02T09:00:00Z"],
  [SAMPLE_FIXED_VERSION, "2026-11-19T10:40:00Z"],
]);

const SAMPLE_ADVISORY: OsvRecord = {
  id: SAMPLE_ADVISORY_ID,
  summary:
    "Fictional advisory recorded for the Purr demo: purr-demo-cache, a docs tooling package, before 1.0.1 can show a stale docs example preview after the example's source changes",
  severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:L/AC:L/PR:N/UI:R/S:U/C:N/I:L/A:N" }],
  database_specific: { severity: "LOW" },
  affected: [
    {
      package: { name: SAMPLE_PACKAGE, ecosystem: "npm" },
      ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: SAMPLE_FIXED_VERSION }] }],
    },
  ],
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const versionKey = (version: string) => ({ system: "NPM", name: SAMPLE_PACKAGE, version });

/** A recorded answer, or why there is none: the request is one the recording has no answer for. */
type Recorded = { kind: "ok"; value: unknown } | { kind: "not-found" } | { kind: "unavailable" };

const UNAVAILABLE: Recorded = { kind: "unavailable" };
const NOT_FOUND: Recorded = { kind: "not-found" };
const ok = (value: unknown): Recorded => ({ kind: "ok", value });

/** A version of the sample package as deps.dev's version endpoint answers it. */
const depsDevVersion = (version: string, publishedAt: string) => ({
  versionKey: versionKey(version),
  publishedAt,
  isDefault: version === SAMPLE_FIXED_VERSION,
  isDeprecated: false,
  licenses: ["MIT"],
  relatedProjects: [],
});

/**
 * The queries of a batch body (`queries` for OSV, `requests` for deps.dev) as `pick` reads each,
 * or null when any of them names something other than the sample package: a batch is answered
 * whole or not at all, so no package outside the recording reads as clean.
 */
const sampleQueries = <Q>(
  body: unknown,
  field: string,
  pick: (query: Record<string, unknown>) => { name: unknown; version: unknown },
  read: (version: string) => Q,
): Q[] | null => {
  const queries = isRecord(body) ? body[field] : undefined;
  if (!Array.isArray(queries)) return null;
  const answers: Q[] = [];
  for (const query of queries) {
    if (!isRecord(query)) return null;
    const { name, version } = pick(query);
    if (name !== SAMPLE_PACKAGE || typeof version !== "string") return null;
    answers.push(read(version));
  }
  return answers;
};

/** What the recording answers for `url` (with `body`, for a batch). */
const recorded = (url: string, body: unknown): Recorded => {
  if (url === depsDevPackageUrl(SAMPLE_PACKAGE)) {
    return ok({
      packageKey: { system: "NPM", name: SAMPLE_PACKAGE },
      versions: [...PUBLISHED].map(([version, publishedAt]) => ({
        versionKey: versionKey(version),
        publishedAt,
        isDefault: version === SAMPLE_FIXED_VERSION,
      })),
    });
  }
  for (const [version, publishedAt] of PUBLISHED) {
    if (url === depsDevVersionUrl(SAMPLE_PACKAGE, version)) {
      return ok(depsDevVersion(version, publishedAt));
    }
    if (url === npmRegistryVersionUrl(SAMPLE_PACKAGE, version)) {
      return ok({ name: SAMPLE_PACKAGE, version, license: "MIT", dependencies: {} });
    }
  }
  // A version the recording does not list is one the fictional package never published.
  if (
    url.startsWith(`${depsDevPackageUrl(SAMPLE_PACKAGE)}/versions/`) ||
    url.startsWith(npmRegistryVersionUrl(SAMPLE_PACKAGE, ""))
  ) {
    return NOT_FOUND;
  }
  if (url === npmDownloadsUrl(SAMPLE_PACKAGE)) {
    // npm keeps no download counts for a package it does not have: the card shows none.
    return ok({ error: "no download counts are recorded for the demo's package" });
  }
  if (url === osvVulnUrl(SAMPLE_ADVISORY_ID)) return ok(SAMPLE_ADVISORY);
  if (url === osvQueryBatchUrl()) {
    const results = sampleQueries(
      body,
      "queries",
      (q) => ({ name: isRecord(q.package) ? q.package.name : undefined, version: q.version }),
      (version) =>
        version === SAMPLE_AFFECTED_VERSION ? { vulns: [{ id: SAMPLE_ADVISORY_ID }] } : {},
    );
    return results ? ok({ results }) : UNAVAILABLE;
  }
  if (url === depsDevVersionBatchUrl()) {
    const responses = sampleQueries(
      body,
      "requests",
      (q) => ({
        name: isRecord(q.versionKey) ? q.versionKey.name : undefined,
        version: isRecord(q.versionKey) ? q.versionKey.version : undefined,
      }),
      (version) => {
        const publishedAt = PUBLISHED.get(version);
        return publishedAt
          ? { version: { versionKey: versionKey(version), publishedAt, isDeprecated: false } }
          : {};
      },
    );
    return responses ? ok({ responses }) : UNAVAILABLE;
  }
  return UNAVAILABLE;
};

/** An outbound that answers from the recording alone: it never opens a connection. */
const recordedOutbound = (): Outbound => ({
  json: <T>(url: string, options?: { body?: unknown }): Promise<Fetched<T>> => {
    const answer = recorded(url, options?.body);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a recorded answer has the shape its endpoint's reader expects, as a fetched body does
    return Promise.resolve(answer as Fetched<T>);
  },
  // Only image lookups make raw requests, and the demo has no image.
  request: () => Promise.resolve({ kind: "unavailable" }),
});

/** What the demo's analysis reads through: the recording, and a cache of its own in memory. */
export const demoInsightDeps = (scope: DisposerScope): InsightDeps => ({
  outbound: recordedOutbound(),
  cache: createTtlCache({ now: () => Date.now(), dir: null, scope }),
  now: () => Date.now(),
});

/**
 * `payload` as a sample: no public page exists for a fictional package or advisory, so it carries
 * none of the links the analysis names for a real one.
 */
const asSample = (payload: DependencyInsightPayload): DependencyInsightPayload => ({
  ...payload,
  sample: true,
  links: [],
  repo: null,
  advisories: payload.advisories.map((advisory) => ({ ...advisory, url: null })),
  fixedByChange: payload.fixedByChange.map((advisory) => ({ ...advisory, url: null })),
});

/**
 * The demo's insight service: the normal analysis over the recorded sample, with a cache of its
 * own that lives in memory for `scope`, its answers marked as the sample they are.
 */
export const createDemoDependencyInsight = (scope: DisposerScope): InsightService => {
  const analysis = createInsightService(demoInsightDeps(scope));
  return {
    insight: async (query) => asSample(await analysis.insight(query)),
    screen: (items) => analysis.screen(items),
  };
};
