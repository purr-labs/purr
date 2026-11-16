import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

interface Diagnostic {
  message: string;
  code: string;
  filename?: string;
}

void test("Panda CSS oxlint rules enforce tokens, static extraction, and layout hygiene", (t: TestContext) => {
  const tmp = tmpDir(t, "purr-lint-panda-");

  const oxlintBin = resolve("node_modules/.bin/oxlint");
  const configPath = join(tmp, ".oxlintrc.json");
  copyFileSync(resolve(".oxlintrc.json"), configPath);
  copyFileSync(resolve("panda.config.ts"), join(tmp, "panda.config.ts"));
  symlinkSync(resolve("lint"), join(tmp, "lint"));
  symlinkSync(resolve("node_modules"), join(tmp, "node_modules"));

  mkdirSync(join(tmp, "web/src/components"), { recursive: true });

  writeFileSync(
    join(tmp, "web/src/components/BadStyles.tsx"),
    `import { css } from "styled-system/css";

export function BadStyles({ runtimeObj }: { runtimeObj: Record<string, string> }) {
  const dynamic = css(runtimeObj);
  const important = css({ color: "text !important" });
  const margin = css({ marginTop: "4" });
  const badToken = css({ boxShadow: "0 0 0 1px {colors.nonexistent}" });
  return { dynamic, important, margin, badToken };
}
`,
  );

  writeFileSync(
    join(tmp, "web/src/components/CleanStyles.tsx"),
    `import { css } from "styled-system/css";

export function CleanStyles({ active }: { active: boolean }) {
  const box = css({
    padding: "4",
    borderRadius: "card",
    background: active ? "bg.raised" : "bg.sunken",
    color: "text",
  });
  return box;
}
`,
  );

  const filesToLint = ["web/src/components/BadStyles.tsx", "web/src/components/CleanStyles.tsx"];

  let diagnostics: Diagnostic[] = [];
  try {
    execFileSync(oxlintBin, ["-c", configPath, "-f", "json", ...filesToLint], {
      cwd: tmp,
      encoding: "utf8",
    });
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "stdout" in error) {
      const stdout = String(error.stdout);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const data = JSON.parse(stdout) as { diagnostics?: Diagnostic[] };
      diagnostics = data.diagnostics ?? [];
    }
  }

  const codes = new Set(diagnostics.map((d) => d.code));
  const codeList = [...codes].join(", ");
  assert.ok(
    codes.has("@pandacss(no-dynamic-styling)"),
    `missing no-dynamic-styling in ${codeList}`,
  );
  assert.ok(codes.has("@pandacss(no-important)"), `missing no-important in ${codeList}`);
  assert.ok(
    codes.has("@pandacss(no-margin-properties)"),
    `missing no-margin-properties in ${codeList}`,
  );
  assert.ok(
    codes.has("@pandacss(no-invalid-token-paths)"),
    `missing no-invalid-token-paths in ${codeList}`,
  );
  assert.equal(
    diagnostics.some((d) => d.filename?.endsWith("CleanStyles.tsx")),
    false,
    `expected zero diagnostics on CleanStyles.tsx, got ${JSON.stringify(diagnostics)}`,
  );
});
