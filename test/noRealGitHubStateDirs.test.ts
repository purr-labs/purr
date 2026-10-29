// The test bootstrap (test/helpers/noRealGitHub.ts) keeps purr's state and
// caches out of the user's real directories: a test that forgot its own override used to replay real
// queued comments through a fake GitHub and overwrite real preferences.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

void test("purr's state and cache roots are throwaway in every test process", () => {
  // A child that inherits the user's own settings, as a test run from a shell would.
  const out = execFileSync(
    process.execPath,
    [
      "--import",
      "./test/helpers/noRealGitHub.ts",
      "--input-type=module",
      "-e",
      `const { stateDir } = await import("./src/state.ts");
       const { cacheDir } = await import("./src/sessions.ts");
       console.log(JSON.stringify({ state: stateDir(), cache: cacheDir() }));`,
    ],
    {
      encoding: "utf8",
      // Unset, not empty: an empty XDG_CACHE_HOME makes a Bun child write its
      // transpiler cache under the working directory.
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) =>
            !["PURR_STATE_DIR", "PURR_CACHE_DIR", "XDG_STATE_HOME", "XDG_CACHE_HOME"].includes(key),
        ),
      ),
    },
  );
  const dirs: unknown = JSON.parse(out);
  assert.ok(dirs && typeof dirs === "object");
  for (const dir of Object.values(dirs).map(String)) {
    assert.ok(dir.startsWith(tmpdir()), `${dir} is not under the temp dir`);
    assert.ok(!dir.startsWith(join(homedir(), ".")), `${dir} is in the user's dot-directories`);
  }
});
