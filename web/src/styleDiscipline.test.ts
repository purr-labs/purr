import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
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

// Current allowlisted color violations in legacy stylesheets (file:line)
const LEGACY_COLOR_ALLOWLIST = new Set([
  "web/src/styles/base.css:896",
  "web/src/styles/content.css:176",
  "web/src/styles/controls.css:137",
  "web/src/styles/controls.css:199",
  "web/src/styles/diff.css:581",
  "web/src/styles/diff.css:592",
  "web/src/styles/diff.css:703",
  "web/src/styles/dock.css:34",
  "web/src/styles/search.css:329",
  "web/src/styles/search.css:340",
  "web/src/styles/sidebar.css:466",
]);

// Current allowlisted token-matching px violations in legacy stylesheets (file:line)
const LEGACY_PX_ALLOWLIST = new Set([
  "web/src/styles/base.css:184",
  "web/src/styles/base.css:423",
  "web/src/styles/base.css:501",
  "web/src/styles/base.css:514",
  "web/src/styles/base.css:612",
  "web/src/styles/base.css:622",
  "web/src/styles/base.css:645",
  "web/src/styles/base.css:655",
  "web/src/styles/base.css:668",
  "web/src/styles/base.css:675",
  "web/src/styles/base.css:705",
  "web/src/styles/base.css:724",
  "web/src/styles/base.css:728",
  "web/src/styles/base.css:735",
  "web/src/styles/base.css:755",
  "web/src/styles/base.css:790",
  "web/src/styles/base.css:813",
  "web/src/styles/base.css:874",
  "web/src/styles/base.css:885",
  "web/src/styles/base.css:894",
  "web/src/styles/base.css:1005",
  "web/src/styles/base.css:1027",
  "web/src/styles/base.css:1056",
  "web/src/styles/base.css:1123",
  "web/src/styles/base.css:1152",
  "web/src/styles/base.css:1181",
  "web/src/styles/base.css:1210",
  "web/src/styles/base.css:1211",
  "web/src/styles/base.css:1224",
  "web/src/styles/base.css:1237",
  "web/src/styles/base.css:1305",
  "web/src/styles/base.css:1544",
  "web/src/styles/base.css:1570",
  "web/src/styles/content.css:20",
  "web/src/styles/content.css:52",
  "web/src/styles/content.css:79",
  "web/src/styles/content.css:107",
  "web/src/styles/content.css:157",
  "web/src/styles/content.css:160",
  "web/src/styles/content.css:225",
  "web/src/styles/content.css:348",
  "web/src/styles/content.css:405",
  "web/src/styles/content.css:432",
  "web/src/styles/content.css:450",
  "web/src/styles/controls.css:200",
  "web/src/styles/controls.css:216",
  "web/src/styles/conversation.css:76",
  "web/src/styles/conversation.css:90",
  "web/src/styles/conversation.css:118",
  "web/src/styles/conversation.css:144",
  "web/src/styles/conversation.css:174",
  "web/src/styles/conversation.css:202",
  "web/src/styles/conversation.css:225",
  "web/src/styles/conversation.css:242",
  "web/src/styles/conversation.css:248",
  "web/src/styles/conversation.css:272",
  "web/src/styles/conversation.css:274",
  "web/src/styles/conversation.css:285",
  "web/src/styles/conversation.css:314",
  "web/src/styles/conversation.css:396",
  "web/src/styles/conversation.css:453",
  "web/src/styles/conversation.css:460",
  "web/src/styles/conversation.css:496",
  "web/src/styles/diff.css:13",
  "web/src/styles/diff.css:41",
  "web/src/styles/diff.css:198",
  "web/src/styles/diff.css:280",
  "web/src/styles/diff.css:437",
  "web/src/styles/diff.css:462",
  "web/src/styles/diff.css:500",
  "web/src/styles/diff.css:522",
  "web/src/styles/diff.css:537",
  "web/src/styles/diff.css:577",
  "web/src/styles/diff.css:588",
  "web/src/styles/diff.css:606",
  "web/src/styles/diff.css:618",
  "web/src/styles/diff.css:683",
  "web/src/styles/diff.css:691",
  "web/src/styles/diff.css:710",
  "web/src/styles/diff.css:734",
  "web/src/styles/diff.css:743",
  "web/src/styles/diff.css:762",
  "web/src/styles/diff.css:770",
  "web/src/styles/diff.css:774",
  "web/src/styles/diff.css:779",
  "web/src/styles/diff.css:786",
  "web/src/styles/diff.css:797",
  "web/src/styles/diff.css:804",
  "web/src/styles/diff.css:812",
  "web/src/styles/diff.css:828",
  "web/src/styles/diff.css:845",
  "web/src/styles/diff.css:846",
  "web/src/styles/diff.css:869",
  "web/src/styles/dock.css:27",
  "web/src/styles/dock.css:47",
  "web/src/styles/dock.css:77",
  "web/src/styles/dock.css:102",
  "web/src/styles/editor.css:32",
  "web/src/styles/editor.css:41",
  "web/src/styles/inbox.css:22",
  "web/src/styles/inbox.css:37",
  "web/src/styles/inbox.css:45",
  "web/src/styles/inbox.css:90",
  "web/src/styles/inbox.css:99",
  "web/src/styles/inbox.css:131",
  "web/src/styles/inbox.css:141",
  "web/src/styles/inbox.css:160",
  "web/src/styles/inbox.css:164",
  "web/src/styles/inbox.css:210",
  "web/src/styles/inbox.css:214",
  "web/src/styles/merge.css:33",
  "web/src/styles/merge.css:37",
  "web/src/styles/merge.css:63",
  "web/src/styles/merge.css:70",
  "web/src/styles/merge.css:83",
  "web/src/styles/merge.css:93",
  "web/src/styles/merge.css:118",
  "web/src/styles/merge.css:128",
  "web/src/styles/merge.css:132",
  "web/src/styles/merge.css:156",
  "web/src/styles/merge.css:164",
  "web/src/styles/notes.css:18",
  "web/src/styles/notes.css:35",
  "web/src/styles/notes.css:47",
  "web/src/styles/notes.css:76",
  "web/src/styles/notes.css:90",
  "web/src/styles/notes.css:103",
  "web/src/styles/notes.css:139",
  "web/src/styles/notes.css:145",
  "web/src/styles/notes.css:157",
  "web/src/styles/search.css:19",
  "web/src/styles/search.css:37",
  "web/src/styles/search.css:61",
  "web/src/styles/search.css:72",
  "web/src/styles/search.css:77",
  "web/src/styles/search.css:92",
  "web/src/styles/search.css:106",
  "web/src/styles/search.css:111",
  "web/src/styles/search.css:156",
  "web/src/styles/search.css:184",
  "web/src/styles/search.css:255",
  "web/src/styles/search.css:279",
  "web/src/styles/search.css:311",
  "web/src/styles/search.css:318",
  "web/src/styles/search.css:339",
  "web/src/styles/sidebar.css:52",
  "web/src/styles/sidebar.css:269",
  "web/src/styles/sidebar.css:312",
  "web/src/styles/sidebar.css:366",
  "web/src/styles/sidebar.css:434",
  "web/src/styles/sidebar.css:438",
  "web/src/styles/sidebar.css:484",
  "web/src/styles/sidebar.css:512",
  "web/src/styles/sidebar.css:527",
  "web/src/styles/sidebar.css:531",
  "web/src/styles/sidebar.css:541",
  "web/src/styles/sidebar.css:578",
  "web/src/styles/sidebar.css:616",
  "web/src/styles/sidebar.css:625",
  "web/src/styles/sidebar.css:673",
  "web/src/styles/sidebar.css:691",
  "web/src/styles/toolbar.css:103",
  "web/src/styles/toolbar.css:293",
  "web/src/styles/toolbar.css:322",
  "web/src/styles/toolbar.css:374",
]);

// Current allowlisted runtime class queries in non-test TS/TSX
const CLASS_QUERY_ALLOWLIST = new Set([
  "web/src/App.tsx:1261",
  "web/src/App.tsx:1263",
  "web/src/components/DiffPane.tsx:4361",
  "web/src/components/FolderDiff.tsx:655",
  "web/src/components/FolderDiff.tsx:887",
]);

const STYLES_ORDER = [
  "tokens.css",
  "families.css",
  "base.css",
  "controls.css",
  "toolbar.css",
  "sidebar.css",
  "content.css",
  "dock.css",
  "diff.css",
  "inspector.css",
  "conversation.css",
  "inbox.css",
  "notes.css",
  "merge.css",
  "editor.css",
  "search.css",
  "shell.css",
] as const;

export const CLASS_QUERY_PATTERN =
  /(querySelector(All)?|closest|matches)(?:<[^>]+>)?\(\s*(NESTED_POPUP_SELECTOR|["'`]\.|["'`][^\n"'`]*?(\[class~=|\b[a-zA-Z][a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]+))/;

describe("style discipline and token enforcement (RFC §7)", () => {
  it("flags [class~=...] and tag.class selectors in querySelector/closest/matches", () => {
    expect(CLASS_QUERY_PATTERN.test("el.querySelector('[class~=\"diff\"]')")).toBe(true);
    expect(CLASS_QUERY_PATTERN.test('row.querySelector("mark.find-current")')).toBe(true);
  });
  it("main.tsx CSS import order strictly matches STYLES_ORDER", () => {
    const mainContent = readFileSync(join(webSrcDir, "main.tsx"), "utf-8");
    const importLines = mainContent
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith('import "./styles/'));

    const importedFiles = importLines.map((l) => {
      const match = l.match(/import "\.\/styles\/([^"]+)";/);
      if (!match || !match[1]) throw new Error(`Could not parse CSS import line: ${l}`);
      return match[1];
    });

    expect(importedFiles).toEqual(STYLES_ORDER);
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

  it("enforces CSS module hygiene on all *.module.css files", () => {
    const allFiles = walk(webSrcDir);
    const moduleCssFiles = allFiles.filter((f) => f.endsWith(".module.css"));

    const basenames = new Set<string>();

    for (const file of moduleCssFiles) {
      const bname = basename(file);
      // Unique basenames
      expect(basenames.has(bname), `Duplicate module.css basename: ${bname}`).toBe(false);
      basenames.add(bname);

      // Has a same-named .tsx sibling
      const tsxSibling = file.replace(/\.module\.css$/, ".tsx");
      expect(allFiles).toContain(tsxSibling);

      const content = readFileSync(file, "utf-8");
      const strippedLines = stripComments(content);

      // Brace depth inside an `@keyframes` block (0 = outside one): its
      // `from`/`to`/`50%` step selectors are not element selectors.
      let keyframesDepth = 0;
      for (const { lineNum, text } of strippedLines) {
        const opens = text.split("{").length - 1;
        const closes = text.split("}").length - 1;
        if (keyframesDepth > 0) keyframesDepth += opens - closes;
        else if (text.startsWith("@keyframes")) keyframesDepth = opens - closes;
        const inKeyframes = keyframesDepth > 0 && !text.startsWith("@keyframes");

        // No raw hex, rgb, hsl
        const colorMatch = text.match(COLOR_LITERAL_REGEX);
        expect(colorMatch, `Raw color in ${relative(".", file)}:${lineNum}: ${text}`).toBeNull();

        // No :global
        expect(
          text.includes(":global"),
          `:global forbidden in module ${relative(".", file)}:${lineNum}: ${text}`,
        ).toBe(false);

        // No bare element selector before {
        if (text.endsWith("{") && !text.startsWith("@") && !inKeyframes) {
          expect(
            text.includes("."),
            `Bare element selector without local class in ${relative(".", file)}:${lineNum}: ${text}`,
          ).toBe(true);
        }

        // No raw px for radius where tokens exist (5, 6, 7, 8, 10px)
        if (text.includes("border-radius:")) {
          expect(
            /\b(5|6|7|8|10)px\b/.test(text),
            `Raw token-match radius in ${relative(".", file)}:${lineNum}: ${text}`,
          ).toBe(false);
        }

        // No raw px for font-size where tokens exist (11, 12, 13px)
        if (text.includes("font-size:")) {
          expect(
            /\b(11|12|13)px\b/.test(text),
            `Raw token-match font-size in ${relative(".", file)}:${lineNum}: ${text}`,
          ).toBe(false);
        }

        // No raw z-index > 6 where tokens exist
        if (text.includes("z-index:")) {
          expect(
            /\b(10|20|30|40|50|51|60|1000)\b/.test(text),
            `Raw token-match z-index in ${relative(".", file)}:${lineNum}: ${text}`,
          ).toBe(false);
        }
      }
    }
  });

  it("shrinking allowlist: raw colors outside tokens.css and families.css", () => {
    const allFiles = walk(webSrcDir);
    const cssFiles = allFiles
      .filter((f) => f.endsWith(".css"))
      .filter((f) => !f.endsWith("tokens.css") && !f.endsWith("families.css"));

    const detectedViolations = new Set<string>();

    for (const file of cssFiles) {
      const rel = relative(".", file);
      const content = readFileSync(file, "utf-8");
      const strippedLines = stripComments(content);

      for (const { lineNum, text } of strippedLines) {
        if (COLOR_LITERAL_REGEX.test(text)) {
          const key = `${rel}:${lineNum}`;
          detectedViolations.add(key);
          expect(
            LEGACY_COLOR_ALLOWLIST.has(key),
            `Unallowlisted raw color in ${key}: ${text}`,
          ).toBe(true);
        }
      }
    }

    // Shrinking allowlist assertion: every allowlisted item must still exist as a violation
    for (const allowlisted of LEGACY_COLOR_ALLOWLIST) {
      expect(
        detectedViolations.has(allowlisted),
        `Allowlisted color violation in ${allowlisted} no longer exists. Prune the allowlist!`,
      ).toBe(true);
    }
  });

  it("shrinking allowlist: raw px literals outside tokens.css and families.css", () => {
    const allFiles = walk(webSrcDir);
    const cssFiles = allFiles
      .filter((f) => f.endsWith(".css"))
      .filter((f) => !f.endsWith("tokens.css") && !f.endsWith("families.css"));

    const detectedViolations = new Set<string>();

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
          const key = `${rel}:${lineNum}`;
          detectedViolations.add(key);
          expect(LEGACY_PX_ALLOWLIST.has(key), `Unallowlisted raw px in ${key}: ${text}`).toBe(
            true,
          );
        }
      }
    }

    // Shrinking allowlist assertion: every allowlisted item must still exist
    for (const allowlisted of LEGACY_PX_ALLOWLIST) {
      expect(
        detectedViolations.has(allowlisted),
        `Allowlisted px violation in ${allowlisted} no longer exists. Prune the allowlist!`,
      ).toBe(true);
    }
  });

  it("shrinking allowlist: runtime class-string DOM queries in non-test TS/TSX", () => {
    const allFiles = walk(webSrcDir);
    const nonTestTsFiles = allFiles
      .filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"))
      .filter((f) => !f.includes(".test.") && !f.includes("/test/"));

    const detectedQueries = new Set<string>();

    for (const file of nonTestTsFiles) {
      const rel = relative(".", file);
      const content = readFileSync(file, "utf-8");
      const lines = content.split("\n");

      lines.forEach((line, index) => {
        if (CLASS_QUERY_PATTERN.test(line)) {
          const key = `${rel}:${index + 1}`;
          detectedQueries.add(key);
          expect(
            CLASS_QUERY_ALLOWLIST.has(key),
            `Unallowlisted class-string DOM query in ${key}: ${line.trim()}`,
          ).toBe(true);
        }
      });
    }

    // Shrinking allowlist assertion: every allowlisted query must still exist
    for (const allowlisted of CLASS_QUERY_ALLOWLIST) {
      expect(
        detectedQueries.has(allowlisted),
        `Allowlisted class-query in ${allowlisted} no longer exists. Prune the allowlist!`,
      ).toBe(true);
    }
  });

  it("ui/ primitives import boundary: only react, @base-ui/react, lucide-react, ../lib/*", () => {
    const allFiles = walk(webSrcDir);
    const uiFiles = allFiles
      .filter((f) => f.includes("/ui/"))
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
            specifier.startsWith("../lib/") ||
            specifier.startsWith("../../lib/") ||
            specifier.startsWith("./") ||
            specifier.startsWith("../") ||
            specifier.endsWith(".module.css");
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
      "web/src/styles/base-elements.css",
      "web/src/styles/dock.css",
      "web/src/styles/shell.css",
    ]);

    for (const file of cssFiles) {
      const rel = relative(".", file);
      if (!allowedGlobalFiles.has(rel)) {
        const content = readFileSync(file, "utf-8");
        expect(content.includes(":global"), `:global found in unauthorized file ${rel}`).toBe(
          false,
        );
      }
    }
  });
});
