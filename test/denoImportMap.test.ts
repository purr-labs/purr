// The desktop build (Deno) resolves workspace packages only through the
// explicit import map in deno.json; Bun finds them through `workspaces` in
// package.json. Two lists of the same packages drift: twice a new shared
// package reached main without an import-map entry, and the desktop build
// failed with "Could not find package.json with name '@purr/…' in workspace".
// This keeps the second list honest against the first.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

const root = join(import.meta.dirname, "..");

const denoConfig = z.object({ imports: z.record(z.string(), z.string()) });
const packageManifest = z.object({
  name: z.string(),
  exports: z.object({ ".": z.object({ default: z.string() }) }),
});
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

void test("every workspace package has a deno.json import-map entry pointing at its entry file", () => {
  const { imports } = denoConfig.parse(readJson(join(root, "deno.json")));
  const packages = readdirSync(join(root, "packages"), { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  );
  assert.ok(packages.length > 0);
  for (const entry of packages) {
    const manifest = packageManifest.parse(
      readJson(join(root, "packages", entry.name, "package.json")),
    );
    const entryFile = manifest.exports["."].default.replace(/^\.\//, "");
    assert.equal(
      imports[manifest.name],
      `./packages/${entry.name}/${entryFile}`,
      `${manifest.name} is missing from (or wrong in) deno.json "imports"`,
    );
  }
});
