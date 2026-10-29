import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

const EXPECTED_MESSAGE =
  "Long-lived maps of derived data go through createCache (src/cache.ts); see docs/superpowers/specs/2026-10-20-cache-discipline-design.md §4.3. If this is not a cache, disable inline with a category: constant:, registry:, controller: or index:.";

const scanDir = (dir: string): string[] => {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      files.push(...scanDir(full));
    } else if (entry.endsWith(".ts") || entry.endsWith(".js") || entry.endsWith(".mjs")) {
      files.push(full);
    }
  }
  return files;
};

void test("purr/no-adhoc-state reports every long-lived map shape and ignores locals and nested callbacks", (t: TestContext) => {
  const tmp = tmpDir(t, "purr-lint-adhoc-");

  const oxlintBin = resolve("node_modules/.bin/oxlint");
  const pluginPath = resolve("lint/purr-plugin.mjs");
  const configPath = join(tmp, ".oxlintrc.json");
  const filePath = join(tmp, "fixture.ts");

  writeFileSync(
    configPath,
    JSON.stringify({
      categories: { correctness: "off", suspicious: "off" },
      jsPlugins: [pluginPath],
      rules: { "purr/no-adhoc-state": "error" },
    }),
  );

  const fixtureContent = `
// 1. module const
const modConst = new Map();

// 2. module let
let modLet = new Set();

// 3. class field
class A {
  field = new Map();
}

// 4. constructor this.*
class B {
  constructor() {
    this.store = new Set();
  }
}

// 5. function createX
function createX() {
  const m = new Map();
}

// 6. const createX = () => {…}
const createArrow = () => {
  const s = new Set();
};

// 7. method makeY() {…}
class C {
  makeY() {
    const wm = new WeakMap();
  }
}

// 8. new Map() as Map<string, number>
const typed = new Map() as Map<string, number>;

// No report: function-local to ordinary function
function ordinary() {
  const local = new Map();
}

// No report: module var (rule applies to const/let only)
var modVar = new Map();

// No report: export default expression
export default new Map();

// No report: nested callback inside createX
function createWithCallback() {
  const cb = () => {
    const nested = new Map();
  };
  [1, 2].forEach(() => {
    const iter = new Set();
  });
}
`;

  writeFileSync(filePath, fixtureContent);

  interface Diagnostic {
    message: string;
    code: string;
    labels?: { span: { line: number } }[];
  }

  let diagnostics: Diagnostic[] = [];
  try {
    execFileSync(oxlintBin, ["-c", configPath, "-f", "json", filePath], { encoding: "utf8" });
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "stdout" in error) {
      const stdout = String(error.stdout);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const data = JSON.parse(stdout) as { diagnostics?: Diagnostic[] };
      diagnostics = data.diagnostics || [];
    }
  }

  assert.equal(diagnostics.length, 8, "exactly 8 shapes must be reported");

  for (const d of diagnostics) {
    assert.equal(d.code, "purr(no-adhoc-state)", "rule code must match purr(no-adhoc-state)");
    assert.equal(d.message, EXPECTED_MESSAGE, "message must match exact §4.3 contract");
  }

  const reportedLines = diagnostics.map((d) => d.labels?.[0]?.span?.line);
  // Lines: 3 (const), 6 (let), 10 (field), 16 (this.*), 22 (function createX), 27 (arrow createX), 33 (method makeY), 38 (as assertion)
  assert.deepEqual(
    reportedLines,
    [3, 6, 10, 16, 22, 27, 33, 38],
    "reported lines must match the 8 ad hoc state shapes exactly",
  );
});

void test("directive scan: every purr/no-adhoc-state disable directive has a category reason", () => {
  const srcDir = resolve("src");
  const ALLOWED_CATEGORIES = /^(constant|registry|controller|index):/;

  const allFiles = scanDir(srcDir);
  const violations: { file: string; line: number; directive: string; reason: string }[] = [];

  for (const file of allFiles) {
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!line.includes("purr/no-adhoc-state")) continue;
      // Matches both // oxlint-disable* purr/no-adhoc-state and /* oxlint-disable* purr/no-adhoc-state */
      const dashDash = line.indexOf("--");
      const reason =
        dashDash !== -1
          ? line
              .slice(dashDash + 2)
              .replace(/\*\/$/, "")
              .trim()
          : "";
      if (!ALLOWED_CATEGORIES.test(reason)) {
        violations.push({
          file: file.replace(srcDir + "/", "src/"),
          line: i + 1,
          directive: line.trim(),
          reason,
        });
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `All purr/no-adhoc-state disable reasons must start with constant:, registry:, controller:, or index:. Found invalid:\n${JSON.stringify(violations, null, 2)}`,
  );
});
