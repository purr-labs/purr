import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, readFileSync, mkdirSync, symlinkSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

interface Diagnostic {
  message: string;
  code: string;
  filename?: string;
  labels?: { span: { line: number } }[];
}

void test("client cache access lint rules with real repository config", (t: TestContext) => {
  const tmp = tmpDir(t, "purr-lint-client-");

  // Verify repository configuration rules and exemption overrides directly
  const parsedConfig: unknown = JSON.parse(readFileSync(resolve(".oxlintrc.json"), "utf8"));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const rawConfig = parsedConfig as {
    rules: Record<string, unknown>;
    overrides: { files: string[]; rules: Record<string, unknown> }[];
  };
  assert.equal(
    rawConfig.rules["@tanstack/query/no-rest-destructuring"],
    "error",
    "@tanstack/query/no-rest-destructuring must be error severity",
  );

  const webOverride = rawConfig.overrides.find((o) => o.files.includes("web/src/**"));
  assert.ok(webOverride, "web/src/** override must exist");
  assert.equal(webOverride.rules["purr/query-definitions"], "error");
  assert.ok(webOverride.rules["no-restricted-imports"]);
  assert.ok(webOverride.rules["no-restricted-properties"]);

  const exemptOverride = rawConfig.overrides.find(
    (o) => o.files.includes("web/src/queries/**") && o.files.includes("web/src/test/**"),
  );
  assert.ok(exemptOverride, "exempt paths override must exist");
  assert.equal(exemptOverride.files.includes("web/src/lib/cacheOps.ts"), false);
  assert.equal(exemptOverride.files.includes("web/src/lib/cache/**"), false);
  assert.equal(
    exemptOverride.rules["@tanstack/query/no-rest-destructuring"],
    "off",
    "@tanstack/query/no-rest-destructuring must be off in exempt paths",
  );
  assert.equal(exemptOverride.rules["no-restricted-imports"], "off");
  assert.equal(exemptOverride.rules["no-restricted-properties"], "off");
  assert.equal(exemptOverride.rules["purr/query-definitions"], "off");

  const oxlintBin = resolve("node_modules/.bin/oxlint");
  const configPath = join(tmp, ".oxlintrc.json");

  // Copy the real repository config verbatim so oxlint evaluates relative paths against tmp
  copyFileSync(resolve(".oxlintrc.json"), configPath);

  // Ensure oxlint running with cwd=tmp resolves relative plugin paths and node_modules
  symlinkSync(resolve("lint"), join(tmp, "lint"));

  mkdirSync(join(tmp, "web/src/components"), { recursive: true });
  mkdirSync(join(tmp, "web/src/queries"), { recursive: true });
  mkdirSync(join(tmp, "web/src/lib/cache"), { recursive: true });
  mkdirSync(join(tmp, "web/src/test"), { recursive: true });

  // Fixture 1: documented cache methods and QueryFilters are allowed.
  const aliasedClientFile = join(tmp, "web/src/components/AliasedClient.tsx");
  writeFileSync(
    aliasedClientFile,
    `import { useQueryClient } from "@tanstack/react-query";
const c = useQueryClient();
c.setQueryData(["item"], { value: 1 });
void c.invalidateQueries({ queryKey: ["item"], refetchType: "none" });
c.setOptions({});
`,
  );

  // Fixture 2: a non-query `store.subscribe(…)`, which is allowed
  const storeSubscribeFile = join(tmp, "web/src/components/StoreSubscribe.tsx");
  writeFileSync(
    storeSubscribeFile,
    `const store = { subscribe: (_fn: () => void) => () => {} };
store.subscribe(() => {});
`,
  );

  // Fixture 3: a direct `queryClient` in a `*.test.tsx`, which is allowed
  const testFile = join(tmp, "web/src/components/DirectClient.test.tsx");
  writeFileSync(
    testFile,
    `import { queryClient } from "../queryClient.ts";
queryClient.setQueryData(["item"], { value: 2 });
`,
  );

  // Fixture 4: a `queryOptions` literal outside `web/src/queries/`, which is flagged
  const adhocQueryFile = join(tmp, "web/src/components/AdhocQuery.tsx");
  writeFileSync(
    adhocQueryFile,
    `import { queryOptions } from "@tanstack/react-query";
export const adhoc = queryOptions({
  queryKey: ["adhoc"],
  queryFn: async () => ({ value: 3 }),
});
`,
  );

  // Fixture 5: product module importing from internal web/src/lib/cache/*, which is flagged
  const facadeBypassFile = join(tmp, "web/src/components/FacadeBypass.ts");
  writeFileSync(
    facadeBypassFile,
    `import type { QueryClient } from "@tanstack/react-query";
import type { PrRefPayload } from "@purr/api-types";
import { publishData } from "../lib/cache/publication.ts";
import { sessionKey } from "../queries/keys.ts";
export function overwriteSession(client: QueryClient, pr: PrRefPayload): void {
  publishData(client, sessionKey(pr), { arbitraryPayload: true }, null);
}
`,
  );

  // Negative control: canonical query definition inside web/src/queries/, which is allowed
  const canonicalQueryFile = join(tmp, "web/src/queries/Canonical.ts");
  writeFileSync(
    canonicalQueryFile,
    `import { queryOptions } from "@tanstack/react-query";
export const canonical = queryOptions({
  queryKey: ["canonical"],
  queryFn: async () => ({ value: 4 }),
});
`,
  );

  // Negative control: importing the app queryClient singleton in imperative code is allowed
  const cacheOpsFile = join(tmp, "web/src/lib/cacheOps.ts");
  writeFileSync(
    cacheOpsFile,
    `import { queryClient } from "../queryClient.ts";
queryClient.getQueryData(["item"]);
export const cacheOps = { queryClient };
`,
  );

  // Negative control: web/src/test/** is exempt
  const testHarnessFile = join(tmp, "web/src/test/harness.tsx");
  writeFileSync(
    testHarnessFile,
    `import { useQuery } from "@tanstack/react-query";
import { queryClient } from "../queryClient.ts";
queryClient.setQueryData(["item"], 5);
const query = useQuery({ queryKey: ["test"], queryFn: () => 1 });
export const { data, ...rest } = query;
`,
  );

  // Negative controls: a Map or Set method with a restricted-looking name on a non-client object,
  // such as map.clear(), which is not in the list, and cache.subscribe, must not be flagged unless named in the plan
  const negativeControlsFile = join(tmp, "web/src/components/NegativeControls.tsx");
  writeFileSync(
    negativeControlsFile,
    `const map = new Map<string, number>();
map.clear();
const cache = { subscribe: (_fn: () => void) => () => {}, find: (_filter: unknown) => undefined };
cache.subscribe(() => {});
cache.find({ queryKey: ["item"] });
const diagnostic = { queryKey: ["item"], value: 1 };
console.log(diagnostic);
`,
  );

  // Negative control: importing createProductionQueryClient and queryClient from queryClient.ts in product code is allowed
  const allowedFactoryFile = join(tmp, "web/src/components/AllowedFactoryImport.tsx");
  writeFileSync(
    allowedFactoryFile,
    `import { createProductionQueryClient, queryClient } from "../queryClient.ts";
const c = createProductionQueryClient();
console.log(c, queryClient);
`,
  );

  // Additional fixture: restricted imports (useCachedQuery)
  const restrictedImportFile = join(tmp, "web/src/components/RestrictedImports.tsx");
  writeFileSync(
    restrictedImportFile,
    `import { queryClient } from "../queryClient.ts";
import { useCachedQuery } from "../lib/useCachedQuery.ts";
console.log(queryClient, useCachedQuery);
`,
  );

  // Fixture 5: objects with refetch* properties outside exempt paths are flagged
  const refetchPropsFile = join(tmp, "web/src/components/RefetchProperties.tsx");
  writeFileSync(
    refetchPropsFile,
    `export const r1 = { refetch: () => {} };
export const r2 = { refetches: true };
export const r3 = { refetching: false };
`,
  );

  // Fixture 6: rest destructuring on query result outside exempt paths is flagged
  const restDestructuringFile = join(tmp, "web/src/components/RestDestructuring.tsx");
  writeFileSync(
    restDestructuringFile,
    `import { useQuery } from "@tanstack/react-query";
const query = useQuery({ queryKey: ["test"], queryFn: () => 1 });
export const { data, ...rest } = query;
`,
  );

  // Fixture 6: product modules (reviewReads, viewReaction, reviewOwners, fullPrefetch)
  // must NOT be exempt from cache discipline rules. Internal imports are flagged but documented cache methods are allowed.
  const productPaths = [
    "web/src/lib/reviewReads.ts",
    "web/src/lib/viewReaction.ts",
    "web/src/lib/reviewOwners.ts",
    "web/src/lib/fullPrefetch.ts",
  ];
  for (const relPath of productPaths) {
    const fullPath = join(tmp, relPath);
    writeFileSync(
      fullPath,
      `import type { QueryClient } from "@tanstack/react-query";
import { publishData } from "./cache/publication.ts";
export function touch(client: QueryClient): void {
  publishData(client, ["k"], {}, null);
  client.setQueryData(["k"], 1);
}
`,
    );
  }

  const filesToLint = [
    "web/src/components/AliasedClient.tsx",
    "web/src/components/StoreSubscribe.tsx",
    "web/src/components/DirectClient.test.tsx",
    "web/src/components/AdhocQuery.tsx",
    "web/src/components/FacadeBypass.ts",
    "web/src/queries/Canonical.ts",
    "web/src/lib/cacheOps.ts",
    "web/src/test/harness.tsx",
    "web/src/components/AllowedFactoryImport.tsx",
    "web/src/components/NegativeControls.tsx",
    "web/src/components/RestrictedImports.tsx",
    "web/src/components/RefetchProperties.tsx",
    "web/src/components/RestDestructuring.tsx",
    ...productPaths,
  ];

  let diagnostics: Diagnostic[] = [];
  try {
    execFileSync(oxlintBin, ["-c", configPath, "-f", "json", ...filesToLint], {
      cwd: tmp,
      env: { ...process.env, NODE_PATH: resolve("node_modules") },
      encoding: "utf8",
    });
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "stdout" in error) {
      const stdout = String(error.stdout);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const data = JSON.parse(stdout) as { diagnostics?: Diagnostic[] };
      diagnostics = data.diagnostics || [];
    }
  }

  // Filter out any standard unrelated noise like unused vars if any
  const relevantDiagnostics = diagnostics.filter((d) =>
    [
      "eslint(no-restricted-properties)",
      "eslint(no-restricted-imports)",
      "purr(query-definitions)",
      "@tanstack/query(no-rest-destructuring)",
    ].includes(d.code),
  );

  // 1. Fixture 1: Aliased client must be flagged for restricted property setQueryData
  const aliasedHits = relevantDiagnostics.filter(
    (d) =>
      d.filename?.includes("AliasedClient.tsx") && d.code === "eslint(no-restricted-properties)",
  );
  assert.equal(aliasedHits.length, 1, "direct option mutation must be flagged once");
  assert.equal(
    relevantDiagnostics.filter(
      (d) => d.filename?.includes("AliasedClient.tsx") && d.code === "purr(query-definitions)",
    ).length,
    0,
    "standard QueryFilters must be allowed",
  );

  // 2. Fixture 2: store.subscribe must be allowed
  const storeHits = relevantDiagnostics.filter((d) => d.filename?.includes("StoreSubscribe.tsx"));
  assert.equal(storeHits.length, 0, "store.subscribe must be allowed with 0 diagnostics");

  // 3. Fixture 3: queryClient in *.test.tsx must be allowed
  const testHits = relevantDiagnostics.filter((d) => d.filename?.includes("DirectClient.test.tsx"));
  assert.equal(testHits.length, 0, "queryClient in *.test.tsx must be allowed with 0 diagnostics");

  // 4. Fixture 4: queryOptions literal outside web/src/queries/ must be flagged by purr/query-definitions
  const adhocHits = relevantDiagnostics.filter(
    (d) => d.filename?.includes("AdhocQuery.tsx") && d.code === "purr(query-definitions)",
  );
  assert.equal(
    adhocHits.length,
    1,
    "queryOptions literal outside web/src/queries must be flagged by purr/query-definitions",
  );
  assert.equal(
    adhocHits[0]?.message,
    "define queries with defineQuery() in web/src/queries",
    "message must match exact contract",
  );

  // 5. Fixture 5: product module importing from internal web/src/lib/cache/* must be flagged
  const bypassHits = relevantDiagnostics.filter(
    (d) => d.filename?.includes("FacadeBypass.ts") && d.code === "eslint(no-restricted-imports)",
  );
  assert.equal(
    bypassHits.length,
    1,
    "importing internal cache module in product code must be flagged by no-restricted-imports",
  );
  assert.ok(
    bypassHits[0]?.message.includes("restricted from being used by a pattern"),
    "message must indicate restricted import pattern",
  );

  // 6. Fixture 6: product modules must be flagged for both restricted import and restricted property
  for (const p of productPaths) {
    const base = p.split("/").pop()!;
    const importHits = relevantDiagnostics.filter(
      (d) => d.filename?.includes(base) && d.code === "eslint(no-restricted-imports)",
    );
    assert.equal(
      importHits.length,
      1,
      `product module ${p} importing internal cache must be flagged by no-restricted-imports`,
    );
    const propHits = relevantDiagnostics.filter(
      (d) => d.filename?.includes(base) && d.code === "eslint(no-restricted-properties)",
    );
    assert.equal(propHits.length, 0, `product module ${p} using setQueryData must be allowed`);
  }

  // Negative control 1: queryOptions literal inside web/src/queries/ must be allowed
  const canonicalHits = relevantDiagnostics.filter((d) => d.filename?.includes("Canonical.ts"));
  assert.equal(
    canonicalHits.length,
    0,
    "queryOptions literal inside web/src/queries must be allowed with 0 diagnostics",
  );

  // Negative control 2: importing queryClient in imperative modules is allowed
  const cacheOpsHits = relevantDiagnostics.filter((d) => d.filename?.includes("cacheOps.ts"));
  assert.equal(cacheOpsHits.length, 0, "importing queryClient must be allowed with 0 diagnostics");

  // Negative control 3: web/src/test/** must be exempt
  const testHarnessHits = relevantDiagnostics.filter((d) => d.filename?.includes("harness.tsx"));
  assert.equal(testHarnessHits.length, 0, "web/src/test/** must be exempt with 0 diagnostics");

  // Negative control 4: importing createProductionQueryClient from queryClient.ts in product code is allowed
  const allowedFactoryHits = relevantDiagnostics.filter((d) =>
    d.filename?.includes("AllowedFactoryImport.tsx"),
  );
  assert.equal(
    allowedFactoryHits.length,
    0,
    "importing createProductionQueryClient from queryClient.ts must be allowed with 0 diagnostics",
  );

  // Negative control 5: map.clear() and cache.subscribe must be allowed
  const negativeControlHits = relevantDiagnostics.filter((d) =>
    d.filename?.includes("NegativeControls.tsx"),
  );
  assert.equal(
    negativeControlHits.length,
    0,
    "map.clear() and cache.subscribe must not be flagged",
  );

  // Restricted imports fixture: useCachedQuery in product code must be flagged while queryClient is allowed
  const importHits = relevantDiagnostics.filter(
    (d) =>
      d.filename?.includes("RestrictedImports.tsx") && d.code === "eslint(no-restricted-imports)",
  );
  assert.equal(
    importHits.length,
    1,
    "useCachedQuery import must be flagged while queryClient is allowed",
  );

  // Fixture 5: objects with refetch, refetches, refetching must all be flagged by purr(query-definitions)
  const refetchHits = relevantDiagnostics.filter(
    (d) => d.filename?.includes("RefetchProperties.tsx") && d.code === "purr(query-definitions)",
  );
  assert.equal(refetchHits.length, 3, "refetch, refetches, refetching must all be flagged");

  // Fixture 6: rest destructuring on useQuery outside exempt paths must be flagged
  const restDestructuringHits = relevantDiagnostics.filter(
    (d) =>
      d.filename?.includes("RestDestructuring.tsx") &&
      d.code === "@tanstack/query(no-rest-destructuring)",
  );
  assert.equal(
    restDestructuringHits.length,
    1,
    "rest destructuring outside exempt paths must be flagged",
  );

  // Negative control 6: rest destructuring inside web/src/test/harness.tsx is exempt
  const testRestDestructuringHits = relevantDiagnostics.filter(
    (d) =>
      d.filename?.includes("harness.tsx") && d.code === "@tanstack/query(no-rest-destructuring)",
  );
  assert.equal(
    testRestDestructuringHits.length,
    0,
    "rest destructuring inside exempt paths must be allowed",
  );
});
