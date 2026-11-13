import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { OUTLINE_VERSION, OUTLINE_SOURCE_HASH } from "../src/symbols/extract.ts";
import { outlineCacheKey } from "../src/highlightService.ts";
import { HIGHLIGHTER_VERSION } from "../src/highlight/policy.ts";

const listOutlineSourceFiles = (symbolsDir: string): string[] => {
  const topFiles = ["extract.ts", "identifiers.ts", "queries.ts", "scm.d.ts"];
  const queriesDir = join(symbolsDir, "queries");
  const queryFiles = readdirSync(queriesDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".scm"))
    .map((entry) => `queries/${entry.name}`);
  return [...topFiles, ...queryFiles].toSorted();
};

/**
 * Computes the canonical SHA-256 hash of the outline extraction source files
 * (`src/symbols/{extract,identifiers,queries,scm.d}.ts` and `src/symbols/queries/*.scm`),
 * normalizing CRLF to LF and stripping the self-referential `OUTLINE_SOURCE_HASH` line.
 */
export function computeCurrentOutlineSourceHash(root = process.cwd()): string {
  const symbolsDir = join(root, "src", "symbols");
  const relFiles = listOutlineSourceFiles(symbolsDir);
  const hasher = createHash("sha256");

  for (const rel of relFiles) {
    const fullPath = join(symbolsDir, rel);
    let content = readFileSync(fullPath, "utf8").replace(/\r\n/g, "\n");
    if (rel === "extract.ts") {
      content = content.replace(
        /export const OUTLINE_SOURCE_HASH\s*=\s*(?:\r?\n\s*)?"[^"]*";\r?\n?/,
        "",
      );
    }
    hasher.update(`src/symbols/${rel}:\n`);
    hasher.update(content);
    hasher.update("\n");
  }

  return hasher.digest("hex");
}

void test("outline source hash matches OUTLINE_SOURCE_HASH (version bump guard)", () => {
  const actualHash = computeCurrentOutlineSourceHash();

  if (actualHash !== OUTLINE_SOURCE_HASH) {
    const message = `
======================================================================
OUTLINE SOURCE CODE OR QUERIES CHANGED WITHOUT UPDATING VERSION / HASH
======================================================================
The cryptographic hash of src/symbols/{extract,identifiers,queries,scm.d}.ts
and src/symbols/queries/*.scm does not match
OUTLINE_SOURCE_HASH in src/symbols/extract.ts.

Expected: "${OUTLINE_SOURCE_HASH}"
Actual:   "${actualHash}"

This guard ensures that any change to outline queries or extraction rules
forces an explicit decision to bump OUTLINE_VERSION, retiring stale
on-disk cache entries (<blob>-<language>-<HIGHLIGHTER_VERSION>-<OUTLINE_VERSION>.json).

ACTION TO FIX:
1. If outline output CAN change:
   - In src/symbols/extract.ts, bump OUTLINE_VERSION (e.g. from "${OUTLINE_VERSION}" to "v${Number.parseInt(OUTLINE_VERSION.replace(/^v/, ""), 10) + 1 || 2}")
   - In src/symbols/extract.ts, update:
     export const OUTLINE_SOURCE_HASH = "${actualHash}";

2. If your change is purely cosmetic:
   - Keep OUTLINE_VERSION = "${OUTLINE_VERSION}";
   - In src/symbols/extract.ts, update:
     export const OUTLINE_SOURCE_HASH = "${actualHash}";
======================================================================
`;
    assert.fail(message);
  }

  assert.equal(actualHash, OUTLINE_SOURCE_HASH);
});

void test("OUTLINE_VERSION is a well-formed constant and participates in the outline cache key", () => {
  assert.equal(typeof OUTLINE_VERSION, "string");
  assert.match(OUTLINE_VERSION, /^v\d+$/);

  const key = outlineCacheKey("blob123", "typescript");
  assert.equal(key, `blob123-typescript-${HIGHLIGHTER_VERSION}-${OUTLINE_VERSION}`);
  assert.ok(key.includes(OUTLINE_VERSION));
  assert.ok(key.includes(HIGHLIGHTER_VERSION));
});

void test("every .scm query file in src/symbols/queries/ is imported with { type: 'text' } in src/symbols/queries.ts", () => {
  const queriesDir = join(process.cwd(), "src", "symbols", "queries");
  const scmFiles = readdirSync(queriesDir)
    .filter((f) => f.endsWith(".scm"))
    .toSorted();
  assert.ok(scmFiles.length > 0);

  const queriesTs = readFileSync(join(process.cwd(), "src", "symbols", "queries.ts"), "utf8");
  for (const scmFile of scmFiles) {
    const pattern = new RegExp(
      `import\\s+\\w+\\s+from\\s+"\\.\\/queries\\/${scmFile.replace(".", "\\.")}"\\s+with\\s+\\{\\s*type:\\s*"text"\\s*\\};`,
    );
    assert.match(
      queriesTs,
      pattern,
      `expected ${scmFile} to be imported with { type: "text" } in src/symbols/queries.ts`,
    );
  }
});
