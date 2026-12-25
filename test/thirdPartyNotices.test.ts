import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  CSS_IMPORTED_PACKAGES,
  applyMissingLicenseOverrides,
  buildGrammarSection,
  checkJsLicenses,
  collectServerLicenses,
  dedupeAndSortJsLicenses,
  enrichDualLicenses,
  fenceText,
  loadAllWebLicenses,
  loadWebLicenses,
  WEB_LICENSE_FILES,
  readCssImportedLicenses,
  readPackageLicense,
  renderNotices,
  type LicenseEntry,
} from "../scripts/build-desktop-sidecar.ts";
import { tmpDir } from "./helpers/tmp.ts";

void describe("JS license allowlist check", () => {
  void test("checkJsLicenses rejects unaccepted licenses and missing license text", () => {
    assert.throws(
      () =>
        checkJsLicenses([
          { name: "copyleft-pkg", version: "1.0.0", identifier: "GPL-3.0-only", text: "GPL" },
        ]),
      /Package copyleft-pkg@1\.0\.0 has unaccepted license: GPL-3\.0-only/,
    );
    assert.throws(
      () => checkJsLicenses([{ name: "bare-pkg", version: "1.0.0", identifier: "MIT" }]),
      /Package bare-pkg@1\.0\.0 has no license text/,
    );
  });

  void test("checkJsLicenses accepts Apache-2.0 and dual-licensed EPL-2.0 OR GPL-3.0-or-later", () => {
    checkJsLicenses([
      { name: "chevrotain", version: "13.2.0", identifier: "Apache-2.0", text: "Apache 2.0" },
      {
        name: "elkjs",
        version: "0.12.2",
        identifier: "EPL-2.0 OR GPL-3.0-or-later",
        text: "Eclipse Public License 2.0",
      },
    ]);
  });

  void test("applyMissingLicenseOverrides fills pinned missing identifiers without clobbering explicit ones", () => {
    const entries: LicenseEntry[] = [
      { name: "khroma", version: "2.1.0", text: "The MIT License (MIT)" },
      { name: "khroma", version: "2.2.0", text: "The MIT License (MIT)" },
      { name: "khroma", version: "2.1.0", identifier: "GPL-3.0-only", text: "GPL" },
    ];
    const result = applyMissingLicenseOverrides(entries);
    assert.equal(result[0]?.identifier, "MIT");
    assert.equal(result[1]?.identifier, undefined);
    assert.equal(result[2]?.identifier, "GPL-3.0-only");
  });

  void test("applyMissingLicenseOverrides adds the text a pinned package leaves out", () => {
    const missing = { name: "@cfworker/json-schema", version: "4.2.0", identifier: "MIT" };
    const result = applyMissingLicenseOverrides([
      missing,
      { ...missing, version: "4.3.0" },
      { ...missing, text: "Its own" },
    ]);
    assert.match(result[0]?.text ?? "", /^MIT License\n\nCopyright \(c\) 2020 Jeremy Danyow/);
    assert.equal(result[1]?.text, undefined);
    assert.equal(result[2]?.text, "Its own");
  });
});

void describe("metafile -> package mapping (collectServerLicenses)", () => {
  void test("resolves Bun's isolated layout to the package, not a nested package.json", (t) => {
    const root = tmpDir(t, "notices-bun-layout-");
    const pkgDir = join(root, "node_modules/.bun/highlight.js@11.12.0/node_modules/highlight.js");
    mkdirSync(join(pkgDir, "es/languages"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "highlight.js", version: "11.12.0", license: "BSD-3-Clause" }),
    );
    writeFileSync(join(pkgDir, "LICENSE"), "BSD");
    writeFileSync(join(pkgDir, "es/languages/typescript.js"), "export const x = 1;");
    writeFileSync(join(pkgDir, "es/core.js"), "export const core = 1;");

    const result = collectServerLicenses([
      join(pkgDir, "es/languages/typescript.js"),
      join(pkgDir, "es/core.js"),
    ]);
    assert.deepEqual(
      result.map((e) => `${e.name}@${e.version}`),
      ["highlight.js@11.12.0"],
    );
  });

  void test("skips files outside node_modules (app source, workspace packages)", () => {
    const inputs = [
      "src/server.ts",
      "packages/highlight/src/index.ts",
      "packages/api-types/src/index.ts",
      "/workspace/purr/bin/purr.ts",
    ];
    const result = collectServerLicenses(inputs);
    assert.deepEqual(result, []);
  });

  void test("maps inputs to nearest package.json, skipping submodule package.jsons without name/version", (t) => {
    const root = tmpDir(t, "notices-nested-manifest-");
    const pkgADir = join(root, "node_modules/pkg-a");
    mkdirSync(join(pkgADir, "lib"), { recursive: true });
    writeFileSync(
      join(pkgADir, "package.json"),
      JSON.stringify({ name: "pkg-a", version: "1.0.0", license: "MIT" }),
    );
    writeFileSync(join(pkgADir, "LICENSE"), "MIT text A");
    writeFileSync(join(pkgADir, "lib/index.js"), "");
    writeFileSync(join(pkgADir, "lib/util.js"), "");

    const pkgBDir = join(root, "node_modules/pkg-b");
    mkdirSync(join(pkgBDir, "es/sub"), { recursive: true });
    writeFileSync(
      join(pkgBDir, "package.json"),
      JSON.stringify({ name: "pkg-b", version: "2.0.0", license: "Apache-2.0" }),
    );
    writeFileSync(join(pkgBDir, "LICENSE"), "Apache text B");
    // /es and /es/sub have package.jsons without name/version (e.g. {"type": "module"})
    writeFileSync(join(pkgBDir, "es/package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(pkgBDir, "es/sub/package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(pkgBDir, "es/sub/helper.js"), "");

    const inputs = [
      join(pkgADir, "lib/index.js"),
      join(pkgADir, "lib/util.js"),
      join(pkgBDir, "es/sub/helper.js"),
    ];

    const result = collectServerLicenses(inputs);
    assert.equal(result.length, 2);
    assert.deepEqual(result[0], {
      name: "pkg-a",
      version: "1.0.0",
      identifier: "MIT",
      text: "MIT text A",
    });
    assert.deepEqual(result[1], {
      name: "pkg-b",
      version: "2.0.0",
      identifier: "Apache-2.0",
      text: "Apache text B",
    });
  });

  void test("dedupes multiple inputs from the same package@version and sorts by name", (t) => {
    const root = tmpDir(t, "notices-dedupe-");
    const zDir = join(root, "node_modules/z-pkg");
    mkdirSync(zDir, { recursive: true });
    writeFileSync(
      join(zDir, "package.json"),
      JSON.stringify({ name: "z-pkg", version: "1.0.0", license: "MIT" }),
    );
    writeFileSync(join(zDir, "LICENSE"), "Z");
    writeFileSync(join(zDir, "a.js"), "");
    writeFileSync(join(zDir, "b.js"), "");

    const aDir = join(root, "node_modules/a-pkg");
    mkdirSync(join(aDir, "sub"), { recursive: true });
    writeFileSync(
      join(aDir, "package.json"),
      JSON.stringify({ name: "a-pkg", version: "1.0.0", license: "MIT" }),
    );
    writeFileSync(join(aDir, "LICENSE"), "A");
    writeFileSync(
      join(aDir, "sub/package.json"),
      JSON.stringify({ name: "a-pkg", version: "1.0.0", license: "MIT" }),
    );
    writeFileSync(join(aDir, "sub/c.js"), "");

    const mDir = join(root, "node_modules/m-pkg");
    mkdirSync(mDir, { recursive: true });
    writeFileSync(
      join(mDir, "package.json"),
      JSON.stringify({ name: "m-pkg", version: "1.0.0", license: "ISC" }),
    );
    writeFileSync(join(mDir, "LICENSE"), "M");
    writeFileSync(join(mDir, "d.js"), "");

    const inputs = [
      join(zDir, "a.js"),
      join(zDir, "b.js"),
      join(aDir, "sub/c.js"),
      join(mDir, "d.js"),
    ];

    const result = collectServerLicenses(inputs);
    assert.deepEqual(
      result.map((r) => r.name),
      ["a-pkg", "m-pkg", "z-pkg"],
    );
  });
});

const sha256Hex = (content: string): string =>
  createHash("sha256").update(content, "utf8").digest("hex");

void describe("syntax grammars notices section (buildGrammarSection)", () => {
  void test("buildGrammarSection builds section sorted by id with repo, commit, license, and fenced license text", async (t) => {
    const dir = tmpDir(t, "grammar-notices-");
    const licDir = join(dir, "LICENSES");
    mkdirSync(licDir, { recursive: true });

    const licZ = "Z grammar license text";
    const licA = "A grammar license text";
    writeFileSync(join(licDir, "z.LICENSE"), licZ);
    writeFileSync(join(licDir, "a.LICENSE"), licA);

    const manifest = {
      sources: [
        {
          id: "z-org/z-grammar",
          repo: "https://github.com/z-org/z-grammar",
          commit: "1111111111111111111111111111111111111111",
          license: "Apache-2.0",
          bundledLicensePath: "LICENSES/z.LICENSE",
          licenseSha256: sha256Hex(licZ),
        },
        {
          id: "a-org/a-grammar",
          repo: "https://github.com/a-org/a-grammar",
          commit: "2222222222222222222222222222222222222222",
          license: "MIT",
          bundledLicensePath: "LICENSES/a.LICENSE",
          licenseSha256: sha256Hex(licA),
        },
      ],
    };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));

    const section = await buildGrammarSection(dir);

    assert.ok(section.startsWith("## Syntax grammars\n"));

    const aIndex = section.indexOf("### a-org/a-grammar");
    const zIndex = section.indexOf("### z-org/z-grammar");
    assert.ok(aIndex !== -1, "includes a-org/a-grammar");
    assert.ok(zIndex !== -1, "includes z-org/z-grammar");
    assert.ok(aIndex < zIndex, "a-org/a-grammar appears before z-org/z-grammar");

    assert.ok(
      section.includes(
        "### a-org/a-grammar\n\nRepo: https://github.com/a-org/a-grammar\nCommit: 2222222222222222222222222222222222222222\nLicense: MIT\n\n```\nA grammar license text\n```",
      ),
    );
    assert.ok(
      section.includes(
        "### z-org/z-grammar\n\nRepo: https://github.com/z-org/z-grammar\nCommit: 1111111111111111111111111111111111111111\nLicense: Apache-2.0\n\n```\nZ grammar license text\n```",
      ),
    );
  });

  void test("buildGrammarSection rejects unaccepted license", async (t) => {
    const dir = tmpDir(t, "grammar-notices-unaccepted-");
    const licDir = join(dir, "LICENSES");
    mkdirSync(licDir, { recursive: true });
    const lic = "GPL license text";
    writeFileSync(join(licDir, "bad.LICENSE"), lic);

    const manifest = {
      sources: [
        {
          id: "bad-org/bad-grammar",
          repo: "https://github.com/bad-org/bad-grammar",
          commit: "abcdef",
          license: "GPL-3.0-only",
          bundledLicensePath: "LICENSES/bad.LICENSE",
          licenseSha256: sha256Hex(lic),
        },
      ],
    };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));

    await assert.rejects(
      () => buildGrammarSection(dir),
      /Grammar source bad-org\/bad-grammar has unaccepted license: GPL-3\.0-only/,
    );
  });

  void test("buildGrammarSection rejects missing license file", async (t) => {
    const dir = tmpDir(t, "grammar-notices-missing-file-");
    const manifest = {
      sources: [
        {
          id: "missing-org/missing-grammar",
          repo: "https://github.com/missing-org/missing-grammar",
          commit: "abcdef",
          license: "MIT",
          bundledLicensePath: "LICENSES/nonexistent.LICENSE",
          licenseSha256: "0000000000000000000000000000000000000000000000000000000000000000",
        },
      ],
    };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));

    await assert.rejects(
      () => buildGrammarSection(dir),
      /Grammar source missing-org\/missing-grammar license file not found: LICENSES\/nonexistent\.LICENSE/,
    );
  });

  void test("buildGrammarSection rejects license sha256 mismatch", async (t) => {
    const dir = tmpDir(t, "grammar-notices-sha-mismatch-");
    const licDir = join(dir, "LICENSES");
    mkdirSync(licDir, { recursive: true });
    const lic = "Actual license text";
    writeFileSync(join(licDir, "mismatch.LICENSE"), lic);

    const manifest = {
      sources: [
        {
          id: "mismatch-org/mismatch-grammar",
          repo: "https://github.com/mismatch-org/mismatch-grammar",
          commit: "abcdef",
          license: "MIT",
          bundledLicensePath: "LICENSES/mismatch.LICENSE",
          licenseSha256: "badbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadb",
        },
      ],
    };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));

    await assert.rejects(
      () => buildGrammarSection(dir),
      /Grammar source mismatch-org\/mismatch-grammar license sha256 mismatch/,
    );
  });
});

void describe("THIRD_PARTY_NOTICES.md (renderNotices)", () => {
  void test("lists the syntax grammars' sources between the JavaScript packages and the Rust crates", async (t) => {
    const dir = tmpDir(t, "notices-render-");
    mkdirSync(join(dir, "LICENSES"), { recursive: true });
    const text = "Grammar license text";
    writeFileSync(join(dir, "LICENSES", "g.LICENSE"), text);
    const source = {
      id: "g-org/g-grammar",
      repo: "https://github.com/g-org/g-grammar",
      commit: "3333333333333333333333333333333333333333",
      license: "MIT",
      bundledLicensePath: "LICENSES/g.LICENSE",
      licenseSha256: sha256Hex(text),
    };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ sources: [source] }));

    const grammarNotices = await buildGrammarSection(dir);
    const notices = renderNotices({
      jsLicenses: [
        { name: "web-tree-sitter", version: "0.27.1", identifier: "MIT", text: "MIT text" },
      ],
      grammarNotices,
      syntaxQueryLicense: "locals query license text",
      rustNotices: "rust crates",
      bunLicense: "bun license",
    });

    const order = [
      "## JavaScript packages",
      "### web-tree-sitter 0.27.1",
      "Source: https://www.npmjs.com/package/web-tree-sitter/v/0.27.1",
      "## Syntax grammars",
      "### g-org/g-grammar",
      "Grammar license text",
      "## Syntax queries",
      "locals query license text",
      "## Rust crates",
      "## Bun runtime",
    ].map((heading) => notices.indexOf(heading));
    assert.ok(!order.includes(-1), `every part is present: ${order.join(", ")}`);
    assert.deepEqual(
      order,
      order.toSorted((a, b) => a - b),
      "parts appear in order",
    );
  });
});

const findCssFiles = (dir: string): string[] => {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) files.push(...findCssFiles(full));
    else if (e.isFile() && e.name.endsWith(".css")) files.push(full);
  }
  return files;
};

void describe("Notices review fixes", () => {
  void test("1. loadWebLicenses warns when missing in local builds, but throws under PURR_RELEASE or CI", async () => {
    const missingPath = "web/dist/.vite/nonexistent-license.json";
    // Local build without flags returns empty array without throwing
    const local = await loadWebLicenses(missingPath, {});
    assert.deepEqual(local, []);

    // Under PURR_RELEASE
    await assert.rejects(
      () => loadWebLicenses(missingPath, { PURR_RELEASE: "1" }),
      /missing web\/dist\/\.vite\/nonexistent-license\.json/,
    );

    // Under CI
    await assert.rejects(
      () => loadWebLicenses(missingPath, { CI: "true" }),
      /missing web\/dist\/\.vite\/nonexistent-license\.json/,
    );
  });

  void test("1b. loadAllWebLicenses reads the app's and the Mermaid frame's licence files, each held to the same rule", async (t) => {
    assert.deepEqual(
      [...WEB_LICENSE_FILES],
      ["web/dist/.vite/license.json", "web/dist/.vite/license-mermaid-frame.json"],
    );
    const dir = tmpDir(t, "purr-web-licenses-");
    const app = join(dir, "app.json");
    const frame = join(dir, "frame.json");
    writeFileSync(
      app,
      JSON.stringify([{ name: "react", version: "19.0.0", identifier: "MIT", text: "" }]),
    );
    writeFileSync(
      frame,
      JSON.stringify([{ name: "mermaid", version: "12.4.1", identifier: "MIT", text: "" }]),
    );
    const all = await loadAllWebLicenses([app, frame], {});
    assert.deepEqual(
      all.map((entry) => entry.name),
      ["react", "mermaid"],
    );
    await assert.rejects(
      () => loadAllWebLicenses([app, join(dir, "missing.json")], { CI: "true" }),
      /missing .*missing\.json/,
    );
  });

  void test("2. CSS bare package imports in web/src/**/*.css match CSS_IMPORTED_PACKAGES", () => {
    const cssFiles = findCssFiles("web/src");
    const bareImports = new Set<string>();

    for (const file of cssFiles) {
      const content = readFileSync(file, "utf8");
      const matches = content.matchAll(/@import\s+["']([^"']+)["']/g);
      for (const match of matches) {
        const target = match[1];
        if (!target) continue;
        if (!target.startsWith(".")) {
          // Bare package import: e.g. "dockview/dist/styles/dockview.css" -> "dockview"
          // Or "@scope/pkg/styles.css" -> "@scope/pkg"
          const parts = target.split("/");
          const pkg = target.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
          if (pkg) bareImports.add(pkg);
        }
      }
    }

    assert.ok(bareImports.size > 0, "found at least one bare CSS import");
    for (const pkg of bareImports) {
      assert.ok(
        (CSS_IMPORTED_PACKAGES as readonly string[]).includes(pkg),
        `CSS-imported package "${pkg}" in web/src is missing from CSS_IMPORTED_PACKAGES`,
      );
    }

    // Verify readCssImportedLicenses returns dockview license
    const cssLicenses = readCssImportedLicenses();
    assert.ok(cssLicenses.some((l) => l.name === "dockview" && Boolean(l.text)));
  });

  void test("7. readPackageLicense discovers regular files only, sorted by name, and concatenates them", (t) => {
    const dir = tmpDir(t, "license-discovery-");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "multi-license-pkg", version: "1.0.0", license: "MIT" }),
    );
    // Create a directory that matches the regex; it must be skipped because it is not a file
    mkdirSync(join(dir, "LICENSE.directory"), { recursive: true });
    // Create matching files with names that sort: COPYING comes before LICENSE
    writeFileSync(join(dir, "LICENSE.txt"), "License text here");
    writeFileSync(join(dir, "COPYING"), "Copying text here");

    const entry = readPackageLicense(dir);
    assert.ok(entry !== null);
    assert.equal(entry.name, "multi-license-pkg");
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.identifier, "MIT");
    // Sorted by filename: COPYING, then LICENSE.txt
    assert.equal(entry.text, "Copying text here\n\nLicense text here");
  });

  void test("8. dedupeAndSortJsLicenses preserves entry with license text, preferring the first with text", () => {
    const entryWithoutText: LicenseEntry = {
      name: "pkg-a",
      version: "1.0.0",
      identifier: "MIT",
    };
    const entryWithText1: LicenseEntry = {
      name: "pkg-a",
      version: "1.0.0",
      identifier: "MIT",
      text: "First text",
    };
    const entryWithText2: LicenseEntry = {
      name: "pkg-a",
      version: "1.0.0",
      identifier: "MIT",
      text: "Second text",
    };

    // When first has no text and second has text, keeps second (with text)
    const deduped1 = dedupeAndSortJsLicenses([entryWithoutText, entryWithText1]);
    assert.equal(deduped1.length, 1);
    assert.equal(deduped1[0]?.text, "First text");

    // When first has text and second has text, prefers first with text
    const deduped2 = dedupeAndSortJsLicenses([entryWithText1, entryWithText2]);
    assert.equal(deduped2.length, 1);
    assert.equal(deduped2[0]?.text, "First text");

    // When first has text and second has no text, keeps first
    const deduped3 = dedupeAndSortJsLicenses([entryWithText1, entryWithoutText]);
    assert.equal(deduped3.length, 1);
    assert.equal(deduped3[0]?.text, "First text");
  });

  void test("9. fenceText renders fence longer than longest run of backticks (min 3)", () => {
    // No backticks -> 3 backticks
    assert.equal(fenceText("plain text"), "```\nplain text\n```");

    // Two backticks inside text -> 3 backticks
    assert.equal(fenceText("text with `` inline"), "```\ntext with `` inline\n```");

    // Three backticks inside text -> 4 backticks
    assert.equal(fenceText("text with ``` inside"), "````\ntext with ``` inside\n````");

    // Five backticks inside text -> 6 backticks
    assert.equal(fenceText("text with ````` inside"), "``````\ntext with ````` inside\n``````");
  });

  void test("10. buildGrammarSection rejects empty sources and grammar repos missing from sources", async (t) => {
    const emptyDir = tmpDir(t, "grammar-notices-empty-");
    writeFileSync(join(emptyDir, "manifest.json"), JSON.stringify({ sources: [] }));
    await assert.rejects(() => buildGrammarSection(emptyDir), /missing or empty sources array/);

    const uncoveredDir = tmpDir(t, "grammar-notices-uncovered-");
    mkdirSync(join(uncoveredDir, "LICENSES"), { recursive: true });
    const lic = "MIT license text";
    writeFileSync(join(uncoveredDir, "LICENSES", "a.LICENSE"), lic);
    writeFileSync(
      join(uncoveredDir, "manifest.json"),
      JSON.stringify({
        sources: [
          {
            id: "a-org/a-grammar",
            repo: "https://github.com/a-org/a-grammar",
            commit: "1111111111111111111111111111111111111111",
            license: "MIT",
            bundledLicensePath: "LICENSES/a.LICENSE",
            licenseSha256: sha256Hex(lic),
          },
        ],
        grammars: {
          a: {
            repo: "https://github.com/a-org/a-grammar",
            highlights: [{ repo: "https://github.com/missing-org/missing-queries" }],
          },
        },
      }),
    );
    await assert.rejects(
      () => buildGrammarSection(uncoveredDir),
      /Grammar "a" references repo https:\/\/github\.com\/missing-org\/missing-queries which is missing from manifest\.sources/,
    );
  });

  void test("11. readPackageLicense follows symlinked license files while skipping directories", (t) => {
    const dir = tmpDir(t, "license-symlink-");
    const targetFile = join(dir, "actual-license.txt");
    writeFileSync(targetFile, "Symlinked MIT license");
    const pkgDir = join(dir, "pkg");
    mkdirSync(join(pkgDir, "LICENSE.dir"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "sym-pkg", version: "1.0.0", license: "MIT" }),
    );
    symlinkSync(targetFile, join(pkgDir, "LICENSE"));

    const entry = readPackageLicense(pkgDir);
    assert.ok(entry !== null);
    assert.equal(entry.text, "Symlinked MIT license");
  });

  void test("12. enrichDualLicenses expands single-file Vite output with all license files from node_modules", (t) => {
    const nm = tmpDir(t, "dual-license-nm-");
    const pkgDir = join(nm, "dompurify");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "dompurify", version: "3.4.16", license: "(MPL-2.0 OR Apache-2.0)" }),
    );
    writeFileSync(join(pkgDir, "LICENSE"), "Apache License 2.0 full text");
    writeFileSync(join(pkgDir, "LICENSE-MPL"), "MPL 2.0 full text");

    const enriched = enrichDualLicenses(
      [
        {
          name: "dompurify",
          version: "3.4.16",
          identifier: "(MPL-2.0 OR Apache-2.0)",
          text: "MPL 2.0 full text",
        },
      ],
      nm,
    );
    assert.equal(enriched[0]?.text, "Apache License 2.0 full text\n\nMPL 2.0 full text");
  });

  void test("13. renderNotices includes Bun source link and written LGPL source offer", () => {
    const notices = renderNotices({
      jsLicenses: [{ name: "zod", version: "4.6.7", identifier: "MIT", text: "MIT" }],
      grammarNotices: "## Syntax grammars\n",
      syntaxQueryLicense: "locals",
      rustNotices: "rust",
      bunLicense: "bun license body",
      bunTag: "bun-v1.4.4",
    });
    assert.ok(notices.includes("Source: https://github.com/oven-sh/bun/tree/bun-v1.4.4"));
    assert.ok(notices.includes("support@purr-labs.com"));
    assert.ok(notices.includes("LGPL-2"));
  });
});
