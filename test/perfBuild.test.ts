import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tmpDir } from "./helpers/tmp.ts";

const readDirRecursive = (current: string): string[] => {
  const results: string[] = [];
  for (const entry of readdirSync(current)) {
    const full = join(current, entry);
    if (statSync(full).isDirectory()) {
      results.push(...readDirRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
};

void test("build:web release build contains no __purrPerf probe", (t) => {
  const dir = tmpDir(t, "purr-build-web-");

  // Run release build into temp directory with PURR_PERF unset
  const env = { ...process.env };
  delete env.PURR_PERF;

  execFileSync(
    process.execPath,
    ["run", "vite", "build", "--config", "web/vite.config.ts", "--outDir", dir],
    {
      env,
      stdio: "pipe",
    },
  );

  const files = readDirRecursive(dir);
  const jsFiles = files.filter((f) => f.endsWith(".js"));
  assert.ok(jsFiles.length > 0, "must emit at least one .js asset");

  for (const file of files) {
    const content = readFileSync(file, "utf8");
    assert.equal(
      content.includes("__purrPerf"),
      false,
      `emitted asset ${file} must not contain __purrPerf`,
    );
  }
});
