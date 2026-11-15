import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync, symlinkSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

interface Diagnostic {
  message: string;
  code: string;
  filename?: string;
}

void test("purr/jump-discipline flags ad-hoc landings outside reviewNavigation.ts", (t: TestContext) => {
  const tmp = tmpDir(t, "purr-lint-jump-");
  const oxlintBin = resolve("node_modules/.bin/oxlint");
  const configPath = join(tmp, ".oxlintrc.json");
  copyFileSync(resolve(".oxlintrc.json"), configPath);
  symlinkSync(resolve("lint"), join(tmp, "lint"));

  mkdirSync(join(tmp, "web/src/components"), { recursive: true });

  const filesToLint = [
    "web/src/actions.ts",
    "web/src/components/DiffPane.tsx",
    "web/src/reviewNavigation.ts",
    "web/src/components/Some.test.tsx",
  ];

  // 1. Forbidden in actions/components: direct openBlobPanel, beginNav, flashCommitFocus,
  //    or direct/conditional/block-updater flashLine/revealRequest setState
  writeFileSync(
    join(tmp, "web/src/actions.ts"),
    `declare function openBlobPanel(path: string, rev: string): void;
declare function beginNav(kind: string): void;
declare function flashCommitFocus(side: string, line: number): void;
declare const useUi: {
  setState: (
    patch: Record<string, unknown> | ((s: Record<string, unknown>) => Record<string, unknown>),
  ) => void;
};
export function adhocBlob(): void {
  openBlobPanel("a.ts", "HEAD");
}
export function adhocTx(): void {
  beginNav("jump");
}
export function adhocCommitFlash(): void {
  flashCommitFocus("RIGHT", 1);
}
export function adhocFlash(): void {
  useUi.setState({ flashLine: "RIGHT:1" });
}
export function adhocConditionalFlash(cond: boolean): void {
  useUi.setState((s) => (cond ? { flashLine: "RIGHT:2" } : s));
}
export function adhocBlockReveal(cond: boolean): void {
  useUi.setState((s) => {
    if (cond) return { revealRequest: null };
    return s;
  });
}
export function allowedNullClear(): void {
  useUi.setState((s) => (s.flashLine ? { flashLine: null } : s));
}
`,
  );

  // 1b. DiffPane.tsx may call flashCommitFocus, but still cannot set flashLine directly
  writeFileSync(
    join(tmp, "web/src/components/DiffPane.tsx"),
    `declare function flashCommitFocus(side: string, line: number): void;
declare const useUi: { setState: (patch: Record<string, unknown>) => void };
export function commitEffect(): void {
  flashCommitFocus("RIGHT", 5);
  useUi.setState({ flashLine: null });
}
`,
  );

  // 2. Allowed in reviewNavigation.ts (the single owner)
  writeFileSync(
    join(tmp, "web/src/reviewNavigation.ts"),
    `declare function openBlobPanel(path: string, rev: string): void;
declare function beginNav(kind: string): void;
declare const useUi: { setState: (patch: Record<string, unknown>) => void };
export function ownerLand(): void {
  beginNav("jump");
  openBlobPanel("a.ts", "HEAD");
  useUi.setState({ flashLine: "RIGHT:1", revealRequest: null });
}
`,
  );

  // 3. Allowed in *.test.tsx
  writeFileSync(
    join(tmp, "web/src/components/Some.test.tsx"),
    `declare const useUi: { setState: (patch: Record<string, unknown>) => void };
useUi.setState({ flashLine: "RIGHT:1" });
`,
  );

  let diagnostics: Diagnostic[] = [];
  try {
    // oxlint-disable-next-line no-restricted-imports, no-restricted-properties -- test invokes oxlint CLI directly, matching lintClientCacheAccess.test.ts
    execFileSync(oxlintBin, ["-c", configPath, "-f", "json", ...filesToLint], {
      cwd: tmp,
      env: { ...process.env, NODE_PATH: resolve("node_modules") },
      encoding: "utf8",
    });
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "stdout" in error) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const parsed = JSON.parse(String(error.stdout)) as { diagnostics?: Diagnostic[] };
      diagnostics = parsed.diagnostics ?? [];
    }
  }

  const jumpDiagnostics = diagnostics.filter((d) => d.code === "purr(jump-discipline)");
  assert.equal(
    jumpDiagnostics.length,
    6,
    `expected 6 diagnostics, got: ${JSON.stringify(jumpDiagnostics)}`,
  );
  for (const diag of jumpDiagnostics) {
    assert.ok(diag.filename?.includes("web/src/actions.ts"), `unexpected file: ${diag.filename}`);
  }
});
