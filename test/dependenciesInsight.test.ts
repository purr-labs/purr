import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createInsightService,
  mergeAdvisories,
  type OsvRecord,
} from "../src/dependencies/insight.ts";
import { upgradeFixingAll } from "../src/dependencies/advisories.ts";
import { ECOSYSTEMS } from "../src/dependencies/ecosystems.ts";
import type { FetchLike } from "../src/dependencies/fetch.ts";
import { createOutbound } from "../src/dependencies/fetch.ts";
import { createTtlCache } from "../src/dependencies/cache.ts";
import { createDisposerScope } from "../src/cache.ts";

const NOW = Date.parse("2026-10-10T00:00:00Z");
type Routes = Record<string, unknown>;
const testScope = createDisposerScope();
const fakeFetch = (routes: Routes, seen: string[] = []): FetchLike => {
  /* oxlint-disable no-unsafe-type-assertion */
  const knownVulns = new Map<string, unknown>();
  return async (url, init) => {
    const key = init?.method === "POST" ? `POST ${url}` : url;
    seen.push(key);
    let route = routes[key];

    if (route === undefined && key === "POST https://api.osv.dev/v1/querybatch") {
      const qRoute = routes["POST https://api.osv.dev/v1/query"];
      if (qRoute !== undefined) {
        const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
        const queries = Array.isArray(parsed?.queries) ? parsed.queries : [];
        const results = queries.map((q: unknown) => {
          const res =
            typeof qRoute === "function" ? (qRoute as (b: unknown) => unknown)(q) : qRoute;
          if (
            typeof res === "object" &&
            res !== null &&
            "vulns" in res &&
            Array.isArray((res as { vulns: unknown[] }).vulns)
          ) {
            for (const v of (res as { vulns: { id?: string }[] }).vulns) {
              if (v && v.id) knownVulns.set(v.id, v);
            }
          }
          return res;
        });
        return new Response(JSON.stringify({ results }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
    }

    if (route === undefined && url.startsWith("https://api.osv.dev/v1/vulns/")) {
      const id = decodeURIComponent(url.slice("https://api.osv.dev/v1/vulns/".length));
      if (knownVulns.has(id)) {
        return new Response(JSON.stringify(knownVulns.get(id)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const qRoute = routes["POST https://api.osv.dev/v1/query"];
      if (qRoute !== undefined) {
        const qRes =
          typeof qRoute === "function" ? (qRoute as (b: unknown) => unknown)({}) : qRoute;
        if (
          typeof qRes === "object" &&
          qRes !== null &&
          "vulns" in qRes &&
          Array.isArray((qRes as { vulns: unknown[] }).vulns)
        ) {
          const match = (qRes as { vulns: { id?: string }[] }).vulns.find((v) => v?.id === id);
          if (match) {
            return new Response(JSON.stringify(match), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
        }
      }
    }

    if (route === undefined && key === "POST https://api.deps.dev/v3alpha/versionbatch") {
      const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
      const requests = Array.isArray(parsed?.requests) ? parsed.requests : [];
      const responses = requests.map(
        (req: { versionKey?: { name?: string; version?: string } }) => {
          const name = req?.versionKey?.name ?? "";
          const version = req?.versionKey?.version ?? "";
          const vKey = `${DD}/systems/npm/packages/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`;
          const vRoute = routes[vKey];
          if (vRoute !== undefined && typeof vRoute === "object" && vRoute !== null) {
            const isDeprecated =
              "isDeprecated" in vRoute
                ? (vRoute as { isDeprecated?: boolean }).isDeprecated
                : false;
            const deprecatedReason =
              "deprecatedReason" in vRoute
                ? (vRoute as { deprecatedReason?: string }).deprecatedReason
                : "";
            const publishedAt =
              "publishedAt" in vRoute ? (vRoute as { publishedAt?: string }).publishedAt : "";
            return { version: { isDeprecated, deprecatedReason, publishedAt } };
          }
          return {};
        },
      );
      return new Response(JSON.stringify({ responses }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (route === undefined) return new Response("{}", { status: 404 });
    const body =
      typeof route === "function"
        ? (route as (b: unknown) => unknown)(
            JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
          )
        : route;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  /* oxlint-enable no-unsafe-type-assertion */
};
const service = (routes: Routes, seen?: string[]) =>
  createInsightService({
    outbound: createOutbound({ fetch: fakeFetch(routes, seen), now: () => NOW, scope: testScope }),
    cache: createTtlCache({ now: () => NOW, dir: null, scope: testScope }),
    now: () => NOW,
  });
const DD = "https://api.deps.dev/v3";
const pkgBody = (name: string, versions: [string, string, boolean?][]) => ({
  packageKey: { system: "NPM", name },
  versions: versions.map(([v, at, isDefault]) => ({
    versionKey: { system: "NPM", name, version: v },
    publishedAt: at,
    isDefault: !!isDefault,
    isDeprecated: false,
    deprecatedReason: "",
  })),
});

void test("scoped names are percent-encoded for deps.dev; facts assembled; verified repo", async () => {
  const seen: string[] = [];
  const routes: Routes = {
    [`${DD}/systems/npm/packages/%40types%2Fnode`]: pkgBody("@types/node", [
      ["20.0.0", "2023-04-20T00:00:00Z"],
      ["20.19.43", "2026-09-01T00:00:00Z", true],
    ]),
    [`${DD}/systems/npm/packages/%40types%2Fnode/versions/20.19.43`]: {
      publishedAt: "2026-09-01T00:00:00Z",
      isDeprecated: false,
      deprecatedReason: "",
      licenses: ["MIT"],
      relatedProjects: [
        {
          projectKey: { id: "github.com/claimed/repo" },
          relationProvenance: "UNVERIFIED_METADATA",
          relationType: "SOURCE_REPO",
        },
        {
          projectKey: { id: "github.com/definitelytyped/definitelytyped" },
          relationProvenance: "SLSA_ATTESTATION",
          relationType: "SOURCE_REPO",
        },
      ],
    },
    [`${DD}/projects/github.com%2Fdefinitelytyped%2Fdefinitelytyped`]: {
      starsCount: 50000,
      forksCount: 30000,
      openIssuesCount: 400,
      scorecard: {
        date: "2026-09-01T00:00:00Z",
        overallScore: 7.1,
        checks: [{ name: "Maintained", score: 10 }],
      },
    },
    "https://registry.npmjs.org/%40types%2Fnode/20.19.43": {
      name: "@types/node",
      version: "20.19.43",
      scripts: {},
    },
    "https://api.npmjs.org/downloads/point/last-week/@types/node": { downloads: 123456 },
    "POST https://api.osv.dev/v1/query": { vulns: [] },
  };
  const got = await service(routes, seen).insight({
    ecosystem: "npm",
    name: "@types/node",
    version: "20.19.43",
    range: "^20.0.0",
  });
  assert.equal(got.version, "20.19.43");
  assert.equal(got.versionSource, "given");
  assert.equal(got.latestVersion, "20.19.43");
  assert.equal(got.details.kind, "npm");
  assert(got.details.kind === "npm");
  assert.equal(got.details.firstPublishedAt, "2023-04-20T00:00:00Z");
  assert.equal(got.license, "MIT");
  assert.equal(got.details.weeklyDownloads, 123456);
  assert.deepEqual(got.details.installScripts, []);
  assert.deepEqual(got.repo, {
    url: "https://github.com/definitelytyped/definitelytyped",
    trust: "verified",
    stars: 50000,
    forks: 30000,
    openIssues: 400,
    scorecard: { score: 7.1, maintained: 10, date: "2026-09-01T00:00:00Z" },
  });
  assert.deepEqual(got.signals, []);
  assert.deepEqual(got.unavailable, []);
  assert.ok(
    !seen.some((u) => u.includes("packages/@types/node")),
    "never the raw scoped name on deps.dev",
  );
});

void test("no version: maxSatisfying picks the highest non-prerelease match", async () => {
  const routes: Routes = {
    [`${DD}/systems/npm/packages/x`]: pkgBody("x", [
      ["1.2.0", "2026-01-01T00:00:00Z"],
      ["1.4.0", "2026-02-01T00:00:00Z", true],
      ["1.5.0-beta.1", "2026-03-01T00:00:00Z"],
      ["2.0.0", "2026-04-01T00:00:00Z"],
    ]),
    [`${DD}/systems/npm/packages/x/versions/1.4.0`]: {
      publishedAt: "2026-02-01T00:00:00Z",
      licenses: [],
      relatedProjects: [],
    },
    "https://registry.npmjs.org/x/1.4.0": { scripts: { postinstall: "node x.js" }, gypfile: true },
    "https://api.npmjs.org/downloads/point/last-week/x": { downloads: 10 },
    "POST https://api.osv.dev/v1/query": { vulns: [] },
  };
  const got = await service(routes).insight({
    ecosystem: "npm",
    name: "x",
    version: null,
    range: "^1.2.0",
  });
  assert.equal(got.version, "1.4.0");
  assert.equal(got.versionSource, "range");
  assert.equal(got.details.kind, "npm");
  assert(got.details.kind === "npm");
  assert.equal(got.details.rangeMinVersion, "1.2.0");
  assert.equal(got.details.rangeMinPublishedAt, "2026-01-01T00:00:00Z");
  assert.deepEqual(got.details.installScripts, ["postinstall", "gyp"]);
  assert.deepEqual(
    got.signals.map((s) => [s.kind, s.level]),
    [["install-scripts", "caution"]],
  );
  assert.equal(got.repo, null);
});

void test("no version: no matching version emits not-found signal with range in detail", async () => {
  const routes: Routes = {
    [`${DD}/systems/npm/packages/x`]: pkgBody("x", [["1.0.0", "2026-01-01T00:00:00Z", true]]),
  };
  const got = await service(routes).insight({
    ecosystem: "npm",
    name: "x",
    version: null,
    range: "^2.0.0",
  });
  assert.equal(got.noMatchingVersion, true);
  assert.equal(got.version, null);
  assert.deepEqual(got.signals, [
    {
      kind: "not-found",
      level: "caution",
      text: "No matching version",
      detail: "No published version matches ^2.0.0",
    },
  ]);
});

void test("not found on deps.dev: notFound signal, nothing else cached", async () => {
  const got = await service({}).insight({
    ecosystem: "npm",
    name: "nope-zz",
    version: "1.0.0",
    range: "^1.0.0",
  });
  assert.equal(got.notFound, true);
  assert.deepEqual(
    got.signals.map((s) => s.kind),
    ["not-found"],
  );
});

void test("partial failure names the unavailable source", async () => {
  const routes: Routes = {
    [`${DD}/systems/npm/packages/x`]: pkgBody("x", [["1.0.0", "2026-01-01T00:00:00Z", true]]),
    [`${DD}/systems/npm/packages/x/versions/1.0.0`]: {
      publishedAt: "2026-01-01T00:00:00Z",
      licenses: ["MIT"],
      relatedProjects: [],
    },
    "https://registry.npmjs.org/x/1.0.0": { scripts: {} },
    "POST https://api.osv.dev/v1/query": { vulns: [] },
  };
  const failing: FetchLike = async (url, init) =>
    url.startsWith("https://api.npmjs.org")
      ? new Response("", { status: 503 })
      : fakeFetch(routes)(url, init);
  const svc = createInsightService({
    outbound: createOutbound({ fetch: failing, now: () => NOW, scope: testScope }),
    cache: createTtlCache({ now: () => NOW, dir: null, scope: testScope }),
    now: () => NOW,
  });
  const got = await svc.insight({ ecosystem: "npm", name: "x", version: "1.0.0", range: "^1.0.0" });
  assert.equal(got.details.kind, "npm");
  assert(got.details.kind === "npm");
  assert.equal(got.details.weeklyDownloads, null);
  assert.deepEqual(got.unavailable, ["npm downloads"]);
});

const lodashRecords: OsvRecord[] = [
  {
    id: "GHSA-35jh-r3h4-6jhm",
    aliases: ["CVE-2021-23337"],
    summary: "Command Injection in lodash",
    database_specific: { severity: "HIGH" },
    affected: [
      {
        package: { name: "lodash", ecosystem: "npm" },
        ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }],
      },
    ],
  },
  {
    id: "GHSA-r5fr-rjxr-66jc",
    aliases: ["CVE-2021-23337"],
    summary: "lodash vulnerable to Code Injection",
    database_specific: { severity: "HIGH" },
    affected: [
      {
        package: { name: "lodash", ecosystem: "npm" },
        ranges: [{ type: "SEMVER", events: [{ introduced: "4.0.0" }, { fixed: "4.17.21" }] }],
      },
    ],
  },
  {
    id: "GHSA-29mw-wpgm-hmr9",
    aliases: ["CVE-2020-28500"],
    summary: "ReDoS in lodash",
    database_specific: { severity: "MODERATE" },
    affected: [
      {
        package: { name: "lodash", ecosystem: "npm" },
        ranges: [{ type: "SEMVER", events: [{ introduced: "4.0.0" }, { fixed: "4.17.21" }] }],
      },
    ],
  },
];

void test("advisories: aliases merged, count after merging, fixedIn", () => {
  const merged = mergeAdvisories(lodashRecords, "lodash", "4.17.20");
  assert.equal(merged.length, 2);
  const inj = merged.find((a) => a.aliases.includes("CVE-2021-23337"))!;
  assert.equal(inj.severity, "HIGH");
  assert.equal(inj.fixedIn, "4.17.21");
  assert.equal(inj.malicious, false);
  assert.equal(inj.introduced, false);
  assert.match(inj.url ?? "", /^https:\/\/osv\.dev\/vulnerability\/GHSA-/);
});

void test("upgradeFixingAll: the highest fix when every advisory names a valid one, else null", () => {
  const advisory = (fixedIn: string | null) => ({
    id: `GHSA-${fixedIn}`,
    aliases: [],
    severity: "HIGH" as const,
    cvssScore: null,
    summary: "s",
    url: null,
    fixedIn,
    malicious: false,
    introduced: false,
  });
  assert.equal(
    upgradeFixingAll([advisory("4.17.21"), advisory("4.17.23"), advisory("4.17.9")]),
    "4.17.23",
  );
  assert.equal(upgradeFixingAll([advisory("4.17.21"), advisory(null)]), null);
  assert.equal(upgradeFixingAll([advisory("4.17.21"), advisory("not-a-version")]), null);
  assert.equal(upgradeFixingAll([]), null);
});

const mal = (r: OsvRecord, name: string, v: string) => mergeAdvisories([r], name, v)[0]!.malicious;

void test("malicious: MAL- id, CWE-506, and the event-stream / ua-parser-js summaries", () => {
  assert.ok(
    mal(
      {
        id: "MAL-2025-20690",
        summary: "Malicious code in flatmap-stream (npm)",
        affected: [
          {
            package: { name: "flatmap-stream" },
            ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }],
          },
        ],
      },
      "flatmap-stream",
      "0.1.1",
    ),
  );
  assert.ok(
    mal(
      {
        id: "GHSA-pjwm-rvh2-c87w",
        summary: "Embedded malware in ua-parser-js",
        database_specific: { severity: "CRITICAL", cwe_ids: ["CWE-506", "CWE-912"] },
      },
      "ua-parser-js",
      "0.7.29",
    ),
  );
  assert.ok(
    mal(
      {
        id: "GHSA-mh6f-8j2x-4483",
        summary: "Critical severity vulnerability that affects event-stream and flatmap-stream",
        database_specific: { severity: "CRITICAL", cwe_ids: ["CWE-506"] },
      },
      "event-stream",
      "3.3.6",
    ),
  );
  assert.ok(!mal(lodashRecords[0]!, "lodash", "4.17.20"));
});

void test("signals: order and levels; vulnerable caution when only moderate", async () => {
  const base = (osv: unknown, deprecated = false): Routes => ({
    [`${DD}/systems/npm/packages/x`]: pkgBody("x", [["1.0.0", "2026-01-01T00:00:00Z", true]]),
    [`${DD}/systems/npm/packages/x/versions/1.0.0`]: {
      publishedAt: "2026-01-01T00:00:00Z",
      isDeprecated: deprecated,
      deprecatedReason: deprecated ? "use y" : "",
      licenses: [],
      relatedProjects: [],
    },
    "https://registry.npmjs.org/x/1.0.0": { scripts: { install: "x" } },
    "https://api.npmjs.org/downloads/point/last-week/x": { downloads: 1 },
    "POST https://api.osv.dev/v1/query": osv,
  });
  const q = { ecosystem: "npm", name: "x", version: "1.0.0", range: "1.0.0" };
  const moderate = {
    vulns: [
      {
        id: "GHSA-a",
        summary: "x",
        database_specific: { severity: "MODERATE" },
        affected: [
          {
            package: { name: "x" },
            ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }],
          },
        ],
      },
    ],
  };
  const got = await service(base(moderate, true)).insight(q);
  assert.deepEqual(
    got.signals.map((s) => [s.kind, s.level]),
    [
      ["vulnerable", "caution"],
      ["deprecated", "caution"],
      ["install-scripts", "caution"],
    ],
  );
  const malicious = { vulns: [{ id: "MAL-1", summary: "Malicious code in x" }, ...moderate.vulns] };
  assert.deepEqual(
    (await service(base(malicious)).insight(q)).signals.map((s) => s.kind),
    ["malicious", "vulnerable", "install-scripts"],
  );
});

void test("an OSV answer with one malicious record (CWE-506) and nothing else has only malicious signal", async () => {
  const routes: Routes = {
    [`${DD}/systems/npm/packages/m`]: pkgBody("m", [["1.0.0", "2026-01-01T00:00:00Z", true]]),
    [`${DD}/systems/npm/packages/m/versions/1.0.0`]: {
      publishedAt: "2026-01-01T00:00:00Z",
      isDeprecated: false,
      deprecatedReason: "",
      licenses: [],
      relatedProjects: [],
    },
    "https://registry.npmjs.org/m/1.0.0": {},
    "https://api.npmjs.org/downloads/point/last-week/m": { downloads: 1 },
    "POST https://api.osv.dev/v1/query": {
      vulns: [
        {
          id: "GHSA-mal",
          summary: "Malicious package",
          database_specific: { severity: "CRITICAL", cwe_ids: ["CWE-506"] },
        },
      ],
    },
  };
  const got = await service(routes).insight({
    ecosystem: "npm",
    name: "m",
    version: "1.0.0",
    range: "1.0.0",
  });
  assert.deepEqual(
    got.signals.map((s) => s.kind),
    ["malicious"],
  );
});

void test("an unpublished version is an answer, not an outage", async () => {
  let fetchCount = 0;
  const countedFetch: FetchLike = async (url, init) => {
    fetchCount++;
    const key = init?.method === "POST" ? `POST ${url}` : url;
    if (key === `${DD}/systems/npm/packages/x`) {
      return new Response(JSON.stringify(pkgBody("x", [["1.0.0", "2026-01-01T00:00:00Z", true]])), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (key === `${DD}/systems/npm/packages/x/versions/9.9.9`) {
      return new Response("{}", { status: 404 });
    }
    if (key === "POST https://api.deps.dev/v3alpha/versionbatch") {
      return new Response(JSON.stringify({ responses: [{}] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (key === "https://registry.npmjs.org/x/9.9.9") {
      return new Response("{}", { status: 404 });
    }
    if (key === "https://api.npmjs.org/downloads/point/last-week/x") {
      return new Response(JSON.stringify({ downloads: 10 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (key.includes("api.osv.dev")) {
      return new Response(JSON.stringify({ vulns: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 404 });
  };

  const svc = createInsightService({
    outbound: createOutbound({ fetch: countedFetch, now: () => NOW, scope: testScope }),
    cache: createTtlCache({ now: () => NOW, dir: null, scope: testScope }),
    now: () => NOW,
  });

  const query = { ecosystem: "npm" as const, name: "x", version: "9.9.9", range: "9.9.9" };
  const first = await svc.insight(query);
  assert.equal(first.versionNotFound, true);
  assert.deepEqual(first.unavailable, []);
  const notFoundSignal = first.signals.find((s) => s.kind === "not-found");
  assert.ok(notFoundSignal !== undefined);
  assert.equal(notFoundSignal.text, "Version not on npm");

  const callsAfterFirst = fetchCount;
  const second = await svc.insight(query);
  assert.equal(second.versionNotFound, true);
  assert.equal(fetchCount, callsAfterFirst, "second query must make no new network calls");
});

void test("deps.dev 404 while registry is 200 means not indexed yet: not versionNotFound, unavailable includes deps.dev", async () => {
  const countedFetch: FetchLike = async (url, init) => {
    const key = init?.method === "POST" ? `POST ${url}` : url;
    if (key === `${DD}/systems/npm/packages/x`) {
      return new Response(JSON.stringify(pkgBody("x", [["1.0.0", "2026-01-01T00:00:00Z", true]])), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (key === `${DD}/systems/npm/packages/x/versions/1.0.0`) {
      return new Response("{}", { status: 404 });
    }
    if (key === "https://registry.npmjs.org/x/1.0.0") {
      return new Response(JSON.stringify({ name: "x", version: "1.0.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (key === "https://api.npmjs.org/downloads/point/last-week/x") {
      return new Response(JSON.stringify({ downloads: 10 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (key.includes("api.osv.dev")) {
      return new Response(JSON.stringify({ vulns: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 404 });
  };

  const svc = createInsightService({
    outbound: createOutbound({ fetch: countedFetch, now: () => NOW, scope: testScope }),
    cache: createTtlCache({ now: () => NOW, dir: null, scope: testScope }),
    now: () => NOW,
  });

  const query = { ecosystem: "npm" as const, name: "x", version: "1.0.0", range: "1.0.0" };
  const res = await svc.insight(query);
  assert.equal(res.versionNotFound, false);
  assert.ok(!res.signals.some((s) => s.kind === "not-found"));
  assert.ok(res.unavailable.includes("deps.dev"));
});

void test("registry 503 results in installScripts null", async () => {
  const fetchLike: FetchLike = async (url) => {
    if (url === `${DD}/systems/npm/packages/x`) {
      return new Response(JSON.stringify(pkgBody("x", [["1.0.0", "2026-01-01T00:00:00Z", true]])), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === `${DD}/systems/npm/packages/x/versions/1.0.0`) {
      return new Response(
        JSON.stringify({
          publishedAt: "2026-01-01T00:00:00Z",
          licenses: [],
          relatedProjects: [],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }
    if (url === "https://registry.npmjs.org/x/1.0.0") {
      return new Response("Service Unavailable", { status: 503 });
    }
    if (url === "https://api.npmjs.org/downloads/point/last-week/x") {
      return new Response(JSON.stringify({ downloads: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("api.osv.dev")) {
      return new Response(JSON.stringify({ vulns: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 404 });
  };
  const svc = createInsightService({
    outbound: createOutbound({ fetch: fetchLike, now: () => NOW, scope: testScope }),
    cache: createTtlCache({ now: () => NOW, dir: null, scope: testScope }),
    now: () => NOW,
  });
  const got = await svc.insight({
    ecosystem: "npm",
    name: "x",
    version: "1.0.0",
    range: "1.0.0",
  });
  assert.equal(got.details.kind, "npm");
  assert(got.details.kind === "npm");
  assert.equal(got.details.installScripts, null);
});

void test("OSV paging is followed (at most 5 pages)", async () => {
  let pages = 0;
  const routes: Routes = {
    [`${DD}/systems/npm/packages/x`]: pkgBody("x", [["1.0.0", "2026-01-01T00:00:00Z", true]]),
    [`${DD}/systems/npm/packages/x/versions/1.0.0`]: {
      publishedAt: "2026-01-01T00:00:00Z",
      licenses: [],
      relatedProjects: [],
    },
    "https://registry.npmjs.org/x/1.0.0": {},
    "https://api.npmjs.org/downloads/point/last-week/x": { downloads: 1 },
    "POST https://api.osv.dev/v1/query": () => (
      pages++,
      {
        vulns: [{ id: `GHSA-${pages}`, summary: "s", database_specific: { severity: "LOW" } }],
        next_page_token: "t",
      }
    ),
  };
  const got = await service(routes).insight({
    ecosystem: "npm",
    name: "x",
    version: "1.0.0",
    range: "1.0.0",
  });
  assert.equal(pages, 5);
  assert.equal(got.advisories.length, 5);
});

void test("invalid queries are rejected before any network call", async () => {
  const seen: string[] = [];
  const svc = service({}, seen);
  for (const q of [
    { ecosystem: "pypi", name: "x", version: null, range: "*" },
    { ecosystem: "npm", name: "../etc", version: null, range: "*" },
    { ecosystem: "npm", name: "x", version: "not-a-version", range: "*" },
    { ecosystem: "npm", name: "x", version: null, range: "x".repeat(257) },
  ])
    await assert.rejects(svc.insight(q));
  assert.deepEqual(seen, []);
});

void test("query with a version requests deps.dev package URL and OSV URL in parallel", async () => {
  const requestTimes = new Map<string, number>();
  const timedFetch: FetchLike = async (url, init) => {
    const key = init?.method === "POST" ? `POST ${url}` : url;
    requestTimes.set(key, performance.now());
    await new Promise((r) => setTimeout(r, 30));
    if (key.includes("deps.dev") && key.includes("/packages/x/versions/1.0.0")) {
      return new Response(JSON.stringify({ publishedAt: "2026-01-01T00:00:00Z" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (key.includes("deps.dev") && key.includes("/packages/x")) {
      return new Response(JSON.stringify(pkgBody("x", [["1.0.0", "2026-01-01T00:00:00Z", true]])), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (key.includes("api.osv.dev")) {
      return new Response(JSON.stringify({ vulns: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };

  const svc = createInsightService({
    outbound: createOutbound({ fetch: timedFetch, now: () => NOW, scope: testScope }),
    cache: createTtlCache({ now: () => NOW, dir: null, scope: testScope }),
    now: () => NOW,
  });

  await svc.insight({
    ecosystem: "npm",
    name: "x",
    version: "1.0.0",
    range: "^1.0.0",
  });

  const ddTime = requestTimes.get(`${DD}/systems/npm/packages/x`);
  const osvTime =
    requestTimes.get("POST https://api.osv.dev/v1/querybatch") ??
    requestTimes.get("POST https://api.osv.dev/v1/query");
  assert.ok(ddTime !== undefined, "deps.dev package requested");
  assert.ok(osvTime !== undefined, "OSV requested");
  const diff = Math.abs(ddTime - osvTime);
  assert.ok(diff < 10, `expected deps.dev and OSV requested within 10 ms, diff was ${diff} ms`);
});

void test("mergeAdvisories: (a) record with GHSA severity MODERATE and a 9.8 vector → severity MODERATE, cvssScore 9.8", () => {
  const records: OsvRecord[] = [
    {
      id: "GHSA-mod-98",
      database_specific: { severity: "MODERATE" },
      severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" }],
      affected: [
        {
          package: { name: "pkg" },
          ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }],
        },
      ],
    },
  ];
  const merged = mergeAdvisories(records, "pkg", "1.0.0");
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.severity, "MODERATE");
  assert.equal(merged[0]!.cvssScore, 9.8);
});

void test("mergeAdvisories: (b) record without database_specific and vector 8.8 → HIGH, 8.8", () => {
  const records: OsvRecord[] = [
    {
      id: "CVE-2023-0001",
      severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:H/I:H/A:H" }],
      affected: [
        {
          package: { name: "pkg" },
          ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }],
        },
      ],
    },
  ];
  const merged = mergeAdvisories(records, "pkg", "1.0.0");
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.severity, "HIGH");
  assert.equal(merged[0]!.cvssScore, 8.8);
});

void test("mergeAdvisories: (c) record with CVSS_V4 first and CVSS_V3 second in severity[] → score from the v3 vector", () => {
  const records: OsvRecord[] = [
    {
      id: "GHSA-v4-v3",
      severity: [
        {
          type: "CVSS_V4",
          score: "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N",
        },
        { type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H" },
      ],
      affected: [
        {
          package: { name: "pkg" },
          ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }],
        },
      ],
    },
  ];
  const merged = mergeAdvisories(records, "pkg", "1.0.0");
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.cvssScore, 9.8);
  assert.equal(merged[0]!.severity, "CRITICAL");
});

void test("mergeAdvisories: (d) vector only in affected[0].severity → used", () => {
  const records: OsvRecord[] = [
    {
      id: "GHSA-aff-only",
      affected: [
        {
          package: { name: "pkg" },
          severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:N/A:N" }],
          ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }],
        },
      ],
    },
  ];
  const merged = mergeAdvisories(records, "pkg", "1.0.0");
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.cvssScore, 5.9);
  assert.equal(merged[0]!.severity, "MODERATE");
});

void test("mergeAdvisories: (e) two aliased records, one HIGH 7.5 and one CRITICAL 9.1 → merged CRITICAL 9.1", () => {
  const records: OsvRecord[] = [
    {
      id: "GHSA-high-75",
      aliases: ["CVE-2023-9999"],
      database_specific: { severity: "HIGH" },
      severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N" }],
      affected: [
        {
          package: { name: "pkg" },
          ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }],
        },
      ],
    },
    {
      id: "GHSA-crit-91",
      aliases: ["CVE-2023-9999"],
      database_specific: { severity: "CRITICAL" },
      severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N" }],
      affected: [
        {
          package: { name: "pkg" },
          ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }],
        },
      ],
    },
  ];
  const merged = mergeAdvisories(records, "pkg", "1.0.0");
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.severity, "CRITICAL");
  assert.equal(merged[0]!.cvssScore, 9.1);
});

void test("mergeAdvisories: a score of 0 maps to severity null", () => {
  const records: OsvRecord[] = [
    {
      id: "CVE-2023-zero",
      severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N" }],
      affected: [
        {
          package: { name: "pkg" },
          ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }],
        },
      ],
    },
  ];
  const merged = mergeAdvisories(records, "pkg", "1.0.0");
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.cvssScore, 0);
  assert.equal(merged[0]!.severity, null);
});

void test("signals: vulnerable signal text with 1 CRITICAL and 1 HIGH advisory → 2 vulnerabilities · 1 critical", async () => {
  const routes: Routes = {
    [`${DD}/systems/npm/packages/pkg`]: pkgBody("pkg", [["1.0.0", "2026-01-01T00:00:00Z", true]]),
    [`${DD}/systems/npm/packages/pkg/versions/1.0.0`]: {
      publishedAt: "2026-01-01T00:00:00Z",
      isDeprecated: false,
      deprecatedReason: "",
      licenses: [],
      relatedProjects: [],
    },
    "https://registry.npmjs.org/pkg/1.0.0": {},
    "https://api.npmjs.org/downloads/point/last-week/pkg": { downloads: 1 },
    "POST https://api.osv.dev/v1/query": {
      vulns: [
        {
          id: "GHSA-crit",
          database_specific: { severity: "CRITICAL" },
          affected: [
            {
              package: { name: "pkg" },
              ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }],
            },
          ],
        },
        {
          id: "GHSA-high",
          database_specific: { severity: "HIGH" },
          affected: [
            {
              package: { name: "pkg" },
              ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }],
            },
          ],
        },
      ],
    },
  };
  const got = await service(routes).insight({
    ecosystem: "npm",
    name: "pkg",
    version: "1.0.0",
    range: "1.0.0",
  });
  const vulnSignal = got.signals.find((s) => s.kind === "vulnerable");
  assert.ok(vulnSignal);
  assert.equal(vulnSignal.level, "alert");
  assert.equal(vulnSignal.text, "2 vulnerabilities · 1 critical");
});

void test("unpublished exact version: assessed, OSV queried, versionNotFound set, noMatchingVersion false, unavailable empty", async () => {
  const seen: string[] = [];
  const routes: Routes = {
    [`${DD}/systems/npm/packages/event-stream`]: pkgBody("event-stream", [
      ["3.3.4", "2018-01-01T00:00:00Z"],
      ["3.3.5", "2018-05-01T00:00:00Z"],
      ["4.0.0", "2018-12-01T00:00:00Z", true],
    ]),
    "https://api.npmjs.org/downloads/point/last-week/event-stream": { downloads: 10 },
    "POST https://api.osv.dev/v1/query": {
      vulns: [
        {
          id: "GHSA-mh6f-8j2x-4483",
          summary: "Critical severity vulnerability that affects event-stream and flatmap-stream",
          database_specific: { severity: "CRITICAL", cwe_ids: ["CWE-506"] },
        },
      ],
    },
  };
  const got = await service(routes, seen).insight({
    ecosystem: "npm",
    name: "event-stream",
    version: null,
    range: "3.3.6",
  });
  assert.equal(got.version, "3.3.6");
  assert.equal(got.versionSource, "range");
  assert.equal(got.noMatchingVersion, false);
  assert.equal(got.versionNotFound, true);
  assert.deepEqual(
    got.signals.map((s) => s.kind),
    ["malicious", "not-found"],
  );
  assert.ok(!got.unavailable.includes("osv"));
  assert.ok(!got.unavailable.includes("npm registry"));
  assert.deepEqual(got.unavailable, []);
});

void test("range that matches nothing and is not an exact version: noMatchingVersion true, unavailable empty, OSV never requested", async () => {
  const seen: string[] = [];
  const routes: Routes = {
    [`${DD}/systems/npm/packages/event-stream`]: pkgBody("event-stream", [
      ["3.3.4", "2018-01-01T00:00:00Z"],
      ["3.3.5", "2018-05-01T00:00:00Z"],
      ["4.0.0", "2018-12-01T00:00:00Z", true],
    ]),
  };
  const got = await service(routes, seen).insight({
    ecosystem: "npm",
    name: "event-stream",
    version: null,
    range: "^9.0.0",
  });
  assert.equal(got.noMatchingVersion, true);
  assert.deepEqual(got.unavailable, []);
  assert.ok(!seen.some((url) => url.includes("osv")), "OSV never requested");
  assert.deepEqual(
    got.signals.map((s) => ({ kind: s.kind, text: s.text })),
    [{ kind: "not-found", text: "No matching version" }],
  );
});

void test("insight: what a bump fixes: previous 4.17.20 has 2 advisories, new 4.17.21 has none → fixedByChange, fixes-vulnerabilities signal", async () => {
  const routes: Routes = {
    [`${DD}/systems/npm/packages/lodash`]: pkgBody("lodash", [
      ["4.17.20", "2020-01-01T00:00:00Z"],
      ["4.17.21", "2021-01-01T00:00:00Z", true],
    ]),
    [`${DD}/systems/npm/packages/lodash/versions/4.17.21`]: {
      publishedAt: "2021-01-01T00:00:00Z",
      licenses: ["MIT"],
      relatedProjects: [],
    },
    "https://registry.npmjs.org/lodash/4.17.21": {},
    "https://api.npmjs.org/downloads/point/last-week/lodash": { downloads: 100 },
    "POST https://api.osv.dev/v1/query": (b: unknown) => {
      // oxlint-disable-next-line no-unsafe-type-assertion -- test fake router
      const body = b as { version?: string };
      if (body.version === "4.17.20") {
        return {
          vulns: [
            {
              id: "GHSA-35jh-r3h4-6jhm",
              summary: "Command Injection in lodash",
              database_specific: { severity: "HIGH" },
            },
            {
              id: "GHSA-29mw-wpgm-hmr9",
              summary: "ReDoS in lodash",
              database_specific: { severity: "MODERATE" },
            },
          ],
        };
      }
      return { vulns: [] };
    },
  };

  const got = await service(routes).insight({
    ecosystem: "npm",
    name: "lodash",
    version: "4.17.21",
    range: "^4.17.21",
    previousVersion: "4.17.20",
  });

  assert.deepEqual(
    got.fixedByChange.map((a) => [a.id, a.url]),
    [
      ["GHSA-35jh-r3h4-6jhm", "https://osv.dev/vulnerability/GHSA-35jh-r3h4-6jhm"],
      ["GHSA-29mw-wpgm-hmr9", "https://osv.dev/vulnerability/GHSA-29mw-wpgm-hmr9"],
    ],
  );
  // Nothing the new version is affected by: no advisory listing to link to.
  assert.ok(got.links.every((link) => link.label !== "OSV"));
  assert.deepEqual(
    got.signals.map((s) => [s.kind, s.level, s.text]),
    [["fixes-vulnerabilities", "good", "Fixes 2 vulnerabilities"]],
  );
});

void test("insight: what a bump introduces: previous clean, new has one HIGH → introduced: true, vulnerable signal with · new", async () => {
  const routes: Routes = {
    [`${DD}/systems/npm/packages/pkg`]: pkgBody("pkg", [
      ["1.0.0", "2020-01-01T00:00:00Z"],
      ["2.0.0", "2021-01-01T00:00:00Z", true],
    ]),
    [`${DD}/systems/npm/packages/pkg/versions/2.0.0`]: {
      publishedAt: "2021-01-01T00:00:00Z",
      licenses: ["MIT"],
      relatedProjects: [],
    },
    "https://registry.npmjs.org/pkg/2.0.0": {},
    "https://api.npmjs.org/downloads/point/last-week/pkg": { downloads: 100 },
    "POST https://api.osv.dev/v1/query": (b: unknown) => {
      // oxlint-disable-next-line no-unsafe-type-assertion -- test fake router
      const body = b as { version?: string };
      if (body.version === "2.0.0") {
        return {
          vulns: [
            {
              id: "GHSA-new-high",
              summary: "High severity vuln in pkg",
              database_specific: { severity: "HIGH" },
            },
          ],
        };
      }
      return { vulns: [] };
    },
  };

  const got = await service(routes).insight({
    ecosystem: "npm",
    name: "pkg",
    version: "2.0.0",
    range: "^2.0.0",
    previousVersion: "1.0.0",
  });

  assert.equal(got.advisories.length, 1);
  assert.equal(got.advisories[0]!.introduced, true);
  assert.equal(got.upgradeTo, got.advisories[0]!.fixedIn);
  // The server names every page the card links to, the advisory listing among them.
  assert.deepEqual(got.links.at(-1), {
    label: "OSV",
    url: `https://osv.dev/list?ecosystem=npm&q=${encodeURIComponent(got.name)}`,
  });
  const vulnSig = got.signals.find((s) => s.kind === "vulnerable");
  assert.ok(vulnSig);
  assert.equal(vulnSig.text, "1 vulnerability · 1 high · new");
});

void test("insight: previousRange resolved using maxSatisfying to 4.17.20", async () => {
  const requestedOsvVersions: string[] = [];
  const routes: Routes = {
    [`${DD}/systems/npm/packages/lodash`]: pkgBody("lodash", [
      ["4.17.15", "2019-01-01T00:00:00Z"],
      ["4.17.20", "2020-01-01T00:00:00Z", true],
    ]),
    [`${DD}/systems/npm/packages/lodash/versions/4.17.21`]: {
      publishedAt: "2021-01-01T00:00:00Z",
      licenses: ["MIT"],
      relatedProjects: [],
    },
    "https://registry.npmjs.org/lodash/4.17.21": {},
    "https://api.npmjs.org/downloads/point/last-week/lodash": { downloads: 100 },
    "POST https://api.osv.dev/v1/query": (b: unknown) => {
      // oxlint-disable-next-line no-unsafe-type-assertion -- test fake router
      const body = b as { version?: string };
      if (body.version) requestedOsvVersions.push(body.version);
      return { vulns: [] };
    },
  };

  await service(routes).insight({
    ecosystem: "npm",
    name: "lodash",
    version: "4.17.21",
    range: "^4.17.21",
    previousRange: "^4.17.0",
  });

  assert.ok(
    requestedOsvVersions.includes("4.17.20"),
    "OSV requested for resolved previous version 4.17.20",
  );
});

void test("rangeMinVersion uses minSatisfying (including when floor was unpublished) and is null for wildcard * or given versions", async () => {
  const routes: Routes = {
    [`${DD}/systems/npm/packages/y`]: pkgBody("y", [
      ["0.0.0", "2020-01-01T00:00:00Z"],
      ["1.2.1", "2025-05-01T00:00:00Z"],
      ["1.4.0", "2026-02-01T00:00:00Z", true],
    ]),
    [`${DD}/systems/npm/packages/y/versions/1.4.0`]: {
      publishedAt: "2026-02-01T00:00:00Z",
      licenses: ["MIT"],
      relatedProjects: [],
    },
    "https://registry.npmjs.org/y/1.4.0": {},
    "https://api.npmjs.org/downloads/point/last-week/y": { downloads: 10 },
    "POST https://api.osv.dev/v1/query": { vulns: [] },
  };
  const svc = service(routes);

  // ^1.2.0 where 1.2.0 was unpublished: minSatisfying picks 1.2.1
  const caret = await svc.insight({ ecosystem: "npm", name: "y", version: null, range: "^1.2.0" });
  assert(caret.details.kind === "npm");
  assert.equal(caret.details.rangeMinVersion, "1.2.1");
  assert.equal(caret.details.rangeMinPublishedAt, "2025-05-01T00:00:00Z");

  // Wildcard "*" does not populate rangeMinVersion
  const star = await svc.insight({ ecosystem: "npm", name: "y", version: null, range: "*" });
  assert(star.details.kind === "npm");
  assert.equal(star.details.rangeMinVersion, null);
  assert.equal(star.details.rangeMinPublishedAt, null);

  // Explicit version ("given") does not populate rangeMinVersion
  const given = await svc.insight({
    ecosystem: "npm",
    name: "y",
    version: "1.4.0",
    range: "^1.2.0",
  });
  assert(given.details.kind === "npm");
  assert.equal(given.details.rangeMinVersion, null);
  assert.equal(given.details.rangeMinPublishedAt, null);
});

void test("versionbatch follows nextPageToken pagination across pages", async () => {
  const seenTokens: (string | undefined)[] = [];
  const routes: Routes = {
    "POST https://api.deps.dev/v3alpha/versionbatch": (b: unknown) => {
      // oxlint-disable-next-line no-unsafe-type-assertion -- test fake router
      const body = b as { pageToken?: string };
      seenTokens.push(body.pageToken);
      if (!body.pageToken) {
        return {
          responses: [{ version: { publishedAt: "2026-01-01T00:00:00Z", isDeprecated: false } }],
          nextPageToken: "page-2",
        };
      }
      return {
        responses: [
          {
            version: {
              publishedAt: "2026-03-01T00:00:00Z",
              isDeprecated: true,
              deprecatedReason: "old",
            },
          },
        ],
        nextPageToken: "",
      };
    },
    "POST https://api.osv.dev/v1/querybatch": { results: [{ vulns: [] }, { vulns: [] }] },
  };

  const screens = await service(routes).screen([
    {
      lookup: {
        ecosystem: "npm",
        name: "a",
        version: "1.0.0",
        range: "1.0.0",
        installScripts: false,
      },
    },
    {
      lookup: {
        ecosystem: "npm",
        name: "b",
        version: "2.0.0",
        range: "2.0.0",
        installScripts: false,
      },
    },
  ]);

  assert.deepEqual(seenTokens, [undefined, "page-2"]);
  assert.deepEqual(screens[0]?.signals, []);
  assert.deepEqual(
    screens[1]?.signals.map((s) => [s.kind, s.detail]),
    [["deprecated", "old"]],
  );
});

void test("ECOSYSTEMS registers npm and docker with required interface", () => {
  const npm = ECOSYSTEMS.find((e) => e.id === "npm");
  assert.ok(npm);
  assert.equal(typeof npm.validateQuery, "function");
  assert.equal(typeof npm.insight, "function");
  assert.equal(typeof npm.prepare, "function");
  assert.equal(typeof npm.resolve, "function");

  const docker = ECOSYSTEMS.find((e) => e.id === "docker");
  assert.ok(docker);
  assert.equal(typeof docker.validateQuery, "function");
  assert.equal(typeof docker.insight, "function");
  assert.equal(typeof docker.prepare, "function");
  assert.equal(typeof docker.resolve, "function");
});
