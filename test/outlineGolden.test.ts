import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createEngine } from "../src/highlight/engine.ts";
import { GRAMMAR_IDS } from "../src/highlight/policy.ts";
import type {
  OutlineExport,
  OutlineImport,
  OutlineWithBindings,
  ServerOutlineSymbol,
} from "../src/symbols/extract.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";
import { GOLDEN_REPO_FILES, GOLDEN_SYNTHETIC_FIXTURES } from "./fixtures/outlineGolden/corpus.ts";

interface SerializedOutline {
  symbols: ServerOutlineSymbol[];
  imports?: OutlineImport[];
  exports?: OutlineExport[];
}

interface GoldenSnapshotsFile {
  baselineCommit: string;
  repoFiles: Record<string, SerializedOutline | null>;
  synthetic: Record<string, SerializedOutline | null>;
}

/**
 * Explicit allowlist of any intentional output difference relative to the
 * `192d78ec` golden baseline, mapped by fixture path or synthetic id to its
 * written justification. Empty for pure no-behaviour-change refactors.
 */
export const INTENDED_OUTLINE_DIFFERENCES: Readonly<Record<string, { readonly reason: string }>> =
  {};

const serializeOutline = (res: OutlineWithBindings | null): SerializedOutline | null => {
  if (res === null) return null;
  return {
    symbols: Array.from(res),
    ...(res.imports !== undefined ? { imports: res.imports } : {}),
    ...(res.exports !== undefined ? { exports: res.exports } : {}),
  };
};

const isGoldenSnapshotsFile = (raw: unknown): raw is GoldenSnapshotsFile =>
  typeof raw === "object" &&
  raw !== null &&
  "baselineCommit" in raw &&
  typeof raw.baselineCommit === "string" &&
  "repoFiles" in raw &&
  typeof raw.repoFiles === "object" &&
  raw.repoFiles !== null &&
  "synthetic" in raw &&
  typeof raw.synthetic === "object" &&
  raw.synthetic !== null;

const goldenDir = join(import.meta.dirname, "fixtures", "outlineGolden");
const frozenFilesDir = join(goldenDir, "files");
const snapshotsPath = join(goldenDir, "snapshots.json");
const parsedSnapshots: unknown = JSON.parse(readFileSync(snapshotsPath, "utf8"));
if (!isGoldenSnapshotsFile(parsedSnapshots)) {
  throw new Error(`Invalid golden snapshots file: ${snapshotsPath}`);
}
const snapshots: GoldenSnapshotsFile = parsedSnapshots;
const engine = createEngine({ grammarsDir: testGrammarsDir() });

void test("golden outline corpus covers >= 20 frozen repo files and every outline grammar", () => {
  assert.equal(snapshots.baselineCommit, "192d78ec");
  assert.ok(
    GOLDEN_REPO_FILES.length >= 20,
    `expected >= 20 frozen repo files, got ${GOLDEN_REPO_FILES.length}`,
  );

  const coveredGrammars = new Set<string>();
  for (const f of GOLDEN_SYNTHETIC_FIXTURES) {
    coveredGrammars.add(f.language === "makefile" ? "make" : f.language);
  }
  for (const id of GRAMMAR_IDS) {
    if (id === "markdown_inline") continue;
    assert.ok(coveredGrammars.has(id), `expected synthetic golden fixture for grammar ${id}`);
  }
});

void test("golden outline parity: synthetic grammar fixtures and regression repros match 192d78ec", async () => {
  for (const entry of GOLDEN_SYNTHETIC_FIXTURES) {
    if (Object.hasOwn(INTENDED_OUTLINE_DIFFERENCES, entry.id)) continue;
    const expected = snapshots.synthetic[entry.id];
    assert.notEqual(expected, undefined, `missing snapshot for synthetic fixture ${entry.id}`);
    const actual = serializeOutline(await engine.extractOutline(entry.code, entry.language));
    assert.deepEqual(
      actual,
      expected,
      `outline mismatch on synthetic fixture ${entry.id} (${entry.language})`,
    );
  }
});

void test("golden outline parity: frozen repository files match 192d78ec across every symbol field", async () => {
  for (const entry of GOLDEN_REPO_FILES) {
    if (Object.hasOwn(INTENDED_OUTLINE_DIFFERENCES, entry.path)) continue;
    const expected = snapshots.repoFiles[entry.path];
    assert.notEqual(expected, undefined, `missing snapshot for repo file ${entry.path}`);
    const frozenPath = join(frozenFilesDir, `${entry.path}.txt`);
    const code = readFileSync(frozenPath, "utf8");
    const actual = serializeOutline(await engine.extractOutline(code, entry.language));
    assert.deepEqual(
      actual,
      expected,
      `outline mismatch on frozen repo file ${entry.path} (${entry.language})`,
    );
  }
});
