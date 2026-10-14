// The desktop app's server is one Bun.build bundle (`scripts/build-desktop-sidecar.ts`):
// a worker the server loads by URL at runtime is in the packaged app only when
// it is an entry point there, and a missing one fails only in the packaged app,
// never under `bun test`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

import { SERVER_ENTRYPOINTS } from "../scripts/build-desktop-sidecar.ts";

const src = new URL("../src/", import.meta.url);

void test("every worker the server loads by URL is an entry point of the desktop bundle", () => {
  const entries = new Set(SERVER_ENTRYPOINTS);
  const loaded = new Set<string>();
  for (const name of readdirSync(src)) {
    if (!name.endsWith(".ts")) continue;
    const text = readFileSync(new URL(name, src), "utf8");
    for (const match of text.matchAll(/new URL\("\.\/([\w.-]+\.ts)", import\.meta\.url\)/g)) {
      loaded.add(`src/${match[1]}`);
    }
  }
  assert.ok(loaded.size >= 3, `expected the server's workers, found ${[...loaded].join(", ")}`);
  for (const path of loaded)
    assert.ok(entries.has(path), `${path} is missing from entrypoints in build-desktop-sidecar.ts`);
});
