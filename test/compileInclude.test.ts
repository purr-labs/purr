// The desktop app is a `deno compile` binary: a worker the server loads by
// URL at runtime is in it only when `deno.json` includes it, and a missing
// one fails only in the packaged app, never under `node --test`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const src = new URL("../src/", import.meta.url);

void test("every worker the server loads by URL is compiled into the desktop app", () => {
  const config: unknown = JSON.parse(
    readFileSync(new URL("../deno.json", import.meta.url), "utf8"),
  );
  const compile =
    typeof config === "object" && config !== null && "compile" in config ? config.compile : null;
  const listed =
    typeof compile === "object" && compile !== null && "include" in compile ? compile.include : [];
  const include = Array.isArray(listed) ? listed.filter((x) => typeof x === "string") : [];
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
    assert.ok(include.includes(path), `${path} is missing from deno.json compile.include`);
});
