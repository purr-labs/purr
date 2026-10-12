import { test } from "node:test";
import assert from "node:assert/strict";
import type { DeclaredDependency } from "../src/dependencies/types.ts";
import {
  bunLockReader,
  denoLockReader,
  lockReaderFor,
  normalizeLockedVersion,
  npmLockReader,
  pnpmLockReader,
  yarnLockReader,
} from "../src/dependencies/npm/lockfiles.ts";
import { fixture } from "./helpers/dependenciesFixtures.ts";

const dep = (
  declaredAs: string,
  spec: string,
  name = declaredAs,
  range: string | null = spec,
  section = "dependencies",
): DeclaredDependency => ({
  ecosystem: "npm",
  name,
  declaredAs,
  section,
  spec,
  range,
  source: "registry",
  line: 1,
});

const resolve = (
  reader: typeof npmLockReader,
  text: string,
  importer: string,
  d: DeclaredDependency,
) => reader.resolve(reader.parse(text), importer, d);

void test("normalizeLockedVersion", () => {
  assert.equal(normalizeLockedVersion("18.3.1(react@18.3.1)"), "18.3.1");
  assert.equal(normalizeLockedVersion("lodash@4.18.1"), "4.18.1");
  assert.equal(normalizeLockedVersion("/lodash@4.18.1"), "4.18.1");
  assert.equal(normalizeLockedVersion("/lodash/4.18.1"), "4.18.1");
  assert.equal(normalizeLockedVersion("18.3.1_react@18.3.1"), "18.3.1");
  assert.equal(normalizeLockedVersion("/@types/node/20.19.43"), "20.19.43");
  assert.equal(normalizeLockedVersion("@types/node@20.19.43"), "20.19.43");
});

void test("pnpm v9 workspace: importers, alias, peer suffix, peer recorded under dependencies, link, catalog", () => {
  const lock = fixture("pnpm/pnpm-lock.yaml");
  assert.deepEqual(resolve(pnpmLockReader, lock, "packages/a", dep("@types/node", "^20.0.0")), {
    kind: "version",
    version: "20.19.43",
  });
  assert.deepEqual(
    resolve(
      pnpmLockReader,
      lock,
      "packages/a",
      dep("lodash-alias", "npm:lodash@^4.17.20", "lodash", "^4.17.20"),
    ),
    { kind: "version", version: "4.18.1" },
  );
  assert.deepEqual(
    resolve(
      pnpmLockReader,
      lock,
      "packages/a",
      dep("react-dom", "^18", "react-dom", "^18", "peerDependencies"),
    ),
    { kind: "version", version: "18.3.1" },
  );
  assert.deepEqual(
    resolve(
      pnpmLockReader,
      lock,
      "packages/a",
      dep("fsevents", "^2.3.2", "fsevents", "^2.3.2", "optionalDependencies"),
    ),
    { kind: "version", version: "2.3.3" },
  );
  assert.deepEqual(resolve(pnpmLockReader, lock, "packages/a", dep("b", "workspace:*")), {
    kind: "workspace",
  });
  assert.deepEqual(
    resolve(pnpmLockReader, lock, "packages/a", dep("react", "catalog:", "react", null)),
    { kind: "version", version: "18.3.1" },
  );
  assert.deepEqual(
    resolve(pnpmLockReader, lock, "packages/b", dep("react", "catalog:react17", "react", null)),
    { kind: "version", version: "17.0.2" },
  );
  assert.deepEqual(
    resolve(
      pnpmLockReader,
      lock,
      ".",
      dep("typescript", "catalog:", "typescript", null, "devDependencies"),
    ),
    { kind: "version", version: "5.9.3" },
  );
  // stale: spec changed but not re-locked; added but missing from the importer
  assert.deepEqual(resolve(pnpmLockReader, lock, "packages/a", dep("@types/node", "^22.0.0")), {
    kind: "stale",
  });
  assert.deepEqual(resolve(pnpmLockReader, lock, "packages/a", dep("left-pad", "^1.3.0")), {
    kind: "stale",
  });
  // absent: no importer record
  assert.deepEqual(resolve(pnpmLockReader, lock, "packages/zzz", dep("left-pad", "^1.3.0")), {
    kind: "absent",
  });
});

void test("pnpm v6 single-project (no importers) and v5 string form", () => {
  const v6 = fixture("pnpm8/pnpm-lock.yaml");
  assert.deepEqual(
    resolve(
      pnpmLockReader,
      v6,
      ".",
      dep("lodash-alias", "npm:lodash@^4.17.20", "lodash", "^4.17.20"),
    ),
    { kind: "version", version: "4.18.1" },
  );
  assert.deepEqual(resolve(pnpmLockReader, v6, ".", dep("react-dom", "^18.2.0")), {
    kind: "version",
    version: "18.3.1",
  });
  assert.deepEqual(resolve(pnpmLockReader, v6, ".", dep("left-pad", "^1.3.0")), { kind: "stale" });
  const v5 = fixture("pnpm6/pnpm-lock.yaml");
  assert.deepEqual(
    resolve(
      pnpmLockReader,
      v5,
      ".",
      dep("lodash-alias", "npm:lodash@^4.17.20", "lodash", "^4.17.20"),
    ),
    { kind: "version", version: "4.18.1" },
  );
  assert.deepEqual(resolve(pnpmLockReader, v5, ".", dep("@types/node", "^20.0.0")), {
    kind: "version",
    version: "20.19.43",
  });
  assert.deepEqual(resolve(pnpmLockReader, v5, ".", dep("@types/node", "^22.0.0")), {
    kind: "stale",
  });
  const ws6 = fixture("pnpm8ws/pnpm-lock.yaml");
  assert.deepEqual(resolve(pnpmLockReader, ws6, "packages/a", dep("react-dom", "^18.2.0")), {
    kind: "version",
    version: "18.3.1",
  });
});

void test("pnpm: never parses packages:/snapshots:", () => {
  const lock = fixture("pnpm/pnpm-lock.yaml") + "\n  'broken: [\n";
  // A syntax error placed after `packages:` must not matter.
  assert.deepEqual(resolve(pnpmLockReader, lock, "packages/a", dep("@types/node", "^20.0.0")), {
    kind: "version",
    version: "20.19.43",
  });
});

void test("npm v3: nested, hoisted, alias name check, link, stale", () => {
  const lock = fixture("npm/package-lock.json");
  assert.deepEqual(resolve(npmLockReader, lock, "packages/a", dep("semver", "^6.0.0")), {
    kind: "version",
    version: "6.3.1",
  });
  assert.deepEqual(resolve(npmLockReader, lock, ".", dep("semver", "^7.5.0")), {
    kind: "version",
    version: "7.8.5",
  });
  assert.deepEqual(resolve(npmLockReader, lock, "packages/a", dep("@types/node", "^20.0.0")), {
    kind: "version",
    version: "20.19.43",
  });
  assert.deepEqual(
    resolve(
      npmLockReader,
      lock,
      "packages/a",
      dep("lodash-alias", "npm:lodash@^4.17.20", "lodash", "^4.17.20"),
    ),
    { kind: "version", version: "4.18.1" },
  );
  assert.deepEqual(resolve(npmLockReader, lock, "packages/a", dep("semver", "^7.0.0")), {
    kind: "stale",
  });
  assert.deepEqual(resolve(npmLockReader, lock, ".", dep("left-pad", "^1.3.0")), { kind: "stale" });
  assert.deepEqual(resolve(npmLockReader, lock, "packages/zzz", dep("left-pad", "^1.3.0")), {
    kind: "absent",
  });
  const v1 = JSON.stringify({
    lockfileVersion: 1,
    dependencies: { lodash: { version: "4.17.21" } },
  });
  assert.deepEqual(resolve(npmLockReader, v1, ".", dep("lodash", "^4.17.0")), {
    kind: "version",
    version: "4.17.21",
  });
  assert.deepEqual(resolve(npmLockReader, v1, ".", dep("left-pad", "^1.3.0")), { kind: "absent" });
  assert.equal(lockReaderFor("npm-shrinkwrap.json"), npmLockReader);
});

void test("npm v3: a workspace member linked from the root is workspace", () => {
  const lock = fixture("npm/package-lock.json");
  const withA = JSON.parse(lock);
  withA.packages[""].dependencies.a = "^1.0.0";
  assert.deepEqual(resolve(npmLockReader, JSON.stringify(withA), ".", dep("a", "^1.0.0")), {
    kind: "workspace",
  });
});

void test("yarn classic and berry: headers, aliases, stale", () => {
  const y1 = fixture("yarn1/yarn.lock");
  assert.deepEqual(resolve(yarnLockReader, y1, ".", dep("@types/node", "^20.0.0")), {
    kind: "version",
    version: "20.19.43",
  });
  assert.deepEqual(resolve(yarnLockReader, y1, ".", dep("semver", "^7.5.0")), {
    kind: "version",
    version: "7.8.5",
  });
  assert.deepEqual(
    resolve(
      yarnLockReader,
      y1,
      ".",
      dep("lodash-alias", "npm:lodash@^4.17.20", "lodash", "^4.17.20"),
    ),
    { kind: "version", version: "4.18.1" },
  );
  assert.deepEqual(resolve(yarnLockReader, y1, ".", dep("semver", "^7.9.0")), { kind: "stale" });
  assert.deepEqual(resolve(yarnLockReader, y1, ".", dep("left-pad", "^1.3.0")), { kind: "stale" });
  const yb = fixture("yarnb/yarn.lock");
  assert.deepEqual(resolve(yarnLockReader, yb, ".", dep("@types/node", "^20.0.0")), {
    kind: "version",
    version: "20.19.43",
  });
  assert.deepEqual(
    resolve(
      yarnLockReader,
      yb,
      ".",
      dep("lodash-alias", "npm:lodash@^4.17.20", "lodash", "^4.17.20"),
    ),
    { kind: "version", version: "4.18.1" },
  );
  assert.deepEqual(resolve(yarnLockReader, yb, ".", dep("left-pad", "^1.3.0")), { kind: "stale" });
  const ws = `${yb}\n"sib@workspace:packages/sib":\n  version: 0.0.0-use.local\n`;
  assert.deepEqual(resolve(yarnLockReader, ws, ".", dep("sib", "workspace:^")), {
    kind: "workspace",
  });
});

void test("bun.lock: workspace-name keyed non-hoisted versions first", () => {
  const lock = fixture("bun/bun.lock");
  assert.deepEqual(resolve(bunLockReader, lock, "packages/a", dep("semver", "^6.0.0")), {
    kind: "version",
    version: "6.3.1",
  });
  assert.deepEqual(resolve(bunLockReader, lock, ".", dep("semver", "^7.5.0")), {
    kind: "version",
    version: "7.8.5",
  });
  assert.deepEqual(resolve(bunLockReader, lock, "packages/a", dep("@types/node", "^20.0.0")), {
    kind: "version",
    version: "20.19.43",
  });
  assert.deepEqual(
    resolve(
      bunLockReader,
      lock,
      "packages/a",
      dep("lodash-alias", "npm:lodash@^4.17.20", "lodash", "^4.17.20"),
    ),
    { kind: "version", version: "4.18.1" },
  );
  assert.deepEqual(resolve(bunLockReader, lock, "packages/a", dep("semver", "^7.0.0")), {
    kind: "stale",
  });
  assert.deepEqual(resolve(bunLockReader, lock, ".", dep("left-pad", "^1.3.0")), { kind: "stale" });
  assert.deepEqual(resolve(bunLockReader, lock, "packages/zzz", dep("left-pad", "^1.3.0")), {
    kind: "absent",
  });
});

void test("deno.lock: normalised keys, peer suffix, single non-satisfying key is stale", () => {
  const v5 = fixture("deno/deno.lock");
  assert.deepEqual(
    resolve(
      denoLockReader,
      v5,
      ".",
      dep("lodash", "npm:lodash@^4.17.20", "lodash", "^4.17.20", "imports"),
    ),
    { kind: "version", version: "4.18.1" },
  );
  assert.deepEqual(
    resolve(denoLockReader, v5, ".", dep("chalk/", "npm:chalk@5/", "chalk", "5", "imports")),
    { kind: "version", version: "5.6.2" },
  );
  assert.deepEqual(
    resolve(
      denoLockReader,
      v5,
      ".",
      dep("rd", "npm:react-dom@^18.2.0", "react-dom", "^18.2.0", "imports"),
    ),
    { kind: "version", version: "18.3.1" },
  );
  const v5b = fixture("deno2/deno.lock");
  assert.deepEqual(
    resolve(
      denoLockReader,
      v5b,
      ".",
      dep("@scoped", "npm:@types/node@^20", "@types/node", "^20", "imports"),
    ),
    { kind: "version", version: "20.19.43" },
  );
  assert.deepEqual(
    resolve(
      denoLockReader,
      v5b,
      ".",
      dep("hooks", "npm:preact@^10/hooks", "preact", "^10", "imports"),
    ),
    { kind: "version", version: "10.29.8" },
  );
  assert.deepEqual(
    resolve(denoLockReader, v5b, ".", dep("lodash", "npm:lodash", "lodash", "*", "imports")),
    { kind: "version", version: "4.18.1" },
  );
  assert.deepEqual(
    resolve(
      denoLockReader,
      v5b,
      ".",
      dep("@scoped", "npm:@types/node@^18", "@types/node", "^18", "imports"),
    ),
    { kind: "stale" },
  );
  assert.deepEqual(
    resolve(denoLockReader, v5b, ".", dep("x", "npm:left-pad@^1", "left-pad", "^1", "imports")),
    { kind: "stale" },
  );
  const v3 = JSON.stringify({
    version: "3",
    packages: { specifiers: { "npm:lodash@^4": "npm:lodash@4.17.21" } },
  });
  assert.deepEqual(
    resolve(denoLockReader, v3, ".", dep("lodash", "npm:lodash@^4", "lodash", "^4", "imports")),
    { kind: "version", version: "4.17.21" },
  );
});
