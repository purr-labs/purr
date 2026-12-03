import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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

void test("install.sh takes the latest version from latest.json, the one pointer", (t) => {
  const dir = tmpDir(t, "purr-latest-tag-");
  const written = `${JSON.stringify(
    {
      version: "0.9.0",
      notes: "purr v0.9.0",
      platforms: { "linux-x86_64": { url: "u", signature: "s" } },
    },
    null,
    2,
  )}\n`;
  assert.equal(latestTag(dir, written), "v0.9.0");
  assert.equal(latestTag(dir, '{"notes":"x","version":"1.2.3"}'), "v1.2.3");
  assert.equal(latestTag(dir, "not a manifest"), "FAILED");
  // Only the top-level key counts, wherever a nested "version" appears.
  assert.equal(latestTag(dir, '{"extra":{"version":"0.1.0"},"version":"0.3.0"}'), "v0.3.0");
  assert.equal(
    latestTag(dir, '{"a":[{"version":"0.1.0"},"version"],"b":"version","version":"0.3.0"}'),
    "v0.3.0",
  );
  assert.equal(
    latestTag(dir, '{"notes":"a \\"version\\": \\"0.1.0\\"","version":"0.3.0"}'),
    "v0.3.0",
  );
  assert.equal(latestTag(dir, '{"extra":{"version":"0.1.0"}}'), "FAILED");
});
