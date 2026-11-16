import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const currentFilePath = fileURLToPath(import.meta.url);
const webSrcDir = dirname(currentFilePath);

function walk(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walk(full));
    } else {
      results.push(full);
    }
  }
  return results.toSorted();
}

function stripComments(content: string): Array<{ lineNum: number; text: string }> {
  const lines = content.split("\n");
  const result: Array<{ lineNum: number; text: string }> = [];
  let inBlockComment = false;

  lines.forEach((line, index) => {
    let stripped = line.trim();
    if (inBlockComment) {
      const endIdx = stripped.indexOf("*/");
      if (endIdx !== -1) {
        stripped = stripped.slice(endIdx + 2).trim();
        inBlockComment = false;
      } else {
        return;
      }
    }
    while (stripped.includes("/*")) {
      const startIdx = stripped.indexOf("/*");
      const endIdx = stripped.indexOf("*/", startIdx + 2);
      if (endIdx !== -1) {
        stripped = (stripped.slice(0, startIdx) + stripped.slice(endIdx + 2)).trim();
      } else {
        stripped = stripped.slice(0, startIdx).trim();
        inBlockComment = true;
        break;
      }
    }
    if (stripped.length > 0) {
      result.push({ lineNum: index + 1, text: stripped });
    }
  });

  return result;
}

const COLOR_LITERAL_REGEX = /(#[0-9a-fA-F]{3,8}\b|\brgba?\([^)]*\)|\bhsla?\([^)]*\))/;

export const CLASS_QUERY_PATTERN =
  /(querySelector(All)?|closest|matches)(?:<[^>]+>)?\(\s*(NESTED_POPUP_SELECTOR|["'`]\.|["'`][^\n"'`]*?(\[class~=|\b[a-zA-Z][a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]+))/;

describe("style discipline and token enforcement (RFC §7)", () => {
  it("flags [class~=...] and tag.class selectors in querySelector/closest/matches", () => {
    expect(CLASS_QUERY_PATTERN.test("el.querySelector('[class~=\"diff\"]')")).toBe(true);
    expect(CLASS_QUERY_PATTERN.test('row.querySelector("mark.find-current")')).toBe(true);
  });
  it("main.tsx imports only panda.css, and panda.css pins the @layer cascade order", () => {
    const mainContent = readFileSync(join(webSrcDir, "main.tsx"), "utf-8");
    const cssImports = mainContent
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("import ") && l.includes(".css"));

    expect(cssImports).toEqual(['import "./styles/panda.css";']);

    const pandaContent = readFileSync(join(webSrcDir, "styles", "panda.css"), "utf-8");
    expect(pandaContent).toContain("@layer reset, base, tokens, recipes, utilities;");

    const layerImports = pandaContent
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("@import "))
      .map((l) => {
        const match = l.match(/@import "([^"]+)"\s+layer\(([^)]+)\);/);
        if (!match || !match[1] || !match[2]) throw new Error(`Could not parse @import line: ${l}`);
        return [match[1], match[2]];
      });

    expect(layerImports).toEqual([
      ["dockview/dist/styles/dockview.css", "reset"],
      ["./reset.css", "reset"],
      ["./tokens.css", "tokens"],
      ["./families.css", "tokens"],
      ["./syntax.css", "base"],
      ["./prose.css", "base"],
      ["./dockview-theme.css", "base"],
      ["./diff-canvas.css", "base"],
    ]);
  });

  it("forbids any *.module.css files anywhere in web/src/", () => {
    const allFiles = walk(webSrcDir);
    const moduleCssFiles = allFiles.filter((f) => f.endsWith(".module.css"));
    expect(moduleCssFiles).toEqual([]);
  });

  it("tokens.css defines the missing step 0 tokens without consumers", () => {
    const tokensContent = readFileSync(join(webSrcDir, "styles", "tokens.css"), "utf-8");
    const requiredTokens = [
      "--space-1",
      "--space-2",
      "--space-3",
      "--space-4",
      "--space-5",
      "--space-6",
      "--r-control",
      "--r-card",
      "--fs-caption",
      "--shadow-card",
      "--backdrop",
      "--pill-bg",
      "--z-raised",
      "--z-sticky",
      "--z-tooltip",
      "--z-overlay",
      "--z-backdrop",
      "--z-sheet",
      "--z-popover-layer",
      "--z-hovercard",
    ];

    for (const token of requiredTokens) {
      expect(tokensContent).toContain(token);
    }
  });

  it("forbids raw color literals outside tokens.css and families.css", () => {
    const allFiles = walk(webSrcDir);
    const cssFiles = allFiles
      .filter((f) => f.endsWith(".css"))
      .filter((f) => !f.endsWith("tokens.css") && !f.endsWith("families.css"));

    const violations: string[] = [];

    for (const file of cssFiles) {
      const rel = relative(".", file);
      const content = readFileSync(file, "utf-8");
      const strippedLines = stripComments(content);

      for (const { lineNum, text } of strippedLines) {
        if (COLOR_LITERAL_REGEX.test(text)) {
          violations.push(`${rel}:${lineNum}: ${text}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("forbids raw token-matching px and z-index literals in styles/*.css outside tokens.css and families.css", () => {
    const allFiles = walk(webSrcDir);
    const cssFiles = allFiles
      .filter((f) => f.endsWith(".css"))
      .filter((f) => !f.endsWith("tokens.css") && !f.endsWith("families.css"));

    const violations: string[] = [];

    for (const file of cssFiles) {
      const rel = relative(".", file);
      const content = readFileSync(file, "utf-8");
      const strippedLines = stripComments(content);

      for (const { lineNum, text } of strippedLines) {
        let isViolation = false;
        if (/\bborder-radius:\s*([^;]+);?/.test(text)) {
          const m = text.match(/\bborder-radius:\s*([^;]+);?/);
          if (m && /\b(5|6|7|8|10)px\b/.test(m[1]!)) isViolation = true;
        }
        if (/\bfont-size:\s*([^;]+);?/.test(text)) {
          const m = text.match(/\bfont-size:\s*([^;]+);?/);
          if (m && /\b(11|12|13)px\b/.test(m[1]!)) isViolation = true;
        }
        if (/\bz-index:\s*([^;]+);?/.test(text)) {
          const m = text.match(/\bz-index:\s*([^;]+);?/);
          if (m && /\b(10|20|30|40|50|51|60|1000)\b/.test(m[1]!)) isViolation = true;
        }

        if (isViolation) {
          violations.push(`${rel}:${lineNum}: ${text}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("forbids runtime class-string DOM queries in non-test TS/TSX", () => {
    const allFiles = walk(webSrcDir);
    const nonTestTsFiles = allFiles
      .filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"))
      .filter((f) => !f.includes(".test.") && !f.includes("/test/"));

    const violations: string[] = [];

    for (const file of nonTestTsFiles) {
      const rel = relative(".", file);
      const content = readFileSync(file, "utf-8");
      const lines = content.split("\n");

      lines.forEach((line, index) => {
        if (CLASS_QUERY_PATTERN.test(line)) {
          violations.push(`${rel}:${index + 1}: ${line.trim()}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it("ui/ primitives import boundary: only react, @base-ui/react, lucide-react, styled-system/*, ../lib/*", () => {
    const allFiles = walk(webSrcDir);
    const uiFiles = allFiles
      .filter((f) => f.includes("/ui/") && !f.endsWith("/ui/Gallery.tsx"))
      .filter((f) => (f.endsWith(".ts") || f.endsWith(".tsx")) && !f.includes(".test."));

    const forbiddenImports = ["store.ts", "actions.ts", "queries.ts"];

    for (const file of uiFiles) {
      const content = readFileSync(file, "utf-8");
      const lines = content.split("\n");

      for (const forbidden of forbiddenImports) {
        expect(
          content.includes(forbidden),
          `Forbidden import of ${forbidden} in ${relative(".", file)}`,
        ).toBe(false);
      }

      for (const line of lines) {
        const match = line.match(/^\s*import\s+.*from\s+["']([^"']+)["']/);
        if (match && match[1]) {
          const specifier = match[1];
          const isAllowed =
            specifier === "react" ||
            specifier === "react-dom" ||
            specifier.startsWith("@base-ui/react") ||
            specifier === "lucide-react" ||
            specifier.startsWith("styled-system/") ||
            specifier.startsWith("../lib/") ||
            specifier.startsWith("../../lib/") ||
            specifier.startsWith("./") ||
            specifier.startsWith("../");
          expect(
            isAllowed,
            `Import '${specifier}' in ${relative(".", file)} violates ui/ boundary rule`,
          ).toBe(true);
        }
      }
    }
  });

  it(":global selector rule: forbidden outside allowlisted files", () => {
    const allFiles = walk(webSrcDir);
    const cssFiles = allFiles.filter((f) => f.endsWith(".css"));

    const allowedGlobalFiles = new Set([
      "web/src/styles/tokens.css",
      "web/src/styles/families.css",
      "web/src/styles/reset.css",
      "web/src/styles/syntax.css",
      "web/src/styles/prose.css",
      "web/src/styles/dockview-theme.css",
      "web/src/styles/diff-canvas.css",
      "web/src/styles/panda.css",
    ]);

    for (const file of cssFiles) {
      const rel = relative(".", file);
      expect(allowedGlobalFiles.has(rel), `Unexpected CSS file ${rel}`).toBe(true);
      if (!allowedGlobalFiles.has(rel)) {
        const content = readFileSync(file, "utf-8");
        expect(content.includes(":global"), `:global found in unauthorized file ${rel}`).toBe(
          false,
        );
      }
    }
  });

  it("forbids cross-file imports of local cva()/sva() recipes between non-test modules", () => {
    // `@pandacss/vite` `transform: true` evaluates local `cva`/`sva` recipes per-file;
    // importing a local `cva`/`sva` across module boundaries causes partial static
    // evaluation to drop dynamic caller variants silently. Shared multi-component
    // recipes must either be config recipes (`defineRecipe` in `panda.config.ts`,
    // imported from `styled-system/recipes`) or plain `css()` classes keyed off `data-*`.
    const allFiles = walk(webSrcDir);
    const nonTestFiles = allFiles
      .filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"))
      .filter((f) => !f.includes(".test.") && !f.includes("/test/"));

    const exportedLocalRecipes = new Map<string, Set<string>>();
    for (const file of nonTestFiles) {
      const content = readFileSync(file, "utf-8");
      for (const match of content.matchAll(
        /export\s+const\s+([A-Za-z0-9_]+)\s*=\s*(?:cva|sva)\s*\(/g,
      )) {
        const name = match[1]!;
        let set = exportedLocalRecipes.get(file);
        if (!set) {
          set = new Set();
          exportedLocalRecipes.set(file, set);
        }
        set.add(name);
      }
    }

    const violations: string[] = [];
    for (const file of nonTestFiles) {
      const content = readFileSync(file, "utf-8");
      for (const match of content.matchAll(/import\s*\{([^}]+)\}\s*from\s*["'](\.[^"']+)["']/g)) {
        const importedNames = match[1]!
          .split(",")
          .map((part) =>
            part
              .trim()
              .replace(/^type\s+/, "")
              .split(/\s+as\s+/)[0]!
              .trim(),
          )
          .filter(Boolean);
        const specifier = match[2]!;
        const resolvedTarget = join(dirname(file), specifier);
        const exported = exportedLocalRecipes.get(resolvedTarget);
        if (!exported) continue;
        for (const imported of importedNames) {
          if (exported.has(imported)) {
            violations.push(
              `${relative(".", file)} imports local cva/sva '${imported}' from ${specifier}`,
            );
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
