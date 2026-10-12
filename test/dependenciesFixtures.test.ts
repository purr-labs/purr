import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./helpers/dependenciesFixtures.ts";

void test("package fixtures are present and are what the real tools wrote", () => {
  assert.match(fixture("pnpm/pnpm-lock.yaml"), /^lockfileVersion: '9.0'/);
  assert.match(fixture("pnpm6/pnpm-lock.yaml"), /^lockfileVersion: 5.3/);
  assert.match(fixture("pnpm8/pnpm-lock.yaml"), /^lockfileVersion: '6.0'/);
  assert.equal(JSON.parse(fixture("npm/package-lock.json")).lockfileVersion, 3);
  assert.match(fixture("bun/bun.lock"), /"lockfileVersion": 2/);
  assert.match(fixture("deno/deno.lock"), /"version": "5"/);
  assert.match(fixture("yarn1/yarn.lock"), /# yarn lockfile v1/);
  assert.match(fixture("yarnb/yarn.lock"), /__metadata:/);
});
