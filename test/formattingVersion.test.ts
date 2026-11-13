import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FORMATTING_VERSION, FORMATTING_SOURCE_HASH } from "../src/highlight/formatting.ts";
import { HIGHLIGHTER_VERSION } from "../src/highlight/policy.ts";
import { formattingCacheKey } from "../src/highlightService.ts";

/**
 * Computes the canonical SHA-256 hash of `src/highlight/formatting.ts`,
 * normalizing CRLF to LF and stripping the self-referential `FORMATTING_SOURCE_HASH` line.
 */
export function computeCurrentFormattingSourceHash(root = process.cwd()): string {
  const fullPath = join(root, "src", "highlight", "formatting.ts");
  const hasher = createHash("sha256");
  const content = readFileSync(fullPath, "utf8")
    .replace(/\r\n/g, "\n")
    .replace(/export const FORMATTING_SOURCE_HASH\s*=\s*(?:\r?\n\s*)?"[^"]*";\r?\n?/, "");
  hasher.update("src/highlight/formatting.ts:\n");
  hasher.update(content);
  hasher.update("\n");
  return hasher.digest("hex");
}

void test("formatting source hash matches FORMATTING_SOURCE_HASH (version bump guard)", () => {
  const actualHash = computeCurrentFormattingSourceHash();

  if (actualHash !== FORMATTING_SOURCE_HASH) {
    const message = `
======================================================================
FORMATTING SOURCE CODE CHANGED WITHOUT UPDATING VERSION / HASH
======================================================================
The cryptographic hash of src/highlight/formatting.ts does not match
FORMATTING_SOURCE_HASH in src/highlight/formatting.ts.

Expected: "${FORMATTING_SOURCE_HASH}"
Actual:   "${actualHash}"

This guard ensures that any change to formatting classification rules
forces an explicit decision to bump FORMATTING_VERSION, retiring stale
on-disk cache entries (<oldBlob>-<newBlob>-<language>-<HIGHLIGHTER_VERSION>-<FORMATTING_VERSION>.json).

ACTION TO FIX:
1. If formatting classification output CAN change:
   - In src/highlight/formatting.ts, bump FORMATTING_VERSION (e.g. from "${FORMATTING_VERSION}" to "v${Number.parseInt(FORMATTING_VERSION.replace(/^v/, ""), 10) + 1 || 2}")
   - In src/highlight/formatting.ts, update:
     export const FORMATTING_SOURCE_HASH = "${actualHash}";

2. If your change is purely cosmetic:
   - Keep FORMATTING_VERSION = "${FORMATTING_VERSION}";
   - In src/highlight/formatting.ts, update:
     export const FORMATTING_SOURCE_HASH = "${actualHash}";
======================================================================
`;
    assert.fail(message);
  }

  assert.equal(actualHash, FORMATTING_SOURCE_HASH);
});

void test("FORMATTING_VERSION is a well-formed constant and participates in the formatting cache key", () => {
  assert.equal(typeof FORMATTING_VERSION, "string");
  assert.match(FORMATTING_VERSION, /^v\d+$/);

  const key = formattingCacheKey("old123", "new456", "typescript");
  assert.equal(key, `old123-new456-typescript-${HIGHLIGHTER_VERSION}-${FORMATTING_VERSION}`);
  assert.ok(key.includes(FORMATTING_VERSION));
  assert.ok(key.includes(HIGHLIGHTER_VERSION));
});
