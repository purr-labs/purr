import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { build } from "vite";
import { PandaScratch, Scratch } from "./Scratch.tsx";

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "../../..");
const webSrcRoot = resolve(testDir, "..");

function walkNonTestSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkNonTestSourceFiles(full));
    else if (/\.(ts|tsx)$/.test(ent.name) && !ent.name.includes(".test.")) out.push(full);
  }
  return out.toSorted();
}

/**
 * True when an object-literal argument body passed to a recipe function contains
 * any runtime expression (shorthand variable `{ selected }`, identifier value
 * `{ selected: isSelected }`, ternary, comparison, member access, etc.) rather
 * than exclusively static string/boolean/number literals.
 */
function hasDynamicVariantArg(rawArgs: string): boolean {
  const trimmed = rawArgs.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return trimmed.length > 0;
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return false;
  // Strip quoted string literals first so colons/commas inside strings don't split properties.
  const scrubbed = inner.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  for (const prop of scrubbed.split(",")) {
    const part = prop.trim();
    if (!part) continue;
    const colon = part.indexOf(":");
    if (colon === -1) {
      // Shorthand property `{ active }` or spread `{ ...variants }` -> dynamic
      return true;
    }
    const val = part.slice(colon + 1).trim();
    if (!/^(true|false|""|\d+(\.\d+)?)$/.test(val)) {
      return true;
    }
  }
  return false;
}

describe("Panda CSS zero-runtime Vite production transform", () => {
  it("renders PandaScratch and Scratch with static atomic/recipe classes", () => {
    render(
      <>
        <Scratch>hello</Scratch>
        <PandaScratch>save</PandaScratch>
      </>,
    );
    const box = screen.getByTestId("scratch-box");
    expect(box.className).toContain("d_flex");

    const btn = screen.getByTestId("panda-btn");
    expect(btn.className).toContain("ui-btn--variant_primary");
    expect(btn.className).toContain("ui-btn--size_sm");
  });

  it("rewrites Panda CSS primitives into static class strings in Vite production build", async () => {
    const res = await build({
      configFile: "./web/vite.config.ts",
      build: {
        write: false,
        lib: {
          entry: "./src/test/Scratch.tsx",
          formats: ["es"],
        },
      },
    });

    const buildResult = Array.isArray(res) ? res[0] : res;
    if (!buildResult || !("output" in buildResult)) {
      throw new Error("Expected build output with chunks");
    }

    const jsChunk = buildResult.output.find(
      (f): f is typeof f & { code: string } => f.fileName.endsWith(".js") && "code" in f,
    );

    expect(jsChunk).toBeDefined();
    if (jsChunk && "code" in jsChunk) {
      expect(jsChunk.code).toContain("d_flex");
      expect(jsChunk.code).toContain("ui-btn--variant_primary");
      expect(jsChunk.code).toContain("ui-btn--size_sm");
      expect(jsChunk.code).toContain("gap_3");
    }
  });

  it("runs Panda's production source transformer cleanly across all web/src files without dropping dynamic recipe variants", async () => {
    const req = createRequire(import.meta.url);
    const reqVite = createRequire(req.resolve("@pandacss/vite"));
    const compilerMod: unknown = reqVite("@pandacss/compiler");
    const transformerMod: unknown = reqVite("@pandacss/transformer");
    if (
      typeof compilerMod !== "object" ||
      compilerMod === null ||
      !("createNodeDriver" in compilerMod) ||
      typeof compilerMod.createNodeDriver !== "function" ||
      typeof transformerMod !== "object" ||
      transformerMod === null ||
      !("createSourceTransformer" in transformerMod) ||
      typeof transformerMod.createSourceTransformer !== "function"
    ) {
      throw new Error("Expected @pandacss/compiler and @pandacss/transformer exports");
    }

    const driverRaw: unknown = await Reflect.apply(compilerMod.createNodeDriver, undefined, [
      { cwd: repoRoot, configPath: resolve(repoRoot, "panda.config.ts") },
    ]);
    if (
      typeof driverRaw !== "object" ||
      driverRaw === null ||
      !("parseFiles" in driverRaw) ||
      typeof driverRaw.parseFiles !== "function" ||
      !("compiler" in driverRaw)
    ) {
      throw new Error("Expected Panda NodeDriver instance");
    }
    Reflect.apply(driverRaw.parseFiles, driverRaw, []);

    const transformerRaw: unknown = Reflect.apply(
      transformerMod.createSourceTransformer,
      undefined,
      [driverRaw.compiler],
    );
    if (
      typeof transformerRaw !== "object" ||
      transformerRaw === null ||
      !("transformSource" in transformerRaw) ||
      typeof transformerRaw.transformSource !== "function"
    ) {
      throw new Error("Expected Panda SourceTransformer instance");
    }
    const transformFn = transformerRaw.transformSource;

    const sourceFiles = walkNonTestSourceFiles(webSrcRoot);
    const localRecipeNames = new Set<string>();
    const sourcesByFile = new Map<string, string>();
    for (const file of sourceFiles) {
      const source = readFileSync(file, "utf-8");
      sourcesByFile.set(file, source);
      for (const def of source.matchAll(/\bconst\s+([A-Za-z0-9_]+)\s*=\s*(?:cva|sva)\s*\(/g)) {
        localRecipeNames.add(def[1]!);
      }
    }

    const recipeCallPattern = new RegExp(
      `\\b(${[...localRecipeNames].join("|")})\\s*\\(\\s*(\\{[\\s\\S]*?\\})\\s*\\)`,
      "g",
    );

    const diagnosticsFound: string[] = [];
    const strippedDynamicRecipes: string[] = [];

    for (const file of sourceFiles) {
      const source = sourcesByFile.get(file)!;
      const resRaw: unknown = Reflect.apply(transformFn, transformerRaw, [{ path: file, source }]);
      if (
        typeof resRaw !== "object" ||
        resRaw === null ||
        !("code" in resRaw) ||
        typeof resRaw.code !== "string" ||
        !("diagnostics" in resRaw) ||
        !Array.isArray(resRaw.diagnostics)
      ) {
        throw new Error(`Unexpected transformSource result for ${file}`);
      }
      const resCode = resRaw.code;
      const rel = relative(repoRoot, file);

      for (const diag of resRaw.diagnostics) {
        const msg =
          typeof diag === "object" &&
          diag !== null &&
          "message" in diag &&
          typeof diag.message === "string"
            ? diag.message
            : JSON.stringify(diag);
        diagnosticsFound.push(`${rel}: ${msg}`);
      }

      // Local `cva`/`sva` recipes with dynamic arguments must remain live runtime
      // calls (`fnName(...)`); if `transformSource` folds them into a static string,
      // dynamic variants were silently dropped.
      for (const match of source.matchAll(recipeCallPattern)) {
        const fnName = match[1]!;
        const rawArgs = match[2]!;
        if (!hasDynamicVariantArg(rawArgs)) continue;
        if (!resCode.includes(`${fnName}(`)) {
          strippedDynamicRecipes.push(
            `${rel}: ${fnName}(${rawArgs.replace(/\s+/g, " ")}) was statically folded, dropping dynamic variants`,
          );
        }
      }
    }

    expect(diagnosticsFound).toEqual([]);
    expect(strippedDynamicRecipes).toEqual([]);
  });
});
