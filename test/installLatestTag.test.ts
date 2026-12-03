import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildLatestJson, serializeLatestJson, UPDATER_PLATFORMS } from "../scripts/latestJson.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** install.sh's latest_tag, run against `manifest` served as latest.json. */
const latestTag = (dir: string, manifest: string): string => {
  const script = readFileSync(join(process.cwd(), "install", "install.sh"), "utf8");
  const fn = /^latest_tag\(\) \{\n[\s\S]*?^\}\n/m.exec(script)?.[0];
  assert.ok(fn, "install.sh defines latest_tag");
  writeFileSync(join(dir, "latest.json"), manifest);
  const harness = `set -eu\n${fn}\ncurl() { case "$*" in *"$PURR_DOWNLOAD_BASE/latest.json") cat "$DIR/latest.json" ;; *) return 22 ;; esac; }\nlatest_tag || echo FAILED\n`;
  return execFileSync("sh", ["-c", harness], {
    env: { PATH: process.env.PATH, DIR: dir, PURR_DOWNLOAD_BASE: "https://releases.test" },
    encoding: "utf8",
  }).trim();
};

void test("install.sh takes the version from latest.json as the writer writes it", (t) => {
  const dir = tmpDir(t, "purr-latest-tag-");
  const version = "0.9.0";
  const names = Object.values(UPDATER_PLATFORMS).map((n) => n(version));
  const written = serializeLatestJson(
    buildLatestJson({
      version,
      assets: names,
      signatures: Object.fromEntries(names.map((n) => [n, "sig"])),
      now: new Date("2026-12-03T00:00:00Z"),
    }),
  );
  assert.equal(latestTag(dir, written), "v0.9.0");
  assert.equal(latestTag(dir, "not a manifest"), "FAILED");
  // Only the top-level line counts: a "version" at a deeper indent is not it.
  assert.equal(latestTag(dir, '{\n  "extra": {\n    "version": "0.1.0"\n  }\n}\n'), "FAILED");
});
