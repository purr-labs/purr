import { test } from "node:test";
import assert from "node:assert/strict";
import { createInsightService, type OsvRecord } from "../src/dependencies/insight.ts";
import { createOutbound, type FetchLike } from "../src/dependencies/fetch.ts";
import { createTtlCache } from "../src/dependencies/cache.ts";
import { createDisposerScope } from "../src/cache.ts";

const NOW = Date.parse("2026-10-10T00:00:00Z");

void test("npmScreen signals deep-equal npmInsight signals for identical facts", async (t) => {
  const pkgName = "coherence-pkg";
  const pkgVersion = "1.0.0";

  const malRecord: OsvRecord = {
    id: "GHSA-mal-1",
    aliases: ["MAL-2026-1"],
    summary: "Malicious package",
    database_specific: { severity: "CRITICAL" },
  };

  const vulnRecord: OsvRecord = {
    id: "GHSA-vuln-1",
    summary: "High vulnerability",
    database_specific: { severity: "HIGH" },
    affected: [
      {
        package: { name: pkgName, ecosystem: "npm" },
        ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }],
      },
    ],
  };

  const routes: Record<string, unknown> = {
    "POST https://api.osv.dev/v1/querybatch": {
      results: [
        {
          vulns: [{ id: "GHSA-mal-1" }, { id: "GHSA-vuln-1" }],
        },
      ],
    },
    "https://api.osv.dev/v1/vulns/GHSA-mal-1": malRecord,
    "https://api.osv.dev/v1/vulns/GHSA-vuln-1": vulnRecord,
    "POST https://api.deps.dev/v3alpha/versionbatch": {
      responses: [
        {
          version: {
            isDeprecated: true,
            deprecatedReason: "Package is deprecated",
            publishedAt: "2026-01-01T00:00:00Z",
          },
        },
      ],
    },
    [`https://api.deps.dev/v3/systems/npm/packages/${pkgName}`]: {
      packageKey: { system: "NPM", name: pkgName },
      versions: [
        {
          versionKey: { system: "NPM", name: pkgName, version: pkgVersion },
          publishedAt: "2026-01-01T00:00:00Z",
          isDefault: true,
          isDeprecated: true,
          deprecatedReason: "Package is deprecated",
        },
      ],
    },
    [`https://api.deps.dev/v3/systems/npm/packages/${pkgName}/versions/${pkgVersion}`]: {
      publishedAt: "2026-01-01T00:00:00Z",
      isDeprecated: true,
      deprecatedReason: "Package is deprecated",
      licenses: ["MIT"],
      relatedProjects: [],
    },
    [`https://registry.npmjs.org/${pkgName}/${pkgVersion}`]: {
      name: pkgName,
      version: pkgVersion,
      scripts: {
        postinstall: "node setup.js",
      },
    },
    [`https://api.npmjs.org/downloads/point/last-week/${pkgName}`]: {
      downloads: 500,
    },
  };

  const fakeFetch: FetchLike = async (url, init) => {
    const key = init?.method === "POST" ? `POST ${url}` : url;
    const route = routes[key];
    if (route === undefined) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(route), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const svc = createInsightService({
    outbound: createOutbound({ fetch: fakeFetch, now: () => NOW, scope }),
    cache: createTtlCache({ now: () => NOW, dir: null, scope }),
    now: () => NOW,
  });

  const [screenRes] = await svc.screen([
    {
      lookup: {
        ecosystem: "npm",
        name: pkgName,
        version: pkgVersion,
        range: pkgVersion,
      },
    },
  ]);

  const insightRes = await svc.insight({
    ecosystem: "npm",
    name: pkgName,
    version: pkgVersion,
    range: pkgVersion,
  });

  assert.ok(screenRes);
  assert.ok(insightRes);

  const kinds = screenRes.signals.map((s) => s.kind);
  assert.ok(kinds.includes("malicious"), "includes malicious");
  assert.ok(kinds.includes("vulnerable"), "includes vulnerable");
  assert.ok(kinds.includes("deprecated"), "includes deprecated");
  assert.ok(kinds.includes("install-scripts"), "includes install-scripts");

  assert.deepEqual(screenRes.signals, insightRes.signals);
});
