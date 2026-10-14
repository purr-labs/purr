import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

/**
 * `deno compile` downloads its runtime (`denort`) when it is not cached, and a
 * test must not reach the network. Returns a reason to skip, or undefined when
 * deno is installed and the runtime for its version and platform is cached.
 */
const whyNotCompilable = (): string | undefined => {
  try {
    const version = execFileSync("deno", ["--version"], { encoding: "utf8" });
    const [, semver, target] = /^deno (\S+) \([^,]*, [^,]*, ([^)]+)\)/m.exec(version) ?? [];
    if (!semver || !target) return "could not read the deno version";
    const info: unknown = JSON.parse(
      execFileSync("deno", ["info", "--json"], { encoding: "utf8" }),
    );
    const denoDir =
      typeof info === "object" && info !== null && "denoDir" in info ? info.denoDir : undefined;
    if (typeof denoDir !== "string") return "could not find deno's cache directory";
    const zip = join(denoDir, "dl", "release", `v${semver}`, `denort-${target}.zip`);
    return existsSync(zip)
      ? undefined
      : `denort for deno ${semver} is not cached (${zip}); compiling would download it`;
  } catch {
    return "deno binary not on PATH";
  }
};

const skip = whyNotCompilable();

void test("deno compile includes move detection worker and detects moves without source on disk", (t) => {
  if (skip) {
    t.skip(skip);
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
