import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { BLOCKS_SOURCE_HASH, BLOCKS_VERSION } from "../src/blocks/extract.ts";

const blocksDir = join(process.cwd(), "src", "blocks");

const listFiles = (): string[] =>
  readdirSync(blocksDir, { recursive: true, encoding: "utf8" })
    .map((rel) => rel.replaceAll("\\", "/"))
    .filter((rel) => rel.endsWith(".ts") || rel.endsWith(".scm"))
    .toSorted();

/** SHA-256 of every source file under `src/blocks/`, less the line that states it. */
const currentHash = (): string => {
  const hasher = createHash("sha256");
  for (const rel of listFiles()) {
    let content = readFileSync(join(blocksDir, rel), "utf8").replace(/\r\n/g, "\n");
    if (rel === "extract.ts") {
      content = content.replace(/export const BLOCKS_SOURCE_HASH\s*=\s*"[^"]*";\n?/, "");
    }
    hasher.update(`src/blocks/${rel}:\n`);
    hasher.update(content);
    hasher.update("\n");
  }
  return hasher.digest("hex");
};

void test("block source hash matches BLOCKS_SOURCE_HASH (version bump guard)", () => {
  assert.equal(
    currentHash(),
    BLOCKS_SOURCE_HASH,
    `src/blocks/ changed. If the blocks of any file can differ, bump BLOCKS_VERSION (now "${BLOCKS_VERSION}"), so cached ones are not served. Then set BLOCKS_SOURCE_HASH in src/blocks/extract.ts to "${currentHash()}".`,
  );
  assert.match(BLOCKS_VERSION, /^v\d+$/);
});

void test("every .scm file in src/blocks/queries/ is imported as text in src/blocks/queries.ts", () => {
  const source = readFileSync(join(blocksDir, "queries.ts"), "utf8");
  const scmFiles = listFiles().filter((rel) => rel.endsWith(".scm"));
  assert.ok(scmFiles.length > 0);
  for (const file of scmFiles) {
    assert.match(
      source,
      new RegExp(`from\\s+"\\./${file.replace(".", "\\.")}"\\s+with\\s+\\{\\s*type:\\s*"text"`),
      file,
    );
  }
});
