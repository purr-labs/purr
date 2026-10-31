import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PURR_REPO_SLUG } from "@purr/constants";

void test("non-TypeScript repo slug definitions match PURR_REPO_SLUG in packages/constants", () => {
  const root = process.cwd();

  // 1. install/install.sh
  const installSh = readFileSync(join(root, "install/install.sh"), "utf8");
  assert.match(
    installSh,
    new RegExp(`^PURR_GH_REPO=${PURR_REPO_SLUG}$`, "m"),
    "install.sh PURR_GH_REPO must match PURR_REPO_SLUG",
  );

  // 2. install/install.ps1
  const installPs1 = readFileSync(join(root, "install/install.ps1"), "utf8");
  assert.match(
    installPs1,
    new RegExp(`^\\$GhRepo = '${PURR_REPO_SLUG}'$`, "m"),
    "install.ps1 $GhRepo must match PURR_REPO_SLUG",
  );

  // 3. desktop/src/update.rs
  const updateRs = readFileSync(join(root, "desktop/src/update.rs"), "utf8");
  assert.match(
    updateRs,
    new RegExp(
      `^const DEFAULT_API_BASE: &str = "https://api\\.github\\.com/repos/${PURR_REPO_SLUG}";$`,
      "m",
    ),
    "desktop/src/update.rs DEFAULT_API_BASE must match PURR_REPO_SLUG",
  );

  // The release workflow uses github.repository, so it holds no copy to check.
});
