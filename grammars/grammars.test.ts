import { describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Language, Parser, Query } from "web-tree-sitter";
import { applyQueryReplacements } from "./build.ts";
import {
  computeExpectedOutputFiles,
  extractPredicateCalls,
  initParser,
  listRelativeFiles,
  parseManifestJson,
  sha256Hex,
  SUPPORTED_PREDICATE_OPERATORS,
  validateQueryAndPredicates,
  verifyGrammars,
} from "./verify.ts";

const HERE = import.meta.dirname;
const MANIFEST_PATH = join(HERE, "manifest.json");
const BUILD_DIR = process.env.PURR_GRAMMARS_BUILD_DIR
  ? resolve(process.env.PURR_GRAMMARS_BUILD_DIR)
  : null;

const expectAsyncThrow = async (fn: () => Promise<unknown>, pattern: RegExp): Promise<void> => {
  let caught: unknown = null;
  try {
    await fn();
  } catch (err: unknown) {
    caught = err;
  }
  if (!(caught instanceof Error)) {
    throw new Error(`Expected Error matching ${String(pattern)}, got ${String(caught)}`);
  }
  expect(caught.message).toMatch(pattern);
};

describe("grammars manifest", () => {
  const manifest = parseManifestJson(readFileSync(MANIFEST_PATH, "utf8"));

  test("pins 30 grammars and 28 source repositories to 40-char commit SHAs", () => {
    const grammarEntries = Object.values(manifest.grammars);
    expect(grammarEntries.length).toBe(30);
    expect(manifest.sources.length).toBe(28);

    const sourceByLicensePath = new Map(manifest.sources.map((s) => [s.bundledLicensePath, s]));

    for (const s of manifest.sources) {
      expect(s.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(s.bundledLicensePath).toMatch(/^LICENSES\/.+\.LICENSE$/);
    }

    for (const g of grammarEntries) {
      expect(g.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(g.highlights.length).toBeGreaterThan(0);
      expect(sourceByLicensePath.has(g.bundledLicensePath)).toBe(true);

      for (const q of [...g.highlights, ...g.injections]) {
        expect(q.commit).toMatch(/^[0-9a-f]{40}$/);
        expect(sourceByLicensePath.has(q.bundledLicensePath)).toBe(true);
      }
    }
  });

  test("computeExpectedOutputFiles returns the exact full 30-grammar output set without package.json", () => {
    const expected = computeExpectedOutputFiles(manifest, null);
    expect(expected.has("package.json")).toBe(false);
    expect(expected.has("manifest.json")).toBe(true);
    expect(expected.has("build-inputs.json")).toBe(true);
    expect(expected.has("SHA256SUMS")).toBe(true);

    const grammars = Object.values(manifest.grammars);
    const injectionsCount = grammars.filter((g) => g.injections.length > 0).length;
    for (const g of grammars) {
      expect(expected.has(`${g.id}/${g.id}.wasm`)).toBe(true);
      expect(expected.has(`${g.id}/highlights.scm`)).toBe(true);
      expect(expected.has(`${g.id}/injections.scm`)).toBe(g.injections.length > 0);
      expect(expected.has(g.bundledLicensePath)).toBe(true);
    }
    for (const s of manifest.sources) {
      expect(expected.has(s.bundledLicensePath)).toBe(true);
    }

    const expectedTotal = grammars.length * 2 + injectionsCount + manifest.sources.length + 3;
    expect(expected.size).toBe(expectedTotal);
  });

  test("listRelativeFiles rejects symlinks inside an output directory", () => {
    const tmpOut = mkdtempSync(join(tmpdir(), "purr-grammars-symlink-test-"));
    try {
      const target = join(tmpOut, "real.txt");
      writeFileSync(target, "hello\n", "utf8");
      symlinkSync(target, join(tmpOut, "link.txt"));
      expect(() => listRelativeFiles(tmpOut)).toThrow(
        /Unexpected non-file\/non-directory entry in output: link\.txt/,
      );
    } finally {
      rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});

describe("predicate extraction and query replacements", () => {
  test("ignores predicate-like text inside comments and string literals", () => {
    const querySource = `
      ;; Comment mentioning (#lua-match? @type "^[A-Z]") and (#set! a b c)
      ((identifier) @constant
       (#eq? @constant "(#lua-match? not-a-predicate)")
       (#match? @constant "^[A-Z_]+$"))
    `;
    const calls = extractPredicateCalls(querySource);
    expect(calls).toEqual([
      { operator: "eq?", args: ["@constant", '"(#lua-match? not-a-predicate)"'] },
      { operator: "match?", args: ["@constant", '"^[A-Z_]+$"'] },
    ]);
  });

  test("applyQueryReplacements fails when a replacement pattern is missing", () => {
    expect(() =>
      applyQueryReplacements(
        "(identifier) @variable\n",
        {
          source: "upstream",
          repo: "https://github.com/example/repo",
          commit: "0000000000000000000000000000000000000000",
          refDescription: "main",
          path: "queries/highlights.scm",
          license: "MIT",
          licenseFile: "LICENSE",
          bundledLicensePath: "LICENSES/example__repo.LICENSE",
          replacements: [
            {
              from: "(nonexistent_pattern)",
              to: "",
              reason: "test missing replacement",
            },
          ],
        },
        "example",
      ),
    ).toThrow(/Query replacement pattern not found/);
  });
});

describe("web-tree-sitter build-output integration checks (requires PURR_GRAMMARS_BUILD_DIR)", () => {
  test.skipIf(!BUILD_DIR)(
    "validates supported predicates and rejects unsupported predicates against built json.wasm",
    async () => {
      await initParser();
      const jsonWasmPath = join(BUILD_DIR!, "json", "json.wasm");
      const jsonLang = await Language.load(readFileSync(jsonWasmPath));

      const validQuery = `
        ((string) @string
         (#eq? @string "\\"a\\"")
         (#not-eq? @string "\\"b\\"")
         (#any-eq? @string "\\"a\\"")
         (#any-not-eq? @string "\\"b\\"")
         (#match? @string "^\\"")
         (#not-match? @string "^x")
         (#any-match? @string "^\\"")
         (#any-not-match? @string "^x")
         (#any-of? @string "\\"a\\"" "\\"c\\"")
         (#not-any-of? @string "\\"x\\"" "\\"y\\"")
         (#set! role "literal")
         (#set! combined))
      `;
      const q = validateQueryAndPredicates(jsonLang, validQuery, "test/valid.scm");
      expect(q.captureNames).toContain("string");
      expect(SUPPORTED_PREDICATE_OPERATORS.size).toBe(11);
      q.delete();

      for (const badPred of [
        '((string) @string (#lua-match? @string "^a"))',
        '((string) @string (#not-lua-match? @string "^a"))',
        "((string) @string (#has-ancestor? @string object))",
        "((string) @string (#not-has-ancestor? @string object))",
        "((string) @string (#has-parent? @string pair))",
        "((string) @string (#not-has-parent? @string pair))",
        '((string) @string (#contains? @string "foo"))',
        "((string) @string (#is? local))",
        "((string) @string (#is-not? local))",
        "((string) @string (#offset! @string 0 1 0 -1))",
      ]) {
        expect(() => validateQueryAndPredicates(jsonLang, badPred, "test/bad-pred.scm")).toThrow(
          /Unsupported predicate #/,
        );
      }

      expect(() =>
        validateQueryAndPredicates(
          jsonLang,
          '((string) @string (#set! @string conceal ""))',
          "test/three-arg-set.scm",
        ),
      ).toThrow(/Unsupported #set! directive/);

      expect(() =>
        validateQueryAndPredicates(
          jsonLang,
          "(nonexistent_node_type_xyz) @keyword",
          "test/bad-node.scm",
        ),
      ).toThrow(/Query compilation failed/);
    },
  );

  test.skipIf(!BUILD_DIR)(
    "shadowed console and require parameters are not captured as built-ins in JS/TS/TSX",
    async () => {
      await initParser();
      const parser = new Parser();
      try {
        for (const id of ["javascript", "typescript", "tsx"]) {
          const lang = await Language.load(readFileSync(join(BUILD_DIR!, id, `${id}.wasm`)));
          const query = new Query(
            lang,
            readFileSync(join(BUILD_DIR!, id, "highlights.scm"), "utf8"),
          );
          try {
            parser.setLanguage(lang);
            const tree = parser.parse("function f(console, require) { console.log(require); }\n");
            expect(tree).not.toBeNull();
            expect(tree!.rootNode.hasError).toBe(false);
            const captures = query.captures(tree!.rootNode);
            const builtinCaptures = captures.filter(
              (c) =>
                (c.node.text === "console" || c.node.text === "require") &&
                (c.name === "variable.builtin" || c.name === "function.builtin"),
            );
            expect(builtinCaptures).toEqual([]);
            tree!.delete();
          } finally {
            query.delete();
          }
        }
      } finally {
        parser.delete();
      }
    },
  );

  test.skipIf(!BUILD_DIR)(
    "verifyGrammars fails on missing licence, invalid .wasm, or any unlisted file",
    async () => {
      const tmpOut = mkdtempSync(join(tmpdir(), "purr-grammars-verify-test-"));
      const writeSums = () => {
        const files = listRelativeFiles(tmpOut).filter((f) => f !== "SHA256SUMS");
        const lines = files.map((f) => `${sha256Hex(readFileSync(join(tmpOut, f)))}  ${f}`);
        writeFileSync(join(tmpOut, "SHA256SUMS"), `${lines.join("\n")}\n`, "utf8");
      };

      try {
        mkdirSync(join(tmpOut, "typescript"), { recursive: true });
        mkdirSync(join(tmpOut, "LICENSES"), { recursive: true });
        cpSync(join(BUILD_DIR!, "typescript"), join(tmpOut, "typescript"), { recursive: true });
        cpSync(join(BUILD_DIR!, "manifest.json"), join(tmpOut, "manifest.json"));
        cpSync(join(BUILD_DIR!, "build-inputs.json"), join(tmpOut, "build-inputs.json"));
        cpSync(
          join(BUILD_DIR!, "LICENSES", "tree-sitter__tree-sitter-typescript.LICENSE"),
          join(tmpOut, "LICENSES", "tree-sitter__tree-sitter-typescript.LICENSE"),
        );
        writeSums();

        await expectAsyncThrow(
          () => verifyGrammars(tmpOut, { only: new Set(["typescript"]), quiet: true }),
          /Missing expected file in output directory: LICENSES\/tree-sitter__tree-sitter-javascript\.LICENSE/,
        );

        cpSync(
          join(BUILD_DIR!, "LICENSES", "tree-sitter__tree-sitter-javascript.LICENSE"),
          join(tmpOut, "LICENSES", "tree-sitter__tree-sitter-javascript.LICENSE"),
        );
        writeSums();
        const ok = await verifyGrammars(tmpOut, { only: new Set(["typescript"]), quiet: true });
        expect(ok.verifiedCount).toBe(1);

        // Adding an unlisted file in a grammar directory must fail verification
        const probePath = join(tmpOut, "typescript", "unlisted-review-probe.txt");
        writeFileSync(probePath, "unlisted file\n", "utf8");
        await expectAsyncThrow(
          () => verifyGrammars(tmpOut, { only: new Set(["typescript"]), quiet: true }),
          /Unexpected file in output directory: typescript\/unlisted-review-probe\.txt/,
        );
        rmSync(probePath);

        // Corrupting typescript.wasm (even with updated SHA256SUMS and manifest) must fail grammar load
        const badWasm = "not-a-wasm-binary";
        writeFileSync(join(tmpOut, "typescript", "typescript.wasm"), badWasm, "utf8");
        const outManifest = parseManifestJson(readFileSync(join(tmpOut, "manifest.json"), "utf8"));
        outManifest.grammars["typescript"]!.outputs!.wasm.sha256 = sha256Hex(badWasm);
        writeFileSync(
          join(tmpOut, "manifest.json"),
          `${JSON.stringify(outManifest, null, 2)}\n`,
          "utf8",
        );
        writeSums();
        await expectAsyncThrow(
          () => verifyGrammars(tmpOut, { only: new Set(["typescript"]), quiet: true }),
          /Failed to load grammar typescript\/typescript\.wasm/,
        );
      } finally {
        rmSync(tmpOut, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(!BUILD_DIR)(
    "runs a real --only json partial build into a temporary directory and verifies it",
    async () => {
      const tmpOut = mkdtempSync(join(tmpdir(), "purr-grammars-only-json-"));
      try {
        const buildProc = Bun.spawnSync(
          [process.execPath, join(HERE, "build.ts"), "--only", "json", "--out", tmpOut],
          { stdout: "pipe", stderr: "pipe" },
        );
        if (buildProc.exitCode !== 0) {
          throw new Error(
            `--only json build failed: ${buildProc.stdout.toString()}\n${buildProc.stderr.toString()}`,
          );
        }
        const summary = await verifyGrammars(tmpOut, { only: new Set(["json"]), quiet: true });
        expect(summary.verifiedCount).toBe(1);

        const verifyProc = Bun.spawnSync(
          [process.execPath, join(HERE, "verify.ts"), tmpOut, "--only", "json"],
          { stdout: "pipe", stderr: "pipe" },
        );
        expect(verifyProc.exitCode).toBe(0);
      } finally {
        rmSync(tmpOut, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
