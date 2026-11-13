import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import manifest from "../grammars/manifest.json" with { type: "json" };
import {
  applyVendorDisables,
  DISABLED_VENDOR_PATTERNS,
  isStructuralCatchAllBinding,
  LOCALS_QUERIES,
  VENDOR_LOCALS_SOURCES,
  type ScopeGrammarId,
  type VendorLocalsId,
} from "../src/symbols/scopes.ts";

const sha256Hex = (content: string | Buffer): string =>
  createHash("sha256").update(content).digest("hex");

const VENDOR_IDS: readonly VendorLocalsId[] = [
  "tree-sitter-javascript/javascript.scm",
  "tree-sitter-typescript/typescript.scm",
  "nvim-treesitter/ecma.scm",
  "nvim-treesitter/javascript.scm",
  "nvim-treesitter/typescript.scm",
  "nvim-treesitter/tsx.scm",
  "nvim-treesitter/python.scm",
];

void test("vendored locals.scm files and upstream LICENSE files match recorded SHA-256 hashes and manifest commits", () => {
  const localsDir = join(process.cwd(), "src", "symbols", "queries", "locals");

  const commitByRepo = new Map<string, string>();
  for (const g of Object.values(manifest.grammars)) {
    commitByRepo.set(g.repo, g.commit);
    for (const h of g.highlights) {
      commitByRepo.set(h.repo, h.commit);
    }
  }

  assert.equal(Object.keys(VENDOR_LOCALS_SOURCES).length, VENDOR_IDS.length);

  for (const id of VENDOR_IDS) {
    const meta = VENDOR_LOCALS_SOURCES[id];
    const diskBytes = readFileSync(join(localsDir, "vendor", id));
    const diskText = diskBytes.toString("utf8");

    assert.equal(
      sha256Hex(diskBytes),
      meta.sha256,
      `vendor/${id} SHA-256 on disk must match recorded upstream commit ${meta.commit}`,
    );
    assert.equal(diskText, meta.content, `vendor/${id} imported text must match disk bytes`);

    const manifestCommit = commitByRepo.get(meta.repo);
    assert.equal(
      meta.commit,
      manifestCommit,
      `vendor/${id} commit (${meta.commit}) must match grammars/manifest.json (${manifestCommit})`,
    );

    const licenseBytes = readFileSync(join(localsDir, meta.licenseFile));
    assert.equal(
      sha256Hex(licenseBytes),
      meta.licenseSha256,
      `${meta.licenseFile} SHA-256 on disk must match upstream license hash`,
    );

    const afterDisables = applyVendorDisables(id);
    assert.equal(
      /#set!\s+definition\./.test(afterDisables),
      false,
      `applyVendorDisables(${id}) must strip all Neovim-only (#set! definition.*) directives`,
    );
  }

  for (const entry of DISABLED_VENDOR_PATTERNS) {
    assert.ok(
      entry.reason.trim().length >= 20,
      `Disabled pattern in ${entry.vendorFile} must have a documented reason`,
    );
    const vendorSource = VENDOR_LOCALS_SOURCES[entry.vendorFile].content.replace(/\r\n/g, "\n");
    const firstIdx = vendorSource.indexOf(entry.pattern);
    assert.notEqual(
      firstIdx,
      -1,
      `Disabled pattern must appear verbatim in ${entry.vendorFile}: ${entry.pattern}`,
    );
    const secondIdx = vendorSource.indexOf(entry.pattern, firstIdx + entry.pattern.length);
    assert.equal(
      secondIdx,
      -1,
      `Disabled pattern must appear exactly once in ${entry.vendorFile}: ${entry.pattern}`,
    );
  }

  const grammarIds: ScopeGrammarId[] = ["javascript", "typescript", "tsx", "python"];
  for (const id of grammarIds) {
    const overlayText = readFileSync(join(localsDir, `${id}.scm`), "utf8");
    assert.ok(
      LOCALS_QUERIES[id].endsWith(overlayText),
      `LOCALS_QUERIES.${id} must end with the ${id}.scm overlay`,
    );
    assert.equal(
      /#set!/.test(LOCALS_QUERIES[id]),
      false,
      `LOCALS_QUERIES.${id} must not contain any Neovim #set! directives`,
    );
  }

  assert.equal(typeof isStructuralCatchAllBinding, "function");

  const scopesSrc = readFileSync(join(process.cwd(), "src", "symbols", "scopes.ts"), "utf8");
  assert.equal(
    /\bDECORATOR_SIBLING_TYPES\b/.test(scopesSrc),
    false,
    "src/symbols/scopes.ts must read decoratorSiblingTypes from ScopeGrammarTable, not identifiers.ts",
  );

  const definitionSrc = readFileSync(join(process.cwd(), "src", "definition.ts"), "utf8");
  assert.equal(
    /\bisPython\b/.test(definitionSrc),
    false,
    "src/definition.ts must not contain isPython branches",
  );
  assert.equal(
    /===\s*["']python["']/.test(definitionSrc),
    false,
    "src/definition.ts lookup flow must dispatch via LanguageModuleResolver, not === 'python' branches",
  );
});
