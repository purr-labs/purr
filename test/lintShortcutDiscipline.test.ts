import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

interface Diagnostic {
  message: string;
  code: string;
  filename?: string;
}

void test("purr/shortcut-discipline lint rule with real repository config", (t: TestContext) => {
  const tmp = tmpDir(t, "purr-lint-shortcuts-");

  const parsedConfig: unknown = JSON.parse(readFileSync(resolve(".oxlintrc.json"), "utf8"));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const rawConfig = parsedConfig as {
    overrides: { files: string[]; rules: Record<string, unknown> }[];
  };
  const webOverride = rawConfig.overrides.find((o) => o.files.includes("web/src/**"));
  assert.ok(webOverride, "web/src/** override must exist");
  assert.equal(webOverride.rules["purr/shortcut-discipline"], "error");

  const oxlintBin = resolve("node_modules/.bin/oxlint");
  const configPath = join(tmp, ".oxlintrc.json");
  copyFileSync(resolve(".oxlintrc.json"), configPath);
  symlinkSync(resolve("lint"), join(tmp, "lint"));

  mkdirSync(join(tmp, "web/src/components"), { recursive: true });
  mkdirSync(join(tmp, "web/src/lib"), { recursive: true });

  // Violations: raw document/window/body keydown listeners, hardcoded shortcut hints, raw <Kbd> text, ad-hoc Undo toast actions, and direct localStorage calls
  writeFileSync(
    join(tmp, "web/src/components/BadShortcuts.tsx"),
    `export function BadShortcuts() {
  document.addEventListener("keydown", () => {});
  window.addEventListener("keydown", () => {});
  document.body.addEventListener("keydown", () => {});
  const stale = "Re-fetch the PR (R)";
  const chord = "Open a pull request (⌘K)";
  const pcChord = "Open a pull request (Ctrl+K)";
  const opt = "Match case (on) — ⌥C";
  const kbdEl = <Kbd>⌘K</Kbd>;
  const adhocUndo = { label: "Undo", run: () => {} };
  const lsGet = localStorage.getItem("purr.hintDismissed");
  window.localStorage.setItem("purr.guideSeen", "1");
  globalThis.localStorage.removeItem("purr.seenReleases");
  return { stale, chord, pcChord, opt, kbdEl, adhocUndo, lsGet };
}
`,
  );

  // Allowed: canonical infrastructure files and non-shortcut English parentheticals
  writeFileSync(
    join(tmp, "web/src/lib/shortcuts.ts"),
    `export function install(fn: (e: KeyboardEvent) => void): void {
  document.addEventListener("keydown", fn);
}
`,
  );

  writeFileSync(
    join(tmp, "web/src/lib/undoStack.ts"),
    `export const makeUndoToastAction = (run: () => void) => ({ label: "Undo", run });
`,
  );

  writeFileSync(
    join(tmp, "web/src/lib/prepaintMirror.ts"),
    `export const readMirror = (key: string) => localStorage.getItem(key);
export const writeMirror = (key: string, val: string) => localStorage.setItem(key, val);
`,
  );

  writeFileSync(
    join(tmp, "web/src/lib/uiState.ts"),
    `export const readLegacy = (key: string) => localStorage.getItem(key);
`,
  );

  writeFileSync(
    join(tmp, "web/src/components/CleanTooltips.tsx"),
    `export function CleanTooltips() {
  const a = "Re-fetch the PR";
  const b = "Pinned snapshot (immune to PR scope changes)";
  const c = "Show changes since abc1234 to HEAD — ⌘-click splits";
  const d = "Filter files (regex)";
  return { a, b, c, d };
}
`,
  );

  const filesToLint = [
    "web/src/components/BadShortcuts.tsx",
    "web/src/lib/shortcuts.ts",
    "web/src/lib/undoStack.ts",
    "web/src/lib/prepaintMirror.ts",
    "web/src/lib/uiState.ts",
    "web/src/components/CleanTooltips.tsx",
  ];

  let diagnostics: Diagnostic[] = [];
  try {
    execFileSync(oxlintBin, ["-c", configPath, "-f", "json", ...filesToLint], {
      cwd: tmp,
      env: { ...process.env, NODE_PATH: resolve("node_modules") },
      encoding: "utf8",
    });
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "stdout" in error) {
      const stdout = String(error.stdout);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const data = JSON.parse(stdout) as { diagnostics?: Diagnostic[] };
      diagnostics = data.diagnostics || [];
    }
  }

  const shortcutDiagnostics = diagnostics.filter((d) => d.code.includes("shortcut-discipline"));
  assert.equal(
    shortcutDiagnostics.length,
    12,
    `expected 12 shortcut-discipline diagnostics on BadShortcuts.tsx, got ${JSON.stringify(shortcutDiagnostics)}`,
  );
  assert.equal(
    shortcutDiagnostics.every((d) => d.filename?.endsWith("BadShortcuts.tsx")),
    true,
  );
  assert.equal(shortcutDiagnostics.filter((d) => d.message.includes("GlobalUiState")).length, 3);
});
