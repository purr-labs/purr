import { test } from "node:test";
import assert from "node:assert/strict";
import { createInsightService, type OsvRecord } from "../src/dependencies/insight.ts";
import type { FetchLike } from "../src/dependencies/fetch.ts";
import { createOutbound } from "../src/dependencies/fetch.ts";
import { createTtlCache } from "../src/dependencies/cache.ts";
import { createDisposerScope } from "../src/cache.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import type { DependencyScreenRequestItem } from "@purr/api-types";

const NOW = Date.parse("2026-10-10T00:00:00Z");
type Routes = Record<string, unknown>;
const testScope = createDisposerScope();

const fakeFetch =
  (routes: Routes, seen: string[] = []): FetchLike =>
  async (url, init) => {
    const key = init?.method === "POST" ? `POST ${url}` : url;
    seen.push(key);
    const route = routes[key];
    if (route === undefined) return new Response("{}", { status: 404 });
    if (typeof route === "function") {
      // oxlint-disable-next-line no-unsafe-type-assertion
      const res: unknown = (route as (b: unknown) => unknown)(
        JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
      );
      if (res instanceof Response) return res;
      return new Response(JSON.stringify(res), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify(route), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

const service = (routes: Routes, seen?: string[]) =>
  createInsightService({
    outbound: createOutbound({ fetch: fakeFetch(routes, seen), now: () => NOW, scope: testScope }),
    cache: createTtlCache({ now: () => NOW, dir: null, scope: testScope }),
    now: () => NOW,
  });

void test("1. Three lookups (lodash, react, event-stream): exactly ONE querybatch and ONE versionbatch; vulns fetched per distinct id", async () => {
  const seen: string[] = [];

  const lodashVulnRecords: Record<string, OsvRecord> = {
    "GHSA-35jh-r3h4-6jhm": {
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
    "GHSA-r5fr-rjxr-66jc": {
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
    "GHSA-29mw-wpgm-hmr9": {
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
    "GHSA-29mw-dup": {
      id: "GHSA-29mw-dup",
      aliases: ["CVE-2020-28500"],
      summary: "ReDoS duplicate in lodash",
      database_specific: { severity: "MODERATE" },
      affected: [
        {
          package: { name: "lodash", ecosystem: "npm" },
          ranges: [{ type: "SEMVER", events: [{ introduced: "4.0.0" }, { fixed: "4.17.21" }] }],
        },
      ],
    },
    "GHSA-third-mod": {
      id: "GHSA-third-mod",
      aliases: ["CVE-2019-10744"],
      summary: "Prototype Pollution in lodash",
      database_specific: { severity: "MODERATE" },
      affected: [
        {
          package: { name: "lodash", ecosystem: "npm" },
          ranges: [{ type: "SEMVER", events: [{ introduced: "4.0.0" }, { fixed: "4.17.21" }] }],
        },
      ],
    },
  };

  const eventStreamRecord: OsvRecord = {
    id: "GHSA-mh6f-8j2x-4483",
    summary: "Critical severity vulnerability that affects event-stream and flatmap-stream",
    database_specific: { severity: "CRITICAL", cwe_ids: ["CWE-506"] },
    affected: [
      {
        package: { name: "event-stream", ecosystem: "npm" },
        ranges: [{ type: "SEMVER", events: [{ introduced: "3.3.6" }] }],
      },
    ],
  };

  const routes: Routes = {
    "POST https://api.osv.dev/v1/querybatch": (body: unknown) => {
      // oxlint-disable-next-line no-unsafe-type-assertion
      const req = body as { queries?: { package?: { name?: string }; version?: string }[] };
      const results = (req.queries ?? []).map((q) => {
        if (q.package?.name === "lodash") {
          return {
            vulns: [
              { id: "GHSA-35jh-r3h4-6jhm" },
              { id: "GHSA-r5fr-rjxr-66jc" },
              { id: "GHSA-29mw-wpgm-hmr9" },
              { id: "GHSA-29mw-dup" },
              { id: "GHSA-third-mod" },
            ],
          };
        }
        if (q.package?.name === "event-stream") {
          return {
            vulns: [{ id: "GHSA-mh6f-8j2x-4483" }],
          };
        }
        return { vulns: [] };
      });
      return { results };
    },

    "POST https://api.deps.dev/v3alpha/versionbatch": (body: unknown) => {
      // oxlint-disable-next-line no-unsafe-type-assertion
      const req = body as { requests?: { versionKey?: { name?: string; version?: string } }[] };
      const responses = (req.requests ?? []).map(() => ({
        version: {
          publishedAt: "2024-01-01T00:00:00Z",
          isDeprecated: false,
          deprecatedReason: "",
        },
      }));
      return { responses };
    },

    "https://api.osv.dev/v1/vulns/GHSA-35jh-r3h4-6jhm": lodashVulnRecords["GHSA-35jh-r3h4-6jhm"],
    "https://api.osv.dev/v1/vulns/GHSA-r5fr-rjxr-66jc": lodashVulnRecords["GHSA-r5fr-rjxr-66jc"],
    "https://api.osv.dev/v1/vulns/GHSA-29mw-wpgm-hmr9": lodashVulnRecords["GHSA-29mw-wpgm-hmr9"],
    "https://api.osv.dev/v1/vulns/GHSA-29mw-dup": lodashVulnRecords["GHSA-29mw-dup"],
    "https://api.osv.dev/v1/vulns/GHSA-third-mod": lodashVulnRecords["GHSA-third-mod"],
    "https://api.osv.dev/v1/vulns/GHSA-mh6f-8j2x-4483": eventStreamRecord,

    "https://registry.npmjs.org/lodash/4.17.20": { name: "lodash", scripts: {} },
    "https://registry.npmjs.org/react/18.3.1": { name: "react", scripts: {} },
    "https://registry.npmjs.org/event-stream/3.3.6": { name: "event-stream", scripts: {} },
  };

  const svc = service(routes, seen);

  const items: DependencyScreenRequestItem[] = [
    {
      lookup: {
        ecosystem: "npm",
        name: "lodash",
        version: "4.17.20",
        range: "4.17.20",
        installScripts: null,
      },
    },
    {
      lookup: {
        ecosystem: "npm",
        name: "react",
        version: "18.3.1",
        range: "18.3.1",
        installScripts: null,
      },
    },
    {
      lookup: {
        ecosystem: "npm",
        name: "event-stream",
        version: "3.3.6",
        range: "3.3.6",
        installScripts: null,
      },
    },
  ];

  const screens = await svc.screen(items);

  assert.equal(screens.length, 3);

  // Exactly ONE querybatch call and ONE versionbatch call
  const querybatchCalls = seen.filter((s) => s === "POST https://api.osv.dev/v1/querybatch");
  assert.equal(querybatchCalls.length, 1);

  const versionbatchCalls = seen.filter(
    (s) => s === "POST https://api.deps.dev/v3alpha/versionbatch",
  );
  assert.equal(versionbatchCalls.length, 1);

  // Vulns details fetched per distinct id (5 lodash + 1 event-stream = 6 distinct IDs)
  assert.equal(seen.filter((s) => s.startsWith("https://api.osv.dev/v1/vulns/")).length, 6);

  // lodash vulnerable "3 vulnerabilities · 1 high"
  const lodashScreen = screens[0]!;
  assert.equal(lodashScreen.signals.length, 1);
  assert.equal(lodashScreen.signals[0]!.kind, "vulnerable");
  assert.equal(lodashScreen.signals[0]!.text, "3 vulnerabilities · 1 high");

  // react none
  const reactScreen = screens[1]!;
  assert.equal(reactScreen.signals.length, 0);

  // event-stream malicious first
  const eventStreamScreen = screens[2]!;
  assert.ok(eventStreamScreen.signals.length >= 1);
  assert.equal(eventStreamScreen.signals[0]!.kind, "malicious");
  assert.equal(eventStreamScreen.signals[0]!.text, "Malicious");
});

void test("2. Two batches sharing one advisory id → that id's details fetched once", async () => {
  const seen: string[] = [];

  const sharedVuln: OsvRecord = {
    id: "GHSA-shared-1234",
    aliases: ["CVE-2024-9999"],
    summary: "Shared vulnerability",
    database_specific: { severity: "HIGH" },
    affected: [{ ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }] }],
  };

  const routes: Routes = {
    "POST https://api.osv.dev/v1/querybatch": (body: unknown) => {
      // oxlint-disable-next-line no-unsafe-type-assertion
      const req = body as { queries?: { package?: { name?: string }; version?: string }[] };
      const results = (req.queries ?? []).map(() => ({
        vulns: [{ id: "GHSA-shared-1234" }],
      }));
      return { results };
    },

    "POST https://api.deps.dev/v3alpha/versionbatch": () => ({
      responses: [
        {
          version: {
            publishedAt: "2024-01-01T00:00:00Z",
            isDeprecated: false,
            deprecatedReason: "",
          },
        },
      ],
    }),

    "https://api.osv.dev/v1/vulns/GHSA-shared-1234": sharedVuln,
  };

  const svc = service(routes, seen);

  // Batch 1
  await svc.screen([
    {
      lookup: {
        ecosystem: "npm",
        name: "pkg-a",
        version: "1.0.0",
        range: "1.0.0",
        installScripts: false,
      },
    },
  ]);

  // Batch 2 (different package, same advisory id)
  await svc.screen([
    {
      lookup: {
        ecosystem: "npm",
        name: "pkg-b",
        version: "2.0.0",
        range: "2.0.0",
        installScripts: false,
      },
    },
  ]);

  // GHSA-shared-1234 details fetched exactly ONCE across both batches
  const vulnDetailCalls = seen.filter((s) => s === "https://api.osv.dev/v1/vulns/GHSA-shared-1234");
  assert.equal(vulnDetailCalls.length, 1);
});

void test("3. installScripts: true given → no registry doc request; installScripts: null → one registry request; 404 → not-found; deps.dev omit with 200 → no not-found", async () => {
  const seen: string[] = [];

  const routes: Routes = {
    "POST https://api.osv.dev/v1/querybatch": () => ({ results: [{}, {}, {}, {}] }),

    "POST https://api.deps.dev/v3alpha/versionbatch": (body: unknown) => {
      // oxlint-disable-next-line no-unsafe-type-assertion
      const req = body as { requests?: { versionKey?: { name?: string; version?: string } }[] };
      const responses = (req.requests ?? []).map((r) => {
        if (r.versionKey?.name === "omitted-on-deps-dev") {
          // deps.dev omits this version
          return {};
        }
        return {
          version: {
            publishedAt: "2024-01-01T00:00:00Z",
            isDeprecated: false,
            deprecatedReason: "",
          },
        };
      });
      return { responses };
    },

    // p2 has installScripts: null -> registry doc requested
    "https://registry.npmjs.org/pkg-null-scripts/1.0.0": {
      name: "pkg-null-scripts",
      scripts: { postinstall: "node post.js" },
    },

    // 404 on registry
    // not present in routes, so fakeFetch returns 404 for https://registry.npmjs.org/missing-on-npm/1.0.0

    // omitted-on-deps-dev has 200 on registry
    "https://registry.npmjs.org/omitted-on-deps-dev/1.0.0": {
      name: "omitted-on-deps-dev",
      scripts: {},
    },
  };

  const svc = service(routes, seen);

  const screens = await svc.screen([
    // 1. installScripts: true given
    {
      lookup: {
        ecosystem: "npm",
        name: "pkg-has-scripts",
        version: "1.0.0",
        range: "1.0.0",
        installScripts: true,
      },
    },
    // 2. installScripts: null given
    {
      lookup: {
        ecosystem: "npm",
        name: "pkg-null-scripts",
        version: "1.0.0",
        range: "1.0.0",
        installScripts: null,
      },
    },
    // 3. registry 404
    {
      lookup: {
        ecosystem: "npm",
        name: "missing-on-npm",
        version: "1.0.0",
        range: "1.0.0",
        installScripts: null,
      },
    },
    // 4. deps.dev omitting version, but registry 200
    {
      lookup: {
        ecosystem: "npm",
        name: "omitted-on-deps-dev",
        version: "1.0.0",
        range: "1.0.0",
        installScripts: false,
      },
    },
  ]);

  // 1. installScripts: true given → no registry document request for it
  assert.ok(
    !seen.some((s) => s.includes("registry.npmjs.org/pkg-has-scripts")),
    "no registry document request for pkg-has-scripts",
  );
  assert.ok(
    screens[0]!.signals.some((s) => s.kind === "install-scripts"),
    "installScripts: true gives install-scripts signal",
  );

  // 2. installScripts: null given → one registry request
  assert.equal(
    seen.filter((s) => s === "https://registry.npmjs.org/pkg-null-scripts/1.0.0").length,
    1,
    "one registry request for pkg-null-scripts",
  );
  assert.ok(
    screens[1]!.signals.some((s) => s.kind === "install-scripts"),
    "parsed postinstall gives install-scripts signal",
  );

  // 3. registry 404 → not-found "Version not on npm"
  const missingSignal = screens[2]!.signals.find((s) => s.kind === "not-found");
  assert.ok(missingSignal, "not-found signal emitted on 404");
  assert.equal(missingSignal.text, "Version not on npm");

  // 4. deps.dev omitting a version with registry 200 → no not-found
  assert.ok(
    !screens[3]!.signals.some((s) => s.kind === "not-found"),
    "no not-found signal when registry is 200",
  );
});

void test("4. Equality: for the same faked facts, screen signals deep-equal the full insight's signals", async () => {
  const vuln: OsvRecord = {
    id: "GHSA-test-vulnerable",
    aliases: ["CVE-2024-1111"],
    summary: "Vulnerability in test-pkg",
    database_specific: { severity: "HIGH" },
    affected: [{ ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }] }],
  };

  const routes: Routes = {
    "https://api.deps.dev/v3/systems/npm/packages/test-pkg": {
      packageKey: { system: "NPM", name: "test-pkg" },
      versions: [
        {
          versionKey: { system: "NPM", name: "test-pkg", version: "1.2.3" },
          publishedAt: "2024-01-01T00:00:00Z",
          isDefault: true,
          isDeprecated: true,
          deprecatedReason: "use other-pkg instead",
        },
      ],
    },
    "https://api.deps.dev/v3/systems/npm/packages/test-pkg/versions/1.2.3": {
      publishedAt: "2024-01-01T00:00:00Z",
      isDeprecated: true,
      deprecatedReason: "use other-pkg instead",
      licenses: ["MIT"],
    },
    "https://api.npmjs.org/downloads/point/last-week/test-pkg": { downloads: 5000 },
    "https://registry.npmjs.org/test-pkg/1.2.3": {
      name: "test-pkg",
      version: "1.2.3",
      scripts: { install: "node install.js" },
    },
    "POST https://api.osv.dev/v1/query": { vulns: [vuln] },
    "POST https://api.osv.dev/v1/querybatch": () => ({
      results: [{ vulns: [{ id: "GHSA-test-vulnerable" }] }],
    }),
    "POST https://api.deps.dev/v3alpha/versionbatch": () => ({
      responses: [
        {
          version: {
            publishedAt: "2024-01-01T00:00:00Z",
            isDeprecated: true,
            deprecatedReason: "use other-pkg instead",
          },
        },
      ],
    }),
    "https://api.osv.dev/v1/vulns/GHSA-test-vulnerable": vuln,
  };

  const svc = service(routes);

  const screenResult = await svc.screen([
    {
      lookup: {
        ecosystem: "npm",
        name: "test-pkg",
        version: "1.2.3",
        range: "1.2.3",
        installScripts: null,
      },
    },
  ]);

  const insightResult = await svc.insight({
    ecosystem: "npm",
    name: "test-pkg",
    version: "1.2.3",
    range: "1.2.3",
  });

  assert.equal(screenResult.length, 1);
  assert.deepEqual(screenResult[0]!.signals, insightResult.signals);
});

void test("5. Route: 101 lookups → 400; an invalid lookup → 400 with no network call", async (t) => {
  const root = initRepo(t, "purr-screen-route-");
  const base = commitFile(root, "package.json", '{"name":"r","dependencies":{}}\n', "base");
  const head = commitFile(
    root,
    "package.json",
    '{"name":"r","dependencies":{"a":"1.0.0"}}\n',
    "head",
  );

  let networkCallCount = 0;
  const fakeInsightService = {
    insight: async () => {
      networkCallCount++;
      // oxlint-disable-next-line no-unsafe-type-assertion
      return {} as never;
    },
    screen: async (items: readonly DependencyScreenRequestItem[]) => {
      networkCallCount++;
      return items.map(() => ({ signals: [], unavailable: [] }));
    },
  };

  const { pr } = await startPrServer(t, {
    insight: fakeInsightService,
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: base.oid, headline: "base" }],
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    files: [],
  });

  // 1. 101 lookups -> 400
  const hundredAndOneItems: DependencyScreenRequestItem[] = [];
  for (let i = 0; i < 101; i++) {
    hundredAndOneItems.push({
      lookup: {
        ecosystem: "npm",
        name: `pkg-${i}`,
        version: "1.0.0",
        range: "1.0.0",
      },
    });
  }

  const res101 = await fetch(`${pr}/dependency-screen`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items: hundredAndOneItems }),
  });
  assert.equal(res101.status, 400);
  assert.equal(networkCallCount, 0, "no network calls for 101 lookups");

  // 2. An invalid lookup inside a screen request yields unavailable: ["invalid lookup"]
  const invalidItems = [
    {
      lookup: {
        ecosystem: "npm",
        name: "../invalid-name!!",
        version: "1.0.0",
        range: "1.0.0",
      },
    },
    {
      lookup: {
        ecosystem: "npm",
        name: "valid-pkg",
        version: "1.0.0",
        range: "1.0.0",
      },
    },
  ];

  const resInvalid = await fetch(`${pr}/dependency-screen`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items: invalidItems }),
  });
  assert.equal(resInvalid.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const data = (await resInvalid.json()) as { screens: { unavailable: string[] }[] };
  assert.deepEqual(data.screens[0]?.unavailable, ["invalid lookup"]);
  assert.equal(networkCallCount, 1, "valid lookup was still screened");
});

void test("6. Incomplete advisory details are unavailable, not clean, and recover on retry", async () => {
  let now = 1000000;
  let healthy = false;
  let vulnCalls = 0;
  const vuln: OsvRecord = {
    id: "GHSA-test",
    summary: "vulnerable",
    database_specific: { severity: "HIGH" },
    affected: [
      {
        package: { name: "test-pkg", ecosystem: "npm" },
        ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }],
      },
    ],
  };

  const routes: Routes = {
    "POST https://api.osv.dev/v1/querybatch": () => ({
      results: [{ vulns: [{ id: "GHSA-test" }] }],
    }),
    "POST https://api.deps.dev/v3alpha/versionbatch": () => ({
      responses: [{ version: { isDeprecated: false } }],
    }),
    "https://api.osv.dev/v1/vulns/GHSA-test": () => {
      vulnCalls++;
      if (!healthy) return new Response("{}", { status: 503 });
      return vuln;
    },
  };

  const svc = createInsightService({
    outbound: createOutbound({ fetch: fakeFetch(routes), now: () => now, scope: testScope }),
    cache: createTtlCache({ dir: null, now: () => now, scope: testScope }),
    now: () => now,
  });

  const req = [
    {
      lookup: {
        ecosystem: "npm",
        name: "test-pkg",
        version: "1.0.0",
        range: "1.0.0",
        installScripts: false,
      },
    },
  ];

  // 1. Initial failure
  const res1 = await svc.screen(req);
  assert.equal(res1.length, 1);
  assert.ok(res1[0]!.unavailable.includes("osv"), "osv should be in unavailable list");

  // 2. Recovery 2 minutes later
  healthy = true;
  now += 120000;
  const res2 = await svc.screen(req);
  assert.equal(res2.length, 1);
  assert.ok(
    res2[0]!.signals.some((s) => s.kind === "vulnerable"),
    "should report vulnerable signal after recovery",
  );
  assert.ok(!res2[0]!.unavailable.includes("osv"), "osv should not be unavailable after recovery");
  assert.ok(vulnCalls > 0, "outbound calls were made");
});

const okJson = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const highVuln = (id: string): OsvRecord => ({
  id,
  summary: "Old vulnerability",
  database_specific: { severity: "HIGH" },
  affected: [
    {
      package: { name: "test-pkg", ecosystem: "npm" },
      ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }],
    },
  ],
});

void test("a bump whose new version could not be scanned claims no fixes", async () => {
  let failOsv = false;
  const fetch: FetchLike = async (url, init) => {
    if (url.endsWith("/querybatch")) {
      if (failOsv) return okJson({}, 503);
      // oxlint-disable-next-line no-unsafe-type-assertion -- test request body
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        queries: unknown[];
      };
      return okJson({ results: body.queries.map(() => ({ vulns: [{ id: "GHSA-old" }] })) });
    }
    if (url.endsWith("/versionbatch")) return okJson({ responses: [{ version: {} }] });
    if (url.includes("/vulns/")) return okJson(highVuln("GHSA-old"));
    return okJson({});
  };
  const svc = createInsightService({
    outbound: createOutbound({ fetch, now: () => NOW, scope: testScope }),
    cache: createTtlCache({ now: () => NOW, dir: null, scope: testScope }),
    now: () => NOW,
  });
  const previous = { ecosystem: "npm", name: "test-pkg", version: "1.0.0", range: "1.0.0" };
  await svc.screen([{ lookup: { ...previous, installScripts: false } }]);
  failOsv = true;
  const [screen] = await svc.screen([
    {
      lookup: { ...previous, version: "2.0.0", range: "2.0.0", installScripts: false },
      previousLookup: previous,
    },
  ]);
  assert.ok(screen!.unavailable.includes("osv"));
  assert.ok(!screen!.signals.some((s) => s.kind === "fixes-vulnerabilities"));

  const insight = await svc.insight({
    ...previous,
    version: "2.0.0",
    range: "2.0.0",
    previousVersion: "1.0.0",
  });
  assert.ok(insight.unavailable.includes("osv"));
  assert.deepEqual(insight.fixedByChange, []);
});

void test("advisories still paging at the cap read as incomplete", async () => {
  let page = 0;
  const fetch: FetchLike = async (url) => {
    if (url.endsWith("/querybatch")) {
      page++;
      return okJson({ results: [{ vulns: [], next_page_token: `t${page}` }] });
    }
    if (url.endsWith("/versionbatch")) return okJson({ responses: [{ version: {} }] });
    return okJson({});
  };
  const svc = createInsightService({
    outbound: createOutbound({ fetch, now: () => NOW, scope: testScope }),
    cache: createTtlCache({ now: () => NOW, dir: null, scope: testScope }),
    now: () => NOW,
  });
  const [screen] = await svc.screen([
    {
      lookup: {
        ecosystem: "npm",
        name: "test-pkg",
        version: "1.0.0",
        range: "1.0.0",
        installScripts: false,
      },
    },
  ]);
  assert.equal(page, 5);
  assert.ok(screen!.unavailable.includes("osv"));
});

void test("an explicit retry reaches every recovered fact source", async () => {
  let healthy = false;
  const calls = { registry: 0, osv: 0, versionbatch: 0 };
  const fetch: FetchLike = async (url, init) => {
    if (url.startsWith("https://registry.npmjs.org/")) {
      calls.registry++;
      return healthy ? okJson({ scripts: {} }) : okJson({}, 503);
    }
    if (url.endsWith("/querybatch")) {
      calls.osv++;
      // oxlint-disable-next-line no-unsafe-type-assertion -- test request body
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        queries: unknown[];
      };
      return healthy ? okJson({ results: body.queries.map(() => ({})) }) : okJson({}, 503);
    }
    if (url.endsWith("/versionbatch")) {
      calls.versionbatch++;
      return healthy ? okJson({ responses: [{ version: {} }] }) : okJson({}, 503);
    }
    if (url.includes("/downloads/")) return okJson({ downloads: 1 });
    if (url.includes("/versions/")) return okJson({});
    return okJson({ versions: [{ versionKey: { version: "1.0.0" }, isDefault: true }] });
  };
  const svc = createInsightService({
    outbound: createOutbound({ fetch, now: () => NOW, scope: testScope }),
    cache: createTtlCache({ now: () => NOW, dir: null, scope: testScope }),
    now: () => NOW,
  });
  const query = { ecosystem: "npm", name: "test-pkg", version: "1.0.0", range: "1.0.0" };
  const failed = await svc.insight(query);
  assert.ok(failed.unavailable.includes("npm registry"));
  assert.ok(failed.unavailable.includes("osv"));
  healthy = true;
  const retried = await svc.insight({ ...query, fresh: true });
  assert.deepEqual(retried.unavailable, []);
  assert.deepEqual(calls, { registry: 2, osv: 2, versionbatch: 2 });
});
