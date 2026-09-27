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
  "web/src/styles/base.css:981",
  "web/src/styles/content.css:176",
  "web/src/styles/controls.css:78",
  "web/src/styles/controls.css:140",
  "web/src/styles/diff.css:531",
  "web/src/styles/diff.css:542",
  "web/src/styles/diff.css:642",
  "web/src/styles/dock.css:34",
  "web/src/styles/search.css:359",
  "web/src/styles/search.css:370",
  "web/src/styles/sidebar.css:449",
]);

// Current allowlisted token-matching px violations in legacy stylesheets (file:line)
const LEGACY_PX_ALLOWLIST = new Set([
  "web/src/styles/base.css:175",
  "web/src/styles/base.css:413",
  "web/src/styles/base.css:446",
  "web/src/styles/base.css:453",
  "web/src/styles/base.css:476",
  "web/src/styles/base.css:498",
  "web/src/styles/base.css:503",
  "web/src/styles/base.css:531",
  "web/src/styles/base.css:587",
  "web/src/styles/base.css:600",
  "web/src/styles/base.css:698",
  "web/src/styles/base.css:708",
  "web/src/styles/base.css:731",
  "web/src/styles/base.css:741",
  "web/src/styles/base.css:754",
  "web/src/styles/base.css:761",
  "web/src/styles/base.css:791",
  "web/src/styles/base.css:810",
  "web/src/styles/base.css:814",
  "web/src/styles/base.css:821",
  "web/src/styles/base.css:841",
  "web/src/styles/base.css:876",
  "web/src/styles/base.css:899",
  "web/src/styles/base.css:960",
  "web/src/styles/base.css:970",
  "web/src/styles/base.css:979",
  "web/src/styles/base.css:1090",
  "web/src/styles/base.css:1112",
  "web/src/styles/base.css:1141",
  "web/src/styles/base.css:1208",
  "web/src/styles/base.css:1237",
  "web/src/styles/base.css:1266",
  "web/src/styles/base.css:1295",
  "web/src/styles/base.css:1296",
  "web/src/styles/base.css:1309",
  "web/src/styles/base.css:1322",
  "web/src/styles/base.css:1390",
  "web/src/styles/base.css:1629",
  "web/src/styles/base.css:1655",
  "web/src/styles/content.css:20",
  "web/src/styles/content.css:52",
  "web/src/styles/content.css:79",
  "web/src/styles/content.css:107",
  "web/src/styles/content.css:157",
  "web/src/styles/content.css:160",
  "web/src/styles/content.css:225",
  "web/src/styles/content.css:320",
  "web/src/styles/content.css:377",
  "web/src/styles/content.css:404",
  "web/src/styles/content.css:422",
  "web/src/styles/controls.css:5",
  "web/src/styles/controls.css:141",
  "web/src/styles/controls.css:157",
  "web/src/styles/conversation.css:75",
  "web/src/styles/conversation.css:94",
  "web/src/styles/conversation.css:122",
  "web/src/styles/conversation.css:147",
  "web/src/styles/conversation.css:177",
  "web/src/styles/conversation.css:205",
  "web/src/styles/conversation.css:228",
  "web/src/styles/conversation.css:245",
  "web/src/styles/conversation.css:251",
  "web/src/styles/conversation.css:275",
  "web/src/styles/conversation.css:277",
  "web/src/styles/conversation.css:288",
  "web/src/styles/conversation.css:320",
  "web/src/styles/conversation.css:402",
  "web/src/styles/conversation.css:459",
  "web/src/styles/conversation.css:466",
  "web/src/styles/conversation.css:502",
  "web/src/styles/diff.css:13",
  "web/src/styles/diff.css:26",
  "web/src/styles/diff.css:49",
  "web/src/styles/diff.css:158",
  "web/src/styles/diff.css:240",
  "web/src/styles/diff.css:390",
  "web/src/styles/diff.css:415",
  "web/src/styles/diff.css:453",
  "web/src/styles/diff.css:472",
  "web/src/styles/diff.css:487",
  "web/src/styles/diff.css:527",
  "web/src/styles/diff.css:538",
  "web/src/styles/diff.css:553",
  "web/src/styles/diff.css:565",
  "web/src/styles/diff.css:622",
  "web/src/styles/diff.css:630",
  "web/src/styles/diff.css:649",
  "web/src/styles/diff.css:673",
  "web/src/styles/diff.css:682",
  "web/src/styles/diff.css:701",
  "web/src/styles/diff.css:709",
  "web/src/styles/diff.css:713",
  "web/src/styles/diff.css:718",
  "web/src/styles/diff.css:725",
  "web/src/styles/diff.css:736",
  "web/src/styles/diff.css:743",
  "web/src/styles/diff.css:751",
  "web/src/styles/diff.css:767",
  "web/src/styles/diff.css:784",
  "web/src/styles/diff.css:785",
  "web/src/styles/diff.css:808",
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
  "web/src/styles/merge.css:141",
  "web/src/styles/merge.css:157",
  "web/src/styles/merge.css:165",
  "web/src/styles/notes.css:18",
  "web/src/styles/notes.css:35",
  "web/src/styles/notes.css:47",
  "web/src/styles/notes.css:76",
  "web/src/styles/notes.css:90",
  "web/src/styles/notes.css:103",
  "web/src/styles/notes.css:134",
  "web/src/styles/notes.css:140",
  "web/src/styles/notes.css:152",
  "web/src/styles/search.css:19",
  "web/src/styles/search.css:37",
  "web/src/styles/search.css:62",
  "web/src/styles/search.css:86",
  "web/src/styles/search.css:97",
  "web/src/styles/search.css:102",
  "web/src/styles/search.css:117",
  "web/src/styles/search.css:131",
  "web/src/styles/search.css:136",
  "web/src/styles/search.css:186",
  "web/src/styles/search.css:214",
  "web/src/styles/search.css:285",
  "web/src/styles/search.css:309",
  "web/src/styles/search.css:341",
  "web/src/styles/search.css:348",
  "web/src/styles/search.css:369",
  "web/src/styles/sidebar.css:52",
  "web/src/styles/sidebar.css:252",
  "web/src/styles/sidebar.css:295",
  "web/src/styles/sidebar.css:349",
  "web/src/styles/sidebar.css:417",
  "web/src/styles/sidebar.css:421",
  "web/src/styles/sidebar.css:467",
  "web/src/styles/sidebar.css:495",
  "web/src/styles/sidebar.css:510",
  "web/src/styles/sidebar.css:514",
  "web/src/styles/sidebar.css:524",
  "web/src/styles/sidebar.css:561",
  "web/src/styles/sidebar.css:599",
  "web/src/styles/sidebar.css:608",
  "web/src/styles/sidebar.css:656",
  "web/src/styles/sidebar.css:674",
  "web/src/styles/toolbar.css:103",
  "web/src/styles/toolbar.css:293",
  "web/src/styles/toolbar.css:322",
  "web/src/styles/toolbar.css:374",
]);

// Current allowlisted runtime class queries in non-test TS/TSX
const CLASS_QUERY_ALLOWLIST = new Set([
  "web/src/App.tsx:1032",
  "web/src/App.tsx:1034",
  "web/src/components/DiffPane.tsx:3452",
  "web/src/components/FolderDiff.tsx:369",
  "web/src/components/FolderDiff.tsx:543",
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

describe("style discipline and token enforcement (RFC §7)", () => {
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

    const pattern =
      /(querySelector(All)?|closest|matches)(?:<[^>]+>)?\(\s*(NESTED_POPUP_SELECTOR|["'`]\.)/g;
    const detectedQueries = new Set<string>();

    for (const file of nonTestTsFiles) {
      const rel = relative(".", file);
      const content = readFileSync(file, "utf-8");
      const lines = content.split("\n");

      lines.forEach((line, index) => {
        if (pattern.test(line)) {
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
