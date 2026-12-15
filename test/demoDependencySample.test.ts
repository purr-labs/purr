// The demo's package facts: its fictional package's advisory is answered from the recorded
// sample through the normal insight analysis, with no connection opened. The demo's registration
// supplies it (`LocalProviderRegistration.dependencyInsight`); a change whose provider supplies
// none reads the public sources' service, as it always did.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  DEMO_PROVIDER,
  type DependencyChangeItem,
  type DependencyInsightPayload,
  type DependencyScreen,
  type DependencyScreenRequestItem,
} from "@purr/api-types";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createDisposerScope } from "../src/cache.ts";
import { createTtlCache } from "../src/dependencies/cache.ts";
import type { Fetched, Outbound } from "../src/dependencies/fetch.ts";
import type { InsightQuery, InsightService } from "../src/dependencies/insight.ts";
import { versionFactsFor } from "../src/dependencies/npm/facts.ts";
import {
  createDemoDependencyInsight,
  demoInsightDeps,
  SAMPLE_ADVISORY_ID,
  SAMPLE_AFFECTED_VERSION,
  SAMPLE_FIXED_VERSION,
  SAMPLE_PACKAGE,
} from "../src/providers/demo/dependencySample.ts";
import { demoRegistration } from "../src/providers/demo/provider.ts";
import { demoScenariosDir } from "../src/providers/demo/scenarios.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { sandboxProviders } from "./helpers/localProvider.ts";
import { withEnv } from "./helpers/env.ts";
import { tmpDir } from "./helpers/tmp.ts";

/**
 * Every request `fetch` is asked for that leaves the machine, refused: replaced before anything
 * captures `fetch`, so the server's own outbound is watched too.
 */
const watchOutbound = (t: TestContext): string[] => {
  const outbound: string[] = [];
  const real = globalThis.fetch;
  const watched: typeof globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      outbound.push(url.href);
      return Promise.reject(new Error(`outbound request refused: ${url.href}`));
    }
    return real(input, init);
  };
  globalThis.fetch = watched;
  t.after(() => {
    globalThis.fetch = real;
  });
  return outbound;
};

/** The demo changes `base` offers on its boot data, one per scenario, by the locator it gives. */
const demoOffers = async (
  base: string,
): Promise<{ locator: string; scenario: string; language: string }[]> => {
  const res = await fetch(`${base}/api/boot`);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own boot answer
  const boot = JSON.parse(text) as {
    localChanges?: { ref: { locator: string }; scenario?: { id: string; language: string } }[];
  };
  return (boot.localChanges ?? []).flatMap(({ ref, scenario }) =>
    scenario ? [{ locator: ref.locator, scenario: scenario.id, language: scenario.language }] : [],
  );
};

const lookup = (version: string) => ({
  ecosystem: "npm",
  name: SAMPLE_PACKAGE,
  version,
  range: version,
});

/** A sample's answer: marked as one, with no link, since no public page exists for it. */
const assertSample = (payload: DependencyInsightPayload): void => {
  assert.equal(payload.sample, true);
  assert.deepEqual(payload.links, []);
  assert.equal(payload.repo, null);
  for (const advisory of [...payload.advisories, ...payload.fixedByChange]) {
    assert.equal(advisory.url, null, advisory.id);
  }
};

const assertAffected = (payload: DependencyInsightPayload): void => {
  assertSample(payload);
  assert.deepEqual(payload.unavailable, []);
  assert.equal(payload.version, SAMPLE_AFFECTED_VERSION);
  assert.deepEqual(
    payload.advisories.map((a) => [a.id, a.severity, a.fixedIn]),
    [[SAMPLE_ADVISORY_ID, "LOW", SAMPLE_FIXED_VERSION]],
  );
  assert.match(payload.advisories[0]!.summary, /^Fictional advisory recorded for the Purr demo/);
  assert.match(payload.advisories[0]!.summary, /docs example preview/);
  assert.equal(payload.upgradeTo, SAMPLE_FIXED_VERSION);
  assert.deepEqual(payload.fixedByChange, []);
  assert.ok(payload.signals.some((s) => s.kind === "vulnerable"));
};

const assertFixed = (payload: DependencyInsightPayload): void => {
  assertSample(payload);
  assert.deepEqual(payload.unavailable, []);
  assert.equal(payload.version, SAMPLE_FIXED_VERSION);
  assert.deepEqual(payload.advisories, []);
  assert.deepEqual(
    payload.fixedByChange.map((a) => a.id),
    [SAMPLE_ADVISORY_ID],
  );
  assert.ok(payload.signals.some((s) => s.kind === "fixes-vulnerabilities"));
};

void test("the sample answers the change's added version as affected and the push's as fixing it, without a connection", async (t) => {
  const outbound = watchOutbound(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const demo = createDemoDependencyInsight(scope);

  // The change adds 1.0.0: the recorded advisory affects it, fixed in 1.0.1.
  const added = await demo.insight({ ...lookup(SAMPLE_AFFECTED_VERSION) });
  assertAffected(added);
  assert.equal(added.latestVersion, SAMPLE_FIXED_VERSION);
  assert.deepEqual(added.details, {
    kind: "npm",
    weeklyDownloads: null,
    firstPublishedAt: "2026-11-02T09:00:00Z",
    installScripts: [],
    rangeMinVersion: null,
    rangeMinPublishedAt: null,
  });

  // The push moves to 1.0.1: since the review, the change fixes the advisory.
  assertFixed(
    await demo.insight({
      ...lookup(SAMPLE_FIXED_VERSION),
      previousVersion: SAMPLE_AFFECTED_VERSION,
    }),
  );

  // The lockfile's entries are screened through the same sample.
  const screens = await demo.screen([
    { lookup: lookup(SAMPLE_AFFECTED_VERSION) },
    { lookup: lookup(SAMPLE_FIXED_VERSION), previousLookup: lookup(SAMPLE_AFFECTED_VERSION) },
  ]);
  assert.deepEqual(
    screens.map((s) => [s.unavailable, s.signals.map((signal) => signal.kind)]),
    [
      [[], ["vulnerable"]],
      [[], ["fixes-vulnerabilities"]],
    ],
  );

  // A version the fictional package never published reads as one npm does not have.
  const unpublished = await demo.insight({ ...lookup("9.9.9") });
  assert.equal(unpublished.versionNotFound, true);

  assert.deepEqual(outbound, []);
});

void test("a package outside the sample is unavailable in the demo, never clean and never fetched", async (t) => {
  const outbound = watchOutbound(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const demo = createDemoDependencyInsight(scope);

  const other = await demo.insight({
    ecosystem: "npm",
    name: "left-pad",
    version: "1.3.0",
    range: "1.3.0",
  });
  assert.deepEqual(other.advisories, []);
  assert.ok(other.unavailable.includes("osv"), JSON.stringify(other.unavailable));
  assert.ok(other.unavailable.includes("deps.dev"), JSON.stringify(other.unavailable));

  // Screened beside the sample package, neither reads clean: the batch is answered whole or not at all.
  const screens = await demo.screen([
    { lookup: lookup(SAMPLE_AFFECTED_VERSION) },
    { lookup: { ecosystem: "npm", name: "left-pad", version: "1.3.0", range: "1.3.0" } },
  ]);
  for (const screen of screens) assert.ok(screen.unavailable.includes("osv"));

  // An image's registry is never asked either.
  const image = await demo.insight({
    ecosystem: "docker",
    name: "node",
    version: "20",
    range: "20",
  });
  assert.ok(image.unavailable.length > 0, JSON.stringify(image.unavailable));

  assert.deepEqual(outbound, []);
});

/** An outbound that answers deps.dev's version batch for every request, recording what it was asked. */
const answeringOutbound = (asked: string[]): Outbound => ({
  json: <T>(url: string, options?: { body?: unknown }): Promise<Fetched<T>> => {
    asked.push(`${url} ${JSON.stringify(options?.body ?? null)}`);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deps.dev's batch request, as facts.ts sends it
    const { requests } = (options?.body ?? { requests: [] }) as { requests: unknown[] };
    const value = {
      responses: requests.map(() => ({ version: { publishedAt: "2020-01-01T00:00:00Z" } })),
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deps.dev's batch answer shape
    return Promise.resolve({ kind: "ok", value } as Fetched<T>);
  },
  request: () => Promise.resolve({ kind: "unavailable" }),
});

void test("a demo lookup and a live lookup in one tick never share a deps.dev batch", async (t) => {
  // Both orders, each with fresh services and caches, so each lookup reaches a batch.
  for (const order of ["live first", "demo first"] as const) {
    const scope = createDisposerScope();
    t.after(() => scope.dispose());
    const asked: string[] = [];
    const live = {
      outbound: answeringOutbound(asked),
      cache: createTtlCache({ now: () => Date.now(), dir: null, scope }),
      now: () => Date.now(),
    };
    const demo = demoInsightDeps(scope);
    const askLive = () => versionFactsFor([{ name: "left-pad", version: "1.3.0" }], live);
    const askDemo = () =>
      versionFactsFor([{ name: SAMPLE_PACKAGE, version: SAMPLE_AFFECTED_VERSION }], demo);
    const [liveFacts, demoFacts] =
      order === "live first"
        ? await Promise.all([askLive(), askDemo()])
        : await Promise.all([askDemo(), askLive()]).then(([d, l]) => [l, d] as const);

    // The live source was asked once, about its own lookup alone.
    assert.deepEqual(
      asked,
      [
        `https://api.deps.dev/v3alpha/versionbatch ${JSON.stringify({
          requests: [{ versionKey: { system: "NPM", name: "left-pad", version: "1.3.0" } }],
        })}`,
      ],
      order,
    );
    assert.deepEqual(
      liveFacts.get("left-pad@1.3.0"),
      { deprecated: null, publishedAt: "2020-01-01T00:00:00Z" },
      order,
    );
    // The demo's lookup was answered from its recording.
    assert.deepEqual(
      demoFacts.get(`${SAMPLE_PACKAGE}@${SAMPLE_AFFECTED_VERSION}`),
      { deprecated: null, publishedAt: "2026-11-02T09:00:00Z" },
      order,
    );
  }
});

/** An insight service standing for the live one: it records each query and answers nothing. */
const recordingInsight = (): InsightService & { queries: string[] } => {
  const queries: string[] = [];
  const empty = (query: InsightQuery): DependencyInsightPayload => ({
    ecosystem: query.ecosystem,
    name: query.name,
    version: query.version,
    versionSource: "given",
    publishedAt: null,
    latestVersion: null,
    latestPublishedAt: null,
    deprecated: null,
    license: null,
    repo: null,
    advisories: [],
    fixedByChange: [],
    endOfLife: [],
    links: [],
    details: {
      kind: "npm",
      weeklyDownloads: null,
      firstPublishedAt: null,
      installScripts: null,
      rangeMinVersion: null,
      rangeMinPublishedAt: null,
    },
    signals: [],
    unavailable: ["live"],
    notFound: false,
    versionNotFound: false,
    noMatchingVersion: false,
  });
  return {
    queries,
    insight: (query) => {
      queries.push(`insight ${query.name}@${query.version}`);
      return Promise.resolve(empty(query));
    },
    screen: (items: readonly DependencyScreenRequestItem[]) => {
      for (const item of items) queries.push(`screen ${item.lookup.name}@${item.lookup.version}`);
      return Promise.resolve(
        items.map((): DependencyScreen => ({ signals: [], unavailable: ["live"] })),
      );
    },
  };
};

void test("the server answers the demo's package facts from the sample its registration supplies, and every other change's as before", async (t) => {
  const registration = demoRegistration();
  assert.equal(typeof registration.dependencyInsight, "function", "the demo supplies its sample");
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-demo-deps-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-demo-deps-cache-"),
    PURR_GC: "0",
  });
  const outbound = watchOutbound(t);
  const gh = fakeGitHub(t, { login: "octocat" });
  const live = recordingInsight();
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    dependencyInsight: live,
    providers: new Map([
      ...sandboxProviders({
        name: "sandbox",
        viewer: "sandbox-reviewer",
        display: { owner: "local", repo: "sandbox" },
      }),
      [DEMO_PROVIDER, registration],
    ]),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const path = (locator: string) => `${base}/api/pr/${encodeURIComponent(locator)}`;
  const typescript = (await demoOffers(base)).find((offer) => offer.scenario === "typescript");
  assert.ok(typescript, "the demo offers its TypeScript scenario");
  const demo = path(typescript.locator);
  const ordinary = path("testlocal:local:sandbox#1");

  const read = async <T>(res: Response): Promise<T> => {
    const text = await res.text();
    assert.equal(res.status, 200, text);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
    return JSON.parse(text) as T;
  };
  const insight = (at: string, version: string, previous?: string) =>
    fetch(
      `${at}/dependency-insight?ecosystem=npm&name=${SAMPLE_PACKAGE}&version=${version}&range=${version}${
        previous ? `&previousVersion=${previous}` : ""
      }`,
    ).then((res) => read<DependencyInsightPayload>(res));
  const screen = (at: string) =>
    fetch(`${at}/dependency-screen`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [
          { lookup: lookup(SAMPLE_AFFECTED_VERSION) },
          { lookup: lookup(SAMPLE_FIXED_VERSION), previousLookup: lookup(SAMPLE_AFFECTED_VERSION) },
        ],
      }),
    }).then((res) => read<{ screens: DependencyScreen[] }>(res));

  // The demo's change: the recorded sample, through the normal analysis.
  assertAffected(await insight(demo, SAMPLE_AFFECTED_VERSION));
  assertFixed(await insight(demo, SAMPLE_FIXED_VERSION, SAMPLE_AFFECTED_VERSION));
  assert.deepEqual(
    (await screen(demo)).screens.map((s) => s.signals.map((signal) => signal.kind)),
    [["vulnerable"], ["fixes-vulnerabilities"]],
  );
  assert.deepEqual(live.queries, [], "the demo's package facts reached the live service");

  // Any other change: the service it always had, asked the same questions.
  assert.deepEqual((await insight(ordinary, SAMPLE_AFFECTED_VERSION)).unavailable, ["live"]);
  assert.deepEqual(
    (await screen(ordinary)).screens.map((s) => s.unavailable),
    [["live"], ["live"]],
  );
  assert.deepEqual(live.queries, [
    `insight ${SAMPLE_PACKAGE}@${SAMPLE_AFFECTED_VERSION}`,
    `screen ${SAMPLE_PACKAGE}@${SAMPLE_AFFECTED_VERSION}`,
    `screen ${SAMPLE_PACKAGE}@${SAMPLE_FIXED_VERSION}`,
  ]);

  assert.deepEqual(outbound, []);
});

void test("every demo scenario's change adds the fictional docs tool as a dev dependency, with the sample's advisory, and its unchanged packages stay offline", async (t) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-demo-deps-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-demo-deps-cache-"),
    PURR_GC: "0",
  });
  const outbound = watchOutbound(t);
  const gh = fakeGitHub(t, { login: "octocat" });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    providers: new Map([[DEMO_PROVIDER, demoRegistration()]]),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const read = async <T>(res: Response): Promise<T> => {
    const text = await res.text();
    assert.equal(res.status, 200, text);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
    return JSON.parse(text) as T;
  };

  const offers = await demoOffers(base);
  assert.ok(
    offers.some((offer) => offer.scenario === "typescript"),
    JSON.stringify(offers),
  );
  for (const { locator, scenario, language } of offers) {
    const demo = `${base}/api/pr/${encodeURIComponent(locator)}`;
    const insight = (query: Record<string, string>) =>
      fetch(`${demo}/dependency-insight?${new URLSearchParams(query)}`).then((res) =>
        read<DependencyInsightPayload>(res),
      );

    const { items } = await read<{ items: DependencyChangeItem[] }>(
      await fetch(`${demo}/dependencies?scope=head`),
    );
    // The manifest adds it as a dev dependency and the lockfile records it as one; nothing the
    // change leaves alone (`typescript` in the TypeScript scenario) is listed.
    assert.deepEqual(
      items
        .map((item) => [item.path, item.origin, item.name, item.change, item.version])
        .toSorted((x, y) => String(x[0]).localeCompare(String(y[0]))),
      [
        ["package-lock.json", "lockfile", SAMPLE_PACKAGE, "added", SAMPLE_AFFECTED_VERSION],
        ["package.json", "manifest", SAMPLE_PACKAGE, "added", SAMPLE_AFFECTED_VERSION],
      ],
      language,
    );
    const manifest = items.find((item) => item.origin === "manifest");
    assert.equal(manifest?.section, "devDependencies", language);
    // purr reads no dev flag from a lockfile: the scenario's own lockfile entry carries it.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario's npm lockfile
    const lock = JSON.parse(
      readFileSync(
        join(demoScenariosDir(), scenario, "commits", "change-1", "files", "package-lock.json"),
        "utf8",
      ),
    ) as { packages: Record<string, { version?: string; dev?: boolean }> };
    assert.deepEqual(
      lock.packages[`node_modules/${SAMPLE_PACKAGE}`]?.dev,
      true,
      `${language}: the lockfile records ${SAMPLE_PACKAGE} as a dev dependency`,
    );
    for (const item of items) {
      assert.ok(item.lookup, `${language}: ${item.path}`);
      assertAffected(
        await insight({
          ecosystem: item.lookup.ecosystem,
          name: item.lookup.name,
          version: item.lookup.version ?? "",
          range: item.lookup.range,
        }),
      );
    }

    // Asked anyway, a package outside the sample reads as unavailable, never clean.
    const typescript = await insight({
      ecosystem: "npm",
      name: "typescript",
      version: "5.9.3",
      range: "5.9.3",
    });
    assert.deepEqual(typescript.advisories, []);
    assert.ok(typescript.unavailable.includes("osv"), JSON.stringify(typescript.unavailable));
    assert.ok(typescript.unavailable.includes("deps.dev"), JSON.stringify(typescript.unavailable));
  }

  assert.deepEqual(outbound, []);
});
