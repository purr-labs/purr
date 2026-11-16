import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RELEASES_BASE_URL } from "@purr/constants";

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

void test("non-TypeScript release host definitions match RELEASES_BASE_URL in packages/constants", () => {
  const root = process.cwd();
  const escaped = escapeRegExp(RELEASES_BASE_URL);

  // 1. install/install.sh
  const installSh = readFileSync(join(root, "install/install.sh"), "utf8");
  assert.match(
    installSh,
    new RegExp(`^DEFAULT_DOWNLOAD_BASE=${escaped}$`, "m"),
    "install.sh DEFAULT_DOWNLOAD_BASE must match RELEASES_BASE_URL",
  );

  // 2. install/install.ps1
  const installPs1 = readFileSync(join(root, "install/install.ps1"), "utf8");
  assert.match(
    installPs1,
    new RegExp(`^\\$DefaultDownloadBase = '${escaped}'$`, "m"),
    "install.ps1 $DefaultDownloadBase must match RELEASES_BASE_URL",
  );

  // 3. desktop/src/update.rs
  const updateRs = readFileSync(join(root, "desktop/src/update.rs"), "utf8");
  assert.match(
    updateRs,
    new RegExp(`^const DEFAULT_RELEASES_BASE: &str = "${escaped}";$`, "m"),
    "desktop/src/update.rs DEFAULT_RELEASES_BASE must match RELEASES_BASE_URL",
  );
});

void test("desktop/Cargo.toml version stays in lockstep with root package.json", () => {
  const root = process.cwd();
  const pkg: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.ok(typeof pkg === "object" && pkg !== null && "version" in pkg);
  assert.equal(typeof pkg.version, "string");
  const version = String(pkg.version);

  const cargoToml = readFileSync(join(root, "desktop/Cargo.toml"), "utf8");
  assert.match(
    cargoToml,
    new RegExp(`^version = "${escapeRegExp(version)}"$`, "m"),
    `desktop/Cargo.toml version must match package.json (${version})`,
  );
});
