import { test } from "node:test";
import assert from "node:assert/strict";
import { isPublicName, registryPolicy } from "../src/dependencies/registryConfig.ts";

const none = new Set<string>();

void test(".npmrc: scoped private registry; public default untouched", () => {
  const p = registryPolicy([
    {
      name: ".npmrc",
      text: "@acme:registry=https://npm.acme.dev/\n//npm.acme.dev/:_authToken=${TOKEN}\n",
    },
  ]);
  assert.equal(p.allPrivate, false);
  assert.ok(!isPublicName(p, none, "@acme/billing"));
  assert.ok(isPublicName(p, none, "react"));
  assert.ok(isPublicName(p, none, "@types/node"));
});

void test(".npmrc: scope pointing at npmjs stays public; registry override makes all private", () => {
  assert.ok(
    isPublicName(
      registryPolicy([{ name: ".npmrc", text: "@types:registry=https://registry.npmjs.org/" }]),
      none,
      "@types/node",
    ),
  );
  const all = registryPolicy([
    { name: ".npmrc", text: "registry=https://artifactory.corp/api/npm/" },
  ]);
  assert.equal(all.allPrivate, true);
  assert.ok(!isPublicName(all, none, "react"));
  assert.equal(
    registryPolicy([{ name: ".npmrc", text: "registry=https://registry.yarnpkg.com" }]).allPrivate,
    false,
  );
  assert.equal(
    registryPolicy([{ name: ".npmrc", text: "registry=${NPM_REGISTRY}" }]).allPrivate,
    true,
  );
  assert.ok(
    !isPublicName(registryPolicy([{ name: ".npmrc", text: "@x:registry=${R}" }]), none, "@x/y"),
  );
});

void test(".yarnrc.yml, .yarnrc, bunfig.toml, pnpm-workspace.yaml", () => {
  const yml = registryPolicy([
    {
      name: ".yarnrc.yml",
      text: 'npmScopes:\n  acme:\n    npmRegistryServer: "https://npm.acme.dev"\n',
    },
  ]);
  assert.ok(!isPublicName(yml, none, "@acme/x"));
  assert.equal(
    registryPolicy([{ name: ".yarnrc.yml", text: "npmRegistryServer: https://npm.corp\n" }])
      .allPrivate,
    true,
  );
  const classic = registryPolicy([
    {
      name: ".yarnrc",
      text: 'registry "https://registry.yarnpkg.com"\n"@acme:registry" "https://npm.acme.dev"\n',
    },
  ]);
  assert.equal(classic.allPrivate, false);
  assert.ok(!isPublicName(classic, none, "@acme/x"));
  const bun = registryPolicy([
    {
      name: "bunfig.toml",
      text: '[install.scopes]\n"@acme" = { url = "https://npm.acme.dev/" }\nmyorg = "https://npm.myorg.dev/"\n',
    },
  ]);
  assert.ok(!isPublicName(bun, none, "@acme/x"));
  assert.ok(!isPublicName(bun, none, "@myorg/x"));
  assert.equal(
    registryPolicy([
      { name: "bunfig.toml", text: '[install]\nregistry = { url = "https://npm.corp" }\n' },
    ]).allPrivate,
    true,
  );
  assert.equal(
    registryPolicy([
      { name: "pnpm-workspace.yaml", text: "packages:\n  - a\nregistry: https://npm.corp\n" },
    ]).allPrivate,
    true,
  );
  assert.ok(
    !isPublicName(
      registryPolicy([
        { name: "pnpm-workspace.yaml", text: "'@acme:registry': https://npm.acme.dev\n" },
      ]),
      none,
      "@acme/x",
    ),
  );
});

void test("nearest file of a kind wins for the top-level registry", () => {
  const p = registryPolicy([
    { name: ".npmrc", text: "registry=https://registry.npmjs.org/" }, // nearest
    { name: ".npmrc", text: "registry=https://npm.corp/" },
  ]);
  assert.equal(p.allPrivate, false);
});

void test("the repository's own scopes are private whatever the config says", () => {
  const p = registryPolicy([]);
  assert.ok(!isPublicName(p, new Set(["@acme"]), "@acme/utils"));
  assert.ok(isPublicName(p, new Set(["@acme"]), "acme-utils"));
});

void test("an unparseable config fails closed (all private), never throws", () => {
  assert.equal(
    registryPolicy([{ name: ".yarnrc.yml", text: "npmScopes: [\n  bad" }]).allPrivate,
    true,
  );
  assert.equal(
    registryPolicy([{ name: "pnpm-workspace.yaml", text: "packages:\n - a\n  : : :" }]).allPrivate,
    true,
  );
});
