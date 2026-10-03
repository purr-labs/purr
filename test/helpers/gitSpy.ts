// A `git` wrapper first on PATH that counts calls matching a given shell glob
// while passing every call through to the real git — how tests assert a code
// path spawns no MORE of a specific command than a baseline, without mocking
// `child_process` itself (which would stop exercising the real caching
// layers this is meant to verify).

import type { TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpDir } from "./tmp.ts";

/** Installs the counting `git` shim on `PATH` for the test's duration. */
export const installGitCallSpy = (t: TestContext, caseGlob: string): { count: () => number } => {
  const bin = tmpDir(t, "purr-fakegit-count-");
  const marker = join(bin, "calls");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const script = join(bin, "git");
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      'args="$*"',
      'case "$args" in',
      `  ${caseGlob}) echo x >> ` + JSON.stringify(marker) + ";;",
      "esac",
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(script, 0o755);
  const prev = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prev ?? ""}`;
  t.after(() => {
    process.env.PATH = prev;
    rmSync(marker, { force: true });
  });
  return {
    count: () => {
      try {
        return readFileSync(marker, "utf8").split("\n").filter(Boolean).length;
      } catch {
        return 0;
      }
    },
  };
};

/** Counts `git cat-file --batch-check` calls (`blobsAtChecked` and `blobsAtCheckedAsync`). */
export const countGitCatFileBatchCheck = (t: TestContext): { count: () => number } =>
  installGitCallSpy(t, '*"cat-file --batch-check"*');

/** Counts `git diff` calls. */
export const countGitDiff = (t: TestContext): { count: () => number } =>
  installGitCallSpy(t, '*"diff "*');

/** Counts all `git` invocations. */
export const countGitAll = (t: TestContext): { count: () => number } => installGitCallSpy(t, "*");
