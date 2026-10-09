// A `git` wrapper first on PATH that passes everything to the real git,
// except that one subcommand (optionally only with a given first argument)
// exits 128 while failing is on, and that counts the gits it is asked to run
// and the failures it injects: how tests make a lookup fail and confirm that
// it did, or see that none ran, without touching the repository.
// Note: when options.glob is used, the subcommand and firstArg arguments are ignored
// and the wrapper matches against all arguments using `case "$*" in <glob>`.

import type { TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpDir } from "./tmp.ts";

export interface FlakyGit {
  fail: () => void;
  heal: () => void;
  /** How many gits have run since the wrapper went on PATH. */
  calls: () => number;
  /** How many injected failures have run since the wrapper went on PATH. */
  failures: () => number;
}

export interface FlakyGitOptions {
  glob?: string;
}

export const flakyGit = (
  t: TestContext,
  subcommand: string,
  firstArg?: string,
  options?: FlakyGitOptions,
): FlakyGit => {
  const bin = tmpDir(t, "purr-fakegit-");
  const marker = join(bin, "fail");
  const log = join(bin, "calls");
  const failed = join(bin, "failed");
  writeFileSync(log, "");
  writeFileSync(failed, "");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const script = join(bin, "git");
  const argTest = firstArg === undefined ? "" : ` && [ "$4" = "${firstArg}" ]`;
  const matchCondition = options?.glob
    ? `match_args() {\n    if [ "$1" = "-C" ]; then shift 2; fi\n    case "$*" in\n      ${options.glob}) return 0 ;;\n    esac\n    return 1\n  }\n  if match_args "$@"; then echo >> "${failed}"; exit 128; fi`
    : `if [ "$3" = "${subcommand}" ]${argTest}; then echo >> "${failed}"; exit 128; fi`;
  writeFileSync(
    script,
    `#!/bin/sh\necho >> "${log}"\nif [ -e "${marker}" ]; then\n  ${matchCondition}\nfi\nexec "${realGit}" "$@"\n`,
  );
  chmodSync(script, 0o755);
  const prev = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prev ?? ""}`;
  t.after(() => {
    process.env.PATH = prev;
  });
  return {
    fail: () => writeFileSync(marker, ""),
    heal: () => rmSync(marker, { force: true }),
    calls: () => readFileSync(log, "utf8").length,
    failures: () => readFileSync(failed, "utf8").length,
  };
};

/** `flakyGit` failing `cat-file`. */
export const flakyCatFile = (t: TestContext): FlakyGit => flakyGit(t, "cat-file");

/** `flakyGit` failing `cat-file blob`: blob contents, while lookups answer. */
export const flakyBlobRead = (t: TestContext): FlakyGit => flakyGit(t, "cat-file", "blob");
