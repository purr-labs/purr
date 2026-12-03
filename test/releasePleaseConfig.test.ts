import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const config = (name: string): unknown =>
  JSON.parse(readFileSync(join(process.cwd(), name), "utf8")) as unknown;

/** The root package's settings. */
const rootPackage = (cfg: unknown): Record<string, unknown> => {
  const packages: unknown = Reflect.get(Object(cfg), "packages");
  return { ...Object(Reflect.get(Object(packages), ".")) };
};

void test("release lines use main's release-please config, bumping only the patch version", () => {
  const main = config("release-please-config.json");
  const line = config("release-please-config.hotfix.json");
  // Main never makes a patch release, so it never takes a hotfix's version.
  assert.equal(rootPackage(main).versioning, "always-bump-minor");
  assert.equal(rootPackage(line).versioning, "always-bump-patch");
  assert.deepEqual(
    { ...Object(line), packages: { ".": { ...rootPackage(line), versioning: null } } },
    { ...Object(main), packages: { ".": { ...rootPackage(main), versioning: null } } },
    "the two configs differ only in versioning",
  );
});
