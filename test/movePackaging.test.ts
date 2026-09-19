import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

void test("deno compile includes move detection worker and detects moves without source on disk", (t) => {
  try {
    execFileSync("command", ["-v", "deno"], { shell: "/bin/sh", stdio: "ignore" });
  } catch {
    t.skip("deno binary not on PATH");
    return;
  }

  const scratch = tmpDir(t, "purr-deno-compile-");
  const binPath = join(scratch, "smoke_bin");

  execFileSync(
    "deno",
    ["compile", "--no-check", "-A", "--output", binPath, "test/movePackaging.smoke.ts"],
    { encoding: "utf8", timeout: 30_000 },
  );

  const stdout = execFileSync(binPath, [], {
    cwd: scratch,
    encoding: "utf8",
    timeout: 15_000,
  });

  assert.match(stdout, /SMOKE_MOVES_COUNT:1/);
});
