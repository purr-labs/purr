import { test } from "node:test";
import assert from "node:assert/strict";
import {
  berryPatchTarget,
  bunLockReader,
  denoLockReader,
  npmLockReader,
  pnpmLockReader,
  yarnLockReader,
} from "../src/dependencies/npm/lockfiles.ts";
import { fixture } from "./helpers/dependenciesFixtures.ts";
import type { LockEntry } from "../src/dependencies/types.ts";

interface ExpectedTableEntry {
  fixture: string;
  reader: { entries: (text: string) => LockEntry[] | null };
  name: string;
  version: string;
  line: number;
  versionLine: number;
  source: LockEntry["source"];
  registryHost: string | null;
  installScripts: boolean | null;
}

const TABLE_CASES: readonly ExpectedTableEntry[] = [
  {
    fixture: "npm/package-lock.json",
    reader: npmLockReader,
    name: "lodash",
    version: "4.18.1",
    line: 28,
    versionLine: 30,
    source: "registry",
    registryHost: "registry.npmjs.org",
    installScripts: false,
  },
  {
    fixture: "npm/package-lock.json",
    reader: npmLockReader,
    name: "semver",
    version: "6.3.1",
    line: 61,
    versionLine: 62,
    source: "registry",
    registryHost: "registry.npmjs.org",
    installScripts: false,
  },
  {
    fixture: "npm/package-lock.json",
    reader: npmLockReader,
    name: "@types/node",
    version: "20.19.43",
    line: 15,
    versionLine: 16,
    source: "registry",
    registryHost: "registry.npmjs.org",
    installScripts: false,
  },
  {
    fixture: "scripts-npm/package-lock.json",
    reader: npmLockReader,
    name: "esbuild",
    version: "0.24.0",
    line: 396,
    versionLine: 397,
    source: "registry",
    registryHost: "registry.npmjs.org",
    installScripts: true,
  },
  {
    fixture: "pnpm/pnpm-lock.yaml",
    reader: pnpmLockReader,
    name: "lodash",
    version: "4.18.1",
    line: 72,
    versionLine: 72,
    source: "registry",
    registryHost: null,
    installScripts: null,
  },
  {
    fixture: "pnpm/pnpm-lock.yaml",
    reader: pnpmLockReader,
    name: "react-dom",
    version: "18.3.1",
    line: 83,
    versionLine: 83,
    source: "registry",
    registryHost: null,
    installScripts: null,
  },
  {
    fixture: "pnpm8/pnpm-lock.yaml",
    reader: pnpmLockReader,
    name: "lodash",
    version: "4.18.1",
    line: 30,
    versionLine: 30,
    source: "registry",
    registryHost: null,
    installScripts: false,
  },
  {
    fixture: "scripts-pnpm6/pnpm-lock.yaml",
    reader: pnpmLockReader,
    name: "esbuild",
    version: "0.24.0",
    line: 233,
    versionLine: 233,
    source: "registry",
    registryHost: null,
    installScripts: true,
  },
  {
    fixture: "yarn1/yarn.lock",
    reader: yarnLockReader,
    name: "lodash",
    version: "4.18.1",
    line: 12,
    versionLine: 13,
    source: "registry",
    registryHost: "registry.yarnpkg.com",
    installScripts: null,
  },
  {
    fixture: "yarnb/yarn.lock",
    reader: yarnLockReader,
    name: "lodash",
    version: "4.18.1",
    line: 17,
    versionLine: 18,
    source: "registry",
    registryHost: null,
    installScripts: null,
  },
  {
    fixture: "bun/bun.lock",
    reader: bunLockReader,
    name: "semver",
    version: "6.3.1",
    line: 32,
    versionLine: 32,
    source: "registry",
    registryHost: null,
    installScripts: null,
  },
  {
    fixture: "deno/deno.lock",
    reader: denoLockReader,
    name: "lodash",
    version: "4.18.1",
    line: 28,
    versionLine: 28,
    source: "registry",
    registryHost: null,
    installScripts: null,
  },
];

void test("lockfile entries: test cases table verbatim", () => {
  for (const expected of TABLE_CASES) {
    const text = fixture(expected.fixture);
    const entries = expected.reader.entries(text);
    assert.ok(entries, `entries should not be null for fixture ${expected.fixture}`);

    const match = entries.find((e) => e.name === expected.name && e.version === expected.version);
    assert.ok(
      match,
      `expected entry ${expected.name}@${expected.version} in fixture ${expected.fixture}`,
    );

    assert.equal(
      match.line,
      expected.line,
      `line mismatch for ${expected.name}@${expected.version} in ${expected.fixture}`,
    );
    assert.equal(
      match.versionLine,
      expected.versionLine,
      `versionLine mismatch for ${expected.name}@${expected.version} in ${expected.fixture}`,
    );
    assert.equal(
      match.source,
      expected.source,
      `source mismatch for ${expected.name}@${expected.version} in ${expected.fixture}`,
    );
    assert.equal(
      match.registryHost,
      expected.registryHost,
      `registryHost mismatch for ${expected.name}@${expected.version} in ${expected.fixture}`,
    );
    assert.equal(
      match.installScripts,
      expected.installScripts,
      `installScripts mismatch for ${expected.name}@${expected.version} in ${expected.fixture}`,
    );
  }
});

void test("npm fixture: node_modules/a is link or workspace (not registry)", () => {
  const text = fixture("npm/package-lock.json");
  const entries = npmLockReader.entries(text);
  assert.ok(entries);
  const aEntry = entries.find((e) => e.name === "a" && e.line === 24);
  assert.ok(aEntry, "node_modules/a should be present at line 24");
  assert.ok(
    aEntry.source === "link" || aEntry.source === "workspace",
    `source should be link or workspace, got ${aEntry.source}`,
  );
  assert.notEqual(aEntry.source, "registry");
});

void test("pnpm v9 fixture: yields exactly one lodash@4.18.1 entry on line 72 (not snapshots line 123)", () => {
  const text = fixture("pnpm/pnpm-lock.yaml");
  const entries = pnpmLockReader.entries(text);
  assert.ok(entries);
  const lodashEntries = entries.filter((e) => e.name === "lodash" && e.version === "4.18.1");
  assert.equal(lodashEntries.length, 1);
  assert.equal(lodashEntries[0]?.line, 72);
});

void test("old formats return null: pnpm v5, npm v1, deno v3", () => {
  // pnpm v5 (pnpm6/ fixture, lockfileVersion 5.3)
  const pnpm5Text = fixture("pnpm6/pnpm-lock.yaml");
  assert.equal(pnpmLockReader.entries(pnpm5Text), null);

  // npm v1 JSON
  const npmV1Text = JSON.stringify({
    lockfileVersion: 1,
    dependencies: { lodash: { version: "4.17.21" } },
  });
  assert.equal(npmLockReader.entries(npmV1Text), null);

  // deno v3 JSON
  const denoV3Text = JSON.stringify({
    version: "3",
    packages: { specifiers: { "npm:lodash@^4": "npm:lodash@4.17.21" } },
  });
  assert.equal(denoLockReader.entries(denoV3Text), null);
});

// The github-* fixtures were made by the real tools from one package.json: a
// `github:` shorthand, a `git+https://github.com` URL, a codeload tarball, and ms
// from the registry.
void test("GitHub-hosted dependencies are git in pnpm v9, pnpm v6 and bun lockfiles", () => {
  for (const [path, reader] of [
    ["github-pnpm/pnpm-lock.yaml", pnpmLockReader],
    ["github-pnpm8/pnpm-lock.yaml", pnpmLockReader],
    ["github-bun/bun.lock", bunLockReader],
  ] as const) {
    const entries = reader.entries(fixture(path));
    assert.ok(entries, path);
    const sources = entries.map((e) => (e.name === "ms" ? `ms=${e.source}` : e.source));
    assert.deepEqual(sources.toSorted(), ["git", "git", "git", "ms=registry"], path);
  }
});

// npm names may hold dots, so `docs.github.com` is a registry package. Read as
// git, it would drop out of the change summary, which lists registry entries only.
void test("a registry package whose name mentions github.com stays a registry entry", () => {
  const pnpm = fixture("github-pnpm/pnpm-lock.yaml").replace(
    "  ms@2.1.3:\n",
    "  docs.github.com@1.2.3:\n    resolution: {integrity: sha512-x}\n\n  ms@2.1.3:\n",
  );
  const bun = fixture("github-bun/bun.lock").replace(
    '    "ms": [',
    '    "docs.github.com": ["docs.github.com@1.2.3", "", {}, "sha512-x"],\n\n    "ms": [',
  );
  for (const [label, entries] of [
    ["pnpm", pnpmLockReader.entries(pnpm)],
    ["bun", bunLockReader.entries(bun)],
  ] as const) {
    const entry = entries?.find((e) => e.name === "docs.github.com");
    assert.equal(entry?.source, "registry", label);
    assert.equal(entry?.version, "1.2.3", label);
  }
});

// A valid semver is a registry version, whatever it spells: `1.2.3-git+build`
// holds `git+`, and `1.2.3-beta.tgz` ends like a tarball.
void test("a registry version that reads like a source stays a registry entry", () => {
  for (const version of ["1.2.3-git+build", "1.2.3-beta.tgz", "1.2.3-x.tar.gz"]) {
    const pnpm = fixture("github-pnpm/pnpm-lock.yaml").replace(
      "  ms@2.1.3:\n",
      `  foo@${version}:\n    resolution: {integrity: sha512-x}\n\n  ms@2.1.3:\n`,
    );
    const bun = fixture("github-bun/bun.lock").replace(
      '    "ms": [',
      `    "foo": ["foo@${version}", "", {}, "sha512-x"],\n\n    "ms": [`,
    );
    for (const [label, entries] of [
      ["pnpm", pnpmLockReader.entries(pnpm)],
      ["bun", bunLockReader.entries(bun)],
    ] as const) {
      assert.equal(
        entries?.find((e) => e.name === "foo")?.source,
        "registry",
        `${label} ${version}`,
      );
    }
  }
});

// Bun gives a registry package a string in slot two (its registry URL, "" for
// the default); a tarball, path or git entry has an object there. A tarball
// named like a semver is still a tarball.
void test("a bun tarball entry named like a semver is not a registry entry", () => {
  const bun = fixture("github-bun/bun.lock").replace(
    '    "ms": [',
    '    "local": ["local@1.2.3-beta.tgz", {}, "sha512-x"],\n\n    "ms": [',
  );
  const entry = bunLockReader.entries(bun)?.find((e) => e.name === "local");
  assert.ok(entry);
  assert.notEqual(entry.source, "registry");
});

// A key that is a location (pnpm v6 `file:…`) or a bun tuple without a registry
// slot is never a registry package, even when it ends in `@<semver>` or a
// version-like path: read as one, it would be listed and looked up publicly.
void test("a location key or a bun tuple without a registry slot is never a registry entry", () => {
  const pnpm = fixture("github-pnpm8/pnpm-lock.yaml").replace(
    "  /ms@2.1.3:\n",
    "  file:../vendor@1.2.3:\n    resolution: {directory: ../vendor, type: directory}\n    dev: false\n\n  /ms@2.1.3:\n",
  );
  const vendor = pnpmLockReader.entries(pnpm)?.find((e) => e.name.includes("vendor"));
  assert.equal(vendor?.source, "file");

  const bun = fixture("github-bun/bun.lock").replace(
    '    "ms": [',
    '    "local": ["local@vendor.github.com/1.2.3", {}],\n\n    "ms": [',
  );
  const local = bunLockReader.entries(bun)?.find((e) => e.name === "local");
  assert.ok(local);
  assert.notEqual(local.source, "registry");
});

// GitHub is matched by host: a URL elsewhere that mentions github.com in its
// path is a plain URL dependency.
void test("a non-GitHub URL with github.com in its path is a url entry", () => {
  const url = "https://example.com/github.com/foo";
  const pnpm = fixture("github-pnpm/pnpm-lock.yaml").replace(
    "  ms@2.1.3:\n",
    `  foo@${url}:\n    resolution: {tarball: ${url}}\n    version: 1.0.0\n\n  ms@2.1.3:\n`,
  );
  const bun = fixture("github-bun/bun.lock").replace(
    '    "ms": [',
    `    "foo": ["foo@${url}", {}, "sha512-x"],\n\n    "ms": [`,
  );
  for (const [label, entries] of [
    ["pnpm", pnpmLockReader.entries(pnpm)],
    ["bun", bunLockReader.entries(bun)],
  ] as const) {
    assert.equal(entries?.find((e) => e.name === "foo")?.source, "url", label);
  }
});

// URL schemes are case-insensitive: a pnpm v6 key written `HTTPS://…` is the
// same URL location as `https://…`, and an unknown scheme is never a package.
void test("a location is recognized whatever its scheme's case, and an unknown one is no package", () => {
  const add = (key: string) =>
    fixture("github-pnpm8/pnpm-lock.yaml").replace(
      "  /ms@2.1.3:\n",
      `  ${key}:\n    resolution: {tarball: x}\n    dev: false\n\n  /ms@2.1.3:\n`,
    );
  const upper = pnpmLockReader
    .entries(add("HTTPS://example.org/releases/pkg@1.2.3"))
    ?.find((e) => e.name === "HTTPS://example.org/releases/pkg");
  assert.equal(upper?.source, "url");
  const ftp = pnpmLockReader
    .entries(add("ftp://example.org/releases/pkg@1.2.3"))
    ?.find((e) => e.name === "ftp://example.org/releases/pkg");
  assert.ok(ftp);
  assert.notEqual(ftp.source, "registry");

  const bun = fixture("github-bun/bun.lock").replace(
    '    "ms": [',
    '    "pkg": ["pkg@HTTPS://example.org/releases/pkg-1.2.3", {}],\n\n    "ms": [',
  );
  assert.equal(bunLockReader.entries(bun)?.find((e) => e.name === "pkg")?.source, "url");
});

// An old package name may hold parentheses: the name comes off at its `@`
// before any peer suffix is cut, so its resolution is still read.
void test("a pnpm name with parentheses keeps its own resolution", () => {
  const add = (key: string) =>
    fixture("github-pnpm8/pnpm-lock.yaml").replace(
      "  /ms@2.1.3:\n",
      `  ${key}:\n    resolution: {integrity: sha512-x}\n    dev: false\n\n  /ms@2.1.3:\n`,
    );
  const source = (key: string) =>
    pnpmLockReader.entries(add(key))?.find((e) => e.name === "foo(bar)")?.source;
  assert.equal(source("/foo(bar)@1.2.3"), "registry");
  assert.equal(source("/foo(bar)@1.2.3(baz@1.0.0)"), "registry");
  assert.equal(source("foo(bar)@file:../1.2.3"), "file");
});

// A scope may read like a host: `@codeload.github.com/widget` at a version is
// a registry package. Only a key with no name in front is a location.
void test("a scoped name that reads like a GitHub host is a registry package", () => {
  const pnpm = fixture("github-pnpm8/pnpm-lock.yaml").replace(
    "  /ms@2.1.3:\n",
    "  /@codeload.github.com/widget@1.2.3:\n    resolution: {integrity: sha512-x}\n    dev: false\n\n  /ms@2.1.3:\n",
  );
  const entries = pnpmLockReader.entries(pnpm);
  assert.equal(entries?.find((e) => e.name === "@codeload.github.com/widget")?.source, "registry");
  assert.ok(
    entries?.some((e) => e.source === "git"),
    "the fixture's GitHub entries stay git",
  );
});

// A malformed name (a lone surrogate, escaped in the JSON) is no package, and
// it never stops the rest of the lockfile from being read.
void test("a bun entry with a malformed name doesn't abort the read", () => {
  const bun = fixture("github-bun/bun.lock").replace(
    '    "ms": [',
    '    "bad": ["\\ud800x@1.0.0", "", {}, "sha512-x"],\n\n    "ms": [',
  );
  const entries = bunLockReader.entries(bun);
  assert.equal(entries?.find((e) => e.name === "ms")?.source, "registry");
  const bad = entries?.find((e) => e.name.endsWith("x") && e.version === "1.0.0");
  assert.ok(bad);
  assert.notEqual(bad.source, "registry");
});

// A pnpm v6 key's peer suffix names OTHER packages: `foo@1.0.0(bar@file:…)` is
// still foo from the registry, whatever bar resolves to.
void test("a pnpm v6 peer suffix does not change the entry's own source", () => {
  const base = fixture("github-pnpm8/pnpm-lock.yaml");
  for (const peer of [
    "bar@file:../bar",
    "bar@link:../bar",
    "bar@git+https://x/y",
    "x.github.com@1.0.0",
  ]) {
    const text = base.replace(
      "  /ms@2.1.3:\n",
      `  /foo@1.0.0(${peer}):\n    resolution: {integrity: sha512-x}\n    dev: false\n\n  /ms@2.1.3:\n`,
    );
    const entry = pnpmLockReader.entries(text)?.find((e) => e.name === "foo");
    assert.equal(entry?.source, "registry", peer);
    assert.equal(entry?.version, "1.0.0", peer);
  }
});

void test("bun local tarball fixture yields zero registry entries", () => {
  const text = fixture("bun-local/bun.lock");
  const entries = bunLockReader.entries(text);
  assert.ok(entries);
  const registryEntries = entries.filter((e) => e.source === "registry");
  assert.equal(registryEntries.length, 0);
});

void test("berryPatchTarget extracts and decodes inner locators", () => {
  assert.equal(
    berryPatchTarget("patch:typescript@npm%3A5.8.3#optional!builtin<compat/typescript>"),
    "typescript@npm:5.8.3",
  );
  assert.equal(berryPatchTarget("patch:bar@%40npm%3A1.2.3#./bar.diff"), "bar@@npm:1.2.3");
  assert.equal(berryPatchTarget("patch:pkg@file%3A..%2Flocal#./patch.diff"), "pkg@file:../local");
  assert.equal(berryPatchTarget("non-patch-spec"), null);
});

void test("yarn berry patch locators: classification of inner locators", () => {
  const lockText = `
__metadata:
  version: 8

"typescript@patch:typescript@npm%3A5.8.3#optional!builtin<compat/typescript>":
  version: 5.8.3
  resolution: "typescript@patch:typescript@npm%3A5.8.3#optional!builtin<compat/typescript>"

"local-pkg@patch:local-pkg@file%3A..%2Flocal#./local.diff":
  version: 1.0.0
  resolution: "local-pkg@patch:local-pkg@file%3A..%2Flocal#./local.diff"

"bar@patch:bar@%40npm%3A1.2.3#./bar.diff":
  version: 1.2.3
  resolution: "bar@patch:bar@%40npm%3A1.2.3#./bar.diff"

"baz@patch:baz@npm:2.3.4#./baz.diff":
  version: 2.3.4
  resolution: "baz@patch:baz@npm:2.3.4#./baz.diff"
`;

  const entries = yarnLockReader.entries(lockText);
  assert.ok(entries);

  const tsEntry = entries.find((e) => e.name === "typescript");
  assert.ok(tsEntry);
  assert.equal(tsEntry.source, "registry");
  assert.equal(tsEntry.name, "typescript");
  assert.equal(tsEntry.version, "5.8.3");

  const fileEntry = entries.find((e) => e.name === "local-pkg");
  assert.ok(fileEntry);
  assert.equal(fileEntry.source, "file");

  const barEntry = entries.find((e) => e.name === "bar");
  assert.ok(barEntry);
  assert.equal(barEntry.source, "registry");
  assert.equal(barEntry.version, "1.2.3");

  const bazEntry = entries.find((e) => e.name === "baz");
  assert.ok(bazEntry);
  assert.equal(bazEntry.source, "registry");
  assert.equal(bazEntry.version, "2.3.4");
});

void test("pnpmLockReader.entries handles CRLF line endings without dropping packages", () => {
  const lfEntries = pnpmLockReader.entries(fixture("pnpm/pnpm-lock.yaml"));
  const crlfEntries = pnpmLockReader.entries(fixture("pnpm/pnpm-lock.yaml").replace(/\n/g, "\r\n"));
  assert.ok(lfEntries && lfEntries.length > 0);
  assert.deepEqual(crlfEntries, lfEntries);
});
