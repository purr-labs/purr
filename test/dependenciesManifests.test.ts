import { test } from "node:test";
import assert from "node:assert/strict";
import {
  denoJsonReader,
  packageJsonReader,
  pnpmWorkspaceReader,
  readPnpmCatalogs,
  readPnpmWorkspaceGlobs,
} from "../src/dependencies/npm/manifests.ts";
import { fixture } from "./helpers/dependenciesFixtures.ts";

const pick = (d: {
  declaredAs: string;
  section: string;
  source: string;
  name: string;
  range: string | null;
  line: number;
}) => [d.declaredAs, d.section, d.source, d.name, d.range, d.line];

void test("package.json: sections, aliases, catalog, workspace; key lines", () => {
  const text = [
    "{", // 1
    '  "name": "a",', // 2
    '  "dependencies": {', // 3
    '    "react": "catalog:",', // 4
    '    "lodash-alias": "npm:lodash@^4.17.20",', // 5
    '    "b": "workspace:*"', // 6
    "  },", // 7
    '  "peerDependencies": { "react-dom": "^18" },', // 8
    '  "devDependencies": {', // 9
    '    "@types/node": "^20.0.0"', // 10
    "  },", // 11
    '  "overrides": { "x": "1.0.0" },', // 12
    '  "bundleDependencies": ["y"]', // 13
    "}",
  ].join("\n");
  assert.deepEqual(packageJsonReader.read(text, "package.json").map(pick), [
    ["react", "dependencies", "catalog", "react", null, 4],
    ["lodash-alias", "dependencies", "registry", "lodash", "^4.17.20", 5],
    ["b", "dependencies", "workspace", "b", null, 6],
    ["react-dom", "peerDependencies", "registry", "react-dom", "^18", 8],
    ["@types/node", "devDependencies", "registry", "@types/node", "^20.0.0", 10],
  ]);
  assert.deepEqual(packageJsonReader.workspaceInfo(text, "package.json"), {
    name: "a",
    memberGlobs: [],
  });
  assert.deepEqual(
    packageJsonReader.workspaceInfo(
      '{"name":"r","workspaces":{"packages":["p/*"]}}',
      "package.json",
    ),
    { name: "r", memberGlobs: ["p/*"] },
  );
  assert.throws(() => packageJsonReader.read("{ nope", "package.json"));
  assert.ok(packageJsonReader.matches("packages/a/package.json"));
  assert.ok(!packageJsonReader.matches("package.json.bak"));
});

void test("deno.json: npm imports only, subpaths dropped, JSONC accepted", () => {
  const text = fixture("deno/deno.json");
  assert.deepEqual(
    denoJsonReader.read(text, "deno.json").map((d) => [d.declaredAs, d.name, d.range]),
    [
      ["lodash", "lodash", "^4.17.20"],
      ["chalk/", "chalk", "5"],
      ["rd", "react-dom", "^18.2.0"],
    ],
  );
  const jsonc = '{\n  // comment\n  "imports": {\n    "x": "npm:x@1",\n  },\n}\n';
  assert.deepEqual(
    denoJsonReader.read(jsonc, "deno.jsonc").map((d) => [d.declaredAs, d.line]),
    [["x", 4]],
  );
  assert.ok(denoJsonReader.matches("deno.jsonc"));
});

void test("pnpm-workspace.yaml: catalogs, globs, lines", () => {
  const text = fixture("pnpm/pnpm-workspace.yaml");
  assert.deepEqual(
    pnpmWorkspaceReader
      .read(text, "pnpm-workspace.yaml")
      .map((d) => [d.declaredAs, d.section, d.range, d.line]),
    [
      ["typescript", "catalog", "^5.4.0", 4],
      ["react", "catalog", "^18.2.0", 5],
      ["react", "catalogs.react17", "^17.0.2", 8],
    ],
  );
  assert.deepEqual(readPnpmWorkspaceGlobs(text), ["packages/*"]);
  const catalogs = readPnpmCatalogs(text);
  assert.equal(catalogs.get("default")?.get("react"), "^18.2.0");
  assert.equal(catalogs.get("react17")?.get("react"), "^17.0.2");
});

void test("package.json with 5,000 dependencies reads in under 200 ms with correct lines", () => {
  const deps: string[] = [];
  for (let i = 0; i < 5000; i++) {
    deps.push(`    "pkg-${i}": "^1.0.0"`);
  }
  const text = `{\n  "dependencies": {\n${deps.join(",\n")}\n  }\n}\n`;
  const start = performance.now();
  const res = packageJsonReader.read(text, "package.json");
  const elapsed = performance.now() - start;
  assert.equal(res.length, 5000);
  assert.equal(res[4999]!.declaredAs, "pkg-4999");
  assert.equal(res[4999]!.line, 5002);
  assert.ok(elapsed < 200, `expected < 200 ms, took ${elapsed} ms`);
});
