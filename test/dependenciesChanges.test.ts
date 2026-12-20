import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { commitFile, initRepo } from "./helpers/prServer.ts";
import { cachedDependencyChanges, dependencyChanges } from "../src/dependencies/changes.ts";
import { ECOSYSTEMS } from "../src/dependencies/ecosystems.ts";
import { fixture } from "./helpers/dependenciesFixtures.ts";
import { setGitLauncherForTests } from "../src/git.ts";
import { validateNpmQuery } from "../src/dependencies/npm/insight.ts";

const run = (root: string, left: string, right: string) =>
  dependencyChanges({ dir: root, left, right, conflicted: new Set(), scope: "head", view: right });
const brief = (p: Awaited<ReturnType<typeof run>>) =>
  p.items
    .filter((i) => i.origin === "manifest")
    .map((i) => [
      i.path,
      i.line,
      i.declaredAs,
      i.change,
      i.version,
      i.versionSource,
      i.lookup?.name ?? null,
      i.signals.map((s) => s.kind),
    ]);

void test("added and changed deps in a pnpm workspace, lockfile versions, workspace sibling dropped", async (t) => {
  const root = initRepo(t, "purr-pkg-changes-");
  commitFile(root, "pnpm-workspace.yaml", fixture("pnpm/pnpm-workspace.yaml"), "ws");
  commitFile(root, "package.json", fixture("pnpm/package.json"), "root");
  commitFile(root, "packages/b/package.json", fixture("pnpm/packages/b/package.json"), "b");
  const base = commitFile(
    root,
    "packages/a/package.json",
    '{"name":"a","dependencies":{"@types/node":"^18.0.0"}}\n',
    "a before",
  );
  commitFile(root, "pnpm-lock.yaml", fixture("pnpm/pnpm-lock.yaml"), "lock");
  const head = commitFile(
    root,
    "packages/a/package.json",
    fixture("pnpm/packages/a/package.json"),
    "a after",
  );
  const payload = await run(root, base.oid, head.oid);
  assert.deepEqual(brief(payload), [
    ["packages/a/package.json", 1, "react", "added", "18.3.1", "lockfile", "react", []],
    ["packages/a/package.json", 1, "lodash-alias", "added", "4.18.1", "lockfile", "lodash", []],
    [
      "packages/a/package.json",
      1,
      "@types/node",
      "changed",
      "20.19.43",
      "lockfile",
      "@types/node",
      [],
    ],
    ["packages/a/package.json", 1, "react-dom", "added", "18.3.1", "lockfile", "react-dom", []],
    ["packages/a/package.json", 1, "fsevents", "added", "2.3.3", "lockfile", "fsevents", []],
  ]);
  const react = payload.items.find((i) => i.declaredAs === "react")!;
  assert.equal(react.lookup?.range, "^18.2.0"); // catalog resolved
  assert.equal(react.lockfile, "pnpm-lock.yaml");
  assert.ok(!payload.items.some((i) => i.declaredAs === "b"), "workspace:* sibling dropped");
});

void test("lockfile not regenerated: stale signal, no version, range lookup", async (t) => {
  const root = initRepo(t, "purr-pkg-stale-");
  commitFile(root, "package-lock.json", fixture("npm/package-lock.json"), "lock");
  commitFile(root, "packages/a/package.json", fixture("npm/packages/a/package.json"), "a");
  const base = commitFile(root, "package.json", fixture("npm/package.json"), "root");
  const head = commitFile(
    root,
    "package.json",
    '{"name":"root","private":true,"workspaces":["packages/*"],"dependencies":{"semver":"^7.5.0","left-pad":"^1.3.0"}}\n',
    "add left-pad",
  );
  const payload = await run(root, base.oid, head.oid);
  assert.deepEqual(brief(payload), [
    ["package.json", 1, "left-pad", "added", null, "range", "left-pad", ["lockfile-stale"]],
  ]);
  assert.deepEqual(payload.items[0]!.lookup, {
    ecosystem: "npm",
    name: "left-pad",
    version: null,
    range: "^1.3.0",
  });
  assert.equal(payload.items[0]!.previousLookup, null);
  // A changed spec with the lockfile untouched: previousVersion from the LEFT lockfile.
  const bumped = commitFile(
    root,
    "package.json",
    '{"name":"root","private":true,"workspaces":["packages/*"],"dependencies":{"semver":"^7.6.0"}}\n',
    "bump semver",
  );
  const p2 = await run(root, base.oid, bumped.oid);
  assert.deepEqual(
    p2.items.map((i) => [
      i.declaredAs,
      i.change,
      i.previousVersion,
      i.version,
      i.versionSource,
      i.signals.map((s) => s.kind),
    ]),
    [["semver", "changed", "7.8.5", null, "range", ["lockfile-stale"]]],
  );
  assert.deepEqual(p2.items[0]!.previousLookup, {
    ecosystem: "npm",
    name: "semver",
    version: "7.8.5",
    range: "^7.5.0",
  });
});

void test("a sibling referenced by plain range is never looked up; a fixture package.json outside members does not count", async (t) => {
  const root = initRepo(t, "purr-pkg-sibling-");
  commitFile(root, "packages/utils/package.json", '{"name":"@acme/utils"}\n', "utils");
  commitFile(root, "test/fixtures/x/package.json", '{"name":"@types/foo"}\n', "fixture");
  const base = commitFile(
    root,
    "package.json",
    '{"name":"root","workspaces":["packages/*"],"dependencies":{}}\n',
    "root",
  );
  const head = commitFile(
    root,
    "package.json",
    '{"name":"root","workspaces":["packages/*"],"dependencies":{"@acme/utils":"^1.0.0","@acme/other":"^2.0.0","@types/foo":"^1.0.0"}}\n',
    "deps",
  );
  const payload = await run(root, base.oid, head.oid);
  // @acme/utils: sibling (dropped). @acme/other: own scope (private, dropped). @types/foo: public.
  assert.deepEqual(
    payload.items.map((i) => i.declaredAs),
    ["@types/foo"],
  );
});

void test("privacy: .npmrc scope; top-level private registry note; git spec kept with no lookup", async (t) => {
  const root = initRepo(t, "purr-pkg-private-");
  commitFile(root, ".npmrc", "@corp:registry=https://npm.corp.dev/\n", "npmrc");
  const base = commitFile(root, "package.json", '{"name":"r","dependencies":{}}\n', "root");
  const head = commitFile(
    root,
    "package.json",
    '{"name":"r","dependencies":{"@corp/x":"^1.0.0","react":"^18.0.0","gh":"github:u/r#v1"}}\n',
    "deps",
  );
  const payload = await run(root, base.oid, head.oid);
  assert.deepEqual(
    payload.items.map((i) => [i.declaredAs, i.lookup?.name ?? null, i.signals.map((s) => s.kind)]),
    [
      ["react", "react", []],
      ["gh", null, ["non-registry"]],
    ],
  );
  // The nearest .npmrc wins per manifest: packages/a sees @sub as private, the root does not.
  commitFile(root, "packages/a/.npmrc", "@sub:registry=https://npm.corp.dev/\n", "sub npmrc");
  const before = commitFile(
    root,
    "packages/a/package.json",
    '{"name":"a","dependencies":{}}\n',
    "a",
  );
  commitFile(
    root,
    "packages/a/package.json",
    '{"name":"a","dependencies":{"@sub/x":"^1.0.0"}}\n',
    "a sub",
  );
  const both = commitFile(
    root,
    "package.json",
    '{"name":"r","dependencies":{"@corp/x":"^1.0.0","react":"^18.0.0","gh":"github:u/r#v1","@sub/x":"^1.0.0"}}\n',
    "root sub",
  );
  assert.deepEqual(
    (await run(root, before.oid, both.oid)).items.map((i) => [i.path, i.declaredAs]),
    [["package.json", "@sub/x"]],
  );
  const head2 = commitFile(root, ".npmrc", "registry=https://npm.corp.dev/\n", "all private");
  const payload2 = await run(root, base.oid, head2.oid);
  assert.deepEqual(
    payload2.items.map((i) => i.declaredAs),
    ["gh"],
  );
  assert.deepEqual(payload2.notes, [
    {
      path: null,
      message: "Package insights are off for this repository: it installs from a private registry",
    },
  ]);
});

const moveBody = (section: string) =>
  `{\n  "name": "r",\n  "version": "1.0.0",\n  "description": "enough stable lines for rename detection",\n  "license": "MIT",\n  "private": true,\n  "${section}": {\n    "react": "^18.0.0"\n  }\n}\n`;

void test("moved between sections with the same spec is not an item; renamed manifest reads left at oldPath; unparseable is a note", async (t) => {
  const root = initRepo(t, "purr-pkg-moves-");
  const base = commitFile(root, "app/package.json", moveBody("dependencies"), "root");
  execFileSync("git", ["-C", root, "mv", "app", "web"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "rename"]);
  const head = commitFile(root, "web/package.json", moveBody("devDependencies"), "move section");
  assert.deepEqual((await run(root, base.oid, head.oid)).items, []);
  const bad = commitFile(root, "web/package.json", "{ nope", "broken");
  const payload = await run(root, base.oid, bad.oid);
  assert.deepEqual(payload.items, []);
  assert.equal(payload.notes.length, 1);
  assert.match(payload.notes[0]!.message, /could not be parsed/);
});

void test("deno.json with deno.lock", async (t) => {
  const root = initRepo(t, "purr-pkg-deno-");
  commitFile(root, "deno.lock", fixture("deno/deno.lock"), "lock");
  const base = commitFile(root, "deno.json", '{"imports":{}}\n', "empty");
  const head = commitFile(root, "deno.json", fixture("deno/deno.json"), "imports");
  assert.deepEqual(
    (await run(root, base.oid, head.oid)).items.map((i) => [i.declaredAs, i.version]),
    [
      ["lodash", "4.18.1"],
      ["chalk/", "5.6.2"],
      ["rd", "18.3.1"],
    ],
  );
});

void test("a catalog entry edit is an item on pnpm-workspace.yaml (no lockfile: no signal)", async (t) => {
  const root = initRepo(t, "purr-pkg-catalog-");
  const ws0 = commitFile(
    root,
    "pnpm-workspace.yaml",
    "packages: []\ncatalog:\n  react: ^17.0.0\n",
    "cat",
  );
  const ws1 = commitFile(
    root,
    "pnpm-workspace.yaml",
    "packages: []\ncatalog:\n  react: ^18.2.0\n",
    "bump",
  );
  assert.deepEqual(
    (await run(root, ws0.oid, ws1.oid)).items.map((i) => [
      i.path,
      i.line,
      i.change,
      i.previousSpec,
      i.spec,
      i.signals.map((s) => s.kind),
    ]),
    [["pnpm-workspace.yaml", 3, "changed", "^17.0.0", "^18.2.0", []]],
  );
});

void test("catalog entry bump in pnpm-workspace.yaml resolves version and previousVersion from pnpm-lock.yaml, and skips symlinked lockfiles", async (t) => {
  const root = initRepo(t, "purr-pkg-catalog-lock-");
  const lockBefore = fixture("pnpm/pnpm-lock.yaml").replace(
    "specifier: ^18.2.0\n      version: 18.3.1",
    "specifier: ^17.0.0\n      version: 17.0.2",
  );
  commitFile(root, "pnpm-lock.yaml", lockBefore, "lock before");
  const base = commitFile(
    root,
    "pnpm-workspace.yaml",
    "packages:\n  - packages/*\ncatalog:\n  react: ^17.0.0\n",
    "ws before",
  );

  commitFile(root, "pnpm-lock.yaml", fixture("pnpm/pnpm-lock.yaml"), "lock after");
  commitFile(
    root,
    "packages/a/package.json",
    '{"name":"a","dependencies":{"@types/node":"^18.0.0"}}\n',
    "a before",
  );
  // Commit a symlinked pnpm-lock.yaml in packages/a pointing to ../pnpm-lock.yaml (git mode 120000)
  execFileSync("ln", ["-s", "../../pnpm-lock.yaml", `${root}/packages/a/pnpm-lock.yaml`]);
  execFileSync("git", ["-C", root, "add", "packages/a/pnpm-lock.yaml"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "symlink lock"]);
  const subBaseOid = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  const head = commitFile(
    root,
    "pnpm-workspace.yaml",
    fixture("pnpm/pnpm-workspace.yaml"),
    "ws after",
  );
  const catPayload = await run(root, base.oid, head.oid);
  const reactCat = catPayload.items.find(
    (i) => i.path === "pnpm-workspace.yaml" && i.section === "catalog" && i.declaredAs === "react",
  );
  assert.ok(reactCat);
  assert.equal(reactCat.version, "18.3.1");
  assert.equal(reactCat.previousVersion, "17.0.2");
  assert.equal(reactCat.versionSource, "lockfile");
  assert.equal(reactCat.lockfile, "pnpm-lock.yaml");

  // Symlinked packages/a/pnpm-lock.yaml is skipped so packages/a/package.json resolves against root pnpm-lock.yaml
  const subHead = commitFile(
    root,
    "packages/a/package.json",
    '{"name":"a","dependencies":{"@types/node":"^20.0.0"}}\n',
    "a bump",
  );
  const subPayload = await run(root, subBaseOid, subHead.oid);
  const typesNode = subPayload.items.find((i) => i.declaredAs === "@types/node");
  assert.ok(typesNode);
  assert.equal(typesNode.version, "20.19.43");
  assert.equal(typesNode.versionSource, "lockfile");
  assert.equal(typesNode.lockfile, "pnpm-lock.yaml");
});

void test("caps: an oversized manifest is a note; an oversized lockfile is not read", async (t) => {
  const root = initRepo(t, "purr-pkg-caps-");
  commitFile(root, "package-lock.json", fixture("npm/package-lock.json"), "lock");
  const base = commitFile(root, "package.json", '{"name":"root","dependencies":{}}\n', "base");
  const big = commitFile(
    root,
    "package.json",
    `{"name":"root","description":"${"x".repeat(1_048_576)}","dependencies":{"semver":"^7.5.0"}}\n`,
    "big",
  );
  const p1 = await run(root, base.oid, big.oid);
  assert.deepEqual(p1.items, []);
  assert.match(p1.notes[0]!.message, /too large/);
  const head = commitFile(
    root,
    "package.json",
    '{"name":"root","dependencies":{"semver":"^7.5.0"}}\n',
    "small",
  );
  const p2 = await dependencyChanges(
    {
      dir: root,
      left: base.oid,
      right: head.oid,
      conflicted: new Set(),
      scope: "head",
      view: head.oid,
    },
    { manifestBytes: 1_048_576, lockfileBytes: 100, scanFiles: 2000 },
  );
  assert.deepEqual(
    p2.items.map((i) => [i.version, i.versionSource]),
    [[null, "range"]],
  );
  assert.ok(p2.notes.some((n) => /too large/.test(n.message)));
});

const SMALL_CAPS = { manifestBytes: 200, lockfileBytes: 67_108_864, scanFiles: 2000 };

/** Every `cat-file blob <oid>` launch, and whether git was stopped before the end. */
const watchBlobReads = (
  oid: string,
): { reads: { killed: () => boolean }[]; restore: () => void } => {
  const reads: { killed: () => boolean }[] = [];
  const restore = setGitLauncherForTests((launcher) => ({
    spawn: (args, options) => {
      const child = launcher.spawn(args, options);
      if (args.includes("blob") && args.includes(oid)) {
        let killed = false;
        const kill = child.kill.bind(child);
        child.kill = (signal?: NodeJS.Signals | number) => {
          killed = true;
          return kill(signal);
        };
        reads.push({ killed: () => killed });
      }
      return child;
    },
    execFile: (args, options) => {
      if (args.includes("blob") && args.includes(oid)) reads.push({ killed: () => false });
      return launcher.execFile(args, options);
    },
  }));
  return { reads, restore };
};

void test("caps: an oversized registry config turns insights off, as an unreadable one does", async (t) => {
  const root = initRepo(t, "purr-pkg-caps-npmrc-");
  // Nothing private in it, but past the cap: it is not read, so it can't vouch for the registry.
  commitFile(root, ".npmrc", `# ${"x".repeat(1000)}\n`, "npmrc");
  const base = commitFile(root, "package.json", '{"name":"root","dependencies":{}}\n', "base");
  const head = commitFile(
    root,
    "package.json",
    '{"name":"root","dependencies":{"semver":"^7.5.0"}}\n',
    "add semver",
  );
  const npmrc = execFileSync("git", ["-C", root, "rev-parse", `${head.oid}:.npmrc`], {
    encoding: "utf8",
  }).trim();
  const watch = watchBlobReads(npmrc);
  t.after(watch.restore);
  const payload = await dependencyChanges(
    {
      dir: root,
      left: base.oid,
      right: head.oid,
      conflicted: new Set(),
      scope: "head",
      view: head.oid,
    },
    SMALL_CAPS,
  );
  assert.ok(
    payload.notes.some((n) => /Package insights are off/.test(n.message)),
    JSON.stringify(payload.notes),
  );
  assert.ok(
    watch.reads.every(({ killed }) => killed()),
    "the config was never read whole",
  );
});

void test("caps: an oversized workspace member manifest is skipped without being read whole", async (t) => {
  const root = initRepo(t, "purr-pkg-caps-member-");
  commitFile(root, "package.json", '{"name":"root","workspaces":["packages/*"]}\n', "ws");
  commitFile(
    root,
    "packages/big/package.json",
    `{"name":"@acme/big","description":"${"x".repeat(1000)}"}\n`,
    "big member",
  );
  const base = commitFile(root, "packages/a/package.json", '{"name":"a","dependencies":{}}\n', "a");
  const head = commitFile(
    root,
    "packages/a/package.json",
    '{"name":"a","dependencies":{"semver":"^7.5.0"}}\n',
    "a bump",
  );
  const member = execFileSync(
    "git",
    ["-C", root, "rev-parse", `${head.oid}:packages/big/package.json`],
    { encoding: "utf8" },
  ).trim();
  const watch = watchBlobReads(member);
  t.after(watch.restore);
  await dependencyChanges(
    {
      dir: root,
      left: base.oid,
      right: head.oid,
      conflicted: new Set(),
      scope: "head",
      view: head.oid,
    },
    SMALL_CAPS,
  );
  assert.ok(watch.reads.length > 0, "the member manifest was looked at");
  assert.ok(
    watch.reads.every(({ killed }) => killed()),
    "and never read whole",
  );
});

void test("nested monorepo workspace members: adding workspace sibling yields no item", async (t) => {
  const root = initRepo(t, "purr-pkg-nested-ws-");
  commitFile(root, "package.json", '{"name":"root","workspaces":["services/*"]}\n', "root ws");
  commitFile(root, "apps/web/package-lock.json", fixture("npm/package-lock.json"), "nested lock");
  commitFile(
    root,
    "apps/web/packages/utils/package.json",
    '{"name":"@acme/utils","version":"1.0.0"}\n',
    "utils pkg",
  );
  const base = commitFile(
    root,
    "apps/web/package.json",
    '{"name":"web","workspaces":["packages/*"],"dependencies":{}}\n',
    "web base",
  );
  const head = commitFile(
    root,
    "apps/web/package.json",
    '{"name":"web","workspaces":["packages/*"],"dependencies":{"@acme/utils":"^1.0.0"}}\n',
    "web head",
  );
  const payload = await run(root, base.oid, head.oid);
  assert.deepEqual(payload.items, []);
});

void test("cachedDependencyChanges deletes rejected promises so subsequent attempts reload", async () => {
  const map = new Map<string, Promise<{ ok: boolean }>>();
  let attempts = 0;
  const load = async () => {
    attempts++;
    if (attempts === 1) throw new Error("scan failed");
    return { ok: true };
  };

  await assert.rejects(() => cachedDependencyChanges(map, "k", load), /scan failed/);
  assert.equal(attempts, 1);

  // A subsequent attempt must not return the cached rejected promise
  const result = await cachedDependencyChanges(map, "k", load);
  assert.equal(attempts, 2);
  assert.deepEqual(result, { ok: true });
});

void test("an invalid lockfile yields a note and falls back to range", async (t) => {
  const root = initRepo(t, "purr-pkg-invalid-lock-");
  commitFile(root, "package-lock.json", "NOT VALID JSON {{{{", "bad lock");
  const base = commitFile(root, "package.json", '{"name":"r","dependencies":{}}\n', "base");
  const head = commitFile(
    root,
    "package.json",
    '{"name":"r","dependencies":{"left-pad":"^1.3.0"}}\n',
    "add dep",
  );
  const payload = await run(root, base.oid, head.oid);
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0]!.versionSource, "range");
  assert.ok(
    payload.notes.some(
      (n) => n.path === "package-lock.json" && /could not be parsed/.test(n.message),
    ),
  );
});

void test("a conflicted directory prefix yields replay-conflict note and no items", async (t) => {
  const root = initRepo(t, "purr-pkg-conflict-dir-");
  const base = commitFile(
    root,
    "apps/web/package.json",
    '{"name":"w","dependencies":{}}\n',
    "base",
  );
  const head = commitFile(
    root,
    "apps/web/package.json",
    '{"name":"w","dependencies":{"left-pad":"^1.3.0"}}\n',
    "head",
  );
  const payload = await dependencyChanges({
    dir: root,
    left: base.oid,
    right: head.oid,
    conflicted: new Set(["apps"]),
    scope: "head",
    view: head.oid,
  });
  assert.deepEqual(payload.items, []);
  assert.ok(
    payload.notes.some(
      (n) => n.path === "apps/web/package.json" && /conflicted during replay/.test(n.message),
    ),
  );
});

void test("workspace members: negations exclude and braces match multiple roots", async (t) => {
  const root = initRepo(t, "purr-pkg-glob-");
  commitFile(root, "package-lock.json", fixture("npm/package-lock.json"), "lock");
  commitFile(
    root,
    "packages/private/package.json",
    '{"name":"private-pkg","version":"1.0.0"}\n',
    "private",
  );
  commitFile(
    root,
    "apps/web/deno.jsonc",
    '{\n  // deno jsonc member\n  "name": "@acme/web"\n}\n',
    "web",
  );
  commitFile(root, "libs/util/package.json", '{"name":"@acme/util","version":"1.0.0"}\n', "util");
  const base = commitFile(
    root,
    "package.json",
    JSON.stringify({
      name: "root",
      workspaces: ["packages/*", "!packages/private", "{apps,libs}/*"],
      dependencies: {},
    }),
    "base",
  );
  const head = commitFile(
    root,
    "package.json",
    JSON.stringify({
      name: "root",
      workspaces: ["packages/*", "!packages/private", "{apps,libs}/*"],
      dependencies: {
        "private-pkg": "^1.0.0",
        "@acme/web": "^1.0.0",
        "@acme/util": "^1.0.0",
      },
    }),
    "head",
  );
  const payload = await run(root, base.oid, head.oid);
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0]!.declaredAs, "private-pkg");
});

void test("Dockerfile FROM bump: changed item with lookup and previousLookup", async (t) => {
  const root = initRepo(t, "purr-docker-bump-");
  const base = commitFile(root, "Dockerfile", "FROM node:18-alpine\n", "node 18");
  const head = commitFile(root, "Dockerfile", "FROM node:20-alpine\n", "node 20");
  const payload = await run(root, base.oid, head.oid);
  assert.equal(payload.items.length, 1);
  const item = payload.items[0]!;
  assert.equal(item.change, "changed");
  assert.equal(item.previousSpec, "node:18-alpine");
  assert.equal(item.spec, "node:20-alpine");
  assert.equal(item.versionSource, "tag");
  assert.equal(item.version, "20-alpine");
  assert.equal(item.previousVersion, "18-alpine");
  assert.deepEqual(item.lookup, {
    ecosystem: "docker",
    name: "docker.io/library/node",
    version: "20-alpine",
    range: "20-alpine",
    pin: null,
  });
  assert.deepEqual(item.previousLookup, {
    ecosystem: "docker",
    name: "docker.io/library/node",
    version: "18-alpine",
    range: "18-alpine",
    pin: null,
  });
});

void test("Dockerfile new stage FROM redis added: added item with no-version-tag signal", async (t) => {
  const root = initRepo(t, "purr-docker-new-stage-");
  const base = commitFile(root, "Dockerfile", "FROM node:20-alpine\n", "base");
  const head = commitFile(
    root,
    "Dockerfile",
    "FROM node:20-alpine AS build\nFROM redis\n",
    "add redis",
  );
  const payload = await run(root, base.oid, head.oid);
  assert.equal(payload.items.length, 1);
  const item = payload.items[0]!;
  assert.equal(item.change, "added");
  assert.equal(item.version, "latest");
  assert.equal(item.versionSource, "tag");
  assert.deepEqual(item.lookup, {
    ecosystem: "docker",
    name: "docker.io/library/redis",
    version: "latest",
    range: "latest",
    pin: null,
  });
  assert.equal(item.previousLookup, null);
  assert.deepEqual(
    item.signals.map((s) => s.kind),
    ["no-version-tag"],
  );
});

void test("image privacy: private registry and own-namespace produce no items", async (t) => {
  const root = initRepo(t, "purr-docker-privacy-");
  const base = commitFile(root, "Dockerfile", "FROM alpine:3.20\n", "base");

  // Private registry: registry.corp.internal/base:1 -> no item
  const headCorp = commitFile(
    root,
    "Dockerfile",
    "FROM alpine:3.20\nFROM registry.corp.internal/base:1\n",
    "corp",
  );
  const p1 = await run(root, base.oid, headCorp.oid);
  assert.equal(p1.items.length, 0);

  // Own namespace on public registry: ghcr.io/octo/base:1 with owner octo -> no item
  const headOwn = commitFile(
    root,
    "Dockerfile",
    "FROM alpine:3.20\nFROM ghcr.io/octo/base:1\n",
    "own",
  );
  const p2 = await dependencyChanges({
    dir: root,
    left: base.oid,
    right: headOwn.oid,
    conflicted: new Set(),
    scope: "head",
    view: headOwn.oid,
    owner: "octo",
  });
  assert.equal(p2.items.length, 0);

  // Other namespace on public registry: ghcr.io/other/base:1 with owner octo -> item
  const headOther = commitFile(
    root,
    "Dockerfile",
    "FROM alpine:3.20\nFROM ghcr.io/other/base:1\n",
    "other",
  );
  const p3 = await dependencyChanges({
    dir: root,
    left: base.oid,
    right: headOther.oid,
    conflicted: new Set(),
    scope: "head",
    view: headOther.oid,
    owner: "octo",
  });
  assert.equal(p3.items.length, 1);
  assert.equal(p3.items[0]!.name, "ghcr.io/other/base");
});

void test("compose image: postgres:15 → postgres:16: one changed item on image line", async (t) => {
  const root = initRepo(t, "purr-compose-bump-");
  const base = commitFile(
    root,
    "compose.yaml",
    `services:
  db:
    image: postgres:15
`,
    "pg15",
  );
  const head = commitFile(
    root,
    "compose.yaml",
    `services:
  db:
    image: postgres:16
`,
    "pg16",
  );
  const payload = await run(root, base.oid, head.oid);
  assert.equal(payload.items.length, 1);
  const item = payload.items[0]!;
  assert.equal(item.change, "changed");
  assert.equal(item.section, "service:db");
  assert.equal(item.line, 3);
  assert.equal(item.spec, "postgres:16");
  assert.equal(item.previousSpec, "postgres:15");
  assert.deepEqual(item.lookup, {
    ecosystem: "docker",
    name: "docker.io/library/postgres",
    version: "16",
    range: "16",
    pin: null,
  });
  assert.deepEqual(item.previousLookup, {
    ecosystem: "docker",
    name: "docker.io/library/postgres",
    version: "15",
    range: "15",
    pin: null,
  });
});

void test("unrelated Dockerfile edit (RUN line) produces no items", async (t) => {
  const root = initRepo(t, "purr-docker-unrelated-");
  const base = commitFile(root, "Dockerfile", "FROM node:20\nRUN npm install\n", "base");
  const head = commitFile(root, "Dockerfile", "FROM node:20\nRUN npm ci\n", "unrelated edit");
  const payload = await run(root, base.oid, head.oid);
  assert.equal(payload.items.length, 0);
});

void test("Dockerfile FROM with digest pin sets lookup.pin", async (t) => {
  const root = initRepo(t, "purr-docker-pin-");
  const digest = "sha256:" + "b".repeat(64);
  const base = commitFile(root, "Dockerfile", "FROM node:20\n", "base");
  const head = commitFile(root, "Dockerfile", `FROM node:20@${digest}\n`, "pin");
  const payload = await run(root, base.oid, head.oid);
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0]!.lookup?.pin, digest);
});

void test("items carry a server-issued displayName", async (t) => {
  const root = initRepo(t, "purr-display-name-");
  const base = commitFile(root, "Dockerfile", "FROM node:20\n", "base");
  const head = commitFile(root, "Dockerfile", "FROM node:22-alpine\n", "node 22");
  const payloadDocker = await run(root, base.oid, head.oid);
  assert.equal(payloadDocker.items.length, 1);
  assert.equal(payloadDocker.items[0]!.displayName, "node");

  // compose ghcr.io/astral-sh/uv:0.5 -> "ghcr.io/astral-sh/uv"
  const headCompose = commitFile(
    root,
    "compose.yaml",
    `services:
  app:
    image: ghcr.io/astral-sh/uv:0.5
`,
    "uv compose",
  );
  const payloadCompose = await run(root, base.oid, headCompose.oid);
  const uvItem = payloadCompose.items.find((i) => i.path === "compose.yaml");
  assert.ok(uvItem);
  assert.equal(uvItem.displayName, "ghcr.io/astral-sh/uv");

  // npm item displayName equals declaredAs
  const headNpm = commitFile(
    root,
    "package.json",
    '{\n  "dependencies": {\n    "react": "^18.0.0"\n  }\n}\n',
    "react",
  );
  const payloadNpm = await run(root, base.oid, headNpm.oid);
  const reactItem = payloadNpm.items.find((i) => i.declaredAs === "react");
  assert.ok(reactItem);
  assert.equal(reactItem.displayName, reactItem.declaredAs);
});

void test("prepare a manifest's left side only when a change needs it", async (t) => {
  const root = initRepo(t, "purr-lazy-left-");
  const base = commitFile(
    root,
    "package.json",
    '{\n  "name": "app",\n  "version": "1.0.0",\n  "dependencies": {\n    "semver": "^7.5.0"\n  }\n}\n',
    "base",
  );
  // 1. Only top-level version field changed, dependencies are identical
  const headVersionOnly = commitFile(
    root,
    "package.json",
    '{\n  "name": "app",\n  "version": "1.0.1",\n  "dependencies": {\n    "semver": "^7.5.0"\n  }\n}\n',
    "bump version only",
  );

  const npm = ECOSYSTEMS.find((e) => e.id === "npm")!;
  const origPrepare = npm.prepare.bind(npm);
  let leftCalls = 0;
  // oxlint-disable-next-line no-unsafe-type-assertion
  (npm as { prepare: typeof origPrepare }).prepare = async (ctx) => {
    if (ctx.side === "left") {
      leftCalls++;
    }
    return origPrepare(ctx);
  };

  try {
    const payload1 = await run(root, base.oid, headVersionOnly.oid);
    assert.equal(payload1.items.length, 0);
    assert.equal(leftCalls, 0, "left prepare must not be called when no dependency changed");

    // 2. A manifest with one changed dependency
    const headDepChanged = commitFile(
      root,
      "package.json",
      '{\n  "name": "app",\n  "version": "1.0.1",\n  "dependencies": {\n    "semver": "^7.6.0"\n  }\n}\n',
      "bump dep",
    );
    const payload2 = await run(root, base.oid, headDepChanged.oid);
    assert.equal(payload2.items.length, 1);
    assert.equal(
      leftCalls,
      1,
      "left prepare must be called exactly once when a dependency changed",
    );
  } finally {
    // oxlint-disable-next-line no-unsafe-type-assertion
    (npm as { prepare: typeof origPrepare }).prepare = origPrepare;
  }
});

void test("lockfile findings 1: pnpm v9 added package", async (t) => {
  const root = initRepo(t, "purr-lock-pnpm9-");
  const right = fixture("pnpm/pnpm-lock.yaml");
  // Remove lodash@4.18.1 entry from packages:, snapshots:, and importer packages/a
  const left = right
    .replace(/  lodash@4\.18\.1:\n    resolution: \{integrity: [^\n]+\}\n/g, "")
    .replace(/  lodash@4\.18\.1: \{\}\n/g, "")
    .replace(
      /      lodash-alias:\n        specifier: npm:lodash@[^\n]+\n        version: 4\.18\.1\n/g,
      "",
    );

  const base = commitFile(root, "pnpm-lock.yaml", left, "left");
  const head = commitFile(root, "pnpm-lock.yaml", right, "right");
  const payload = await run(root, base.oid, head.oid);

  const lockItems = payload.items.filter((i) => i.origin === "lockfile");
  assert.equal(lockItems.length, 1);
  const item = lockItems[0]!;
  assert.equal(item.path, "pnpm-lock.yaml");
  assert.equal(item.line, 72);
  assert.equal(item.name, "lodash");
  assert.equal(item.change, "added");
  assert.equal(item.origin, "lockfile");
  assert.deepEqual(item.lookup, {
    ecosystem: "npm",
    name: "lodash",
    version: "4.18.1",
    range: "4.18.1",
    installScripts: null,
  });
});

// A name is not a source: `docs.github.com` is a registry package (npm names may
// hold dots), so its addition must be listed like any other.
void test("lockfile findings: a registry package whose name mentions github.com is listed", async (t) => {
  const root = initRepo(t, "purr-lock-dotted-");
  const left = fixture("github-pnpm/pnpm-lock.yaml");
  const right = left
    .replace(
      "  ms@2.1.3:\n",
      "  docs.github.com@1.2.3:\n    resolution: {integrity: sha512-x}\n\n  ms@2.1.3:\n",
    )
    .replace("  ms@2.1.3: {}\n", "  docs.github.com@1.2.3: {}\n\n  ms@2.1.3: {}\n");

  const base = commitFile(root, "pnpm-lock.yaml", left, "left");
  const head = commitFile(root, "pnpm-lock.yaml", right, "right");
  const payload = await run(root, base.oid, head.oid);

  const added = payload.items.filter((i) => i.origin === "lockfile");
  assert.deepEqual(
    added.map((i) => [i.name, i.change, i.version]),
    [["docs.github.com", "added", "1.2.3"]],
  );
});

// `file:../vendor@1.2.3` is a local directory: no finding, so no public lookup.
void test("lockfile findings: a pnpm v6 file: key ending in a version is not listed", async (t) => {
  const root = initRepo(t, "purr-lock-filekey-");
  const left = fixture("github-pnpm8/pnpm-lock.yaml");
  const right = left.replace(
    "  /ms@2.1.3:\n",
    "  file:../vendor@1.2.3:\n    resolution: {directory: ../vendor, type: directory}\n    dev: false\n\n  /ms@2.1.3:\n",
  );

  const base = commitFile(root, "pnpm-lock.yaml", left, "left");
  const head = commitFile(root, "pnpm-lock.yaml", right, "right");
  const payload = await run(root, base.oid, head.oid);

  assert.deepEqual(
    payload.items.filter((i) => i.origin === "lockfile").map((i) => i.name),
    [],
  );
});

// A location no reader rule knows is still no package: no finding, no lookup.
// Any name npm accepts for an existing package is one, and the dependency
// lookup accepts what the summary lists. (Integrity-only resolutions: a
// tarball host would let the private-registry filter hide a misread entry.)
void test("lockfile findings: exactly the existing package names at a version are listed", async (t) => {
  const root = initRepo(t, "purr-lock-names-");
  const left = fixture("github-pnpm8/pnpm-lock.yaml");
  const entry = (key: string) => [
    `  ${key}:`,
    "    resolution: {integrity: sha512-x}",
    "    dev: false",
    "",
  ];
  const right = left.replace(
    "  /ms@2.1.3:\n",
    [
      ...entry("HTTPS://example.org/releases/pkg@1.2.3"),
      ...entry("ftp://example.org/releases/other@1.2.3"),
      ...entry("/\u212Aelvin@1.0.0"),
      ...entry("/JSONStream@1.3.5"),
      ...entry("/@scope/_internal@1.0.0"),
      ...entry("/-foo@1.0.0"),
      "  /ms@2.1.3:\n",
    ].join("\n"),
  );

  const base = commitFile(root, "pnpm-lock.yaml", left, "left");
  const head = commitFile(root, "pnpm-lock.yaml", right, "right");
  const payload = await run(root, base.oid, head.oid);

  const listed = payload.items.filter((i) => i.origin === "lockfile");
  assert.deepEqual(
    new Set(listed.map((i) => `${i.name}@${i.version}`)),
    new Set(["-foo@1.0.0", "@scope/_internal@1.0.0", "JSONStream@1.3.5"]),
  );
  assert.equal(listed.length, 3);
  for (const item of listed) {
    const lookup = item.lookup;
    assert.ok(lookup, item.name);
    assert.doesNotThrow(() => validateNpmQuery(lookup), item.name);
  }
});

void test("lockfile findings 2: npm changed package on versionLine", async (t) => {
  const root = initRepo(t, "purr-lock-npm-bump-");
  const left = fixture("npm/package-lock.json");
  // Change node_modules/semver from 7.8.5 to 7.8.6 (edit version and resolved)
  const right = left.replace(
    /"node_modules\/semver": \{\s*"version": "7\.8\.5",\s*"resolved": "https:\/\/registry\.npmjs\.org\/semver\/-\/semver-7\.8\.5\.tgz"/,
    '"node_modules/semver": {\n      "version": "7.8.6",\n      "resolved": "https://registry.npmjs.org/semver/-/semver-7.8.6.tgz"',
  );

  const base = commitFile(root, "package-lock.json", left, "left");
  const head = commitFile(root, "package-lock.json", right, "right");
  const payload = await run(root, base.oid, head.oid);

  const lockItems = payload.items.filter((i) => i.origin === "lockfile");
  assert.equal(lockItems.length, 1);
  const item = lockItems[0]!;
  assert.equal(item.path, "package-lock.json");
  assert.equal(item.name, "semver");
  assert.equal(item.change, "changed");
  assert.equal(item.line, 36);
  assert.equal(item.previousVersion, "7.8.5");
  assert.equal(item.version, "7.8.6");
  assert.equal(item.origin, "lockfile");
});

void test("lockfile findings 3: moved lines only produce zero lockfile items", async (t) => {
  const root = initRepo(t, "purr-lock-yarn-moved-");
  const left = fixture("yarn1/yarn.lock");
  const right = "# extra comment 1\n# extra comment 2\n" + left;

  const base = commitFile(root, "yarn.lock", left, "left");
  const head = commitFile(root, "yarn.lock", right, "right");
  const payload = await run(root, base.oid, head.oid);

  const lockItems = payload.items.filter((i) => i.origin === "lockfile");
  assert.equal(lockItems.length, 0);
});

void test("lockfile findings 4: private host and own scope produce no items", async (t) => {
  const root = initRepo(t, "purr-lock-privacy-");

  commitFile(root, "package.json", '{"name":"@acme/root","version":"1.0.0"}\n', "pkg");
  const base = commitFile(root, "package-lock.json", fixture("npm/package-lock.json"), "base");

  // Add a private host entry and an own-scope entry
  const headText = fixture("npm/package-lock.json").replace(
    '"node_modules/a": {',
    `"node_modules/corp-pkg": {\n      "version": "1.0.0",\n      "resolved": "https://npm.corp.example/corp-pkg/-/corp-pkg-1.0.0.tgz"\n    },\n    "node_modules/@acme/utils": {\n      "version": "1.0.0",\n      "resolved": "https://registry.npmjs.org/@acme/utils/-/utils-1.0.0.tgz"\n    },\n    "node_modules/a": {`,
  );
  const head = commitFile(root, "package-lock.json", headText, "head");
  const payload = await run(root, base.oid, head.oid);

  const lockItems = payload.items.filter((i) => i.origin === "lockfile");
  assert.equal(lockItems.length, 0);
});

void test("lockfile findings 4b: single-label and IPv6 hosts are private and produce no items", async (t) => {
  const root = initRepo(t, "purr-lock-single-label-");
  const base = commitFile(root, "package-lock.json", fixture("npm/package-lock.json"), "base");

  const headText = fixture("npm/package-lock.json").replace(
    '"node_modules/a": {',
    `"node_modules/corp-secret": {\n      "version": "1.0.0",\n      "resolved": "http://registry:4873/corp-secret/-/corp-secret-1.0.0.tgz"\n    },\n    "node_modules/ipv6-secret": {\n      "version": "1.0.0",\n      "resolved": "http://[::1]:4873/ipv6-secret/-/ipv6-secret-1.0.0.tgz"\n    },\n    "node_modules/a": {`,
  );
  const head = commitFile(root, "package-lock.json", headText, "head");
  const payload = await run(root, base.oid, head.oid);

  const lockItems = payload.items.filter((i) => i.origin === "lockfile");
  assert.equal(lockItems.length, 0);
});

void test("lockfile findings 5: cap of 2,000 added entries with note", async (t) => {
  const root = initRepo(t, "purr-lock-cap-");
  const baseJson = { lockfileVersion: 3, packages: { "": { name: "test-app" } } };
  const headPackages: Record<string, unknown> = { "": { name: "test-app" } };
  for (let i = 0; i < 2001; i++) {
    headPackages[`node_modules/pkg-${i}`] = {
      version: "1.0.0",
      resolved: `https://registry.npmjs.org/pkg-${i}/-/pkg-${i}-1.0.0.tgz`,
    };
  }
  const headJson = { lockfileVersion: 3, packages: headPackages };

  const base = commitFile(root, "package-lock.json", JSON.stringify(baseJson, null, 2), "base");
  const head = commitFile(root, "package-lock.json", JSON.stringify(headJson, null, 2), "head");
  const payload = await run(root, base.oid, head.oid);

  const lockItems = payload.items.filter((i) => i.origin === "lockfile");
  assert.equal(lockItems.length, 0);
  assert.ok(payload.notes.some((n) => /too many package changes/.test(n.message)));
});

void test("lockfile findings 6: old format lockfile yields note with path once per path", async (t) => {
  const root = initRepo(t, "purr-lock-old-format-");
  const left = fixture("pnpm6/pnpm-lock.yaml");
  const right = left + "\n# changed\n";

  const base = commitFile(root, "pnpm-lock.yaml", left, "base");
  const head = commitFile(root, "pnpm-lock.yaml", right, "head");
  const payload = await run(root, base.oid, head.oid);

  const lockItems = payload.items.filter((i) => i.origin === "lockfile");
  assert.equal(lockItems.length, 0);
  const oldNotes = payload.notes.filter((n) => /too old/.test(n.message));
  assert.equal(oldNotes.length, 1);
  assert.equal(oldNotes[0]!.path, "pnpm-lock.yaml");

  // Two old-format lockfiles yield two notes (one per path)
  commitFile(root, "sub/pnpm-lock.yaml", left, "sub base");
  const head2 = commitFile(root, "sub/pnpm-lock.yaml", right, "sub head");
  const payload2 = await run(root, base.oid, head2.oid);
  const oldNotes2 = payload2.notes.filter((n) => /too old/.test(n.message));
  assert.equal(oldNotes2.length, 2);
  const paths = oldNotes2.map((n) => n.path).toSorted((a, b) => (a ?? "").localeCompare(b ?? ""));
  assert.deepEqual(paths, ["pnpm-lock.yaml", "sub/pnpm-lock.yaml"]);
});

void test("lockfile findings 7: berry file: entry produces zero items", async (t) => {
  const root = initRepo(t, "purr-lock-berry-file-");
  const left = fixture("yarnb/yarn.lock");
  const fileEntry =
    '\n"corp-secret@file:../corp-secret::locator=app%40workspace%3A.":\n  version: 1.0.0\n  resolution: "corp-secret@file:../corp-secret#hash=abc&locator=app%40workspace%3A."\n  languageName: node\n  linkType: hard\n';
  const right = left + fileEntry;

  const base = commitFile(root, "yarn.lock", left, "base");
  const head = commitFile(root, "yarn.lock", right, "head");
  const payload = await run(root, base.oid, head.oid);

  const lockItems = payload.items.filter((i) => i.origin === "lockfile");
  assert.equal(lockItems.length, 0);
});
